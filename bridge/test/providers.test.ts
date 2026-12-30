import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaudeProvider, parseClaudeCredentials, parseClaudeUsage } from '../src/providers/claude.js';
import { CodexProvider, parseCodexAuth, parseCodexUsage, windowId } from '../src/providers/codex.js';
import { applyResult, nextDelaySec, QuotaPoller } from '../src/providers/poller.js';
import { parseRetryAfter, type FetchLike, type FetchResult, type QuotaProvider } from '../src/providers/types.js';

// 固定样例：字段形状取自 claude-dashboard 插件里对这两个接口的类型定义，数值是编的。
const CLAUDE_SAMPLE = {
  five_hour: { utilization: 42.4, resets_at: '2026-12-29T05:00:00.000Z' },
  seven_day: { utilization: 18, resets_at: '2027-01-03T08:00:00+00:00' },
  seven_day_opus: null,
  seven_day_sonnet: { utilization: 9.6, resets_at: null },
  extra_usage: { is_enabled: false },
};
const CODEX_SAMPLE = {
  plan_type: 'plus',
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: { used_percent: 7, limit_window_seconds: 18000, reset_after_seconds: 3600, reset_at: 1798465000 },
    secondary_window: { used_percent: 31.5, limit_window_seconds: 604800, reset_after_seconds: 90000, reset_at: 1798800000 },
  },
  credits: { has_credits: false, unlimited: false, balance: '0' },
};

function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}): { impl: FetchLike; calls: { url: string; headers: Record<string, string> }[] } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (n) => headers[n.toLowerCase()] ?? null },
      json: async () => body,
    };
  };
  return { impl, calls };
}

test('Claude：解析各窗口，跳过为 null 的窗口', () => {
  assert.deepEqual(parseClaudeUsage(CLAUDE_SAMPLE), [
    { id: '5h', pct: 42, reset: Date.parse('2026-12-29T05:00:00.000Z') / 1000 },
    { id: '7d', pct: 18, reset: Date.parse('2027-01-03T08:00:00Z') / 1000 },
    { id: '7d-sonnet', pct: 10, reset: 0 },
  ]);
});

test('Claude：不认识的响应返回 null', () => {
  for (const bad of [null, 'x', [], {}, { five_hour: null }, { five_hour: { utilization: '42' } }, { error: { type: 'authentication_error' } }]) {
    assert.equal(parseClaudeUsage(bad), null);
  }
});

test('Claude：凭据 JSON 解析', () => {
  assert.deepEqual(parseClaudeCredentials('{"claudeAiOauth":{"accessToken":"tok","expiresAt":123}}'), { token: 'tok', expiresAt: 123 });
  assert.deepEqual(parseClaudeCredentials('{"claudeAiOauth":{"accessToken":"tok"}}'), { token: 'tok' });
  assert.equal(parseClaudeCredentials('{"claudeAiOauth":{}}'), null);
  assert.equal(parseClaudeCredentials('not json'), null);
});

test('Claude：请求带正确的头，成功时返回窗口', async () => {
  const f = fakeFetch(200, CLAUDE_SAMPLE);
  const p = new ClaudeProvider(async () => ({ token: 'tok-abc', expiresAt: 2000 }), f.impl, () => 1000);
  const r = await p.fetch();
  assert.equal(r.ok, true);
  assert.equal(f.calls[0]!.url, 'https://api.anthropic.com/api/oauth/usage');
  assert.equal(f.calls[0]!.headers.Authorization, 'Bearer tok-abc');
  assert.equal(f.calls[0]!.headers['anthropic-beta'], 'oauth-2025-04-20');
});

test('Claude：令牌已过期时不发请求，报 auth', async () => {
  const f = fakeFetch(200, CLAUDE_SAMPLE);
  const p = new ClaudeProvider(async () => ({ token: 'tok', expiresAt: 999 }), f.impl, () => 1000);
  assert.deepEqual(await p.fetch(), { ok: false, kind: 'auth' });
  assert.equal(f.calls.length, 0);
});

test('Claude：没有凭据、401、429、500、网络错误', async () => {
  const mk = (status: number, headers: Record<string, string> = {}) => new ClaudeProvider(async () => ({ token: 'tok' }), fakeFetch(status, {}, headers).impl);
  assert.deepEqual(await new ClaudeProvider(async () => null, fakeFetch(200, {}).impl).fetch(), { ok: false, kind: 'auth' });
  assert.deepEqual(await mk(401).fetch(), { ok: false, kind: 'auth' });
  assert.deepEqual(await mk(429, { 'retry-after': '120' }).fetch(), { ok: false, kind: 'rate', retryAfterSec: 120 });
  assert.deepEqual(await mk(429).fetch(), { ok: false, kind: 'rate' });
  assert.deepEqual(await mk(500).fetch(), { ok: false, kind: 'error', detail: 'http 500' });
  const thrower: FetchLike = async () => {
    throw new TypeError('fetch failed: Bearer tok');
  };
  const r = await new ClaudeProvider(async () => ({ token: 'tok' }), thrower).fetch();
  assert.deepEqual(r, { ok: false, kind: 'error', detail: 'TypeError' }, '错误信息里不带请求内容');
});

test('Codex：解析两个窗口，窗口 id 由窗口长度推出', () => {
  assert.deepEqual(parseCodexUsage(CODEX_SAMPLE), [
    { id: '5h', pct: 7, reset: 1798465000 },
    { id: '7d', pct: 32, reset: 1798800000 },
  ]);
  assert.equal(windowId(18000), '5h');
  assert.equal(windowId(604800), '7d');
  assert.equal(windowId(900), '15m');
});

test('Codex：只有一个窗口、缺窗口长度、不认识的响应', () => {
  const one = { plan_type: 'free', rate_limit: { primary_window: { used_percent: 11, limit_window_seconds: 604800, reset_at: 1799027862 }, secondary_window: null } };
  assert.deepEqual(parseCodexUsage(one), [{ id: '7d', pct: 11, reset: 1799027862 }]);
  const noLen = { rate_limit: { primary_window: { used_percent: 5 }, secondary_window: { used_percent: 6 } } };
  assert.deepEqual(parseCodexUsage(noLen), [{ id: '5h', pct: 5, reset: 0 }, { id: '7d', pct: 6, reset: 0 }]);
  for (const bad of [null, {}, { rate_limit: null }, { rate_limit: { primary_window: null, secondary_window: null } }]) {
    assert.equal(parseCodexUsage(bad), null);
  }
});

test('Codex：auth.json 解析与请求头', async () => {
  assert.deepEqual(parseCodexAuth('{"tokens":{"access_token":"a","account_id":"acc"}}'), { token: 'a', accountId: 'acc' });
  assert.equal(parseCodexAuth('{"tokens":{"access_token":"a"}}'), null);
  assert.equal(parseCodexAuth('{"OPENAI_API_KEY":"sk"}'), null);
  const f = fakeFetch(200, CODEX_SAMPLE);
  const r = await new CodexProvider(async () => ({ token: 'a', accountId: 'acc' }), f.impl).fetch();
  assert.equal(r.ok, true);
  assert.equal(f.calls[0]!.url, 'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(f.calls[0]!.headers['ChatGPT-Account-Id'], 'acc');
  assert.deepEqual(await new CodexProvider(async () => ({ token: 'a', accountId: 'acc' }), fakeFetch(401, {}).impl).fetch(), { ok: false, kind: 'auth' });
});

test('retry-after：秒数、HTTP 日期、无法解析', () => {
  assert.equal(parseRetryAfter('30'), 30);
  assert.equal(parseRetryAfter('1.2'), 2);
  assert.equal(parseRetryAfter('Wed, 21 Oct 2026 07:28:30 GMT', Date.parse('2026-10-21T07:28:00Z')), 30);
  assert.equal(parseRetryAfter('soon'), undefined);
  assert.equal(parseRetryAfter(null), undefined);
});

test('轮询间隔：成功 90 秒；429 按 retry-after；其余失败指数退避，上限 1 小时', () => {
  assert.equal(nextDelaySec({ ok: true, win: [] }, 0, 90), 90);
  assert.equal(nextDelaySec({ ok: false, kind: 'rate', retryAfterSec: 600 }, 1, 90), 600);
  assert.equal(nextDelaySec({ ok: false, kind: 'rate', retryAfterSec: 5 }, 1, 90), 90, '不会比正常间隔更勤');
  assert.equal(nextDelaySec({ ok: false, kind: 'rate', retryAfterSec: 99999 }, 1, 90), 3600);
  assert.equal(nextDelaySec({ ok: false, kind: 'rate' }, 1, 90), 90);
  assert.equal(nextDelaySec({ ok: false, kind: 'rate' }, 3, 90), 360);
  assert.equal(nextDelaySec({ ok: false, kind: 'error', detail: 'x' }, 2, 90), 180);
  assert.equal(nextDelaySec({ ok: false, kind: 'error', detail: 'x' }, 50, 90), 3600);
  assert.equal(nextDelaySec({ ok: false, kind: 'auth' }, 9, 90), 90);
});

test('失败时保留旧值并标记陈旧；auth 失败带 err', () => {
  const ok = applyResult(undefined, 'claude', { ok: true, win: [{ id: '5h', pct: 42, reset: 1 }] });
  assert.deepEqual(ok, { t: 'quota', src: 'claude', win: [{ id: '5h', pct: 42, reset: 1 }], stale: false });
  assert.deepEqual(applyResult(ok, 'claude', { ok: false, kind: 'error', detail: 'http 500' }), { ...ok, stale: true });
  assert.deepEqual(applyResult(ok, 'claude', { ok: false, kind: 'auth' }), { ...ok, stale: true, err: 'auth' });
  assert.deepEqual(applyResult(undefined, 'codex', { ok: false, kind: 'rate' }), { t: 'quota', src: 'codex', win: [], stale: true });
});

test('QuotaPoller：成功 → 失败 → 恢复 的推送序列', async () => {
  const results: FetchResult[] = [
    { ok: true, win: [{ id: '5h', pct: 10, reset: 1 }] },
    { ok: false, kind: 'rate', retryAfterSec: 300 },
    { ok: true, win: [{ id: '5h', pct: 12, reset: 1 }] },
  ];
  const provider: QuotaProvider = { src: 'claude', fetch: async () => results.shift()! };
  const seen: { pct: number | undefined; stale: boolean }[] = [];
  const poller = new QuotaPoller([provider], 90, (m) => seen.push({ pct: m.win[0]?.pct, stale: m.stale }));
  await poller.poll('claude');
  await poller.poll('claude');
  assert.equal(poller.status()[0]!.failures, 1);
  assert.ok(poller.status()[0]!.nextAtMs - Date.now() > 290_000, '按 retry-after 退避');
  await poller.poll('claude');
  assert.deepEqual(seen, [{ pct: 10, stale: false }, { pct: 10, stale: true }, { pct: 12, stale: false }]);
  assert.equal(poller.status()[0]!.failures, 0);
});
