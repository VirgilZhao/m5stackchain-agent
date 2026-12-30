import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { QuotaWin } from '../protocol.js';
import { getJson, parseRetryAfter, USER_AGENT, type FetchLike, type FetchResult, type QuotaProvider } from './types.js';

const API_URL = 'https://chatgpt.com/backend-api/wham/usage';

export interface CodexCreds {
  token: string;
  accountId: string;
}

/** 把窗口长度（秒）变成窗口 id：18000 → `5h`，604800 → `7d`。 */
export function windowId(seconds: number): string {
  if (seconds >= 86400 && seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds >= 60) return `${Math.round(seconds / 60)}m`;
  return `${seconds}s`;
}

/** 把 `/backend-api/wham/usage` 的响应解析成窗口列表；格式不认识时返回 null。 */
export function parseCodexUsage(data: unknown): QuotaWin[] | null {
  if (!data || typeof data !== 'object') return null;
  const rl = (data as Record<string, unknown>).rate_limit;
  if (!rl || typeof rl !== 'object') return null;
  const win: QuotaWin[] = [];
  const fallbackIds = ['5h', '7d'];
  (['primary_window', 'secondary_window'] as const).forEach((key, i) => {
    const w = (rl as Record<string, unknown>)[key];
    if (!w || typeof w !== 'object') return;
    const r = w as Record<string, unknown>;
    if (typeof r.used_percent !== 'number' || !Number.isFinite(r.used_percent)) return;
    const id =
      typeof r.limit_window_seconds === 'number' && r.limit_window_seconds > 0
        ? windowId(r.limit_window_seconds)
        : fallbackIds[i]!;
    const reset = typeof r.reset_at === 'number' && Number.isFinite(r.reset_at) ? Math.round(r.reset_at) : 0;
    win.push({ id, pct: Math.min(100, Math.max(0, Math.round(r.used_percent))), reset });
  });
  return win.length > 0 ? win : null;
}

/** 从 `~/.codex/auth.json` 的内容里取访问令牌和账号 id。 */
export function parseCodexAuth(raw: string): CodexCreds | null {
  try {
    const o = JSON.parse(raw) as { tokens?: { access_token?: unknown; account_id?: unknown } };
    const token = o?.tokens?.access_token;
    const accountId = o?.tokens?.account_id;
    if (typeof token !== 'string' || !token || typeof accountId !== 'string' || !accountId) return null;
    return { token, accountId };
  } catch {
    return null;
  }
}

export async function readCodexCredentials(): Promise<CodexCreds | null> {
  try {
    const home = process.env.CODEX_HOME || join(homedir(), '.codex');
    return parseCodexAuth(await readFile(join(home, 'auth.json'), 'utf8'));
  } catch {
    return null;
  }
}

export class CodexProvider implements QuotaProvider {
  readonly src = 'codex' as const;

  constructor(
    private readonly getCreds: () => Promise<CodexCreds | null> = readCodexCredentials,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly now: () => number = Date.now,
  ) {}

  async fetch(): Promise<FetchResult> {
    const creds = await this.getCreds();
    if (!creds) return { ok: false, kind: 'auth' };
    const res = await getJson(this.fetchImpl, API_URL, {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      Authorization: `Bearer ${creds.token}`,
      'ChatGPT-Account-Id': creds.accountId,
    });
    if ('error' in res) return { ok: false, kind: 'error', detail: res.error };
    if (res.status === 401) return { ok: false, kind: 'auth' };
    if (res.status === 429) {
      const retryAfterSec = parseRetryAfter(res.retryAfter, this.now());
      return retryAfterSec === undefined ? { ok: false, kind: 'rate' } : { ok: false, kind: 'rate', retryAfterSec };
    }
    if (res.status < 200 || res.status >= 300) return { ok: false, kind: 'error', detail: `http ${res.status}` };
    const win = parseCodexUsage(res.data);
    return win ? { ok: true, win } : { ok: false, kind: 'error', detail: 'unrecognized response' };
  }
}
