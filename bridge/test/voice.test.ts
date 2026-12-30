import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bridge } from '../src/bridge.js';
import { decodeBridgeLine, decodeDeviceLine, encodeDeviceLine, encodeLine, MAX_LINE_BYTES, type BridgeMsg, type Source } from '../src/protocol.js';
import { claudeArgs, codexArgs, onClaudeLine, onCodexLine, type ChatBackend, type ChatRequest, type StreamState } from '../src/voice/chat.js';
import { VoiceEngine, type VoiceEngineOptions } from '../src/voice/engine.js';
import { buildWav, chunkPcm, decodeFrame, encodeFrame, FRAME_BYTES, parseWav, rms, trimSilence, wavToPcm16k } from '../src/voice/frames.js';
import { VoiceError } from '../src/voice/proc.js';
import { SentenceSplitter, speakable } from '../src/voice/sentences.js';
import { cleanTranscript } from '../src/voice/stt.js';
import { Vad } from '../src/voice/vad.js';
import { VoiceTest } from '../src/sim/voice-client.js';
import type { Link } from '../src/transport/link.js';

function tone(amp: number, frames = 1): Buffer {
  const b = Buffer.alloc(FRAME_BYTES * frames);
  for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 440 * i) / 16000)), i * 2);
  return b;
}
const LOUD = tone(8000);
const QUIET = Buffer.alloc(FRAME_BYTES);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- 帧编解码 ----

test('音频帧：一行不超过 1 KB，两个方向都能解回原样', () => {
  const frame = tone(30000);
  const down = encodeLine({ t: 'au', d: encodeFrame(frame) });
  assert.ok(Buffer.byteLength(down) <= MAX_LINE_BYTES, `下行 ${Buffer.byteLength(down)} 字节`);
  assert.equal(Buffer.byteLength(down), 874);
  const back = decodeBridgeLine(down.trim());
  assert.ok(back && back.t === 'au');
  assert.deepEqual(decodeFrame(back.d), frame);

  const up = encodeDeviceLine({ t: 'au', d: encodeFrame(frame) });
  const got = decodeDeviceLine(up.trim());
  assert.ok(got && got.t === 'au');
  assert.deepEqual(decodeFrame(got.d), frame);
  // 键的顺序不同（不走快路径）也能解
  assert.deepEqual(decodeDeviceLine(`{"d":"${encodeFrame(frame)}","t":"au"}`), got);
});

test('音频帧：坏数据被拒绝', () => {
  assert.equal(decodeDeviceLine('{"t":"au","d":""}'), null);
  assert.equal(decodeDeviceLine('{"t":"au","d":"@@@@"}'), null);
  assert.equal(decodeDeviceLine('{"t":"au","d":"AAAA'), null);
  assert.equal(decodeDeviceLine(`{"t":"au","d":"${'A'.repeat(900)}"}`), null, '超过一帧');
  assert.equal(decodeFrame('AAAA'), null, '奇数字节');
  assert.equal(decodeFrame(Buffer.alloc(642).toString('base64')), null);
  assert.equal(decodeFrame(Buffer.alloc(320).toString('base64'))?.length, 320, '短帧可以');
});

test('voice 消息：两个方向的编解码和截断', () => {
  assert.deepEqual(decodeDeviceLine('{"t":"voice","op":"start","target":"codex"}'), { t: 'voice', op: 'start', target: 'codex' });
  assert.deepEqual(decodeDeviceLine('{"t":"voice","op":"start","target":"gpt"}'), { t: 'voice', op: 'start' });
  assert.deepEqual(decodeDeviceLine('{"t":"voice","op":"stop"}'), { t: 'voice', op: 'stop' });
  assert.equal(decodeDeviceLine('{"t":"voice","op":"pause"}'), null);
  assert.equal(encodeLine({ t: 'voice', state: 'listening' }), '{"t":"voice","state":"listening"}\n');
  const long = encodeLine({ t: 'voice', state: 'speaking', text: '好'.repeat(500) + '\n换行' });
  const m = decodeBridgeLine(long.trim());
  assert.ok(m && m.t === 'voice' && m.text);
  assert.equal(Array.from(m.text).length, 120);
  assert.ok(m.text.endsWith('…'));
  assert.deepEqual(decodeBridgeLine(encodeLine({ t: 'voice', state: 'idle', err: '没听清' }).trim()), { t: 'voice', state: 'idle', err: '没听清' });
});

test('PCM 切帧补零；wav 读写（含 say 写出的带额外块的文件）', () => {
  const frames = chunkPcm(Buffer.alloc(FRAME_BYTES * 2 + 10, 1));
  assert.equal(frames.length, 3);
  assert.equal(frames[2]!.length, FRAME_BYTES);
  assert.equal(frames[2]![9], 1);
  assert.equal(frames[2]![10], 0);

  const pcm = tone(5000, 3);
  assert.deepEqual(wavToPcm16k(buildWav(pcm)), pcm);
  // say 的布局：RIFF / JUNK / fmt / FLLR / data
  const w = buildWav(pcm);
  const junk = Buffer.concat([Buffer.from('JUNK'), Buffer.from([28, 0, 0, 0]), Buffer.alloc(28)]);
  const fllr = Buffer.concat([Buffer.from('FLLR'), Buffer.from([7, 0, 0, 0]), Buffer.alloc(8)]); // 奇数长度带补位
  const odd = Buffer.concat([w.subarray(0, 12), junk, w.subarray(12, 36), fllr, w.subarray(36)]);
  assert.deepEqual(parseWav(odd).pcm, pcm);
  assert.throws(() => wavToPcm16k(buildWav(pcm, 44100)), /16 kHz/);
  assert.throws(() => parseWav(Buffer.from('not a wav file at all')));
});

test('rms 和去静音', () => {
  assert.equal(rms(QUIET), 0);
  assert.ok(Math.abs(rms(tone(8000)) - 8000 / Math.SQRT2) < 100);
  const pcm = Buffer.concat([Buffer.alloc(FRAME_BYTES * 10), tone(8000, 5), Buffer.alloc(FRAME_BYTES * 30)]);
  const t = trimSilence(pcm, 120, 120);
  assert.equal(t.length / FRAME_BYTES, 1 + 5 + 6, '开头留 1 帧，结尾留 120 ms');
  assert.equal(trimSilence(Buffer.alloc(FRAME_BYTES * 5)).length, 0);
});

// ---- 静音检测 ----

const feed = (v: Vad, frame: Buffer, n: number) => {
  let r = 'continue';
  let used = 0;
  for (; used < n && r === 'continue'; used++) r = v.push(frame);
  return { r, used };
};

test('静音检测：说完后约 1 秒静音结束', () => {
  const v = new Vad();
  assert.equal(feed(v, QUIET, 20).r, 'continue');
  assert.equal(feed(v, LOUD, 50).r, 'continue');
  assert.equal(v.spoke, true);
  assert.deepEqual(feed(v, QUIET, 100), { r: 'end', used: 50 });
});

test('静音检测：开头 3 秒没人说话就放弃；短促的咔哒声不算说话', () => {
  const v = new Vad();
  assert.equal(feed(v, QUIET, 50).r, 'continue');
  assert.equal(v.push(LOUD), 'continue'); // 20 ms 的咔哒
  assert.equal(v.spoke, false);
  assert.deepEqual(feed(v, QUIET, 200), { r: 'nospeech', used: 99 });
});

test('静音检测：一直在说，到 20 秒强制结束；句中短停顿不结束', () => {
  const v = new Vad();
  let r = 'continue';
  let n = 0;
  while (r === 'continue') {
    // 说 0.8 秒停 0.4 秒
    r = v.push(n % 60 < 40 ? LOUD : QUIET);
    n++;
  }
  assert.equal(r, 'max');
  assert.equal(n, 1000);
});

test('静音检测：有底噪时门限跟着抬高，底噪不算说话', () => {
  const noise = tone(400);
  const v = new Vad();
  assert.equal(feed(v, noise, 149).r, 'continue');
  assert.equal(v.spoke, false, '底噪没被当成说话');
  assert.ok(v.threshold > 300);
  const v2 = new Vad();
  feed(v2, noise, 20);
  feed(v2, tone(6000), 30);
  assert.equal(v2.spoke, true);
  assert.equal(feed(v2, noise, 60).r, 'end', '回到底噪算静音');
});

// ---- 分句 ----

test('分句：流式到达，出一句交一句', () => {
  const s = new SentenceSplitter();
  assert.deepEqual(s.push('今天是星'), []);
  assert.deepEqual(s.push('期二。明'), ['今天是星期二。']);
  assert.deepEqual(s.push('天呢？”他问。'), ['明天呢？”']);
  assert.deepEqual(s.push('\n'), ['他问。']);
  assert.deepEqual(s.push('好的'), []);
  assert.deepEqual(s.flush(), ['好的']);
  assert.deepEqual(s.flush(), []);
});

test('分句：英文句号、小数和缩写', () => {
  const s = new SentenceSplitter();
  assert.deepEqual(s.push('It is 3.5 degrees. Dr. Smith said so! OK'), ['It is 3.5 degrees.', 'Dr. Smith said so!']);
  assert.deepEqual(s.flush(), ['OK']);
});

test('分句：太长又没有句号时在逗号处切；纯标点不单独成句', () => {
  const s = new SentenceSplitter();
  const out = s.push('这是一个非常非常长的句子它一直没有句号只有逗号，然后后面还有很多很多内容没有结束');
  assert.equal(out.length, 1);
  assert.ok(out[0]!.endsWith('逗号，'));
  assert.deepEqual(new SentenceSplitter().push('。。。！\n好。\n'), ['好。']);
  const noPunct = new SentenceSplitter(18, 40).push('啊'.repeat(100));
  assert.ok(noPunct.length >= 2 && noPunct.every((x) => x.length <= 40));
});

test('念出来之前的整理：去 Markdown，不念代码块、网址和长路径', () => {
  assert.equal(speakable('**好的**，用 `npm test` 就行。'), '好的，用 npm test 就行。');
  assert.equal(speakable('见 https://example.com/a/b 或 /Users/me/git/project/src/index.ts 这里'), '见 或 这里');
  assert.equal(speakable('```js\nconsole.log(1)\n```'), '');
  assert.equal(speakable('- 第一点'), '第一点');
  assert.equal(speakable('——'), '');
  assert.equal(speakable('[文档](https://x.y/z)在这'), '文档在这');
});

test('识别结果的整理', () => {
  assert.equal(cleanTranscript('\n 今天星期几？\n'), '今天星期几？');
  assert.equal(cleanTranscript(' [BLANK_AUDIO]\n'), '');
  assert.equal(cleanTranscript('(音乐) 你好\n（笑声）'), '你好');
});

// ---- 对话后端 ----

test('claude 的参数：禁用全部工具和外部配置；续接带 --resume', () => {
  const a = claudeArgs({ model: null }, '-你好', null);
  const at = (flag: string) => a[a.indexOf(flag) + 1];
  assert.equal(at('--tools'), '');
  assert.equal(at('--setting-sources'), '');
  assert.equal(at('--permission-mode'), 'dontAsk');
  for (const f of ['-p', '--strict-mcp-config', '--disable-slash-commands', '--append-system-prompt']) assert.ok(a.includes(f), f);
  assert.deepEqual(a.slice(-2), ['--', '-你好'], '问题放在 -- 之后，开头是 - 也不会被当成参数');
  assert.ok(!a.includes('--resume'));
  const b = claudeArgs({ model: 'sonnet' }, 'hi', 'abc');
  assert.equal(b[b.indexOf('--resume') + 1], 'abc');
  assert.equal(b[b.indexOf('--model') + 1], 'sonnet');
});

test('codex 的参数：只读沙箱、不读用户配置；新会话把要求写在前面，续接不重复', () => {
  const a = codexArgs({ model: null, effort: 'low' }, '你好', null);
  assert.deepEqual(a.slice(0, 2), ['exec', '--json']);
  for (const f of ['--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', 'sandbox_mode="read-only"', 'model_reasoning_effort="low"']) assert.ok(a.includes(f), f);
  assert.deepEqual(a.slice(a.indexOf('-s'), a.indexOf('-s') + 2), ['-s', 'read-only']);
  assert.match(a.at(-1)!, /简短[\s\S]*用户说：你好$/);
  const b = codexArgs({ model: 'm', effort: null }, '再说一遍', 'tid-1');
  assert.deepEqual(b.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(b.slice(-2), ['tid-1', '再说一遍']);
  assert.ok(b.includes('sandbox_mode="read-only"') && !b.some((x) => x.includes('reasoning')));
});

test('claude 的流式输出解析', () => {
  const st: StreamState = { sessionId: null, gotText: false, error: null };
  const got: string[] = [];
  const on = (l: unknown) => onClaudeLine(JSON.stringify(l), st, (d) => got.push(d));
  on({ type: 'system', subtype: 'init', session_id: 'sid-1', model: 'x' });
  on({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '今天' } } });
  on({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '嗯' } } });
  on({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '星期二。' } } });
  on({ type: 'stream_event', event: { type: 'content_block_stop' } });
  on({ type: 'assistant', message: { content: [{ type: 'text', text: '今天星期二。' }] } });
  on({ type: 'result', is_error: false, result: '今天星期二。', session_id: 'sid-1' });
  onClaudeLine('not json', st, (d) => got.push(d));
  assert.deepEqual(got, ['今天', '星期二。', '\n']);
  assert.deepEqual(st, { sessionId: 'sid-1', gotText: true, error: null });

  // 没有逐字事件时用最终结果；出错时记下原因
  const st2: StreamState = { sessionId: null, gotText: false, error: null };
  const got2: string[] = [];
  onClaudeLine(JSON.stringify({ type: 'result', is_error: false, result: '好。' }), st2, (d) => got2.push(d));
  assert.deepEqual(got2, ['好。']);
  const st3: StreamState = { sessionId: null, gotText: false, error: null };
  onClaudeLine(JSON.stringify({ type: 'result', is_error: true, result: 'Failed to authenticate: run claude auth login' }), st3, () => assert.fail());
  assert.match(st3.error!, /authenticate/);
});

test('codex 的输出解析', () => {
  const st: StreamState = { sessionId: null, gotText: false, error: null };
  const got: string[] = [];
  for (const l of [
    { type: 'thread.started', thread_id: 'tid-9' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'i0', type: 'reasoning', text: '想一想' } },
    { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '今天是星期二。' } },
    { type: 'turn.completed', usage: {} },
  ])
    onCodexLine(JSON.stringify(l), st, (d) => got.push(d));
  assert.deepEqual(got, ['今天是星期二。\n']);
  assert.equal(st.sessionId, 'tid-9');
  const st2: StreamState = { sessionId: null, gotText: false, error: null };
  onCodexLine(JSON.stringify({ type: 'turn.failed', error: { message: 'boom' } }), st2, () => assert.fail());
  assert.equal(st2.error, 'boom');
});

// ---- 状态流转 ----

interface Rig {
  eng: VoiceEngine;
  sent: BridgeMsg[];
  states: () => string[];
  asks: { src: Source; req: ChatRequest }[];
  sttCalls: number;
  clock: { offset: number };
}

function rig(over: Partial<VoiceEngineOptions> & { reply?: (src: Source, req: ChatRequest, n: number) => Promise<string | null> | string | null; heard?: string; ttsFrames?: number } = {}): Rig {
  const sent: BridgeMsg[] = [];
  const asks: Rig['asks'] = [];
  const clock = { offset: 0 };
  const r = { sttCalls: 0 } as Rig;
  const backend = (src: Source): ChatBackend => ({
    ask: async (req) => {
      asks.push({ src, req });
      const text = over.reply ? await over.reply(src, req, asks.length) : '第一句。第二句。';
      if (text) req.onText(text + '\n');
      return { sessionId: `${src}-session` };
    },
  });
  r.eng = new VoiceEngine({
    stt: { transcribe: async () => ((r.sttCalls += 1), over.heard ?? '今天星期几') },
    tts: { synth: async () => tone(6000, over.ttsFrames ?? 3) },
    chat: { claude: backend('claude'), codex: backend('codex') },
    send: (_id, m) => (sent.push(m), true),
    now: () => Date.now() + clock.offset,
    vad: { silenceMs: 100, noSpeechMs: 200, maxMs: 2000, minSpeechMs: 40 },
    leadMs: 300,
    frameGapMs: 150,
    ...over,
  });
  r.sent = sent;
  r.asks = asks;
  r.clock = clock;
  r.states = () => sent.filter((m) => m.t !== 'au').map((m) => (m.t === 'voice' ? `${m.state}${m.text ? ':' + m.text : ''}${m.err ? '!' + m.err : ''}` : m.t));
  return r;
}

const b64 = (f: Buffer) => f.toString('base64');
function speak(eng: VoiceEngine, link = 'L1', loud = 5, quiet = 5): void {
  for (let i = 0; i < loud; i++) eng.onAudio(link, b64(LOUD));
  for (let i = 0; i < quiet; i++) eng.onAudio(link, b64(QUIET));
}
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail('等待超时');
    await sleep(5);
  }
}
const isIdle = (r: Rig) => r.eng.status().state === 'idle';

test('状态流转：listening → thinking（带识别文字）→ 每句 speaking + 音频帧 → idle', async () => {
  const r = rig();
  r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  assert.deepEqual(r.states(), ['listening']);
  speak(r.eng);
  await until(() => isIdle(r));
  assert.deepEqual(r.states(), ['listening', 'thinking', 'thinking:今天星期几', 'speaking:第一句。', 'speaking:第二句。', 'idle']);
  // 每句 3 帧，夹在各自的 speaking 之后
  const kinds = r.sent.map((m) => (m.t === 'au' ? 'au' : m.t === 'voice' ? m.state : m.t)).join(' ');
  assert.match(kinds, /speaking au au au speaking au au au idle$/);
  assert.equal(r.asks[0]!.src, 'codex');
  assert.equal(r.asks[0]!.req.prompt, '今天星期几');
  assert.equal(r.asks[0]!.req.sessionId, null);
  assert.ok(r.eng.status().last!.firstAudioMs >= 0);
});

test('连续对话续接同一会话；5 分钟没有语音就开新会话；两家各记各的', async () => {
  const r = rig();
  const turn = async (target: Source) => {
    r.eng.onOp('L1', { t: 'voice', op: 'start', target });
    speak(r.eng);
    await until(() => isIdle(r));
  };
  await turn('codex');
  await turn('codex');
  await turn('claude');
  r.clock.offset += 4 * 60_000;
  await turn('codex');
  r.clock.offset += 6 * 60_000;
  await turn('codex');
  assert.deepEqual(r.asks.map((a) => `${a.src}:${a.req.sessionId}`), ['codex:null', 'codex:codex-session', 'claude:null', 'codex:codex-session', 'codex:null']);
});

test('开头没人说话：直接回 idle，不识别', async () => {
  const r = rig();
  r.eng.onOp('L1', { t: 'voice', op: 'start' });
  for (let i = 0; i < 10; i++) r.eng.onAudio('L1', b64(QUIET));
  assert.deepEqual(r.states(), ['listening', 'idle']);
  assert.equal(r.sttCalls, 0);
});

test('手动 stop 立即结束录音；没说话就 stop 则回 idle', async () => {
  const r = rig();
  r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  for (let i = 0; i < 5; i++) r.eng.onAudio('L1', b64(LOUD));
  r.eng.onOp('L1', { t: 'voice', op: 'stop' });
  assert.deepEqual(r.states(), ['listening', 'thinking']);
  await until(() => isIdle(r));
  const r2 = rig();
  r2.eng.onOp('L1', { t: 'voice', op: 'start' });
  r2.eng.onOp('L1', { t: 'voice', op: 'stop' });
  assert.deepEqual(r2.states(), ['listening', 'idle']);
});

test('录音中机器人不再送音频：说过话就照常回答，一帧都没收到则报错', async () => {
  const r = rig();
  r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  for (let i = 0; i < 5; i++) r.eng.onAudio('L1', b64(LOUD));
  await until(() => isIdle(r));
  assert.equal(r.sttCalls, 1);
  const r2 = rig();
  r2.eng.onOp('L1', { t: 'voice', op: 'start' });
  await until(() => isIdle(r2));
  assert.deepEqual(r2.states(), ['listening', 'idle!没有收到声音']);
});

test('cancel：立即停止下发音频并终止生成', async () => {
  let aborted = false;
  const r = rig({
    ttsFrames: 100,
    reply: (_s, req) =>
      new Promise((resolve) => {
        req.onText('很长的一句话。\n');
        req.signal!.addEventListener('abort', () => ((aborted = true), resolve(null)));
      }),
  });
  r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  speak(r.eng);
  await until(() => r.sent.some((m) => m.t === 'au'));
  r.eng.onOp('L1', { t: 'voice', op: 'cancel' });
  const n = r.sent.length;
  assert.deepEqual(r.sent.at(-1), { t: 'voice', state: 'idle' });
  assert.equal(aborted, true);
  await sleep(120);
  assert.equal(r.sent.length, n, 'cancel 之后不再发任何东西');
  assert.ok(r.sent.filter((m) => m.t === 'au').length < 100);
});

test('回答期间忽略上行音频；新的 start 打断当前回答并重新开始听', async () => {
  const r = rig({ ttsFrames: 60 });
  r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  speak(r.eng);
  await until(() => r.sent.some((m) => m.t === 'au'));
  speak(r.eng, 'L1', 20, 20);
  assert.equal(r.sttCalls, 1, '回答期间的上行音频没有触发新的识别');
  assert.equal(r.eng.status().state, 'speaking');
  r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  const n = r.sent.length;
  assert.deepEqual(r.sent.at(-1), { t: 'voice', state: 'listening' });
  await sleep(80);
  assert.equal(r.sent.length, n, '被打断的那轮不再下发音频');
  speak(r.eng);
  await until(() => isIdle(r));
  assert.equal(r.sttCalls, 2);
});

test('连接断开：停掉当前这轮，不再发送', async () => {
  const r = rig({ ttsFrames: 60 });
  r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  speak(r.eng);
  await until(() => r.sent.some((m) => m.t === 'au'));
  r.eng.onLinkClose('L1');
  const n = r.sent.length;
  await sleep(80);
  assert.equal(r.sent.length, n);
  assert.equal(r.eng.status().state, 'idle');
});

test('出错都以 idle + 简短原因结束：没听清 / 后端出错 / 没有可念的内容', async () => {
  const r = rig({ heard: '' });
  r.eng.onOp('L1', { t: 'voice', op: 'start' });
  speak(r.eng);
  await until(() => isIdle(r));
  assert.deepEqual(r.states(), ['listening', 'thinking', 'idle!没听清']);

  const r2 = rig({
    reply: () => {
      throw new VoiceError('Codex 出错了', 'secret detail');
    },
  });
  r2.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  speak(r2.eng);
  await until(() => isIdle(r2));
  assert.deepEqual(r2.states().slice(-1), ['idle!Codex 出错了']);

  const r3 = rig({
    reply: () => {
      throw new Error('raw internal error');
    },
  });
  r3.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  speak(r3.eng);
  await until(() => isIdle(r3));
  assert.deepEqual(r3.states().slice(-1), ['idle!语音出错了'], '内部错误原文不发给机器人');
});

test('续接的会话失效：开新会话重试一次', async () => {
  const r = rig({
    reply: (_s, req, n) => {
      if (n === 2 && req.sessionId) throw new VoiceError('Codex 出错了', 'thread not found');
      return '好。';
    },
  });
  for (let i = 0; i < 2; i++) {
    r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
    speak(r.eng);
    await until(() => isIdle(r));
  }
  assert.deepEqual(r.asks.map((a) => a.req.sessionId), [null, 'codex-session', null]);
  assert.deepEqual(r.states().slice(-2), ['speaking:好。', 'idle']);
});

test('Claude 未登录：开了 fallbackToCodex 就先说一声再由 Codex 回答，之后直接用 Codex；没开则报错', async () => {
  const reply = (src: Source) => {
    if (src === 'claude') throw new VoiceError('Claude 未登录，请在电脑上登录', 'auth', 'auth');
    return '我是 Codex。';
  };
  const r = rig({ reply, fallbackToCodex: true });
  for (let i = 0; i < 2; i++) {
    r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'claude' });
    speak(r.eng);
    await until(() => isIdle(r));
  }
  assert.deepEqual(r.asks.map((a) => a.src), ['claude', 'codex', 'codex']);
  assert.deepEqual(
    r.states().filter((s) => s.startsWith('speaking')),
    ['speaking:Claude 没登录，这次由 Codex 回答。', 'speaking:我是 Codex。', 'speaking:我是 Codex。'],
  );
  assert.equal(r.eng.status().last!.target, 'codex');

  const r2 = rig({ reply });
  r2.eng.onOp('L1', { t: 'voice', op: 'start', target: 'claude' });
  speak(r2.eng);
  await until(() => isIdle(r2));
  assert.deepEqual(r2.states().slice(-1), ['idle!Claude 未登录，请在电脑上登录']);
});

test('下行音频按实时节奏发送，最多领先约 300 ms；播完才回 idle', async () => {
  const stamps: number[] = [];
  let t0 = 0;
  let idleAt = 0;
  const r = rig({
    ttsFrames: 50, // 1 秒
    reply: () => '就一句。',
    send: (_id, m) => {
      if (m.t === 'au') {
        if (!t0) t0 = Date.now();
        stamps.push(Date.now() - t0);
      } else if (m.t === 'voice' && m.state === 'idle') idleAt = Date.now() - t0;
      return true;
    },
  });
  r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  speak(r.eng);
  await until(() => isIdle(r), 5000);
  assert.equal(stamps.length, 50);
  stamps.forEach((at, i) => assert.ok(i * 20 - at <= 320, `第 ${i} 帧领先了 ${i * 20 - at} ms`));
  assert.ok(stamps[49]! >= 600, `最后一帧在 ${stamps[49]} ms 发出（不是一口气发完）`);
  assert.ok(stamps[15]! < 100, '开头的 300 ms 可以立刻发出');
  assert.ok(idleAt >= 950, `idle 在 ${idleAt} ms（音频总长 1000 ms）`);
});

test('写不进连接时结束这一轮', async () => {
  let n = 0;
  const r = rig({ ttsFrames: 30, send: (_id, m) => (m.t === 'au' ? ++n < 3 : true) });
  r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
  speak(r.eng);
  await until(() => isIdle(r));
  assert.equal(n, 3);
});

// ---- bridge 路由 ----

test('bridge：语音消息转给语音处理方，只回给发起的那条连接；语音处理出错不影响别的', () => {
  const out: Record<string, string[]> = { a: [], b: [] };
  const link = (id: string): Link => ({ id, kind: 'ws', send: (l) => (out[id]!.push(l.trim()), true), close: () => {} });
  const bridge = new Bridge({ config: { askTtlSec: 30, remoteApprove: { enabled: true, allowTools: null } } });
  const a = link('a');
  const b = link('b');
  bridge.onOpen(a);
  bridge.onOpen(b);

  // 没开语音：start 得到 idle + 原因
  bridge.onLine(a, '{"t":"voice","op":"start"}');
  assert.equal(out.a!.at(-1), '{"t":"voice","state":"idle","err":"语音未开启"}');

  const calls: string[] = [];
  bridge.setVoice({
    onOp: (id, m) => {
      calls.push(`${id}:${m.op}:${m.target ?? ''}`);
      bridge.sendTo(id, { t: 'voice', state: 'listening' });
    },
    onAudio: (id, d) => {
      calls.push(`${id}:au:${d.length}`);
      throw new Error('boom');
    },
    onLinkClose: (id) => calls.push(`${id}:close`),
  });
  const nb = out.b!.length;
  bridge.onLine(a, '{"t":"voice","op":"start","target":"codex"}');
  bridge.onLine(a, `{"t":"au","d":"${b64(LOUD)}"}`); // 处理方抛错
  bridge.onLine(a, '{"t":"refresh"}'); // 之后别的消息照常处理
  bridge.onClose(a);
  assert.deepEqual(calls, ['a:start:codex', 'a:au:856', 'a:close']);
  assert.equal(out.a!.at(-1), '{"t":"voice","state":"listening"}');
  assert.equal(out.b!.length, nb, '另一条连接没有收到语音消息');
  assert.equal(bridge.sendTo('a', { t: 'voice', state: 'idle' }), false, '连接已断开');
  bridge.setQuota({ t: 'quota', src: 'codex', win: [], stale: false });
  assert.match(out.b!.at(-1)!, /"t":"quota"/);
});

// ---- 模拟器的「用文件当麦克风」 ----

test('模拟器语音测试：按实时节奏送文件，之后送静音直到 bridge 断句；统计文字、帧数和耗时', async () => {
  const sentMsgs: string[] = [];
  let t!: VoiceTest;
  t = new VoiceTest({
    pcm: tone(8000, 10),
    target: 'codex',
    tailMs: 400,
    send: (m) => {
      sentMsgs.push(m.t === 'au' ? 'au' : m.t === 'voice' ? m.op : m.t);
      if (m.t === 'voice' && m.op === 'start') t.onVoice({ t: 'voice', state: 'listening' });
    },
  });
  const t0 = Date.now();
  t.start();
  await until(() => sentMsgs.length >= 1 + 10 + 5);
  assert.ok(Date.now() - t0 >= 250, '没有一口气发完');
  t.onVoice({ t: 'voice', state: 'thinking' });
  await sleep(60);
  const n = sentMsgs.length;
  await sleep(60);
  assert.equal(sentMsgs.length, n, '进入 thinking 后不再送音频');
  t.onVoice({ t: 'voice', state: 'thinking', text: '问题' });
  t.onVoice({ t: 'voice', state: 'speaking', text: '回答。' });
  t.onAudio(b64(LOUD));
  t.onAudio(b64(LOUD));
  t.onVoice({ t: 'voice', state: 'idle' });
  const r = await t.done;
  assert.equal(sentMsgs[0], 'start');
  assert.equal(r.heard, '问题');
  assert.deepEqual(r.sentences, ['回答。']);
  assert.equal(r.frames, 2);
  assert.equal(r.pcm.length, FRAME_BYTES * 2);
  assert.ok(r.endToThinkingMs >= 0 && r.thinkingToFirstAudioMs >= 0);
  assert.equal(r.err, null);
});

// ---- 项目模式、默认对象、给控制通道的状态 ----

test('项目模式：Claude 只开放读文件的工具，Codex 仍是只读沙箱；提示语换成「可以读、不能改」', () => {
  const chat = claudeArgs({ model: null }, '问题', null);
  assert.equal(chat[chat.indexOf('--tools') + 1], '');
  assert.ok(!chat.includes('--allowedTools'));
  const proj = claudeArgs({ model: null }, '构建为什么失败', 'sid-1', '/Users/x/my-project');
  assert.equal(proj[proj.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(proj[proj.indexOf('--allowedTools') + 1], 'Read,Grep,Glob');
  assert.equal(proj[proj.indexOf('--permission-mode') + 1], 'dontAsk', '没列出的工具（写文件、跑命令）一律拒绝');
  assert.equal(proj[proj.indexOf('--setting-sources') + 1], '', '不读项目设置，所以项目里配的 hooks 不会被触发');
  const sys = proj[proj.indexOf('--append-system-prompt') + 1]!;
  assert.match(sys, /my-project/);
  assert.match(sys, /不要修改任何文件/);
  assert.ok(!sys.includes('纯聊天'));
  assert.deepEqual(proj.slice(-4), ['--resume', 'sid-1', '--', '构建为什么失败']);

  const cx = codexArgs({ model: null, effort: 'low' }, '构建为什么失败', null, '/Users/x/my-project');
  assert.equal(cx[cx.indexOf('-s') + 1], 'read-only');
  assert.ok(cx.includes('sandbox_mode="read-only"'));
  assert.match(cx.at(-1)!, /my-project[\s\S]*用户说：构建为什么失败$/);
  assert.match(codexArgs({ model: null, effort: 'low' }, 'q', null).at(-1)!, /纯聊天/);
});

test('项目模式：每轮取一次目录交给对话后端；不同目录各记各的会话', async () => {
  let dir: string | null = '/p/one';
  const r = rig({ projectDir: () => dir });
  const turn = async () => {
    r.eng.onOp('L1', { t: 'voice', op: 'start', target: 'codex' });
    speak(r.eng);
    await until(() => isIdle(r));
  };
  await turn();
  assert.equal(r.asks[0]!.req.projectDir, '/p/one');
  assert.equal(r.asks[0]!.req.sessionId, null);
  assert.equal(r.eng.status().project, '/p/one');
  await turn();
  assert.equal(r.asks[1]!.req.sessionId, 'codex-session', '同一个目录续接');
  dir = '/p/two';
  await turn();
  assert.equal(r.asks[2]!.req.projectDir, '/p/two');
  assert.equal(r.asks[2]!.req.sessionId, null, '换了目录不续接原来的会话');
  dir = null;
  await turn();
  assert.equal(r.asks[3]!.req.projectDir, null);
  assert.equal(r.asks[3]!.req.sessionId, null, '闲聊模式是另一个会话');
  assert.equal(r.eng.status().project, null);
  // 取目录的函数抛错：退回闲聊模式
  const r2 = rig({ projectDir: () => { throw new Error('x'); } });
  r2.eng.onOp('L1', { t: 'voice', op: 'start' });
  speak(r2.eng);
  await until(() => isIdle(r2));
  assert.equal(r2.asks[0]!.req.projectDir, null);
});

test('默认对象：start 没带 target 时用配置的；状态里有最近一次的文字、回答和耗时', async () => {
  let changes = 0;
  const r = rig({ defaultTarget: () => 'codex', onChange: () => void (changes += 1) });
  assert.equal(r.eng.status().target, 'codex');
  assert.deepEqual([r.eng.status().lastText, r.eng.status().lastReply, r.eng.status().lastMs, r.eng.status().err], [null, null, null, null]);
  r.eng.onOp('L1', { t: 'voice', op: 'start' });
  assert.equal(r.eng.status().state, 'listening');
  speak(r.eng);
  await until(() => isIdle(r));
  assert.equal(r.asks[0]!.src, 'codex');
  const st = r.eng.status();
  assert.equal(st.target, 'codex');
  assert.equal(st.lastText, '今天星期几');
  assert.equal(st.lastReply, '第一句。 第二句。');
  assert.ok(st.lastMs && st.lastMs.stt >= 0 && st.lastMs.first >= st.lastMs.stt && st.lastMs.total >= st.lastMs.first);
  assert.equal(st.err, null);
  assert.ok(changes >= 5, `状态变化通知了 ${changes} 次`);

  // 出错的一轮：err 有值；下一轮开始时清掉
  const r2 = rig({ heard: '' });
  r2.eng.onOp('L1', { t: 'voice', op: 'start', target: 'claude' });
  speak(r2.eng);
  await until(() => isIdle(r2));
  assert.equal(r2.eng.status().err, '没听清');
  assert.equal(r2.eng.status().target, 'claude');
  r2.eng.onOp('L1', { t: 'voice', op: 'start' });
  assert.equal(r2.eng.status().err, null);
  r2.eng.onOp('L1', { t: 'voice', op: 'cancel' });
});

test('Codex：见到 turn.completed 就返回，不等进程收尾；下一轮等上一轮的进程退出后再启动；收尾中的进程不会被取消杀掉', async () => {
  const { CodexChat } = await import('../src/voice/chat.js');
  const procs: { exit: () => void; aborted: () => boolean; args: string[] }[] = [];
  const chat = new CodexChat({
    bin: 'codex',
    cwd: '/tmp',
    model: null,
    effort: 'low',
    runImpl: (_cmd, args, o = {}) =>
      new Promise((resolve) => {
        procs.push({ exit: () => resolve({ code: 0, stdout: '', stderr: '' }), aborted: () => o.signal?.aborted === true, args });
        o.onLine?.(JSON.stringify({ type: 'thread.started', thread_id: 'tid-1' }));
        o.onLine?.(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '我看一下。' } }));
        o.onLine?.(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '等于二。' } }));
        o.onLine?.(JSON.stringify({ type: 'turn.completed' }));
      }),
  });
  const ac = new AbortController();
  const texts: string[] = [];
  const r = await chat.ask({ prompt: 'q', sessionId: null, signal: ac.signal, onText: (d) => texts.push(d) });
  assert.deepEqual(r, { sessionId: 'tid-1' }, '进程还没退出就已经返回');
  assert.deepEqual(texts, ['我看一下。\n', '等于二。\n']);
  ac.abort(); // 这一轮正常结束时引擎会 abort
  assert.equal(procs[0]!.aborted(), false, '收尾中的进程不受影响');

  let second = false;
  const p2 = chat.ask({ prompt: 'q2', sessionId: 'tid-1', onText: () => {} }).then(() => (second = true));
  await sleep(30);
  assert.equal(procs.length, 1, '上一轮的进程没退出前不启动下一轮');
  procs[0]!.exit();
  await until(() => procs.length === 2);
  assert.deepEqual(procs[1]!.args.slice(0, 2), ['exec', 'resume']);
  await p2;
  assert.equal(second, true);
  procs[1]!.exit();

  // 回答出来之前取消：进程被杀
  const ac3 = new AbortController();
  const chat3 = new CodexChat({ bin: 'codex', cwd: '/tmp', model: null, effort: null, runImpl: (_c, _a, o = {}) => new Promise((_res, rej) => o.signal?.addEventListener('abort', () => rej(new Error('killed')))) });
  const p3 = chat3.ask({ prompt: 'q', sessionId: null, signal: ac3.signal, onText: () => {} });
  ac3.abort();
  await assert.rejects(p3);
});
