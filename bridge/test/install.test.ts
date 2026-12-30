import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeConfig } from '../src/config.js';
import { addOurHooks, CLAUDE_EVENTS, CODEX_EVENTS, hookCommand, hooksDiff, lineDiff, MARKER, removeOurHooks, type PlanOptions } from '../src/install.js';
import { render, SimState } from '../src/sim/sim.js';

const opts = (agent: 'claude' | 'codex'): PlanOptions => ({ agent, nodePath: '/usr/local/bin/node', hookPath: '/opt/My Tools/bridge/dist/src/hook.js', askTtlSec: 30 });

const EXISTING = {
  PermissionRequest: [{ hooks: [{ type: 'command', command: '"/Users/x/.config/iterm2/it2" handle-agent-hook' }] }],
  SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'bash state.sh', timeout: 10 }] }],
};

test('install：保留别人的 hook，给每个事件加上我们的条目', () => {
  const after = addOurHooks(EXISTING, opts('claude'));
  assert.deepEqual(Object.keys(after).sort(), [...CLAUDE_EVENTS].sort());
  assert.deepEqual(after.PermissionRequest![0], EXISTING.PermissionRequest[0], '原有条目原样在前');
  assert.deepEqual(after.PermissionRequest![1], {
    hooks: [{ type: 'command', command: `"/usr/local/bin/node" "/opt/My Tools/bridge/dist/src/hook.js" claude ${MARKER}`, timeout: 45 }],
  });
  assert.deepEqual(after.PreToolUse, [{ hooks: [{ type: 'command', command: hookCommand(opts('claude')), timeout: 5, async: true }] }]);
  assert.equal(after.SessionStart!.length, 2);
});

test('install：PermissionRequest 不能是后台 hook，超时比应答时限长', () => {
  for (const agent of ['claude', 'codex'] as const) {
    const h = (addOurHooks({}, opts(agent)).PermissionRequest![0] as { hooks: Record<string, unknown>[] }).hooks[0]!;
    assert.equal(h.async, undefined);
    assert.ok((h.timeout as number) > 30);
  }
  assert.deepEqual(Object.keys(addOurHooks({}, opts('codex'))).sort(), [...CODEX_EVENTS].sort());
});

test('install 重复执行结果不变；uninstall 恢复原样', () => {
  const once = addOurHooks(EXISTING, opts('claude'));
  const twice = addOurHooks(once, opts('claude'));
  assert.deepEqual(twice, once);
  assert.deepEqual(removeOurHooks(once), EXISTING);
  assert.deepEqual(removeOurHooks(undefined), {});
  assert.equal(hooksDiff(EXISTING, removeOurHooks(EXISTING)), '', '没装过时 uninstall 无改动');
});

test('diff：只有加号行，且只涉及 hooks 段', () => {
  const diff = hooksDiff(EXISTING, addOurHooks(EXISTING, opts('claude')));
  const lines = diff.split('\n');
  assert.ok(lines.some((l) => l.startsWith('+') && l.includes(MARKER)));
  assert.ok(!lines.some((l) => l.startsWith('-')), '不删除任何已有内容');
  const back = hooksDiff(addOurHooks(EXISTING, opts('claude')), EXISTING);
  assert.ok(back.split('\n').some((l) => l.startsWith('-') && l.includes(MARKER)));
});

test('lineDiff 基本行为', () => {
  assert.equal(lineDiff('a\nb\nc', 'a\nB\nc', 1), '  a\n- b\n+ B\n  c');
  assert.equal(lineDiff('1\n2\n3\n4\n5\n6\n7', '1\n2\n3\n4\n5\n6\n7\n8', 1), '  7\n+ 8');
});

test('配置合并：类型不对的字段忽略，范围外的值忽略', () => {
  const c = mergeConfig({ serial: { path: '/dev/cu.x', baud: '9600' }, ws: { port: 9000, host: 5 }, pollSec: 5, askTtlSec: 20, remoteApprove: { enabled: false, allowTools: ['Read', 7] }, extra: 1 });
  assert.equal(c.serial.path, '/dev/cu.x');
  assert.equal(c.serial.baud, 115200);
  assert.equal(c.ws.port, 9000);
  assert.equal(c.ws.host, '127.0.0.1');
  assert.equal(c.pollSec, 90, '轮询不允许比 30 秒更勤');
  assert.equal(c.askTtlSec, 20);
  assert.deepEqual(c.remoteApprove, { enabled: false, allowTools: ['Read'] });
  assert.equal(mergeConfig('junk').askTtlSec, 30);
});

test('模拟器：状态更新与画面', () => {
  const s = new SimState();
  const now = 1_798_460_000_000;
  assert.equal(s.apply('{"t":"hello","v":1,"time":1798460000}', now), 'hello');
  s.apply('{"t":"quota","src":"claude","win":[{"id":"5h","pct":42,"reset":1798467980},{"id":"7d","pct":18,"reset":1798900000}],"stale":false}', now);
  s.apply('{"t":"quota","src":"codex","win":[{"id":"7d","pct":11,"reset":1798800000}],"stale":true,"err":"auth"}', now);
  s.apply('{"t":"session","id":"s1","src":"claude","name":"my-project","state":"asking"}', now);
  s.apply('{"t":"ask","id":"q7","sid":"s1","kind":"permission","title":"Bash","body":"npm run build","ttl":30}', now);
  s.apply('{"t":"note","id":"n3","sid":"s1","kind":"done","body":"任务完成"}', now);
  assert.equal(s.apply('garbage', now), null);
  s.connected = true;

  const screen = render(s, 'ws://127.0.0.1:8765', now + 9000);
  assert.match(screen, /Claude\s+5h\s+█+░+\s+42%\s+2h12m 后重置/);
  assert.match(screen, /Codex\s+7d\s+█+░+\s+11%.*\[陈旧\].*请在电脑上运行一次 codex/);
  assert.match(screen, /s1\s+claude\s+my-project\s+⚠ 授权/);
  assert.match(screen, /请求授权\s+my-project\s+\(1\/1\)\s+q7/);
  assert.match(screen, /剩余 21s\s+\[a\] 允许\s+\[d\] 拒绝\s+\[p\] 回电脑/);
  assert.match(screen, /n3 \[完成\] my-project: 任务完成/);

  s.apply('{"t":"cancel","id":"q7"}', now);
  assert.equal(s.asks.length, 0);
  s.apply('{"t":"ask","id":"q8","sid":"s1","kind":"permission","title":"Bash","body":"ls","ttl":5,"opts":["deny","pc"]}', now);
  assert.ok(!render(s, 'u', now).includes('[a] 允许'));
  s.expire(now + 5000);
  assert.equal(s.asks.length, 0, '倒计时到了卡片自己收起');
  s.apply('{"t":"session","id":"s1","src":"claude","name":"my-project","state":"ended"}', now);
  assert.equal(s.sessions.size, 0);
});
