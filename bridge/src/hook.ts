#!/usr/bin/env node
/**
 * stackchan-hook：把 hook 事件转发给 bridge 的本地 socket。
 *
 *   stackchan-hook [claude]        Claude Code hook，事件 JSON 从 stdin 读
 *   stackchan-hook codex           Codex hook，事件 JSON 从 stdin 读
 *   stackchan-hook codex-notify …  Codex notify，负载 JSON 是最后一个参数
 *   stackchan-hook voice           项目模式语音子进程的 PreToolUse hook（写操作先问人），事件 JSON 从 stdin 读
 *
 * 原则：永远以 0 退出，除决策 JSON 外不向 stdout 写任何东西。
 * bridge 没在运行、超时、出任何错，都等同于「没有这个 hook」，CLI 照常走自己的流程。
 * 为了启动快，这个文件只依赖 Node 内置模块。
 */
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 等 bridge 回复的硬上限；正常情况下 bridge 会在自己的 ttl（默认 30 秒）到时回复。 */
const HARD_TIMEOUT_MS = Number(process.env.STACKCHAN_HOOK_MAX_WAIT_MS) || 310_000;
const STDIN_TIMEOUT_MS = 3_000;

function done(): never {
  process.exit(0);
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    const timer = setTimeout(() => resolve(data), STDIN_TIMEOUT_MS);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c: string) => (data += c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on('error', () => resolve(data));
  });
}

async function main(): Promise<void> {
  const mode = process.argv[2] ?? 'claude';
  let request: unknown;
  let expectReply = false;
  try {
    if (mode === 'codex-notify') {
      request = { kind: 'codex-notify', payload: JSON.parse(process.argv[process.argv.length - 1] ?? '') };
    } else {
      const event = JSON.parse(await readStdin()) as { hook_event_name?: unknown };
      if (mode === 'voice') {
        // 令牌由 bridge 在启动语音子进程时放进环境变量，用来对上是哪一轮语音。
        request = { kind: 'voice-perm', token: process.env.STACKCHAN_VOICE_TOKEN ?? '', event };
        expectReply = true;
      } else {
        request = { kind: 'hook', agent: mode === 'codex' ? 'codex' : 'claude', event };
        expectReply = event?.hook_event_name === 'PermissionRequest';
      }
    }
  } catch {
    done();
  }

  const home = process.env.STACKCHAN_AGENT_HOME || join(homedir(), '.stackchan-agent');
  const sock = connect(join(home, 'bridge.sock'));
  const hard = setTimeout(done, HARD_TIMEOUT_MS);
  hard.unref();
  sock.setEncoding('utf8');
  sock.on('error', done);
  sock.on('connect', () => {
    sock.write(JSON.stringify(request) + '\n', () => {
      if (!expectReply) sock.end();
    });
  });
  let buf = '';
  sock.on('data', (c: string) => (buf += c));
  sock.on('close', () => {
    if (expectReply) {
      try {
        const reply = JSON.parse(buf.split('\n')[0] ?? '') as { stdout?: unknown };
        if (typeof reply.stdout === 'string' && reply.stdout) process.stdout.write(reply.stdout + '\n');
      } catch {
        // 没有回复：不输出任何决策
      }
    }
    done();
  });
}

void main().catch(done);
