import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bridge, HEARTBEAT_MS, LIVENESS_TIMEOUT_MS } from '../src/bridge.js';
import type { AgentEvent } from '../src/hooks/events.js';
import type { Link } from '../src/transport/link.js';

class FakeLink implements Link {
  readonly kind = 'ws' as const;
  lines: string[] = [];
  constructor(readonly id: string) {}
  send(line: string): boolean {
    assert.ok(line.endsWith('\n'));
    this.lines.push(line.trimEnd());
    return true;
  }
  close(): void {}
  /** 取走到目前为止收到的消息。 */
  take(): Record<string, unknown>[] {
    const out = this.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    this.lines = [];
    return out;
  }
  types(): string[] {
    return this.take().map((m) => String(m.t));
  }
}

const cfg = (over: object = {}) => ({ askTtlSec: 30, remoteApprove: { enabled: true, allowTools: null as string[] | null }, ...over });
const ev = (type: AgentEvent['type'], extra: Partial<AgentEvent> = {}): AgentEvent => ({ src: 'claude', key: 'k1', type, name: 'proj', ...extra });
const perm = (extra: Partial<AgentEvent> = {}) => ev('permission', { tool: 'Bash', text: 'npm run build', ...extra });

function connect(bridge: Bridge, id = 'ws#1'): FakeLink {
  const link = new FakeLink(id);
  bridge.onOpen(link);
  bridge.onLine(link, '{"t":"hello","v":1,"fw":"test","bat":90}');
  link.take();
  return link;
}

test('连接建立后重发全部当前状态', () => {
  const b = new Bridge({ config: cfg() });
  b.setQuota({ t: 'quota', src: 'claude', win: [{ id: '5h', pct: 42, reset: 100 }], stale: false });
  b.setQuota({ t: 'quota', src: 'codex', win: [{ id: '7d', pct: 11, reset: 200 }], stale: true });
  b.handleEvent(ev('prompt'));
  b.handleEvent(ev('wait', { key: 'k2', name: 'other', text: '等你' }));

  const link = new FakeLink('ws#1');
  b.onOpen(link);
  const msgs = link.take();
  assert.deepEqual(msgs.map((m) => m.t), ['hello', 'quota', 'quota', 'session', 'session', 'note']);
  assert.equal(msgs[0]!.v, 1);
  assert.equal(typeof msgs[0]!.time, 'number');
  assert.deepEqual(msgs[5], { t: 'note', id: 'n1', sid: 's2', kind: 'input', body: '等你' });

  // 机器人（重）启动后主动发 hello：再发一遍。
  // 这次不带 hello：会回 hello 的机器人不应该和 bridge 互相 hello 个没完。
  b.onLine(link, '{"t":"hello","v":1,"fw":"0.1.0","bat":87}');
  assert.deepEqual(link.types(), ['quota', 'quota', 'session', 'session', 'note', 'wifi'], '刚上线时最后还会问一句 Wi-Fi 状态');
  b.onLine(link, '{"t":"hello","v":1}');
  assert.deepEqual(link.types(), ['quota', 'quota', 'session', 'session', 'note'], '已经在线的再 hello 不重复问');
  assert.deepEqual(b.status().links, [{ id: 'ws#1', kind: 'ws', online: true, fw: '0.1.0', bat: 87 }]);
});

test('授权：机器人应答 allow，会话回到工作中', async () => {
  const b = new Bridge({ config: cfg() });
  const link = connect(b);
  const { done } = b.requestPermission(perm());
  assert.deepEqual(link.take(), [
    { t: 'session', id: 's1', src: 'claude', name: 'proj', state: 'asking' },
    { t: 'ask', id: 'q1', sid: 's1', kind: 'permission', title: 'Bash', body: 'npm run build', ttl: 30 },
  ]);
  b.onLine(link, '{"t":"answer","id":"q1","choice":"allow"}');
  assert.deepEqual(await done, { decision: 'allow' });
  assert.deepEqual(link.take(), [{ t: 'cancel', id: 'q1' }, { t: 'session', id: 's1', src: 'claude', name: 'proj', state: 'working' }]);
  assert.equal(b.status().pendingAsks, 0);
});

test('授权：机器人应答 deny', async () => {
  const b = new Bridge({ config: cfg() });
  const link = connect(b);
  const { done } = b.requestPermission(perm());
  b.onLine(link, '{"t":"answer","id":"q1","choice":"deny"}');
  assert.deepEqual(await done, { decision: 'deny' });
});

test('授权：选「回电脑」→ fallback，会话保持 asking（终端里的提示还在）', async () => {
  const b = new Bridge({ config: cfg() });
  const link = connect(b);
  const { done } = b.requestPermission(perm());
  link.take();
  b.onLine(link, '{"t":"answer","id":"q1","choice":"pc"}');
  assert.deepEqual(await done, { decision: 'fallback', reason: 'pc' });
  assert.deepEqual(link.take(), [{ t: 'cancel', id: 'q1' }]);
  assert.equal(b.status().sessions[0]!.state, 'asking');
});

test('授权：超时 → fallback，并给机器人发 cancel', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const b = new Bridge({ config: cfg({ askTtlSec: 30 }) });
  const link = connect(b);
  const { done } = b.requestPermission(perm());
  link.take();
  t.mock.timers.tick(30_000);
  assert.deepEqual(await done, { decision: 'fallback', reason: 'timeout' });
  assert.deepEqual(link.take(), [{ t: 'cancel', id: 'q1' }]);
  b.onLine(link, '{"t":"answer","id":"q1","choice":"allow"}');
  assert.deepEqual(link.take(), [], '迟到的应答被忽略');
});

test('授权：机器人不在线 → 立即 fallback，不等超时', async () => {
  const b = new Bridge({ config: cfg() });
  assert.deepEqual(await b.requestPermission(perm()).done, { decision: 'fallback', reason: 'offline' });

  // 连上了但还没收到机器人的 hello（例如串口开着但固件没在跑）：同样算不在线。
  const link = new FakeLink('serial#1');
  b.onOpen(link);
  link.take();
  assert.deepEqual(await b.requestPermission(perm()).done, { decision: 'fallback', reason: 'offline' });
  assert.deepEqual(link.types(), [], '不在线时不发 ask');
});

test('授权：等待中机器人断开 → fallback', async () => {
  const b = new Bridge({ config: cfg() });
  const link = connect(b);
  const { done } = b.requestPermission(perm());
  b.onClose(link);
  assert.deepEqual(await done, { decision: 'fallback', reason: 'offline' });
});

test('授权：hook 进程先退出（用户已在电脑上处理）→ 卡片收起', async () => {
  const b = new Bridge({ config: cfg() });
  const link = connect(b);
  const { done, cancel } = b.requestPermission(perm());
  link.take();
  cancel();
  assert.deepEqual(await done, { decision: 'fallback', reason: 'cancelled' });
  assert.deepEqual(link.take(), [{ t: 'cancel', id: 'q1' }]);
});

test('授权：该会话出现新的用户输入 / 一轮结束 → 待答授权取消', async () => {
  const b = new Bridge({ config: cfg() });
  const link = connect(b);
  const { done } = b.requestPermission(perm());
  link.take();
  b.handleEvent(ev('stop'));
  assert.deepEqual(await done, { decision: 'fallback', reason: 'cancelled' });
  assert.deepEqual(link.types(), ['cancel', 'session', 'note']);
});

test('授权：并行工具结束不影响还在等的卡片', async () => {
  const b = new Bridge({ config: cfg() });
  const link = connect(b);
  b.requestPermission(perm());
  link.take();
  b.handleEvent(ev('tool_done'));
  assert.deepEqual(link.take(), []);
  assert.equal(b.status().pendingAsks, 1);
  assert.equal(b.status().sessions[0]!.state, 'asking');
  b.stop();
});

test('远程批准关闭、或工具需要 updatedInput → 不出卡片，直接回电脑', async () => {
  const off = new Bridge({ config: cfg({ remoteApprove: { enabled: false, allowTools: null } }) });
  const l1 = connect(off);
  assert.deepEqual(await off.requestPermission(perm()).done, { decision: 'fallback', reason: 'disabled' });
  assert.deepEqual(l1.types(), ['session'], '会话状态仍然更新为 asking');

  const b = new Bridge({ config: cfg() });
  const l2 = connect(b);
  assert.deepEqual(await b.requestPermission(perm({ tool: 'ExitPlanMode' })).done, { decision: 'fallback', reason: 'disabled' });
  assert.deepEqual(await b.requestPermission(perm({ tool: 'AskUserQuestion' })).done, { decision: 'fallback', reason: 'disabled' });
  assert.ok(!l2.types().includes('ask'));
});

test('白名单：不在名单里的工具只给「拒绝 / 回电脑」，答 allow 无效', async () => {
  const b = new Bridge({ config: cfg({ remoteApprove: { enabled: true, allowTools: ['Read'] } }) });
  const link = connect(b);
  const { done } = b.requestPermission(perm());
  const ask = link.take().find((m) => m.t === 'ask')!;
  assert.deepEqual(ask.opts, ['deny', 'pc']);
  b.onLine(link, '{"t":"answer","id":"q1","choice":"allow"}');
  assert.deepEqual(await done, { decision: 'fallback', reason: 'not-allowed' });

  const r = b.requestPermission(perm({ tool: 'Read', text: '/etc/hosts' }));
  assert.equal(link.take().find((m) => m.t === 'ask')!.opts, undefined);
  b.onLine(link, '{"t":"answer","id":"q2","choice":"allow"}');
  assert.deepEqual(await r.done, { decision: 'allow' });
});

test('多个授权排队；重连时带着剩余时间重发', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const b = new Bridge({ config: cfg() });
  const link = connect(b);
  b.requestPermission(perm());
  t.mock.timers.tick(10_000);
  b.requestPermission(perm({ key: 'k2', name: 'other', tool: 'Write', text: '/a/b.ts' }));
  link.take();

  const second = new FakeLink('ws#2');
  b.onOpen(second);
  const asks = second.take().filter((m) => m.t === 'ask');
  assert.deepEqual(asks.map((a) => [a.id, a.title, a.ttl]), [['q1', 'Bash', 20], ['q2', 'Write', 30]]);
  b.stop();
});

test('提示：完成、等待输入、ack、用户回到电脑后收起', () => {
  const b = new Bridge({ config: cfg() });
  const link = connect(b);
  b.handleEvent(ev('prompt'));
  b.handleEvent(ev('stop', { text: '第一行\n第二行' }));
  let msgs = link.take();
  assert.deepEqual(msgs[2], { t: 'note', id: 'n1', sid: 's1', kind: 'done', body: '第一行 第二行' });

  b.handleEvent(ev('wait', { text: 'Claude is waiting for your input' }));
  msgs = link.take();
  assert.deepEqual(msgs.map((m) => m.t), ['session', 'note']);
  assert.equal(msgs[1]!.kind, 'input');
  const inputId = String(msgs[1]!.id);

  b.handleEvent(ev('prompt'));
  assert.deepEqual(link.take(), [{ t: 'cancel', id: inputId }, { t: 'session', id: 's1', src: 'claude', name: 'proj', state: 'working' }]);

  // ack 过的提示重连时不再重发
  b.handleEvent(ev('stop'));
  const doneId = String(link.take().find((m) => m.t === 'note')!.id);
  b.onLine(link, JSON.stringify({ t: 'ack', id: doneId }));
  const again = new FakeLink('ws#2');
  b.onOpen(again);
  assert.ok(!again.types().includes('note'));
});

test('refresh 触发立即取数；串口上的噪声被忽略', () => {
  let refreshed = 0;
  const b = new Bridge({ config: cfg(), onRefresh: () => (refreshed += 1) });
  const link = connect(b);
  b.onLine(link, 'I (312) esp_image: segment 0: paddr=00010020');
  b.onLine(link, '{"t":"nonsense"}');
  b.onLine(link, '{"t":"refresh"}');
  assert.equal(refreshed, 1);
  assert.deepEqual(link.take(), []);
});

test('心跳：每 30 秒发 hello；回复过心跳的机器人长时间无响应则视为离线', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const b = new Bridge({ config: cfg() });
  b.start();
  const link = connect(b);

  t.mock.timers.tick(HEARTBEAT_MS);
  assert.deepEqual(link.types(), ['hello']);
  b.onLine(link, '{"t":"hello","v":1,"bat":80}');
  assert.deepEqual(link.take(), [], '心跳的回复不触发全量重发');
  assert.equal(b.status().links[0]!.bat, 80);

  // 之后机器人不再回应
  t.mock.timers.tick(HEARTBEAT_MS * 2);
  assert.equal(b.isOnline(), true);
  t.mock.timers.tick(LIVENESS_TIMEOUT_MS);
  assert.equal(b.isOnline(), false);
  assert.deepEqual(await b.requestPermission(perm()).done, { decision: 'fallback', reason: 'offline' });

  // 重新说话就恢复在线
  b.onLine(link, '{"t":"hello","v":1}');
  assert.equal(b.isOnline(), true);
  b.stop();
});

test('心跳：从不回复心跳的固件不会被误判离线', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const b = new Bridge({ config: cfg() });
  b.start();
  connect(b);
  t.mock.timers.tick(HEARTBEAT_MS * 20);
  assert.equal(b.isOnline(), true);
  b.stop();
});

test('对每个 hello 都回 hello 的机器人不会和 bridge 形成死循环', () => {
  const b = new Bridge({ config: cfg() });
  b.setQuota({ t: 'quota', src: 'codex', win: [{ id: '7d', pct: 11, reset: 200 }], stale: false });
  let helloFromBridge = 0;
  const link: Link = {
    id: 'ws#1',
    kind: 'ws',
    send: (line) => {
      if (line.includes('"t":"hello"')) {
        helloFromBridge += 1;
        assert.ok(helloFromBridge < 5, 'hello 来回超过 5 次');
        b.onLine(link, '{"t":"hello","v":1,"fw":"echo"}');
      }
      return true;
    },
    close: () => {},
  };
  b.onOpen(link);
  assert.equal(helloFromBridge, 1);
  assert.equal(b.isOnline(), true);
});
