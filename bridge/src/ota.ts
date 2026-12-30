/**
 * 无线升级固件：bridge 读固件文件，发一次性的下载口令给机器人，机器人经 Wi-Fi 用 HTTP 来拉
 * （`GET /fw/<口令>`，在 WebSocket 的那个端口上，见 transport/ws.ts）。
 *
 * 口令和配对密钥都不进日志。
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { OtaReportMsg, OtaStartMsg } from './protocol.js';

/** 从开始到机器人重新上线的总时限。 */
export const OTA_TIMEOUT_MS = 5 * 60_000;
/** 下载口令的有效期。 */
export const OTA_TOKEN_TTL_MS = 10 * 60_000;
/** 固件文件的大小上限（CoreS3 的应用分区远小于这个数；真正的上限由机器人判断，回 `size`）。 */
export const OTA_MAX_BYTES = 16 * 1024 * 1024;
/** 机器人报 done 之后过了这么久还能收到它的 hello，就算它已经重启回来了。 */
const BACK_ONLINE_AFTER_MS = 10_000;

/** 机器人回报的失败原因，以及 bridge 自己判定的两种：timeout（超时）、send（没发出去）。 */
export const OTA_WHY_TEXT: Record<string, string> = {
  busy: '机器人正忙（有授权卡片、在对话或已经在升级）',
  battery: '电量太低',
  nowifi: '机器人没有连上 Wi-Fi',
  size: '固件大小不对（放不进分区，或和收到的不一样）',
  http: '下载失败（连不上这台电脑，或被拒绝）',
  write: '写入闪存失败',
  sha: '校验没通过（下载的内容和原文件不一致）',
  timeout: '超时：5 分钟内没有完成',
};

export interface OtaLast {
  /** 第几次升级（bridge 启动后从 1 数起），和 `ota` 命令回复里的 id 对应。 */
  id: number;
  ok: boolean;
  why: string | null;
  /** 升级前、后的固件版本。 */
  from: string | null;
  to: string | null;
  /** 结束时刻，Unix 秒。 */
  at: number;
}

/** 快照里的 `ota` 段。 */
export interface CtlOta {
  state: 'idle' | 'downloading' | 'rebooting';
  /** 进行中的那次升级的 id 和进度；空闲时为 null。 */
  id: number | null;
  pct: number | null;
  last: OtaLast | null;
}

export type OtaStartResult = { ok: true; id: number; size: number; sha256: string; host: string; port: number; from: string | null } | { ok: false; msg: string };

/** 给 HTTP 服务用：按口令取固件。 */
export interface FirmwareSource {
  /** 口令对且没过期：返回固件，口令随即作废（只能下载一次）。否则返回 null。 */
  take(token: string): { data: Buffer; done: (ok: boolean) => void } | null;
}

export interface OtaDeps {
  /** 当前在线的那条连接（USB 优先）；没有为 null。 */
  link: () => { id: string; kind: 'serial' | 'ws'; fw: string | null } | null;
  send: (linkId: string, msg: OtaStartMsg) => boolean;
  /** 有没有待答的授权。 */
  pendingAsks: () => number;
  voiceBusy: () => boolean;
  /** WebSocket 的监听情况，以及要告诉机器人的本机地址。 */
  net: () => { enabled: boolean; lan: boolean; host: string | null; port: number };
  now?: () => number;
  log?: (m: string) => void;
  onChange?: () => void;
  timeoutMs?: number;
  tokenTtlMs?: number;
}

interface Job {
  id: number;
  phase: 'downloading' | 'rebooting';
  pct: number;
  from: string | null;
  doneAtMs: number;
  timer: ReturnType<typeof setTimeout>;
}

const fail = (msg: string): OtaStartResult => ({ ok: false, msg });

export class OtaManager implements FirmwareSource {
  private job: Job | null = null;
  private token: { value: string; data: Buffer; expiresMs: number } | null = null;
  private last: OtaLast | null = null;
  private counter = 0;
  private readonly now: () => number;
  private readonly log: (m: string) => void;

  constructor(private readonly d: OtaDeps) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? (() => {});
  }

  /** 开始一次升级。`path` 是固件文件的绝对路径（由 bridge 进程来读）。 */
  start(path: unknown): OtaStartResult {
    if (typeof path !== 'string' || !isAbsolute(path)) return fail('path 要是固件文件的绝对路径');
    if (this.job) return fail('已经有一个升级在进行');
    const net = this.d.net();
    if (!net.enabled) return fail('WebSocket 没有开启（ws.enabled），机器人没法来下载固件');
    if (!net.lan) return fail('WebSocket 现在只监听本机，机器人没法经 Wi-Fi 来下载固件。先运行 stackchan-agent wifi-setup --enable-lan 并重启 bridge');
    if (!net.host) return fail('没找到本机的局域网地址');
    const link = this.d.link();
    if (!link) return fail('机器人不在线');
    if (this.d.pendingAsks() > 0) return fail('有授权在等应答，先处理完再升级');
    if (this.d.voiceBusy()) return fail('语音对话进行中，结束后再升级');

    let data: Buffer;
    try {
      const st = statSync(path);
      if (!st.isFile()) return fail('这个路径不是文件');
      if (st.size === 0) return fail('固件文件是空的');
      if (st.size > OTA_MAX_BYTES) return fail(`固件文件太大（超过 ${OTA_MAX_BYTES / 1024 / 1024} MB）`);
      data = readFileSync(path);
    } catch {
      return fail('读不了这个固件文件（不存在，或 bridge 进程没有权限读它）');
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    const token = randomBytes(24).toString('hex');
    const msg: OtaStartMsg = { t: 'ota', op: 'start', host: net.host, port: net.port, path: `/fw/${token}`, size: data.length, sha256 };
    if (!this.d.send(link.id, msg)) return fail('没能把升级命令发给机器人');

    this.counter += 1;
    const id = this.counter;
    this.token = { value: token, data, expiresMs: this.now() + (this.d.tokenTtlMs ?? OTA_TOKEN_TTL_MS) };
    const timer = setTimeout(() => this.finish(false, 'timeout', null), this.d.timeoutMs ?? OTA_TIMEOUT_MS);
    timer.unref?.();
    this.job = { id, phase: 'downloading', pct: 0, from: link.fw, doneAtMs: 0, timer };
    this.log(`升级 #${id} 开始：${data.length} 字节，sha256 ${sha256.slice(0, 12)}…，经 ${link.id} 通知机器人（当前固件 ${link.fw ?? '未知'}）`);
    this.d.onChange?.();
    return { ok: true, id, size: data.length, sha256, host: net.host, port: net.port, from: link.fw };
  }

  take(token: string): { data: Buffer; done: (ok: boolean) => void } | null {
    const t = this.token;
    if (!t || !token || token !== t.value) return null;
    // 用过或过期都作废。
    this.token = null;
    if (this.now() >= t.expiresMs) return null;
    const id = this.job?.id;
    this.log(`升级 #${id ?? '?'}：机器人开始下载固件`);
    return { data: t.data, done: (ok) => this.log(`升级 #${id ?? '?'}：固件${ok ? '已发完' : '没发完，连接断了'}`) };
  }

  /** 机器人发来的 `ota` 消息。 */
  onReport(msg: OtaReportMsg): void {
    const job = this.job;
    if (!job) return;
    if (msg.op === 'prog') {
      if (job.phase !== 'downloading' || msg.pct === job.pct) return;
      job.pct = msg.pct;
      this.d.onChange?.();
    } else if (msg.op === 'err') {
      this.finish(false, msg.why, null);
    } else if (job.phase === 'downloading') {
      job.phase = 'rebooting';
      job.pct = 100;
      job.doneAtMs = this.now();
      this.token = null;
      this.log(`升级 #${job.id}：机器人校验通过，正在重启`);
      this.d.onChange?.();
    }
  }

  /**
   * 机器人发来 hello。`fresh`：它主动发的（刚启动），或是一条新连接上的第一个 hello。
   * 报了 done 之后，等到这样的 hello（或版本号变了，或过了一阵还在回心跳）就算升级完成。
   */
  onHello(info: { fw: string | null; fresh: boolean }): void {
    const job = this.job;
    if (!job || job.phase !== 'rebooting') return;
    const changed = info.fw !== null && info.fw !== job.from;
    if (info.fresh || changed || this.now() - job.doneAtMs >= BACK_ONLINE_AFTER_MS) this.finish(true, null, info.fw);
  }

  private finish(ok: boolean, why: string | null, to: string | null): void {
    const job = this.job;
    if (!job) return;
    clearTimeout(job.timer);
    this.job = null;
    this.token = null;
    this.last = { id: job.id, ok, why, from: job.from, to, at: Math.floor(this.now() / 1000) };
    this.log(ok ? `升级 #${job.id} 完成：固件 ${job.from ?? '未知'} → ${to ?? '未知'}` : `升级 #${job.id} 失败：${why ?? 'unknown'}${job.phase === 'rebooting' ? '（机器人报了完成，但没有等到它重新上线）' : ''}`);
    this.d.onChange?.();
  }

  state(): CtlOta {
    const j = this.job;
    return { state: j ? j.phase : 'idle', id: j ? j.id : null, pct: j ? j.pct : null, last: this.last ? { ...this.last } : null };
  }

  stop(): void {
    if (this.job) clearTimeout(this.job.timer);
    this.job = null;
    this.token = null;
  }
}
