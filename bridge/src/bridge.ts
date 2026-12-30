import type { Config } from './config.js';
import { NO_REMOTE_TOOLS, type AgentEvent } from './hooks/events.js';
import { PendingQueue, type Outcome } from './hooks/pending.js';
import { SessionStore } from './hooks/sessions.js';
import {
  decodeDeviceLine,
  encodeLine,
  PROTOCOL_VERSION,
  type BridgeMsg,
  type Choice,
  type NoteMsg,
  type OtaReportMsg,
  SHOT_H,
  SHOT_W,
  cleanText,
  MAX_BODY_CHARS,
  MAX_TITLE_CHARS,
  MAX_VOL,
  type QuotaMsg,
  type SetMsg,
  type Source,
  type VoiceOpMsg,
  type WifiMsg,
  type WifiNet,
  type WifiState,
} from './protocol.js';

/** 让机器人扫描 Wi-Fi 后最多等这么久。 */
export const WIFI_SCAN_TIMEOUT_MS = 15_000;
import type { Link, LinkHandler } from './transport/link.js';

/** 每隔多久给机器人发一次 `hello`（校时 + 心跳）。 */
export const HEARTBEAT_MS = 30_000;
/** 机器人对心跳 `hello` 的回复在这个时间内到达才算「回复」，否则当作机器人重启后的主动 hello。 */
const HEARTBEAT_REPLY_WINDOW_MS = 2_000;
/** 回复过心跳的机器人，超过这个时间没有任何消息就视为离线。 */
export const LIVENESS_TIMEOUT_MS = 75_000;
/** 未确认的提示保留多久（重连后重发）。 */
const NOTE_KEEP_MS: Record<NoteMsg['kind'], number> = { done: 15_000, input: 30 * 60_000 };

interface LinkState {
  link: Link;
  /** 收到过机器人的 hello，才算在线。 */
  online: boolean;
  fw?: string;
  bat?: number;
  pwr?: 'bat' | 'chg' | 'full';
  lastRxMs: number;
  lastHeartbeatMs: number;
  /** 机器人回复过心跳 hello：之后启用存活检测。 */
  heartbeatSeen: boolean;
}

/** 等机器人把一屏截图发完，最多这么久。 */
export const SHOT_TIMEOUT_MS = 15_000;
/** 调试命令最多等这么久的回复。 */
export const DBG_MAX_WAIT_MS = 15_000;

/** 无线升级的处理方（src/ota.ts）。 */
export interface OtaHandler {
  onReport(msg: OtaReportMsg): void;
  onHello(info: { fw: string | null; fresh: boolean }): void;
}

export type DbgResult = { ok: true; lines: Record<string, unknown>[] } | { ok: false; msg: string };
/** `pixels`：320×240 个 RGB565 像素（小端），逐行。 */
export type ShotResult = { ok: true; pixels: Buffer } | { ok: false; msg: string };

/** 语音对话的处理方（src/voice/engine.ts）。bridge 只负责把消息转过去。 */
export interface VoiceHandler {
  onOp(linkId: string, msg: VoiceOpMsg): void;
  /** `d` 是一帧音频的 base64。 */
  onAudio(linkId: string, d: string): void;
  onLinkClose(linkId: string): void;
}

export interface BridgeOptions {
  /** 持有的是引用：`ctl reload` 直接改这个对象里的值即可热更新。 */
  config: Pick<Config, 'askTtlSec' | 'remoteApprove'> & { allowMacApproval?: boolean };
  now?: () => number;
  log?: (message: string) => void;
  /** 机器人发来 `refresh` 时调用。 */
  onRefresh?: () => void;
  /** 任何对外可见的状态变了（连接、额度、会话、授权、设置）时调用；控制通道据此推快照。 */
  onChange?: () => void;
}

/** 控制通道快照里的各段（格式见 README「控制协议」）。 */
export interface CtlConn {
  id: string;
  kind: 'serial' | 'ws';
  online: boolean;
  fw: string | null;
  bat: number | null;
  pwr: 'bat' | 'chg' | 'full' | null;
}
export interface CtlQuota {
  src: Source;
  win: QuotaMsg['win'];
  stale: boolean;
  err: 'auth' | null;
}
export interface CtlAsk {
  id: string;
  src: Source;
  session: string;
  tool: string;
  summary: string;
  opts: Choice[];
  /** 到期时刻，Unix 秒。 */
  expiresAt: number;
  /** 这张卡片来自项目模式语音（而不是终端里的会话）。 */
  voice: boolean;
}
export interface CtlSettings {
  dnd: boolean;
  vol: number;
  /** false：机器人还没上报过，dnd / vol 只是占位。 */
  known: boolean;
  macApproval: boolean;
  remoteApprove: boolean;
}

export interface CtlWifi {
  /** 机器人上报的 Wi-Fi 状态；没上报过为 null。 */
  robot: { state: WifiState; ssid: string | null; ip: string | null } | null;
  /** 最近一次扫描结果；没扫过为 null。 */
  nets: WifiNet[] | null;
  scanning: boolean;
}

/** 语音来的写操作授权：没有被允许的各种原因。 */
export type VoicePermDenied = 'deny' | 'timeout' | 'pc' | 'dnd' | 'offline' | 'disabled' | 'cancelled';
export type VoicePermOutcome = { allow: true } | { allow: false; why: VoicePermDenied };
export interface VoicePermRequest {
  tool: string;
  /** 卡片上显示的内容（命令、文件路径）。 */
  text: string;
  /** 项目名（目录的最后一段）。 */
  project: string;
}
/** 语音的授权卡片挂在这一个会话条目下面，名字是「语音·项目名」。 */
const VOICE_SESSION_KEY = 'stackchan-voice';

export type CtlResult = { ok: true } | { ok: false; msg: string };
const fail = (msg: string): CtlResult => ({ ok: false, msg });

const errText = (e: unknown): string => (e instanceof Error ? e.message : 'error');

export interface BridgeStatus {
  links: { id: string; kind: string; online: boolean; fw?: string; bat?: number; pwr?: string }[];
  quotas: QuotaMsg[];
  sessions: { id: string; src: Source; name: string; state: string }[];
  pendingAsks: number;
}

/**
 * bridge 的核心：持有全部当前状态（额度、会话、待答授权、未确认提示），
 * 把变化广播给所有连接，并处理机器人发来的消息。与具体传输、socket、取数方式无关。
 */
export class Bridge implements LinkHandler {
  private readonly links = new Map<string, LinkState>();
  private readonly quotas = new Map<Source, QuotaMsg>();
  private readonly sessions = new SessionStore();
  private readonly notes = new Map<string, { msg: NoteMsg; expiresMs: number }>();
  private readonly pending: PendingQueue;
  private noteCounter = 0;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private timer?: ReturnType<typeof setInterval>;
  private voice?: VoiceHandler;
  /** 机器人上报的设置（hello / cfg）。 */
  private readonly device = { dnd: false, vol: 0, known: false };
  private readonly changed: () => void;
  private readonly wifi: CtlWifi = { robot: null, nets: null, scanning: false };
  private scanTimer?: ReturnType<typeof setTimeout>;
  /** 语音来的授权卡片的 id。 */
  private readonly voiceAsks = new Set<string>();
  private voiceSession = false;
  private ota?: OtaHandler;
  /** 正在等回复的调试命令。 */
  private readonly dbgWaiters = new Set<Record<string, unknown>[]>();
  private shotJob?: { rows: Map<number, Buffer>; finish: (r: ShotResult) => void };

  constructor(private readonly opts: BridgeOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.changed = () => {
      try {
        opts.onChange?.();
      } catch {
        // 观察者出错不能影响主流程
      }
    };
    this.pending = new PendingQueue((id, reason) => {
      this.log(`授权 ${id} 回电脑处理（${reason}）`);
      this.broadcast({ t: 'cancel', id });
      this.changed();
    }, this.now);
  }

  /** 启动周期任务（心跳、清理）。 */
  start(): void {
    this.timer = setInterval(() => this.tick(), HEARTBEAT_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    clearTimeout(this.scanTimer);
    this.pending.cancelAll('offline');
  }

  setVoice(handler: VoiceHandler): void {
    this.voice = handler;
  }

  setOta(handler: OtaHandler): void {
    this.ota = handler;
  }

  /** 给机器人发命令用的那条连接：在线的 USB 串口优先，其次在线的 WebSocket。 */
  primaryLink(): { id: string; kind: 'serial' | 'ws'; fw: string | null } | null {
    let pick: LinkState | undefined;
    for (const st of this.links.values()) {
      if (!st.online) continue;
      if (st.link.kind === 'serial') {
        pick = st;
        break;
      }
      pick ??= st;
    }
    return pick ? { id: pick.link.id, kind: pick.link.kind, fw: pick.fw ?? null } : null;
  }

  /** 只发给某一条连接（语音用）。连接不在或不可写时返回 false。 */
  sendTo(linkId: string, msg: BridgeMsg): boolean {
    const st = this.links.get(linkId);
    if (!st) return false;
    try {
      return st.link.send(encodeLine(msg));
    } catch (e) {
      this.log(`发送失败: ${errText(e)}`);
      return false;
    }
  }

  // ---- 连接 ----

  onOpen(link: Link): void {
    const now = this.now();
    this.links.set(link.id, { link, online: false, lastRxMs: now, lastHeartbeatMs: 0, heartbeatSeen: false });
    this.log(`${link.id} 已连接`);
    this.sendFullState(link);
    this.changed();
  }

  onClose(link: Link): void {
    if (!this.links.delete(link.id)) return;
    this.log(`${link.id} 已断开`);
    this.guardVoice(() => this.voice?.onLinkClose(link.id));
    if (!this.isOnline()) this.pending.cancelAll('offline');
    this.changed();
  }

  onLine(link: Link, line: string): void {
    const st = this.links.get(link.id);
    if (!st) return;
    const msg = decodeDeviceLine(line);
    if (!msg) return; // 串口上的启动日志等非协议内容
    const now = this.now();
    st.lastRxMs = now;
    switch (msg.t) {
      case 'hello': {
        const isReply = st.lastHeartbeatMs > 0 && now - st.lastHeartbeatMs <= HEARTBEAT_REPLY_WINDOW_MS;
        const wasOnline = st.online;
        st.online = true;
        if (msg.fw !== undefined) st.fw = msg.fw;
        if (msg.bat !== undefined) st.bat = msg.bat;
        if (msg.pwr !== undefined) st.pwr = msg.pwr;
        this.applyDeviceCfg(msg);
        if (isReply) {
          st.heartbeatSeen = true;
          st.lastHeartbeatMs = 0;
        }
        if (!wasOnline) this.log(`${link.id} 机器人在线${msg.fw ? `（固件 ${msg.fw}）` : ''}`);
        // 机器人主动发的 hello（刚启动或重启）：重发全部当前状态。
        // 这里不能再带 hello，否则会回 hello 的机器人会和 bridge 互相 hello 个没完。
        if (!isReply) this.sendFullState(link, false);
        // 刚上线：问一下它的 Wi-Fi 状态。
        if (!wasOnline) this.send(link, { t: 'wifi' });
        this.guard('升级', () => this.ota?.onHello({ fw: msg.fw ?? null, fresh: !isReply || !wasOnline }));
        this.changed();
        break;
      }
      case 'ota':
        this.guard('升级', () => this.ota?.onReport(msg));
        break;
      // 调试回复和截屏：只交给正在等它们的命令，不记日志（量大，截屏里还可能有屏幕内容）。没人等就丢掉。
      case 'dbg':
        for (const w of this.dbgWaiters) if (w.length < 200) w.push(msg.body);
        break;
      case 'shot': {
        const job = this.shotJob;
        if (!job) break;
        if ('end' in msg) job.finish(job.rows.size === SHOT_H ? { ok: true, pixels: Buffer.concat(Array.from({ length: SHOT_H }, (_, y) => job.rows.get(y)!)) } : { ok: false, msg: `截屏不完整：只收到 ${job.rows.size} 行` });
        else {
          const row = Buffer.from(msg.d, 'base64');
          if (row.length === SHOT_W * 2) job.rows.set(msg.y, row);
        }
        break;
      }
      case 'wifi':
        if ('nets' in msg) {
          this.wifi.nets = msg.nets;
          this.endScan();
        } else {
          this.wifi.robot = { state: msg.state, ssid: msg.ssid ?? null, ip: msg.ip ?? null };
        }
        this.changed();
        break;
      case 'cfg':
        this.applyDeviceCfg(msg);
        this.changed();
        break;
      case 'answer':
        this.onAnswer(msg.id, msg.choice);
        break;
      case 'ack':
        this.notes.delete(msg.id);
        break;
      case 'refresh':
        this.opts.onRefresh?.();
        break;
      case 'au':
        this.guardVoice(() => this.voice?.onAudio(link.id, msg.d));
        break;
      case 'voice':
        if (this.voice) this.guardVoice(() => this.voice?.onOp(link.id, msg));
        else if (msg.op === 'start') this.send(link, { t: 'voice', state: 'idle', err: '语音未开启' });
        break;
    }
  }

  /** 语音这一块出任何错都不能影响额度和提示。 */
  private guardVoice(fn: () => void): void {
    this.guard('语音', fn);
  }

  private guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.log(`${what}处理出错: ${errText(e)}`);
    }
  }

  // ---- 调试命令转发 ----

  /**
   * 把一条调试命令（`{"t":"dbg",…}`）发给机器人，返回 waitMs 之内收到的 `dbg` 回复。
   * `hold` 等于在机器人上按住「允许」，能应答授权卡片：机器人经 WebSocket 连着时不转发
   * （固件自己也会拒绝，这里是第二道）。命令和回复都不记日志。
   */
  dbg(body: unknown, waitMs: unknown): Promise<DbgResult> {
    const no = (msg: string): Promise<DbgResult> => Promise.resolve({ ok: false, msg });
    if (!body || typeof body !== 'object' || Array.isArray(body)) return no('msg 要是一个 JSON 对象');
    const b = body as Record<string, unknown>;
    if (typeof b.cmd !== 'string' || !b.cmd) return no('msg 里要有 cmd');
    const link = this.primaryLink();
    if (!link) return no('机器人不在线');
    if (link.kind === 'ws' && b.cmd.trim().toLowerCase() === 'hold') return no('hold 等于按住「允许」，机器人经 Wi-Fi 连着时不转发；要用就接上 USB');
    const wait = typeof waitMs === 'number' && Number.isFinite(waitMs) ? Math.min(DBG_MAX_WAIT_MS, Math.max(0, waitMs)) : 2000;
    let line: string;
    try {
      line = encodeLine({ t: 'dbg', body: b });
    } catch {
      return no('这条调试命令太长，放不进一行协议消息');
    }
    const st = this.links.get(link.id);
    const lines: Record<string, unknown>[] = [];
    this.dbgWaiters.add(lines);
    let sent = false;
    try {
      sent = st?.link.send(line) ?? false;
    } catch {
      sent = false;
    }
    if (!sent) {
      this.dbgWaiters.delete(lines);
      return no('没能发给机器人');
    }
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.dbgWaiters.delete(lines);
        resolve({ ok: true, lines });
      }, wait);
      t.unref?.();
    });
  }

  /** 截屏：`lcd` 为 true 时让机器人从屏幕面板读回实际显示的内容，否则读画布。 */
  shot(lcd: boolean): Promise<ShotResult> {
    if (this.shotJob) return Promise.resolve({ ok: false, msg: '已经有一个截屏在进行' });
    const link = this.primaryLink();
    if (!link) return Promise.resolve({ ok: false, msg: '机器人不在线' });
    return new Promise((resolve) => {
      const timer = setTimeout(() => job.finish({ ok: false, msg: `截屏超时：只收到 ${job.rows.size} 行` }), SHOT_TIMEOUT_MS);
      timer.unref?.();
      const job = {
        rows: new Map<number, Buffer>(),
        finish: (r: ShotResult): void => {
          if (this.shotJob !== job) return;
          this.shotJob = undefined;
          clearTimeout(timer);
          resolve(r);
        },
      };
      this.shotJob = job;
      if (!this.sendTo(link.id, { t: 'dbg', body: { cmd: lcd ? 'lcdshot' : 'shot' } })) job.finish({ ok: false, msg: '没能发给机器人' });
    });
  }

  isOnline(): boolean {
    for (const s of this.links.values()) if (s.online) return true;
    return false;
  }

  private send(link: Link, msg: BridgeMsg): void {
    try {
      link.send(encodeLine(msg));
    } catch (e) {
      this.log(`发送失败: ${e instanceof Error ? e.message : 'error'}`);
    }
  }

  private broadcast(msg: BridgeMsg): void {
    let line: string;
    try {
      line = encodeLine(msg);
    } catch (e) {
      this.log(`编码失败: ${e instanceof Error ? e.message : 'error'}`);
      return;
    }
    for (const s of this.links.values()) s.link.send(line);
  }

  private helloMsg(): BridgeMsg {
    return { t: 'hello', v: PROTOCOL_VERSION, time: Math.floor(this.now() / 1000) };
  }

  /** 连接建立后重发全部当前状态：hello、额度、会话、待答授权、未确认的提示。 */
  private sendFullState(link: Link, withHello = true): void {
    if (withHello) this.send(link, this.helloMsg());
    for (const q of this.quotas.values()) this.send(link, q);
    for (const s of this.sessions.list()) this.send(link, s);
    for (const a of this.pending.snapshot()) this.send(link, a);
    const now = this.now();
    for (const n of this.notes.values()) if (n.expiresMs > now) this.send(link, n.msg);
  }

  private tick(): void {
    const now = this.now();
    for (const st of this.links.values()) {
      if (st.online && st.heartbeatSeen && now - st.lastRxMs > LIVENESS_TIMEOUT_MS) {
        st.online = false;
        this.log(`${st.link.id} 机器人无响应，视为离线`);
      }
      st.lastHeartbeatMs = now;
      this.send(st.link, this.helloMsg());
    }
    if (!this.isOnline()) this.pending.cancelAll('offline');
    for (const m of this.sessions.sweep(now)) this.broadcast(m);
    for (const [id, n] of this.notes) if (n.expiresMs <= now) this.notes.delete(id);
    this.changed();
  }

  private applyDeviceCfg(msg: { vol?: number; dnd?: boolean }): void {
    if (msg.vol !== undefined) this.device.vol = msg.vol;
    if (msg.dnd !== undefined) this.device.dnd = msg.dnd;
    if (msg.vol !== undefined || msg.dnd !== undefined) this.device.known = true;
  }

  // ---- 额度 ----

  setQuota(msg: QuotaMsg): void {
    this.quotas.set(msg.src, msg);
    this.broadcast(msg);
    this.changed();
  }

  // ---- 作业事件 ----

  /** 处理一条非授权类事件（授权类走 requestPermission）。 */
  handleEvent(ev: AgentEvent): string {
    const eff = this.sessions.apply(ev, this.now(), (sid) => this.pending.hasSession(sid));
    if (eff.clearAsks) this.pending.cancelSession(eff.sid, 'cancelled');
    if (eff.clearInputNotes) this.clearNotes(eff.sid, 'input');
    if (eff.session) this.broadcast(eff.session);
    if (eff.note) {
      // 同一会话同类提示只保留最新一条。
      this.clearNotes(eff.sid, eff.note.kind);
      this.noteCounter += 1;
      const msg: NoteMsg = { t: 'note', id: `n${this.noteCounter}`, sid: eff.sid, kind: eff.note.kind, body: eff.note.text };
      this.notes.set(msg.id, { msg, expiresMs: this.now() + NOTE_KEEP_MS[msg.kind] });
      this.broadcast(msg);
    }
    this.changed();
    return eff.sid;
  }

  private clearNotes(sid: string, kind: NoteMsg['kind']): void {
    for (const [id, n] of this.notes) {
      if (n.msg.sid !== sid || n.msg.kind !== kind) continue;
      this.notes.delete(id);
      // 「等待输入」提示在用户回到电脑上操作后要收起；「完成」提示本来就是一次性的。
      if (kind === 'input') this.broadcast({ t: 'cancel', id });
    }
  }

  /**
   * 处理授权请求。返回 done（最终结果）和 cancel（hook 进程退出时调用，表示用户已在电脑上处理）。
   * 任何不能由机器人作答的情况都立即以 fallback 结束，让 CLI 走原本的终端授权。
   */
  requestPermission(ev: AgentEvent): { done: Promise<Outcome>; cancel: () => void } {
    const sid = this.handleEvent(ev);
    const tool = ev.tool ?? 'Tool';
    const fallback = (reason: 'disabled' | 'offline') => ({
      done: Promise.resolve<Outcome>({ decision: 'fallback', reason }),
      cancel: () => {},
    });
    const ra = this.opts.config.remoteApprove;
    if (!ra.enabled || NO_REMOTE_TOOLS.has(tool)) return fallback('disabled');
    if (!this.isOnline()) return fallback('offline');

    const input: Parameters<PendingQueue['add']>[0] = { sid, title: tool, body: ev.text ?? '', ttlSec: this.opts.config.askTtlSec };
    if (ra.allowTools && !ra.allowTools.includes(tool)) input.opts = ['deny', 'pc'] satisfies Choice[];
    const { msg, done } = this.pending.add(input);
    this.log(`授权 ${msg.id}: ${tool}（会话 ${sid}）`);
    this.broadcast(msg);
    this.changed();
    return { done, cancel: () => void this.pending.cancel(msg.id, 'cancelled') };
  }

  /**
   * 项目模式语音的一次写操作：走和 hook 授权同一条 ask 流程，卡片挂在「语音·项目名」这个会话下。
   * 只有机器人上或 Mac 面板上的 `answer` 能应答；除了明确的「允许」，其余结果一律是不允许。
   * 免打扰开着、远程批准关着、机器人不在线时不出卡片，立即不允许（pending 为 false）。
   */
  requestVoicePermission(req: VoicePermRequest): { pending: boolean; done: Promise<VoicePermOutcome>; cancel: () => void } {
    const no = (why: VoicePermDenied) => ({ pending: false, done: Promise.resolve<VoicePermOutcome>({ allow: false, why }), cancel: () => {} });
    const ra = this.opts.config.remoteApprove;
    if (!ra.enabled || (ra.allowTools && !ra.allowTools.includes(req.tool))) return no('disabled');
    if (this.device.known && this.device.dnd) {
      this.log(`语音授权 ${req.tool}: 免打扰开着，不出卡片，按不允许处理`);
      return no('dnd');
    }
    if (!this.isOnline()) return no('offline');
    this.voiceSession = true;
    const sid = this.handleEvent({ src: 'claude', key: VOICE_SESSION_KEY, type: 'permission', name: `语音·${req.project}` });
    const { msg, done } = this.pending.add({ sid, title: req.tool, body: req.text, ttlSec: this.opts.config.askTtlSec });
    this.voiceAsks.add(msg.id);
    this.log(`授权 ${msg.id}: ${req.tool}（语音，${req.project}）`);
    this.broadcast(msg);
    this.changed();
    const mapped = done.then((o): VoicePermOutcome => {
      this.voiceAsks.delete(msg.id);
      if (!this.pending.hasSession(sid)) {
        const m = this.sessions.setState(sid, 'working', this.now());
        if (m) this.broadcast(m);
      }
      this.changed();
      if (o.decision === 'allow') return { allow: true };
      if (o.decision === 'deny') return { allow: false, why: 'deny' };
      const why: VoicePermDenied = o.reason === 'not-allowed' ? 'deny' : o.reason;
      this.log(`授权 ${msg.id}: 没有被允许（${why}）`);
      return { allow: false, why };
    });
    return { pending: true, done: mapped, cancel: () => void this.pending.cancel(msg.id, 'cancelled') };
  }

  /** 一轮语音结束：收起「语音」这个会话条目（它名下还没答的卡片一并取消）。 */
  endVoiceSession(): void {
    if (!this.voiceSession) return;
    this.voiceSession = false;
    this.handleEvent({ src: 'claude', key: VOICE_SESSION_KEY, type: 'end', name: '?' });
  }

  private onAnswer(id: string, choice: Choice, by = '机器人'): boolean {
    const sid = this.pending.snapshot().find((a) => a.id === id)?.sid;
    if (!this.pending.answer(id, choice)) return false; // 已超时或已取消
    this.log(`授权 ${id}: ${by}应答 ${choice}`);
    // 其他连接上的同一张卡片也要收起。
    this.broadcast({ t: 'cancel', id });
    if (sid && choice !== 'pc' && !this.pending.hasSession(sid)) {
      const m = this.sessions.setState(sid, 'working', this.now());
      if (m) this.broadcast(m);
    }
    this.changed();
    return true;
  }

  // ---- 控制通道（Mac 菜单栏程序）----

  /** 在 Mac 上应答授权：效果与机器人应答相同，并给机器人发 cancel 收起卡片。 */
  answerFromMac(id: string, choice: Choice): CtlResult {
    if (!this.opts.config.remoteApprove.enabled) return fail('远程批准已关闭（remoteApprove.enabled）');
    if (this.opts.config.allowMacApproval === false) return fail('不允许在 Mac 上应答授权（allowMacApproval）');
    const allowed = this.pending.allows(id, choice);
    if (allowed === null) return fail('没有这条待答授权（可能已应答、已超时或已在终端处理）');
    if (!allowed) return fail('这条授权不提供该选项');
    return this.onAnswer(id, choice, 'Mac ') ? { ok: true } : fail('没有这条待答授权');
  }

  /** 把一项设置转发给机器人。快照里的 settings 等机器人回 `cfg` 之后才变。 */
  setDevice(key: unknown, value: unknown): CtlResult {
    let msg: SetMsg;
    if (key === 'vol') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_VOL) return fail(`vol 要是 0–${MAX_VOL} 的整数`);
      msg = { t: 'set', k: 'vol', v: value };
    } else if (key === 'dnd') {
      if (typeof value !== 'boolean') return fail('dnd 要是 true 或 false');
      msg = { t: 'set', k: 'dnd', v: value };
    } else return fail('key 只支持 dnd 和 vol');
    let sent = 0;
    for (const st of this.links.values()) if (st.online && this.sendTo(st.link.id, msg)) sent += 1;
    return sent > 0 ? { ok: true } : fail('机器人不在线');
  }

  /**
   * 把 Wi-Fi 配对信息发给 USB 串口上的机器人（不发给 WebSocket 连接）。
   * 消息里有密码：这里不打任何带内容的日志，出错信息也不带内容。
   */
  sendWifi(msg: WifiMsg): CtlResult {
    let line: string;
    try {
      line = encodeLine(msg);
    } catch {
      return fail('Wi-Fi 信息太长，放不进一行协议消息');
    }
    let sent = 0;
    for (const st of this.links.values()) {
      if (st.link.kind !== 'serial' || !st.online) continue;
      try {
        if (st.link.send(line)) sent += 1;
      } catch {
        // 写失败按没发出去算
      }
    }
    if (sent === 0) return fail('没有通过 USB 在线的机器人');
    this.log('已把 Wi-Fi 配对信息发给 USB 上的机器人（内容不记录）');
    return { ok: true };
  }

  private endScan(): void {
    clearTimeout(this.scanTimer);
    this.scanTimer = undefined;
    this.wifi.scanning = false;
  }

  /** 只发给 USB 串口上在线的机器人；返回发出去了几条。 */
  private sendUsb(msg: BridgeMsg): number {
    let sent = 0;
    for (const st of this.links.values()) if (st.link.kind === 'serial' && st.online && this.sendTo(st.link.id, msg)) sent += 1;
    return sent;
  }

  /** 让 USB 上的机器人扫描附近的 Wi-Fi。结果随 `nets` 消息到达；15 秒没来就算了。 */
  wifiScan(): CtlResult {
    if (this.sendUsb({ t: 'wifi', scan: true }) === 0) return fail('没有通过 USB 在线的机器人');
    clearTimeout(this.scanTimer);
    this.wifi.scanning = true;
    this.scanTimer = setTimeout(() => {
      this.endScan();
      this.changed();
    }, WIFI_SCAN_TIMEOUT_MS);
    this.scanTimer.unref?.();
    this.changed();
    return { ok: true };
  }

  /** 让 USB 上的机器人忘掉存下的 Wi-Fi 和配对信息。 */
  wifiClear(): CtlResult {
    return this.sendUsb({ t: 'wifi', clear: true }) > 0 ? { ok: true } : fail('没有通过 USB 在线的机器人');
  }

  wifiState(): CtlWifi {
    return { robot: this.wifi.robot ? { ...this.wifi.robot } : null, nets: this.wifi.nets, scanning: this.wifi.scanning };
  }

  /** 项目模式语音用：最近活跃会话的工作目录。 */
  recentProjectDir(maxAgeMs: number): string | null {
    return this.sessions.recentCwd(this.now(), maxAgeMs);
  }

  /** 快照里由 bridge 核心负责的几段。 */
  ctlState(): { conns: CtlConn[]; quota: CtlQuota[]; sessions: BridgeStatus['sessions']; asks: CtlAsk[]; settings: CtlSettings } {
    const st = this.status();
    return {
      conns: [...this.links.values()].map((s) => ({ id: s.link.id, kind: s.link.kind, online: s.online, fw: s.fw ?? null, bat: s.bat ?? null, pwr: s.pwr ?? null })),
      quota: st.quotas.map((q) => ({ src: q.src, win: q.win, stale: q.stale, err: q.err ?? null })),
      sessions: st.sessions,
      asks: this.pending.list().map(({ msg, deadlineMs }) => ({
        id: msg.id,
        src: this.sessions.srcOf(msg.sid) ?? 'claude',
        session: msg.sid,
        tool: cleanText(msg.title, MAX_TITLE_CHARS),
        summary: cleanText(msg.body, MAX_BODY_CHARS),
        opts: msg.opts ?? (['allow', 'deny', 'pc'] satisfies Choice[]),
        expiresAt: Math.round(deadlineMs / 1000),
        voice: this.voiceAsks.has(msg.id),
      })),
      settings: {
        dnd: this.device.dnd,
        vol: this.device.vol,
        known: this.device.known,
        macApproval: this.opts.config.remoteApprove.enabled && this.opts.config.allowMacApproval !== false,
        remoteApprove: this.opts.config.remoteApprove.enabled,
      },
    };
  }

  status(): BridgeStatus {
    return {
      links: [...this.links.values()].map((s) => {
        const l: BridgeStatus['links'][number] = { id: s.link.id, kind: s.link.kind, online: s.online };
        if (s.fw !== undefined) l.fw = s.fw;
        if (s.bat !== undefined) l.bat = s.bat;
        if (s.pwr !== undefined) l.pwr = s.pwr;
        return l;
      }),
      quotas: [...this.quotas.values()],
      sessions: this.sessions.list().map(({ id, src, name, state }) => ({ id, src, name, state })),
      pendingAsks: this.pending.size,
    };
  }
}
