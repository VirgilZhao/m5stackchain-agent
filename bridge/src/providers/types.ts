import type { QuotaWin, Source } from '../protocol.js';

export type FetchFailure =
  /** 没有凭据或令牌已过期 / 被拒：需要在电脑上运行一次 claude / codex。 */
  | { ok: false; kind: 'auth' }
  /** 被限流；retryAfterSec 来自 `retry-after` 头（没有则为 undefined）。 */
  | { ok: false; kind: 'rate'; retryAfterSec?: number }
  /** 网络错误、超时、其他 HTTP 状态、响应格式不认识。 */
  | { ok: false; kind: 'error'; detail: string };

export type FetchResult = { ok: true; win: QuotaWin[] } | FetchFailure;

export interface QuotaProvider {
  readonly src: Source;
  fetch(): Promise<FetchResult>;
}

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export const USER_AGENT = 'stackchan-agent/0.1.0';
export const API_TIMEOUT_MS = 8000;

/** 解析 `retry-after`：秒数或 HTTP 日期。无法解析返回 undefined。 */
export function parseRetryAfter(value: string | null, nowMs: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.ceil(Number(v));
  const t = Date.parse(v);
  if (Number.isNaN(t)) return undefined;
  return Math.max(0, Math.ceil((t - nowMs) / 1000));
}

/** 带超时的 GET；只返回状态、头和 JSON，不把请求头带进任何错误信息。 */
export async function getJson(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; retryAfter: string | null; data: unknown } | { error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal });
    let data: unknown = null;
    if (res.ok) {
      try {
        data = await res.json();
      } catch {
        return { error: 'invalid json' };
      }
    }
    return { status: res.status, retryAfter: res.headers.get('retry-after'), data };
  } catch (e) {
    // 只取错误名，避免把任何请求内容带出去。
    return { error: e instanceof Error ? e.name : 'request failed' };
  } finally {
    clearTimeout(timer);
  }
}
