import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import type { Bridge } from '../bridge.js';
import type { CtlHub } from '../ctl.js';
import { normalizeCodexNotify, normalizeHookEvent, permissionDecisionJson, preToolUseDecisionJson } from './events.js';

/** hook 事件里可能带整个文件内容，上限放宽到 4 MB；超过就丢弃。 */
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

/**
 * `stackchan-hook` 发来的一行请求：
 *   {"kind":"hook","agent":"claude"|"codex","event":{…hook 的 stdin 原文…}}
 *   {"kind":"codex-notify","payload":{…}}
 *   {"kind":"statusline","rate_limits":{…}}   stackchan-statusline 转来的 Claude 额度
 *   {"kind":"status"}
 *   {"kind":"voice-perm","token":"…","event":{…PreToolUse 的 stdin 原文…}}   项目模式语音的写操作请求授权
 *   {"kind":"ctl","op":…}   控制通道，连接保持打开，见 src/ctl.ts 和 README「控制协议」
 * 只有 PermissionRequest 和 status 有回复（一行 JSON）：
 *   {"stdout":"…要原样写到 hook stdout 的决策 JSON…"}  或  {}（不输出任何决策）
 */
export type HookRequest =
  | { kind: 'hook'; agent: 'claude' | 'codex'; event: unknown }
  | { kind: 'codex-notify'; payload: unknown }
  | { kind: 'statusline'; rate_limits: unknown }
  | { kind: 'status' };

export interface HookReply {
  stdout?: string;
}

/** 处理一条请求。返回 reply（需要回复时）和 cancel（客户端提前断开时调用）。 */
export interface ServerOptions {
  /** status 回复里附带的额外信息。 */
  extraStatus?: () => unknown;
  /** 收到状态栏转来的 `rate_limits` 时调用。 */
  onStatusline?: (rateLimits: unknown) => void;
  /** 控制通道（`kind:"ctl"`）。不给就不支持。 */
  ctl?: CtlHub;
  /** 项目模式语音的写操作请求授权（`kind:"voice-perm"`）。不给就一律不回复（子进程自己拒绝）。 */
  voicePermission?: (token: string, event: unknown) => { done: Promise<{ allow: boolean; reason: string }>; cancel: () => void };
}

export function handleRequest(bridge: Bridge, req: unknown, opts: ServerOptions = {}): { reply?: Promise<unknown>; cancel?: () => void } {
  if (!req || typeof req !== 'object') return {};
  const r = req as Record<string, unknown>;
  if (r.kind === 'status') {
    return { reply: Promise.resolve({ ...bridge.status(), ...((opts.extraStatus?.() ?? {}) as object) }) };
  }
  if (r.kind === 'statusline') {
    opts.onStatusline?.(r.rate_limits);
    return {};
  }
  if (r.kind === 'codex-notify') {
    const ev = normalizeCodexNotify(r.payload);
    if (ev) bridge.handleEvent(ev);
    return {};
  }
  if (r.kind === 'voice-perm') {
    if (!opts.voicePermission) return { reply: Promise.resolve({}) };
    const { done, cancel } = opts.voicePermission(typeof r.token === 'string' ? r.token : '', r.event);
    return { reply: done.then((d): HookReply => ({ stdout: preToolUseDecisionJson(d.allow ? 'allow' : 'deny', d.reason) })), cancel };
  }
  if (r.kind === 'hook') {
    const ev = normalizeHookEvent(r.agent === 'codex' ? 'codex' : 'claude', r.event);
    if (!ev) return {};
    if (ev.type !== 'permission') {
      bridge.handleEvent(ev);
      return {};
    }
    const { done, cancel } = bridge.requestPermission(ev);
    const reply = done.then((o): HookReply => (o.decision === 'fallback' ? {} : { stdout: permissionDecisionJson(o.decision) }));
    return { reply, cancel };
  }
  return {};
}

/** 控制通道的一行请求上限（远小于 hook 事件）。 */
const MAX_CTL_LINE_BYTES = 64 * 1024;

/**
 * 控制连接：第一行是 `kind:"ctl"` 的连接不会在一条请求后关闭，可以连续发命令；
 * `subscribe` 之后 bridge 还会主动推快照。客户端断开即结束。
 */
function ctlConnection(hub: CtlHub, sock: Socket, first: Record<string, unknown>, rest: string): void {
  let buf = '';
  let unsubscribe: (() => void) | undefined;
  const send = (line: string): void => {
    if (!sock.destroyed && sock.writable) sock.write(line);
  };
  const handle = (req: unknown): void => {
    if (!req || typeof req !== 'object' || (req as { kind?: unknown }).kind !== 'ctl') {
      send(JSON.stringify({ t: 'err', op: '', msg: '这条连接只接受 kind:"ctl" 的请求' }) + '\n');
      return;
    }
    const r = req as Record<string, unknown>;
    if (r.op === 'subscribe') {
      // 重复订阅：再回一条当前快照即可。
      if (unsubscribe) send(JSON.stringify(hub.snapshot()) + '\n');
      else unsubscribe = hub.subscribe(send);
      return;
    }
    const out = hub.run(r);
    if (out instanceof Promise) void out.then((o) => send(JSON.stringify(o) + '\n'));
    else send(JSON.stringify(out) + '\n');
  };
  const feed = (chunk: string): void => {
    buf += chunk;
    for (;;) {
      const i = buf.indexOf('\n');
      if (i < 0) break;
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let req: unknown;
      try {
        req = JSON.parse(line);
      } catch {
        send(JSON.stringify({ t: 'err', op: '', msg: '不是合法的 JSON' }) + '\n');
        continue;
      }
      handle(req);
    }
    if (buf.length > MAX_CTL_LINE_BYTES) sock.destroy();
  };
  sock.on('data', feed);
  sock.on('close', () => unsubscribe?.());
  handle(first);
  if (rest) feed(rest);
}

function onConnection(bridge: Bridge, sock: Socket, opts: ServerOptions): void {
  let buf = '';
  let handled = false;
  let cancel: (() => void) | undefined;
  let replied = false;
  sock.setEncoding('utf8');
  sock.on('error', () => {});
  const onData = (chunk: string): void => {
    if (handled) return;
    buf += chunk;
    if (buf.length > MAX_REQUEST_BYTES) {
      sock.destroy();
      return;
    }
    const i = buf.indexOf('\n');
    if (i < 0) return;
    handled = true;
    let req: unknown;
    try {
      req = JSON.parse(buf.slice(0, i));
    } catch {
      sock.end();
      return;
    }
    const rest = buf.slice(i + 1);
    buf = '';
    if (req && typeof req === 'object' && (req as { kind?: unknown }).kind === 'ctl') {
      if (!opts.ctl) {
        sock.end(JSON.stringify({ t: 'err', op: '', msg: '控制通道没有开启' }) + '\n');
        return;
      }
      sock.off('data', onData);
      ctlConnection(opts.ctl, sock, req as Record<string, unknown>, rest);
      return;
    }
    const res = handleRequest(bridge, req, opts);
    cancel = res.cancel;
    if (!res.reply) {
      sock.end();
      return;
    }
    res.reply.then(
      (reply) => {
        replied = true;
        if (!sock.destroyed) sock.end(JSON.stringify(reply) + '\n');
      },
      () => sock.destroy(),
    );
  };
  sock.on('data', onData);
  // hook 进程在拿到回复前退出（被 CLI 杀掉、或用户已在电脑上处理）：取消对应的授权卡片。
  sock.on('close', () => {
    if (!replied) cancel?.();
  });
}

function isSocketAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = connect(path);
    c.once('connect', () => {
      c.destroy();
      resolve(true);
    });
    c.once('error', () => resolve(false));
  });
}

/** 监听 Unix socket（权限 0600）。已有另一个 bridge 在监听时抛错；残留的 socket 文件会被清掉。 */
export async function startHookServer(bridge: Bridge, path: string, opts: ServerOptions = {}): Promise<Server> {
  if (existsSync(path)) {
    if (await isSocketAlive(path)) throw new Error(`已有 bridge 在运行（${path}）`);
    unlinkSync(path);
  }
  const server = createServer((sock) => onConnection(bridge, sock, opts));
  const oldMask = process.umask(0o177); // 创建时即为 0600，不留窗口期
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve());
    });
  } finally {
    process.umask(oldMask);
  }
  chmodSync(path, 0o600);
  return server;
}
