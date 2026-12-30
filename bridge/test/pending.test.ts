import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PendingQueue, type FallbackReason } from '../src/hooks/pending.js';

const input = (over: object = {}) => ({ sid: 's1', title: 'Bash', body: 'npm run build', ttlSec: 30, ...over });

test('应答 allow / deny', async () => {
  const gone: string[] = [];
  const q = new PendingQueue((id) => gone.push(id));
  const a = q.add(input());
  const b = q.add(input());
  assert.deepEqual(a.msg, { t: 'ask', id: 'q1', sid: 's1', kind: 'permission', title: 'Bash', body: 'npm run build', ttl: 30 });
  assert.equal(b.msg.id, 'q2');
  assert.equal(q.answer('q1', 'allow'), true);
  assert.equal(q.answer('q2', 'deny'), true);
  assert.deepEqual(await a.done, { decision: 'allow' });
  assert.deepEqual(await b.done, { decision: 'deny' });
  assert.equal(q.size, 0);
  assert.deepEqual(gone, [], '机器人自己答的不需要再发 cancel');
});

test('超时：到 ttl 时以 fallback 结束并通知收起卡片', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const gone: [string, FallbackReason][] = [];
  const q = new PendingQueue((id, reason) => gone.push([id, reason]));
  const a = q.add(input({ ttlSec: 30 }));
  let settled = false;
  void a.done.then(() => (settled = true));

  t.mock.timers.tick(29_999);
  await Promise.resolve();
  assert.equal(settled, false, '没到时间不结束');
  assert.equal(q.snapshot()[0]!.ttl, 1);

  t.mock.timers.tick(1);
  assert.deepEqual(await a.done, { decision: 'fallback', reason: 'timeout' });
  assert.deepEqual(gone, [['q1', 'timeout']]);
  assert.equal(q.size, 0);
  assert.equal(q.answer('q1', 'allow'), false, '超时后迟到的应答无效');
});

test('超时前应答：定时器被清掉，不会再触发', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const gone: string[] = [];
  const q = new PendingQueue((id) => gone.push(id));
  const a = q.add(input({ ttlSec: 5 }));
  t.mock.timers.tick(4000);
  q.answer('q1', 'allow');
  t.mock.timers.tick(10_000);
  assert.deepEqual(await a.done, { decision: 'allow' });
  assert.deepEqual(gone, []);
});

test('选「回电脑」：fallback，不输出决策', async () => {
  const q = new PendingQueue();
  const a = q.add(input());
  q.answer('q1', 'pc');
  assert.deepEqual(await a.done, { decision: 'fallback', reason: 'pc' });
});

test('白名单之外的工具：机器人答 allow 也不放行', async () => {
  const q = new PendingQueue();
  const a = q.add(input({ opts: ['deny', 'pc'] }));
  assert.deepEqual(a.msg.opts, ['deny', 'pc']);
  q.answer('q1', 'allow');
  assert.deepEqual(await a.done, { decision: 'fallback', reason: 'not-allowed' });
  const b = q.add(input({ opts: ['deny', 'pc'] }));
  q.answer('q2', 'deny');
  assert.deepEqual(await b.done, { decision: 'deny' });
});

test('取消：单个、按会话、全部', async () => {
  const gone: [string, FallbackReason][] = [];
  const q = new PendingQueue((id, reason) => gone.push([id, reason]));
  const a = q.add(input({ sid: 's1' }));
  const b = q.add(input({ sid: 's2' }));
  const c = q.add(input({ sid: 's2' }));
  const d = q.add(input({ sid: 's3' }));
  assert.equal(q.hasSession('s2'), true);

  assert.equal(q.cancel('q1'), true);
  assert.equal(q.cancel('q1'), false, '重复取消无效');
  q.cancelSession('s2');
  assert.equal(q.hasSession('s2'), false);
  q.cancelAll('offline');

  assert.deepEqual(await a.done, { decision: 'fallback', reason: 'cancelled' });
  assert.deepEqual(await b.done, { decision: 'fallback', reason: 'cancelled' });
  assert.deepEqual(await c.done, { decision: 'fallback', reason: 'cancelled' });
  assert.deepEqual(await d.done, { decision: 'fallback', reason: 'offline' });
  assert.deepEqual(gone, [['q1', 'cancelled'], ['q2', 'cancelled'], ['q3', 'cancelled'], ['q4', 'offline']]);
  assert.equal(q.size, 0);
});

test('snapshot：重连时重发，ttl 是剩余秒数', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const q = new PendingQueue();
  q.add(input({ ttlSec: 30 }));
  t.mock.timers.tick(12_500);
  q.add(input({ ttlSec: 30, title: 'Write' }));
  assert.deepEqual(q.snapshot().map((a) => [a.id, a.title, a.ttl]), [['q1', 'Bash', 18], ['q2', 'Write', 30]]);
  q.cancelAll('offline');
});
