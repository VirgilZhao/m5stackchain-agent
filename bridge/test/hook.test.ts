/**
 * 端到端：真实的 Unix socket + 真实的 stackchan-hook 子进程，机器人用一个假连接代替。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Bridge } from '../src/bridge.js';
import { startHookServer } from '../src/hooks/server.js';
import type { Link } from '../src/transport/link.js';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'hook.js');

class Robot implements Link {
  readonly id = 'ws#1';
  readonly kind = 'ws' as const;
  msgs: Record<string, unknown>[] = [];
  onAsk?: (ask: Record<string, unknown>) => void;
  send(line: string): boolean {
    const m = JSON.parse(line) as Record<string, unknown>;
    this.msgs.push(m);
    if (m.t === 'ask') this.onAsk?.(m);
    return true;
  }
  close(): void {}
}

function runHook(home: string, args: string[], stdin: string | null, env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string; ms: number; kill: () => void }> & { child: ReturnType<typeof spawn> } {
  const started = Date.now();
  const child = spawn(process.execPath, [HOOK, ...args], { env: { ...process.env, STACKCHAN_AGENT_HOME: home, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  if (stdin !== null) child.stdin!.end(stdin);
  else child.stdin!.end();
  const p = new Promise<{ code: number | null; stdout: string; stderr: string; ms: number; kill: () => void }>((resolve) => {
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - started, kill: () => child.kill() }));
  });
  return Object.assign(p, { child });
}

const permissionEvent = (over: object = {}) =>
  JSON.stringify({
    session_id: 'abc123',
    transcript_path: '/tmp/t.jsonl',
    cwd: '/Users/x/my-project',
    permission_mode: 'default',
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command: 'npm run build', description: 'Build' },
    ...over,
  });

let home: string;
let bridge: Bridge;
let robot: Robot;
let server: Awaited<ReturnType<typeof startHookServer>>;

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'stackchan-test-'));
  bridge = new Bridge({ config: { askTtlSec: 1, remoteApprove: { enabled: true, allowTools: null } } });
  server = await startHookServer(bridge, join(home, 'bridge.sock'));
  robot = new Robot();
  bridge.onOpen(robot);
  bridge.onLine(robot, '{"t":"hello","v":1,"fw":"test"}');
});

after(() => {
  bridge.stop();
  server.close();
  rmSync(home, { recursive: true, force: true });
});

test('socket 权限是 0600', () => {
  assert.equal(statSync(join(home, 'bridge.sock')).mode & 0o777, 0o600);
});

test('已有 bridge 在监听时，第二个启动会报错而不是抢走 socket', async () => {
  await assert.rejects(startHookServer(new Bridge({ config: { askTtlSec: 1, remoteApprove: { enabled: true, allowTools: null } } }), join(home, 'bridge.sock')), /已有 bridge/);
});

test('PermissionRequest：机器人点允许 → hook 输出 allow 决策，退出码 0', async () => {
  robot.onAsk = (ask) => setTimeout(() => bridge.onLine(robot, JSON.stringify({ t: 'answer', id: ask.id, choice: 'allow' })), 50);
  const r = await runHook(home, [], permissionEvent());
  assert.equal(r.code, 0);
  assert.equal(r.stderr, '');
  assert.deepEqual(JSON.parse(r.stdout), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  const ask = robot.msgs.find((m) => m.t === 'ask')!;
  assert.equal(ask.title, 'Bash');
  assert.equal(ask.body, 'npm run build');
  assert.equal(ask.ttl, 1);
});

test('PermissionRequest：机器人点拒绝 → hook 输出 deny 决策', async () => {
  robot.onAsk = (ask) => bridge.onLine(robot, JSON.stringify({ t: 'answer', id: ask.id, choice: 'deny' }));
  const r = await runHook(home, ['claude'], permissionEvent());
  assert.equal(r.code, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(out.hookSpecificOutput.hookEventName, 'PermissionRequest');
});

test('PermissionRequest：选「回电脑」→ 无输出，退出码 0', async () => {
  robot.onAsk = (ask) => bridge.onLine(robot, JSON.stringify({ t: 'answer', id: ask.id, choice: 'pc' }));
  const r = await runHook(home, [], permissionEvent());
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
});

test('PermissionRequest：超时 → 无输出，退出码 0，机器人收到 cancel', async () => {
  robot.onAsk = undefined;
  robot.msgs = [];
  const r = await runHook(home, [], permissionEvent());
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
  assert.ok(r.ms >= 900 && r.ms < 3000, `等了 ${r.ms}ms（ttl 是 1 秒）`);
  const askId = robot.msgs.find((m) => m.t === 'ask')!.id;
  assert.ok(robot.msgs.some((m) => m.t === 'cancel' && m.id === askId));
});

test('PermissionRequest：hook 进程中途被杀（用户已在电脑上处理）→ 机器人收到 cancel', async () => {
  robot.msgs = [];
  let asked!: () => void;
  const gotAsk = new Promise<void>((r) => (asked = r));
  robot.onAsk = () => asked();
  const run = runHook(home, [], permissionEvent());
  await gotAsk;
  run.child.kill('SIGKILL');
  await run;
  await sleep(100);
  const askId = robot.msgs.find((m) => m.t === 'ask')!.id;
  assert.ok(robot.msgs.some((m) => m.t === 'cancel' && m.id === askId));
  assert.equal(bridge.status().pendingAsks, 0);
});

test('Codex 的 PermissionRequest hook 走同一条路，会话来源是 codex', async () => {
  robot.msgs = [];
  robot.onAsk = (ask) => bridge.onLine(robot, JSON.stringify({ t: 'answer', id: ask.id, choice: 'allow' }));
  const r = await runHook(home, ['codex'], permissionEvent({ session_id: 'cx1', cwd: '/w/web', tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: a.ts' } }));
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.decision.behavior, 'allow');
  const session = robot.msgs.find((m) => m.t === 'session')!;
  assert.equal(session.src, 'codex');
  assert.equal(session.name, 'web');
  assert.equal(robot.msgs.find((m) => m.t === 'ask')!.body, '*** Begin Patch *** Update File: a.ts');
});

test('非授权事件：立即返回，无输出，机器人收到会话状态和提示', async () => {
  robot.msgs = [];
  const base = { session_id: 'life', cwd: '/w/api-server' };
  for (const e of [
    { hook_event_name: 'SessionStart', source: 'startup' },
    { hook_event_name: 'UserPromptSubmit', prompt: 'hi' },
    { hook_event_name: 'Stop', last_assistant_message: '搞定了' },
    { hook_event_name: 'SessionEnd', reason: 'other' },
  ]) {
    const r = await runHook(home, [], JSON.stringify({ ...base, ...e }));
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
    assert.ok(r.ms < 1000);
  }
  await sleep(50);
  assert.deepEqual(robot.msgs.filter((m) => m.t === 'session').map((m) => m.state), ['idle', 'working', 'idle', 'ended']);
  assert.equal(robot.msgs.find((m) => m.t === 'note')!.body, '搞定了');
});

test('Codex notify：负载在最后一个参数里', async () => {
  robot.msgs = [];
  const payload = { type: 'agent-turn-complete', 'thread-id': 'th1', 'turn-id': '1', cwd: '/w/web', 'input-messages': ['x'], 'last-assistant-message': 'Rename complete.' };
  const r = await runHook(home, ['codex-notify', JSON.stringify(payload)], null);
  assert.deepEqual([r.code, r.stdout], [0, '']);
  await sleep(50);
  const note = robot.msgs.find((m) => m.t === 'note')!;
  assert.deepEqual([note.kind, note.body], ['done', 'Rename complete.']);
});

test('bridge 没在运行 / 输入不是 JSON / 输入为空：一律无输出、退出码 0、不卡住', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'stackchan-none-'));
  try {
    for (const [dir, stdin] of [[empty, permissionEvent()], [home, 'not json'], [home, '']] as const) {
      const r = await runHook(dir, [], stdin);
      assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
      assert.ok(r.ms < 2000, `${r.ms}ms`);
    }
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test('bridge 卡住不回复时，hook 到自己的硬上限就放弃：无输出，退出码 0', async () => {
  robot.onAsk = undefined;
  const slow = new Bridge({ config: { askTtlSec: 60, remoteApprove: { enabled: true, allowTools: null } } });
  const dir = mkdtempSync(join(tmpdir(), 'stackchan-slow-'));
  const srv = await startHookServer(slow, join(dir, 'bridge.sock'));
  const r2 = new Robot();
  slow.onOpen(r2);
  slow.onLine(r2, '{"t":"hello","v":1}');
  try {
    const r = await runHook(dir, [], permissionEvent(), { STACKCHAN_HOOK_MAX_WAIT_MS: '300' });
    assert.deepEqual([r.code, r.stdout], [0, '']);
    assert.ok(r.ms < 2000);
    await sleep(100);
    assert.equal(slow.status().pendingAsks, 0, 'hook 走了，卡片也收起');
  } finally {
    slow.stop();
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
