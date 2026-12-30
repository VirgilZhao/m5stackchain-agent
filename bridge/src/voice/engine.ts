import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { VoiceHandler, VoicePermDenied, VoicePermOutcome, VoicePermRequest } from '../bridge.js';
import { summarizeToolInput } from '../hooks/events.js';
import type { BridgeMsg, Source, VoiceOpMsg, VoiceStateMsg } from '../protocol.js';
import type { ChatBackend } from './chat.js';
import { chunkPcm, decodeFrame, encodeFrame, FRAME_MS } from './frames.js';
import { AbortedError, VoiceError } from './proc.js';
import { SentenceSplitter, speakable } from './sentences.js';
import type { Stt } from './stt.js';
import type { Tts } from './tts.js';
import { DEFAULT_VAD, Vad, type VadOptions } from './vad.js';

export interface VoiceEngineOptions {
  stt: Stt;
  tts: Tts;
  chat: Record<Source, ChatBackend>;
  /** 发给某条连接；返回 false 表示连接不在或写不进去。 */
  send: (linkId: string, msg: BridgeMsg) => boolean;
  log?: (m: string) => void;
  now?: () => number;
  vad?: Partial<VadOptions>;
  /** 这么久没有语音就开新会话。 */
  sessionIdleMs?: number;
  /** 下行音频最多比实时领先多少（机器人侧缓冲很小）。 */
  leadMs?: number;
  /** 录音中这么久没收到任何音频帧，就当机器人那边停了。 */
  frameGapMs?: number;
  /** Claude 未登录时改用 Codex 回答（会先说一声）。 */
  fallbackToCodex?: boolean;
  /** 机器人的 start 没带 target 时用谁；缺省 claude。 */
  defaultTarget?: () => Source;
  /** 项目模式：返回这一轮要用的项目目录（绝对路径），null 表示闲聊模式。每轮问一次。 */
  projectDir?: () => string | null;
  /** 状态变了（开始听、识别完、开始说、结束）时调用；控制通道据此推快照。 */
  onChange?: () => void;
  /** 项目模式下允许动手吗（`voice.project.allowWrite`）；每轮问一次。不给 = 只读。 */
  allowWrite?: () => boolean;
  /** 把一次写操作变成授权卡片（`Bridge.requestVoicePermission`）。不给 = 只读。 */
  permission?: (req: VoicePermRequest) => { pending: boolean; done: Promise<VoicePermOutcome>; cancel: () => void };
  /** 用过授权的一轮结束后调用（`Bridge.endVoiceSession`）。 */
  endPermission?: () => void;
}

type Phase = 'listening' | 'thinking' | 'speaking';

interface Turn {
  linkId: string;
  target: Source;
  phase: Phase;
  abort: AbortController;
  vad: Vad;
  frames: Buffer[];
  gapTimer?: ReturnType<typeof setTimeout>;
  /** 项目模式用的目录；闲聊模式为 null。 */
  projectDir: string | null;
  /** 这一轮的随机令牌：语音子进程的 hook 带着它回来请求授权。 */
  token: string;
  /** 这一轮允许动手（项目模式 + allowWrite 开着）。 */
  write: boolean;
  /** 还没答的授权卡片的取消函数。 */
  asks: Set<() => void>;
  usedPermission: boolean;
  /** 已经说过的固定提示（同一轮同一句只说一次）。 */
  said: Set<string>;
  /** 把一句话排进这一轮的播放队列；开始回答之后才有。 */
  say?: (s: string) => void;
  /** 最近发给机器人的语音状态。 */
  lastState: VoiceStateMsg;
}

interface Spoken {
  text: string;
  pcm: Promise<Buffer>;
}

export interface VoiceStatus {
  state: Phase | 'idle';
  turns: number;
  /** 最近一轮：从说完到第一帧下行音频的毫秒数，以及各环节耗时。 */
  last: { target: Source; sttMs: number; firstTextMs: number; firstAudioMs: number; heard: string } | null;
  lastError: string | null;
  /** 以下几项给控制通道的快照用。 */
  target: Source;
  lastText: string | null;
  lastReply: string | null;
  /** 最近一轮成功的对话：说完 → 识别完 / 第一帧下行音频 / 播完，毫秒。 */
  lastMs: { stt: number; first: number; total: number } | null;
  /** 最近一轮的出错原因；成功或新一轮开始后为 null。 */
  err: string | null;
  /** 当前（或最近一轮）用的项目目录；闲聊模式为 null。 */
  project: string | null;
}

const FALLBACK_NOTICE = 'Claude 没登录，这次由 Codex 回答。';
/** 出了授权卡片时先说的一句。 */
export const CONFIRM_NOTICE = '需要你在屏幕上确认。';
/** 不出卡片就直接不允许时说的一句。 */
const DENIED_NOTICE: Partial<Record<VoicePermDenied, string>> = {
  dnd: '免打扰开着，没有执行。',
  disabled: '授权功能关着，没有执行。',
};
const NO_RETRY = '不要重试，也不要换别的办法做同一件事，用一句话如实告诉用户这次没有执行。';
/** 回给语音子进程（也就是给模型看）的说明。 */
const DENY_REASON: Record<VoicePermDenied, string> = {
  deny: `用户在屏幕上拒绝了，这次操作没有执行。${NO_RETRY}`,
  timeout: `没有人在屏幕上确认（超时），这次操作没有执行。${NO_RETRY}`,
  pc: `用户选择回电脑上处理，这次操作没有执行。${NO_RETRY}`,
  dnd: `免打扰开着，不能请用户确认，这次操作没有执行（已经告诉用户了）。${NO_RETRY}`,
  disabled: `授权功能关着，这次操作没有执行（已经告诉用户了）。${NO_RETRY}`,
  offline: `机器人不在线，没法请用户确认，这次操作没有执行。${NO_RETRY}`,
  cancelled: `这次操作被取消了，没有执行。${NO_RETRY}`,
};
const OUTSIDE_REASON = `这个文件不在项目目录里，不允许改，这次操作没有执行。${NO_RETRY}`;
const STALE_REASON = '这一轮语音对话已经结束，操作没有执行。';

/** 把路径里已经存在的那一段解析成真实路径（文件可能还不存在）。 */
function realish(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest);
    } catch {
      const up = dirname(cur);
      if (up === cur) return resolve(p);
      rest.unshift(basename(cur));
      cur = up;
    }
  }
}

/** file 在 dir 里面吗（相对路径按 dir 算；符号链接按真实位置算）。 */
export function insideDir(dir: string, file: string): boolean {
  const d = realish(dir);
  const f = realish(resolve(dir, file));
  return f.startsWith(d.endsWith(sep) ? d : d + sep);
}
/** Claude 登录失败后，这段时间内直接用 Codex，不再每句都先试一次。 */
const AUTH_RETRY_MS = 10 * 60_000;

/**
 * 语音对话的状态机：listening → thinking → speaking → idle。
 * 同一时间只有一轮对话；新的 start 会打断正在进行的一轮（等同 cancel 后重新开始）。
 * 识别、对话、合成都是注入的，可以各自替换。
 */
export class VoiceEngine implements VoiceHandler {
  private turn: Turn | null = null;
  private readonly sessions = new Map<string, { id: string; lastMs: number }>();
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private readonly vadOpts: VadOptions;
  private readonly leadMs: number;
  private readonly frameGapMs: number;
  private readonly sessionIdleMs: number;
  private claudeAuthFailedMs = 0;
  private turns = 0;
  private last: VoiceStatus['last'] = null;
  private lastError: string | null = null;
  private lastTarget: Source = 'claude';
  private lastText: string | null = null;
  private lastReply: string | null = null;
  private lastMs: VoiceStatus['lastMs'] = null;
  private err: string | null = null;
  private project: string | null = null;

  constructor(private readonly o: VoiceEngineOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.vadOpts = { ...DEFAULT_VAD, ...o.vad };
    this.leadMs = o.leadMs ?? 300;
    this.frameGapMs = o.frameGapMs ?? 1500;
    this.sessionIdleMs = o.sessionIdleMs ?? 5 * 60_000;
  }

  status(): VoiceStatus {
    return {
      state: this.turn?.phase ?? 'idle',
      turns: this.turns,
      last: this.last,
      lastError: this.lastError,
      target: this.turn?.target ?? (this.turns > 0 ? this.lastTarget : (this.o.defaultTarget?.() ?? 'claude')),
      lastText: this.lastText,
      lastReply: this.lastReply,
      lastMs: this.lastMs,
      err: this.err,
      project: this.project,
    };
  }

  private changed(): void {
    try {
      this.o.onChange?.();
    } catch {
      // 观察者出错不影响语音
    }
  }

  // ---- 来自机器人 ----

  onOp(linkId: string, msg: VoiceOpMsg): void {
    const t = this.turn;
    switch (msg.op) {
      case 'start': {
        if (t && t.asks.size > 0) {
          // 有授权卡片在等人按：不开始新一轮听写。说出来的话不能用来应答卡片，卡片只能用手按。
          this.log('语音：有授权卡片在等确认，忽略新的 start');
          if (t.linkId === linkId) this.o.send(linkId, t.lastState);
          else this.o.send(linkId, { t: 'voice', state: 'idle', err: '正在等待确认' });
          break;
        }
        if (t) {
          // 打断：停掉当前这轮。换了一台机器人的话，告诉原来那台已经结束。
          this.drop(t);
          if (t.linkId !== linkId) this.o.send(t.linkId, { t: 'voice', state: 'idle' });
        }
        const target = msg.target ?? this.o.defaultTarget?.() ?? 'claude';
        const turn: Turn = {
          linkId,
          target,
          phase: 'listening',
          abort: new AbortController(),
          vad: new Vad(this.vadOpts),
          frames: [],
          projectDir: null,
          token: randomBytes(16).toString('hex'),
          write: false,
          asks: new Set(),
          usedPermission: false,
          said: new Set(),
          lastState: { t: 'voice', state: 'listening' },
        };
        this.turn = turn;
        this.turns += 1;
        this.lastTarget = target;
        this.err = null;
        this.changed();
        this.state(turn, { t: 'voice', state: 'listening' });
        this.armGap(turn);
        break;
      }
      case 'stop':
        if (t && t.linkId === linkId && t.phase === 'listening') this.endListening(t);
        break;
      case 'cancel':
        if (t && t.linkId === linkId) {
          this.log(`语音：已取消（${t.phase}）`);
          this.finish(t);
        }
        break;
    }
  }

  onAudio(linkId: string, d: string): void {
    const t = this.turn;
    // 不在录音（包括正在回答）时，上行音频一律忽略。
    if (!t || t.linkId !== linkId || t.phase !== 'listening') return;
    const frame = decodeFrame(d);
    if (!frame) return;
    t.frames.push(frame);
    this.armGap(t);
    const r = t.vad.push(frame);
    if (r === 'continue') return;
    if (r === 'nospeech') this.finish(t);
    else this.endListening(t);
  }

  onLinkClose(linkId: string): void {
    if (this.turn?.linkId === linkId) this.drop(this.turn);
  }

  /** bridge 退出时调用。 */
  stop(): void {
    if (this.turn) this.drop(this.turn);
  }

  // ---- 一轮对话 ----

  private armGap(t: Turn): void {
    clearTimeout(t.gapTimer);
    t.gapTimer = setTimeout(() => {
      if (this.turn !== t || t.phase !== 'listening') return;
      if (t.vad.spoke) this.endListening(t);
      else this.finish(t, t.frames.length === 0 ? '没有收到声音' : undefined);
    }, this.frameGapMs);
    t.gapTimer.unref?.();
  }

  /** 停掉一轮，不通知机器人。 */
  private drop(t: Turn): void {
    clearTimeout(t.gapTimer);
    t.abort.abort();
    // 这一轮没了：还在等的授权卡片一并收起（等同不允许）。
    for (const cancel of [...t.asks]) cancel();
    t.asks.clear();
    if (this.turn === t) this.turn = null;
    if (t.usedPermission) {
      t.usedPermission = false;
      try {
        this.o.endPermission?.();
      } catch {
        // 收尾出错不影响语音
      }
    }
    this.changed();
  }

  /** 给机器人发一条语音状态，并记下来（start 被忽略时原样重发）。 */
  private state(t: Turn, msg: VoiceStateMsg): void {
    t.lastState = msg;
    this.o.send(t.linkId, msg);
  }

  // ---- 写操作的授权（项目模式）----

  /**
   * 语音子进程的 PreToolUse hook 来问：这次写操作能不能做。
   * 只认当前这一轮的令牌；结果只来自授权卡片（机器人或 Mac 面板上用手按），
   * 这里没有任何一条路径会把识别出来的话当成应答。
   */
  onPermission(token: string, raw: unknown): { done: Promise<{ allow: boolean; reason: string }>; cancel: () => void } {
    const deny = (reason: string) => ({ done: Promise.resolve({ allow: false, reason }), cancel: () => {} });
    const t = this.turn;
    if (!t || !t.write || !t.projectDir || !this.o.permission || !token || token !== t.token || t.phase === 'listening') return deny(STALE_REASON);
    const e = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const tool = typeof e.tool_name === 'string' && e.tool_name ? e.tool_name : '';
    if (!tool) return deny(STALE_REASON);
    const input = e.tool_input && typeof e.tool_input === 'object' ? (e.tool_input as Record<string, unknown>) : {};
    let text = summarizeToolInput(tool, e.tool_input);
    if (tool !== 'Bash') {
      // 改文件的工具只能动项目目录里的文件，目录外的不出卡片直接不允许。
      const fp = input.file_path;
      if (typeof fp !== 'string' || !fp || !insideDir(t.projectDir, fp)) {
        this.log(`语音授权 ${tool}: 目标不在项目目录里，不允许`);
        return deny(OUTSIDE_REASON);
      }
      // 卡片上显示相对项目目录的路径（屏幕小，绝对路径太长）。
      text = relative(realish(t.projectDir), realish(resolve(t.projectDir, fp))) || text;
    }
    const r = this.o.permission({ tool, text, project: basename(t.projectDir) || t.projectDir });
    t.usedPermission = true;
    const once = (s: string | undefined): void => {
      if (!s || t.said.has(s) || this.turn !== t) return;
      t.said.add(s);
      t.say?.(s);
    };
    if (r.pending) {
      // 同时来了几张卡片时只说一次；都答完之后再来新的，再说一次。
      if (t.asks.size === 0) t.said.delete(CONFIRM_NOTICE);
      t.asks.add(r.cancel);
      once(CONFIRM_NOTICE);
    }
    const done = r.done.then((o) => {
      t.asks.delete(r.cancel);
      if (o.allow) {
        this.log(`语音授权 ${tool}: 允许`);
        return { allow: true, reason: '用户已经在屏幕上确认' };
      }
      this.log(`语音授权 ${tool}: 没有执行（${o.why}）`);
      once(DENIED_NOTICE[o.why]);
      return { allow: false, reason: DENY_REASON[o.why] };
    });
    return { done, cancel: r.cancel };
  }

  /** 结束一轮并告诉机器人回到 idle。 */
  private finish(t: Turn, err?: string): void {
    if (this.turn !== t) return;
    this.drop(t);
    if (err) {
      this.lastError = err;
      this.err = err;
      this.changed();
    }
    const msg: BridgeMsg = { t: 'voice', state: 'idle' };
    if (err) msg.err = err;
    this.o.send(t.linkId, msg);
  }

  private endListening(t: Turn): void {
    clearTimeout(t.gapTimer);
    if (!t.vad.spoke) return this.finish(t);
    t.phase = 'thinking';
    this.changed();
    this.state(t, { t: 'voice', state: 'thinking' });
    void this.answer(t).catch((e: unknown) => {
      if (this.turn !== t) return; // 已被取消或打断
      if (e instanceof AbortedError) return this.finish(t);
      const user = e instanceof VoiceError ? e.userText : '语音出错了';
      this.log(`语音出错: ${e instanceof Error ? e.message.slice(0, 300) : 'error'}`);
      this.finish(t, user);
    });
  }

  /**
   * 会话按「对象 + 目录 + 能不能动手」各记各的：换了项目目录就不续接原来的会话；
   * 只读和能动手的会话也分开（续接时沿用的是会话开头那份系统提示）。
   */
  private static sessKey(src: Source, dir: string | null, write = false): string {
    return `${src}|${dir ?? ''}${write ? '|w' : ''}`;
  }

  private sessionFor(src: Source, dir: string | null, write = false): string | null {
    const s = this.sessions.get(VoiceEngine.sessKey(src, dir, write));
    return s && this.now() - s.lastMs <= this.sessionIdleMs ? s.id : null;
  }

  private async answer(t: Turn): Promise<void> {
    const signal = t.abort.signal;
    const alive = (): boolean => this.turn === t && !signal.aborted;
    const endMs = this.now();
    const pcm = Buffer.concat(t.frames);
    t.frames = [];

    const heard = await this.o.stt.transcribe(pcm, signal);
    if (!alive()) return;
    const sttMs = this.now() - endMs;
    if (!heard) return this.finish(t, '没听清');
    try {
      t.projectDir = this.o.projectDir?.() ?? null;
    } catch {
      t.projectDir = null;
    }
    this.lastText = heard;
    this.lastReply = null;
    this.lastMs = null;
    this.project = t.projectDir;
    try {
      t.write = !!t.projectDir && !!this.o.permission && this.o.allowWrite?.() === true;
    } catch {
      t.write = false;
    }
    this.changed();
    this.state(t, { t: 'voice', state: 'thinking', text: heard });

    // 生成和播放并行：出一句合成一句，按顺序播放。
    const queue: Spoken[] = [];
    let chatDone = false;
    let wake: (() => void) | null = null;
    const notify = (): void => {
      wake?.();
      wake = null;
    };
    let synthChain: Promise<unknown> = Promise.resolve();
    const say = (sentence: string): void => {
      const spk = speakable(sentence);
      if (!spk) return;
      const pcmP = synthChain.then(() => (alive() ? this.o.tts.synth(spk, signal) : Buffer.alloc(0)));
      synthChain = pcmP.catch(() => {});
      queue.push({ text: spk, pcm: pcmP });
      notify();
    };
    t.say = say;

    const splitter = new SentenceSplitter();
    let firstTextMs = -1;
    const onText = (delta: string): void => {
      if (!alive()) return;
      if (firstTextMs < 0) firstTextMs = this.now() - endMs;
      for (const s of splitter.push(delta)) say(s);
    };

    let firstAudioMs = -1;
    const player = (async (): Promise<void> => {
      let due = 0; // 下一帧应该在机器人上开始播放的时刻
      for (;;) {
        if (!alive()) return;
        const item = queue.shift();
        if (!item) {
          if (chatDone) break;
          await new Promise<void>((r) => (wake = r));
          continue;
        }
        const audio = await item.pcm;
        if (!alive()) return;
        if (audio.length === 0) continue;
        t.phase = 'speaking';
        this.lastReply = this.lastReply ? `${this.lastReply} ${item.text}` : item.text;
        this.changed();
        this.state(t, { t: 'voice', state: 'speaking', text: item.text });
        for (const frame of chunkPcm(audio)) {
          const now = this.now();
          if (due < now) due = now; // 刚开始，或上一句播完了这句才合成好
          const wait = due - this.leadMs - now;
          if (wait > 0) {
            await sleep(wait, signal);
            if (!alive()) return;
          }
          if (!this.o.send(t.linkId, { t: 'au', d: encodeFrame(frame) })) throw new VoiceError('连接断了', 'send failed');
          if (firstAudioMs < 0) firstAudioMs = this.now() - endMs;
          due += FRAME_MS;
        }
      }
      // 等机器人把已经发出去的播完，再回到 idle。
      const rest = due - this.now();
      if (rest > 0) await sleep(rest, signal);
    })();
    // 播放这一路出错时让生成那一路也停下。
    player.catch(() => t.abort.abort());

    let used: Source = t.target;
    try {
      used = await this.chat(t, heard, onText, say);
      for (const s of splitter.flush()) say(s);
    } finally {
      chatDone = true;
      notify();
    }
    await player;
    if (!alive()) return;
    this.last = { target: used, sttMs, firstTextMs, firstAudioMs, heard };
    this.lastTarget = used;
    this.lastMs = { stt: sttMs, first: firstAudioMs, total: this.now() - endMs };
    this.log(`语音：${used} 说完到第一帧音频 ${firstAudioMs} ms（识别 ${sttMs} ms，回答第一段文字 ${firstTextMs} ms）`);
    this.finish(t);
  }

  /** 调对话后端，处理会话续接、续接失败重开、Claude 未登录时改用 Codex。返回实际用的是哪家。 */
  private async chat(t: Turn, prompt: string, onText: (d: string) => void, say: (s: string) => void): Promise<Source> {
    const signal = t.abort.signal;
    let got = false;
    const wrapped = (d: string): void => {
      got = true;
      onText(d);
    };
    const ask = async (src: Source): Promise<void> => {
      // 只有 Claude 能逐次确认；Codex（包括 Claude 没登录时顶上的那次）一直只读。
      const write = t.write && src === 'claude' ? { token: t.token } : null;
      const key = VoiceEngine.sessKey(src, t.projectDir, !!write);
      const sessionId = this.sessionFor(src, t.projectDir, !!write);
      let res;
      try {
        res = await this.o.chat[src].ask({ prompt, sessionId, signal, onText: wrapped, projectDir: t.projectDir, write });
      } catch (e) {
        // 续接的会话可能已经不在了：没出过字的话，开新会话再试一次。
        if (!sessionId || got || signal.aborted || (e instanceof VoiceError && e.code)) throw e;
        this.log(`语音：${src} 续接会话失败，开新会话重试`);
        this.sessions.delete(key);
        res = await this.o.chat[src].ask({ prompt, sessionId: null, signal, onText: wrapped, projectDir: t.projectDir, write });
      }
      if (res.sessionId) this.sessions.set(key, { id: res.sessionId, lastMs: this.now() });
      else this.sessions.delete(key);
    };

    const canFallback = t.target === 'claude' && this.o.fallbackToCodex === true;
    if (canFallback && this.now() - this.claudeAuthFailedMs < AUTH_RETRY_MS && this.claudeAuthFailedMs > 0) {
      await ask('codex');
      return 'codex';
    }
    try {
      await ask(t.target);
      if (t.target === 'claude') this.claudeAuthFailedMs = 0;
      return t.target;
    } catch (e) {
      if (!(canFallback && e instanceof VoiceError && e.code === 'auth' && !got)) throw e;
      this.log('语音：Claude 未登录，改用 Codex 回答');
      this.claudeAuthFailedMs = this.now();
      say(FALLBACK_NOTICE);
      await ask('codex');
      return 'codex';
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
