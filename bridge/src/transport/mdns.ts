import { spawn, type ChildProcess } from 'node:child_process';

export const MDNS_SERVICE_TYPE = '_stackchan-agent._tcp';

/** mDNS 广播接口。Wi-Fi 阶段（M4）让机器人靠它找到 bridge。 */
export interface MdnsAdvertiser {
  start(port: number): void;
  stop(): void;
}

export class NoopAdvertiser implements MdnsAdvertiser {
  start(): void {}
  stop(): void {}
}

/**
 * 用 macOS 自带的 `dns-sd -R <名字> _stackchan-agent._tcp local <端口>` 注册服务，不引入依赖。
 * `ws.mdns = true` 且 WebSocket 在监听局域网时才启用。本机用 `dns-sd -B` / `-L` 验证过能查到；没有和真机联调过。
 */
export class DnsSdAdvertiser implements MdnsAdvertiser {
  private child?: ChildProcess;

  constructor(private readonly name = 'StackChan Agent') {}

  start(port: number): void {
    if (process.platform !== 'darwin' || this.child) return;
    this.child = spawn('/usr/bin/dns-sd', ['-R', this.name, MDNS_SERVICE_TYPE, 'local', String(port)], { stdio: 'ignore' });
    this.child.on('error', () => {});
    // bridge 异常退出时别留下还在广播的 dns-sd。
    process.once('exit', () => this.child?.kill());
  }

  stop(): void {
    this.child?.kill();
    this.child = undefined;
  }
}
