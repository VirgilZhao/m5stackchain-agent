/**
 * Wi-Fi 扫描 / 状态上报，和没有 USB 时经 /pair 的配对。
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { Bridge } from '../src/bridge.js';
import { CtlHub } from '../src/ctl.js';
import { PAIR_MAX_PER_MIN, PairingManager } from '../src/pairing.js';
import { decodeBridgeLine, decodeDeviceLine, encodeLine, redactLine } from '../src/protocol.js';
import { SimState, SIM_NETS } from '../src/sim/sim.js';
import type { Link } from '../src/transport/link.js';
import { WsTransport } from '../src/transport/ws.js';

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
const config = { askTtlSec: 30, remoteApprove: { enabled: true, allowTools: null }, allowMacApproval: true };

test('行协议：wifi 的各种形状', () => {
  assert.equal(encodeLine({ t: 'wifi' }), '{"t":"wifi"}\n');
  assert.equal(encodeLine({ t: 'wifi', scan: true }), '{"t":"wifi","scan":true}\n');
  assert.equal(encodeLine({ t: 'wifi', clear: true }), '{"t":"wifi","clear":true}\n');
  assert.deepEqual(decodeDeviceLine('{"t":"wifi","state":"up","ssid":"Home","ip":"192.168.1.37"}'), { t: 'wifi', state: 'up', ssid: 'Home', ip: '192.168.1.37' });
  assert.deepEqual(decodeDeviceLine('{"t":"wifi","state":"none"}'), { t: 'wifi', state: 'none' });
  assert.equal(decodeDeviceLine('{"t":"wifi","state":"weird"}'), null);
  assert.equal(decodeDeviceLine('{"t":"wifi"}'), null);
  assert.deepEqual(decodeDeviceLine('{"t":"wifi","nets":[{"ssid":"Home","rssi":-52,"lock":true},{"ssid":"Open","rssi":-70.4,"lock":false},{"rssi":-1},"x",{"ssid":""}]}'), {
    t: 'wifi',
    nets: [
      { ssid: 'Home', rssi: -52, lock: true },
      { ssid: 'Open', rssi: -70, lock: false },
    ],
  });
  const many = JSON.stringify({ t: 'wifi', nets: Array.from({ length: 20 }, (_, i) => ({ ssid: `n${i}`, rssi: -i, lock: true })) });
  assert.equal((decodeDeviceLine(many) as { nets: unknown[] }).nets.length, 12, '最多 12 个');
  // 机器人上报里就算混进了 pass，也不会被带进状态
  assert.deepEqual(decodeDeviceLine('{"t":"wifi","state":"saved","ssid":"Home","pass":"secret"}'), { t: 'wifi', state: 'saved', ssid: 'Home' });
  assert.deepEqual(decodeBridgeLine('{"t":"wifi"}'), { t: 'wifi' });
  assert.deepEqual(decodeBridgeLine('{"t":"wifi","scan":true}'), { t: 'wifi', scan: true });
  assert.deepEqual(decodeBridgeLine('{"t":"wifi","clear":true}'), { t: 'wifi', clear: true });
  // 打码只针对带密码 / 密钥的那条
  assert.equal(redactLine('{"t":"wifi","scan":true}'), '{"t":"wifi","scan":true}');
  assert.equal(redactLine('{"t":"wifi","state":"up","ssid":"Home"}'), '{"t":"wifi","state":"up","ssid":"Home"}');
  assert.equal(redactLine('{"t":"wifi","ssid":"s","pass":"p","host":"h","port":1,"key":"k"}'), '{"t":"wifi",…已打码…}');
});

test('机器人上线时问 Wi-Fi 状态；上报的状态和扫描结果进快照；扫描 15 秒超时', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let changes = 0;
  const b = new Bridge({ config, onChange: () => void (changes += 1) });
  const hub = new CtlHub({ bridge: b, version: '1', startedAt: 1, net: () => ({ lan: true, mdns: true }) });
  const wifi = () => hub.snapshot().wifi as Record<string, unknown>;
  assert.equal(b.wifiScan().ok, false, '没有机器人');
  assert.equal(b.wifiClear().ok, false);

  const usb = new Robot('serial#1');
  const net = new Robot('ws#1', 'ws');
  b.onOpen(usb);
  b.onLine(usb, '{"t":"hello","v":1}');
  assert.deepEqual(usb.take().at(-1), { t: 'wifi' }, '上线后主动查询');
  assert.deepEqual(wifi(), { lan: true, mdns: true, robot: null, nets: null, scanning: false });
  b.onLine(usb, '{"t":"wifi","state":"none"}');
  assert.deepEqual(wifi().robot, { state: 'none', ssid: null, ip: null });

  b.onOpen(net);
  b.onLine(net, '{"t":"hello","v":1}');
  net.take();
  assert.deepEqual(b.wifiScan(), { ok: true });
  assert.deepEqual(usb.take(), [{ t: 'wifi', scan: true }]);
  assert.deepEqual(net.take(), [], '扫描只发给 USB 上的机器人');
  assert.equal(wifi().scanning, true);
  b.onLine(usb, '{"t":"wifi","nets":[{"ssid":"Home","rssi":-52,"lock":true}]}');
  assert.deepEqual(wifi(), { lan: true, mdns: true, robot: { state: 'none', ssid: null, ip: null }, nets: [{ ssid: 'Home', rssi: -52, lock: true }], scanning: false });

  // 超时
  b.wifiScan();
  assert.equal(wifi().scanning, true);
  const n = changes;
  t.mock.timers.tick(14_999);
  assert.equal(wifi().scanning, true);
  t.mock.timers.tick(2);
  assert.equal(wifi().scanning, false);
  assert.ok(changes > n, '超时也会触发快照');
  assert.deepEqual((wifi().nets as unknown[]).length, 1, '超时保留上一次的结果');

  b.onLine(usb, '{"t":"wifi","state":"up","ssid":"Home","ip":"192.168.1.37"}');
  assert.deepEqual(wifi().robot, { state: 'up', ssid: 'Home', ip: '192.168.1.37' });
  usb.take();
  assert.deepEqual(b.wifiClear(), { ok: true });
  assert.deepEqual(usb.take(), [{ t: 'wifi', clear: true }]);
  b.onLine(usb, '{"t":"wifi","state":"cleared"}');
  assert.deepEqual(wifi().robot, { state: 'cleared', ssid: null, ip: null });

  // ctl
  assert.deepEqual(hub.command({ op: 'wifi-scan' }), { t: 'ok', op: 'wifi-scan' });
  assert.deepEqual(hub.command({ op: 'wifi-clear' }), { t: 'ok', op: 'wifi-clear' });
  b.onClose(usb);
  assert.equal(hub.command({ op: 'wifi-scan' }).t, 'err', '只剩 Wi-Fi 上的机器人时不能扫描');
  assert.equal(hub.command({ op: 'wifi-clear' }).t, 'err');
  assert.equal(hub.command({ op: 'pair', id: 'p1', allow: true }).t, 'err', '没接配对时不支持');
  b.stop();
});

test('模拟器：响应查询、扫描、配网、清除', () => {
  const s = new SimState();
  s.apply('{"t":"wifi"}', 0);
  assert.deepEqual(s.wifiOut.splice(0), [{ t: 'wifi', state: 'none' }]);
  s.apply('{"t":"wifi","scan":true}', 0);
  assert.deepEqual(s.wifiOut.splice(0), [{ t: 'wifi', nets: SIM_NETS }]);
  s.apply('{"t":"wifi","ssid":"Home 2.4G","pass":"pw","host":"192.168.1.5","port":8765,"key":"kkkk"}', 0);
  assert.deepEqual(s.wifiOut.splice(0), [
    { t: 'wifi', state: 'saved', ssid: 'Home 2.4G' },
    { t: 'wifi', state: 'up', ssid: 'Home 2.4G', ip: '192.168.1.37' },
  ]);
  assert.ok(!JSON.stringify(s).includes('"pw"'), '模拟器不保存密码');
  s.apply('{"t":"wifi","clear":true}', 0);
  assert.deepEqual(s.wifiOut.splice(0), [{ t: 'wifi', state: 'cleared' }]);
});

// ---- /pair ----

const KEY = 'k'.repeat(48);

async function rig(over: { lan?: boolean; timeoutMs?: number } = {}) {
  const logs: string[] = [];
  let changes = 0;
  const pairing = new PairingManager({ key: () => KEY, onChange: () => void (changes += 1), log: (m) => logs.push(m), ...(over.timeoutMs ? { timeoutMs: over.timeoutMs } : {}) });
  const opened: string[] = [];
  const t = new WsTransport({ host: '127.0.0.1', port: 0, key: KEY, pairing, lan: over.lan ?? true, log: (m) => logs.push(m) });
  await t.start({ onOpen: (l) => void opened.push(l.id), onLine: () => {}, onClose: () => {} });
  const url = `ws://127.0.0.1:${t.port}`;
  /** 连 /pair；返回收到的消息和关闭事件。 */
  const dial = async (path = '/pair') => {
    const ws = new WebSocket(url + path);
    const msgs: Record<string, unknown>[] = [];
    let closed = false;
    let status = 0;
    ws.on('message', (d: Buffer) => msgs.push(JSON.parse(d.toString()) as Record<string, unknown>));
    ws.on('close', () => (closed = true));
    ws.on('error', (e: Error) => {
      // 握手被拒时 ws 报 "Unexpected server response: 409"
      const m = /response: (\d+)/.exec(e.message);
      if (m) status = Number(m[1]);
      closed = true;
    });
    await new Promise<void>((res) => {
      ws.once('open', () => res());
      ws.once('error', () => res());
      ws.once('close', () => res());
    });
    return { ws, msgs, closed: () => closed, status: () => status };
  };
  const until = async (f: () => boolean, what: string) => {
    const end = Date.now() + 2000;
    while (!f()) {
      if (Date.now() > end) assert.fail(`等待超时: ${what}`);
      await sleep(5);
    }
  };
  return { pairing, t, url, dial, until, logs, opened, changes: () => changes };
}

test('/pair：不带密钥可连，发配对码后出现在列表里；允许后收到密钥并被关闭，之后能用密钥连 /', async () => {
  const r = await rig();
  try {
    const c = await r.dial();
    assert.equal(c.status(), 0);
    c.ws.send('{"t":"hello","v":1}\n'); // /pair 上除 pair 外一律忽略
    c.ws.send('{"t":"pair","code":"12"}\n'); // 配对码不是 4 位数字：忽略
    await sleep(30);
    assert.deepEqual(r.pairing.list(), []);
    assert.deepEqual(r.opened, [], '/pair 上的连接不算机器人连接');
    const before = Math.floor(Date.now() / 1000);
    c.ws.send('{"t":"pair","code":"4821","name":"stackchan","fw":"0.3.0"}\n');
    await r.until(() => r.pairing.list().length === 1, '出现配对请求');
    const p = r.pairing.list()[0]!;
    assert.deepEqual({ ...p, expiresAt: 0 }, { id: 'p1', code: '4821', name: 'stackchan', addr: '127.0.0.1', expiresAt: 0 });
    assert.ok(p.expiresAt >= before + 119 && p.expiresAt <= before + 122);
    c.ws.send('{"t":"pair","code":"0000"}\n'); // 已经有待确认的了：忽略
    await sleep(20);
    assert.equal(r.pairing.list()[0]!.code, '4821');

    // 经控制通道应答
    const b = new Bridge({ config });
    const hub = new CtlHub({ bridge: b, version: '1', startedAt: 1, pairing: () => r.pairing.list(), pair: (id, allow) => r.pairing.answer(id, allow) });
    assert.deepEqual(hub.snapshot().pairing, [p]);
    assert.equal(hub.command({ op: 'pair', id: 'p9', allow: true }).t, 'err');
    assert.equal(hub.command({ op: 'pair', id: 'p1' }).t, 'err');
    assert.deepEqual(hub.command({ op: 'pair', id: 'p1', allow: true }), { t: 'ok', op: 'pair' });
    await r.until(() => c.closed(), '连接被关闭');
    assert.deepEqual(c.msgs, [{ t: 'pair', ok: true, key: KEY }]);
    assert.deepEqual(r.pairing.list(), []);
    assert.equal(hub.command({ op: 'pair', id: 'p1', allow: true }).t, 'err', '不能答两次');
    assert.ok(!r.logs.join('\n').includes(KEY), '日志里没有密钥');
    assert.ok(r.changes() >= 2);

    const ok = new WebSocket(r.url, { headers: { 'X-StackChan-Key': (c.msgs[0] as { key: string }).key } });
    await once(ok, 'open');
    await r.until(() => r.opened.length === 1, '正式连接');
    ok.terminate();
    // / 路径的密钥校验不变
    const bad = new WebSocket(r.url);
    const [err] = (await once(bad, 'error')) as [Error];
    assert.match(err.message, /401/);
  } finally {
    await r.t.stop();
  }
});

test('/pair：拒绝、超时、机器人自己断开', async () => {
  const r = await rig({ timeoutMs: 80 });
  try {
    let c = await r.dial();
    c.ws.send('{"t":"pair","code":"1111"}\n');
    await r.until(() => r.pairing.list().length === 1, '请求 1');
    assert.equal(r.pairing.list()[0]!.name, 'stackchan', '没带名字时用默认的');
    assert.equal(r.pairing.answer(r.pairing.list()[0]!.id, false), true);
    await r.until(() => c.closed(), '拒绝后关闭');
    assert.deepEqual(c.msgs, [{ t: 'pair', ok: false }]);

    c = await r.dial();
    c.ws.send('{"t":"pair","code":"2222"}\n');
    await r.until(() => r.pairing.list().length === 1, '请求 2');
    await r.until(() => c.closed(), '超时后关闭');
    assert.deepEqual(c.msgs, [{ t: 'pair', ok: false }]);
    assert.deepEqual(r.pairing.list(), []);

    c = await r.dial();
    c.ws.send('{"t":"pair","code":"3333"}\n');
    await r.until(() => r.pairing.list().length === 1, '请求 3');
    c.ws.terminate();
    await r.until(() => r.pairing.list().length === 0, '断开后请求消失');
  } finally {
    await r.t.stop();
  }
});

test('/pair：同时只留一个；每个地址每分钟最多 3 次；只监听本机时 403', async () => {
  const r = await rig();
  try {
    const a = await r.dial();
    a.ws.send('{"t":"pair","code":"1111"}\n');
    await r.until(() => r.pairing.list().length === 1, '请求');
    const b = await r.dial(); // 第 2 次：已有待确认的
    await r.until(() => b.closed(), '第二个被拒');
    assert.equal(b.status(), 409);
    assert.equal(r.pairing.list()[0]!.code, '1111', '原来的请求不受影响');
    const c = await r.dial(); // 第 3 次
    await r.until(() => c.closed(), '第三个被拒');
    assert.equal(c.status(), 409);
    const d = await r.dial(); // 第 4 次：超过限速
    await r.until(() => d.closed(), '第四个被限速');
    assert.equal(d.status(), 429);
    a.ws.terminate();
  } finally {
    await r.t.stop();
  }
  // 限速按时间窗口放开
  let now = 0;
  const pm = new PairingManager({ key: () => KEY, now: () => now });
  for (let i = 0; i < PAIR_MAX_PER_MIN; i++) assert.equal(pm.allowAttempt('10.0.0.9'), true);
  assert.equal(pm.allowAttempt('10.0.0.9'), false);
  assert.equal(pm.allowAttempt('10.0.0.8'), true, '按来源地址分别计');
  now = 61_000;
  assert.equal(pm.allowAttempt('10.0.0.9'), true);

  const local = await rig({ lan: false });
  try {
    const c = await local.dial();
    await local.until(() => c.closed(), '被拒');
    assert.equal(c.status(), 403);
  } finally {
    await local.t.stop();
  }
  // 没给 lan 时按 host 判断：127.0.0.1 = 只监听本机
  const t2 = new WsTransport({ host: '127.0.0.1', port: 0, key: KEY, pairing: new PairingManager({ key: () => KEY }) });
  await t2.start({ onOpen: () => {}, onLine: () => {}, onClose: () => {} });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${t2.port}/pair`);
    const [err] = (await once(ws, 'error')) as [Error];
    assert.match(err.message, /403/);
  } finally {
    await t2.stop();
  }
});

test('wifi-setup --enable-lan：ws.host 和 ws.mdns 一起开，其他配置不动；再运行一次不重复改', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
  const home = mkdtempSync(join(tmpdir(), 'sc-lan-'));
  const run = (): string => execFileSync(process.execPath, [cli, 'wifi-setup', '--enable-lan'], { env: { ...process.env, STACKCHAN_AGENT_HOME: home }, encoding: 'utf8' });
  const read = (): Record<string, unknown> => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as Record<string, unknown>;
  try {
    // 没有配置文件：新建。
    let out = run();
    assert.deepEqual(read(), { ws: { host: '0.0.0.0', mdns: true } });
    assert.match(out, /ws\.host/);
    assert.match(out, /ws\.mdns/);
    assert.match(out, /广播/, '输出里说明 mDNS 是干什么的');
    assert.match(run(), /没有改动/);

    // 今天的情况：host 已经改过了，但 mdns 没开。
    writeFileSync(join(home, 'config.json'), JSON.stringify({ askTtlSec: 20, ws: { host: '0.0.0.0', port: 9000 } }));
    out = run();
    assert.deepEqual(read(), { askTtlSec: 20, ws: { host: '0.0.0.0', port: 9000, mdns: true } });
    assert.match(out, /ws\.mdns/);
    assert.doesNotMatch(out, /ws\.host 改成/);

    writeFileSync(join(home, 'config.json'), JSON.stringify({ ws: { host: '127.0.0.1', mdns: false } }));
    run();
    assert.deepEqual(read(), { ws: { host: '0.0.0.0', mdns: true } });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
