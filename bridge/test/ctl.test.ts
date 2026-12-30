/**
 * 控制通道：真实的 Unix socket，机器人用假连接代替。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { Bridge } from '../src/bridge.js';
import { CtlHub, hasOurHooks, integrationDetector } from '../src/ctl.js';
import type { AgentEvent } from '../src/hooks/events.js';
import { startHookServer } from '../src/hooks/server.js';
import { MARKER, STATUSLINE_MARKER } from '../src/install.js';
import { decodeBridgeLine, decodeDeviceLine, encodeLine, redactLine } from '../src/protocol.js';
import type { Link } from '../src/transport/link.js';

class Robot implements Link {
  msgs: Record<string, unknown>[] = [];
  constructor(
    readonly id: string,
    readonly kind: 'serial' | 'ws' = 'serial',
  ) {}
  send(line: string): boolean {
    this.msgs.push(JSON.parse(line) as Record<string, unknown>);
    return true;
  }
  close(): void {}
  take(): Record<string, unknown>[] {
    const m = this.msgs;
    this.msgs = [];
    return m;
  }
}

/** 开过的控制连接：断言失败的测试来不及自己关，留着的话 server.close() 等不到头，整个进程退不出去。 */
const clients = new Set<Client>();

/** 一条控制连接：按行收，发命令。 */
class Client {
  lines: Record<string, unknown>[] = [];
  private buf = '';
  private sock: Socket;
  constructor(path: string) {
    clients.add(this);
    this.sock = connect(path);
    this.sock.setEncoding('utf8');
    this.sock.on('error', () => {});
    this.sock.on('data', (c: string) => {
      this.buf += c;
      for (;;) {
        const i = this.buf.indexOf('\n');
        if (i < 0) break;
        this.lines.push(JSON.parse(this.buf.slice(0, i)) as Record<string, unknown>);
        this.buf = this.buf.slice(i + 1);
      }
    });
  }
  send(req: Record<string, unknown>): void {
    this.sock.write(JSON.stringify({ kind: 'ctl', ...req }) + '\n');
  }
  /** 等到出现满足条件的一行并取走它（以及它之前的）。 */
  async next(pred: (m: Record<string, unknown>) => boolean = () => true, ms = 2000): Promise<Record<string, unknown>> {
    const end = Date.now() + ms;
    for (;;) {
      const i = this.lines.findIndex(pred);
      if (i >= 0) return this.lines.splice(0, i + 1)[i]!;
      if (Date.now() > end) assert.fail(`等待回复超时，目前: ${JSON.stringify(this.lines)}`);
      await sleep(5);
    }
  }
  async cmd(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.send(req);
    return this.next((m) => m.t === 'ok' || m.t === 'err');
  }
  close(): void {
    this.sock.destroy();
  }
}

const ev = (type: AgentEvent['type'], extra: Partial<AgentEvent> = {}): AgentEvent => ({ src: 'claude', key: 'k1', type, name: 'bridge', ...extra });
const perm = (extra: Partial<AgentEvent> = {}) => ev('permission', { tool: 'Bash', text: 'npm run build', ...extra });

let home: string;
let sockPath: string;
let server: Server;
let bridge: Bridge;
let hub: CtlHub;
let robot: Robot;
const config = { askTtlSec: 30, remoteApprove: { enabled: true, allowTools: null as string[] | null }, allowMacApproval: true };
let refreshed = 0;
let wifiCalls: { ssid: string; host: string | null }[] = [];

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'stackchan-ctl-'));
  sockPath = join(home, 'bridge.sock');
  bridge = new Bridge({ config, onChange: () => hub.notify() });
  hub = new CtlHub({
    bridge,
    version: '9.9.9',
    pid: 4242,
    startedAt: 1_800_000_000,
    integrations: () => ({ claudeHooks: true, codexHooks: false, statusline: true }),
    refresh: () => void (refreshed += 1),
    reload: () => ({ applied: ['askTtlSec'], restart: ['ws.port'] }),
    wifi: (ssid, pass, host) => {
      wifiCalls.push({ ssid, host });
      const r = bridge.sendWifi({ t: 'wifi', ssid, pass, host: host ?? '192.168.1.5', port: 8765, key: 'k'.repeat(48) });
      return r.ok ? { ok: true, host: host ?? '192.168.1.5', port: 8765 } : r;
    },
    debounceMs: 20,
  });
  server = await startHookServer(bridge, sockPath, { ctl: hub });
  robot = new Robot('serial#1');
  bridge.onOpen(robot);
  bridge.onLine(robot, '{"t":"hello","v":1,"fw":"0.2.1","bat":90,"vol":4,"dnd":false}');
  robot.take();
});

after(() => {
  for (const c of clients) c.close();
  hub.stop();
  bridge.stop();
  server.close();
  rmSync(home, { recursive: true, force: true });
});

test('subscribe：立刻收到完整快照，格式与约定一致', async () => {
  bridge.setQuota({ t: 'quota', src: 'claude', win: [{ id: '5h', pct: 33, reset: 1_800_000_100 }], stale: false });
  bridge.setQuota({ t: 'quota', src: 'codex', win: [], stale: true, err: 'auth' });
  const c = new Client(sockPath);
  c.send({ op: 'subscribe' });
  const s = await c.next((m) => m.t === 'state');
  assert.deepEqual(Object.keys(s), ['t', 'bridge', 'conns', 'quota', 'sessions', 'asks', 'voice', 'settings', 'integrations', 'wifi', 'pairing', 'ota']);
  assert.deepEqual(s.wifi, { lan: false, mdns: false, robot: null, nets: null, scanning: false });
  assert.deepEqual(s.pairing, []);
  assert.deepEqual(s.ota, { state: 'idle', id: null, pct: null, last: null });
  assert.deepEqual(s.bridge, { version: '9.9.9', pid: 4242, startedAt: 1_800_000_000 });
  assert.deepEqual(s.conns, [{ id: 'serial#1', kind: 'serial', online: true, fw: '0.2.1', bat: 90, pwr: null }]);
  assert.deepEqual(s.quota, [
    { src: 'claude', win: [{ id: '5h', pct: 33, reset: 1_800_000_100 }], stale: false, err: null },
    { src: 'codex', win: [], stale: true, err: 'auth' },
  ]);
  assert.deepEqual(s.sessions, []);
  assert.deepEqual(s.asks, []);
  assert.deepEqual(s.voice, { state: 'idle', target: 'claude', lastText: null, lastReply: null, lastMs: null, err: null, project: null });
  assert.deepEqual(s.settings, { dnd: false, vol: 4, known: true, macApproval: true, remoteApprove: true });
  assert.deepEqual(s.integrations, { claudeHooks: true, codexHooks: false, statusline: true });
  c.close();
});

test('授权出现在快照里；在 Mac 上 allow：hook 得到 allow，机器人收到 cancel，快照里消失', async () => {
  const c = new Client(sockPath);
  c.send({ op: 'subscribe' });
  await c.next((m) => m.t === 'state');
  const before = Math.floor(Date.now() / 1000);
  const { done } = bridge.requestPermission(perm());
  const s = await c.next((m) => m.t === 'state' && (m.asks as unknown[]).length === 1);
  const ask = (s.asks as Record<string, unknown>[])[0]!;
  assert.deepEqual({ ...ask, expiresAt: 0 }, { id: ask.id, src: 'claude', session: 's1', tool: 'Bash', summary: 'npm run build', opts: ['allow', 'deny', 'pc'], expiresAt: 0, voice: false });
  assert.ok((ask.expiresAt as number) >= before + 29 && (ask.expiresAt as number) <= before + 32);
  assert.deepEqual(s.sessions, [{ id: 's1', src: 'claude', name: 'bridge', state: 'asking' }]);
  robot.take();

  // 命令走同一条连接也行
  assert.deepEqual(await c.cmd({ op: 'answer', id: ask.id, choice: 'allow' }), { t: 'ok', op: 'answer' });
  assert.deepEqual(await done, { decision: 'allow' });
  assert.deepEqual(robot.take(), [{ t: 'cancel', id: ask.id }, { t: 'session', id: 's1', src: 'claude', name: 'bridge', state: 'working' }]);
  const s2 = await c.next((m) => m.t === 'state' && (m.asks as unknown[]).length === 0);
  assert.equal((s2.sessions as { state: string }[])[0]!.state, 'working');

  // 再答一次：已经没有这条了
  const again = await c.cmd({ op: 'answer', id: ask.id, choice: 'deny' });
  assert.equal(again.t, 'err');
  assert.equal(again.op, 'answer');
  c.close();
});

test('answer：deny / pc；新连接上发命令也行；参数不对回 err', async () => {
  const one = async (req: Record<string, unknown>) => {
    const c = new Client(sockPath);
    const r = await c.cmd(req);
    c.close();
    return r;
  };
  let p = bridge.requestPermission(perm());
  let id = bridge.ctlState().asks[0]!.id;
  assert.deepEqual(await one({ op: 'answer', id, choice: 'deny' }), { t: 'ok', op: 'answer' });
  assert.deepEqual(await p.done, { decision: 'deny' });

  p = bridge.requestPermission(perm());
  id = bridge.ctlState().asks[0]!.id;
  assert.equal((await one({ op: 'answer', id, choice: 'yes' })).t, 'err');
  assert.equal((await one({ op: 'answer', choice: 'allow' })).t, 'err');
  assert.equal(bridge.ctlState().asks.length, 1, '参数不对时授权还在');
  assert.deepEqual(await one({ op: 'answer', id, choice: 'pc' }), { t: 'ok', op: 'answer' });
  assert.deepEqual(await p.done, { decision: 'fallback', reason: 'pc' });
  assert.equal((await one({ op: 'nope' })).t, 'err');
});

test('answer 受开关管：allowMacApproval / remoteApprove 关掉时回 err，授权仍可由机器人应答；白名单外不能 allow', async () => {
  const c = new Client(sockPath);
  const p = bridge.requestPermission(perm());
  const id = bridge.ctlState().asks[0]!.id;
  config.allowMacApproval = false;
  let r = await c.cmd({ op: 'answer', id, choice: 'allow' });
  assert.equal(r.t, 'err');
  assert.match(String(r.msg), /allowMacApproval/);
  assert.equal(bridge.ctlState().settings.macApproval, false);
  config.allowMacApproval = true;
  config.remoteApprove.enabled = false;
  r = await c.cmd({ op: 'answer', id, choice: 'allow' });
  assert.equal(r.t, 'err');
  assert.match(String(r.msg), /remoteApprove/);
  config.remoteApprove.enabled = true;
  bridge.onLine(robot, `{"t":"answer","id":"${id}","choice":"deny"}`);
  assert.deepEqual(await p.done, { decision: 'deny' });

  config.remoteApprove.allowTools = ['Read'];
  const p2 = bridge.requestPermission(perm());
  const a2 = bridge.ctlState().asks[0]!;
  assert.deepEqual(a2.opts, ['deny', 'pc']);
  r = await c.cmd({ op: 'answer', id: a2.id, choice: 'allow' });
  assert.equal(r.t, 'err');
  assert.equal(bridge.ctlState().asks.length, 1, '不允许的选项不消耗这条授权');
  assert.deepEqual(await c.cmd({ op: 'answer', id: a2.id, choice: 'deny' }), { t: 'ok', op: 'answer' });
  assert.deepEqual(await p2.done, { decision: 'deny' });
  config.remoteApprove.allowTools = null;
  c.close();
});

test('set：转发给机器人；机器人回 cfg 后快照里的 settings 才变', async () => {
  const c = new Client(sockPath);
  c.send({ op: 'subscribe' });
  await c.next((m) => m.t === 'state');
  robot.take();
  assert.deepEqual(await c.cmd({ op: 'set', key: 'vol', value: 2 }), { t: 'ok', op: 'set' });
  assert.deepEqual(await c.cmd({ op: 'set', key: 'dnd', value: true }), { t: 'ok', op: 'set' });
  assert.deepEqual(robot.take(), [
    { t: 'set', k: 'vol', v: 2 },
    { t: 'set', k: 'dnd', v: true },
  ]);
  assert.equal(bridge.ctlState().settings.vol, 4, '机器人还没确认');
  bridge.onLine(robot, '{"t":"cfg","vol":2,"dnd":true}');
  const s = await c.next((m) => m.t === 'state');
  assert.deepEqual(s.settings, { dnd: true, vol: 2, known: true, macApproval: true, remoteApprove: true });

  for (const bad of [{ key: 'vol', value: 6 }, { key: 'vol', value: 1.5 }, { key: 'vol', value: '3' }, { key: 'dnd', value: 1 }, { key: 'brightness', value: 1 }]) {
    assert.equal((await c.cmd({ op: 'set', ...bad })).t, 'err', JSON.stringify(bad));
  }
  assert.deepEqual(robot.take(), [], '不合法的值不转发');
  bridge.onLine(robot, '{"t":"cfg","vol":4,"dnd":false}');
  c.close();
});

test('refresh / reload / snapshot；现有的 status 请求照常', async () => {
  const c = new Client(sockPath);
  const n = refreshed;
  assert.deepEqual(await c.cmd({ op: 'refresh' }), { t: 'ok', op: 'refresh' });
  assert.equal(refreshed, n + 1);
  assert.deepEqual(await c.cmd({ op: 'reload' }), { t: 'ok', op: 'reload', applied: ['askTtlSec'], restart: ['ws.port'] });
  c.send({ op: 'snapshot' });
  assert.equal((await c.next((m) => m.t === 'state')).t, 'state');
  // 同一条连接上发了不是 ctl 的东西：回 err，连接不断
  c['sock'].write('{"kind":"status"}\nnot json\n');
  assert.equal((await c.next((m) => m.t === 'err')).t, 'err');
  assert.equal((await c.next((m) => m.t === 'err')).t, 'err');
  assert.deepEqual(await c.cmd({ op: 'refresh' }), { t: 'ok', op: 'refresh' });
  c.close();

  const reply = await new Promise<string>((resolve) => {
    const s = connect(sockPath);
    let buf = '';
    s.setEncoding('utf8');
    s.on('connect', () => s.write('{"kind":"status"}\n'));
    s.on('data', (d: string) => (buf += d));
    s.on('close', () => resolve(buf));
  });
  const st = JSON.parse(reply) as { links: unknown[]; pendingAsks: number };
  assert.equal(st.links.length, 1);
  assert.equal(st.pendingAsks, 0);
});

test('去抖：一连串变化只推少量快照，最后一条是最新状态；内容没变不推', async () => {
  const c = new Client(sockPath);
  c.send({ op: 'subscribe' });
  await c.next((m) => m.t === 'state');
  for (let i = 0; i < 20; i++) bridge.setQuota({ t: 'quota', src: 'claude', win: [{ id: '5h', pct: 40 + i, reset: 0 }], stale: false });
  await sleep(120);
  const states = c.lines.filter((m) => m.t === 'state');
  assert.ok(states.length >= 1 && states.length <= 2, `推了 ${states.length} 条`);
  assert.equal(((states.at(-1)!.quota as { win: { pct: number }[] }[])[0]!.win[0]!).pct, 59);
  c.lines = [];
  bridge.setQuota({ t: 'quota', src: 'claude', win: [{ id: '5h', pct: 59, reset: 0 }], stale: false });
  await sleep(80);
  assert.deepEqual(c.lines, [], '同样的内容不重复推');
  c.close();
});

test('wifi：只发给串口上的机器人，回复和日志里都没有密码', async () => {
  const logs: string[] = [];
  const b2 = new Bridge({ config, log: (m) => logs.push(m) });
  const usb = new Robot('serial#1', 'serial');
  const net = new Robot('ws#1', 'ws');
  for (const r of [usb, net]) {
    b2.onOpen(r);
    b2.onLine(r, '{"t":"hello","v":1}');
    r.take();
  }
  const msg = { t: 'wifi' as const, ssid: 'Home 2.4G', pass: 'sup3r-s3cret!', host: '192.168.1.5', port: 8765, key: 'a'.repeat(48) };
  assert.deepEqual(b2.sendWifi(msg), { ok: true });
  assert.deepEqual(usb.take(), [msg]);
  assert.deepEqual(net.take(), []);
  assert.ok(!logs.join('\n').includes('sup3r'), '日志里没有密码');
  assert.ok(!logs.join('\n').includes('a'.repeat(48)), '日志里没有配对密钥');
  b2.onClose(usb);
  assert.equal(b2.sendWifi(msg).ok, false, '没有 USB 连接时不发');
  assert.deepEqual(net.take(), []);

  // 经控制通道
  const c = new Client(sockPath);
  wifiCalls = [];
  robot.take();
  const r = await c.cmd({ op: 'wifi', ssid: 'Home 2.4G', pass: 'sup3r-s3cret!' });
  assert.deepEqual(r, { t: 'ok', op: 'wifi', host: '192.168.1.5', port: 8765 });
  assert.ok(!JSON.stringify(r).includes('sup3r'));
  assert.equal(robot.take()[0]!.t, 'wifi');
  assert.equal((await c.cmd({ op: 'wifi', ssid: '', pass: 'x' })).t, 'err');
  assert.equal((await c.cmd({ op: 'wifi', ssid: 'a', pass: 'x'.repeat(64) })).t, 'err');
  assert.equal((await c.cmd({ op: 'wifi', ssid: 'a' })).t, 'err');
  assert.equal(wifiCalls.length, 1);
  c.close();

  // 打码
  const line = encodeLine(msg);
  assert.ok(line.length < 1024);
  assert.equal(redactLine(line), '{"t":"wifi",…已打码…}');
  assert.equal(redactLine('{"t":"cancel","id":"q1"}'), '{"t":"cancel","id":"q1"}');
});

test('机器人不在线时 set 回 err；settings.known 在机器人上报之前是 false', () => {
  const b2 = new Bridge({ config });
  assert.deepEqual(b2.ctlState().settings, { dnd: false, vol: 0, known: false, macApproval: true, remoteApprove: true });
  assert.equal(b2.setDevice('vol', 3).ok, false);
  const r = new Robot('ws#1', 'ws');
  b2.onOpen(r);
  assert.equal(b2.setDevice('vol', 3).ok, false, '连上但没 hello 不算在线');
  b2.onLine(r, '{"t":"hello","v":1,"fw":"x"}');
  assert.equal(b2.ctlState().settings.known, false, '旧固件的 hello 不带 vol / dnd');
  assert.deepEqual(b2.ctlState().conns, [{ id: 'ws#1', kind: 'ws', online: true, fw: 'x', bat: null, pwr: null }]);
  assert.equal(b2.setDevice('vol', 3).ok, true);
});

test('协议：hello 带 vol / dnd、cfg、set、wifi 的编解码', () => {
  assert.deepEqual(decodeDeviceLine('{"t":"hello","v":1,"fw":"0.2.1","bat":90,"vol":5,"dnd":true}'), { t: 'hello', v: 1, fw: '0.2.1', bat: 90, vol: 5, dnd: true });
  assert.deepEqual(decodeDeviceLine('{"t":"hello","v":1,"vol":9,"dnd":"yes"}'), { t: 'hello', v: 1 }, '范围外的值忽略');
  assert.deepEqual(decodeDeviceLine('{"t":"cfg","vol":0,"dnd":false}'), { t: 'cfg', vol: 0, dnd: false });
  assert.deepEqual(decodeDeviceLine('{"t":"cfg","vol":3}'), { t: 'cfg', vol: 3 });
  assert.equal(encodeLine({ t: 'set', k: 'vol', v: 3 }), '{"t":"set","k":"vol","v":3}\n');
  assert.equal(encodeLine({ t: 'set', k: 'dnd', v: true }), '{"t":"set","k":"dnd","v":true}\n');
  assert.deepEqual(decodeBridgeLine('{"t":"set","k":"dnd","v":false}'), { t: 'set', k: 'dnd', v: false });
  assert.equal(decodeBridgeLine('{"t":"set","k":"vol","v":7}'), null);
  assert.equal(encodeLine({ t: 'wifi', ssid: 's', pass: 'p', host: '10.0.0.2', port: 8765, key: 'k' }), '{"t":"wifi","ssid":"s","pass":"p","host":"10.0.0.2","port":8765,"key":"k"}\n');
});

test('集成的安装状态：按文件内容判断，文件变了能看出来', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stackchan-integ-'));
  const claude = join(dir, 'settings.json');
  const codex = join(dir, 'hooks.json');
  const detect = integrationDetector(claude, codex);
  assert.deepEqual(detect(), { claudeHooks: false, codexHooks: false, statusline: false });
  writeFileSync(claude, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `node hook.js claude ${MARKER}` }] }] }, statusLine: { type: 'command', command: 'other' } }));
  writeFileSync(codex, '{ not json');
  assert.deepEqual(detect(), { claudeHooks: true, codexHooks: false, statusline: false });
  await sleep(15);
  writeFileSync(claude, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'someone-else' }] }] }, statusLine: { type: 'command', command: `node statusline.js ${STATUSLINE_MARKER}` } }) + ' ');
  writeFileSync(codex, JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: `node hook.js codex ${MARKER}` }] }] } }));
  assert.deepEqual(detect(), { claudeHooks: false, codexHooks: true, statusline: true });
  assert.equal(hasOurHooks(null), false);
  assert.equal(hasOurHooks({ Stop: 'x' }), false);
  rmSync(dir, { recursive: true, force: true });
});
