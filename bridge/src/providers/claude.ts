import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { QuotaWin } from '../protocol.js';
import { getJson, parseRetryAfter, USER_AGENT, type FetchLike, type FetchResult, type QuotaProvider } from './types.js';

const API_URL = 'https://api.anthropic.com/api/oauth/usage';
export const DEFAULT_KEYCHAIN_SERVICE = 'Claude Code-credentials';
/** 钥匙串读取失败后的冷却时间，避免反复弹系统授权框。 */
const KEYCHAIN_BACKOFF_MS = 10 * 60_000;

export interface ClaudeCreds {
  token: string;
  /** 过期时间（毫秒），未知为 undefined。 */
  expiresAt?: number;
}

/** 接口字段名 → 协议里的窗口 id；顺序即推给机器人的顺序。 */
const WINDOWS: ReadonlyArray<readonly [string, string]> = [
  ['five_hour', '5h'],
  ['seven_day', '7d'],
  ['seven_day_opus', '7d-opus'],
  ['seven_day_sonnet', '7d-sonnet'],
];

/** 把 `/api/oauth/usage` 的响应解析成窗口列表；格式不认识时返回 null。 */
export function parseClaudeUsage(data: unknown): QuotaWin[] | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const win: QuotaWin[] = [];
  for (const [key, id] of WINDOWS) {
    const w = d[key];
    if (!w || typeof w !== 'object') continue;
    const r = w as Record<string, unknown>;
    if (typeof r.utilization !== 'number' || !Number.isFinite(r.utilization)) continue;
    let reset = 0;
    if (typeof r.resets_at === 'string') {
      const t = Date.parse(r.resets_at);
      if (!Number.isNaN(t)) reset = Math.round(t / 1000);
    }
    win.push({ id, pct: Math.min(100, Math.max(0, Math.round(r.utilization))), reset });
  }
  return win.length > 0 ? win : null;
}

/** 从凭据 JSON（钥匙串条目或 `.credentials.json` 的内容）里取访问令牌。 */
export function parseClaudeCredentials(raw: string): ClaudeCreds | null {
  try {
    const o = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } };
    const token = o?.claudeAiOauth?.accessToken;
    if (typeof token !== 'string' || token.length === 0) return null;
    const exp = o.claudeAiOauth?.expiresAt;
    return typeof exp === 'number' ? { token, expiresAt: exp } : { token };
  } catch {
    return null;
  }
}

function readKeychain(service: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-w'],
      { encoding: 'utf8', timeout: 5000 },
      (err, stdout) => (err ? reject(new Error('keychain read failed')) : resolve(stdout.trim())),
    );
  });
}

let keychainFailedAt = 0;

/** macOS 读钥匙串，其他系统（或钥匙串失败时）读 `~/.claude/.credentials.json`。每次轮询都重新读，令牌不缓存、不落盘。 */
export async function readClaudeCredentials(service: string = DEFAULT_KEYCHAIN_SERVICE): Promise<ClaudeCreds | null> {
  if (process.platform === 'darwin' && Date.now() - keychainFailedAt > KEYCHAIN_BACKOFF_MS) {
    try {
      const c = parseClaudeCredentials(await readKeychain(service));
      if (c) return c;
    } catch {
      keychainFailedAt = Date.now();
    }
  }
  try {
    return parseClaudeCredentials(await readFile(join(homedir(), '.claude', '.credentials.json'), 'utf8'));
  } catch {
    return null;
  }
}

export class ClaudeProvider implements QuotaProvider {
  readonly src = 'claude' as const;

  constructor(
    private readonly getCreds: () => Promise<ClaudeCreds | null> = () => readClaudeCredentials(),
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly now: () => number = Date.now,
  ) {}

  async fetch(): Promise<FetchResult> {
    const creds = await this.getCreds();
    if (!creds) return { ok: false, kind: 'auth' };
    // 令牌过期时不自己刷新（避免和 CLI 抢刷新令牌），等用户在电脑上跑一次 claude。
    if (creds.expiresAt !== undefined && creds.expiresAt <= this.now()) return { ok: false, kind: 'auth' };

    const res = await getJson(this.fetchImpl, API_URL, {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      Authorization: `Bearer ${creds.token}`,
      'anthropic-beta': 'oauth-2025-04-20',
    });
    if ('error' in res) return { ok: false, kind: 'error', detail: res.error };
    if (res.status === 401) return { ok: false, kind: 'auth' };
    if (res.status === 429) {
      const retryAfterSec = parseRetryAfter(res.retryAfter, this.now());
      return retryAfterSec === undefined ? { ok: false, kind: 'rate' } : { ok: false, kind: 'rate', retryAfterSec };
    }
    if (res.status < 200 || res.status >= 300) return { ok: false, kind: 'error', detail: `http ${res.status}` };
    const win = parseClaudeUsage(res.data);
    return win ? { ok: true, win } : { ok: false, kind: 'error', detail: 'unrecognized response' };
  }
}
