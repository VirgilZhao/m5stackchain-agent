import { FRAME_MS, rms } from './frames.js';

export interface VadOptions {
  /** 说过话之后，连续静音这么久就算说完。 */
  silenceMs: number;
  /** 一次最长录多久。 */
  maxMs: number;
  /** 开头这么久都没人说话就放弃。 */
  noSpeechMs: number;
  /** 判为「有声音」的最低幅度（0–32768）。实际门限取它和「环境噪声 × noiseRatio」中较大的。 */
  minRms: number;
  noiseRatio: number;
  /** 连续这么久有声音才算开始说话（滤掉咔哒声）。 */
  minSpeechMs: number;
}

export const DEFAULT_VAD: VadOptions = { silenceMs: 1000, maxMs: 20_000, noSpeechMs: 3000, minRms: 300, noiseRatio: 3, minSpeechMs: 60 };

/** continue：继续录；end：说完了；nospeech：一直没人说话；max：到最长时间了（有过语音）。 */
export type VadResult = 'continue' | 'end' | 'nospeech' | 'max';

/**
 * 基于能量的静音检测，按帧计时（不看墙上时钟，所以丢帧不会让它提前结束）。
 * 环境噪声用「非语音帧幅度的滑动平均」估计，并封顶，免得一开口就把门限抬得太高。
 */
export class Vad {
  private elapsedMs = 0;
  private loudRunMs = 0;
  private quietRunMs = 0;
  private noise = 0;
  private noiseFrames = 0;
  spoke = false;

  constructor(private readonly o: VadOptions = DEFAULT_VAD) {}

  get threshold(): number {
    return Math.max(this.o.minRms, Math.min(this.noise, 1500) * this.o.noiseRatio);
  }

  push(frame: Buffer): VadResult {
    const ms = (frame.length / 2 / 320) * FRAME_MS;
    const level = rms(frame);
    this.elapsedMs += ms;
    const loud = level >= this.threshold;
    if (loud) {
      this.loudRunMs += ms;
      if (this.loudRunMs >= this.o.minSpeechMs) {
        this.spoke = true;
        this.quietRunMs = 0;
      }
    } else {
      this.loudRunMs = 0;
      this.quietRunMs += ms;
      this.noiseFrames += 1;
      // 头几帧直接取平均，之后慢慢跟。
      const k = this.noiseFrames <= 5 ? 1 / this.noiseFrames : 0.05;
      this.noise += (level - this.noise) * k;
    }
    if (this.spoke && this.quietRunMs >= this.o.silenceMs) return 'end';
    if (!this.spoke && this.elapsedMs >= this.o.noSpeechMs) return 'nospeech';
    if (this.elapsedMs >= this.o.maxMs) return this.spoke ? 'max' : 'nospeech';
    return 'continue';
  }
}
