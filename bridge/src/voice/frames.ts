/** 音频帧：16 kHz 单声道 s16le，每帧 320 个采样（20 ms，640 字节）。 */
export const SAMPLE_RATE = 16000;
export const FRAME_SAMPLES = 320;
export const FRAME_BYTES = FRAME_SAMPLES * 2;
export const FRAME_MS = 20;

/** 解出一帧上行音频。长度不是偶数、为空或超过一帧时返回 null。 */
export function decodeFrame(b64: string): Buffer | null {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0 || buf.length > FRAME_BYTES || buf.length % 2 !== 0) return null;
  return buf;
}

export function encodeFrame(pcm: Buffer): string {
  return pcm.toString('base64');
}

/** 把一段 PCM 切成整帧，最后不足一帧的部分补零。 */
export function chunkPcm(pcm: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
    const part = pcm.subarray(i, i + FRAME_BYTES);
    if (part.length === FRAME_BYTES) out.push(part);
    else {
      const f = Buffer.alloc(FRAME_BYTES);
      part.copy(f);
      out.push(f);
    }
  }
  return out;
}

/** 一帧的均方根幅度（0–32768）。 */
export function rms(frame: Buffer): number {
  const n = frame.length >> 1;
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = frame.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

/** 去掉开头的静音，并把结尾的静音缩到 keepTailMs（合成出来的音频两头常有空白）。 */
export function trimSilence(pcm: Buffer, threshold = 120, keepTailMs = 120): Buffer {
  const frames = chunkPcm(pcm);
  let a = 0;
  while (a < frames.length && rms(frames[a]!) < threshold) a++;
  let b = frames.length;
  while (b > a && rms(frames[b - 1]!) < threshold) b--;
  if (a >= b) return Buffer.alloc(0);
  const tail = Math.min(frames.length, b + Math.round(keepTailMs / FRAME_MS));
  return Buffer.concat(frames.slice(Math.max(0, a - 1), tail));
}

export interface Wav {
  sampleRate: number;
  channels: number;
  bits: number;
  pcm: Buffer;
}

/** 解析 RIFF/WAVE（只认 PCM）。`say` 写出的文件在 fmt 前后有 JUNK / FLLR 块，所以要逐块找。 */
export function parseWav(buf: Buffer): Wav {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') throw new Error('not a wav file');
  let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null;
  for (let i = 12; i + 8 <= buf.length; ) {
    const id = buf.toString('latin1', i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    const body = i + 8;
    if (id === 'fmt ' && size >= 16) {
      fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('wav: data before fmt');
      if (fmt.format !== 1) throw new Error('wav: not PCM');
      return { sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits, pcm: buf.subarray(body, Math.min(buf.length, body + size)) };
    }
    i = body + size + (size & 1);
  }
  throw new Error('wav: no data chunk');
}

/** 读出 16 kHz 单声道 s16le 的 PCM，格式不符时抛错。 */
export function wavToPcm16k(buf: Buffer): Buffer {
  const w = parseWav(buf);
  if (w.sampleRate !== SAMPLE_RATE || w.channels !== 1 || w.bits !== 16) {
    throw new Error(`wav: need 16 kHz mono 16-bit, got ${w.sampleRate} Hz ${w.channels} ch ${w.bits} bit`);
  }
  return w.pcm;
}

export function buildWav(pcm: Buffer, sampleRate = SAMPLE_RATE): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1');
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8, 'latin1');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'latin1');
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
