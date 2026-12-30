import type { SessionMsg, SessionState, Source } from '../protocol.js';
import type { AgentEvent, EventType } from './events.js';

/**
 * 会话状态机。cur 为 undefined 表示这是该会话的第一条事件。
 * hasPendingAsk：该会话在机器人上还有未答的授权卡片（并行工具调用时别的工具结束不应冲掉 asking）。
 */
export function nextState(cur: SessionState | undefined, type: EventType, hasPendingAsk: boolean): SessionState {
  switch (type) {
    case 'start':
      // 恢复 / 压缩也会触发 SessionStart，已有状态时保持不变。
      return cur ?? 'idle';
    case 'prompt':
      return 'working';
    case 'tool':
    case 'tool_done':
      return hasPendingAsk ? (cur ?? 'working') : 'working';
    case 'permission':
      return 'asking';
    case 'wait':
      return cur === 'asking' ? 'asking' : 'waiting';
    case 'stop':
    case 'interrupt':
      return 'idle';
    case 'end':
      return 'ended';
  }
}

export interface Effect {
  /** 会话的短 id。 */
  sid: string;
  /** 状态或名称有变化时要推给机器人的消息。 */
  session?: SessionMsg;
  /** 该会话的待答授权应当取消（用户已在电脑上处理）。 */
  clearAsks: boolean;
  /** 该会话的「等待输入」提示应当收起。 */
  clearInputNotes: boolean;
  /** 要新发的提示。 */
  note?: { kind: 'done' | 'input'; text: string };
}

interface Sess {
  id: string;
  src: Source;
  key: string;
  name: string;
  state: SessionState;
  lastMs: number;
  cwd?: string;
}

/** 已结束的会话在列表里保留多久。 */
export const ENDED_KEEP_MS = 30_000;
/** 多久没有任何事件就认为会话已经不在了（进程被杀时收不到 SessionEnd）。 */
export const STALE_MS: Record<Source, number> = { claude: 12 * 3600_000, codex: 2 * 3600_000 };
export const MAX_SESSIONS = 16;

export class SessionStore {
  private readonly byKey = new Map<string, Sess>();
  private counter = 0;

  private static mapKey(src: Source, key: string): string {
    return `${src}:${key}`;
  }

  private toMsg(s: Sess): SessionMsg {
    return { t: 'session', id: s.id, src: s.src, name: s.name, state: s.state };
  }

  apply(ev: AgentEvent, nowMs: number, hasPendingAsk: (sid: string) => boolean = () => false): Effect {
    const mk = SessionStore.mapKey(ev.src, ev.key);
    let s = this.byKey.get(mk);
    let changed = false;
    if (!s) {
      this.counter += 1;
      s = { id: `s${this.counter}`, src: ev.src, key: ev.key, name: ev.name, state: 'idle', lastMs: nowMs };
      this.byKey.set(mk, s);
      s.state = nextState(undefined, ev.type, false);
      changed = true;
    } else {
      const next = nextState(s.state, ev.type, hasPendingAsk(s.id));
      if (next !== s.state) {
        s.state = next;
        changed = true;
      }
      if (ev.name !== '?' && ev.name !== s.name) {
        s.name = ev.name;
        changed = true;
      }
    }
    s.lastMs = nowMs;
    if (ev.cwd) s.cwd = ev.cwd;

    const effect: Effect = {
      sid: s.id,
      clearAsks: ev.type === 'prompt' || ev.type === 'stop' || ev.type === 'interrupt' || ev.type === 'end',
      clearInputNotes: ev.type !== 'wait' && ev.type !== 'start',
    };
    if (changed) effect.session = this.toMsg(s);
    if (ev.type === 'stop') effect.note = { kind: 'done', text: ev.text || '任务完成' };
    // 已经有授权卡片在显示时，不再为「需要你的授权」这类通知另发提示。
    if (ev.type === 'wait' && s.state === 'waiting') effect.note = { kind: 'input', text: ev.text || '等待你的输入' };
    return effect;
  }

  /** 机器人上答了允许 / 拒绝之后，会话回到工作中。 */
  setState(sid: string, state: SessionState, nowMs: number): SessionMsg | undefined {
    for (const s of this.byKey.values()) {
      if (s.id !== sid) continue;
      s.lastMs = nowMs;
      if (s.state === state) return undefined;
      s.state = state;
      return this.toMsg(s);
    }
    return undefined;
  }

  /** 短 id → 来源（控制通道的快照用）。 */
  srcOf(sid: string): Source | undefined {
    for (const s of this.byKey.values()) if (s.id === sid) return s.src;
    return undefined;
  }

  /** 最近有动静的那个未结束会话的工作目录；maxAgeMs 之内没有就返回 null。 */
  recentCwd(nowMs: number, maxAgeMs: number): string | null {
    let best: Sess | null = null;
    for (const s of this.byKey.values()) {
      if (!s.cwd || s.state === 'ended' || nowMs - s.lastMs > maxAgeMs) continue;
      if (!best || s.lastMs > best.lastMs) best = s;
    }
    return best?.cwd ?? null;
  }

  list(): SessionMsg[] {
    return [...this.byKey.values()].map((s) => this.toMsg(s));
  }

  /**
   * 清理：删掉结束已久的会话；长时间没动静的标为 ended；超出上限时淘汰最久没动的。
   * 返回需要推给机器人的 ended 消息。
   */
  sweep(nowMs: number): SessionMsg[] {
    const out: SessionMsg[] = [];
    for (const [mk, s] of this.byKey) {
      if (s.state === 'ended') {
        if (nowMs - s.lastMs >= ENDED_KEEP_MS) this.byKey.delete(mk);
      } else if (nowMs - s.lastMs >= STALE_MS[s.src]) {
        s.state = 'ended';
        s.lastMs = nowMs;
        out.push(this.toMsg(s));
      }
    }
    const live = [...this.byKey.values()].filter((s) => s.state !== 'ended');
    if (live.length > MAX_SESSIONS) {
      live.sort((a, b) => a.lastMs - b.lastMs);
      for (const s of live.slice(0, live.length - MAX_SESSIONS)) {
        s.state = 'ended';
        s.lastMs = nowMs;
        out.push(this.toMsg(s));
      }
    }
    return out;
  }
}
