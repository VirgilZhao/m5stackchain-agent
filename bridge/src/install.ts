import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/**
 * `install` / `uninstall` 的计划部分：算出要对 hooks 配置做的改动并生成 diff。
 * 真正写入的部分在文件后半：applyStatusLine（状态栏）和 applyHooks（hooks）。
 *
 * 配置格式依据（2026-12-28 核对）：
 * - Claude Code `~/.claude/settings.json` 的 `hooks`：https://code.claude.com/docs/en/hooks
 * - Codex `~/.codex/hooks.json`：https://learn.chatgpt.com/docs/hooks
 * 两者结构相同：{ hooks: { 事件名: [ { matcher?, hooks: [ { type:"command", command, timeout(秒) } ] } ] } }
 */

/** 写进 command 末尾的 shell 注释，用来认出哪些条目是我们加的。 */
export const MARKER = '# stackchan-hook';

export const CLAUDE_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Stop',
  'StopFailure',
] as const;
// `Interrupt` 不在上面：Claude Code 2.1.322 没有这个事件名，写进去可能让整份设置校验失败。

/** 各家的全部事件名，按 agent 取。 */
export const eventsFor = (agent: 'claude' | 'codex'): readonly string[] => (agent === 'claude' ? CLAUDE_EVENTS : CODEX_EVENTS);

/**
 * Codex 的事件名：codex-cli 0.164.0 的可执行文件里能找到这些名字对应的
 * session_start / session_end / user_prompt_submit / pre_tool_use / post_tool_use / permission_request / stop / interrupt，
 * 本机 ~/.codex/hooks.json 里别的工具也在用其中大部分。
 */
export const CODEX_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'Interrupt'] as const;

type HooksMap = Record<string, unknown[]>;

export interface PlanOptions {
  agent: 'claude' | 'codex';
  nodePath: string;
  hookPath: string;
  askTtlSec: number;
}

function quote(p: string): string {
  return `"${p.replace(/(["\\$`])/g, '\\$1')}"`;
}

export function hookCommand(o: PlanOptions): string {
  return `${quote(o.nodePath)} ${quote(o.hookPath)} ${o.agent} ${MARKER}`;
}

function isOurGroup(group: unknown): boolean {
  if (!group || typeof group !== 'object') return false;
  const hooks = (group as { hooks?: unknown }).hooks;
  return Array.isArray(hooks) && hooks.some((h) => typeof (h as { command?: unknown })?.command === 'string' && (h as { command: string }).command.includes(MARKER));
}

/** 去掉我们加的条目；别人的条目原样保留。 */
export function removeOurHooks(hooks: unknown): HooksMap {
  const out: HooksMap = {};
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return out;
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) {
      out[event] = groups as unknown[];
      continue;
    }
    const kept = groups.filter((g) => !isOurGroup(g));
    if (kept.length > 0) out[event] = kept;
  }
  return out;
}

/**
 * 在现有 hooks 上加上我们的条目（先去掉旧的，所以重复执行结果不变）。
 * 原有事件的先后顺序保持不变，我们的条目排在每个事件的最后；新事件追加在末尾。
 */
export function addOurHooks(hooks: unknown, o: PlanOptions): HooksMap {
  const command = hookCommand(o);
  const events = eventsFor(o.agent);
  const ours = (event: string): Record<string, unknown> => {
    const handler: Record<string, unknown> = { type: 'command', command };
    if (event === 'PermissionRequest') {
      // 必须同步等结果；超时要比 bridge 的应答时限长，留出余量。
      handler.timeout = o.askTtlSec + 15;
    } else {
      handler.timeout = 5;
      // Claude Code：其余事件放后台跑，不拖慢每次工具调用。Codex 的 async 未实测，先保持同步。
      if (o.agent === 'claude') handler.async = true;
    }
    return { hooks: [handler] };
  };
  const out: HooksMap = {};
  const src = hooks && typeof hooks === 'object' && !Array.isArray(hooks) ? (hooks as Record<string, unknown>) : {};
  for (const [event, groups] of Object.entries(src)) {
    if (!Array.isArray(groups)) {
      out[event] = groups as unknown[];
      continue;
    }
    const kept = groups.filter((g) => !isOurGroup(g));
    if (events.includes(event)) out[event] = [...kept, ours(event)];
    else if (kept.length > 0) out[event] = kept;
  }
  for (const event of events) if (!(event in out)) out[event] = [ours(event)];
  return out;
}

/** 最小的行级 diff（LCS），输出统一 diff 风格的片段，只带少量上下文。 */
export function lineDiff(before: string, after: string, context = 2): string {
  const a = before.split('\n');
  const b = after.split('\n');
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const ops: { tag: ' ' | '-' | '+'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ tag: ' ', text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push({ tag: '-', text: a[i++]! });
    } else {
      ops.push({ tag: '+', text: b[j++]! });
    }
  }
  while (i < n) ops.push({ tag: '-', text: a[i++]! });
  while (j < m) ops.push({ tag: '+', text: b[j++]! });

  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, k) => {
    if (op.tag === ' ') return;
    for (let x = Math.max(0, k - context); x <= Math.min(ops.length - 1, k + context); x++) keep[x] = true;
  });
  const out: string[] = [];
  let skipped = false;
  ops.forEach((op, k) => {
    if (!keep[k]) {
      skipped = true;
      return;
    }
    if (skipped && out.length > 0) out.push('  …');
    skipped = false;
    out.push(`${op.tag} ${op.text}`);
  });
  return out.join('\n');
}

/** 只对 `hooks` 这一段生成 diff（不碰、也不显示配置文件里的其他内容，例如 env）。 */
export function hooksDiff(before: unknown, after: HooksMap): string {
  const norm = (h: unknown) => JSON.stringify(h && typeof h === 'object' ? h : {}, null, 2);
  const a = norm(before);
  const b = norm(after);
  return a === b ? '' : lineDiff(a, b);
}

// ---- 状态栏 ----

/** 写进 statusLine.command 末尾的 shell 注释，用来认出这是我们的包裹器。 */
export const STATUSLINE_MARKER = '# stackchan-statusline';

export interface StatusLinePlan {
  /** 改动后的 `statusLine` 值；undefined 表示删掉这个键。 */
  statusLine: unknown;
  /** 要保存到 bridge 自己的 config.json 里的原命令；null 表示清掉。 */
  savedCommand: string | null;
  changed: boolean;
}

function isOurStatusLine(sl: unknown): boolean {
  return !!sl && typeof sl === 'object' && typeof (sl as { command?: unknown }).command === 'string' && (sl as { command: string }).command.includes(STATUSLINE_MARKER);
}

/**
 * install：把现有状态栏命令换成包裹器，原命令记到 bridge 的 config.json（statuslineCommand）。
 * `statusLine` 里的其他字段（padding、refreshInterval 等）不动。
 */
export function wrapStatusLine(current: unknown, savedCommand: string | null, nodePath: string, scriptPath: string): StatusLinePlan {
  if (isOurStatusLine(current)) return { statusLine: current, savedCommand, changed: false };
  const base = current && typeof current === 'object' && !Array.isArray(current) ? (current as Record<string, unknown>) : {};
  const original = typeof base.command === 'string' && base.command ? base.command : null;
  const command = `${quote(nodePath)} ${quote(scriptPath)} ${STATUSLINE_MARKER}`;
  return { statusLine: { ...base, type: 'command', command }, savedCommand: original, changed: true };
}

/** uninstall：恢复原命令；当初没有状态栏的话就把整个键删掉。 */
export function unwrapStatusLine(current: unknown, savedCommand: string | null): StatusLinePlan {
  if (!isOurStatusLine(current)) return { statusLine: current, savedCommand, changed: false };
  if (!savedCommand) return { statusLine: undefined, savedCommand: null, changed: true };
  return { statusLine: { ...(current as Record<string, unknown>), command: savedCommand }, savedCommand: null, changed: true };
}

export function jsonDiff(before: unknown, after: unknown): string {
  const norm = (v: unknown) => (v === undefined ? '（无）' : JSON.stringify(v, null, 2));
  const a = norm(before);
  const b = norm(after);
  return a === b ? '' : lineDiff(a, b, 3);
}

// ---- 真正写入 statusLine（hooks 仍然只打印）----

export interface ApplyOptions {
  settingsPath: string;
  /** bridge 自己的 config.json。 */
  configPath: string;
  nodePath: string;
  scriptPath: string;
  uninstall: boolean;
  now?: Date;
}

export interface ApplyResult {
  changed: boolean;
  /** 备份文件路径；没有改动或原文件不存在时为 null。 */
  backupPath: string | null;
  message: string;
}

function readObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const v: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${path} 不是 JSON 对象`);
  return v as Record<string, unknown>;
}

/** 备份文件名；同一秒内已经有一份时加序号，绝不覆盖已有的备份。 */
function freshBackupPath(path: string, ts: string): string {
  const base = `${path}.stackchan-backup-${ts}`;
  if (!existsSync(base)) return base;
  for (let i = 2; ; i++) if (!existsSync(`${base}-${i}`)) return `${base}-${i}`;
}

function writeAtomic(path: string, text: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.stackchan-tmp`;
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/**
 * 只改 settings.json 的 `statusLine` 和 bridge config.json 的 `statuslineCommand`。
 * 写之前把 settings.json 备份成同目录下带时间戳的副本；写之后重新读回，确认其他键一个都没变，
 * 否则用备份还原并抛错。
 */
export function applyStatusLine(o: ApplyOptions): ApplyResult {
  const settings = readObject(o.settingsPath);
  const config = readObject(o.configPath);
  const saved = typeof config.statuslineCommand === 'string' && config.statuslineCommand ? config.statuslineCommand : null;
  const plan = o.uninstall ? unwrapStatusLine(settings.statusLine, saved) : wrapStatusLine(settings.statusLine, saved, o.nodePath, o.scriptPath);
  if (!plan.changed) return { changed: false, backupPath: null, message: o.uninstall ? 'statusLine 不是包裹器，无需还原。' : 'statusLine 已经是包裹器，无需改动。' };

  const ts = (o.now ?? new Date()).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  let backupPath: string | null = null;
  let mode = 0o600;
  if (existsSync(o.settingsPath)) {
    mode = statSync(o.settingsPath).mode & 0o777;
    backupPath = freshBackupPath(o.settingsPath, ts);
    copyFileSync(o.settingsPath, backupPath);
    chmodSync(backupPath, mode);
  }

  // install：先记下原命令再换 statusLine；uninstall：先还原 statusLine 再清掉记录。
  // 这样任何一步中断，包裹器都还找得到原命令。
  const writeConfig = (): void => {
    const next = { ...config };
    if (plan.savedCommand) next.statuslineCommand = plan.savedCommand;
    else delete next.statuslineCommand;
    writeAtomic(o.configPath, JSON.stringify(next, null, 2) + '\n', 0o600);
  };
  const writeSettings = (): void => {
    const next: Record<string, unknown> = { ...settings };
    if (plan.statusLine === undefined) delete next.statusLine;
    else next.statusLine = plan.statusLine;
    writeAtomic(o.settingsPath, JSON.stringify(next, null, 2) + '\n', mode);
    const after = readObject(o.settingsPath);
    const strip = (x: Record<string, unknown>) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'statusLine'));
    if (!isDeepStrictEqual(strip(after), strip(settings)) || !isDeepStrictEqual(after.statusLine, plan.statusLine)) {
      if (backupPath) copyFileSync(backupPath, o.settingsPath);
      throw new Error('写入后校验失败，已用备份还原');
    }
  };
  if (o.uninstall) {
    writeSettings();
    writeConfig();
  } else {
    writeConfig();
    writeSettings();
  }
  return { changed: true, backupPath, message: o.uninstall ? 'statusLine 已还原为原命令。' : 'statusLine 已换成包裹器，原命令记在 bridge 的 config.json 里。' };
}

// ---- 真正写入 hooks ----

export interface ApplyHooksOptions {
  agent: 'claude' | 'codex';
  /** Claude Code 的 settings.json，或 Codex 的 hooks.json。 */
  settingsPath: string;
  nodePath: string;
  hookPath: string;
  askTtlSec: number;
  uninstall: boolean;
  now?: Date;
}

export interface ApplyHooksResult extends ApplyResult {
  /** 写入后带我们条目的事件名。 */
  events: string[];
}

/**
 * 只改目标文件的 `hooks` 一个键：加上（或去掉）带 MARKER 的条目，别人的条目原样保留。
 * 写之前备份成同目录下带时间戳的副本；写之后重新读回逐键核对，
 * 除 `hooks` 外有任何不同、或 `hooks` 和预期不一致，就用备份还原并抛错。
 * 文件不是合法 JSON 时直接抛错，什么都不动。已经是目标状态时不改、不备份。
 */
export function applyHooks(o: ApplyHooksOptions): ApplyHooksResult {
  const existed = existsSync(o.settingsPath);
  const doc = readObject(o.settingsPath);
  const before = doc.hooks;
  const after = o.uninstall ? removeOurHooks(before) : addOurHooks(before, o);
  const ourEvents = (h: HooksMap): string[] => Object.keys(h).filter((e) => Array.isArray(h[e]) && h[e]!.some(isOurGroup));
  const beforeNorm = before && typeof before === 'object' && !Array.isArray(before) ? before : {};
  if (isDeepStrictEqual(beforeNorm, after)) {
    return { changed: false, backupPath: null, events: ourEvents(after), message: '无需改动' };
  }
  const next: Record<string, unknown> = { ...doc };
  // 去掉我们的条目后一条不剩：把整个键删掉（原来没有 hooks 键的文件，装了再卸能回到原样）。
  if (Object.keys(after).length > 0) next.hooks = after;
  else delete next.hooks;

  const ts = (o.now ?? new Date()).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  let backupPath: string | null = null;
  let mode = 0o600;
  if (existed) {
    mode = statSync(o.settingsPath).mode & 0o777;
    backupPath = freshBackupPath(o.settingsPath, ts);
    copyFileSync(o.settingsPath, backupPath);
    chmodSync(backupPath, mode);
  }
  writeAtomic(o.settingsPath, JSON.stringify(next, null, 2) + '\n', mode);

  const check = readObject(o.settingsPath);
  const strip = (x: Record<string, unknown>) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'hooks'));
  if (!isDeepStrictEqual(strip(check), strip(doc)) || !isDeepStrictEqual(check.hooks, next.hooks)) {
    if (backupPath) copyFileSync(backupPath, o.settingsPath);
    throw new Error('写入后校验失败，已用备份还原');
  }
  return { changed: true, backupPath, events: ourEvents(after), message: o.uninstall ? 'hooks 已移除。' : 'hooks 已安装。' };
}
