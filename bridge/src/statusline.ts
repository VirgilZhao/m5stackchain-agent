#!/usr/bin/env node
/**
 * stackchan-statusline：Claude Code 状态栏命令的「包裹器」。
 *
 * Claude Code 每次刷新状态栏都会把会话数据（JSON）写到状态栏命令的 stdin，其中订阅用户有
 * `rate_limits.five_hour` / `seven_day` 的 `used_percentage` 和 `resets_at`
 * （https://code.claude.com/docs/en/statusline ，2026-12-29 核对）。
 * 这个命令把这两个窗口转给 bridge，同时把同一份 stdin 原样交给用户原来的状态栏命令，
 * 原命令的 stdout / stderr / 退出码原样透传。
 *
 * 原命令的来源，按优先级：
 *   1. 命令行 `--cmd '<命令>'`
 *   2. 环境变量 STACKCHAN_STATUSLINE_CMD
 *   3. `~/.stackchan-agent/config.json` 里的 `statuslineCommand`
 * 都没有时不输出任何东西（状态栏为空）。
 *
 * 原则：bridge 不在线、输入不是 JSON、转发出任何错，都不影响原状态栏。转发最多等 200 毫秒，
 * 而且和原命令并行，不串在它前面。为了启动快，这个文件只依赖 Node 内置模块。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const FORWARD_TIMEOUT_MS = 200;
const home = process.env.STACKCHAN_AGENT_HOME || join(homedir(), '.stackchan-agent');

function wrappedCommand(): string | null {
  const i = process.argv.indexOf('--cmd');
  const fromArg = i >= 0 ? process.argv[i + 1] : undefined;
  if (fromArg) return fromArg;
  if (process.env.STACKCHAN_STATUSLINE_CMD) return process.env.STACKCHAN_STATUSLINE_CMD;
  try {
    const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { statuslineCommand?: unknown };
    return typeof cfg.statuslineCommand === 'string' && cfg.statuslineCommand ? cfg.statuslineCommand : null;
  } catch {
    return null;
  }
}

/** 只挑出要用的两个窗口的两个字段，其余会话数据不离开这个进程。 */
function pickRateLimits(text: string): Record<string, unknown> | null {
  try {
    const rl = (JSON.parse(text) as { rate_limits?: Record<string, unknown> }).rate_limits;
    if (!rl || typeof rl !== 'object') return null;
    const out: Record<string, unknown> = {};
    for (const key of ['five_hour', 'seven_day']) {
      const w = rl[key] as { used_percentage?: unknown; resets_at?: unknown } | undefined;
      if (w && typeof w === 'object' && typeof w.used_percentage === 'number') {
        out[key] = { used_percentage: w.used_percentage, resets_at: w.resets_at };
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

function forward(text: string): Promise<void> {
  return new Promise((resolve) => {
    const rl = pickRateLimits(text);
    if (!rl) return resolve();
    let settled = false;
    const sock = connect(join(home, 'bridge.sock'));
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve();
    };
    const timer = setTimeout(finish, FORWARD_TIMEOUT_MS);
    sock.on('error', finish);
    sock.on('close', finish);
    sock.on('connect', () => sock.end(JSON.stringify({ kind: 'statusline', rate_limits: rl }) + '\n'));
  });
}

function main(): void {
  const cmd = wrappedCommand();
  let child: ChildProcess | undefined;
  let childExit: Promise<number> = Promise.resolve(0);
  if (cmd) {
    child = spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'inherit', 'inherit'] });
    const c = child;
    childExit = new Promise((resolve) => {
      c.on('error', () => resolve(127));
      c.on('close', (code) => resolve(code ?? 1));
    });
    c.stdin?.on('error', () => {}); // 原命令不读 stdin 也没关系
  }
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(sig, () => {
      child?.kill(sig);
      process.exit(1);
    });
  }

  const chunks: Buffer[] = [];
  const onEnd = (): void => {
    child?.stdin?.end();
    const forwarded = forward(Buffer.concat(chunks).toString('utf8')).catch(() => {});
    void Promise.all([childExit, forwarded]).then(([code]) => process.exit(code));
  };
  if (process.stdin.isTTY) return onEnd();
  process.stdin.on('data', (c: Buffer) => {
    chunks.push(c);
    child?.stdin?.write(c);
  });
  process.stdin.on('end', onEnd);
  process.stdin.on('error', onEnd);
}

main();
