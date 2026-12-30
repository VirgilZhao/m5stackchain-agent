import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWav } from './frames.js';
import { isEnoent, run, VoiceError } from './proc.js';

export interface Stt {
  /** 输入 16 kHz 单声道 s16le，返回识别出的文字（没听出来返回空串）。 */
  transcribe(pcm: Buffer, signal?: AbortSignal): Promise<string>;
}

export interface WhisperOptions {
  bin: string;
  model: string;
  /** `auto` 自动判断语言。 */
  lang: string;
  /** 给识别器的提示语，用来把中文引向简体。空串表示不用。 */
  prompt: string;
  timeoutMs?: number;
}

/** 整理 whisper-cli 的输出：去掉 `[BLANK_AUDIO]`、`(音乐)` 这类非语音标记，合成一行。 */
export function cleanTranscript(stdout: string): string {
  return stdout
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[(（][^)）]*[)）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Whisper 在静音或只有底噪时会凭空吐出训练数据里常见的片尾字幕（大模型尤其明显）。
 * 这些句子不可能是用户对机器人说的话，整句命中就当作没听到。
 */
const HALLUCINATIONS: RegExp[] = [
  /字幕(志愿者|组|制作|提供|由)/,
  /(谢谢|感谢)(大家)?(观看|收看|收听|聆听)/,
  /(点赞|订阅|转发|打赏).*(点赞|订阅|转发|打赏|栏目|频道)/,
  /请不吝/,
  /明镜(与|和)?点点/,
  /^(thanks?|thank you)( for watching)?[.! ]*$/i,
  /^(you|bye|嗯|呃|啊|哦)?[。.!！?？ ]*$/i,
];
export function isHallucination(text: string): boolean {
  return HALLUCINATIONS.some((re) => re.test(text));
}

/** whisper.cpp 的命令行（参数已对照本机 `whisper-cli --help` 核对）。 */
export class WhisperCliStt implements Stt {
  constructor(private readonly o: WhisperOptions) {}

  async transcribe(pcm: Buffer, signal?: AbortSignal): Promise<string> {
    if (!existsSync(this.o.model)) throw new VoiceError('识别模型未安装', `model not found: ${this.o.model}`, 'missing');
    const dir = await mkdtemp(join(tmpdir(), 'stackchan-stt-'));
    const wav = join(dir, 'in.wav');
    try {
      await writeFile(wav, buildWav(pcm), { mode: 0o600 });
      const args = ['-m', this.o.model, '-f', wav, '-l', this.o.lang, '-nt', '-np'];
      if (this.o.prompt) args.push('--prompt', this.o.prompt);
      const opts: Parameters<typeof run>[2] = { timeoutMs: this.o.timeoutMs ?? 30_000 };
      if (signal) opts.signal = signal;
      const r = await run(this.o.bin, args, opts);
      if (r.code !== 0) throw new VoiceError('识别出错', `whisper-cli exit ${r.code}: ${r.stderr.slice(0, 200)}`);
      const text = cleanTranscript(r.stdout);
      return isHallucination(text) ? '' : text;
    } catch (e) {
      if (isEnoent(e)) throw new VoiceError('没装识别程序', `whisper-cli not found: ${this.o.bin}`, 'missing');
      throw e;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
