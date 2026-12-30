/**
 * 模拟器里的无线升级：像真机一样照 `ota start` 消息去 bridge 拉固件，核对大小和 SHA-256，
 * 一路回报进度。不写任何文件。
 */
import { createHash } from 'node:crypto';
import { get } from 'node:http';
import type { DeviceMsg, OtaStartMsg } from '../protocol.js';

export interface SimOtaOptions {
  /** 不去下载，直接回这个失败原因（busy、battery、nowifi…）。 */
  fail?: string;
}

/** 返回是否成功（成功时已经回了 `done`）。配对密钥只放在请求头里。 */
export function runSimOta(msg: OtaStartMsg, key: string, send: (m: DeviceMsg) => void, opts: SimOtaOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    let ended = false;
    const end = (why: string | null): void => {
      if (ended) return;
      ended = true;
      send(why ? { t: 'ota', op: 'err', why } : { t: 'ota', op: 'done' });
      resolve(why === null);
    };
    if (opts.fail) return end(opts.fail);
    const req = get({ host: msg.host, port: msg.port, path: msg.path, headers: { Authorization: `Bearer ${key}` }, timeout: 15_000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return end('http');
      }
      if (Number(res.headers['content-length']) !== msg.size) {
        res.destroy();
        return end('size');
      }
      const hash = createHash('sha256');
      let got = 0;
      let reported = -1;
      send({ t: 'ota', op: 'prog', pct: 0 });
      reported = 0;
      res.on('data', (c: Buffer) => {
        hash.update(c);
        got += c.length;
        // 约每 5% 报一次；100% 留给校验通过之后。
        const pct = Math.min(95, Math.floor(((got / msg.size) * 100) / 5) * 5);
        if (pct > reported) {
          reported = pct;
          send({ t: 'ota', op: 'prog', pct });
        }
      });
      res.on('end', () => {
        if (got !== msg.size) return end('size');
        if (hash.digest('hex') !== msg.sha256) return end('sha');
        send({ t: 'ota', op: 'prog', pct: 100 });
        end(null);
      });
      res.on('error', () => end('http'));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => end('http'));
  });
}
