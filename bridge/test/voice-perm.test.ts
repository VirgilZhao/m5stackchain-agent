/**
 * 项目模式语音：写操作走授权卡片。
 * 用真的 Bridge 和 VoiceEngine，假的识别 / 合成 / 对话子进程和假的机器人连接。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Bridge } from '../src/bridge.js';
import { mergeConfig } from '../src/config.js';
import { preToolUseDecisionJson } from '../src/hooks/events.js';
import { handleRequest, startHookServer } from '../src/hooks/server.js';
import type { Source } from '../src/protocol.js';
import { claudeArgs, ClaudeChat, codexArgs, PROJECT_READ_TOOLS, projectSystemPrompt, voiceHookCommand, voiceHookSettings, type ChatBackend, type ChatRequest } from '../src/voice/chat.js';
import { CONFIRM_NOTICE, insideDir, VoiceEngine } from '../src/voice/engine.js';
import { FRAME_BYTES } from '../src/voice/frames.js';
import type { Link } from '../src/transport/link.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tone(amp: number): Buffer {
  const b = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 440 * i) / 16000)), i * 2);
  return b;
}
const LOUD = JSON.stringify({ t: 'au', d: tone(8000).toString('base64') });
const QUIET = JSON.stringify({ t: 'au', d: Buffer.alloc(FRAME_BYTES).toString('base64') });

class Robot implements Link {
  readonly kind = 'serial' as const;
  msgs: Record<string, unknown>[] = [];
  constructor(readonly id = 'serial#1') {}
  send(line: string): boolean {
    this.msgs.push(JSON.parse(line) as Record<string, unknown>);
    return true;
  }
  close(): void {}
  of(t: string): Record<string, unknown>[] {
    return this.msgs.filter((m) => m.t === t);
  }
  /** 语音状态序列，不含音频帧。 */
  voice(): string[] {
    return this.of('voice').map((m) => `${String(m.state)}${m.text ? ':' + String(m.text) : ''}${m.err ? '!' + String(m.err) : ''}`);
  }
  spoken(): string[] {
    return this.of('voice').filter((m) => m.state === 'speaking').map((m) => String(m.text));
  }
}

type Decision = { allow: boolean; reason: string };
type Script = (ask: (tool: string, input: Record<string, unknown>) => Promise<Decision>, req: ChatRequest) => Promise<string>;

interface Rig {
  bridge: Bridge;
  eng: VoiceEngine;
  robot: Robot;
  dir: string;
  chats: { src: Source; req: ChatRequest }[];
  stt: { calls: number };
  cfg: { askTtlSec: number; remoteApprove: { enabled: boolean; allowTools: string[] | null }; allowMacApproval: boolean };
  write: { on: boolean };
  talk: () => void;
  done: () => Promise<void>;
  cleanup: () => void;
}

/**
 * script 扮演语音子进程：它调 ask() 就相当于子进程的 PreToolUse hook 来问 bridge
 * （走的是 hook 服务器同一个入口 handleRequest，带着这一轮的令牌）。
 */
function rig(script: Script, o: { dnd?: boolean; askTtlSec?: number; write?: boolean; token?: (real: string) => string } = {}): Rig {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sc-vperm-')));
  const cfg = { askTtlSec: o.askTtlSec ?? 30, remoteApprove: { enabled: true, allowTools: null as string[] | null }, allowMacApproval: true };
  const write = { on: o.write ?? true };
  const bridge = new Bridge({ config: cfg });
  const robot = new Robot();
  const chats: Rig['chats'] = [];
  const stt = { calls: 0 };
  let eng!: VoiceEngine;
  const serverOpts = { voicePermission: (token: string, event: unknown) => eng.onPermission(token, event) };
  const backend = (src: Source): ChatBackend => ({
    ask: async (req) => {
      chats.push({ src, req });
      const ask = async (tool: string, input: Record<string, unknown>): Promise<Decision> => {
        const token = o.token ? o.token(req.write?.token ?? '') : (req.write?.token ?? '');
        const res = handleRequest(bridge, { kind: 'voice-perm', token, event: { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input } }, serverOpts);
        req.signal?.addEventListener('abort', () => res.cancel?.(), { once: true });
        const reply = (await res.reply) as { stdout?: string };
        const d = (JSON.parse(reply.stdout!) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput;
        return { allow: d.permissionDecision === 'allow', reason: d.permissionDecisionReason };
      };
      const text = await script(ask, req);
      if (req.signal?.aborted) throw new Error('aborted');
      req.onText(text + '\n');
      return { sessionId: `${src}-s` };
    },
  });
  eng = new VoiceEngine({
    stt: { transcribe: async () => ((stt.calls += 1), '帮我把版本号改成二') },
    tts: { synth: async () => tone(6000) },
    chat: { claude: backend('claude'), codex: backend('codex') },
    send: (id, m) => bridge.sendTo(id, m),
    vad: { silenceMs: 100, noSpeechMs: 200, maxMs: 2000, minSpeechMs: 40 },
    frameGapMs: 150,
    projectDir: () => dir,
    allowWrite: () => write.on,
    permission: (req) => bridge.requestVoicePermission(req),
    endPermission: () => bridge.endVoiceSession(),
  });
  bridge.setVoice(eng);
  bridge.onOpen(robot);
  bridge.onLine(robot, JSON.stringify({ t: 'hello', v: 1, fw: 'test', vol: 3, dnd: o.dnd === true }));
  robot.msgs = [];
  const talk = (target: Source = 'claude'): void => {
    bridge.onLine(robot, JSON.stringify({ t: 'voice', op: 'start', target }));
    for (let i = 0; i < 5; i++) bridge.onLine(robot, LOUD);
    for (let i = 0; i < 5; i++) bridge.onLine(robot, QUIET);
  };
  const done = async (): Promise<void> => until(() => eng.status().state === 'idle');
  return { bridge, eng, robot, dir, chats, stt, cfg, write, talk, done, cleanup: () => (bridge.stop(), rmSync(dir, { recursive: true, force: true })) };
}

async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail('等待超时');
    await sleep(5);
  }
}
const edit = (r: Rig, name = 'package.json') => ['Edit', { file_path: join(r.dir, name), old_string: '1', new_string: '2' }] as const;

test('允许：出一张标着「语音」的卡片，机器人上按了允许才放行；先说一句需要确认', async () => {
  let got: Decision | undefined;
  const r = rig(async (ask) => {
    got = await ask(...edit(r));
    return got.allow ? '改好了。' : '没有执行。';
  });
  try {
    r.talk();
    await until(() => r.robot.of('ask').length === 1);
    const card = r.robot.of('ask')[0]!;
    assert.equal(card.title, 'Edit');
    assert.equal(card.body, 'package.json', '卡片上是相对项目目录的路径');
    const sess = r.robot.of('session').find((s) => s.id === card.sid)!;
    assert.match(String(sess.name), /^语音·sc-vperm-/, '卡片挂在名叫「语音·项目名」的会话下');
    assert.equal(sess.state, 'asking');
    const snap = r.bridge.ctlState().asks;
    assert.equal(snap.length, 1);
    assert.equal(snap[0]!.voice, true, 'Mac 面板的快照里也标明来自语音');
    assert.equal(got, undefined, '没人按之前子进程一直等着，什么都没执行');
    await until(() => r.robot.spoken().includes(CONFIRM_NOTICE));

    r.bridge.onLine(r.robot, JSON.stringify({ t: 'answer', id: card.id, choice: 'allow' }));
    await r.done();
    assert.equal(got!.allow, true);
    assert.deepEqual(r.robot.spoken(), [CONFIRM_NOTICE, '改好了。']);
    assert.equal(r.bridge.ctlState().asks.length, 0);
    assert.equal(r.robot.of('session').at(-1)!.state, 'ended', '一轮结束后「语音」会话条目收起');
    assert.ok(r.chats[0]!.req.write?.token, '这一轮带着令牌');
  } finally {
    r.cleanup();
  }
});

test('拒绝、回电脑：都按不允许处理，子进程被告知没有执行、不要重试', async () => {
  for (const choice of ['deny', 'pc']) {
    let got: Decision | undefined;
    const r = rig(async (ask) => {
      got = await ask('Bash', { command: 'npm version patch' });
      return got.allow ? '做了。' : '没有执行。';
    });
    try {
      r.talk();
      await until(() => r.robot.of('ask').length === 1);
      assert.equal(r.robot.of('ask')[0]!.body, 'npm version patch');
      r.bridge.onLine(r.robot, JSON.stringify({ t: 'answer', id: r.robot.of('ask')[0]!.id, choice }));
      await r.done();
      assert.equal(got!.allow, false, choice);
      assert.match(got!.reason, /没有执行/);
      assert.match(got!.reason, /不要重试/);
      assert.equal(r.robot.spoken().at(-1), '没有执行。');
    } finally {
      r.cleanup();
    }
  }
});

test('超时：没人按就是不允许，卡片被收起', async () => {
  let got: Decision | undefined;
  const r = rig(
    async (ask) => {
      got = await ask(...edit(r));
      return got.allow ? '改好了。' : '没有执行。';
    },
    { askTtlSec: 0.08 },
  );
  try {
    r.talk();
    await r.done();
    assert.equal(got!.allow, false);
    assert.match(got!.reason, /超时/);
    const id = r.robot.of('ask')[0]!.id;
    assert.ok(r.robot.of('cancel').some((c) => c.id === id), '给机器人发了 cancel 收起卡片');
    assert.equal(r.bridge.ctlState().asks.length, 0);
  } finally {
    r.cleanup();
  }
});

test('免打扰：不出卡片，直接不允许，并用一句话告诉用户', async () => {
  let got: Decision | undefined;
  const r = rig(
    async (ask) => {
      got = await ask(...edit(r));
      await ask('Bash', { command: 'touch x' });
      return '没有执行。';
    },
    { dnd: true },
  );
  try {
    r.talk();
    await r.done();
    assert.equal(got!.allow, false);
    assert.match(got!.reason, /免打扰/);
    assert.equal(r.robot.of('ask').length, 0, '免打扰时机器人上没有卡片');
    assert.equal(r.bridge.ctlState().asks.length, 0, 'Mac 面板上也没有');
    assert.deepEqual(r.robot.spoken(), ['免打扰开着，没有执行。', '没有执行。'], '同一轮里这句只说一次');
  } finally {
    r.cleanup();
  }
});

test('语音不能应答卡片：等确认时新的 start 被忽略，说什么都不算，卡片照旧等人按', async () => {
  let got: Decision | undefined;
  const r = rig(async (ask) => {
    got = await ask(...edit(r));
    return got.allow ? '改好了。' : '没有执行。';
  });
  try {
    r.talk();
    await until(() => r.robot.of('ask').length === 1);
    const before = r.robot.voice().length;
    const lastState = r.robot.of('voice').at(-1)!;
    // 用户对着机器人说「允许」：按键开始、说话、结束。
    bridgeSay(r);
    await sleep(250);
    assert.equal(r.stt.calls, 1, '没有开始新一轮听写，后来说的话根本没有送去识别');
    assert.equal(r.chats.length, 1);
    assert.ok(!r.robot.voice().slice(before).includes('listening'), '没有回 listening');
    assert.deepEqual(r.robot.of('voice').at(-1), lastState, '原样重发当前状态，让机器人知道没有开始听');
    assert.equal(got, undefined, '授权没有被应答');
    assert.equal(r.bridge.ctlState().asks.length, 1, '卡片还在');
    // 行协议里也没有任何语音消息能应答卡片：op 只有 start / stop / cancel。
    r.bridge.onLine(r.robot, JSON.stringify({ t: 'voice', op: 'allow' }));
    r.bridge.onLine(r.robot, JSON.stringify({ t: 'voice', op: 'start', text: '允许' }));
    assert.equal(got, undefined);

    // 用手按才算。
    r.bridge.onLine(r.robot, JSON.stringify({ t: 'answer', id: r.robot.of('ask')[0]!.id, choice: 'allow' }));
    await r.done();
    assert.equal(got!.allow, true);
  } finally {
    r.cleanup();
  }
});
function bridgeSay(r: Rig): void {
  r.bridge.onLine(r.robot, JSON.stringify({ t: 'voice', op: 'start' }));
  for (let i = 0; i < 5; i++) r.bridge.onLine(r.robot, LOUD);
  for (let i = 0; i < 5; i++) r.bridge.onLine(r.robot, QUIET);
  r.bridge.onLine(r.robot, JSON.stringify({ t: 'voice', op: 'stop' }));
}

test('两张卡片排队：各答各的，「需要确认」只说一次；Mac 面板也能应答', async () => {
  let a: Decision | undefined;
  let b: Decision | undefined;
  const r = rig(async (ask) => {
    [a, b] = await Promise.all([ask(...edit(r, 'a.txt')), ask('Bash', { command: 'npm test' })]);
    return '第一个改了，第二个没有执行。';
  });
  try {
    r.talk();
    await until(() => r.robot.of('ask').length === 2);
    const [c1, c2] = r.robot.of('ask');
    assert.deepEqual([c1!.title, c2!.title], ['Edit', 'Bash']);
    assert.equal(c1!.sid, c2!.sid, '两张卡片在同一个「语音」会话下');
    assert.deepEqual(r.bridge.ctlState().asks.map((x) => x.voice), [true, true]);
    assert.deepEqual(r.bridge.answerFromMac(String(c1!.id), 'allow'), { ok: true });
    await until(() => r.bridge.ctlState().asks.length === 1);
    assert.equal(a, undefined, '第二张还没答，子进程这边两个一起等');
    r.bridge.onLine(r.robot, JSON.stringify({ t: 'answer', id: c2!.id, choice: 'deny' }));
    await r.done();
    assert.equal(a!.allow, true);
    assert.equal(b!.allow, false);
    assert.equal(r.robot.spoken().filter((s) => s === CONFIRM_NOTICE).length, 1);
  } finally {
    r.cleanup();
  }
});

test('取消这一轮或机器人断开：等着的卡片收起，结果是不允许', async () => {
  for (const how of ['cancel', 'close']) {
    let got: Decision | undefined;
    const r = rig(async (ask) => {
      got = await ask(...edit(r));
      return '没有执行。';
    });
    try {
      r.talk();
      await until(() => r.robot.of('ask').length === 1);
      if (how === 'cancel') r.bridge.onLine(r.robot, JSON.stringify({ t: 'voice', op: 'cancel' }));
      else r.bridge.onClose(r.robot);
      await until(() => got !== undefined);
      assert.equal(got!.allow, false, how);
      assert.equal(r.bridge.ctlState().asks.length, 0);
      assert.equal(r.eng.status().state, 'idle');
    } finally {
      r.cleanup();
    }
  }
});

test('不出卡片就拒绝的情况：令牌不对、目标在项目目录外、远程批准关着', async () => {
  // 令牌不对（不是这一轮语音的子进程）
  let got: Decision | undefined;
  let r = rig(async (ask) => ((got = await ask(...edit(r))), '没有执行。'), { token: () => 'f'.repeat(32) });
  r.talk();
  await r.done();
  assert.equal(got!.allow, false);
  assert.equal(r.robot.of('ask').length, 0);
  r.cleanup();

  // 改项目目录外面的文件；经符号链接绕出去也不行
  const seen: Decision[] = [];
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'sc-out-')));
  r = rig(async (ask) => {
    mkdirSync(join(r.dir, 'sub'));
    symlinkSync(outside, join(r.dir, 'link'));
    seen.push(await ask('Write', { file_path: '/etc/hosts', content: 'x' }));
    seen.push(await ask('Edit', { file_path: join(r.dir, '..', 'x.txt') }));
    seen.push(await ask('Write', { file_path: join(r.dir, 'link', 'x.txt'), content: 'x' }));
    seen.push(await ask('Write', { content: 'x' }));
    return '没有执行。';
  });
  r.talk();
  await r.done();
  assert.deepEqual(seen.map((d) => d.allow), [false, false, false, false]);
  assert.match(seen[0]!.reason, /不在项目目录里/);
  assert.equal(r.robot.of('ask').length, 0);
  assert.equal(insideDir(r.dir, 'sub/new.txt'), true);
  assert.equal(insideDir(r.dir, join(r.dir, 'sub', 'deep', 'new.txt')), true);
  assert.equal(insideDir(r.dir, r.dir), false);
  r.cleanup();
  rmSync(outside, { recursive: true, force: true });

  // 远程批准总开关关着
  r = rig(async (ask) => ((got = await ask(...edit(r))), '没有执行。'));
  r.cfg.remoteApprove.enabled = false;
  r.talk();
  await r.done();
  assert.equal(got!.allow, false);
  assert.equal(r.robot.of('ask').length, 0);
  assert.ok(r.robot.spoken().includes('授权功能关着，没有执行。'));
  r.cleanup();
});

test('开关关着时只读：不给子进程令牌；Codex 一直只读；只读和能动手的会话分开', async () => {
  const r = rig(async () => '好的。', { write: false });
  try {
    r.talk();
    await r.done();
    assert.equal(r.chats[0]!.req.write, null, 'allowWrite 关着：只读');
    assert.equal(r.chats[0]!.req.sessionId, null);

    r.write.on = true;
    r.talk();
    await r.done();
    assert.ok(r.chats[1]!.req.write?.token);
    assert.equal(r.chats[1]!.req.sessionId, null, '打开之后不续接只读时的会话');
    r.talk();
    await r.done();
    assert.equal(r.chats[2]!.req.sessionId, 'claude-s');
    assert.notEqual(r.chats[2]!.req.write!.token, r.chats[1]!.req.write!.token, '每一轮一个新令牌');

    r.bridge.onLine(r.robot, JSON.stringify({ t: 'voice', op: 'start', target: 'codex' }));
    for (let i = 0; i < 5; i++) r.bridge.onLine(r.robot, LOUD);
    for (let i = 0; i < 5; i++) r.bridge.onLine(r.robot, QUIET);
    await until(() => r.chats.length === 4);
    await r.done();
    assert.equal(r.chats[3]!.src, 'codex');
    assert.equal(r.chats[3]!.req.write, null, 'Codex 不支持逐次确认，保持只读');

    // 上一轮的令牌过期了：晚到的请求不出卡片。
    const late = await r.eng.onPermission(r.chats[2]!.req.write!.token, { tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }).done;
    assert.equal(late.allow, false);
    assert.equal(r.robot.of('ask').length, 0);
  } finally {
    r.cleanup();
  }
});

test('claude 的参数：只读时和原来一样；能动手时多三个工具和一个只属于子进程的 hook，没有跳过权限的参数', () => {
  const ro = claudeArgs({ model: null }, '问题', null, '/p/proj');
  assert.equal(ro[ro.indexOf('--tools') + 1], PROJECT_READ_TOOLS);
  assert.ok(!ro.includes('--settings'), '只读时不加 hook，速度不受影响');
  assert.deepEqual(claudeArgs({ model: null }, '问题', null, '/p/proj', null), ro);

  const hook = { command: voiceHookCommand('/usr/local/bin/node', '/a b/hook.js'), timeoutSec: 45 };
  assert.equal(hook.command, '"/usr/local/bin/node" "/a b/hook.js" voice');
  const rw = claudeArgs({ model: null }, '问题', 'sid-1', '/p/proj', hook);
  assert.equal(rw[rw.indexOf('--tools') + 1], 'Read,Grep,Glob,Edit,Write,Bash');
  assert.equal(rw[rw.indexOf('--allowedTools') + 1], PROJECT_READ_TOOLS, '写类工具不预先放行：每次都要 hook 回 allow');
  assert.equal(rw[rw.indexOf('--permission-mode') + 1], 'dontAsk', 'hook 没回复时落回拒绝');
  assert.equal(rw[rw.indexOf('--setting-sources') + 1], '', '不读用户的设置文件');
  const settings = JSON.parse(rw[rw.indexOf('--settings') + 1]!) as { hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string; timeout: number }[] }[] } };
  assert.deepEqual(Object.keys(settings), ['hooks']);
  assert.deepEqual(settings.hooks.PreToolUse, [{ matcher: 'Edit|Write|Bash', hooks: [{ type: 'command', command: hook.command, timeout: 45 }] }]);
  assert.equal(voiceHookSettings(hook), rw[rw.indexOf('--settings') + 1]);
  for (const a of rw) assert.ok(!/dangerously|bypassPermissions|acceptEdits/.test(a), a);
  assert.match(rw[rw.indexOf('--append-system-prompt') + 1]!, /按确认后才会执行/);
  assert.equal(rw[rw.indexOf('--append-system-prompt') + 1], projectSystemPrompt('/p/proj', true));
  assert.match(projectSystemPrompt('/p/proj'), /只能读/);
  // 闲聊模式（没有项目目录）给了 hook 也不生效
  assert.ok(!claudeArgs({ model: null }, '问题', null, null, hook).includes('--settings'));
  // Codex 的参数里没有写权限
  const cx = codexArgs({ model: null, effort: 'low' }, '问题', null, '/p/proj');
  assert.ok(cx.includes('read-only'));
  assert.ok(!cx.some((a) => /workspace-write|danger|approve/.test(a)));
});

test('ClaudeChat：能动手时把令牌放进子进程环境并加 hook；只读时两样都没有', async () => {
  const calls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const chat = new ClaudeChat({
    bin: 'claude',
    cwd: '/tmp',
    model: null,
    voiceHook: () => ({ command: 'node hook.js voice', timeoutSec: 45 }),
    runImpl: async (_cmd, args, o) => {
      calls.push(o?.env ? { args, env: o.env } : { args });
      o?.onLine?.(JSON.stringify({ type: 'result', is_error: false, result: '好', session_id: 's1' }));
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await chat.ask({ prompt: 'x', sessionId: null, projectDir: '/p/proj', write: { token: 'tok-1' }, onText: () => {} });
  await chat.ask({ prompt: 'x', sessionId: null, projectDir: '/p/proj', onText: () => {} });
  await chat.ask({ prompt: 'x', sessionId: null, write: { token: 'tok-2' }, onText: () => {} });
  assert.equal(calls[0]!.env!.STACKCHAN_VOICE_TOKEN, 'tok-1');
  assert.ok(calls[0]!.args.includes('--settings'));
  assert.equal(calls[1]!.env, undefined);
  assert.ok(!calls[1]!.args.includes('--settings'));
  assert.equal(calls[2]!.env, undefined, '闲聊模式不能动手');
  assert.ok(!calls[2]!.args.includes('--settings'));
});

test('配置：voice.project.allowWrite 默认关，只认布尔值', () => {
  assert.equal(mergeConfig(null).voice.project.allowWrite, false);
  assert.equal(mergeConfig({ voice: { project: { allowWrite: true } } }).voice.project.allowWrite, true);
  assert.equal(mergeConfig({ voice: { project: { allowWrite: 'yes' } } }).voice.project.allowWrite, false);
});

test('hook 进程（stackchan-hook voice）：经本地 socket 问 bridge，把决定写到 stdout；bridge 不在时什么都不输出', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sc-vhook-'));
  const bridge = new Bridge({ config: { askTtlSec: 30, remoteApprove: { enabled: true, allowTools: null } } });
  const seen: { token: string; event: unknown }[] = [];
  const server = await startHookServer(bridge, join(home, 'bridge.sock'), {
    voicePermission: (token, event) => {
      seen.push({ token, event });
      return { done: sleep(30).then(() => ({ allow: token === 'good', reason: token === 'good' ? '用户已经在屏幕上确认' : '没有执行' })), cancel: () => {} };
    },
  });
  const runHook = (env: Record<string, string>): Promise<string> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(HERE, '..', 'src', 'hook.js'), 'voice'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out += c.toString()));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}`))));
      child.stdin.end(JSON.stringify({ session_id: 'x', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'make' } }));
    });
  try {
    const ok = await runHook({ STACKCHAN_AGENT_HOME: home, STACKCHAN_VOICE_TOKEN: 'good' });
    assert.equal(ok.trim(), preToolUseDecisionJson('allow', '用户已经在屏幕上确认'));
    assert.deepEqual(JSON.parse(ok), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: '用户已经在屏幕上确认' } });
    const no = await runHook({ STACKCHAN_AGENT_HOME: home, STACKCHAN_VOICE_TOKEN: 'bad' });
    assert.equal((JSON.parse(no) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(seen[0]!.token, 'good');
    assert.equal((seen[0]!.event as { tool_name: string }).tool_name, 'Bash');
    // bridge 不在：不输出任何决定（子进程的 dontAsk 模式会自己拒绝）。
    const none = await runHook({ STACKCHAN_AGENT_HOME: join(home, 'nope'), STACKCHAN_VOICE_TOKEN: 'good' });
    assert.equal(none, '');
    // 没有配语音处理方的 bridge：回复里没有决定。
    assert.deepEqual(await handleRequest(bridge, { kind: 'voice-perm', token: 'good', event: {} }).reply, {});
  } finally {
    server.close();
    bridge.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
