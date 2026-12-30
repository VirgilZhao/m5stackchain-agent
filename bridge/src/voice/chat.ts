import { basename } from 'node:path';
import { AbortedError, isEnoent, run, VoiceError, type RunResult } from './proc.js';

export interface ChatRequest {
  prompt: string;
  /** 续接的会话；null 开新会话。 */
  sessionId: string | null;
  signal?: AbortSignal;
  /** 项目模式：在这个目录里运行，可以读文件（只读）。null / 缺省 = 闲聊模式。 */
  projectDir?: string | null;
  /**
   * 项目模式下允许动手：每次写操作经 PreToolUse hook 回到 bridge 变成授权卡片。
   * token 放进子进程的环境变量，hook 带着它回来，用来对上是哪一轮语音。只有 Claude 支持；null / 缺省 = 只读。
   */
  write?: { token: string } | null;
  /** 流式收到一段回答文字时调用（Codex 是整条消息一次给）。 */
  onText: (delta: string) => void;
}

export interface ChatResult {
  sessionId: string | null;
}

export interface ChatBackend {
  ask(req: ChatRequest): Promise<ChatResult>;
}

/** 语音对话的附加系统提示。 */
export const VOICE_SYSTEM_PROMPT = [
  '你正在通过一个桌面小机器人和用户语音对话：用户说的话经过语音识别（可能有错别字或繁体字，按最可能的意思理解），你的回答会被语音合成念出来。',
  '要求：回答简短、口语化，一两句为宜；用户说中文就用简体中文回答，说英文就用英文回答。',
  '不要念代码、命令、网址和长路径，不要用 Markdown、列表或表情符号。',
  '这里是纯聊天：不要读写文件，不要执行命令，不要调用任何工具。',
].join('\n');

/** 项目模式的附加系统提示：前三条相同，最后一条换成「可以读、不能改」。 */
export function projectSystemPrompt(dir: string, write = false): string {
  const name = basename(dir) || dir;
  if (write) {
    return [
      ...VOICE_SYSTEM_PROMPT.split('\n').slice(0, 3),
      `你现在在用户的项目目录「${name}」里：可以读这里的文件来回答关于这个项目的问题。只是读东西时用 Read、Grep、Glob，不要用 Bash。`,
      '用户明确要求你改文件或运行命令时可以动手（Edit、Write、Bash）。每一次改动、每一条命令都要用户在屏幕上按确认后才会执行，所以只做用户要求的那一件事，能一步做完就不要拆成多步。',
      '如果操作被拒绝或没有得到确认：不要重试，不要换别的办法做同一件事，用一句话如实告诉用户没有执行。做成了就用一句话说做了什么。问题和项目无关时直接回答，不用翻文件。',
    ].join('\n');
  }
  return [
    ...VOICE_SYSTEM_PROMPT.split('\n').slice(0, 3),
    `你现在在用户的项目目录「${basename(dir) || dir}」里：可以读这里的文件来回答关于这个项目的问题，但只能读，不要修改任何文件，不要执行会改动东西的命令。问题和项目无关时直接回答，不用翻文件。`,
  ].join('\n');
}

/** 项目模式下 Claude 能用的工具：只有读。 */
export const PROJECT_READ_TOOLS = 'Read,Grep,Glob';
/** 允许动手时多出来的工具。它们不在 allowedTools 里，只有 PreToolUse hook 回了 allow 的那一次调用才会执行。 */
export const PROJECT_WRITE_TOOLS = ['Edit', 'Write', 'Bash'] as const;

/** 语音子进程的 PreToolUse hook：怎么调 `stackchan-hook voice`。 */
export interface VoiceHookSpec {
  /** 完整的 shell 命令（node 路径 + hook.js + ` voice`）。 */
  command: string;
  /** hook 的超时（秒）：比卡片的时限长一点。 */
  timeoutSec: number;
}

function quoteArg(p: string): string {
  return `"${p.replace(/(["\\$`])/g, '\\$1')}"`;
}
export function voiceHookCommand(nodePath: string, hookPath: string): string {
  return `${quoteArg(nodePath)} ${quoteArg(hookPath)} voice`;
}

/** 只给这一个子进程用的设置：写类工具调用之前先跑 hook。读类工具不经过 hook，速度不受影响。 */
export function voiceHookSettings(h: VoiceHookSpec): string {
  return JSON.stringify({
    hooks: { PreToolUse: [{ matcher: PROJECT_WRITE_TOOLS.join('|'), hooks: [{ type: 'command', command: h.command, timeout: h.timeoutSec }] }] },
  });
}

function parseJson(line: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(line);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const AUTH_RE = /authenticat|auth login|not logged in|log ?in|unauthorized|401|setup-token/i;

type Spawn = typeof run;

// ---- Claude Code ----

export interface ClaudeChatOptions {
  bin: string;
  cwd: string;
  model: string | null;
  systemPrompt?: string;
  timeoutMs?: number;
  runImpl?: Spawn;
  /** 允许动手时用的 hook；不给就永远只读。每次调用现取（卡片时限可以热更新）。 */
  voiceHook?: () => VoiceHookSpec;
}

/** 等人按确认要时间：允许动手的一轮给更长的总时限。 */
const WRITE_TIMEOUT_MS = 300_000;

/** `claude -p` 的参数。禁用全部内置工具、MCP、斜杠命令和用户/项目设置（因此也不会触发用户配置的 hooks）。 */
export function claudeArgs(
  o: Pick<ClaudeChatOptions, 'model' | 'systemPrompt'>,
  prompt: string,
  sessionId: string | null,
  projectDir: string | null = null,
  writeHook: VoiceHookSpec | null = null,
): string[] {
  const write = projectDir ? writeHook : null;
  const tools = write ? `${PROJECT_READ_TOOLS},${PROJECT_WRITE_TOOLS.join(',')}` : PROJECT_READ_TOOLS;
  const a = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    // 项目模式只开放读文件的三个工具；dontAsk 下没列进 allowedTools 的一律拒绝，所以仍然改不了东西。
    // 允许动手时多给 Edit / Write / Bash，但不放进 allowedTools：每次调用要 hook 回 allow 才执行，
    // hook 没回复（bridge 不在、超时）就落回 dontAsk 的拒绝。不用任何跳过权限检查的参数。
    '--tools', projectDir ? tools : '',
    ...(projectDir ? ['--allowedTools', PROJECT_READ_TOOLS] : []),
    ...(write ? ['--settings', voiceHookSettings(write)] : []),
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--setting-sources', '',
    '--permission-mode', 'dontAsk',
    '--append-system-prompt', projectDir ? projectSystemPrompt(projectDir, !!write) : (o.systemPrompt ?? VOICE_SYSTEM_PROMPT),
  ];
  if (o.model) a.push('--model', o.model);
  if (sessionId) a.push('--resume', sessionId);
  a.push('--', prompt);
  return a;
}

export interface StreamState {
  sessionId: string | null;
  gotText: boolean;
  error: string | null;
  /** Codex：这一轮已经结束（`turn.completed`），后面只剩进程自己收尾。 */
  turnDone?: boolean;
}

/** 处理 `claude -p --output-format stream-json` 的一行。 */
export function onClaudeLine(line: string, st: StreamState, onText: (d: string) => void): void {
  const o = parseJson(line);
  if (!o) return;
  if (typeof o.session_id === 'string' && o.session_id) st.sessionId = o.session_id;
  if (o.type === 'stream_event') {
    const ev = obj(o.event);
    const delta = obj(ev?.delta);
    if (ev?.type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
      st.gotText = true;
      onText(delta.text);
    } else if (ev?.type === 'content_block_stop' && st.gotText) {
      // 一段文字结束：补一个换行，让最后一句立刻交出去。
      onText('\n');
    }
  } else if (o.type === 'result') {
    if (o.is_error === true) st.error = str(o.result) || 'error';
    else if (!st.gotText && typeof o.result === 'string' && o.result) {
      st.gotText = true;
      onText(o.result);
    }
  }
}

export class ClaudeChat implements ChatBackend {
  constructor(private readonly o: ClaudeChatOptions) {}

  async ask(req: ChatRequest): Promise<ChatResult> {
    const st: StreamState = { sessionId: null, gotText: false, error: null };
    let r: RunResult;
    try {
      const hook = req.write && req.projectDir && this.o.voiceHook ? this.o.voiceHook() : null;
      const opts: Parameters<Spawn>[2] = {
        cwd: req.projectDir ?? this.o.cwd,
        timeoutMs: this.o.timeoutMs ?? (hook ? WRITE_TIMEOUT_MS : 120_000),
        onLine: (l) => onClaudeLine(l, st, req.onText),
      };
      if (req.signal) opts.signal = req.signal;
      if (hook && req.write) opts.env = { ...process.env, STACKCHAN_VOICE_TOKEN: req.write.token };
      r = await (this.o.runImpl ?? run)(this.o.bin, claudeArgs(this.o, req.prompt, req.sessionId, req.projectDir ?? null, hook), opts);
    } catch (e) {
      if (isEnoent(e)) throw new VoiceError('找不到 claude 命令', `claude not found: ${this.o.bin}`, 'missing');
      throw e;
    }
    if (st.error || r.code !== 0) {
      const detail = st.error ?? `claude exit ${r.code}: ${r.stderr.slice(0, 200)}`;
      if (AUTH_RE.test(detail)) throw new VoiceError('Claude 未登录，请在电脑上登录', detail, 'auth');
      throw new VoiceError('Claude 出错了', detail);
    }
    if (!st.gotText) throw new VoiceError('Claude 没有回答', 'empty reply');
    return { sessionId: st.sessionId };
  }
}

// ---- Codex ----

export interface CodexChatOptions {
  bin: string;
  cwd: string;
  model: string | null;
  /** model_reasoning_effort；null 用 Codex 的默认值。 */
  effort: string | null;
  systemPrompt?: string;
  timeoutMs?: number;
  runImpl?: Spawn;
}

/**
 * `codex exec` 的参数。只读沙箱（不能写文件、不能联网）、不读用户配置和规则、不跑 hooks。
 * `ChatRequest.write` 在这里不起作用：`codex exec` 没有办法让人逐次确认，所以 Codex 一直只读。
 * Codex 没有「附加系统提示」的参数，所以新会话的第一句把要求写在用户的话前面。
 */
export function codexArgs(o: Pick<CodexChatOptions, 'model' | 'effort' | 'systemPrompt'>, prompt: string, sessionId: string | null, projectDir: string | null = null): string[] {
  const common = ['--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--disable', 'hooks', '-c', 'sandbox_mode="read-only"'];
  if (o.effort) common.push('-c', `model_reasoning_effort="${o.effort}"`);
  if (o.model) common.push('-m', o.model);
  if (sessionId) return ['exec', 'resume', ...common, sessionId, prompt];
  // 项目模式只是换工作目录和提示语；沙箱仍是只读（能读文件、跑只读命令，写不了、联不了网）。
  const sys = projectDir ? projectSystemPrompt(projectDir) : (o.systemPrompt ?? VOICE_SYSTEM_PROMPT);
  return ['exec', ...common, '-s', 'read-only', `${sys}\n\n用户说：${prompt}`];
}

/** 处理 `codex exec --json` 的一行。 */
export function onCodexLine(line: string, st: StreamState, onText: (d: string) => void): void {
  const o = parseJson(line);
  if (!o) return;
  if (o.type === 'thread.started' && typeof o.thread_id === 'string') st.sessionId = o.thread_id;
  else if (o.type === 'item.completed') {
    const item = obj(o.item);
    if (item?.type === 'agent_message' && typeof item.text === 'string' && item.text) {
      // 整条消息一次到齐：末尾补一个换行，让最后一句立刻交出去，不用等进程退出（Codex 收尾要好几秒）。
      onText(item.text + '\n');
      st.gotText = true;
    }
  } else if (o.type === 'turn.completed') st.turnDone = true;
  else if (o.type === 'error') st.error = str(o.message) || 'error';
  else if (o.type === 'turn.failed') st.error = str(obj(o.error)?.message) || st.error || 'turn failed';
}

export class CodexChat implements ChatBackend {
  /** 上一轮的 codex 进程（可能还在收尾）。下一轮等它退出后再启动，免得两个进程同时动同一个会话。 */
  private winding: Promise<void> = Promise.resolve();

  constructor(private readonly o: CodexChatOptions) {}

  /**
   * `codex exec` 在 `turn.completed` 之后还要好几秒才退出（实测约 8 秒，0.164.0）。
   * 回答已经完整，所以这里一见到 `turn.completed` 就返回，让进程自己收尾（不杀它，会话记录要写完才能续接）。
   */
  async ask(req: ChatRequest): Promise<ChatResult> {
    await waitOrAbort(this.winding, req.signal);
    const st: StreamState = { sessionId: req.sessionId, gotText: false, error: null };
    const inner = new AbortController();
    let early = false;
    let signalEarly!: () => void;
    const earlyP = new Promise<'early'>((r) => (signalEarly = () => r('early')));
    // 回答完整之后的取消（这一轮正常结束时也会触发）不再传给进程。
    const onAbort = (): void => {
      if (!early) inner.abort();
    };
    if (req.signal?.aborted) throw new AbortedError();
    req.signal?.addEventListener('abort', onAbort, { once: true });
    const opts: Parameters<Spawn>[2] = {
      cwd: req.projectDir ?? this.o.cwd,
      timeoutMs: this.o.timeoutMs ?? 120_000,
      signal: inner.signal,
      onLine: (l) => {
        onCodexLine(l, st, req.onText);
        if (st.turnDone && st.gotText && !early) {
          early = true;
          signalEarly();
        }
      },
    };
    const proc = (this.o.runImpl ?? run)(this.o.bin, codexArgs(this.o, req.prompt, req.sessionId, req.projectDir ?? null), opts);
    this.winding = proc.then(
      () => {},
      () => {},
    ).finally(() => req.signal?.removeEventListener('abort', onAbort));
    let r: RunResult | 'early';
    try {
      r = await Promise.race([proc, earlyP]);
    } catch (e) {
      if (isEnoent(e)) throw new VoiceError('找不到 codex 命令', `codex not found: ${this.o.bin}`, 'missing');
      throw e;
    }
    if (r === 'early') return { sessionId: st.sessionId };
    if (!st.gotText) {
      const detail = st.error ?? `codex exit ${r.code}: ${r.stderr.slice(-300)}`;
      if (AUTH_RE.test(detail)) throw new VoiceError('Codex 未登录，请在电脑上登录', detail, 'auth');
      throw new VoiceError('Codex 出错了', detail);
    }
    return { sessionId: st.sessionId };
  }
}

/** 等 p 结束；等的过程中被取消就抛 AbortedError。 */
function waitOrAbort(p: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new AbortedError());
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new AbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    void p.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}
