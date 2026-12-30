/**
 * 安装类功能：hooks 写入、launchd 服务、串口自动发现、WebSocket 上的高帧率。全部在临时目录里做。
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { applyHooks, CLAUDE_EVENTS, CODEX_EVENTS, MARKER, addOurHooks, type ApplyHooksOptions } from '../src/install.js';
import { plistPath, plistXml, SERVICE_LABEL, serviceInstall, serviceStatus, serviceUninstall, type ServiceOptions } from '../src/service.js';
import type { Link, LinkHandler } from '../src/transport/link.js';
import { findUsbSerial, SerialTransport, type SerialPort } from '../src/transport/serial.js';
import { WsTransport } from '../src/transport/ws.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'stackchan-setup-'));

const ORIGINAL = {
  env: { FOO: 'bar' },
  permissions: { allow: ['Bash(ls:*)'] },
  hooks: {
    PermissionRequest: [{ hooks: [{ type: 'command', command: '"/Users/x/.config/iterm2/it2" handle-agent-hook' }] }],
    SubagentStop: [{ hooks: [{ type: 'command', command: 'echo done' }] }],
  },
  statusLine: { type: 'command', command: 'node dash.js' },
  model: 'opus',
};

const hookOpts = (settingsPath: string, over: Partial<ApplyHooksOptions> = {}): ApplyHooksOptions => ({
  agent: 'claude',
  settingsPath,
  nodePath: '/usr/local/bin/node',
  hookPath: '/opt/bridge/dist/src/hook.js',
  askTtlSec: 30,
  uninstall: false,
  ...over,
});

test('Claude 的事件列表里没有 Interrupt（Claude Code 2.1.322 不认这个名字）', () => {
  assert.ok(!(CLAUDE_EVENTS as readonly string[]).includes('Interrupt'));
  assert.equal(CLAUDE_EVENTS.length, 10);
  assert.ok((CODEX_EVENTS as readonly string[]).includes('Stop'));
});

test('--apply-hooks：只改 hooks，写前备份；再运行是「无需改动」；uninstall 回到原样', () => {
  const dir = tmp();
  const path = join(dir, 'settings.json');
  const originalText = JSON.stringify(ORIGINAL, null, 2) + '\n';
  writeFileSync(path, originalText, { mode: 0o640 });
  chmodSync(path, 0o640);

  const r = applyHooks(hookOpts(path, { now: new Date('2026-12-29T01:02:03Z') }));
  assert.equal(r.changed, true);
  assert.equal(r.backupPath, `${path}.stackchan-backup-20261229-010203`);
  assert.equal(readFileSync(r.backupPath!, 'utf8'), originalText, '备份与原文件逐字相同');
  assert.deepEqual([...r.events].sort(), [...CLAUDE_EVENTS].sort());
  const after = JSON.parse(readFileSync(path, 'utf8')) as typeof ORIGINAL & { hooks: Record<string, { hooks: { command: string }[] }[]> };
  assert.deepEqual(Object.keys(after), Object.keys(ORIGINAL), '键和顺序不变');
  assert.deepEqual({ ...after, hooks: null }, { ...ORIGINAL, hooks: null }, '其他键一个没变');
  assert.deepEqual(after.hooks.PermissionRequest![0], ORIGINAL.hooks.PermissionRequest[0], '别人的 hook 原样在前');
  assert.ok(after.hooks.PermissionRequest![1]!.hooks[0]!.command.endsWith(`claude ${MARKER}`));
  assert.deepEqual(after.hooks.SubagentStop, ORIGINAL.hooks.SubagentStop, '我们不用的事件不动');
  assert.equal(after.hooks.Interrupt, undefined);
  assert.equal(statSync(path).mode & 0o777, 0o640, '权限不变');
  assert.deepEqual(Object.keys(after.hooks).slice(0, 2), ['PermissionRequest', 'SubagentStop'], '原有事件的顺序不变');

  // 再运行：无需改动，不再备份
  const again = applyHooks(hookOpts(path));
  assert.equal(again.changed, false);
  assert.equal(again.message, '无需改动');
  assert.equal(again.events.length, 10);
  assert.equal(readdirSync(dir).filter((f) => f.includes('stackchan-backup')).length, 1);

  // 旧脚本装的版本键顺序可能不同：只要内容一样也是「无需改动」
  const shuffled = { ...after, hooks: Object.fromEntries(Object.entries(after.hooks).reverse()) };
  writeFileSync(path, JSON.stringify(shuffled, null, 2) + '\n');
  assert.equal(applyHooks(hookOpts(path)).changed, false);

  // 以前装进去的 Interrupt 会在下次 install 时清掉
  const withInterrupt = { ...after, hooks: { ...after.hooks, Interrupt: [{ hooks: [{ type: 'command', command: `x ${MARKER}` }] }] } };
  writeFileSync(path, JSON.stringify(withInterrupt, null, 2) + '\n');
  assert.equal(applyHooks(hookOpts(path)).changed, true);
  assert.equal((JSON.parse(readFileSync(path, 'utf8')) as typeof after).hooks.Interrupt, undefined);

  // 同一秒内的第二次备份不覆盖第一份
  const fixed = new Date('2026-12-29T01:02:03Z');
  const un = applyHooks(hookOpts(path, { uninstall: true, now: fixed }));
  assert.equal(un.backupPath, `${path}.stackchan-backup-20261229-010203-2`);
  assert.equal(readFileSync(`${path}.stackchan-backup-20261229-010203`, 'utf8'), originalText, '第一份备份还在');
  assert.equal(un.changed, true);
  assert.deepEqual(un.events, []);
  assert.equal(readFileSync(path, 'utf8'), originalText, '卸载后与原文件逐字相同');
  assert.equal(applyHooks(hookOpts(path, { uninstall: true })).changed, false);
  rmSync(dir, { recursive: true, force: true });
});

test('--apply-hooks：文件损坏时什么都不动；Codex 的 hooks.json 不存在时新建', () => {
  const dir = tmp();
  const bad = join(dir, 'settings.json');
  writeFileSync(bad, '{ "hooks": ');
  assert.throws(() => applyHooks(hookOpts(bad)));
  assert.equal(readFileSync(bad, 'utf8'), '{ "hooks": ');
  assert.deepEqual(readdirSync(dir), ['settings.json']);

  const codex = join(dir, 'codex', 'hooks.json');
  const r = applyHooks(hookOpts(codex, { agent: 'codex' }));
  assert.equal(r.changed, true);
  assert.equal(r.backupPath, null);
  const doc = JSON.parse(readFileSync(codex, 'utf8')) as { hooks: Record<string, { hooks: Record<string, unknown>[] }[]> };
  assert.deepEqual(Object.keys(doc), ['hooks']);
  assert.deepEqual(Object.keys(doc.hooks).sort(), [...CODEX_EVENTS].sort());
  assert.equal(doc.hooks.Stop![0]!.hooks[0]!.async, undefined, 'Codex 的 hook 不用 async');
  assert.equal(doc.hooks.PermissionRequest![0]!.hooks[0]!.timeout, 45);
  assert.equal(applyHooks(hookOpts(codex, { agent: 'codex' })).changed, false);
  // 卸载：文件留着，hooks 键去掉
  assert.equal(applyHooks(hookOpts(codex, { agent: 'codex', uninstall: true })).changed, true);
  assert.deepEqual(JSON.parse(readFileSync(codex, 'utf8')), {});
  // 没有文件时卸载：不新建
  const none = join(dir, 'none.json');
  assert.equal(applyHooks(hookOpts(none, { uninstall: true })).changed, false);
  assert.equal(existsSync(none), false);
  rmSync(dir, { recursive: true, force: true });
});

test('addOurHooks：Codex 在别人的条目后面追加，不改变已有条目的下标（Codex 的信任记录按下标存）', () => {
  const existing = { SessionStart: [{ hooks: [{ type: 'command', command: 'a' }] }, { hooks: [{ type: 'command', command: 'b' }] }], Stop: [{ hooks: [{ type: 'command', command: 'c' }] }] };
  const out = addOurHooks(existing, { agent: 'codex', nodePath: 'node', hookPath: 'hook.js', askTtlSec: 30 });
  assert.deepEqual(out.SessionStart!.slice(0, 2), existing.SessionStart);
  assert.equal(out.SessionStart!.length, 3);
  assert.deepEqual(out.Stop![0], existing.Stop[0]);
});

// ---- launchd ----

const svc = (dir: string, over: Partial<ServiceOptions> = {}): ServiceOptions & { out: string[]; calls: string[][] } => {
  const out: string[] = [];
  const calls: string[][] = [];
  return {
    node: '/opt/homebrew/bin/node',
    cli: '/Users/x/proj & co/bridge/dist/src/cli.js',
    home: join(dir, 'home'),
    plistDir: join(dir, 'LaunchAgents'),
    customHome: true,
    print: (l) => out.push(l),
    launchctl: (a) => (calls.push(a), { ok: true, out: '' }),
    out,
    calls,
    ...over,
  };
};

test('plist：RunAtLoad、KeepAlive、日志路径、转义', () => {
  const x = plistXml({ node: '/opt/homebrew/bin/node', cli: '/Users/x/proj & co/bridge/dist/src/cli.js', home: '/Users/x/.stackchan-agent', customHome: false });
  assert.match(x, new RegExp(`<key>Label</key>\\s*<string>${SERVICE_LABEL}</string>`));
  assert.match(x, /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>\/Users\/x\/proj &amp; co\/bridge\/dist\/src\/cli.js<\/string>\s*<string>start<\/string>\s*<\/array>/);
  assert.match(x, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(x, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.equal(x.split('<string>/Users/x/.stackchan-agent/logs/bridge.log</string>').length, 3, '标准输出和标准错误都写到 bridge.log');
  assert.match(x, /<key>PATH<\/key>\s*<string>\/opt\/homebrew\/bin:/);
  assert.ok(!x.includes('STACKCHAN_AGENT_HOME'), '默认状态目录不用写环境变量');
  assert.ok(plistXml({ node: 'n', cli: 'c', home: '/tmp/h', customHome: true }).includes('<key>STACKCHAN_AGENT_HOME</key>\n    <string>/tmp/h</string>'));
});

test('service install / status / uninstall：--plist-dir 只写文件不碰 launchd；--dry-run 什么都不写', () => {
  const dir = tmp();
  const dry = svc(dir, { dryRun: true });
  assert.equal(serviceInstall(dry), true);
  assert.equal(existsSync(join(dir, 'LaunchAgents')), false);
  assert.equal(existsSync(join(dir, 'home')), false);
  assert.ok(dry.out.join('\n').includes('launchctl bootstrap gui/'));
  assert.deepEqual(dry.calls, []);

  const o = svc(dir);
  assert.equal(serviceInstall(o), true);
  const plist = plistPath(o);
  assert.equal(plist, join(dir, 'LaunchAgents', `${SERVICE_LABEL}.plist`));
  assert.equal(readFileSync(plist, 'utf8'), plistXml(o));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'home', 'install.json'), 'utf8')), { node: o.node, cli: o.cli });
  assert.ok(statSync(join(dir, 'home', 'logs')).isDirectory());
  assert.deepEqual(o.calls, [], '不是真正的 LaunchAgents 目录：不调用 launchctl');
  assert.deepEqual(serviceStatus(o), { plist, installed: true, loaded: null, pid: null, state: null, log: join(dir, 'home', 'logs', 'bridge.log') });

  assert.equal(serviceUninstall(svc(dir, { dryRun: true })), true);
  assert.equal(existsSync(plist), true);
  serviceUninstall(o);
  assert.equal(existsSync(plist), false);
  assert.equal(serviceStatus(o).installed, false);
  assert.deepEqual(o.calls, []);
  rmSync(dir, { recursive: true, force: true });
});

// ---- 串口自动发现 ----

class Rec implements LinkHandler {
  events: string[] = [];
  onOpen(link: Link): void {
    this.events.push(`open ${link.id}`);
  }
  onLine(_l: Link, line: string): void {
    this.events.push(`line ${line}`);
  }
  onClose(link: Link): void {
    this.events.push(`close ${link.id}`);
  }
}

test('串口 auto：没有设备时等着重试，插上后自动连上，拔掉再插也行', async () => {
  let devices: string[] = [];
  const opened: string[] = [];
  const ports: PassThrough[] = [];
  const logs: string[] = [];
  const rec = new Rec();
  const t = new SerialTransport(
    'auto',
    115200,
    async (path): Promise<SerialPort> => {
      opened.push(path);
      const r = new PassThrough();
      ports.push(r);
      return { readable: r, writable: new PassThrough(), close: () => r.destroy() };
    },
    10,
    (m) => logs.push(m),
    () => devices,
  );
  await t.start(rec);
  await sleep(50);
  assert.deepEqual(opened, [], '没有设备时不去打开任何东西');
  assert.equal(logs.filter((l) => l.includes('没有找到')).length, 1, '等待只记一次日志');
  assert.match(t.describe(), /auto（还没找到设备）/);

  devices = ['/dev/cu.usbmodem2101', '/dev/cu.usbmodem9'];
  await sleep(60);
  assert.deepEqual(opened, ['/dev/cu.usbmodem2101']);
  assert.deepEqual(rec.events, ['open serial#1']);
  assert.match(t.describe(), /auto（\/dev\/cu\.usbmodem2101）/);

  devices = [];
  ports[0]!.destroy(); // 拔掉
  await sleep(40);
  assert.deepEqual(rec.events, ['open serial#1', 'close serial#1']);
  devices = ['/dev/cu.usbmodem1101']; // 换了个口插回来
  await sleep(60);
  assert.deepEqual(opened, ['/dev/cu.usbmodem2101', '/dev/cu.usbmodem1101']);
  assert.equal(rec.events.at(-1), 'open serial#2');
  await t.stop();
});

test('findUsbSerial：只认 cu.usbmodem*', () => {
  const dir = tmp();
  for (const n of ['cu.usbmodem2101', 'tty.usbmodem2101', 'cu.Bluetooth-Incoming-Port', 'cu.usbmodem1101']) writeFileSync(join(dir, n), '');
  assert.deepEqual(findUsbSerial(dir), [`${dir}/cu.usbmodem1101`, `${dir}/cu.usbmodem2101`]);
  assert.deepEqual(findUsbSerial(join(dir, 'nope')), []);
  rmSync(dir, { recursive: true, force: true });
});

// ---- WebSocket 上的音频帧率 ----

test('WebSocket：双向各 500 帧音频（实时的 10 倍速）不丢、不乱序', async () => {
  const got: string[] = [];
  let link: Link | undefined;
  const t = new WsTransport({ host: '127.0.0.1', port: 0, key: 'k'.repeat(32) });
  await t.start({ onOpen: (l) => (link = l), onLine: (_l, line) => got.push(line), onClose: () => {} });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${t.port}`, { headers: { Authorization: `Bearer ${'k'.repeat(32)}` } });
    await once(ws, 'open');
    const down: string[] = [];
    ws.on('message', (d: Buffer) => down.push(d.toString()));
    const frame = (i: number): string => {
      const b = Buffer.alloc(640);
      b.writeUInt32LE(i, 0);
      return `{"t":"au","d":"${b.toString('base64')}"}`;
    };
    const N = 500;
    for (let i = 0; i < N; i++) {
      ws.send(frame(i) + '\n');
      assert.equal(link!.send(frame(i) + '\n'), true);
      if (i % 5 === 4) await sleep(2); // 2 ms 发 5 帧，实时是 100 ms 发 5 帧
    }
    const end = Date.now() + 3000;
    while ((got.length < N || down.length < N) && Date.now() < end) await sleep(10);
    assert.equal(got.length, N);
    assert.equal(down.length, N);
    for (const i of [0, 1, 250, 499]) {
      assert.equal(got[i], frame(i));
      assert.equal(down[i], frame(i) + '\n');
    }
    ws.terminate();
  } finally {
    await t.stop();
  }
});
