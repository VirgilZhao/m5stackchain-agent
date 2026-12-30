import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Bridge } from '../src/bridge.js';
import { mergeConfig } from '../src/config.js';
import { startHookServer } from '../src/hooks/server.js';
import { applyStatusLine, jsonDiff, STATUSLINE_MARKER, unwrapStatusLine, wrapStatusLine } from '../src/install.js';
import { ClaudeQuotaStore, parseStatuslineRateLimits } from '../src/providers/claude-store.js';
import type { QuotaMsg } from '../src/protocol.js';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'statusline.js');

// 取自状态栏文档（https://code.claude.com/docs/en/statusline）示例里的 rate_limits。
const DOC_RATE_LIMITS = {
  five_hour: { used_percentage: 23.5, resets_at: 1738425600 },
  seven_day: { used_percentage: 41.2, resets_at: 1738857600 },
  spend_limit: { used_percentage: 62.8, resets_at: 1740787200, used_usd: 314.12, limit_usd: 500, period: 'monthly' },
};
const T0 = 1_738_400_000_000; // 两个窗口都还没到重置时间
const MIN = 60_000;

const oauthOk = (win: QuotaMsg['win']): QuotaMsg => ({ t: 'quota', src: 'claude', win, stale: false });
const oauthAuthFail: QuotaMsg = { t: 'quota', src: 'claude', win: [], stale: true, err: 'auth' };

test('解析状态栏的 rate_limits：只取 5 小时和 7 天窗口', () => {
  assert.deepEqual(parseStatuslineRateLimits(DOC_RATE_LIMITS), [
    { id: '5h', pct: 24, reset: 1738425600 },
    { id: '7d', pct: 41, reset: 1738857600 },
  ]);
  assert.deepEqual(parseStatuslineRateLimits({ seven_day: { used_percentage: 130 } }), [{ id: '7d', pct: 100, reset: 0 }], '缺窗口、缺重置时间、超过 100');
  for (const bad of [null, 'x', {}, { five_hour: null }, { five_hour: { used_percentage: '23' } }, { spend_limit: { used_percentage: 5 } }]) {
    assert.equal(parseStatuslineRateLimits(bad), null);
  }
});

test('OAuth 报 auth 时，状态栏数据到来后清除 err 和 stale', () => {
  const s = new ClaudeQuotaStore(null);
  s.applyOauth(oauthAuthFail, T0);
  assert.deepEqual(s.current(T0), { t: 'quota', src: 'claude', win: [], stale: true, err: 'auth' });

  assert.equal(s.applyStatusline(parseStatuslineRateLimits(DOC_RATE_LIMITS)!, T0 + 1000), true);
  assert.deepEqual(s.current(T0 + 2000), {
    t: 'quota',
    src: 'claude',
    win: [{ id: '5h', pct: 24, reset: 1738425600 }, { id: '7d', pct: 41, reset: 1738857600 }],
    stale: false,
  });

  // OAuth 继续失败不影响：最近的有效数据来自状态栏
  s.applyOauth(oauthAuthFail, T0 + 90_000);
  assert.equal(s.current(T0 + 90_000).stale, false);
  assert.equal(s.current(T0 + 90_000).err, undefined);
});

test('状态栏数据长时间没更新 → 标陈旧，OAuth 的 auth 提示重新出现', () => {
  const s = new ClaudeQuotaStore(null, 15 * MIN);
  s.applyOauth(oauthAuthFail, T0);
  s.applyStatusline([{ id: '5h', pct: 24, reset: 1738425600 }], T0);
  assert.equal(s.current(T0 + 15 * MIN).stale, false);
  const later = s.current(T0 + 15 * MIN + 1);
  assert.equal(later.stale, true);
  assert.equal(later.err, 'auth');
  assert.equal(later.win[0]!.pct, 24, '旧值保留');
});

test('两个来源都有时按窗口取较新的一份', () => {
  const s = new ClaudeQuotaStore(null);
  s.applyOauth(oauthOk([{ id: '5h', pct: 10, reset: 1738425600 }, { id: '7d', pct: 40, reset: 1738857600 }, { id: '7d-sonnet', pct: 9, reset: 1738857600 }]), T0);
  s.applyStatusline([{ id: '5h', pct: 12, reset: 1738425600 }], T0 + 30_000);
  assert.deepEqual(s.current(T0 + 31_000).win, [
    { id: '5h', pct: 12, reset: 1738425600 },
    { id: '7d', pct: 40, reset: 1738857600 },
    { id: '7d-sonnet', pct: 9, reset: 1738857600 },
  ], '状态栏没有的窗口保留 OAuth 的值，顺序固定');
  assert.equal(s.info().source, 'statusline');

  // 之后 OAuth 成功：它更新，整体替换
  s.applyOauth(oauthOk([{ id: '5h', pct: 15, reset: 1738425600 }, { id: '7d', pct: 41, reset: 1738857600 }]), T0 + 90_000);
  assert.deepEqual(s.current(T0 + 90_000).win.map((w) => [w.id, w.pct]), [['5h', 15], ['7d', 41]]);
  assert.equal(s.info().source, 'oauth');
});

test('最近的数据来自 OAuth 而它开始失败：需要登录立即标陈旧；限流、断网先不标，过了时限才标', () => {
  const auth = new ClaudeQuotaStore(null);
  auth.applyOauth(oauthOk([{ id: '5h', pct: 10, reset: 1738425600 }]), T0);
  auth.applyOauth({ t: 'quota', src: 'claude', win: [], stale: true, err: 'auth' }, T0 + 90_000);
  const a = auth.current(T0 + 90_000);
  assert.deepEqual([a.stale, a.err, a.win[0]!.pct], [true, 'auth', 10]);

  const rate = new ClaudeQuotaStore(null);
  rate.applyOauth(oauthOk([{ id: '5h', pct: 10, reset: 1738425600 }]), T0);
  rate.applyOauth({ t: 'quota', src: 'claude', win: [], stale: true }, T0 + 90_000);
  const m = rate.current(T0 + 90_000);
  assert.deepEqual([m.stale, m.err, m.win[0]!.pct], [false, undefined, 10]);
  assert.equal(rate.current(T0 + 16 * MIN).stale, true);
});

test('已过重置时间的窗口不再显示；过期的状态栏数据不接受', () => {
  const s = new ClaudeQuotaStore(null, 365 * 24 * 60 * MIN);
  s.applyStatusline(parseStatuslineRateLimits(DOC_RATE_LIMITS)!, T0);
  const after5h = 1738425600 * 1000 + 1;
  assert.deepEqual(s.current(after5h).win, [{ id: '7d', pct: 41, reset: 1738857600 }]);
  const afterAll = 1738857600 * 1000 + 1;
  assert.deepEqual(s.current(afterAll), { t: 'quota', src: 'claude', win: [], stale: true });
  assert.equal(new ClaudeQuotaStore(null).applyStatusline([{ id: '5h', pct: 24, reset: 1738425600 }], afterAll), false);
});

test('落盘：只有百分比和时间；重启后读回，并按时间标陈旧', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stackchan-store-'));
  const file = join(dir, 'claude-quota.json');
  try {
    const a = new ClaudeQuotaStore(file, 15 * MIN);
    a.applyStatusline(parseStatuslineRateLimits(DOC_RATE_LIMITS)!, T0);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      v: 1,
      source: 'statusline',
      lastGoodAt: T0,
      windows: [{ id: '5h', pct: 24, reset: 1738425600, at: T0 }, { id: '7d', pct: 41, reset: 1738857600, at: T0 }],
    });

    const b = new ClaudeQuotaStore(file, 15 * MIN);
    assert.equal(b.load(), true);
    assert.deepEqual(b.current(T0 + 5 * MIN), { ...a.current(T0), stale: false });
    assert.equal(b.current(T0 + 20 * MIN).stale, true, '重启时数据已经旧了');
    assert.deepEqual(b.info(), { source: 'statusline', atMs: T0 });

    writeFileSync(file, 'not json');
    assert.equal(new ClaudeQuotaStore(file).load(), false);
    assert.equal(new ClaudeQuotaStore(join(dir, 'missing.json')).load(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 真实的 stackchan-statusline 进程 ----

function run(home: string, stdin: string, args: string[] = [], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  const started = Date.now();
  const cleanEnv = { ...process.env, STACKCHAN_AGENT_HOME: home, ...env };
  if (!('STACKCHAN_STATUSLINE_CMD' in env)) delete (cleanEnv as Record<string, string | undefined>).STACKCHAN_STATUSLINE_CMD;
  const child = spawn(process.execPath, [SCRIPT, ...args], { env: cleanEnv });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
  child.stdin.on('error', () => {});
  child.stdin.end(stdin);
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - started })));
}

const INPUT = JSON.stringify({ session_id: 'abc', cwd: '/Users/x/my-project', model: { display_name: 'Opus' }, rate_limits: DOC_RATE_LIMITS });
// 原状态栏命令的替身：把 stdin 的字节数和内容摘要打出来，证明它拿到的是同一份输入。
const ORIGINAL = `node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);process.stdout.write('[' + j.model.display_name + '] ' + s.length + ' bytes\\\\nline two\\\\n')})"`;

test('包裹：原命令拿到同一份 stdin，输出原样透传；rate_limits 送到 bridge', async () => {
  const home = mkdtempSync(join(tmpdir(), 'stackchan-sl-'));
  const got: unknown[] = [];
  const bridge = new Bridge({ config: { askTtlSec: 1, remoteApprove: { enabled: true, allowTools: null } } });
  const server = await startHookServer(bridge, join(home, 'bridge.sock'), { onStatusline: (rl) => got.push(rl) });
  try {
    const expected = `[Opus] ${INPUT.length} bytes\nline two\n`;
    const viaArg = await run(home, INPUT, ['--cmd', ORIGINAL]);
    assert.deepEqual([viaArg.code, viaArg.stdout, viaArg.stderr], [0, expected, '']);

    const viaEnv = await run(home, INPUT, [], { STACKCHAN_STATUSLINE_CMD: ORIGINAL });
    assert.equal(viaEnv.stdout, expected);

    writeFileSync(join(home, 'config.json'), JSON.stringify({ statuslineCommand: ORIGINAL }));
    const viaConfig = await run(home, INPUT);
    assert.equal(viaConfig.stdout, expected);

    await sleep(50);
    assert.equal(got.length, 3);
    assert.deepEqual(got[0], {
      five_hour: { used_percentage: 23.5, resets_at: 1738425600 },
      seven_day: { used_percentage: 41.2, resets_at: 1738857600 },
    }, '只转发两个窗口的两个字段，会话里的其他数据不发');
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('包裹：原命令的退出码和 stderr 原样透传', async () => {
  const home = mkdtempSync(join(tmpdir(), 'stackchan-sl-'));
  try {
    const r = await run(home, INPUT, ['--cmd', 'cat >/dev/null; echo out; echo err >&2; exit 3']);
    assert.deepEqual([r.code, r.stdout, r.stderr], [3, 'out\n', 'err\n']);
    const missing = await run(home, INPUT, ['--cmd', '/nonexistent/statusline-cmd']);
    assert.equal(missing.code, 127);
    assert.equal(missing.stdout, '');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('bridge 不在线、输入不是 JSON、没有 rate_limits、没配原命令：都不影响输出', async () => {
  const home = mkdtempSync(join(tmpdir(), 'stackchan-sl-'));
  try {
    const noBridge = await run(home, INPUT, ['--cmd', 'cat >/dev/null; echo status']);
    assert.deepEqual([noBridge.code, noBridge.stdout, noBridge.stderr], [0, 'status\n', '']);
    const notJson = await run(home, 'garbage', ['--cmd', 'cat']);
    assert.deepEqual([notJson.code, notJson.stdout], [0, 'garbage']);
    const noLimits = await run(home, '{"model":{}}', ['--cmd', 'cat']);
    assert.deepEqual([noLimits.code, noLimits.stdout], [0, '{"model":{}}']);
    const noCmd = await run(home, INPUT);
    assert.deepEqual([noCmd.code, noCmd.stdout, noCmd.stderr], [0, '', '']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('bridge 卡住不响应时，转发最多多等约 200 毫秒', async () => {
  const home = mkdtempSync(join(tmpdir(), 'stackchan-sl-'));
  // 一个接受连接但永远不读、不关的 socket
  const stuck: Server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, () => {});
  await new Promise<void>((r) => stuck.listen(join(home, 'bridge.sock'), () => r()));
  try {
    const baseline = await run(mkdtempSync(join(tmpdir(), 'stackchan-none-')), INPUT, ['--cmd', 'cat >/dev/null; echo status']);
    const r = await run(home, INPUT, ['--cmd', 'cat >/dev/null; echo status']);
    assert.deepEqual([r.code, r.stdout], [0, 'status\n']);
    assert.ok(r.ms - baseline.ms < 400, `卡住的 bridge 多花了 ${r.ms - baseline.ms}ms`);
    assert.ok(r.ms - baseline.ms > 100, '确实等到了超时（说明这个用例测到了卡住的情况）');
  } finally {
    stuck.close();
    rmSync(home, { recursive: true, force: true });
  }
});

// ---- install 计划 ----

test('install：包裹现有状态栏命令，其他字段不动；重复执行无改动；uninstall 还原', () => {
  const current = { type: 'command', command: 'node /Users/x/.claude/plugins/dash/dist/index.js', padding: 2 };
  const plan = wrapStatusLine(current, null, '/usr/local/bin/node', '/opt/bridge/dist/src/statusline.js');
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.statusLine, { type: 'command', command: `"/usr/local/bin/node" "/opt/bridge/dist/src/statusline.js" ${STATUSLINE_MARKER}`, padding: 2 });
  assert.equal(plan.savedCommand, 'node /Users/x/.claude/plugins/dash/dist/index.js');

  const again = wrapStatusLine(plan.statusLine, plan.savedCommand, '/usr/local/bin/node', '/opt/bridge/dist/src/statusline.js');
  assert.equal(again.changed, false);
  assert.equal(again.savedCommand, plan.savedCommand, '不会把包裹器自己存成原命令');

  const back = unwrapStatusLine(plan.statusLine, plan.savedCommand);
  assert.deepEqual([back.changed, back.statusLine, back.savedCommand], [true, current, null]);
  assert.equal(unwrapStatusLine(current, null).changed, false, '没装过时 uninstall 无改动');
});

test('install：原来没有状态栏', () => {
  const plan = wrapStatusLine(undefined, null, '/n', '/s.js');
  assert.deepEqual(plan.statusLine, { type: 'command', command: `"/n" "/s.js" ${STATUSLINE_MARKER}` });
  assert.equal(plan.savedCommand, null);
  assert.deepEqual(unwrapStatusLine(plan.statusLine, null), { statusLine: undefined, savedCommand: null, changed: true });
});

test('statusLine 的 diff 与配置项', () => {
  const diff = jsonDiff({ type: 'command', command: 'old' }, { type: 'command', command: 'new' });
  assert.equal(diff, '  {\n    "type": "command",\n-   "command": "old"\n+   "command": "new"\n  }');
  assert.equal(jsonDiff(null, 'cmd'), '- null\n+ "cmd"');
  assert.equal(jsonDiff({ a: 1 }, { a: 1 }), '');
  const c = mergeConfig({ statuslineCommand: 'node x.js', statuslineStaleSec: 10 });
  assert.equal(c.statuslineCommand, 'node x.js');
  assert.equal(c.statuslineStaleSec, 900, '陈旧阈值不允许小于 60 秒');
});

test('--apply-statusline：先备份，只改 statusLine 一处，其他键逐字不变；可还原', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stackchan-apply-'));
  const settingsPath = join(dir, 'settings.json');
  const configPath = join(dir, 'home', 'config.json');
  const original = {
    env: { SOME_SECRET: 'keep-me' },
    permissions: { allow: ['Bash(npm test)'], deny: [] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] },
    statusLine: { type: 'command', command: 'node /x/dash/index.js', padding: 1 },
    effortLevel: 'high',
  };
  const originalText = JSON.stringify(original, null, 2) + '\n';
  writeFileSync(settingsPath, originalText);
  chmodSync(settingsPath, 0o640);
  const opts = { settingsPath, configPath, nodePath: '/n', scriptPath: '/s.js', now: new Date('2026-12-29T01:02:03Z') };
  try {
    const r = applyStatusLine({ ...opts, uninstall: false });
    assert.equal(r.changed, true);
    assert.equal(r.backupPath, `${settingsPath}.stackchan-backup-20261229-010203`);
    assert.equal(readFileSync(r.backupPath!, 'utf8'), originalText, '备份与原文件逐字相同');

    const after = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(after.statusLine, { type: 'command', command: `"/n" "/s.js" ${STATUSLINE_MARKER}`, padding: 1 });
    assert.deepEqual({ ...after, statusLine: original.statusLine }, original, '其他键不变');
    assert.deepEqual(Object.keys(after), Object.keys(original), '键的顺序不变');
    assert.equal(statSync(settingsPath).mode & 0o777, 0o640, '文件权限不变');
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), { statuslineCommand: 'node /x/dash/index.js' });

    assert.equal(applyStatusLine({ ...opts, uninstall: false }).changed, false, '重复执行无改动、不再备份');
    assert.equal(readdirSync(dir).filter((f) => f.includes('backup')).length, 1);

    const back = applyStatusLine({ ...opts, uninstall: true, now: new Date('2026-12-29T02:00:00Z') });
    assert.equal(back.changed, true);
    assert.equal(readFileSync(settingsPath, 'utf8'), originalText, '还原后与原文件逐字相同');
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), {});
    assert.equal(applyStatusLine({ ...opts, uninstall: true }).changed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--apply-statusline：settings.json 不是合法 JSON 时不动任何文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stackchan-apply-'));
  const settingsPath = join(dir, 'settings.json');
  writeFileSync(settingsPath, '{ broken');
  try {
    assert.throws(() => applyStatusLine({ settingsPath, configPath: join(dir, 'config.json'), nodePath: '/n', scriptPath: '/s.js', uninstall: false }));
    assert.equal(readFileSync(settingsPath, 'utf8'), '{ broken');
    assert.deepEqual(readdirSync(dir), ['settings.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
