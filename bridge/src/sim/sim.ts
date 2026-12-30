#!/usr/bin/env node
/**
 * 终端里的机器人模拟器：通过 WebSocket 用同一套行协议连 bridge。
 *
 *   stackchan-sim [--url ws://127.0.0.1:8765] [--key <配对密钥>] [--auto allow|deny|pc] [--auto-delay 毫秒] [--plain]
 *                 [--pair] [--pair-code 1234]  不用本机的配对密钥：先连 /pair 走一遍配对，拿到密钥后再连 /
 *                 [--pty]  不走 WebSocket，开一个伪终端冒充串口（打印出的路径给 bridge 的 --serial 用）
 *                 [--voice-file 问题.wav] [--voice-text "问题"] [--voice-target claude|codex]
 *                 [--voice-out 回答.wav] [--voice-stop] [--play] [--voice-once]
 *
 * 交互模式（终端）：a 允许 / d 拒绝 / p 回电脑 / k 知道了 / r 刷新额度 / q 退出；
 *   v 语音测试（用文件当麦克风）/ t 切换对话对象 / x 取消语音；+ - 调音量 / n 切换勿扰（都会上报 cfg）。
 * 收到 bridge 的 `set` 会照做并回 `cfg`；收到 `wifi` 只显示名称和地址，密码不显示。
 * 收到 `ota start` 会真的去 bridge 把固件拉下来核对（不写文件），回报进度，然后「重启」：断开重连，
 *   hello 里的版本号变成 sim-ota-<固件 SHA-256 的前 8 位>。--ota-fail <原因> 让它直接回报失败。
 * 收到 `dbg` 会回一条 `dbg`；`shot` / `lcdshot` 回一屏渐变色的截图；`hold` 只在 --pty 模式下应答授权。
 * 非终端或 --plain：逐行打印收到的消息（音频帧只计数）；从 stdin 读同样的单字母命令（每行一个）。
 * --voice-once：连上后自动做一次语音测试，打印结果后退出（出错时退出码 1）。
 */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { loadConfig, loadPairingKey } from '../config.js';
import {
  decodeBridgeLine,
  encodeDeviceLine,
  LineSplitter,
  MAX_VOL,
  redactLine,
  type AskMsg,
  type Choice,
  type DeviceMsg,
  type NoteMsg,
  type OtaStartMsg,
  type QuotaMsg,
  SHOT_H,
  SHOT_W,
  type SessionMsg,
  type Source,
  type VoiceStateMsg,
} from '../protocol.js';
import { runSimOta } from './ota-client.js';
import { formatReport, loadMicWav, saveWav, synthQuestion, VoiceTest } from './voice-client.js';

interface SimAsk extends AskMsg {
  deadlineMs: number;
}

export class SimState {
  connected = false;
  quotas = new Map<string, QuotaMsg>();
  sessions = new Map<string, SessionMsg>();
  asks: SimAsk[] = [];
  notes: NoteMsg[] = [];
  history: string[] = [];
  voice: VoiceStateMsg = { t: 'voice', state: 'idle' };
  voiceTarget: Source = 'claude';
  audioFrames = 0;
  /** 机器人上的设置：音量档位（0–5）和勿扰。 */
  vol = 3;
  dnd = false;
  /** 收到过的 Wi-Fi 配对信息（只留名称和地址，密码和密钥不保存）。 */
  wifi: { ssid: string; host: string; port: number } | null = null;
  /** 要回给 bridge 的 Wi-Fi 消息（状态、扫描结果），由调用方发出去。 */
  wifiOut: DeviceMsg[] = [];
  private wifiReport(state: 'up' | 'down' | 'none' | 'saved' | 'cleared'): DeviceMsg {
    const m: DeviceMsg = { t: 'wifi', state };
    if (this.wifi && state !== 'cleared' && state !== 'none') {
      m.ssid = this.wifi.ssid;
      if (state === 'up') m.ip = '192.168.1.37';
    }
    return m;
  }
  /** 上一条消息改了设置：调用方要回一条 cfg。 */
  cfgDirty = false;
  /** hello 里报的固件版本；「升级」之后会变。 */
  fw = 'sim-0.1.0';
  /** 是不是经 WebSocket 连的（真机经 Wi-Fi 连着时不接受 `hold`）。 */
  viaWs = true;
  /** 收到的升级命令，由调用方去下载。 */
  otaStart: OtaStartMsg | null = null;
  /** 要回给 bridge 的调试回复和截屏行，由调用方发出去。 */
  dbgOut: DeviceMsg[] = [];

  private onDbg(body: Record<string, unknown>): void {
    const cmd = typeof body.cmd === 'string' ? body.cmd : '';
    const reply = (extra: Record<string, unknown> = {}): void => void this.dbgOut.push({ t: 'dbg', body: { cmd, ...extra } });
    if (cmd === 'shot' || cmd === 'lcdshot') {
      for (let y = 0; y < SHOT_H; y++) this.dbgOut.push({ t: 'shot', y, d: simShotRow(y).toString('base64') });
      this.dbgOut.push({ t: 'shot', end: true });
    } else if (cmd === 'hold') {
      // 等于按住「允许」。和真机一样：经 Wi-Fi 连着时不认。
      if (this.viaWs) return reply({ err: 'ws' });
      const a = this.asks[0];
      if (a && (!a.opts || a.opts.includes('allow'))) {
        this.asks.shift();
        this.dbgOut.push({ t: 'answer', id: a.id, choice: 'allow' });
      }
      reply();
    } else if (cmd === 'info') reply({ fw: this.fw, vol: this.vol, dnd: this.dnd, asks: this.asks.length });
    else reply();
  }

  note(line: string): void {
    this.history.push(`${new Date().toTimeString().slice(0, 8)} ${line}`);
    if (this.history.length > 6) this.history.shift();
  }

  /** 处理 bridge 发来的一行；返回值表示是否是 hello。 */
  apply(line: string, nowMs: number): 'hello' | 'other' | null {
    const msg = decodeBridgeLine(line);
    if (!msg) return null;
    switch (msg.t) {
      case 'hello':
        return 'hello';
      case 'quota':
        this.quotas.set(msg.src, msg);
        break;
      case 'session':
        if (msg.state === 'ended') this.sessions.delete(msg.id);
        else this.sessions.set(msg.id, msg);
        break;
      case 'ask':
        this.asks = this.asks.filter((a) => a.id !== msg.id);
        this.asks.push({ ...msg, deadlineMs: nowMs + msg.ttl * 1000 });
        this.note(`收到授权请求 ${msg.id}: ${msg.title} ${msg.body}`);
        break;
      case 'note':
        this.notes = this.notes.filter((n) => n.id !== msg.id && !(n.sid === msg.sid && n.kind === msg.kind));
        this.notes.push(msg);
        this.note(`提示 ${msg.id} [${msg.kind}] ${msg.body}`);
        break;
      case 'cancel': {
        const hadAsk = this.asks.some((a) => a.id === msg.id);
        this.asks = this.asks.filter((a) => a.id !== msg.id);
        this.notes = this.notes.filter((n) => n.id !== msg.id);
        if (hadAsk) this.note(`授权 ${msg.id} 已收起（在电脑上处理或已超时）`);
        break;
      }
      case 'voice':
        if (msg.state === 'listening') this.audioFrames = 0;
        this.voice = msg;
        if (msg.state === 'thinking' && msg.text) this.note(`语音 听到: ${msg.text}`);
        if (msg.state === 'speaking' && msg.text) this.note(`语音 回答: ${msg.text}`);
        if (msg.state === 'idle' && msg.err) this.note(`语音 出错: ${msg.err}`);
        break;
      case 'au':
        this.audioFrames += 1;
        break;
      case 'set':
        if (msg.k === 'vol') this.vol = msg.v;
        else this.dnd = msg.v;
        this.cfgDirty = true;
        this.note(`设置 ${msg.k} = ${String(msg.v)}`);
        break;
      case 'wifi':
        if ('ssid' in msg) {
          // 配网信息：存下，然后像真机一样先报 saved 再报 up。
          this.wifi = { ssid: msg.ssid, host: msg.host, port: msg.port };
          this.note(`收到 Wi-Fi 配对信息：${msg.ssid} → ${msg.host}:${msg.port}（密码 ${msg.pass.length} 个字符，密钥 ${msg.key.length} 个字符）`);
          this.wifiOut.push(this.wifiReport('saved'), this.wifiReport('up'));
        } else if (msg.scan) {
          this.note('扫描 Wi-Fi');
          this.wifiOut.push({ t: 'wifi', nets: SIM_NETS });
        } else if (msg.clear) {
          this.wifi = null;
          this.note('清除 Wi-Fi');
          this.wifiOut.push(this.wifiReport('cleared'));
        } else this.wifiOut.push(this.wifiReport(this.wifi ? 'up' : 'none'));
        break;
      case 'ota':
        this.otaStart = msg;
        this.note(`收到升级命令：${msg.size} 字节，从 ${msg.host}:${msg.port} 下载`);
        break;
      case 'dbg':
        this.onDbg(msg.body);
        break;
    }
    return 'other';
  }

  /** 卡片自己的倒计时到了就收起（真机也是这样）。 */
  expire(nowMs: number): void {
    this.asks = this.asks.filter((a) => a.deadlineMs > nowMs);
  }
}

/** 模拟器「截屏」的一行：横向红色渐变、纵向绿色渐变（RGB565，小端）。 */
export function simShotRow(y: number): Buffer {
  const row = Buffer.alloc(SHOT_W * 2);
  const g = Math.round((y * 63) / (SHOT_H - 1));
  for (let x = 0; x < SHOT_W; x++) row.writeUInt16LE((Math.round((x * 31) / (SHOT_W - 1)) << 11) | (g << 5) | 15, x * 2);
  return row;
}

/** 模拟器「扫描」到的网络。 */
export const SIM_NETS = [
  { ssid: 'Home 2.4G', rssi: -48, lock: true },
  { ssid: '办公室', rssi: -61, lock: true },
  { ssid: 'Cafe-Guest', rssi: -77, lock: false },
];

function fmtReset(reset: number, nowMs: number): string {
  if (!reset) return '--';
  const s = Math.max(0, reset - Math.floor(nowMs / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d${h}h` : `${h}h${String(m).padStart(2, '0')}m`;
}

function bar(pct: number, width = 16): string {
  const n = Math.round((Math.min(100, Math.max(0, pct)) / 100) * width);
  return '█'.repeat(n) + '░'.repeat(width - n);
}

const STATE_ICON: Record<string, string> = { working: '● 工作', waiting: '◐ 等待', asking: '⚠ 授权', idle: '○ 空闲', ended: '× 结束' };

export function render(s: SimState, url: string, nowMs: number): string {
  const out: string[] = [];
  out.push(`StackChan 模拟器  ${s.connected ? '已连接' : '未连接（重试中）'}  ${url}`);
  out.push('');
  for (const src of ['claude', 'codex']) {
    const q = s.quotas.get(src);
    const label = src === 'claude' ? 'Claude' : 'Codex';
    if (!q) {
      out.push(`${label.padEnd(7)} （还没有数据）`);
      continue;
    }
    const flags = `${q.stale ? ' [陈旧]' : ''}${q.err === 'auth' ? ` [请在电脑上运行一次 ${src}]` : ''}`;
    if (q.win.length === 0) out.push(`${label.padEnd(7)} （无数据）${flags}`);
    q.win.forEach((w, i) => {
      out.push(`${(i === 0 ? label : '').padEnd(7)} ${w.id.padEnd(9)} ${bar(w.pct)} ${String(w.pct).padStart(3)}%  ${fmtReset(w.reset, nowMs)} 后重置${i === 0 ? flags : ''}`);
    });
  }
  out.push('');
  out.push('会话');
  if (s.sessions.size === 0) out.push('  （无）');
  for (const x of s.sessions.values()) out.push(`  ${x.id.padEnd(4)} ${x.src.padEnd(6)} ${x.name.padEnd(24)} ${STATE_ICON[x.state] ?? x.state}`);
  if (s.notes.length > 0) {
    out.push('');
    out.push('提示（k = 知道了）');
    for (const n of s.notes) out.push(`  ${n.id} [${n.kind === 'done' ? '完成' : '等待输入'}] ${s.sessions.get(n.sid)?.name ?? n.sid}: ${n.body}`);
  }
  const a = s.asks[0];
  if (a) {
    const left = Math.max(0, Math.ceil((a.deadlineMs - nowMs) / 1000));
    const opts = a.opts ?? (['allow', 'deny', 'pc'] as Choice[]);
    const keys = [opts.includes('allow') ? '[a] 允许' : '', opts.includes('deny') ? '[d] 拒绝' : '', opts.includes('pc') ? '[p] 回电脑' : ''].filter(Boolean).join('  ');
    out.push('');
    out.push(`┌─ ⚠ 请求授权  ${s.sessions.get(a.sid)?.name ?? a.sid}  (1/${s.asks.length})  ${a.id}`);
    out.push(`│ ${a.title}`);
    out.push(`│ ${a.body}`);
    out.push(`│ 剩余 ${left}s    ${keys}`);
    out.push('└─');
  }
  out.push('');
  const VOICE_ICON: Record<string, string> = { idle: '○ 空闲', listening: '◉ 在听', thinking: '… 在想', speaking: '♪ 在说' };
  out.push(`语音  对象 ${s.voiceTarget}  ${VOICE_ICON[s.voice.state] ?? s.voice.state}${s.voice.text ? `  ${s.voice.text}` : ''}${s.audioFrames ? `  （已收 ${s.audioFrames} 帧）` : ''}`);
  out.push(`设置  音量 ${s.vol}/${MAX_VOL}  勿扰 ${s.dnd ? '开' : '关'}${s.wifi ? `  Wi-Fi ${s.wifi.ssid} → ${s.wifi.host}:${s.wifi.port}` : ''}`);
  out.push('');
  out.push('最近');
  for (const h of s.history) out.push(`  ${h}`);
  out.push('');
  out.push('按键：a 允许  d 拒绝  p 回电脑  k 知道了  r 刷新额度  v 语音测试  t 换对象  x 取消语音  + - 音量  n 勿扰  q 退出');
  return out.join('\n');
}

function parseArgs(argv: string[]): Record<string, string | true> {
  const o: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      o[a.slice(2)] = next;
      i++;
    } else o[a.slice(2)] = true;
  }
  return o;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const url = typeof args.url === 'string' ? args.url : `ws://127.0.0.1:${cfg.ws.port}`;
  const key = typeof args.key === 'string' ? args.key : loadPairingKey(false);
  if (!key && args.pty !== true && args.pair !== true) {
    process.stderr.write('找不到配对密钥：先启动一次 bridge（stackchan-agent start），或用 --key 指定。\n');
    process.exit(1);
  }
  const auto = typeof args.auto === 'string' && ['allow', 'deny', 'pc'].includes(args.auto) ? (args.auto as Choice) : null;
  const autoDelay = typeof args['auto-delay'] === 'string' ? Number(args['auto-delay']) : 500;
  const plain = args.plain === true || !process.stdout.isTTY;

  const state = new SimState();
  if (args['voice-target'] === 'codex') state.voiceTarget = 'codex';
  const usePty = args.pty === true;
  const voiceOnce = args['voice-once'] === true;
  const voiceOut = typeof args['voice-out'] === 'string' ? args['voice-out'] : join(tmpdir(), 'stackchan-sim-answer.wav');
  /** 把一行发给 bridge；连接不在时什么也不做。 */
  let write: ((line: string) => void) | null = null;
  let helloSent = false;
  let test: VoiceTest | null = null;

  const send = (msg: DeviceMsg): void => {
    write?.(encodeDeviceLine(msg));
    if (plain && msg.t !== 'au' && msg.t !== 'shot') process.stdout.write(`→ ${JSON.stringify(msg)}\n`);
  };
  const hello = (): void => send({ t: 'hello', v: 1, fw: state.fw, bat: 100, vol: state.vol, dnd: state.dnd });
  /** 「重启」：WebSocket 模式下断开重连，伪终端模式下像刚上电一样主动发 hello。 */
  let reboot: () => void = () => hello();
  let otaBusy = false;
  const startOta = (msg: OtaStartMsg): void => {
    if (otaBusy) return send({ t: 'ota', op: 'err', why: 'busy' });
    otaBusy = true;
    const opts = typeof args['ota-fail'] === 'string' ? { fail: args['ota-fail'] } : {};
    void runSimOta(msg, activeKey ?? '', send, opts).then((ok) => {
      otaBusy = false;
      if (!ok) return say('升级：失败');
      state.fw = `sim-ota-${msg.sha256.slice(0, 8)}`;
      say(`升级：校验通过，重启后版本是 ${state.fw}`);
      setTimeout(() => reboot(), 500);
    });
  };
  const sendCfg = (): void => send({ t: 'cfg', vol: state.vol, dnd: state.dnd });

  const draw = (): void => {
    if (plain) return;
    state.expire(Date.now());
    process.stdout.write('\x1b[H\x1b[2J' + render(state, label, Date.now()) + '\n');
  };
  const say = (line: string): void => {
    state.note(line);
    if (plain) process.stdout.write(`* ${line}\n`);
    draw();
  };

  const answer = (choice: Choice): void => {
    state.expire(Date.now());
    const a = state.asks[0];
    if (!a) return;
    if (a.opts && !a.opts.includes(choice)) return;
    state.asks.shift();
    state.note(`应答 ${a.id}: ${choice}`);
    send({ t: 'answer', id: a.id, choice });
    draw();
  };

  /** 语音测试：用文件（或现合成的一句话）当麦克风。 */
  const voiceTest = async (): Promise<void> => {
    if (test || !write) return;
    let pcm: Buffer;
    try {
      if (typeof args['voice-file'] === 'string') pcm = loadMicWav(args['voice-file']);
      else pcm = await synthQuestion(typeof args['voice-text'] === 'string' ? args['voice-text'] : '今天星期几？用一句话回答。');
    } catch (e) {
      say(`语音测试：准备问题音频失败（${e instanceof Error ? e.message : 'error'}）`);
      if (voiceOnce) process.exit(1);
      return;
    }
    say(`语音测试：问 ${state.voiceTarget}，问题音频 ${(pcm.length / 32000).toFixed(1)} s`);
    const t = new VoiceTest({ pcm, target: state.voiceTarget, send, explicitStop: args['voice-stop'] === true });
    test = t;
    t.start();
    const r = await t.done;
    test = null;
    for (const l of formatReport(r)) say(`语音测试：${l}`);
    if (r.frames > 0) {
      saveWav(voiceOut, r.pcm);
      say(`语音测试：回答的音频存到 ${voiceOut}`);
      if (args.play === true) spawn('/usr/bin/afplay', [voiceOut], { stdio: 'ignore' }).on('error', () => {});
    }
    if (voiceOnce) process.exit(r.err || r.frames === 0 ? 1 : 0);
  };

  const command = (c: string): void => {
    switch (c) {
      case 'a':
        return answer('allow');
      case 'd':
        return answer('deny');
      case 'p':
        return answer('pc');
      case 'k': {
        const n = state.notes.shift();
        if (n) send({ t: 'ack', id: n.id });
        return draw();
      }
      case 'r':
        send({ t: 'refresh' });
        return;
      case 'v':
        void voiceTest();
        return;
      case 't':
        state.voiceTarget = state.voiceTarget === 'claude' ? 'codex' : 'claude';
        return draw();
      case 'x':
        if (test) test.cancel();
        else send({ t: 'voice', op: 'cancel' });
        return;
      case '+':
      case '-':
        state.vol = Math.min(MAX_VOL, Math.max(0, state.vol + (c === '+' ? 1 : -1)));
        sendCfg();
        return draw();
      case 'n':
        state.dnd = !state.dnd;
        sendCfg();
        return draw();
      case 'q':
      case '\u0003':
        if (!plain) process.stdout.write('\x1b[?25h');
        process.exit(0);
    }
  };

  let plainAudio = 0;
  const onLine = (line: string): void => {
    const isAudio = line.startsWith('{"t":"au"');
    if (plain) {
      if (isAudio) plainAudio += 1;
      else {
        if (plainAudio) process.stdout.write(`← （${plainAudio} 帧音频）\n`);
        plainAudio = 0;
        process.stdout.write(`← ${redactLine(line)}\n`);
      }
    }
    const msg = decodeBridgeLine(line);
    if (msg?.t === 'au') test?.onAudio(msg.d);
    const kind = state.apply(line, Date.now());
    if (msg?.t === 'voice') test?.onVoice(msg);
    for (const m of state.wifiOut.splice(0)) send(m);
    for (const m of state.dbgOut.splice(0)) send(m);
    if (state.otaStart) {
      const o = state.otaStart;
      state.otaStart = null;
      startOta(o);
    }
    if (plain && msg?.t === 'wifi' && 'ssid' in msg) process.stdout.write(`* 收到 Wi-Fi 配对信息：${msg.ssid} → ${msg.host}:${msg.port}（密码 ${msg.pass.length} 个字符，密钥 ${msg.key.length} 个字符）\n`);
    if (state.cfgDirty) {
      // 真机约定：设置变了就上报一条 cfg。
      state.cfgDirty = false;
      sendCfg();
    }
    if (kind === 'hello') {
      // 第一次是连接握手；之后 bridge 每 30 秒发一次 hello 当心跳，每次都回。
      const first = !helloSent;
      hello();
      helloSent = true;
      if (first && voiceOnce) setTimeout(() => void voiceTest(), 300);
    }
    const last = state.asks[state.asks.length - 1];
    if (auto && kind === 'other' && last && line.includes('"t":"ask"')) {
      setTimeout(() => answer(auto), autoDelay);
    }
    if (!isAudio) draw();
  };
  const onDown = (): void => {
    write = null;
    state.connected = false;
    state.asks = [];
    test?.finish('连接断了');
  };

  let label = url;
  /** 当前用的配对密钥；--pair 模式下一开始没有，配对成功后才有（只在内存里）。 */
  let activeKey: string | null = args.pair === true ? null : key;

  /** --pair：像没有密钥的真机一样连 /pair，发 4 位配对码，等用户在 Mac 上确认。 */
  const pair = (): void => {
    const code = typeof args['pair-code'] === 'string' ? args['pair-code'] : String(Math.floor(1000 + Math.random() * 9000));
    const sock = new WebSocket(url.replace(/\/?$/, '/pair'));
    let got = false;
    sock.on('open', () => {
      say(`配对：已连上 /pair，配对码 ${code}，等电脑上确认`);
      sock.send(JSON.stringify({ t: 'pair', code, name: 'stackchan-sim', fw: 'sim-0.1.0' }) + '\n');
    });
    sock.on('message', (data) => {
      try {
        const m = JSON.parse(data.toString()) as { t?: unknown; ok?: unknown; key?: unknown };
        if (m.t !== 'pair') return;
        got = true;
        if (m.ok === true && typeof m.key === 'string') {
          activeKey = m.key;
          say(`配对：已允许，拿到密钥（${m.key.length} 个字符），改连 /`);
        } else {
          say('配对：被拒绝');
          if (plain) process.exit(2);
        }
      } catch {
        // 不是 JSON，忽略
      }
    });
    sock.on('unexpected-response', (_req, res) => {
      got = true;
      say(`配对：bridge 拒绝了连接（HTTP ${res.statusCode}）`);
      if (plain) process.exit(3);
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      if (activeKey) return connect();
      if (!got) {
        say('配对：连接断了，2 秒后重试');
        setTimeout(pair, 2000);
      }
    });
  };

  const connect = (): void => {
    const splitter = new LineSplitter();
    const sock = new WebSocket(url, { headers: { 'X-StackChan-Key': activeKey ?? '' } });
    helloSent = false;
    sock.on('open', () => {
      state.connected = true;
      write = (line) => {
        if (sock.readyState === sock.OPEN) sock.send(line);
      };
      reboot = () => sock.close();
      if (plain) process.stdout.write(`* 已连接 ${url}\n`);
      draw();
    });
    sock.on('message', (data, isBinary) => {
      if (isBinary) return;
      for (const line of splitter.push(data.toString())) onLine(line);
    });
    sock.on('error', () => {});
    sock.on('close', (code) => {
      const was = state.connected;
      onDown();
      if (plain && (was || !helloSent)) process.stdout.write(`* 连接断开（${code}），2 秒后重试\n`);
      draw();
      setTimeout(connect, 2000);
    });
  };

  /**
   * 伪终端模式：开一对伪终端，自己拿主端，把从端的路径打印出来给 bridge 当串口用
   * （`stackchan-agent start --serial <路径>`）。这样走的是 bridge 真正的串口代码。
   * Node 没有开伪终端的接口，借系统自带的 python3 开，并在它的标准输入输出和主端之间转发。
   */
  const connectPty = (): void => {
    const helper = spawn('/usr/bin/python3', ['-I', '-c', PTY_HELPER], { stdio: ['pipe', 'pipe', 'inherit'] });
    const splitter = new LineSplitter();
    let gotPath = false;
    let head = '';
    helper.stdout.on('data', (chunk: Buffer) => {
      let data = chunk;
      if (!gotPath) {
        head += chunk.toString('latin1');
        const i = head.indexOf('\n');
        if (i < 0) return;
        gotPath = true;
        label = `pty ${head.slice(0, i)}`;
        process.stdout.write(`* 伪终端 ${head.slice(0, i)}\n`);
        data = Buffer.from(head.slice(i + 1), 'latin1');
        state.connected = true;
        state.viaWs = false;
        write = (line) => void helper.stdin.write(line);
        // 真机上电后会主动发 hello；bridge 可能晚于模拟器启动，所以隔一会儿发一次直到对上。
        const greet = setInterval(() => (helloSent ? clearInterval(greet) : hello()), 1000);
        draw();
      }
      for (const line of splitter.push(data)) onLine(line);
    });
    helper.on('exit', () => {
      onDown();
      process.stderr.write('伪终端辅助进程退出了\n');
      process.exit(1);
    });
    helper.stdin.on('error', () => {});
    process.on('exit', () => helper.kill());
  };

  if (!plain && process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d: string) => {
      for (const ch of d) command(ch);
    });
    process.stdout.write('\x1b[?25l');
    setInterval(draw, 500);
  } else {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d: string) => {
      for (const l of d.split('\n')) if (l.trim()) command(l.trim()[0]!);
    });
    process.stdin.on('error', () => {});
  }
  if (usePty) connectPty();
  else if (args.pair === true) pair();
  else connect();
}

const PTY_HELPER = `
import os, pty, select, sys, tty
m, s = pty.openpty()
tty.setraw(m)
sys.stdout.write(os.ttyname(s) + "\\n"); sys.stdout.flush()
fin = sys.stdin.fileno(); fout = sys.stdout.fileno()
while True:
    r, _, _ = select.select([m, fin], [], [])
    if m in r:
        try: d = os.read(m, 65536)
        except OSError: d = b""
        if d: os.write(fout, d)
    if fin in r:
        d = os.read(fin, 65536)
        if not d: break
        while d: d = d[os.write(m, d):]
`;

// 只在作为命令运行时启动；被测试 import 时不启动。
if (process.argv[1] && /sim(\.js)?$/.test(process.argv[1])) main();
