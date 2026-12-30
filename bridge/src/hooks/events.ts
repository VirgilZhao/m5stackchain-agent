/**
 * 把 Claude Code hook 事件、Codex hook 事件、Codex `notify` 负载归一化成内部事件。
 *
 * 字段名依据（2026-12-28 核对）：
 * - Claude Code: https://code.claude.com/docs/en/hooks
 * - Codex hooks: https://learn.chatgpt.com/docs/hooks （developers.openai.com/codex/hooks 跳转到此）
 * - Codex notify: https://learn.chatgpt.com/docs/config-file/config-advanced
 * 两家的 hook stdin 都有 `session_id`、`cwd`、`hook_event_name`，工具类事件有 `tool_name`、`tool_input`。
 */
import { basename } from 'node:path';
import type { Source } from '../protocol.js';

export type EventType =
  | 'start' // 会话开始
  | 'prompt' // 用户提交了输入
  | 'tool' // 即将调用工具
  | 'tool_done' // 工具调用结束
  | 'permission' // 请求授权
  | 'wait' // 等待用户输入
  | 'stop' // 一轮结束
  | 'interrupt' // 用户打断
  | 'end'; // 会话结束

export interface AgentEvent {
  src: Source;
  /** 来源方的会话标识（Claude 的 session_id / Codex 的 session_id 或 thread-id）。 */
  key: string;
  type: EventType;
  /** 会话显示名：工作目录的最后一段。 */
  name: string;
  /** 会话的工作目录（绝对路径）；项目模式语音用。 */
  cwd?: string;
  /** permission：工具名。 */
  tool?: string;
  /** permission：要显示的内容；wait / stop：提示文字。未截断，由协议层截断。 */
  text?: string;
}

/** 这些工具的授权需要回传 `updatedInput` 才能放行（见 Claude Code 文档），机器人上不提供应答。 */
export const NO_REMOTE_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode']);

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

function sessionName(cwd: unknown): string {
  const c = str(cwd);
  return c ? basename(c) || c : '?';
}

/** 把工具输入概括成一行给授权卡片显示。 */
export function summarizeToolInput(tool: string, input: unknown): string {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object') return '';
  const i = input as Record<string, unknown>;
  const first = str(i.command) ?? str(i.file_path) ?? str(i.path) ?? str(i.notebook_path) ?? str(i.url) ?? str(i.pattern) ?? str(i.query);
  if (first) return first;
  if (Array.isArray(i.command)) return i.command.filter((x) => typeof x === 'string').join(' ');
  const desc = str(i.description) ?? str(i.prompt);
  if (desc) return desc;
  try {
    const s = JSON.stringify(input);
    return s === '{}' ? '' : s;
  } catch {
    return '';
  }
}

/** 需要把会话切到「等待输入」的 Notification 类型。 */
const WAIT_NOTIFICATIONS: ReadonlySet<string> = new Set([
  'permission_prompt',
  'idle_prompt',
  'elicitation_dialog',
  'elicitation_url_dialog',
  'agent_needs_input',
]);

/** 归一化一条 hook 事件（Claude Code 或 Codex）。不关心的事件返回 null。 */
export function normalizeHookEvent(src: Source, raw: unknown): AgentEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  const key = str(e.session_id);
  const hook = str(e.hook_event_name);
  if (!key || !hook) return null;
  const base: Pick<AgentEvent, 'src' | 'key' | 'name' | 'cwd'> = { src, key, name: sessionName(e.cwd) };
  const cwd = str(e.cwd);
  if (cwd && cwd.startsWith('/')) base.cwd = cwd;
  switch (hook) {
    case 'SessionStart':
      return { ...base, type: 'start' };
    case 'UserPromptSubmit':
      return { ...base, type: 'prompt' };
    case 'PreToolUse':
      return { ...base, type: 'tool' };
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return { ...base, type: 'tool_done' };
    case 'PermissionRequest': {
      const tool = str(e.tool_name) ?? 'Tool';
      return { ...base, type: 'permission', tool, text: summarizeToolInput(tool, e.tool_input) };
    }
    case 'Notification': {
      const nt = str(e.notification_type);
      // 没有 notification_type 的旧版本：一律当作等待输入。
      if (nt && !WAIT_NOTIFICATIONS.has(nt)) return null;
      const ev: AgentEvent = { ...base, type: 'wait' };
      const msg = str(e.message);
      if (msg) ev.text = msg;
      return ev;
    }
    case 'Stop':
    case 'StopFailure': {
      const ev: AgentEvent = { ...base, type: 'stop' };
      const msg = str(e.last_assistant_message);
      if (msg) ev.text = msg;
      return ev;
    }
    case 'Interrupt':
      return { ...base, type: 'interrupt' };
    case 'SessionEnd':
      return { ...base, type: 'end' };
    default:
      return null;
  }
}

/** 归一化 Codex `notify` 负载（目前只有 `agent-turn-complete` 一种）。 */
export function normalizeCodexNotify(raw: unknown): AgentEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (p.type !== 'agent-turn-complete') return null;
  const key = str(p['thread-id']);
  if (!key) return null;
  const ev: AgentEvent = { src: 'codex', key, type: 'stop', name: sessionName(p.cwd) };
  const msg = str(p['last-assistant-message']);
  if (msg) ev.text = msg;
  return ev;
}

export type HookDecision = 'allow' | 'deny';

/**
 * PreToolUse hook 的决策输出。只给项目模式语音的子进程用：它跑在 `claude -p` 里，
 * PermissionRequest 不会触发，所以写操作在 PreToolUse 这一步问人。
 * 不输出任何决策时，子进程的 dontAsk 模式会自己拒绝（没有应答就等于不允许）。
 */
export function preToolUseDecisionJson(decision: HookDecision, reason: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } });
}

/**
 * PermissionRequest hook 的决策输出（写到 hook 的 stdout）。
 * Claude Code 与 Codex 的格式相同；Codex 文档要求不要带 updatedInput / updatedPermissions / interrupt。
 */
export function permissionDecisionJson(decision: HookDecision): string {
  const d = decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: '用户在 StackChan 上拒绝了这次操作' };
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } });
}
