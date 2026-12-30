/**
 * 把机器人截屏（RGB565，小端，逐行）编码成 PNG。
 * 像素换算和 firmware/tools/proxy.py 里的 png() 一致：每个通道按整数除法放大到 0–255。
 */
import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, crc]);
}

/** RGB565（小端）→ 每像素 3 字节的 RGB。 */
export function rgb565ToRgb(px: Buffer): Buffer {
  const out = Buffer.alloc((px.length / 2) * 3);
  for (let i = 0, o = 0; i + 1 < px.length; i += 2) {
    const p = px.readUInt16LE(i);
    out[o++] = Math.floor(((p >> 11) * 255) / 31);
    out[o++] = Math.floor((((p >> 5) & 63) * 255) / 63);
    out[o++] = Math.floor(((p & 31) * 255) / 31);
  }
  return out;
}

/** `pixels` 是 width × height 个 RGB565 像素（小端），逐行排列。 */
export function rgb565Png(pixels: Buffer, width: number, height: number): Buffer {
  if (pixels.length !== width * height * 2) throw new Error('像素数据长度不对');
  const rowBytes = width * 3;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    // 每行开头的 0 是 PNG 的滤波类型（不滤波）。
    rgb565ToRgb(pixels.subarray(y * width * 2, (y + 1) * width * 2)).copy(raw, y * (rowBytes + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 2; // 真彩色
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
