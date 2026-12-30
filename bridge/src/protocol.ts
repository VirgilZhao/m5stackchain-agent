/**
 * 行协议：每行一个 UTF-8 JSON 对象，`\n` 结尾，单行不超过 1 KB。
 * 消息格式见 docs/DESIGN.md 第 4 节。
 */

export const PROTOCOL_VERSION = 1;
/** 单行上限（含结尾的 `\n`），按 UTF-8 字节计。 */
export const MAX_LINE_BYTES = 1024;
/** `ask.body` / `note.body` 的字符上限。 */
export const MAX_BODY_CHARS = 160;
export const MAX_TITLE_CHARS = 40;
export const MAX_NAME_CHARS = 40;
/** `voice.text` / `voice.err` 的字符上限。 */
export const MAX_VOICE_TEXT_CHARS = 120;
/** 一帧音频 base64 之后的最大长度（640 字节 → 856 个字符）。 */
export const MAX_AUDIO_B64_CHARS = 856;

export type Source = 'claude' | 'codex';
export type SessionState = 'working' | 'waiting' | 'asking' | 'idle' | 'ended';
/** `pc` = 回电脑处理。 */
export type Choice = 'allow' | 'deny' | 'pc';

export interface QuotaWin {
  /** 窗口标识：`5h`、`7d`、`7d-opus`、`7d-sonnet` 等。 */
  id: string;
  /** 已用百分比，0–100 的整数。 */
  pct: number;
  /** 重置时间，Unix 秒；未知为 0。 */
  reset: number;
}

// ---- bridge → 机器人 ----
export interface HelloOut {
  t: 'hello';
  v: number;
  time: number;
}
export interface QuotaMsg {
  t: 'quota';
  src: Source;
  win: QuotaWin[];
  stale: boolean;
  /** 设计文档之外的可选扩展：`auth` 表示需要在电脑上重新登录。仅在出错时出现。 */
  err?: 'auth';
}
export interface SessionMsg {
  t: 'session';
  id: string;
  src: Source;
  name: string;
  state: SessionState;
}
export interface AskMsg {
  t: 'ask';
  id: string;
  sid: string;
  kind: 'permission';
  title: string;
  body: string;
  ttl: number;
  /** 设计文档之外的可选扩展：可选的应答。缺省表示三种都可选。 */
  opts?: Choice[];
}
export interface NoteMsg {
  t: 'note';
  id: string;
  sid: string;
  kind: 'done' | 'input';
  body: string;
}
export interface CancelMsg {
  t: 'cancel';
  id: string;
}
/**
 * 一帧音频，两个方向格式相同：16 kHz 单声道 s16le，每帧 320 个采样（20 ms，640 字节），base64。
 * 整行约 874 字节，在 1 KB 上限之内。
 */
export interface AudioMsg {
  t: 'au';
  d: string;
}
export type VoiceState = 'listening' | 'thinking' | 'speaking' | 'idle';
export interface VoiceStateMsg {
  t: 'voice';
  state: VoiceState;
  /** thinking：识别出的文字；speaking：当前这句。 */
  text?: string;
  /** 只随 idle 出现：简短的中文出错原因。 */
  err?: string;
}
/** 改机器人上的一项设置（菜单栏程序经 bridge 转发）。`vol` 0–5，`dnd` 布尔。 */
export type SetMsg = { t: 'set'; k: 'vol'; v: number } | { t: 'set'; k: 'dnd'; v: boolean };
/**
 * Wi-Fi 配对信息，只经 USB 串口发给机器人。含 Wi-Fi 密码和配对密钥：
 * 任何地方打日志都必须用 redactLine() 打码，不能原样输出。
 */
export interface WifiMsg {
  t: 'wifi';
  ssid: string;
  pass: string;
  host: string;
  port: number;
  key: string;
}
/** Wi-Fi 的其他下行消息：查询状态（不带其他字段）、让机器人扫描、让机器人忘掉 Wi-Fi。 */
export type WifiCmdMsg = { t: 'wifi'; scan?: true; clear?: true };
/**
 * 无线升级：让机器人经 Wi-Fi 用 HTTP 来拉固件（`GET http://host:port/path`，带配对密钥）。
 * `path` 里有一次性的下载口令：打日志时不要带这条消息的内容。
 */
export interface OtaStartMsg {
  t: 'ota';
  op: 'start';
  host: string;
  port: number;
  path: string;
  size: number;
  /** 整个文件的 SHA-256，64 个小写十六进制字符。 */
  sha256: string;
}
/** 调试命令（两个方向都有）：除 `t` 以外的字段原样转发，放在 body 里。 */
export interface DbgMsg {
  t: 'dbg';
  body: Record<string, unknown>;
}
export type BridgeMsg = HelloOut | QuotaMsg | SessionMsg | AskMsg | NoteMsg | CancelMsg | AudioMsg | VoiceStateMsg | SetMsg | WifiMsg | WifiCmdMsg | OtaStartMsg | DbgMsg;

export type WifiState = 'up' | 'down' | 'none' | 'saved' | 'cleared';
export interface WifiNet {
  ssid: string;
  rssi: number;
  lock: boolean;
}
/** 机器人上报的 Wi-Fi 状态。永远不带密码。 */
export interface WifiStateMsg {
  t: 'wifi';
  state: WifiState;
  ssid?: string;
  ip?: string;
}
/** 机器人的扫描结果（最多 12 个）。 */
export interface WifiNetsMsg {
  t: 'wifi';
  nets: WifiNet[];
}
export const MAX_WIFI_NETS = 12;
const WIFI_STATES: readonly string[] = ['up', 'down', 'none', 'saved', 'cleared'];

function parseNets(v: unknown): WifiNet[] | null {
  if (!Array.isArray(v)) return null;
  const out: WifiNet[] = [];
  for (const x of v as unknown[]) {
    if (!x || typeof x !== 'object') continue;
    const r = x as Record<string, unknown>;
    if (typeof r.ssid !== 'string' || !r.ssid || Buffer.byteLength(r.ssid) > 32) continue;
    out.push({ ssid: r.ssid, rssi: typeof r.rssi === 'number' && Number.isFinite(r.rssi) ? Math.round(r.rssi) : 0, lock: r.lock !== false });
    if (out.length >= MAX_WIFI_NETS) break;
  }
  return out;
}

/** 打日志前用：含密码的消息（`wifi`）整条打码。 */
export function redactLine(line: string): string {
  if (/"t"\s*:\s*"wifi"/.test(line) && /"(pass|key)"\s*:/.test(line)) return '{"t":"wifi",…已打码…}';
  // 升级消息的 path 里有一次性的下载口令。
  if (/"t"\s*:\s*"ota"/.test(line) && /"path"\s*:/.test(line)) return line.replace(/("path"\s*:\s*")[^"]*"/, '$1…已打码…"');
  return line;
}

// ---- 机器人 → bridge ----
export interface HelloIn {
  t: 'hello';
  v: number;
  fw?: string;
  bat?: number;
  /** 供电：bat 用电池，chg 插着电在充，full 插着电已充满。 */
  pwr?: 'bat' | 'chg' | 'full';
  /** 机器人当前的音量档位（0–5）和勿扰开关。 */
  vol?: number;
  dnd?: boolean;
}
/** 机器人上的设置变了（在机器人上改的，或 bridge 发的 `set` 生效了）。 */
export interface CfgMsg {
  t: 'cfg';
  vol?: number;
  dnd?: boolean;
}
export interface AnswerMsg {
  t: 'answer';
  id: string;
  choice: Choice;
}
export interface AckMsg {
  t: 'ack';
  id: string;
}
export interface RefreshMsg {
  t: 'refresh';
}
export type VoiceOp = 'start' | 'stop' | 'cancel';
export interface VoiceOpMsg {
  t: 'voice';
  op: VoiceOp;
  /** 只在 start 时有意义；缺省为 claude。 */
  target?: Source;
}
/** 机器人回报升级进度。`why`：busy battery nowifi size http write sha（别的值也原样收下）。 */
export type OtaReportMsg = { t: 'ota'; op: 'prog'; pct: number } | { t: 'ota'; op: 'err'; why: string } | { t: 'ota'; op: 'done' };
/** 截屏的一行（320 个 RGB565 像素，小端，base64），或结束标记。 */
export type ShotMsg = { t: 'shot'; y: number; d: string } | { t: 'shot'; end: true };
export const SHOT_W = 320;
export const SHOT_H = 240;
/** 一行截屏 base64 之后的长度（640 字节 → 856 个字符）。 */
const SHOT_B64_CHARS = 856;
export type DeviceMsg = HelloIn | AnswerMsg | AckMsg | RefreshMsg | AudioMsg | VoiceOpMsg | CfgMsg | WifiStateMsg | WifiNetsMsg | OtaReportMsg | DbgMsg | ShotMsg;

/** 去掉换行和控制字符、合并空白，并按字符数截断（超出时以 `…` 结尾）。 */
export function cleanText(input: unknown, maxChars: number): string {
  const s = typeof input === 'string' ? input : input == null ? '' : String(input);
  const flat = s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  if (chars.length <= maxChars) return flat;
  return chars.slice(0, Math.max(0, maxChars - 1)).join('') + '…';
}

function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function normalize(msg: BridgeMsg): BridgeMsg {
  switch (msg.t) {
    case 'ask':
      return {
        ...msg,
        title: cleanText(msg.title, MAX_TITLE_CHARS),
        body: cleanText(msg.body, MAX_BODY_CHARS),
        ttl: Math.max(0, Math.round(msg.ttl)),
      };
    case 'note':
      return { ...msg, body: cleanText(msg.body, MAX_BODY_CHARS) };
    case 'session':
      return { ...msg, name: cleanText(msg.name, MAX_NAME_CHARS) };
    case 'quota':
      return {
        ...msg,
        win: msg.win.map((w) => ({
          id: w.id,
          pct: Math.min(100, Math.max(0, Math.round(w.pct))),
          reset: Math.max(0, Math.round(w.reset)),
        })),
      };
    case 'voice': {
      const v: VoiceStateMsg = { t: 'voice', state: msg.state };
      if (msg.text) v.text = cleanText(msg.text, MAX_VOICE_TEXT_CHARS);
      if (msg.err) v.err = cleanText(msg.err, 40);
      return v;
    }
    default:
      return msg;
  }
}

/**
 * 编码一条 bridge → 机器人 的消息，返回带结尾 `\n` 的一行。
 * 文本字段在这里统一清洗和截断；若仍超过 1 KB，继续缩短 body，实在缩不下去则抛错。
 */
export function encodeLine(msg: BridgeMsg): string {
  let m = normalize(msg);
  let line = m.t === 'dbg' ? JSON.stringify({ ...m.body, t: 'dbg' }) : JSON.stringify(m);
  if ((m.t === 'ask' || m.t === 'note') && byteLen(line) + 1 > MAX_LINE_BYTES) {
    let limit = MAX_BODY_CHARS;
    while (byteLen(line) + 1 > MAX_LINE_BYTES && limit > 8) {
      limit = Math.floor(limit / 2);
      m = { ...m, body: cleanText(m.body, limit) };
      line = JSON.stringify(m);
    }
  }
  if (byteLen(line) + 1 > MAX_LINE_BYTES) {
    throw new Error(`protocol line too long (${byteLen(line) + 1} bytes, t=${msg.t})`);
  }
  return line + '\n';
}

/** 编码机器人 → bridge 的消息（模拟器用）。 */
export function encodeDeviceLine(msg: DeviceMsg): string {
  const line = msg.t === 'dbg' ? JSON.stringify({ ...msg.body, t: 'dbg' }) : 'end' in msg ? '{"t":"shot","end":1}' : JSON.stringify(msg);
  if (byteLen(line) + 1 > MAX_LINE_BYTES) throw new Error('protocol line too long');
  return line + '\n';
}

function parseObject(line: string): Record<string, unknown> | null {
  const s = line.trim();
  if (!s.startsWith('{') || byteLen(s) + 1 > MAX_LINE_BYTES) return null;
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** 音量档位：0–5 的整数。 */
export const MAX_VOL = 5;
const isVol = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_VOL;
const VOICE_OPS: readonly string[] = ['start', 'stop', 'cancel'];
const VOICE_STATES: readonly string[] = ['listening', 'thinking', 'speaking', 'idle'];
const AUDIO_PREFIX = '{"t":"au","d":"';
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** 音频帧每秒 50 行，走快路径：不经过 JSON.parse。 */
function decodeAudioLine(line: string): AudioMsg | null | undefined {
  if (!line.startsWith(AUDIO_PREFIX)) return undefined;
  if (!line.endsWith('"}')) return null;
  const d = line.slice(AUDIO_PREFIX.length, -2);
  return d.length > 0 && d.length <= MAX_AUDIO_B64_CHARS && B64_RE.test(d) ? { t: 'au', d } : null;
}

function audioFromObject(o: Record<string, unknown>): AudioMsg | null {
  return isStr(o.d) && o.d.length <= MAX_AUDIO_B64_CHARS && B64_RE.test(o.d) ? { t: 'au', d: o.d } : null;
}

const CHOICES: readonly string[] = ['allow', 'deny', 'pc'];
const STATES: readonly string[] = ['working', 'waiting', 'asking', 'idle', 'ended'];
const SOURCES: readonly string[] = ['claude', 'codex'];

/** 解析机器人发来的一行。不是合法消息（包括串口上混入的启动日志）时返回 null。 */
export function decodeDeviceLine(line: string): DeviceMsg | null {
  const au = decodeAudioLine(line);
  if (au !== undefined) return au;
  const o = parseObject(line);
  if (!o) return null;
  switch (o.t) {
    case 'hello': {
      if (!isNum(o.v)) return null;
      const msg: HelloIn = { t: 'hello', v: o.v };
      if (typeof o.fw === 'string') msg.fw = o.fw.slice(0, 32);
      if (isNum(o.bat)) msg.bat = o.bat;
      if (o.pwr === 'bat' || o.pwr === 'chg' || o.pwr === 'full') msg.pwr = o.pwr;
      if (isVol(o.vol)) msg.vol = o.vol;
      if (typeof o.dnd === 'boolean') msg.dnd = o.dnd;
      return msg;
    }
    case 'cfg': {
      const msg: CfgMsg = { t: 'cfg' };
      if (isVol(o.vol)) msg.vol = o.vol;
      if (typeof o.dnd === 'boolean') msg.dnd = o.dnd;
      return msg;
    }
    case 'wifi': {
      // 机器人只会发两种：扫描结果、状态。其他形状（包括带密码的）一律不认。
      if ('nets' in o) {
        const nets = parseNets(o.nets);
        return nets ? { t: 'wifi', nets } : null;
      }
      if (typeof o.state !== 'string' || !WIFI_STATES.includes(o.state)) return null;
      const msg: WifiStateMsg = { t: 'wifi', state: o.state as WifiState };
      if (typeof o.ssid === 'string' && o.ssid) msg.ssid = o.ssid.slice(0, 32);
      if (typeof o.ip === 'string' && o.ip) msg.ip = o.ip.slice(0, 45);
      return msg;
    }
    case 'answer':
      if (!isStr(o.id) || typeof o.choice !== 'string' || !CHOICES.includes(o.choice)) return null;
      return { t: 'answer', id: o.id, choice: o.choice as Choice };
    case 'ack':
      return isStr(o.id) ? { t: 'ack', id: o.id } : null;
    case 'refresh':
      return { t: 'refresh' };
    case 'au':
      return audioFromObject(o);
    case 'voice': {
      if (typeof o.op !== 'string' || !VOICE_OPS.includes(o.op)) return null;
      const msg: VoiceOpMsg = { t: 'voice', op: o.op as VoiceOp };
      if (typeof o.target === 'string' && SOURCES.includes(o.target)) msg.target = o.target as Source;
      return msg;
    }
    case 'ota':
      if (o.op === 'prog') return isNum(o.pct) ? { t: 'ota', op: 'prog', pct: Math.min(100, Math.max(0, Math.round(o.pct))) } : null;
      if (o.op === 'err') return { t: 'ota', op: 'err', why: typeof o.why === 'string' && /^[a-z0-9_-]{1,16}$/.test(o.why) ? o.why : 'unknown' };
      if (o.op === 'done') return { t: 'ota', op: 'done' };
      return null;
    case 'dbg':
      return { t: 'dbg', body: dbgBody(o) };
    case 'shot':
      if (o.end === 1 || o.end === true) return { t: 'shot', end: true };
      if (typeof o.y !== 'number' || !Number.isInteger(o.y) || o.y < 0 || o.y >= SHOT_H) return null;
      return typeof o.d === 'string' && o.d.length === SHOT_B64_CHARS && B64_RE.test(o.d) ? { t: 'shot', y: o.y, d: o.d } : null;
    default:
      return null;
  }
}

function dbgBody(o: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = { ...o };
  delete body.t;
  return body;
}

/** 解析 bridge 发来的一行（模拟器用）。 */
export function decodeBridgeLine(line: string): BridgeMsg | null {
  const au = decodeAudioLine(line);
  if (au !== undefined) return au;
  const o = parseObject(line);
  if (!o) return null;
  switch (o.t) {
    case 'hello':
      return isNum(o.v) && isNum(o.time) ? { t: 'hello', v: o.v, time: o.time } : null;
    case 'quota': {
      if (typeof o.src !== 'string' || !SOURCES.includes(o.src) || !Array.isArray(o.win)) return null;
      const win: QuotaWin[] = [];
      for (const w of o.win as unknown[]) {
        if (!w || typeof w !== 'object') return null;
        const r = w as Record<string, unknown>;
        if (!isStr(r.id) || !isNum(r.pct) || !isNum(r.reset)) return null;
        win.push({ id: r.id, pct: r.pct, reset: r.reset });
      }
      const msg: QuotaMsg = { t: 'quota', src: o.src as Source, win, stale: o.stale === true };
      if (o.err === 'auth') msg.err = 'auth';
      return msg;
    }
    case 'session':
      if (!isStr(o.id) || typeof o.src !== 'string' || !SOURCES.includes(o.src)) return null;
      if (typeof o.name !== 'string' || typeof o.state !== 'string' || !STATES.includes(o.state)) return null;
      return { t: 'session', id: o.id, src: o.src as Source, name: o.name, state: o.state as SessionState };
    case 'ask': {
      if (!isStr(o.id) || !isStr(o.sid) || o.kind !== 'permission') return null;
      if (typeof o.title !== 'string' || typeof o.body !== 'string' || !isNum(o.ttl)) return null;
      const msg: AskMsg = { t: 'ask', id: o.id, sid: o.sid, kind: 'permission', title: o.title, body: o.body, ttl: o.ttl };
      if (Array.isArray(o.opts)) msg.opts = (o.opts as unknown[]).filter((c): c is Choice => typeof c === 'string' && CHOICES.includes(c));
      return msg;
    }
    case 'note':
      if (!isStr(o.id) || !isStr(o.sid) || (o.kind !== 'done' && o.kind !== 'input') || typeof o.body !== 'string') return null;
      return { t: 'note', id: o.id, sid: o.sid, kind: o.kind, body: o.body };
    case 'cancel':
      return isStr(o.id) ? { t: 'cancel', id: o.id } : null;
    case 'set':
      if (o.k === 'vol' && isVol(o.v)) return { t: 'set', k: 'vol', v: o.v };
      if (o.k === 'dnd' && typeof o.v === 'boolean') return { t: 'set', k: 'dnd', v: o.v };
      return null;
    case 'wifi':
      if (o.scan === true) return { t: 'wifi', scan: true };
      if (o.clear === true) return { t: 'wifi', clear: true };
      if (!('ssid' in o)) return { t: 'wifi' };
      if (!isStr(o.ssid) || typeof o.pass !== 'string' || !isStr(o.host) || !isNum(o.port) || !isStr(o.key)) return null;
      return { t: 'wifi', ssid: o.ssid, pass: o.pass, host: o.host, port: o.port, key: o.key };
    case 'au':
      return audioFromObject(o);
    case 'voice': {
      if (typeof o.state !== 'string' || !VOICE_STATES.includes(o.state)) return null;
      const msg: VoiceStateMsg = { t: 'voice', state: o.state as VoiceState };
      if (typeof o.text === 'string') msg.text = o.text;
      if (typeof o.err === 'string') msg.err = o.err;
      return msg;
    }
    case 'ota':
      if (o.op !== 'start' || !isStr(o.host) || !isNum(o.port) || !isStr(o.path) || !isNum(o.size) || typeof o.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(o.sha256)) return null;
      return { t: 'ota', op: 'start', host: o.host, port: o.port, path: o.path, size: o.size, sha256: o.sha256 };
    case 'dbg':
      return { t: 'dbg', body: dbgBody(o) };
    default:
      return null;
  }
}

/**
 * 把字节流切成行。超长的行整行丢弃（用于在串口噪声后重新同步）。
 */
export class LineSplitter {
  private buf = '';
  private dropping = false;
  private readonly decoder = new TextDecoder('utf-8');

  constructor(private readonly maxBytes = MAX_LINE_BYTES) {}

  push(chunk: Buffer | string): string[] {
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    const out: string[] = [];
    for (;;) {
      const i = this.buf.indexOf('\n');
      if (i < 0) break;
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      if (this.dropping) {
        this.dropping = false;
        continue;
      }
      if (line.length > 0 && byteLen(line) + 1 <= this.maxBytes) out.push(line);
    }
    if (this.buf.length > this.maxBytes) {
      this.buf = '';
      this.dropping = true;
    }
    return out;
  }
}
