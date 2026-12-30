/**
 * 没有 USB 时的配对（docs/DESIGN.md 4.1 节）：机器人不带密钥连 WebSocket 的 `/pair`，
 * 发来 4 位配对码；用户在 Mac 菜单栏面板上核对后点允许，bridge 才把配对密钥发给它。
 *
 * 这里只管「待确认的请求」这件事，和传输无关；连接由 transport/ws.ts 交进来。
 * 密钥不进日志。
 */
import { cleanText } from './protocol.js';

/** 没人理多久算超时。 */
export const PAIR_TIMEOUT_MS = 120_000;
/** 每个来源地址每分钟最多发起几次。 */
export const PAIR_MAX_PER_MIN = 3;

export interface PairRequestInfo {
  id: string;
  code: string;
  name: string;
  addr: string;
  /** 到期时刻，Unix 秒。 */
  expiresAt: number;
}

/** 一条 `/pair` 连接：发一行、关掉。 */
export interface PairConn {
  send(line: string): void;
  close(): void;
}

interface Pending {
  info: PairRequestInfo;
  conn: PairConn;
  timer: ReturnType<typeof setTimeout>;
}

export interface PairingOptions {
  /** 允许时发给机器人的配对密钥。 */
  key: () => string;
  onChange?: () => void;
  log?: (m: string) => void;
  now?: () => number;
  timeoutMs?: number;
}

export class PairingManager {
  private pending: Pending | null = null;
  private counter = 0;
  private readonly attempts = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(private readonly o: PairingOptions) {
    this.now = o.now ?? Date.now;
  }

  /** 限速：这个地址现在还能不能发起（能的话记一次）。 */
  allowAttempt(addr: string): boolean {
    const now = this.now();
    const recent = (this.attempts.get(addr) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= PAIR_MAX_PER_MIN) {
      this.attempts.set(addr, recent);
      return false;
    }
    recent.push(now);
    this.attempts.set(addr, recent);
    if (this.attempts.size > 256) for (const [k, v] of this.attempts) if (v.every((t) => now - t >= 60_000)) this.attempts.delete(k);
    return true;
  }

  /** 已经有一个待确认的请求了吗（同一时间只留一个）。 */
  get busy(): boolean {
    return this.pending !== null;
  }

  /**
   * 机器人在 `/pair` 上发来了一行。只认 `{"t":"pair","code":"4 位数字",…}`，其他一律忽略。
   * 返回 true 表示这条连接成了待确认的请求。
   */
  onLine(conn: PairConn, addr: string, line: string): boolean {
    if (this.pending) return false;
    let o: Record<string, unknown>;
    try {
      const v: unknown = JSON.parse(line);
      if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
      o = v as Record<string, unknown>;
    } catch {
      return false;
    }
    if (o.t !== 'pair' || typeof o.code !== 'string' || !/^\d{4}$/.test(o.code)) return false;
    this.counter += 1;
    const timeoutMs = this.o.timeoutMs ?? PAIR_TIMEOUT_MS;
    const info: PairRequestInfo = {
      id: `p${this.counter}`,
      code: o.code,
      name: cleanText(o.name, 32) || 'stackchan',
      addr,
      expiresAt: Math.round((this.now() + timeoutMs) / 1000),
    };
    const timer = setTimeout(() => this.finish(info.id, false, '超时'), timeoutMs);
    timer.unref?.();
    this.pending = { info, conn, timer };
    this.o.log?.(`配对请求 ${info.id}：来自 ${addr}（${info.name}）`);
    this.o.onChange?.();
    return true;
  }

  /** 连接断了：对应的请求作废。 */
  onClose(conn: PairConn): void {
    const p = this.pending;
    if (!p || p.conn !== conn) return;
    clearTimeout(p.timer);
    this.pending = null;
    this.o.log?.(`配对请求 ${p.info.id}：机器人断开了`);
    this.o.onChange?.();
  }

  private finish(id: string, allow: boolean, why: string): boolean {
    const p = this.pending;
    if (!p || p.info.id !== id) return false;
    clearTimeout(p.timer);
    this.pending = null;
    try {
      p.conn.send(JSON.stringify(allow ? { t: 'pair', ok: true, key: this.o.key() } : { t: 'pair', ok: false }) + '\n');
    } catch {
      // 连接已经不在了
    }
    p.conn.close();
    this.o.log?.(`配对请求 ${id}：${allow ? '已允许，密钥已发给机器人' : `已拒绝（${why}）`}`);
    this.o.onChange?.();
    return true;
  }

  /** 用户在 Mac 上应答。未知 id（已超时、已断开）返回 false。 */
  answer(id: string, allow: boolean): boolean {
    return this.finish(id, allow, '用户拒绝');
  }

  list(): PairRequestInfo[] {
    return this.pending ? [{ ...this.pending.info }] : [];
  }

  stop(): void {
    if (this.pending) this.finish(this.pending.info.id, false, 'bridge 退出');
  }
}
