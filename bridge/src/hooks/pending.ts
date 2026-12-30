import type { AskMsg, Choice } from '../protocol.js';

export type FallbackReason =
  | 'timeout' // 超时没人应答
  | 'pc' // 机器人上选了「回电脑」
  | 'offline' // 机器人不在线 / 中途断开
  | 'cancelled' // 用户已在电脑上处理，或 hook 进程已退出
  | 'disabled' // 远程批准被关闭，或该工具不支持远程应答
  | 'not-allowed'; // 机器人答了「允许」但该工具不在白名单

export type Outcome = { decision: 'allow' } | { decision: 'deny' } | { decision: 'fallback'; reason: FallbackReason };

interface Pending {
  msg: AskMsg;
  deadlineMs: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (o: Outcome) => void;
}

export interface AskInput {
  sid: string;
  title: string;
  body: string;
  ttlSec: number;
  /** 允许的应答；缺省三种都可以。 */
  opts?: Choice[];
}

/**
 * 待答队列：每个授权请求一项，带超时。
 * 任何一种结束方式（应答、超时、取消）都只会 resolve 一次；除了机器人应答以外的结束都会回调 onGone，
 * 由上层给机器人发 `cancel`。
 */
export class PendingQueue {
  private readonly items = new Map<string, Pending>();
  private counter = 0;

  constructor(
    private readonly onGone: (id: string, reason: FallbackReason) => void = () => {},
    private readonly now: () => number = Date.now,
  ) {}

  add(input: AskInput): { msg: AskMsg; done: Promise<Outcome> } {
    this.counter += 1;
    const id = `q${this.counter}`;
    const msg: AskMsg = { t: 'ask', id, sid: input.sid, kind: 'permission', title: input.title, body: input.body, ttl: input.ttlSec };
    if (input.opts) msg.opts = input.opts;
    let resolve!: (o: Outcome) => void;
    const done = new Promise<Outcome>((r) => (resolve = r));
    const timer = setTimeout(() => this.finish(id, { decision: 'fallback', reason: 'timeout' }, true), input.ttlSec * 1000);
    this.items.set(id, { msg, deadlineMs: this.now() + input.ttlSec * 1000, timer, resolve });
    return { msg, done };
  }

  private finish(id: string, outcome: Outcome, notify: boolean): boolean {
    const p = this.items.get(id);
    if (!p) return false;
    this.items.delete(id);
    clearTimeout(p.timer);
    p.resolve(outcome);
    if (notify && outcome.decision === 'fallback') this.onGone(id, outcome.reason);
    return true;
  }

  /** 机器人的应答。未知 id（已超时或已取消）返回 false。 */
  answer(id: string, choice: Choice): boolean {
    const p = this.items.get(id);
    if (!p) return false;
    if (choice === 'pc') return this.finish(id, { decision: 'fallback', reason: 'pc' }, false);
    if (p.msg.opts && !p.msg.opts.includes(choice)) {
      return this.finish(id, { decision: 'fallback', reason: 'not-allowed' }, false);
    }
    return this.finish(id, { decision: choice }, false);
  }

  cancel(id: string, reason: FallbackReason = 'cancelled'): boolean {
    return this.finish(id, { decision: 'fallback', reason }, true);
  }

  cancelSession(sid: string, reason: FallbackReason = 'cancelled'): void {
    for (const [id, p] of [...this.items]) if (p.msg.sid === sid) this.cancel(id, reason);
  }

  cancelAll(reason: FallbackReason): void {
    for (const id of [...this.items.keys()]) this.cancel(id, reason);
  }

  hasSession(sid: string): boolean {
    for (const p of this.items.values()) if (p.msg.sid === sid) return true;
    return false;
  }

  get size(): number {
    return this.items.size;
  }

  /** 当前待答项及其到期时刻（控制通道的快照用）。 */
  list(): { msg: AskMsg; deadlineMs: number }[] {
    return [...this.items.values()].map((p) => ({ msg: p.msg, deadlineMs: p.deadlineMs }));
  }

  /** 该项允许这个应答吗（未知 id 返回 null）。 */
  allows(id: string, choice: Choice): boolean | null {
    const p = this.items.get(id);
    if (!p) return null;
    return choice === 'pc' || !p.msg.opts || p.msg.opts.includes(choice);
  }

  /** 当前待答项，ttl 为剩余秒数（连接建立后重发用）。 */
  snapshot(): AskMsg[] {
    const now = this.now();
    return [...this.items.values()].map((p) => ({ ...p.msg, ttl: Math.max(1, Math.ceil((p.deadlineMs - now) / 1000)) }));
  }
}
