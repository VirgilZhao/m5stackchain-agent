import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { connect as netConnect } from 'node:net';
import { WebSocket } from 'ws';
import type { Link, LinkHandler } from '../src/transport/link.js';
import { openSerialDevice, SerialTransport, type SerialPort } from '../src/transport/serial.js';
import { extractKey, isLanAddress, keyMatches, WsTransport } from '../src/transport/ws.js';

class Recorder implements LinkHandler {
  events: string[] = [];
  link?: Link;
  private waiters: (() => void)[] = [];
  private push(e: string): void {
    this.events.push(e);
    for (const w of this.waiters.splice(0)) w();
  }
  onOpen(link: Link): void {
    this.link = link;
    this.push(`open ${link.id}`);
  }
  onLine(_link: Link, line: string): void {
    this.push(`line ${line}`);
  }
  onClose(link: Link): void {
    this.push(`close ${link.id}`);
  }
  async waitFor(n: number, ms = 3000): Promise<void> {
    const deadline = Date.now() + ms;
    while (this.events.length < n) {
      if (Date.now() > deadline) throw new Error(`等待 ${n} 个事件超时，目前: ${JSON.stringify(this.events)}`);
      await Promise.race([new Promise<void>((r) => this.waiters.push(r)), sleep(50)]);
    }
  }
}

function fakePort(): { port: SerialPort; fromDevice: PassThrough; toDevice: PassThrough; closed: () => boolean } {
  const fromDevice = new PassThrough();
  const toDevice = new PassThrough();
  let closed = false;
  return {
    port: { readable: fromDevice, writable: toDevice, close: () => { closed = true; fromDevice.destroy(); } },
    fromDevice,
    toDevice,
    closed: () => closed,
  };
}

test('串口（假串口）：收发行、断开后自动重连', async () => {
  const ports = [fakePort(), fakePort()];
  let opens = 0;
  let failFirst = true;
  const rec = new Recorder();
  const t = new SerialTransport(
    '/dev/fake',
    115200,
    async (path, baud) => {
      assert.equal(path, '/dev/fake');
      assert.equal(baud, 115200);
      if (failFirst) {
        failFirst = false;
        throw new Error('ENOENT');
      }
      return ports[opens++]!.port;
    },
    20,
  );
  await t.start(rec); // 第一次打不开，不抛错，后台重试
  await rec.waitFor(1);
  assert.deepEqual(rec.events, ['open serial#1']);

  ports[0]!.fromDevice.write('ESP-ROM:esp32s3\r\n{"t":"hello","v":1}\n{"t":"ack"');
  ports[0]!.fromDevice.write(',"id":"n1"}\n');
  await rec.waitFor(4);
  assert.deepEqual(rec.events.slice(1), ['line ESP-ROM:esp32s3', 'line {"t":"hello","v":1}', 'line {"t":"ack","id":"n1"}']);

  assert.equal(rec.link!.send('{"t":"cancel","id":"q1"}\n'), true);
  assert.equal(ports[0]!.toDevice.read()?.toString(), '{"t":"cancel","id":"q1"}\n');

  const old = rec.link!;
  ports[0]!.fromDevice.destroy(new Error('device unplugged'));
  await rec.waitFor(6);
  assert.deepEqual(rec.events.slice(4), ['close serial#1', 'open serial#2']);
  assert.equal(ports[0]!.closed(), true);
  assert.equal(old.send('x\n'), false, '旧连接不能再写');

  await t.stop();
  assert.deepEqual(rec.events.slice(6), ['close serial#2']);
  await sleep(60);
  assert.equal(opens, 2, 'stop 之后不再重连');
});

// 用伪终端验证默认的打开方式（open + stty），不碰任何真实串口。
const PTY_HELPER = `
import os, pty, sys, select, time
m, s = pty.openpty()
print(os.ttyname(s), flush=True)
buf = b''
end = time.time() + 8
while time.time() < end:
    r, _, _ = select.select([m], [], [], 0.1)
    if m in r:
        buf += os.read(m, 1024)
        if b'\\n' in buf:
            os.write(m, b'{"t":"answer","id":"q1","choice":"deny"}\\n')
            break
time.sleep(0.5)
`;

test('串口（伪终端）：默认打开方式能设置 raw 模式并双向收发', async (t) => {
  const hasPython = await new Promise<boolean>((r) => execFile('python3', ['--version'], (e) => r(!e)));
  if (!hasPython) return t.skip('没有 python3，无法创建伪终端');
  const py = spawn('python3', ['-c', PTY_HELPER], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [first] = (await once(py.stdout!, 'data')) as [Buffer];
    const path = first.toString().trim();
    assert.match(path, /^\/dev\/(ttys\d+|pts\/\d+)$/);

    const port = await openSerialDevice(path, 115200);
    const got = once(port.readable, 'data') as Promise<[Buffer]>;
    port.writable.write('{"t":"ask","id":"q1"}\n');
    const [data] = await got;
    assert.equal(data.toString(), '{"t":"answer","id":"q1","choice":"deny"}\n', 'raw 模式：没有回显，换行不被改写');
    port.close();
  } finally {
    py.kill();
  }
});

test('isLanAddress', () => {
  for (const ok of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.20', '::ffff:192.168.1.20', '169.254.3.4', 'fe80::1', 'fd12:3456::1']) {
    assert.equal(isLanAddress(ok), true, ok);
  }
  for (const bad of [undefined, '', '8.8.8.8', '172.32.0.1', '192.169.1.1', '2001:4860:4860::8888', '::ffff:8.8.8.8', 'localhost']) {
    assert.equal(isLanAddress(bad), false, String(bad));
  }
});

test('配对密钥的提取与比较', () => {
  assert.equal(extractKey({ headers: { authorization: 'Bearer abc' }, url: '/' }), 'abc');
  assert.equal(extractKey({ headers: { 'x-stackchan-key': 'abc' }, url: '/' }), 'abc');
  assert.equal(extractKey({ headers: {}, url: '/?key=abc' }), 'abc');
  assert.equal(extractKey({ headers: {}, url: '/' }), null);
  assert.equal(keyMatches('abc', 'abc'), true);
  assert.equal(keyMatches('abd', 'abc'), false);
  assert.equal(keyMatches('', 'abc'), false);
  assert.equal(keyMatches(null, 'abc'), false);
});

test('WebSocket：密钥不对被拒；密钥对了能收发行；断开有通知', async () => {
  const rec = new Recorder();
  const t = new WsTransport({ host: '127.0.0.1', port: 0, key: 'correct-pairing-key' });
  await t.start(rec);
  const url = `ws://127.0.0.1:${t.port}`;
  try {
    for (const opts of [{}, { headers: { Authorization: 'Bearer wrong' } }]) {
      const bad = new WebSocket(url, opts);
      const [err] = (await once(bad, 'error')) as [Error];
      assert.match(err.message, /401/);
    }
    assert.deepEqual(rec.events, [], '没通过校验的连接不产生任何事件');

    const ws = new WebSocket(url, { headers: { Authorization: 'Bearer correct-pairing-key' } });
    await once(ws, 'open');
    await rec.waitFor(1);
    assert.deepEqual(rec.events, ['open ws#1']);

    ws.send('{"t":"hello","v":1}\n');
    ws.send('{"t":"refresh"}'); // 不带换行也行
    ws.send(Buffer.from([1, 2, 3])); // 二进制帧（以后的音频）被忽略
    await rec.waitFor(3);
    assert.deepEqual(rec.events.slice(1), ['line {"t":"hello","v":1}', 'line {"t":"refresh"}']);

    const got = once(ws, 'message') as Promise<[Buffer, boolean]>;
    rec.link!.send('{"t":"cancel","id":"q1"}\n');
    const [data, isBinary] = await got;
    assert.equal(isBinary, false);
    assert.equal(data.toString(), '{"t":"cancel","id":"q1"}\n');

    ws.close();
    await rec.waitFor(4);
    assert.equal(rec.events[3], 'close ws#1');

    const viaQuery = new WebSocket(`${url}/?key=correct-pairing-key`);
    await once(viaQuery, 'open');
    viaQuery.terminate();
  } finally {
    await t.stop();
  }
});

/** 发一个原始的 WebSocket 握手请求，返回响应的状态行。 */
function rawUpgrade(port: number, headers: Record<string, string>, path = '/'): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(port, '127.0.0.1');
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      const h = { Host: `127.0.0.1:${port}`, Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13', ...headers };
      sock.write(`GET ${path} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    });
    sock.on('data', (c: string) => (buf += c));
    sock.on('error', reject);
    sock.on('close', () => resolve(buf.split('\r\n')[0] ?? ''));
  });
}

test('WebSocket：握手失败各记一行日志（带来源和原因，不带密钥），同一来源同一原因一分钟只记一次', async () => {
  const logs: string[] = [];
  const key = 'correct-pairing-key-0123456789';
  const t = new WsTransport({ host: '127.0.0.1', port: 0, key, log: (m) => logs.push(m) });
  await t.start(new Recorder());
  const auth = { Authorization: `Bearer ${key}` };
  try {
    // Sec-WebSocket-Key 解出来不是 16 字节（今天固件的毛病）：密钥是对的，照样被拒，而且要留下日志。
    assert.match(await rawUpgrade(t.port, { ...auth, 'Sec-WebSocket-Key': Buffer.from('too-short').toString('base64') }), /^HTTP\/1\.1 400 /);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /握手被拒绝/);
    assert.match(logs[0]!, /127\.0\.0\.1/);
    assert.match(logs[0]!, /400/);
    assert.match(logs[0]!, /Sec-WebSocket-Key/);

    // 同一来源同一原因：一分钟内不再记。
    assert.match(await rawUpgrade(t.port, { ...auth, 'Sec-WebSocket-Key': 'abc' }), /^HTTP\/1\.1 400 /);
    assert.match(await rawUpgrade(t.port, { ...auth }), /^HTTP\/1\.1 400 /, '没带 Sec-WebSocket-Key 也一样');
    assert.equal(logs.length, 1);

    // 换一个原因：另记一行。
    const goodWsKey = Buffer.alloc(16, 7).toString('base64');
    assert.match(await rawUpgrade(t.port, { Authorization: 'Bearer wrong-key-value', 'Sec-WebSocket-Key': goodWsKey }), /^HTTP\/1\.1 401 /);
    assert.match(await rawUpgrade(t.port, { 'Sec-WebSocket-Key': goodWsKey }), /^HTTP\/1\.1 401 /);
    assert.equal(logs.length, 2);
    assert.match(logs[1]!, /401/);
    // 只监听本机时 /pair 不开放：403。
    assert.match(await rawUpgrade(t.port, { 'Sec-WebSocket-Key': goodWsKey }, '/pair'), /^HTTP\/1\.1 403 /);
    assert.equal(logs.length, 3);
    assert.match(logs[2]!, /403/);

    for (const l of logs) {
      assert.ok(!l.includes(key), '日志里没有配对密钥');
      assert.ok(!l.includes('wrong-key-value'), '也没有对方发来的密钥');
    }

    // 格式正确的握手不受影响。
    const ws = new WebSocket(`ws://127.0.0.1:${t.port}`, { headers: auth });
    await once(ws, 'open');
    ws.terminate();
    assert.equal(logs.length, 3);
  } finally {
    await t.stop();
  }
});
