/** 一条到机器人的连接（串口或一个 WebSocket 客户端）。 */
export interface Link {
  readonly id: string;
  readonly kind: 'serial' | 'ws';
  /** 发送一行（已带结尾 `\n`）。连接不可写时返回 false。 */
  send(line: string): boolean;
  close(): void;
}

export interface LinkHandler {
  onOpen(link: Link): void;
  onLine(link: Link, line: string): void;
  onClose(link: Link): void;
}

export interface Transport {
  start(handler: LinkHandler): Promise<void>;
  stop(): Promise<void>;
  describe(): string;
}
