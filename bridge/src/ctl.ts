/**
 * 控制通道：Mac 菜单栏程序（和 CLI）经 bridge 的 Unix socket 订阅状态、下命令。
 * 请求是 `{"kind":"ctl","op":…}`，每行一个 JSON；格式见 README「控制协议」。
 *
 * 这里不打印任何请求内容：`wifi` 请求里有 Wi-Fi 密码。
 */
import { readFileSync, statSync } from 'node:fs';
import type { Bridge, CtlResult } from './bridge.js';
import type { CtlOta, OtaStartResult } from './ota.js';
import { MARKER, STATUSLINE_MARKER } from './install.js';
import type { PairRequestInfo } from './pairing.js';
import { SHOT_H, SHOT_W, type Choice, type Source } from './protocol.js';
import type { VoiceStatus } from './voice/engine.js';

export const CTL_DEBOUNCE_MS = 100;
/** 没有事件时也隔这么久重算一次快照（集成安装状态是读文件得来的，没有事件可等）。 */
const CTL_POLL_MS = 10_000;

export interface Integrations {
  claudeHooks: boolean;
  codexHooks: boolean;
  statusline: boolean;
}

export interface CtlVoice {
  state: 'idle' | 'listening' | 'thinking' | 'speaking';
  target: Source;
  lastText: string | null;
  lastReply: string | null;
  lastMs: { stt: number; first: number; total: number } | null;
  err: string | null;
  project: string | null;
}

export interface ReloadResult {
  /** 已经生效的配置键。 */
  applied: string[];
  /** 改了但要重启 bridge 才生效的配置键。 */
  restart: string[];
}

export interface CtlDeps {
  bridge: Bridge;
  version: string;
  pid?: number;
  /** bridge 启动时刻，Unix 秒。 */
  startedAt: number;
  voice?: () => VoiceStatus | null;
  /** 语音没开时快照里 voice.target 用它。 */
  defaultTarget?: () => Source;
  integrations?: () => Integrations;
  refresh?: () => void;
  /** 重新读 config.json。读不了（比如不是合法 JSON）时返回 error，什么都不改。 */
  reload?: () => ReloadResult | { error: string };
  /** 把 Wi-Fi 配对信息发给 USB 上的机器人。host 缺省时自动取本机局域网地址。 */
  wifi?: (ssid: string, pass: string, host: string | null) => CtlResult & { host?: string; port?: number };
  /** WebSocket 是否在监听局域网、是否在做 mDNS 广播（快照的 wifi.lan / wifi.mdns）。 */
  net?: () => { lan: boolean; mdns: boolean };
  /** 待确认的配对请求，以及应答它。 */
  pairing?: () => PairRequestInfo[];
  pair?: (id: string, allow: boolean) => boolean;
  /** 无线升级固件（src/ota.ts）。不给就不支持。 */
  ota?: { start: (path: unknown) => OtaStartResult; state: () => CtlOta };
  debounceMs?: number;
}

type Send = (line: string) => void;

const CHOICES: readonly string[] = ['allow', 'deny', 'pc'];

export class CtlHub {
  private readonly subs = new Set<Send>();
  private timer?: ReturnType<typeof setTimeout>;
  private poll?: ReturnType<typeof setInterval>;
  private lastSent = '';

  constructor(private readonly d: CtlDeps) {}

  /** 完整快照。 */
  snapshot(): Record<string, unknown> {
    const core = this.d.bridge.ctlState();
    const v = this.d.voice?.() ?? null;
    const voice: CtlVoice = v
      ? { state: v.state, target: v.target, lastText: v.lastText, lastReply: v.lastReply, lastMs: v.lastMs, err: v.err, project: v.project ? (v.project.split('/').pop() ?? v.project) : null }
      : { state: 'idle', target: this.d.defaultTarget?.() ?? 'claude', lastText: null, lastReply: null, lastMs: null, err: null, project: null };
    let integrations: Integrations = { claudeHooks: false, codexHooks: false, statusline: false };
    try {
      if (this.d.integrations) integrations = this.d.integrations();
    } catch {
      // 读不到就当没装
    }
    return {
      t: 'state',
      bridge: { version: this.d.version, pid: this.d.pid ?? process.pid, startedAt: this.d.startedAt },
      conns: core.conns,
      quota: core.quota,
      sessions: core.sessions,
      asks: core.asks,
      voice,
      settings: core.settings,
      integrations,
      wifi: { lan: false, mdns: false, ...(this.d.net?.() ?? {}), ...this.d.bridge.wifiState() },
      pairing: (this.d.pairing?.() ?? []).map((p) => ({ id: p.id, code: p.code, name: p.name, addr: p.addr, expiresAt: p.expiresAt })),
      ota: this.d.ota?.state() ?? { state: 'idle', id: null, pct: null, last: null },
    };
  }

  /** 有状态变了：100 ms 去抖后给所有订阅者推一条完整快照（内容没变就不推）。 */
  notify(): void {
    if (this.subs.size === 0 || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.d.debounceMs ?? CTL_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  private flush(): void {
    if (this.subs.size === 0) return;
    const line = JSON.stringify(this.snapshot()) + '\n';
    if (line === this.lastSent) return;
    this.lastSent = line;
    for (const s of this.subs) s(line);
  }

  /** 订阅：立刻回一条快照。返回取消订阅的函数。 */
  subscribe(send: Send): () => void {
    const line = JSON.stringify(this.snapshot()) + '\n';
    send(line);
    this.subs.add(send);
    this.lastSent = line;
    if (!this.poll) {
      this.poll = setInterval(() => this.notify(), CTL_POLL_MS);
      this.poll.unref?.();
    }
    return () => {
      this.subs.delete(send);
      if (this.subs.size === 0) {
        clearInterval(this.poll);
        this.poll = undefined;
      }
    };
  }

  stop(): void {
    clearTimeout(this.timer);
    clearInterval(this.poll);
    this.subs.clear();
  }

  /**
   * 连接层用这个：要等机器人回复的命令（dbg、shot）返回 Promise，其余的和 command() 一样立即返回。
   * 调试命令的内容和回复不记日志。
   */
  run(req: Record<string, unknown>): Record<string, unknown> | Promise<Record<string, unknown>> {
    const op = req.op;
    const oops = (): Record<string, unknown> => ({ t: 'err', op, msg: '内部错误' });
    if (op === 'dbg') {
      return this.d.bridge.dbg(req.msg, req.waitMs).then((r) => (r.ok ? { t: 'ok', op, lines: r.lines } : { t: 'err', op, msg: r.msg }), oops);
    }
    if (op === 'shot') {
      return this.d.bridge
        .shot(req.lcd === true)
        .then((r) => (r.ok ? { t: 'ok', op, w: SHOT_W, h: SHOT_H, fmt: 'rgb565le', d: r.pixels.toString('base64') } : { t: 'err', op, msg: r.msg }), oops);
    }
    return this.command(req);
  }

  /**
   * 处理一条 ctl 请求。subscribe 由连接层处理（要拿到连接），这里处理其余命令，
   * 返回要回给客户端的一个对象：`{"t":"ok","op":…}` 或 `{"t":"err","op":…,"msg":…}`。
   */
  command(req: Record<string, unknown>): Record<string, unknown> {
    const op = typeof req.op === 'string' ? req.op : '';
    const done = (r: CtlResult, extra: Record<string, unknown> = {}): Record<string, unknown> => (r.ok ? { t: 'ok', op, ...extra } : { t: 'err', op, msg: r.msg });
    try {
      switch (op) {
        case 'answer': {
          if (typeof req.id !== 'string' || !req.id) return done({ ok: false, msg: '缺少 id' });
          if (typeof req.choice !== 'string' || !CHOICES.includes(req.choice)) return done({ ok: false, msg: 'choice 要是 allow、deny 或 pc' });
          return done(this.d.bridge.answerFromMac(req.id, req.choice as Choice));
        }
        case 'refresh':
          if (!this.d.refresh) return done({ ok: false, msg: '不支持' });
          this.d.refresh();
          return done({ ok: true });
        case 'set':
          return done(this.d.bridge.setDevice(req.key, req.value));
        case 'reload': {
          if (!this.d.reload) return done({ ok: false, msg: '不支持' });
          const r = this.d.reload();
          if ('error' in r) return done({ ok: false, msg: r.error });
          this.notify();
          return done({ ok: true }, { applied: r.applied, restart: r.restart });
        }
        case 'wifi': {
          if (!this.d.wifi) return done({ ok: false, msg: '不支持' });
          if (typeof req.ssid !== 'string' || !req.ssid || Buffer.byteLength(req.ssid) > 32) return done({ ok: false, msg: 'ssid 要是 1–32 字节的字符串' });
          if (typeof req.pass !== 'string' || req.pass.length > 63) return done({ ok: false, msg: 'pass 要是不超过 63 个字符的字符串' });
          const r = this.d.wifi(req.ssid, req.pass, typeof req.host === 'string' && req.host ? req.host : null);
          return r.ok ? { t: 'ok', op, host: r.host, port: r.port } : { t: 'err', op, msg: r.msg };
        }
        case 'wifi-scan':
          return done(this.d.bridge.wifiScan());
        case 'wifi-clear':
          return done(this.d.bridge.wifiClear());
        case 'pair': {
          if (!this.d.pair) return done({ ok: false, msg: '不支持' });
          if (typeof req.id !== 'string' || !req.id) return done({ ok: false, msg: '缺少 id' });
          if (typeof req.allow !== 'boolean') return done({ ok: false, msg: 'allow 要是 true 或 false' });
          return done(this.d.pair(req.id, req.allow) ? { ok: true } : { ok: false, msg: '没有这条配对请求（可能已超时，或机器人已断开）' });
        }
        case 'ota': {
          if (!this.d.ota) return done({ ok: false, msg: '不支持' });
          const r = this.d.ota.start(req.path);
          return r.ok ? { t: 'ok', op, id: r.id, size: r.size, sha256: r.sha256, host: r.host, port: r.port, from: r.from } : { t: 'err', op, msg: r.msg };
        }
        case 'snapshot':
          return this.snapshot();
        default:
          return { t: 'err', op, msg: '不认识的 op' };
      }
    } catch {
      // 不带原始错误文本：请求里可能有密码
      return { t: 'err', op, msg: '内部错误' };
    }
  }
}

// ---- 集成的安装状态 ----

interface Cached {
  key: string;
  doc: Record<string, unknown> | null;
}

function readCached(cache: Map<string, Cached>, path: string): Record<string, unknown> | null {
  let key: string;
  try {
    const st = statSync(path);
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    cache.delete(path);
    return null;
  }
  const c = cache.get(path);
  if (c && c.key === key) return c.doc;
  let doc: Record<string, unknown> | null = null;
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) doc = v as Record<string, unknown>;
  } catch {
    doc = null;
  }
  cache.set(path, { key, doc });
  return doc;
}

/** hooks 段里有没有带我们标记的条目。 */
export function hasOurHooks(hooks: unknown): boolean {
  if (!hooks || typeof hooks !== 'object') return false;
  for (const groups of Object.values(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      const hs = (g as { hooks?: unknown } | null)?.hooks;
      if (Array.isArray(hs) && hs.some((h) => typeof (h as { command?: unknown } | null)?.command === 'string' && (h as { command: string }).command.includes(MARKER))) return true;
    }
  }
  return false;
}

/**
 * 读配置文件判断三项集成装没装（只读；文件没变时用缓存）。
 * claudeHooks / statusline 看 Claude Code 的 settings.json，codexHooks 看 Codex 的 hooks.json。
 */
export function integrationDetector(claudeSettingsPath: string, codexHooksPath: string): () => Integrations {
  const cache = new Map<string, Cached>();
  return () => {
    const claude = readCached(cache, claudeSettingsPath);
    const codex = readCached(cache, codexHooksPath);
    const sl = claude?.statusLine as { command?: unknown } | undefined;
    return {
      claudeHooks: hasOurHooks(claude?.hooks),
      codexHooks: hasOurHooks(codex?.hooks),
      statusline: typeof sl?.command === 'string' && sl.command.includes(STATUSLINE_MARKER),
    };
  };
}
