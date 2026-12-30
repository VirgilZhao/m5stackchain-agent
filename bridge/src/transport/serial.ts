import { execFile } from 'node:child_process';
import { constants, readdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';
import { LineSplitter } from '../protocol.js';
import type { Link, LinkHandler, Transport } from './link.js';

export interface SerialPort {
  readable: Readable;
  writable: Writable;
  close(): void;
}
export type SerialOpener = (path: string, baud: number) => Promise<SerialPort>;

function stty(path: string, baud: number): Promise<void> {
  // macOS / BSD 用 -f，Linux 用 -F。raw：8 位、无回显、无行编辑；clocal：忽略调制解调器状态线。
  const flag = process.platform === 'linux' ? '-F' : '-f';
  return new Promise((resolve, reject) => {
    execFile('stty', [flag, path, String(baud), 'raw', '-echo', 'clocal'], { timeout: 3000 }, (err) =>
      err ? reject(new Error('stty failed')) : resolve(),
    );
  });
}

/**
 * 默认打开方式：不依赖原生模块，直接打开设备文件，用系统的 stty 设波特率和 raw 模式
 * （stty 的设置在设备被关闭后会复位，所以要在持有文件描述符期间设置）。
 */
export const openSerialDevice: SerialOpener = async (path, baud) => {
  const fh = await open(path, constants.O_RDWR | constants.O_NOCTTY);
  try {
    await stty(path, baud);
  } catch (e) {
    await fh.close().catch(() => {});
    throw e;
  }
  const readable = fh.createReadStream({ autoClose: false, highWaterMark: 4096 });
  const writable = fh.createWriteStream({ autoClose: false });
  return {
    readable,
    writable,
    close: () => {
      readable.destroy();
      writable.destroy();
      void fh.close().catch(() => {});
    },
  };
};

export const SERIAL_RETRY_MS = 3000;
/** `serial.path` 取这个值时自动找设备。 */
export const SERIAL_AUTO = 'auto';

/** 列出可能是机器人的串口设备（CoreS3 的原生 USB 在 macOS 上是 /dev/cu.usbmodem*）。 */
export function findUsbSerial(dir = '/dev'): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => n.startsWith('cu.usbmodem'))
      .sort()
      .map((n) => `${dir}/${n}`);
  } catch {
    return [];
  }
}
/** 待发数据超过这么多就丢弃新的行（下行音频约 44 KB/s，这相当于积压了约 3 秒）。 */
export const SERIAL_MAX_BACKLOG_BYTES = 128 * 1024;

/**
 * 串口传输：打不开或断开后每隔几秒重试，所以机器人随时插拔都行。
 * 每次打开成功都是一次新的「连接建立」，上层会重发全部状态。
 */
export class SerialTransport implements Transport {
  private handler?: LinkHandler;
  private port?: SerialPort;
  private link?: Link;
  private retry?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private seq = 0;
  /** 自动模式下当前（或上一次）用的设备。 */
  private current: string | null = null;
  private waitingLogged = false;

  constructor(
    /** 设备路径；`auto` 表示每次（重）连时自动找 /dev/cu.usbmodem*。 */
    private readonly path: string,
    private readonly baud: number = 115200,
    private readonly opener: SerialOpener = openSerialDevice,
    private readonly retryMs: number = SERIAL_RETRY_MS,
    private readonly log: (m: string) => void = () => {},
    private readonly finder: () => string[] = findUsbSerial,
  ) {}

  describe(): string {
    if (this.path !== SERIAL_AUTO) return `serial ${this.path} @${this.baud}`;
    return `serial auto（${this.port && this.current ? this.current : '还没找到设备'}） @${this.baud}`;
  }

  async start(handler: LinkHandler): Promise<void> {
    this.handler = handler;
    this.stopped = false;
    await this.tryOpen(true);
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    this.retry = setTimeout(() => void this.tryOpen(false), this.retryMs);
    this.retry.unref?.();
  }

  private async tryOpen(first: boolean): Promise<void> {
    if (this.stopped || this.port) return;
    let path = this.path;
    if (path === SERIAL_AUTO) {
      const found = this.finder();
      if (found.length === 0) {
        // 机器人没插：等着，插上后下一次重试就能连上。
        if (!this.waitingLogged) this.log('没有找到 /dev/cu.usbmodem* 设备，等机器人插上（持续重试）');
        this.waitingLogged = true;
        this.scheduleRetry();
        return;
      }
      path = found[0]!;
      if (found.length > 1 && path !== this.current) this.log(`找到 ${found.length} 个串口设备，用第一个 ${path}；要用别的请在 config.json 里写明 serial.path`);
    }
    let port: SerialPort;
    try {
      port = await this.opener(path, this.baud);
    } catch (e) {
      if (first || (this.path === SERIAL_AUTO && path !== this.current)) this.log(`串口 ${path} 打不开（${e instanceof Error ? e.message : 'error'}），将持续重试`);
      this.current = path;
      this.scheduleRetry();
      return;
    }
    if (this.path === SERIAL_AUTO) this.log(`自动选用串口 ${path}`);
    this.current = path;
    this.waitingLogged = false;
    if (this.stopped) {
      port.close();
      return;
    }
    this.port = port;
    this.seq += 1;
    const splitter = new LineSplitter();
    const link: Link = {
      id: `serial#${this.seq}`,
      kind: 'serial',
      send: (line) => {
        if (this.port !== port || port.writable.destroyed) return false;
        // 机器人不读了（卡死或正在重启）：别让待发数据无限堆积。
        if (port.writable.writableLength > SERIAL_MAX_BACKLOG_BYTES) return false;
        port.writable.write(line);
        return true;
      },
      close: () => this.drop(port),
    };
    this.link = link;
    port.readable.on('data', (chunk: Buffer | string) => {
      for (const line of splitter.push(chunk)) this.handler?.onLine(link, line);
    });
    const onGone = () => this.drop(port);
    port.readable.on('end', onGone);
    port.readable.on('close', onGone);
    port.readable.on('error', onGone);
    port.writable.on('error', onGone);
    this.handler?.onOpen(link);
  }

  private drop(port: SerialPort): void {
    if (this.port !== port) return;
    const link = this.link;
    this.port = undefined;
    this.link = undefined;
    port.close();
    if (link) this.handler?.onClose(link);
    this.scheduleRetry();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retry);
    if (this.port) this.drop(this.port);
  }
}
