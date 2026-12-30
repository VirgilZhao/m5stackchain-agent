import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { LineSplitter } from '../protocol.js';
import type { FirmwareSource } from '../ota.js';
import type { PairConn, PairingManager } from '../pairing.js';
import type { Link, LinkHandler, Transport } from './link.js';
import { NoopAdvertiser, type MdnsAdvertiser } from './mdns.js';

const PING_MS = 20_000;
/** 待发数据超过这么多就丢弃新的行（和串口一样：下行音频约 44 KB/s，这相当于积压了约 3 秒）。 */
export const WS_MAX_BACKLOG_BYTES = 128 * 1024;

/** 回环、私有网段、链路本地地址才算局域网。 */
export function isLanAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  let a = addr.toLowerCase();
  if (a.startsWith('::ffff:')) a = a.slice(7);
  if (isIP(a) === 4) {
    const p = a.split('.').map(Number) as [number, number, number, number];
    return (
      p[0] === 127 ||
      p[0] === 10 ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 169 && p[1] === 254)
    );
  }
  if (isIP(a) === 6) return a === '::1' || a.startsWith('fe80:') || a.startsWith('fc') || a.startsWith('fd');
  return false;
}

/** 从握手请求里取配对密钥：`Authorization: Bearer <key>`、`X-StackChan-Key: <key>` 或 `?key=<key>`。 */
export function extractKey(req: Pick<IncomingMessage, 'headers' | 'url'>): string | null {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  const x = req.headers['x-stackchan-key'];
  if (typeof x === 'string' && x) return x.trim();
  try {
    return new URL(req.url ?? '/', 'http://localhost').searchParams.get('key');
  } catch {
    return null;
  }
}

export function keyMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

export interface WsOptions {
  host: string;
  port: number;
  key: string;
  mdns?: MdnsAdvertiser;
  log?: (m: string) => void;
  /** `/pair` 路径上的配对（没有密钥的机器人）。不给就不开放。 */
  pairing?: PairingManager;
  /** 是否在监听局域网；`/pair` 只在这时开放。缺省按 host 判断（回环地址 = 否）。 */
  lan?: boolean;
  /** 无线升级的固件（`GET /fw/<口令>`）。不给就不开放。 */
  firmware?: FirmwareSource;
  /** 判断来源地址是不是局域网；缺省用 isLanAddress（测试用）。 */
  lanCheck?: (addr: string | undefined) => boolean;
}

/** 同一来源、同一原因的握手失败，这么久之内只记一行日志。 */
export const REJECT_LOG_GAP_MS = 60_000;

export function isLoopbackHost(h: string): boolean {
  return h === 'localhost' || h === '::1' || h.startsWith('127.');
}

function pathOf(url: string | undefined): string {
  try {
    return new URL(url ?? '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

/**
 * WebSocket 传输：握手时校验配对密钥，只接受局域网地址。
 * 文本帧是行协议（一帧里可以有一行或多行），音频帧（`{"t":"au"}`，每秒 50 帧）也走文本帧；二进制帧忽略。
 */
export class WsTransport implements Transport {
  private http?: Server;
  private wss?: WebSocketServer;
  private seq = 0;
  private readonly mdns: MdnsAdvertiser;
  private readonly log: (m: string) => void;
  private boundPort = 0;
  private readonly rejectLogged = new Map<string, number>();

  constructor(private readonly opts: WsOptions) {
    this.mdns = opts.mdns ?? new NoopAdvertiser();
    this.log = opts.log ?? (() => {});
  }

  describe(): string {
    return `ws://${this.opts.host}:${this.boundPort || this.opts.port}`;
  }

  /**
   * 握手没成功：记一行日志，带来源地址和原因（不带密钥、不带请求头原文）。
   * 同一来源同一原因一分钟最多一行，免得一直重连的机器人把日志刷满。
   */
  private logReject(addr: string | undefined, reason: string, what = '握手'): void {
    const from = (addr ?? '?').replace(/^::ffff:/i, '');
    const key = `${from}|${what}|${reason}`;
    const now = Date.now();
    const last = this.rejectLogged.get(key);
    if (last !== undefined && now - last < REJECT_LOG_GAP_MS) return;
    if (this.rejectLogged.size > 200) {
      for (const [k, at] of this.rejectLogged) if (now - at >= REJECT_LOG_GAP_MS) this.rejectLogged.delete(k);
      if (this.rejectLogged.size > 200) this.rejectLogged.clear();
    }
    this.rejectLogged.set(key, now);
    this.log(`${what}被拒绝：来自 ${from}，${reason}`);
  }

  /**
   * `GET /fw/<口令>`：机器人来拉固件。和握手一样只接受局域网地址、要配对密钥；
   * 口令不对、过期或用过回 404。日志里不带口令、密钥和请求路径。
   */
  private serveFirmware(req: IncomingMessage, res: ServerResponse, token: string): void {
    const addr = req.socket.remoteAddress;
    const deny = (status: number, why: string): void => {
      this.logReject(addr, `${status} ${why}`, '固件下载');
      res.writeHead(status, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end();
    };
    if (!this.isLan(addr)) return deny(403, '来源不是局域网地址');
    if (!keyMatches(extractKey(req), this.opts.key)) return deny(401, '配对密钥不对或没带');
    if (req.method !== 'GET') return deny(405, '只支持 GET');
    const fw = this.opts.firmware?.take(token);
    if (!fw) return deny(404, '下载口令不对、已过期或已经用过');
    let finished = false;
    res.on('finish', () => {
      finished = true;
      fw.done(true);
    });
    res.on('close', () => {
      if (!finished) fw.done(false);
    });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fw.data.length, Connection: 'close' });
    res.end(fw.data);
  }

  private isLan(addr: string | undefined): boolean {
    return (this.opts.lanCheck ?? isLanAddress)(addr);
  }

  /** 实际监听的端口（配置为 0 时由系统分配，测试用）。 */
  get port(): number {
    return this.boundPort;
  }

  async start(handler: LinkHandler): Promise<void> {
    const http = createServer((req, res) => {
      const m = /^\/fw\/([^/]*)$/.exec(pathOf(req.url));
      if (m && this.opts.firmware) return this.serveFirmware(req, res, m[1]!);
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('WebSocket only\n');
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    this.http = http;
    this.wss = wss;

    // 握手格式不对（例如 Sec-WebSocket-Key 不是 16 字节的 base64）：ws 库默认悄悄回 400。
    // 挂上这个监听后由我们来回 400，并留一行日志。err.message 是库里的固定文字，不含请求内容。
    wss.on('wsClientError', (err, socket, req) => {
      this.logReject(req.socket.remoteAddress, `400 握手格式不对（${err.message}）`);
      socket.on('error', () => {});
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });

    http.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {});
      const reject = (status: string, why: string) => {
        this.logReject(req.socket.remoteAddress, `${status.slice(0, 3)} ${why}`);
        socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      };
      if (!this.isLan(req.socket.remoteAddress)) return reject('403 Forbidden', '来源不是局域网地址');
      const path = pathOf(req.url);
      if (path === '/pair') {
        // 配对入口：不要密钥，但只在监听局域网时开放，并按来源地址限速。
        const pairing = this.opts.pairing;
        const lan = this.opts.lan ?? !isLoopbackHost(this.opts.host);
        if (!pairing || !lan) return reject('403 Forbidden', '配对入口没有开放（只监听本机，或没有开启配对）');
        const addr = (req.socket.remoteAddress ?? '').replace(/^::ffff:/i, '');
        if (!pairing.allowAttempt(addr)) return reject('429 Too Many Requests', '配对请求太频繁');
        if (pairing.busy) return reject('409 Conflict', '已经有一个配对请求在等确认');
        wss.handleUpgrade(req, socket, head, (ws) => this.acceptPair(ws, pairing, addr));
        return;
      }
      if (!keyMatches(extractKey(req), this.opts.key)) return reject('401 Unauthorized', '配对密钥不对或没带');
      wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, handler));
    });

    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(this.opts.port, this.opts.host, () => resolve());
    });
    const addr = http.address();
    this.boundPort = addr && typeof addr === 'object' ? addr.port : this.opts.port;
    this.mdns.start(this.boundPort);
  }

  private accept(ws: WebSocket, handler: LinkHandler): void {
    this.seq += 1;
    const splitter = new LineSplitter();
    let alive = true;
    const link: Link = {
      id: `ws#${this.seq}`,
      kind: 'ws',
      send: (line) => {
        if (ws.readyState !== ws.OPEN) return false;
        // 机器人那头收不动了（Wi-Fi 差或卡住）：别让待发数据无限堆积。
        if (ws.bufferedAmount > WS_MAX_BACKLOG_BYTES) return false;
        ws.send(line);
        return true;
      },
      close: () => ws.close(),
    };
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, PING_MS);
    ping.unref?.();
    ws.on('pong', () => (alive = true));
    ws.on('error', () => {});
    ws.on('message', (data, isBinary) => {
      alive = true;
      if (isBinary) return;
      const text = Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8');
      for (const line of splitter.push(text.endsWith('\n') ? text : text + '\n')) handler.onLine(link, line);
    });
    ws.on('close', () => {
      clearInterval(ping);
      handler.onClose(link);
    });
    handler.onOpen(link);
  }

  /** `/pair` 上的连接：不是机器人的正式连接，不交给上层，只收 `pair` 消息。 */
  private acceptPair(ws: WebSocket, pairing: PairingManager, addr: string): void {
    const splitter = new LineSplitter();
    const conn: PairConn = {
      send: (line) => {
        if (ws.readyState === ws.OPEN) ws.send(line);
      },
      close: () => ws.close(),
    };
    // 连上之后一直不发 pair 的，不让它占着连接。
    const idle = setTimeout(() => ws.terminate(), 10_000);
    idle.unref?.();
    ws.on('error', () => {});
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const text = Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8');
      for (const line of splitter.push(text.endsWith('\n') ? text : text + '\n')) {
        if (pairing.onLine(conn, addr, line)) clearTimeout(idle);
      }
    });
    ws.on('close', () => {
      clearTimeout(idle);
      pairing.onClose(conn);
    });
  }

  async stop(): Promise<void> {
    this.mdns.stop();
    for (const c of this.wss?.clients ?? []) c.terminate();
    this.wss?.close();
    await new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()));
  }
}
