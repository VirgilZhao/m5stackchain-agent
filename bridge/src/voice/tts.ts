import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trimSilence, wavToPcm16k } from './frames.js';
import { AbortedError, isEnoent, run, VoiceError } from './proc.js';

export interface Tts {
  /** 返回 16 kHz 单声道 s16le。 */
  synth(text: string, signal?: AbortSignal): Promise<Buffer>;
}

export interface SayOptions {
  bin: string;
  /** 中文（或中英混合）用的语音；null 用系统默认。 */
  voice: string | null;
  /** 整句没有中文时用的语音；null 表示和 voice 相同。 */
  voiceEn: string | null;
  timeoutMs?: number;
}

const CJK = /[\u3400-\u9fff]/;

/** macOS 自带的 `say`，直接输出 16 kHz s16le 的 wav（`--data-format=LEI16@16000`）。 */
export class SayTts implements Tts {
  private badVoices = new Set<string>();

  constructor(private readonly o: SayOptions) {}

  async synth(text: string, signal?: AbortSignal): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'stackchan-tts-'));
    const out = join(dir, 'out.wav');
    let voice = CJK.test(text) ? this.o.voice : (this.o.voiceEn ?? this.o.voice);
    if (voice && this.badVoices.has(voice)) voice = null;
    const opts: Parameters<typeof run>[2] = { timeoutMs: this.o.timeoutMs ?? 20_000 };
    if (signal) opts.signal = signal;
    const once = (v: string | null) => run(this.o.bin, [...(v ? ['-v', v] : []), '-o', out, '--data-format=LEI16@16000', '--', text], opts);
    try {
      let r = await once(voice);
      if (r.code !== 0 && voice) {
        // 配置的语音本机没有：退回系统默认语音，之后不再试它。
        this.badVoices.add(voice);
        r = await once(null);
      }
      if (r.code !== 0) throw new VoiceError('合成出错', `say exit ${r.code}: ${r.stderr.slice(0, 200)}`);
      return trimSilence(wavToPcm16k(await readFile(out)));
    } catch (e) {
      if (e instanceof AbortedError || e instanceof VoiceError) throw e;
      if (isEnoent(e)) throw new VoiceError('没有合成程序', `say not found: ${this.o.bin}`, 'missing');
      throw new VoiceError('合成出错', e instanceof Error ? e.message : 'error');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
