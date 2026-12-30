import type { QuotaMsg, Source } from '../protocol.js';
import type { FetchResult, QuotaProvider } from './types.js';

export const MAX_BACKOFF_SEC = 3600;
/** 机器人点「刷新」时，同一来源两次请求之间的最短间隔。 */
export const MIN_REFRESH_GAP_SEC = 15;

/**
 * 下一次轮询的延迟（秒）。
 * 成功：固定间隔。429：按 `retry-after`（不短于固定间隔）；没有该头则指数退避。
 * 其他失败：指数退避。上限 1 小时。
 */
export function nextDelaySec(result: FetchResult, failures: number, intervalSec: number): number {
  if (result.ok) return intervalSec;
  if (result.kind === 'rate' && result.retryAfterSec !== undefined) {
    return Math.min(MAX_BACKOFF_SEC, Math.max(intervalSec, result.retryAfterSec));
  }
  if (result.kind === 'auth') return intervalSec;
  return Math.min(MAX_BACKOFF_SEC, intervalSec * 2 ** Math.min(6, Math.max(0, failures - 1)));
}

/** 用一次取数结果更新某来源的额度消息：失败时保留旧窗口并标记陈旧。 */
export function applyResult(prev: QuotaMsg | undefined, src: Source, result: FetchResult): QuotaMsg {
  if (result.ok) return { t: 'quota', src, win: result.win, stale: false };
  const next: QuotaMsg = { t: 'quota', src, win: prev?.win ?? [], stale: true };
  if (result.kind === 'auth') next.err = 'auth';
  return next;
}

interface Entry {
  provider: QuotaProvider;
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
  inFlight: boolean;
  lastStartMs: number;
  nextAtMs: number;
  lastOkMs: number;
  lastError?: string;
}

export interface PollerStatus {
  src: Source;
  lastOkMs: number;
  nextAtMs: number;
  failures: number;
  lastError?: string;
}

export class QuotaPoller {
  private readonly entries = new Map<Source, Entry>();
  private readonly quotas = new Map<Source, QuotaMsg>();
  private running = false;

  constructor(
    providers: QuotaProvider[],
    private readonly intervalSec: number,
    private readonly onUpdate: (msg: QuotaMsg) => void,
    private readonly onLog: (message: string) => void = () => {},
  ) {
    for (const p of providers) {
      this.entries.set(p.src, { provider: p, failures: 0, inFlight: false, lastStartMs: 0, nextAtMs: 0, lastOkMs: 0 });
    }
  }

  start(): void {
    this.running = true;
    for (const e of this.entries.values()) void this.poll(e);
  }

  stop(): void {
    this.running = false;
    for (const e of this.entries.values()) clearTimeout(e.timer);
  }

  current(): QuotaMsg[] {
    return [...this.quotas.values()];
  }

  status(): PollerStatus[] {
    return [...this.entries.values()].map((e) => {
      const s: PollerStatus = { src: e.provider.src, lastOkMs: e.lastOkMs, nextAtMs: e.nextAtMs, failures: e.failures };
      if (e.lastError) s.lastError = e.lastError;
      return s;
    });
  }

  /** 立即取一次（有最短间隔保护；退避期内的来源不提前）。 */
  refreshNow(): void {
    const now = Date.now();
    for (const e of this.entries.values()) {
      if (e.inFlight || e.failures > 0) continue;
      if (now - e.lastStartMs < MIN_REFRESH_GAP_SEC * 1000) continue;
      clearTimeout(e.timer);
      void this.poll(e);
    }
  }

  /** 取一次数并安排下一次；测试里也直接调用。 */
  async poll(e: Entry | Source): Promise<void> {
    const entry = typeof e === 'string' ? this.entries.get(e) : e;
    if (!entry || entry.inFlight) return;
    entry.inFlight = true;
    entry.lastStartMs = Date.now();
    let result: FetchResult;
    try {
      result = await entry.provider.fetch();
    } catch {
      result = { ok: false, kind: 'error', detail: 'provider threw' };
    }
    entry.inFlight = false;
    const src = entry.provider.src;
    if (result.ok) {
      entry.failures = 0;
      entry.lastOkMs = Date.now();
      delete entry.lastError;
    } else {
      entry.failures += 1;
      entry.lastError = result.kind === 'error' ? result.detail : result.kind;
    }
    const msg = applyResult(this.quotas.get(src), src, result);
    this.quotas.set(src, msg);
    const delay = nextDelaySec(result, entry.failures, this.intervalSec);
    entry.nextAtMs = Date.now() + delay * 1000;
    this.onLog(
      result.ok
        ? `${src}: ${msg.win.map((w) => `${w.id} ${w.pct}%`).join(', ')}`
        : `${src}: ${entry.lastError}，${delay}s 后重试`,
    );
    this.onUpdate(msg);
    if (this.running) {
      entry.timer = setTimeout(() => void this.poll(entry), delay * 1000);
      entry.timer.unref?.();
    }
  }
}
