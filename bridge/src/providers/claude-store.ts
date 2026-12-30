import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { QuotaMsg, QuotaWin } from '../protocol.js';

/**
 * Claude 额度有两个来源：
 *   - OAuth 接口（poller 每 90 秒取一次，可能因令牌过期而失败）
 *   - Claude Code 状态栏数据里的 `rate_limits`（stackchan-statusline 转发，只在有会话活动时才有）
 * 这里按窗口合并，取较新的一份，并把最近的值落盘（只有百分比和时间，没有任何凭据）。
 */

export type QuotaSource = 'oauth' | 'statusline';

interface StoredWin extends QuotaWin {
  /** 这份数据取得的时间（毫秒）。 */
  at: number;
}

/** 状态栏来源的数据超过这个时间没更新就标陈旧（没有会话活动时不会有新数据）。 */
export const DEFAULT_STALE_MS = 15 * 60_000;
const SAVE_MIN_GAP_MS = 60_000;
const ORDER = ['5h', '7d', '7d-opus', '7d-sonnet'];

/**
 * 解析状态栏输入里的 `rate_limits`（或 stackchan-statusline 挑出来的那部分）。
 * 文档：`used_percentage` 是 0–100，`resets_at` 是 Unix 秒；每个窗口都可能缺。
 */
export function parseStatuslineRateLimits(raw: unknown): QuotaWin[] | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const win: QuotaWin[] = [];
  for (const [key, id] of [['five_hour', '5h'], ['seven_day', '7d']] as const) {
    const w = r[key];
    if (!w || typeof w !== 'object') continue;
    const o = w as Record<string, unknown>;
    if (typeof o.used_percentage !== 'number' || !Number.isFinite(o.used_percentage)) continue;
    const reset = typeof o.resets_at === 'number' && Number.isFinite(o.resets_at) && o.resets_at > 0 ? Math.round(o.resets_at) : 0;
    win.push({ id, pct: Math.min(100, Math.max(0, Math.round(o.used_percentage))), reset });
  }
  return win.length > 0 ? win : null;
}

export class ClaudeQuotaStore {
  private windows = new Map<string, StoredWin>();
  private lastGoodAt = 0;
  private lastGoodSource: QuotaSource | null = null;
  private oauthFailing = false;
  private oauthErr: 'auth' | undefined;
  private lastSavedAt = 0;
  private lastSavedKey = '';

  constructor(
    private readonly file: string | null,
    private readonly staleMs: number = DEFAULT_STALE_MS,
  ) {}

  /** 最近一次有效数据的来源和时间（status 用）。 */
  info(): { source: QuotaSource | null; atMs: number } {
    return { source: this.lastGoodSource, atMs: this.lastGoodAt };
  }

  /** poller 给的 OAuth 结果：成功时整体替换，失败时只记下失败状态。 */
  applyOauth(msg: QuotaMsg, nowMs: number): void {
    if (msg.stale) {
      this.oauthFailing = true;
      this.oauthErr = msg.err;
      return;
    }
    this.oauthFailing = false;
    this.oauthErr = undefined;
    this.windows = new Map(msg.win.map((w) => [w.id, { ...w, at: nowMs }]));
    this.lastGoodAt = nowMs;
    this.lastGoodSource = 'oauth';
    this.save(nowMs);
  }

  /** 状态栏来源：只更新它带的窗口（5h / 7d），OAuth 才有的窗口（7d-opus 等）保留。 */
  applyStatusline(win: QuotaWin[], nowMs: number): boolean {
    const fresh = win.filter((w) => w.reset === 0 || w.reset * 1000 > nowMs);
    if (fresh.length === 0) return false;
    for (const w of fresh) this.windows.set(w.id, { ...w, at: nowMs });
    this.lastGoodAt = nowMs;
    this.lastGoodSource = 'statusline';
    this.save(nowMs);
    return true;
  }

  /** 合并后的当前额度消息。已过重置时间的窗口不再显示（旧百分比已经不对了）。 */
  current(nowMs: number): QuotaMsg {
    const win = [...this.windows.values()]
      .filter((w) => w.reset === 0 || w.reset * 1000 > nowMs)
      .sort((a, b) => {
        const ia = ORDER.indexOf(a.id);
        const ib = ORDER.indexOf(b.id);
        return (ia < 0 ? ORDER.length : ia) - (ib < 0 ? ORDER.length : ib);
      })
      .map(({ id, pct, reset }) => ({ id, pct, reset }));
    const stale =
      win.length === 0 ||
      nowMs - this.lastGoodAt > this.staleMs ||
      // 最近的有效数据来自 OAuth 而它现在在失败：立即标陈旧（和只有一个来源时的行为一致）。
      // 只有需要重新登录才立即标；限流、断网只是暂时取不到新值，旧值还可信，等过了 staleMs 再标。
      (this.oauthFailing && this.oauthErr === 'auth' && this.lastGoodSource === 'oauth');
    const msg: QuotaMsg = { t: 'quota', src: 'claude', win, stale };
    if (stale && this.oauthErr === 'auth') msg.err = 'auth';
    return msg;
  }

  /** 启动时读回上次落盘的值。文件不存在或格式不对就当没有。 */
  load(): boolean {
    if (!this.file) return false;
    try {
      const d = JSON.parse(readFileSync(this.file, 'utf8')) as { v?: unknown; source?: unknown; lastGoodAt?: unknown; windows?: unknown };
      if (d.v !== 1 || !Array.isArray(d.windows) || typeof d.lastGoodAt !== 'number') return false;
      const m = new Map<string, StoredWin>();
      for (const w of d.windows as Record<string, unknown>[]) {
        if (!w || typeof w.id !== 'string' || typeof w.pct !== 'number' || typeof w.reset !== 'number' || typeof w.at !== 'number') continue;
        m.set(w.id, { id: w.id, pct: w.pct, reset: w.reset, at: w.at });
      }
      if (m.size === 0) return false;
      this.windows = m;
      this.lastGoodAt = d.lastGoodAt;
      this.lastGoodSource = d.source === 'oauth' ? 'oauth' : 'statusline';
      return true;
    } catch {
      return false;
    }
  }

  /** 落盘：数值变了才写，数值没变时最多每分钟写一次（更新时间戳）。 */
  private save(nowMs: number): void {
    if (!this.file) return;
    const windows = [...this.windows.values()];
    const key = JSON.stringify(windows.map(({ id, pct, reset }) => [id, pct, reset]));
    if (key === this.lastSavedKey && nowMs - this.lastSavedAt < SAVE_MIN_GAP_MS) return;
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, source: this.lastGoodSource, lastGoodAt: this.lastGoodAt, windows }) + '\n', { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
      this.lastSavedAt = nowMs;
      this.lastSavedKey = key;
    } catch {
      // 落盘失败不影响运行
    }
  }
}
