/**
 * 无线升级和调试命令转发：真的 Bridge / OtaManager / WsTransport（127.0.0.1 上的临时端口），
 * 机器人用假连接加模拟器的下载代码代替。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { Bridge } from '../src/bridge.js';
import { CtlHub } from '../src/ctl.js';
import { startHookServer } from '../src/hooks/server.js';
import { OtaManager, type OtaDeps } from '../src/ota.js';
import { rgb565Png, rgb565ToRgb } from '../src/png.js';
import { decodeBridgeLine, decodeDeviceLine, encodeDeviceLine, encodeLine, redactLine, type DeviceMsg, type OtaStartMsg } from '../src/protocol.js';
import { runSimOta } from '../src/sim/ota-client.js';
import { SimState, simShotRow } from '../src/sim/sim.js';
import type { Link } from '../src/transport/link.js';
import { WsTransport } from '../src/transport/ws.js';

const KEY = 'k'.repeat(48);
const home = mkdtempSync(join(tmpdir(), 'stackchan-ota-'));
const FW = Buffer.alloc(300_000);
for (let i = 0; i < FW.length; i++) FW[i] = (i * 31 + (i >> 8)) & 0xff;
const FW_PATH = join(home, 'firmware.bin');
writeFileSync(FW_PATH, FW);
const FW_SHA = createHash('sha256').update(FW).digest('hex');

const cleanup: (() => unknown)[] = [];
after(async () => {
  for (const c of cleanup.reverse()) await c();
  rmSync(home, { recursive: true, force: true });
});

class Robot implements Link {
  msgs: Record<string, unknown>[] = [];
  constructor(
    readonly id: string,
    readonly kind: 'serial' | 'ws' = 'ws',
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

interface Rig {
  bridge: Bridge;
  ota: OtaManager;
  ws: WsTransport;
  robot: Robot;
  logs: string[];
  clock: { ms: number };
  env: { lan: boolean; voiceBusy: boolean; isLan: boolean };
  /** 机器人发一行给 bridge。 */
  rx: (msg: DeviceMsg | string) => void;
}

async function rig(kind: 'serial' | 'ws' = 'ws', extra: Partial<OtaDeps> = {}): Promise<Rig> {
  const logs: string[] = [];
  const clock = { ms: Date.now() };
  const env = { lan: true, voiceBusy: false, isLan: true };
  const bridge = new Bridge({ config: { askTtlSec: 30, remoteApprove: { enabled: true, allowTools: null } }, log: (m) => logs.push(m) });
  let port = 0;
  const ota = new OtaManager({
    link: () => bridge.primaryLink(),
    send: (id, msg) => bridge.sendTo(id, msg),
    pendingAsks: () => bridge.status().pendingAsks,
    voiceBusy: () => env.voiceBusy,
    net: () => ({ enabled: true, lan: env.lan, host: env.lan ? '127.0.0.1' : null, port }),
    now: () => clock.ms,
    log: (m) => logs.push(m),
    ...extra,
  });
  bridge.setOta(ota);
  const ws = new WsTransport({ host: '127.0.0.1', port: 0, key: KEY, firmware: ota, log: (m) => logs.push(m), lanCheck: () => env.isLan });
  await ws.start(bridge);
  port = ws.port;
  cleanup.push(() => ws.stop(), () => ota.stop(), () => bridge.stop());
  const robot = new Robot(`${kind}#1`, kind);
  bridge.onOpen(robot);
  const rx = (msg: DeviceMsg | string): void => bridge.onLine(robot, typeof msg === 'string' ? msg : encodeDeviceLine(msg).trim());
  rx('{"t":"hello","v":1,"fw":"0.3.0","bat":80}');
  robot.take();
  return { bridge, ota, ws, robot, logs, clock, env, rx };
}

function httpGet(port: number, path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; body: Buffer; length: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), length: res.headers['content-length'] }));
    });
    req.on('error', reject);
    req.end();
  });
}

const auth = { Authorization: `Bearer ${KEY}` };
const startMsg = (r: Rig): OtaStartMsg => {
  const m = r.robot.take().find((x) => x.t === 'ota');
  assert.ok(m, '机器人应当收到 ota start');
  return m as unknown as OtaStartMsg;
};
const noSecrets = (r: Rig, token: string): void => {
  const all = r.logs.join('\n');
  assert.ok(!all.includes(token), '日志里不能有下载口令');
  assert.ok(!all.includes(KEY), '日志里不能有配对密钥');
};

test('升级全程：发 start、机器人真的来下载、进度、done、重新上线后报新旧版本', async () => {
  const r = await rig();
  const res = r.ota.start(FW_PATH);
  assert.deepEqual(res, { ok: true, id: 1, size: FW.length, sha256: FW_SHA, host: '127.0.0.1', port: r.ws.port, from: '0.3.0' });
  const m = startMsg(r);
  assert.deepEqual({ ...m, path: '' }, { t: 'ota', op: 'start', host: '127.0.0.1', port: r.ws.port, path: '', size: FW.length, sha256: FW_SHA });
  assert.match(m.path, /^\/fw\/[0-9a-f]{48}$/, '口令至少 16 字节的随机数');
  assert.deepEqual(r.ota.state(), { state: 'downloading', id: 1, pct: 0, last: null });

  // 模拟器的下载代码照这条消息去拉固件，回报经假连接送回 bridge。
  const reports: DeviceMsg[] = [];
  const ok = await runSimOta(m, KEY, (d) => {
    reports.push(d);
    r.rx(d);
  });
  assert.equal(ok, true);
  assert.deepEqual(reports[0], { t: 'ota', op: 'prog', pct: 0 });
  assert.deepEqual(reports.slice(-2), [{ t: 'ota', op: 'prog', pct: 100 }, { t: 'ota', op: 'done' }]);
  assert.deepEqual(r.ota.state(), { state: 'rebooting', id: 1, pct: 100, last: null });

  // 下载完口令就作废。
  assert.equal((await httpGet(r.ws.port, m.path, auth)).status, 404);

  // 机器人重启后主动 hello，带新版本号。
  r.rx('{"t":"hello","v":1,"fw":"0.4.0","bat":80}');
  const st = r.ota.state();
  assert.equal(st.state, 'idle');
  assert.deepEqual({ ...st.last, at: 0 }, { id: 1, ok: true, why: null, from: '0.3.0', to: '0.4.0', at: 0 });
  assert.ok(r.logs.some((l) => l.includes('升级 #1 完成：固件 0.3.0 → 0.4.0')));
  noSecrets(r, m.path.slice(4));
});

test('下载：密钥不对 401、口令不对 404、带 Content-Length 的整文件、口令只能用一次、不是 GET 405', async () => {
  const r = await rig();
  r.ota.start(FW_PATH);
  const m = startMsg(r);
  assert.equal((await httpGet(r.ws.port, m.path)).status, 401, '没带密钥');
  assert.equal((await httpGet(r.ws.port, m.path, { Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await httpGet(r.ws.port, '/fw/' + '0'.repeat(48), auth)).status, 404, '口令不对');
  assert.equal((await httpGet(r.ws.port, '/fw/', auth)).status, 404, '空口令');
  assert.equal((await httpGet(r.ws.port, m.path, auth, 'POST')).status, 405);
  // 上面这些失败都没有把口令用掉。
  const good = await httpGet(r.ws.port, m.path, auth);
  assert.equal(good.status, 200);
  assert.equal(good.length, String(FW.length));
  assert.ok(good.body.equals(FW));
  assert.equal((await httpGet(r.ws.port, m.path, auth)).status, 404, '用过就作废');
  // 其他路径照旧。
  assert.equal((await httpGet(r.ws.port, '/', auth)).status, 426);
  const rejects = r.logs.filter((l) => l.startsWith('固件下载被拒绝'));
  assert.ok(rejects.some((l) => l.includes('401')) && rejects.some((l) => l.includes('404')));
  assert.ok(rejects.every((l) => l.includes('来自 127.0.0.1')));
  noSecrets(r, m.path.slice(4));
});

test('下载：来源不是局域网地址 403（即使密钥和口令都对），口令不被用掉', async () => {
  const r = await rig();
  r.ota.start(FW_PATH);
  const m = startMsg(r);
  r.env.isLan = false;
  assert.equal((await httpGet(r.ws.port, m.path, auth)).status, 403);
  r.env.isLan = true;
  assert.equal((await httpGet(r.ws.port, m.path, auth)).status, 200);
});

test('口令过期：10 分钟后 404；升级结束（失败）后口令也作废', async () => {
  // 把总时限放长，单看口令自己的有效期。
  const r = await rig('ws', { timeoutMs: 3_600_000 });
  r.ota.start(FW_PATH);
  const m = startMsg(r);
  r.clock.ms += 10 * 60_000 + 1;
  assert.equal((await httpGet(r.ws.port, m.path, auth)).status, 404, '过期');
  r.rx({ t: 'ota', op: 'err', why: 'http' });

  r.clock.ms += 1000;
  assert.equal(r.ota.start(FW_PATH).ok, true);
  const m2 = startMsg(r);
  assert.notEqual(m2.path, m.path, '每次都是新口令');
  r.rx({ t: 'ota', op: 'err', why: 'battery' });
  assert.equal((await httpGet(r.ws.port, m2.path, auth)).status, 404, '失败后作废');
  assert.deepEqual({ ...r.ota.state().last, at: 0 }, { id: 2, ok: false, why: 'battery', from: '0.3.0', to: null, at: 0 });
});

test('失败路径：机器人回 err；下载内容不对回 sha；模拟器按 --ota-fail 回报', async () => {
  const r = await rig();
  r.ota.start(FW_PATH);
  let m = startMsg(r);
  r.rx({ t: 'ota', op: 'prog', pct: 35 });
  assert.equal(r.ota.state().pct, 35);
  r.rx({ t: 'ota', op: 'err', why: 'write' });
  assert.deepEqual({ ...r.ota.state(), last: null }, { state: 'idle', id: null, pct: null, last: null });
  assert.equal(r.ota.state().last?.why, 'write');
  // 结束之后迟到的回报不改结果。
  r.rx({ t: 'ota', op: 'done' });
  r.rx('{"t":"hello","v":1,"fw":"9.9.9"}');
  assert.equal(r.ota.state().last?.ok, false);

  // 机器人算出的校验和对不上（这里让它拿错的期望值去比）。
  r.ota.start(FW_PATH);
  m = startMsg(r);
  assert.equal(await runSimOta({ ...m, sha256: 'f'.repeat(64) }, KEY, (d) => r.rx(d)), false);
  assert.equal(r.ota.state().last?.why, 'sha');

  r.ota.start(FW_PATH);
  m = startMsg(r);
  assert.equal(await runSimOta(m, KEY, (d) => r.rx(d), { fail: 'nowifi' }), false);
  assert.equal(r.ota.state().last?.why, 'nowifi');
  assert.equal(r.ota.state().last?.id, 3);
});

test('拒绝开始：只监听本机、不在线、已有升级、有待答授权、语音进行中、路径不对', async () => {
  const r = await rig();
  const msg = (x: unknown): string => {
    const res = r.ota.start(x);
    assert.equal(res.ok, false);
    return res.ok ? '' : res.msg;
  };
  assert.match(msg('firmware.bin'), /绝对路径/);
  assert.match(msg(42), /绝对路径/);
  assert.match(msg(join(home, 'nope.bin')), /读不了/);
  assert.match(msg(home), /不是文件/);

  r.env.lan = false;
  assert.match(msg(FW_PATH), /只监听本机.*wifi-setup --enable-lan/);
  r.env.lan = true;

  r.env.voiceBusy = true;
  assert.match(msg(FW_PATH), /语音/);
  r.env.voiceBusy = false;

  const ask = r.bridge.requestPermission({ src: 'claude', key: 'k1', type: 'permission', name: 'p', tool: 'Bash', text: 'ls' });
  assert.match(msg(FW_PATH), /授权/);
  ask.cancel();
  await ask.done;

  assert.equal(r.ota.start(FW_PATH).ok, true);
  assert.match(msg(FW_PATH), /已经有一个升级/);
  r.rx({ t: 'ota', op: 'err', why: 'busy' });

  r.bridge.onClose(r.robot);
  assert.match(msg(FW_PATH), /不在线/);
  assert.equal(r.robot.take().filter((x) => x.t === 'ota').length, 1, '被拒绝的那几次什么都没发给机器人');
});

test('超时：一直没有结果算失败；报了 done 但没等到重新上线也算失败', async () => {
  const r = await rig('ws', { timeoutMs: 60 });
  r.ota.start(FW_PATH);
  await sleep(120);
  assert.deepEqual({ ...r.ota.state().last, at: 0 }, { id: 1, ok: false, why: 'timeout', from: '0.3.0', to: null, at: 0 });

  r.ota.start(FW_PATH);
  r.rx({ t: 'ota', op: 'done' });
  assert.equal(r.ota.state().state, 'rebooting');
  await sleep(120);
  assert.equal(r.ota.state().last?.why, 'timeout');
  assert.ok(r.logs.some((l) => l.includes('没有等到它重新上线')));
});

test('重新上线的判断：新连接上的 hello 算；同一条连接上马上回的心跳不算，过一阵还在回才算', async () => {
  const r = await rig('ws', { timeoutMs: 3_600_000 });
  r.ota.start(FW_PATH);
  r.rx({ t: 'ota', op: 'done' });
  // 机器人断开，重连后在新连接上 hello（版本号没变也算，比如重刷同一版）。
  r.bridge.onClose(r.robot);
  const again = new Robot('ws#2');
  r.bridge.onOpen(again);
  r.bridge.onLine(again, '{"t":"hello","v":1,"fw":"0.3.0"}');
  assert.deepEqual({ ...r.ota.state().last, at: 0 }, { id: 1, ok: true, why: null, from: '0.3.0', to: '0.3.0', at: 0 });

  // 连接没断（比如中间隔着串口代理）：马上回的心跳不算数，过了 10 秒还在回心跳才算回来了。
  r.ota.start(FW_PATH);
  again.take();
  r.bridge.onLine(again, '{"t":"ota","op":"done"}');
  r.ota.onHello({ fw: '0.3.0', fresh: false });
  assert.equal(r.ota.state().state, 'rebooting');
  r.clock.ms += 10_000;
  r.ota.onHello({ fw: '0.3.0', fresh: false });
  assert.equal(r.ota.state().last?.id, 2);
  assert.equal(r.ota.state().last?.ok, true);

  // 版本号变了：不管是不是心跳回复都算。
  r.ota.start(FW_PATH);
  r.bridge.onLine(again, '{"t":"ota","op":"done"}');
  r.ota.onHello({ fw: '0.4.0', fresh: false });
  assert.deepEqual({ ...r.ota.state().last, at: 0 }, { id: 3, ok: true, why: null, from: '0.3.0', to: '0.4.0', at: 0 });
});

test('快照里的 ota 段；ctl 的 ota 命令', async () => {
  const r = await rig();
  const hub = new CtlHub({ bridge: r.bridge, version: '1', startedAt: 0, ota: r.ota });
  assert.deepEqual(hub.snapshot().ota, { state: 'idle', id: null, pct: null, last: null });
  assert.deepEqual(new CtlHub({ bridge: r.bridge, version: '1', startedAt: 0 }).snapshot().ota, { state: 'idle', id: null, pct: null, last: null });
  assert.deepEqual(new CtlHub({ bridge: r.bridge, version: '1', startedAt: 0 }).command({ op: 'ota', path: FW_PATH }), { t: 'err', op: 'ota', msg: '不支持' });
  assert.equal(hub.command({ op: 'ota' }).t, 'err');
  assert.deepEqual(hub.command({ op: 'ota', path: FW_PATH }), { t: 'ok', op: 'ota', id: 1, size: FW.length, sha256: FW_SHA, host: '127.0.0.1', port: r.ws.port, from: '0.3.0' });
  r.rx({ t: 'ota', op: 'prog', pct: 40 });
  assert.deepEqual(hub.snapshot().ota, { state: 'downloading', id: 1, pct: 40, last: null });
});

// ---- 调试命令转发 ----

test('dbg：原样转发，收集 waitMs 内的回复；回复和命令都不进日志', async () => {
  const r = await rig('serial');
  const p = r.bridge.dbg({ cmd: 'mood', v: 3, t: 'x' }, 80);
  assert.deepEqual(r.robot.take(), [{ cmd: 'mood', v: 3, t: 'dbg' }]);
  r.rx('{"t":"dbg","cmd":"mood","v":3}');
  r.rx('{"t":"dbg","cmd":"info","secret-on-screen":"hunter2"}');
  assert.deepEqual(await p, {
    ok: true,
    lines: [
      { cmd: 'mood', v: 3 },
      { cmd: 'info', 'secret-on-screen': 'hunter2' },
    ],
  });
  // 没人在等的时候收到 dbg / shot：悄悄丢掉，不报错、不记日志。
  r.rx('{"t":"dbg","cmd":"late"}');
  r.rx({ t: 'shot', y: 0, d: simShotRow(0).toString('base64') });
  r.rx({ t: 'shot', end: true });
  const all = r.logs.join('\n');
  assert.ok(!all.includes('mood') && !all.includes('hunter2') && !all.includes('late'));
  assert.deepEqual(await r.bridge.dbg({ cmd: 'x' }, 0), { ok: true, lines: [] });
});

test('dbg：参数不对、机器人不在线、命令太长', async () => {
  const r = await rig('serial');
  assert.deepEqual(await r.bridge.dbg('tap', 10), { ok: false, msg: 'msg 要是一个 JSON 对象' });
  assert.deepEqual(await r.bridge.dbg({ v: 1 }, 10), { ok: false, msg: 'msg 里要有 cmd' });
  assert.equal((await r.bridge.dbg({ cmd: 'keys', s: 'x'.repeat(2000) }, 10)).ok, false);
  r.bridge.onClose(r.robot);
  assert.deepEqual(await r.bridge.dbg({ cmd: 'info' }, 10), { ok: false, msg: '机器人不在线' });
  assert.deepEqual(r.robot.take(), []);
});

test('hold：机器人经 WebSocket 连着时拒绝转发；经 USB 时转发；两条都在线时走 USB', async () => {
  const w = await rig('ws');
  for (const cmd of ['hold', ' HOLD ']) {
    const res = await w.bridge.dbg({ cmd }, 10);
    assert.equal(res.ok, false);
    assert.match(res.ok ? '' : res.msg, /hold/);
  }
  assert.deepEqual(w.robot.take(), [], '什么都没发给机器人');
  // 别的调试命令在 WebSocket 上照常转发。
  assert.equal((await w.bridge.dbg({ cmd: 'holdpv', v: 300 }, 0)).ok, true);
  assert.deepEqual(w.robot.take(), [{ cmd: 'holdpv', v: 300, t: 'dbg' }]);

  const s = await rig('serial');
  assert.equal((await s.bridge.dbg({ cmd: 'hold' }, 0)).ok, true);
  assert.deepEqual(s.robot.take(), [{ cmd: 'hold', t: 'dbg' }]);

  // 同一台机器人两条连接都在：命令走 USB。
  const usb = new Robot('serial#9', 'serial');
  w.bridge.onOpen(usb);
  w.bridge.onLine(usb, '{"t":"hello","v":1,"fw":"0.3.0"}');
  usb.take();
  assert.deepEqual(w.bridge.primaryLink(), { id: 'serial#9', kind: 'serial', fw: '0.3.0' });
  assert.equal((await w.bridge.dbg({ cmd: 'hold' }, 0)).ok, true);
  assert.deepEqual(usb.take(), [{ cmd: 'hold', t: 'dbg' }]);
  assert.deepEqual(w.robot.take(), []);
});

test('截屏：收齐 240 行存成 PNG，像素换算和 proxy.py 一致；少行、超时前重复请求会报错', async () => {
  const r = await rig('serial');
  const p = r.bridge.shot(false);
  assert.deepEqual(r.robot.take(), [{ cmd: 'shot', t: 'dbg' }]);
  assert.deepEqual(await r.bridge.shot(false), { ok: false, msg: '已经有一个截屏在进行' });
  // 行可以乱序到。
  for (let y = 239; y >= 0; y--) r.rx({ t: 'shot', y, d: simShotRow(y).toString('base64') });
  r.rx({ t: 'shot', end: true });
  const res = await p;
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.pixels.length, 320 * 240 * 2);
  assert.ok(res.pixels.subarray(320 * 2 * 7, 320 * 2 * 8).equals(simShotRow(7)));

  const png = rgb565Png(res.pixels, 320, 240);
  assert.equal(png.subarray(0, 8).toString('latin1'), '\x89PNG\r\n\x1a\n');
  assert.equal(png.readUInt32BE(16), 320);
  assert.equal(png.readUInt32BE(20), 240);
  assert.deepEqual([...png.subarray(24, 26)], [8, 2], '8 位真彩色');
  const idatLen = png.readUInt32BE(33);
  assert.equal(png.subarray(37, 41).toString('latin1'), 'IDAT');
  const raw = inflateSync(png.subarray(41, 41 + idatLen));
  assert.equal(raw.length, 240 * (1 + 320 * 3));
  // 第 239 行最后一个像素：r=31 g=63 b=15 → 255, 255, 15*255//31 = 123。
  assert.deepEqual([...raw.subarray(raw.length - 3)], [255, 255, 123]);
  // 0xF800 小端是纯红；0x07E0 纯绿；0x001F 纯蓝。
  assert.deepEqual([...rgb565ToRgb(Buffer.from([0x00, 0xf8, 0xe0, 0x07, 0x1f, 0x00, 0x10, 0x84]))], [255, 0, 0, 0, 255, 0, 0, 0, 255, 131, 129, 131]);

  // --lcd 发的是 lcdshot；少了行就报错，不存半张图。
  const q = r.bridge.shot(true);
  assert.deepEqual(r.robot.take(), [{ cmd: 'lcdshot', t: 'dbg' }]);
  for (let y = 0; y < 100; y++) r.rx({ t: 'shot', y, d: simShotRow(y).toString('base64') });
  r.rx('{"t":"shot","end":1}');
  assert.deepEqual(await q, { ok: false, msg: '截屏不完整：只收到 100 行' });
  assert.ok(!r.logs.join('\n').includes('shot'), '截屏行不进日志');
});

test('ctl 通道上的 dbg / shot / ota（真实的 Unix socket）', async () => {
  const r = await rig('ws');
  const hub = new CtlHub({ bridge: r.bridge, version: '1', startedAt: 0, ota: r.ota, debounceMs: 10 });
  const sockPath = join(home, 'ctl.sock');
  const server: Server = await startHookServer(r.bridge, sockPath, { ctl: hub });
  const sock = connect(sockPath);
  cleanup.push(() => sock.destroy(), () => hub.stop(), () => server.close());
  sock.setEncoding('utf8');
  let buf = '';
  sock.on('data', (c: string) => (buf += c));
  const ask = async (req: Record<string, unknown>): Promise<Record<string, unknown>> => {
    sock.write(JSON.stringify({ kind: 'ctl', ...req }) + '\n');
    for (let i = 0; i < 400; i++) {
      const n = buf.indexOf('\n');
      if (n >= 0) {
        const line = buf.slice(0, n);
        buf = buf.slice(n + 1);
        return JSON.parse(line) as Record<string, unknown>;
      }
      await sleep(5);
    }
    return assert.fail('等回复超时');
  };

  const hold = await ask({ op: 'dbg', msg: { cmd: 'hold' }, waitMs: 10 });
  assert.equal(hold.t, 'err');
  assert.equal(hold.op, 'dbg');

  setTimeout(() => r.rx('{"t":"dbg","cmd":"info","fw":"0.3.0"}'), 10);
  assert.deepEqual(await ask({ op: 'dbg', msg: { cmd: 'info' }, waitMs: 60 }), { t: 'ok', op: 'dbg', lines: [{ cmd: 'info', fw: '0.3.0' }] });

  setTimeout(() => {
    for (let y = 0; y < 240; y++) r.rx({ t: 'shot', y, d: simShotRow(y).toString('base64') });
    r.rx({ t: 'shot', end: true });
  }, 10);
  const shot = await ask({ op: 'shot', lcd: true });
  assert.deepEqual({ ...shot, d: '' }, { t: 'ok', op: 'shot', w: 320, h: 240, fmt: 'rgb565le', d: '' });
  assert.equal(Buffer.from(String(shot.d), 'base64').length, 320 * 240 * 2);

  const o = await ask({ op: 'ota', path: FW_PATH });
  assert.equal(o.t, 'ok');
  const snap = await ask({ op: 'snapshot' });
  assert.deepEqual(snap.ota, { state: 'downloading', id: 1, pct: 0, last: null });
});

// ---- 协议和模拟器 ----

test('协议：ota / dbg / shot 的编解码；ota 的 path 在日志里打码', () => {
  const start: OtaStartMsg = { t: 'ota', op: 'start', host: '192.168.1.5', port: 8765, path: '/fw/' + 'ab'.repeat(24), size: 1234, sha256: 'a'.repeat(64) };
  const line = encodeLine(start);
  assert.deepEqual(decodeBridgeLine(line.trim()), start);
  assert.ok(!redactLine(line).includes('abab'));
  assert.ok(redactLine(line).includes('"size":1234'));
  assert.equal(decodeBridgeLine('{"t":"ota","op":"start","host":"h","port":1,"path":"/fw/x","size":1,"sha256":"xyz"}'), null);

  assert.deepEqual(decodeDeviceLine('{"t":"ota","op":"prog","pct":41.6}'), { t: 'ota', op: 'prog', pct: 42 });
  assert.deepEqual(decodeDeviceLine('{"t":"ota","op":"prog","pct":400}'), { t: 'ota', op: 'prog', pct: 100 });
  assert.deepEqual(decodeDeviceLine('{"t":"ota","op":"err","why":"sha"}'), { t: 'ota', op: 'err', why: 'sha' });
  assert.deepEqual(decodeDeviceLine('{"t":"ota","op":"err","why":"<b>x</b>"}'), { t: 'ota', op: 'err', why: 'unknown' });
  assert.deepEqual(decodeDeviceLine('{"t":"ota","op":"done"}'), { t: 'ota', op: 'done' });
  assert.equal(decodeDeviceLine('{"t":"ota","op":"start"}'), null);
  assert.equal(decodeDeviceLine('{"t":"ota","op":"prog"}'), null);

  assert.equal(encodeLine({ t: 'dbg', body: { cmd: 'tap', x: 10, y: 20 } }), '{"cmd":"tap","x":10,"y":20,"t":"dbg"}\n');
  assert.deepEqual(decodeDeviceLine('{"t":"dbg","cmd":"info","rus":123}'), { t: 'dbg', body: { cmd: 'info', rus: 123 } });
  assert.deepEqual(decodeBridgeLine('{"t":"dbg","cmd":"tap","x":1}'), { t: 'dbg', body: { cmd: 'tap', x: 1 } });

  const d = simShotRow(3).toString('base64');
  assert.deepEqual(decodeDeviceLine(`{"t":"shot","y":3,"d":"${d}"}`), { t: 'shot', y: 3, d });
  assert.ok(Buffer.byteLength(encodeDeviceLine({ t: 'shot', y: 239, d })) <= 1024, '一行截屏放得进 1 KB');
  assert.deepEqual(decodeDeviceLine('{"t":"shot","end":1}'), { t: 'shot', end: true });
  assert.equal(decodeDeviceLine(`{"t":"shot","y":240,"d":"${d}"}`), null);
  assert.equal(decodeDeviceLine('{"t":"shot","y":1,"d":"AAAA"}'), null);
});

test('模拟器：dbg 有回复；shot 回 240 行加结束标记；hold 经 WebSocket 不应答、经串口应答；ota 命令交给调用方', () => {
  const s = new SimState();
  const now = Date.now();
  s.apply('{"t":"ask","id":"q1","sid":"s1","kind":"permission","title":"Bash","body":"ls","ttl":30}', now);
  s.apply('{"t":"dbg","cmd":"hold"}', now);
  assert.deepEqual(s.dbgOut.splice(0), [{ t: 'dbg', body: { cmd: 'hold', err: 'ws' } }]);
  assert.equal(s.asks.length, 1, '经 WebSocket：卡片没有被应答');

  s.viaWs = false;
  s.apply('{"t":"dbg","cmd":"hold"}', now);
  assert.deepEqual(s.dbgOut.splice(0), [
    { t: 'answer', id: 'q1', choice: 'allow' },
    { t: 'dbg', body: { cmd: 'hold' } },
  ]);

  s.apply('{"t":"dbg","cmd":"info"}', now);
  assert.deepEqual(s.dbgOut.splice(0), [{ t: 'dbg', body: { cmd: 'info', fw: 'sim-0.1.0', vol: 3, dnd: false, asks: 0 } }]);

  s.apply('{"t":"dbg","cmd":"lcdshot"}', now);
  const out = s.dbgOut.splice(0);
  assert.equal(out.length, 241);
  assert.deepEqual(out[240], { t: 'shot', end: true });
  for (const m of out) assert.ok(decodeDeviceLine(encodeDeviceLine(m).trim()), '模拟器发的每一行 bridge 都认');

  const start = '{"t":"ota","op":"start","host":"127.0.0.1","port":8765,"path":"/fw/abc","size":10,"sha256":"' + 'a'.repeat(64) + '"}';
  s.apply(start, now);
  assert.equal(s.otaStart?.size, 10);
  assert.ok(!s.history.join('\n').includes('/fw/abc'), '模拟器的记录里不显示下载口令');
});
