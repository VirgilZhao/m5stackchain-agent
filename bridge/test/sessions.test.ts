import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeCodexNotify, normalizeHookEvent, permissionDecisionJson, summarizeToolInput, type AgentEvent } from '../src/hooks/events.js';
import { ENDED_KEEP_MS, MAX_SESSIONS, nextState, SessionStore, STALE_MS } from '../src/hooks/sessions.js';

// 取自 Claude Code hooks 文档（https://code.claude.com/docs/en/hooks）的 PermissionRequest 示例。
const PERMISSION_REQUEST = {
  session_id: 'abc123',
  transcript_path: '/Users/x/.claude/projects/p/00893aaf.jsonl',
  cwd: '/Users/x/my-project',
  permission_mode: 'default',
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command: 'rm -rf node_modules', description: 'Remove node_modules directory' },
  permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm -rf node_modules' }], behavior: 'allow', destination: 'localSettings' }],
};

const ev = (type: AgentEvent['type'], extra: Partial<AgentEvent> = {}): AgentEvent => ({ src: 'claude', key: 'k1', type, name: 'proj', ...extra });

test('归一化 Claude Code 的 PermissionRequest', () => {
  assert.deepEqual(normalizeHookEvent('claude', PERMISSION_REQUEST), {
    src: 'claude',
    key: 'abc123',
    name: 'my-project',
    cwd: '/Users/x/my-project',
    type: 'permission',
    tool: 'Bash',
    text: 'rm -rf node_modules',
  });
});

test('归一化其他 hook 事件', () => {
  const base = { session_id: 's', cwd: '/a/b/web' };
  const t = (hook: string, extra: object = {}) => normalizeHookEvent('claude', { ...base, hook_event_name: hook, ...extra })?.type;
  assert.equal(t('SessionStart', { source: 'startup' }), 'start');
  assert.equal(t('UserPromptSubmit', { prompt: 'hi' }), 'prompt');
  assert.equal(t('PreToolUse', { tool_name: 'Bash' }), 'tool');
  assert.equal(t('PostToolUse'), 'tool_done');
  assert.equal(t('PostToolUseFailure'), 'tool_done');
  assert.equal(t('Stop'), 'stop');
  assert.equal(t('StopFailure'), 'stop');
  assert.equal(t('Interrupt'), 'interrupt');
  assert.equal(t('SessionEnd', { reason: 'other' }), 'end');
  assert.equal(t('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting' }), 'wait');
  assert.equal(t('Notification', { notification_type: 'permission_prompt' }), 'wait');
  assert.equal(t('Notification', { notification_type: 'auth_success' }), undefined, '与等待输入无关的通知忽略');
  assert.equal(t('SubagentStop'), undefined);
  assert.equal(t('PreCompact'), undefined);
  assert.equal(normalizeHookEvent('claude', { hook_event_name: 'Stop' }), null, '没有 session_id');
  assert.equal(normalizeHookEvent('claude', 'nope'), null);
  const stop = normalizeHookEvent('codex', { ...base, hook_event_name: 'Stop', last_assistant_message: 'Done.' });
  assert.deepEqual(stop, { src: 'codex', key: 's', name: 'web', cwd: '/a/b/web', type: 'stop', text: 'Done.' });
});

test('归一化 Codex notify（文档里的 agent-turn-complete 样例）', () => {
  const payload = {
    type: 'agent-turn-complete',
    'thread-id': 'b5f6c1c2-1111-2222-3333-444455556666',
    'turn-id': '12345',
    cwd: '/Users/example/project',
    client: 'codex-tui',
    'input-messages': ['Rename `foo` to `bar` and update the callsites.'],
    'last-assistant-message': 'Rename complete and verified `cargo build` succeeds.',
  };
  assert.deepEqual(normalizeCodexNotify(payload), {
    src: 'codex',
    key: 'b5f6c1c2-1111-2222-3333-444455556666',
    type: 'stop',
    name: 'project',
    text: 'Rename complete and verified `cargo build` succeeds.',
  });
  assert.equal(normalizeCodexNotify({ type: 'something-else', 'thread-id': 'x' }), null);
  assert.equal(normalizeCodexNotify(null), null);
});

test('授权卡片正文：不同工具的输入概括', () => {
  assert.equal(summarizeToolInput('Bash', { command: 'npm run build', description: 'Build' }), 'npm run build');
  assert.equal(summarizeToolInput('Write', { file_path: '/a/b.ts', content: 'x'.repeat(9999) }), '/a/b.ts');
  assert.equal(summarizeToolInput('WebFetch', { url: 'https://example.com', prompt: 'p' }), 'https://example.com');
  assert.equal(summarizeToolInput('shell', { command: ['git', 'status'] }), 'git status');
  assert.equal(summarizeToolInput('mcp__x__y', { a: 1 }), '{"a":1}');
  assert.equal(summarizeToolInput('X', {}), '');
  assert.equal(summarizeToolInput('X', null), '');
});

test('决策 JSON 与官方文档的格式一致', () => {
  assert.deepEqual(JSON.parse(permissionDecisionJson('allow')), {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
  });
  const deny = JSON.parse(permissionDecisionJson('deny'));
  assert.equal(deny.hookSpecificOutput.hookEventName, 'PermissionRequest');
  assert.equal(deny.hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(typeof deny.hookSpecificOutput.decision.message, 'string');
  assert.deepEqual(Object.keys(deny.hookSpecificOutput.decision), ['behavior', 'message'], '不带 updatedInput / interrupt 等字段');
});

test('状态转移表', () => {
  assert.equal(nextState(undefined, 'start', false), 'idle');
  assert.equal(nextState('working', 'start', false), 'working', '恢复 / 压缩触发的 SessionStart 不改状态');
  assert.equal(nextState('idle', 'prompt', false), 'working');
  assert.equal(nextState('idle', 'tool', false), 'working');
  assert.equal(nextState('working', 'permission', false), 'asking');
  assert.equal(nextState('asking', 'tool_done', true), 'asking', '还有待答授权时，并行工具结束不冲掉 asking');
  assert.equal(nextState('asking', 'tool_done', false), 'working', '授权已在电脑上处理，工具跑完了');
  assert.equal(nextState('asking', 'wait', false), 'asking');
  assert.equal(nextState('idle', 'wait', false), 'waiting');
  assert.equal(nextState('working', 'stop', false), 'idle');
  assert.equal(nextState('working', 'interrupt', false), 'idle');
  assert.equal(nextState('waiting', 'end', false), 'ended');
});

test('一个会话的完整生命周期', () => {
  const s = new SessionStore();
  let e = s.apply(ev('start'), 0);
  assert.deepEqual(e.session, { t: 'session', id: 's1', src: 'claude', name: 'proj', state: 'idle' });

  e = s.apply(ev('prompt'), 1);
  assert.equal(e.session?.state, 'working');
  assert.equal(e.clearAsks, true);

  e = s.apply(ev('tool'), 2);
  assert.equal(e.session, undefined, '状态没变就不重发');

  e = s.apply(ev('permission', { tool: 'Bash', text: 'ls' }), 3);
  assert.equal(e.session?.state, 'asking');
  assert.equal(e.clearAsks, false);

  e = s.apply(ev('wait', { text: 'Claude needs your permission' }), 4);
  assert.equal(e.session, undefined);
  assert.equal(e.note, undefined, '已有授权卡片时不再另发「等待输入」');

  e = s.apply(ev('tool_done'), 5);
  assert.equal(e.session?.state, 'working');

  e = s.apply(ev('stop', { text: '改好了' }), 6);
  assert.equal(e.session?.state, 'idle');
  assert.deepEqual(e.note, { kind: 'done', text: '改好了' });
  assert.equal(e.clearAsks, true);

  e = s.apply(ev('wait'), 7);
  assert.equal(e.session?.state, 'waiting');
  assert.deepEqual(e.note, { kind: 'input', text: '等待你的输入' });
  assert.equal(e.clearInputNotes, false);

  e = s.apply(ev('prompt'), 8);
  assert.equal(e.clearInputNotes, true, '用户回到电脑上输入后，收起「等待输入」');

  e = s.apply(ev('end'), 9);
  assert.equal(e.session?.state, 'ended');
  assert.equal(s.list().length, 1);
  s.sweep(9 + ENDED_KEEP_MS);
  assert.equal(s.list().length, 0, '结束的会话过一会儿从列表里删掉');
});

test('bridge 启动前就在跑的会话：第一条事件直接建会话', () => {
  const s = new SessionStore();
  const e = s.apply(ev('tool'), 0);
  assert.deepEqual(e.session, { t: 'session', id: 's1', src: 'claude', name: 'proj', state: 'working' });
  assert.equal(s.apply(ev('stop'), 1).note?.text, '任务完成');
});

test('Claude 与 Codex 的会话互不干扰，短 id 递增', () => {
  const s = new SessionStore();
  assert.equal(s.apply(ev('start'), 0).sid, 's1');
  assert.equal(s.apply(ev('start', { src: 'codex' }), 0).sid, 's2', '同一个 key 不同来源是两个会话');
  assert.equal(s.apply(ev('prompt', { key: 'k2', name: 'other' }), 0).sid, 's3');
  assert.equal(s.apply(ev('prompt'), 0).sid, 's1');
  assert.deepEqual(s.list().map((x) => `${x.id}:${x.src}:${x.state}`), ['s1:claude:working', 's2:codex:idle', 's3:claude:working']);
});

test('setState：机器人应答后回到工作中', () => {
  const s = new SessionStore();
  s.apply(ev('permission'), 0);
  assert.equal(s.setState('s1', 'working', 1)?.state, 'working');
  assert.equal(s.setState('s1', 'working', 2), undefined, '没变化不重发');
  assert.equal(s.setState('nope', 'working', 2), undefined);
});

test('sweep：长时间没动静的会话标为结束；超出上限淘汰最旧的', () => {
  const s = new SessionStore();
  s.apply(ev('prompt'), 0);
  s.apply(ev('prompt', { src: 'codex', key: 'c' }), 0);
  assert.deepEqual(s.sweep(STALE_MS.codex - 1), []);
  assert.deepEqual(s.sweep(STALE_MS.codex).map((m) => `${m.src}:${m.state}`), ['codex:ended']);
  assert.deepEqual(s.sweep(STALE_MS.claude).map((m) => `${m.src}:${m.state}`), ['claude:ended']);

  const many = new SessionStore();
  for (let i = 0; i < MAX_SESSIONS + 2; i++) many.apply(ev('prompt', { key: `k${i}` }), i);
  const ended = many.sweep(100);
  assert.deepEqual(ended.map((m) => m.id), ['s1', 's2']);
});

test('最近活跃会话的工作目录（项目模式语音用）', () => {
  const s = new SessionStore();
  assert.equal(s.recentCwd(0, 1000), null);
  s.apply(ev('prompt', { key: 'a', cwd: '/p/one' }), 100);
  s.apply(ev('prompt', { key: 'b', cwd: '/p/two' }), 200);
  s.apply(ev('tool', { key: 'c' }), 300); // 没有 cwd 的会话不算
  assert.equal(s.recentCwd(300, 1000), '/p/two');
  s.apply(ev('tool', { key: 'a' }), 400); // 之后的事件不带 cwd 也沿用原来的
  assert.equal(s.recentCwd(400, 1000), '/p/one');
  s.apply(ev('end', { key: 'a' }), 500);
  assert.equal(s.recentCwd(500, 1000), '/p/two', '结束的会话不算');
  assert.equal(s.recentCwd(5000, 1000), null, '太久没动静的不算');
});
