import { spawn } from 'node:child_process';

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 每收到一行标准输出调用一次。 */
  onLine?: (line: string) => void;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export class AbortedError extends Error {
  constructor() {
    super('aborted');
  }
}

/** 运行一个外部命令（不经过 shell），标准输入关闭。取消或超时时杀掉进程。 */
export function run(cmd: string, args: string[], o: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new AbortedError());
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let pending = '';
    let done = false;
    let timedOut = false;
    const kill = (): void => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 1500).unref();
    };
    const onAbort = (): void => kill();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, o.timeoutMs)
      : undefined;
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      if (stdout.length < 4_000_000) stdout += c;
      if (!o.onLine) return;
      pending += c;
      for (;;) {
        const i = pending.indexOf('\n');
        if (i < 0) break;
        const line = pending.slice(0, i);
        pending = pending.slice(i + 1);
        if (line.trim()) o.onLine(line);
      }
    });
    child.stderr.on('data', (c: string) => {
      if (stderr.length < 100_000) stderr += c;
    });
    child.on('error', (e) => finish(() => reject(e)));
    child.on('close', (code) =>
      finish(() => {
        if (o.signal?.aborted) return reject(new AbortedError());
        if (timedOut) return reject(new Error('timeout'));
        if (o.onLine && pending.trim()) o.onLine(pending);
        resolve({ code, stdout, stderr });
      }),
    );
  });
}

/** 用户看得懂的出错原因（会显示在机器人上），和给日志看的细节分开。 */
export class VoiceError extends Error {
  constructor(
    readonly userText: string,
    detail?: string,
    readonly code?: 'auth' | 'missing',
  ) {
    super(detail ?? userText);
  }
}

export function isEnoent(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { code?: string }).code === 'ENOENT';
}
