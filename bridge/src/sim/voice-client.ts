import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceMsg, Source, VoiceStateMsg } from '../protocol.js';
import { buildWav, chunkPcm, decodeFrame, encodeFrame, FRAME_BYTES, FRAME_MS, wavToPcm16k } from '../voice/frames.js';

export interface VoiceTestOptions {
  /** 当麦克风用的 wav（16 kHz 单声道 16 位）。 */
  pcm: Buffer;
  target: Source;
  send: (msg: DeviceMsg) => void;
  /** 文件放完后发 `stop`，而不是继续送静音等 bridge 自己断句。 */
  explicitStop?: boolean;
  /** 文件放完后最多再送多久的静音。 */
  tailMs?: number;
  now?: () => number;
}

export interface VoiceTestReport {
  heard: string;
  sentences: string[];
  frames: number;
  audioMs: number;
  /** 文件最后一帧送出 → 收到 thinking（即 bridge 断句用了多久）。 */
  endToThinkingMs: number;
  /** bridge 判定说完（第一个 thinking）→ 第一帧下行音频。 */
  thinkingToFirstAudioMs: number;
  /** 文件最后一帧送出 → 第一帧下行音频。 */
  endToFirstAudioMs: number;
  err: string | null;
  pcm: Buffer;
}

/**
 * 「用文件当麦克风」：按实时节奏把一段录音当作上行音频送给 bridge，收集下行的文字和音频。
 * 和真机走的是同一套消息，只是音频来自文件。
 */
export class VoiceTest {
  private readonly now: () => number;
  private timer?: ReturnType<typeof setInterval>;
  private fileEndMs = 0;
  private thinkingMs = 0;
  private firstAudioMs = 0;
  private heard = '';
  private sentences: string[] = [];
  private down: Buffer[] = [];
  private resolve?: (r: VoiceTestReport) => void;
  state: VoiceStateMsg['state'] | 'off' = 'off';
  readonly done: Promise<VoiceTestReport>;

  constructor(private readonly o: VoiceTestOptions) {
    this.now = o.now ?? Date.now;
    this.done = new Promise((r) => (this.resolve = r));
  }

  start(): void {
    const frames = chunkPcm(this.o.pcm);
    const tailFrames = Math.round((this.o.tailMs ?? 3000) / FRAME_MS);
    const silence = Buffer.alloc(FRAME_BYTES);
    const t0 = this.now();
    let i = 0;
    this.o.send({ t: 'voice', op: 'start', target: this.o.target });
    this.timer = setInterval(() => {
      // 按墙上时钟补帧，定时器抖动不会让送出的音频比实时慢。
      const want = Math.floor((this.now() - t0) / FRAME_MS) + 1;
      while (i < want) {
        if (this.state !== 'listening' && this.state !== 'off') return this.stopMic();
        if (i < frames.length) {
          this.o.send({ t: 'au', d: encodeFrame(frames[i]!) });
          if (i === frames.length - 1) {
            this.fileEndMs = this.now();
            if (this.o.explicitStop) {
              this.o.send({ t: 'voice', op: 'stop' });
              return this.stopMic();
            }
          }
        } else if (i < frames.length + tailFrames) {
          this.o.send({ t: 'au', d: encodeFrame(silence) });
        } else return this.stopMic();
        i++;
      }
    }, FRAME_MS / 2);
  }

  private stopMic(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  cancel(): void {
    this.stopMic();
    this.o.send({ t: 'voice', op: 'cancel' });
  }

  onVoice(msg: VoiceStateMsg): void {
    this.state = msg.state;
    if (msg.state === 'thinking') {
      if (!this.thinkingMs) this.thinkingMs = this.now();
      if (msg.text) this.heard = msg.text;
    } else if (msg.state === 'speaking' && msg.text) this.sentences.push(msg.text);
    else if (msg.state === 'idle') this.finish(msg.err ?? null);
  }

  onAudio(d: string): void {
    const f = decodeFrame(d);
    if (!f) return;
    if (!this.firstAudioMs) this.firstAudioMs = this.now();
    this.down.push(f);
  }

  /** 连接断开等情况下由外面调用。 */
  finish(err: string | null): void {
    this.stopMic();
    const pcm = Buffer.concat(this.down);
    const end = this.fileEndMs || this.now();
    this.resolve?.({
      heard: this.heard,
      sentences: this.sentences,
      frames: this.down.length,
      audioMs: this.down.length * FRAME_MS,
      endToThinkingMs: this.thinkingMs ? this.thinkingMs - end : -1,
      thinkingToFirstAudioMs: this.firstAudioMs && this.thinkingMs ? this.firstAudioMs - this.thinkingMs : -1,
      endToFirstAudioMs: this.firstAudioMs ? this.firstAudioMs - end : -1,
      err,
      pcm,
    });
    this.resolve = undefined;
  }
}

export function loadMicWav(path: string): Buffer {
  return wavToPcm16k(readFileSync(path));
}

/** 没给文件时，用 `say` 现合成一句问题当麦克风输入。 */
export function synthQuestion(text: string, voice = 'Tingting'): Promise<Buffer> {
  const out = join(mkdtempSync(join(tmpdir(), 'stackchan-sim-')), 'q.wav');
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/say', ['-v', voice, '-o', out, '--data-format=LEI16@16000', '--', text], { timeout: 20_000 }, (err) => {
      if (err) return reject(new Error('say failed'));
      try {
        resolve(loadMicWav(out));
      } catch (e) {
        reject(e instanceof Error ? e : new Error('bad wav'));
      }
    });
  });
}

export function saveWav(path: string, pcm: Buffer): void {
  writeFileSync(path, buildWav(pcm));
}

export function formatReport(r: VoiceTestReport): string[] {
  return [
    `识别: ${r.heard || '（无）'}`,
    `回答: ${r.sentences.join(' ') || '（无）'}`,
    `下行音频: ${r.frames} 帧（${(r.audioMs / 1000).toFixed(1)} s）`,
    `耗时: 说完→thinking ${r.endToThinkingMs} ms，thinking→第一帧音频 ${r.thinkingToFirstAudioMs} ms`,
    ...(r.err ? [`出错: ${r.err}`] : []),
  ];
}
