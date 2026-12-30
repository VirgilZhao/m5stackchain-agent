#!/usr/bin/env node
// 假的 bridge：只实现菜单栏程序用到的控制通道，用来在不碰真 bridge、不碰串口的情况下看界面。
// 用法：STACKCHAN_AGENT_HOME=<临时目录> node tools/fake-bridge.mjs [--log <文件>] [--offline] [--no-ask] [--empty] [--listening] [--pairing] [--wifi-only] [--scanned] [--lan]
// 收到的每一行都追加到日志（默认 <home>/fake-bridge.log）；wifi 命令里的密码换成 <隐去> 再记。绝不会用默认的 ~/.stackchan-agent。
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

const home = process.env.STACKCHAN_AGENT_HOME;
if (!home) {
  console.error('必须设置 STACKCHAN_AGENT_HOME（指向临时目录），假 bridge 不使用真实的状态目录。');
  process.exit(2);
}
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => (args.includes(name) ? args[args.indexOf(name) + 1] : def);
const logFile = opt('--log', path.join(home, 'fake-bridge.log'));
const sock = path.join(home, 'bridge.sock');
fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
try { fs.unlinkSync(sock); } catch {}

const now = () => Math.floor(Date.now() / 1000);
const state = {
  t: 'state',
  bridge: { version: '0.0.0-fake', pid: process.pid, startedAt: now() },
  conns: flag('--offline') ? [] : [{ id: 'serial#1', kind: 'serial', online: true, fw: '0.2.1', bat: 90 }],
  quota: [
    { src: 'claude', win: [{ id: '5h', pct: 33, reset: now() + 7500 }, { id: '7d', pct: 76, reset: now() + 3 * 86400 }], stale: false, err: null },
    { src: 'codex', win: [{ id: '7d', pct: 31, reset: 0 }], stale: true, err: 'auth' },
  ],
  sessions: [
    { id: 's1', src: 'claude', name: 'bridge', state: 'working' },
    { id: 's2', src: 'codex', name: 'firmware', state: 'waiting' },
    { id: 's3', src: 'claude', name: 'macapp', state: 'asking' },
  ],
  asks: flag('--no-ask') ? [] : [
    { id: 'q7', src: 'claude', session: 's3', tool: 'Bash', summary: 'npm run build', opts: ['allow', 'deny', 'pc'], expiresAt: now() + 120 },
    { id: 'q8', src: 'codex', session: 's2', tool: 'Write', summary: 'src/main.cpp', opts: ['deny', 'pc'], expiresAt: now() + 90 },
  ],
  voice: { state: 'idle', target: 'claude', project: null, lastText: '今天星期几', lastReply: '今天是星期二。', lastMs: { stt: 600, first: 3000, total: 5000 }, err: null },
  settings: { dnd: false, vol: 4, known: true, macApproval: true, remoteApprove: true },
  integrations: { claudeHooks: true, codexHooks: false, statusline: true },
  wifi: { lan: flag('--lan') || flag('--pairing') || flag('--wifi-only'), mdns: flag('--lan') || flag('--pairing') || flag('--wifi-only'), robot: { state: 'none', ssid: null, ip: null }, nets: null, scanning: false },
  pairing: [],
};
const fakeNets = [
  { ssid: 'Home-5G', rssi: -48, lock: true },
  { ssid: 'Home', rssi: -57, lock: true },
  { ssid: 'Cafe Guest', rssi: -69, lock: false },
  { ssid: 'TP-LINK_3F2A', rssi: -81, lock: true },
];
// --pairing：有一个机器人经 Wi-Fi 请求配对。
if (flag('--pairing')) {
  state.pairing = [{ id: 'p1', code: '4821', name: 'stackchan', addr: '192.168.1.37', expiresAt: now() + 110 }];
}
// --wifi-only：机器人经 Wi-Fi 在线，没有插 USB。
if (flag('--wifi-only')) {
  state.conns = [{ id: 'ws#1', kind: 'ws', online: true, fw: '0.3.0', bat: 72 }];
  state.wifi.robot = { state: 'up', ssid: 'Home-5G', ip: '192.168.1.37' };
}
// --scanned：已经扫过一次，列表里有网络。
if (flag('--scanned')) state.wifi.nets = fakeNets;

// --empty：没有额度、会话、语音记录，机器人也没上报过设置（看空状态用）。
if (flag('--empty')) {
  state.quota = [];
  state.sessions = [];
  state.asks = [];
  state.voice = { state: 'idle', target: null, project: null, lastText: null, lastReply: null, lastMs: {}, err: null };
  state.settings.known = false;
}
// --listening：语音正在进行中。
if (flag('--listening')) {
  state.voice = { state: 'thinking', target: 'claude', project: 'macapp', lastText: '帮我看看测试为什么挂了', lastReply: null, lastMs: { stt: 540 }, err: null };
}

const subs = new Set();
const log = (s) => fs.appendFileSync(logFile, s + '\n');
const send = (c, obj) => c.write(JSON.stringify(obj) + '\n');
const broadcast = () => { for (const c of subs) send(c, state); };

function handle(c, m) {
  if (m.kind !== 'ctl') return send(c, { t: 'err', op: m.op ?? null, msg: '不是 ctl 消息' });
  switch (m.op) {
    case 'subscribe':
      subs.add(c);
      return send(c, state);
    case 'answer': {
      const ask = state.asks.find((a) => a.id === m.id);
      if (!ask) return send(c, { t: 'err', op: 'answer', msg: `没有这个授权：${m.id}` });
      if (!ask.opts.includes(m.choice)) return send(c, { t: 'err', op: 'answer', msg: `不允许的选项：${m.choice}` });
      state.asks = state.asks.filter((a) => a.id !== m.id);
      send(c, { t: 'ok', op: 'answer' });
      return broadcast();
    }
    case 'refresh':
      state.quota[0].win[0].pct = Math.min(100, state.quota[0].win[0].pct + 1);
      send(c, { t: 'ok', op: 'refresh' });
      return broadcast();
    case 'set':
      if (m.key === 'dnd' && typeof m.value === 'boolean') state.settings.dnd = m.value;
      else if (m.key === 'vol' && Number.isInteger(m.value) && m.value >= 0 && m.value <= 5) state.settings.vol = m.value;
      else return send(c, { t: 'err', op: 'set', msg: `不认识的设置：${m.key}=${JSON.stringify(m.value)}` });
      send(c, { t: 'ok', op: 'set' });
      return broadcast();
    case 'wifi-scan':
      state.wifi.scanning = true;
      send(c, { t: 'ok', op: 'wifi-scan' });
      broadcast();
      setTimeout(() => { state.wifi.scanning = false; state.wifi.nets = fakeNets; broadcast(); }, 1200);
      return;
    case 'wifi':
      if (typeof m.ssid !== 'string' || !m.ssid) return send(c, { t: 'err', op: 'wifi', msg: '缺少网络名称' });
      state.wifi.robot = { state: 'saved', ssid: m.ssid, ip: null };
      send(c, { t: 'ok', op: 'wifi' });
      broadcast();
      setTimeout(() => { state.wifi.robot = { state: 'up', ssid: m.ssid, ip: '192.168.1.37' }; broadcast(); }, 1500);
      return;
    case 'wifi-clear':
      state.wifi.robot = { state: 'cleared', ssid: null, ip: null };
      send(c, { t: 'ok', op: 'wifi-clear' });
      return broadcast();
    case 'pair': {
      if (!state.pairing.some((p) => p.id === m.id)) return send(c, { t: 'err', op: 'pair', msg: `没有这个配对请求：${m.id}` });
      state.pairing = state.pairing.filter((p) => p.id !== m.id);
      send(c, { t: 'ok', op: 'pair' });
      return broadcast();
    }
    case 'reload':
      return send(c, { t: 'ok', op: 'reload', applied: [], restart: [] });
    default:
      return send(c, { t: 'err', op: m.op ?? null, msg: '不认识的命令' });
  }
}

const server = net.createServer((c) => {
  let buf = '';
  c.setEncoding('utf8');
  c.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch { log(line); send(c, { t: 'err', op: null, msg: '不是 JSON' }); continue; }
      // 密码不进日志。
      log(m && typeof m.pass === 'string' ? JSON.stringify({ ...m, pass: '<隐去>' }) : line);
      try { handle(c, m); } catch { send(c, { t: 'err', op: null, msg: '不是 JSON' }); }
    }
  });
  c.on('close', () => subs.delete(c));
  c.on('error', () => subs.delete(c));
});
server.listen(sock, () => {
  fs.chmodSync(sock, 0o600);
  console.log(`假 bridge 在 ${sock}，日志 ${logFile}，pid ${process.pid}`);
});
const quit = () => { try { fs.unlinkSync(sock); } catch {} process.exit(0); };
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
