import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cleanText,
  decodeBridgeLine,
  decodeDeviceLine,
  encodeDeviceLine,
  encodeLine,
  LineSplitter,
  MAX_BODY_CHARS,
  MAX_LINE_BYTES,
  type BridgeMsg,
} from '../src/protocol.js';

test('编码结果与设计文档里的示例逐字一致', () => {
  const cases: [BridgeMsg, string][] = [
    [{ t: 'hello', v: 1, time: 1798460000 }, '{"t":"hello","v":1,"time":1798460000}'],
    [
      { t: 'quota', src: 'claude', win: [{ id: '5h', pct: 42, reset: 1798467200 }, { id: '7d', pct: 18, reset: 1798900000 }], stale: false },
      '{"t":"quota","src":"claude","win":[{"id":"5h","pct":42,"reset":1798467200},{"id":"7d","pct":18,"reset":1798900000}],"stale":false}',
    ],
    [{ t: 'session', id: 'a1', src: 'claude', name: 'my-project', state: 'working' }, '{"t":"session","id":"a1","src":"claude","name":"my-project","state":"working"}'],
    [
      { t: 'ask', id: 'q7', sid: 'a1', kind: 'permission', title: 'Bash', body: 'npm run build', ttl: 30 },
      '{"t":"ask","id":"q7","sid":"a1","kind":"permission","title":"Bash","body":"npm run build","ttl":30}',
    ],
    [{ t: 'note', id: 'n3', sid: 'a1', kind: 'done', body: '任务完成' }, '{"t":"note","id":"n3","sid":"a1","kind":"done","body":"任务完成"}'],
    [{ t: 'cancel', id: 'q7' }, '{"t":"cancel","id":"q7"}'],
  ];
  for (const [msg, expected] of cases) assert.equal(encodeLine(msg), expected + '\n');
});

test('ask.body 去掉换行并截断到 160 字符', () => {
  const body = 'echo one\nrm -rf build\r\n\tls ' + 'x'.repeat(400);
  const line = encodeLine({ t: 'ask', id: 'q1', sid: 's1', kind: 'permission', title: 'Bash', body, ttl: 30 });
  const msg = JSON.parse(line) as { body: string };
  assert.ok(!/[\r\n\t]/.test(msg.body));
  assert.ok(msg.body.startsWith('echo one rm -rf build ls xxx'));
  assert.equal(Array.from(msg.body).length, MAX_BODY_CHARS);
  assert.ok(msg.body.endsWith('…'));
  assert.equal(line.split('\n').length, 2, '整条消息只占一行');
});

test('任何消息编码后都不超过 1 KB，包括全是多字节字符的情况', () => {
  const wide = '😀'.repeat(500); // 每个 4 字节
  for (const msg of [
    { t: 'ask', id: 'q1', sid: 's1', kind: 'permission', title: wide, body: wide, ttl: 30 },
    { t: 'note', id: 'n1', sid: 's1', kind: 'input', body: '中'.repeat(900) },
    { t: 'session', id: 's1', src: 'codex', name: wide, state: 'idle' },
  ] as BridgeMsg[]) {
    const line = encodeLine(msg);
    assert.ok(Buffer.byteLength(line) <= MAX_LINE_BYTES, `${msg.t}: ${Buffer.byteLength(line)}`);
    assert.ok(decodeBridgeLine(line), '截断后仍是合法消息');
  }
});

test('额度百分比取整并限制在 0–100', () => {
  const line = encodeLine({ t: 'quota', src: 'codex', win: [{ id: '5h', pct: 41.6, reset: 10.4 }, { id: '7d', pct: 180, reset: -5 }], stale: true });
  assert.deepEqual(JSON.parse(line).win, [{ id: '5h', pct: 42, reset: 10 }, { id: '7d', pct: 100, reset: 0 }]);
});

test('cleanText 处理非字符串和控制字符', () => {
  assert.equal(cleanText(undefined, 10), '');
  assert.equal(cleanText(42, 10), '42');
  assert.equal(cleanText('a\u0000b\u2028c', 10), 'a b c');
  assert.equal(cleanText('abcdef', 4), 'abc…');
});

test('解析机器人发来的消息', () => {
  assert.deepEqual(decodeDeviceLine('{"t":"hello","v":1,"fw":"0.1.0","bat":87}'), { t: 'hello', v: 1, fw: '0.1.0', bat: 87 });
  assert.deepEqual(decodeDeviceLine('{"t":"answer","id":"q7","choice":"allow"}'), { t: 'answer', id: 'q7', choice: 'allow' });
  assert.deepEqual(decodeDeviceLine('{"t":"answer","id":"q7","choice":"pc"}\r'), { t: 'answer', id: 'q7', choice: 'pc' });
  assert.deepEqual(decodeDeviceLine('{"t":"ack","id":"n3"}'), { t: 'ack', id: 'n3' });
  assert.deepEqual(decodeDeviceLine('{"t":"refresh"}'), { t: 'refresh' });
});

test('不合法的输入一律返回 null，不抛错', () => {
  for (const bad of [
    '',
    'ESP-ROM:esp32s3-20210327',
    'I (123) boot: ESP-IDF v5.1',
    '{not json',
    '[]',
    '"x"',
    '{"t":"answer","id":"q7","choice":"yes"}',
    '{"t":"answer","choice":"allow"}',
    '{"t":"answer","id":7,"choice":"allow"}',
    '{"t":"hello"}',
    '{"t":"quota"}',
    '{"t":"ack"}',
    '{"t":"refresh","pad":"' + 'x'.repeat(2000) + '"}',
  ]) {
    assert.equal(decodeDeviceLine(bad), null, bad.slice(0, 40));
  }
});

test('bridge 消息经编码再解析后不变', () => {
  const msgs: BridgeMsg[] = [
    { t: 'hello', v: 1, time: 1798460000 },
    { t: 'quota', src: 'claude', win: [{ id: '5h', pct: 42, reset: 1798467200 }], stale: true, err: 'auth' },
    { t: 'session', id: 's1', src: 'codex', name: 'web', state: 'asking' },
    { t: 'ask', id: 'q1', sid: 's1', kind: 'permission', title: 'Bash', body: 'ls', ttl: 30, opts: ['deny', 'pc'] },
    { t: 'note', id: 'n1', sid: 's1', kind: 'input', body: '等待你的输入' },
    { t: 'cancel', id: 'q1' },
  ];
  for (const m of msgs) assert.deepEqual(decodeBridgeLine(encodeLine(m)), m);
  assert.equal(encodeDeviceLine({ t: 'answer', id: 'q7', choice: 'allow' }), '{"t":"answer","id":"q7","choice":"allow"}\n');
});

test('LineSplitter：跨块拼接、CRLF、空行、多字节字符被切开', () => {
  const s = new LineSplitter();
  assert.deepEqual(s.push('{"t":"re'), []);
  assert.deepEqual(s.push('fresh"}\r\n\n{"t":"ack","id":"n1"}\n{"t"'), ['{"t":"refresh"}', '{"t":"ack","id":"n1"}']);
  assert.deepEqual(s.push(':"refresh"}\n'), ['{"t":"refresh"}']);
  const bytes = Buffer.from('{"x":"中文"}\n');
  const s2 = new LineSplitter();
  assert.deepEqual(s2.push(bytes.subarray(0, 8)), []);
  assert.deepEqual(s2.push(bytes.subarray(8)), ['{"x":"中文"}']);
});

test('LineSplitter：超长的行整行丢弃，之后能重新同步', () => {
  const s = new LineSplitter();
  assert.deepEqual(s.push('x'.repeat(3000)), []);
  assert.deepEqual(s.push('still the same garbage line\n{"t":"refresh"}\n'), ['{"t":"refresh"}']);
});
