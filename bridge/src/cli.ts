#!/usr/bin/env node
/**
 * stackchan-agent：bridge 的命令行入口。
 *
 *   start      前台运行 bridge
 *   status     查看正在运行的 bridge 的状态
 *   quota      取一次额度并打印（不需要 bridge 在运行）
 *   install    打印将要对 hooks 配置和 statusLine 做的改动；--apply-hooks / --apply-statusline 才真正写
 *   uninstall  同上，方向相反
 *   service    开机自启（launchd）：install | uninstall | status | restart
 *   wifi-setup 把 Wi-Fi 名称、密码和配对信息经 USB 发给机器人
 *   ota        无线升级机器人的固件（机器人经 Wi-Fi 来拉）
 *   ctl        给运行中的 bridge 发一条控制请求（调试用；dbg / shot 是给机器人发调试命令和截屏）
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeChat, CodexChat, voiceHookCommand } from './voice/chat.js';
import { VoiceEngine } from './voice/engine.js';
import { WhisperCliStt } from './voice/stt.js';
import { SayTts } from './voice/tts.js';
import { Bridge } from './bridge.js';
import { agentHome, bridgeLogPath, claudeQuotaPath, configPath, ensureHome, loadPairingKey, mergeConfig, pairingKeyPath, socketPath, loadConfig, type Config } from './config.js';
import { CtlHub, integrationDetector, type ReloadResult } from './ctl.js';
import { startHookServer } from './hooks/server.js';
import { addOurHooks, applyHooks, applyStatusLine, eventsFor, hooksDiff, jsonDiff, removeOurHooks, unwrapStatusLine, wrapStatusLine, type PlanOptions } from './install.js';
import { log } from './log.js';
import { OTA_TIMEOUT_MS, OTA_WHY_TEXT, OtaManager, type CtlOta } from './ota.js';
import { rgb565Png } from './png.js';
import type { QuotaMsg } from './protocol.js';
import { ClaudeProvider, readClaudeCredentials } from './providers/claude.js';
import { ClaudeQuotaStore, parseStatuslineRateLimits } from './providers/claude-store.js';
import { CodexProvider } from './providers/codex.js';
import { QuotaPoller } from './providers/poller.js';
import type { QuotaProvider } from './providers/types.js';
import type { Transport } from './transport/link.js';
import { DnsSdAdvertiser } from './transport/mdns.js';
import { SerialTransport } from './transport/serial.js';
import { isLanAddress, isLoopbackHost, WsTransport } from './transport/ws.js';
import { PairingManager } from './pairing.js';
import { serviceInstall, serviceRestart, serviceStatus, serviceUninstall, writeInstallInfo, type ServiceOptions } from './service.js';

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

function applyArgs(cfg: Config, args: Record<string, string | true>): Config {
  if (typeof args.serial === 'string') cfg.serial.path = args.serial;
  if (args['no-serial'] === true) cfg.serial.path = null;
  if (typeof args.baud === 'string') cfg.serial.baud = Number(args.baud);
  if (args['no-ws'] === true) cfg.ws.enabled = false;
  if (typeof args['ws-port'] === 'string') cfg.ws.port = Number(args['ws-port']);
  if (typeof args['ws-host'] === 'string') cfg.ws.host = args['ws-host'];
  if (typeof args['ask-ttl'] === 'string') cfg.askTtlSec = Number(args['ask-ttl']);
  if (typeof args.poll === 'string') cfg.pollSec = Math.max(30, Number(args.poll));
  return cfg;
}

function providers(cfg: Config): QuotaProvider[] {
  const list: QuotaProvider[] = [];
  if (cfg.providers.claude) list.push(new ClaudeProvider(() => readClaudeCredentials(cfg.claudeKeychainService)));
  if (cfg.providers.codex) list.push(new CodexProvider());
  return list;
}

function fmtQuota(q: QuotaMsg): string {
  const wins = q.win
    .map((w) => `${w.id} ${w.pct}%${w.reset ? `（${new Date(w.reset * 1000).toLocaleString()} 重置）` : ''}`)
    .join('，');
  const flags = `${q.stale ? ' [陈旧]' : ''}${q.err === 'auth' ? ` [需要在电脑上运行一次 ${q.src}]` : ''}`;
  return `${q.src.padEnd(6)} ${wins || '（无数据）'}${flags}`;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(HERE, 'cli.js');

function bridgeVersion(): string {
  try {
    const v = (JSON.parse(readFileSync(join(HERE, '..', '..', 'package.json'), 'utf8')) as { version?: unknown }).version;
    return typeof v === 'string' ? v : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 把配置摊平成「a.b.c → JSON 文本」，用来比较两份配置哪些键变了。 */
function flatten(v: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, x] of Object.entries(v)) flatten(x, prefix ? `${prefix}.${k}` : k, out);
  } else out.set(prefix, JSON.stringify(v ?? null));
  return out;
}

function setPath(obj: unknown, path: string, value: unknown): void {
  const keys = path.split('.');
  let o = obj as Record<string, unknown>;
  for (const k of keys.slice(0, -1)) o = o[k] as Record<string, unknown>;
  o[keys[keys.length - 1]!] = value;
}

/** 这些配置键 `ctl reload` 之后立即生效；其余的要重启 bridge。 */
const HOT_KEYS = [/^askTtlSec$/, /^allowMacApproval$/, /^remoteApprove\./, /^voice\.project\./, /^voice\.defaultTarget$/, /^statuslineCommand$/];

/** 读 config.json；不存在按空配置算，不是合法 JSON 则抛错。 */
function readConfigFile(): Config {
  if (!existsSync(configPath())) return mergeConfig(null);
  return mergeConfig(JSON.parse(readFileSync(configPath(), 'utf8')));
}

/** 本机的局域网 IPv4 地址，优先 en0（Mac 的 Wi-Fi）。 */
export function lanAddress(): string | null {
  const all: { name: string; addr: string }[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal && isLanAddress(a.address) && !a.address.startsWith('169.254.')) all.push({ name, addr: a.address });
  }
  return (all.find((a) => a.name === 'en0') ?? all[0])?.addr ?? null;
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** launchd 把输出一直追加到同一个文件：启动时太大了就留一份旧的再清空。 */
function rotateLog(): void {
  try {
    const p = bridgeLogPath();
    if (statSync(p).size < 10 * 1024 * 1024) return;
    copyFileSync(p, `${p}.1`);
    truncateSync(p, 0);
  } catch {
    // 没有日志文件，或不是由 launchd 启动
  }
}

async function cmdStart(args: Record<string, string | true>): Promise<void> {
  const cfg = applyArgs(loadConfig(), args);
  /** 上一次从文件读到的配置（不含命令行参数），reload 时拿它比较。 */
  let fileCfg = loadConfig();
  ensureHome();
  rotateLog();
  const startedAt = Math.floor(Date.now() / 1000);
  const transports: Transport[] = [];
  let poller: QuotaPoller | undefined;
  let hub: CtlHub | undefined;

  const bridge = new Bridge({
    config: cfg,
    log: (m) => log('bridge', m),
    onRefresh: () => poller?.refreshNow(),
    onChange: () => hub?.notify(),
  });

  /** 项目模式语音：配置里写死的目录，或最近活跃会话的工作目录。 */
  const projectDir = (): string | null => {
    const p = cfg.voice.project;
    if (!p.enabled) return null;
    const d = p.dir ?? bridge.recentProjectDir(p.recentSec * 1000);
    return d && isDir(d) ? d : null;
  };

  // Claude 额度有两个来源（OAuth 接口、状态栏数据），经 store 合并后再推给机器人。
  const store = new ClaudeQuotaStore(claudeQuotaPath(), cfg.statuslineStaleSec * 1000);
  let lastClaude = '';
  const emitClaude = (): void => {
    const msg = store.current(Date.now());
    const key = JSON.stringify(msg);
    if (key === lastClaude) return;
    lastClaude = key;
    bridge.setQuota(msg);
  };
  if (store.load()) {
    log('quota', 'claude: 读回上次保存的额度');
    emitClaude();
  }
  poller = new QuotaPoller(
    providers(cfg),
    cfg.pollSec,
    (q) => {
      if (q.src !== 'claude') return bridge.setQuota(q);
      store.applyOauth(q, Date.now());
      emitClaude();
    },
    (m) => log('quota', m),
  );
  let statuslineLogged = false;
  const onStatusline = (raw: unknown): void => {
    const win = parseStatuslineRateLimits(raw);
    if (!win || !store.applyStatusline(win, Date.now())) return;
    if (!statuslineLogged) log('quota', `claude（状态栏）: ${win.map((w) => `${w.id} ${w.pct}%`).join(', ')}`);
    statuslineLogged = true;
    emitClaude();
  };
  // 陈旧标记和窗口过期是随时间变化的，定期重算一次。
  const staleTimer = setInterval(emitClaude, 30_000);
  staleTimer.unref();

  // 语音对话：这一块怎么出错都不影响上面的额度和提示。
  let voice: VoiceEngine | undefined;
  if (cfg.voice.enabled) {
    try {
      const v = cfg.voice;
      mkdirSync(v.chatDir, { recursive: true, mode: 0o700 });
      voice = new VoiceEngine({
        stt: new WhisperCliStt({ bin: v.whisperBin, model: v.model, lang: v.lang, prompt: v.sttPrompt }),
        tts: new SayTts({ bin: v.sayBin, voice: v.sayVoice, voiceEn: v.sayVoiceEn }),
        chat: {
          claude: new ClaudeChat({
            bin: v.claudeBin,
            cwd: v.chatDir,
            model: v.claudeModel,
            // 允许动手时，语音子进程的写操作经这个 hook 回到本进程变成授权卡片。
            voiceHook: () => ({ command: voiceHookCommand(process.execPath, join(HERE, 'hook.js')), timeoutSec: cfg.askTtlSec + 15 }),
          }),
          codex: new CodexChat({ bin: v.codexBin, cwd: v.chatDir, model: v.codexModel, effort: v.codexEffort }),
        },
        send: (linkId, msg) => bridge.sendTo(linkId, msg),
        log: (m) => log('voice', m),
        vad: { silenceMs: v.silenceMs, maxMs: v.maxSec * 1000, noSpeechMs: v.noSpeechSec * 1000, minRms: v.vadMinRms },
        sessionIdleMs: v.sessionIdleSec * 1000,
        fallbackToCodex: v.fallbackToCodex,
        defaultTarget: () => cfg.voice.defaultTarget,
        projectDir,
        onChange: () => hub?.notify(),
        allowWrite: () => cfg.voice.project.allowWrite,
        permission: (req) => bridge.requestVoicePermission(req),
        endPermission: () => bridge.endVoiceSession(),
      });
      bridge.setVoice(voice);
      log('voice', existsSync(v.model) ? `已开启（模型 ${v.model}）` : `已开启，但识别模型不在：${v.model}`);
    } catch (e) {
      log('voice', `没能开启: ${e instanceof Error ? e.message : 'error'}`);
    }
  }

  const reload = (): ReloadResult | { error: string } => {
    let next: Config;
    try {
      next = readConfigFile();
    } catch {
      return { error: 'config.json 不是合法的 JSON，配置没有改动' };
    }
    const before = flatten(fileCfg);
    const after = flatten(next);
    const applied: string[] = [];
    const restart: string[] = [];
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(key) === after.get(key)) continue;
      if (HOT_KEYS.some((re) => re.test(key))) {
        const raw = after.get(key);
        setPath(cfg, key, raw === undefined ? null : JSON.parse(raw));
        applied.push(key);
      } else restart.push(key);
    }
    fileCfg = next;
    log('ctl', `重新读取配置：生效 ${applied.length} 项${restart.length ? `，需重启 ${restart.length} 项（${restart.join('、')}）` : ''}`);
    return { applied: applied.sort(), restart: restart.sort() };
  };

  /** 告诉机器人的本机地址：ws.host 写的是具体地址就用它，否则取本机的局域网地址。 */
  const advertisedHost = (): string | null => (cfg.ws.host !== '0.0.0.0' && cfg.ws.host !== '::' ? cfg.ws.host : lanAddress());

  /** Wi-Fi 配对：密码只在这个函数里经过，不落盘、不进日志。 */
  const wifi = (ssid: string, pass: string, hostArg: string | null) => {
    if (!cfg.ws.enabled) return { ok: false as const, msg: 'WebSocket 没有开启（ws.enabled）' };
    if (isLoopbackHost(cfg.ws.host)) return { ok: false as const, msg: `WebSocket 现在只监听本机（ws.host=${cfg.ws.host}）。先把 config.json 的 ws.host 改成 0.0.0.0 并重启 bridge` };
    const host = hostArg ?? advertisedHost();
    if (!host) return { ok: false as const, msg: '没找到本机的局域网地址，用 --host 指定' };
    const key = loadPairingKey(true)!;
    const r = bridge.sendWifi({ t: 'wifi', ssid, pass, host, port: cfg.ws.port, key });
    return r.ok ? { ok: true as const, host, port: cfg.ws.port } : r;
  };

  // 没有 USB 时的配对：机器人不带密钥连 /pair，用户在 Mac 面板上确认后才发密钥。只在监听局域网时开放。
  const lan = cfg.ws.enabled && !isLoopbackHost(cfg.ws.host);
  const mdnsOn = lan && cfg.ws.mdns;
  const pairing = new PairingManager({ key: () => loadPairingKey(true)!, onChange: () => hub?.notify(), log: (m) => log('pair', m) });

  // 无线升级：机器人经 Wi-Fi 来这个端口拉固件，所以也要监听局域网。
  const ota = new OtaManager({
    link: () => bridge.primaryLink(),
    send: (linkId, msg) => bridge.sendTo(linkId, msg),
    pendingAsks: () => bridge.status().pendingAsks,
    voiceBusy: () => (voice?.status().state ?? 'idle') !== 'idle',
    net: () => ({ enabled: cfg.ws.enabled, lan, host: lan ? advertisedHost() : null, port: cfg.ws.port }),
    log: (m) => log('ota', m),
    onChange: () => hub?.notify(),
  });
  bridge.setOta(ota);

  hub = new CtlHub({
    ota,
    net: () => ({ lan, mdns: mdnsOn }),
    pairing: () => pairing.list(),
    pair: (id, allow) => pairing.answer(id, allow),
    bridge,
    version: bridgeVersion(),
    startedAt,
    voice: () => voice?.status() ?? null,
    defaultTarget: () => cfg.voice.defaultTarget,
    integrations: integrationDetector(join(homedir(), '.claude', 'settings.json'), join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'hooks.json')),
    refresh: () => poller?.refreshNow(),
    reload,
    wifi,
  });

  const server = await startHookServer(bridge, socketPath(), {
    extraStatus: () => ({ poll: poller?.status(), transports: transports.map((t) => t.describe()), claudeSource: store.info(), voice: voice?.status() ?? null }),
    onStatusline,
    ctl: hub,
    voicePermission: (token, event) => voice?.onPermission(token, event) ?? { done: Promise.resolve({ allow: false, reason: '语音没有开启' }), cancel: () => {} },
  });
  log('hooks', `监听 ${socketPath()}`);
  // 菜单栏程序靠 install.json 找到 node 和 CLI。
  try {
    writeInstallInfo(agentHome(), { node: process.execPath, cli: CLI_PATH });
  } catch {
    // 写不了不影响运行
  }

  if (cfg.serial.path) transports.push(new SerialTransport(cfg.serial.path, cfg.serial.baud, undefined, undefined, (m) => log('serial', m)));
  if (cfg.ws.enabled) {
    const key = loadPairingKey(true)!;
    const wsOpts: ConstructorParameters<typeof WsTransport>[0] = { host: cfg.ws.host, port: cfg.ws.port, key, log: (m) => log('ws', m), pairing, lan, firmware: ota };
    if (mdnsOn) {
      wsOpts.mdns = new DnsSdAdvertiser();
      log('ws', 'mDNS 广播 _stackchan-agent._tcp');
    } else if (cfg.ws.mdns) log('ws', 'ws.mdns 开着，但 WebSocket 只监听本机，不广播');
    transports.push(new WsTransport(wsOpts));
  }
  for (const t of transports) {
    await t.start(bridge);
    log('transport', t.describe());
  }
  if (cfg.ws.enabled) log('ws', `配对密钥在 ${pairingKeyPath()}`);

  bridge.start();
  poller.start();

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    log('bridge', '退出');
    // 先定好保底退出：下面任何一步抛错或卡住，进程也必须退出，否则 launchd 不会重新拉起。
    // 直接读设备文件的串口在线程池里有一个阻塞的 read，process.exit 会等它而永远退不出去，
    // 所以清理做完后用 SIGKILL 结束自己（launchd 会按 KeepAlive 重新拉起）。
    const die = (): void => {
      try {
        process.kill(process.pid, 'SIGKILL');
      } catch {
        process.exit(0);
      }
    };
    setTimeout(die, 1500);
    const steps: Array<() => unknown> = [
      () => poller?.stop(),
      () => voice?.stop(),
      () => pairing.stop(),
      () => ota.stop(),
      () => hub?.stop(),
      () => bridge.stop(),
      () => server.close(),
      () => unlinkSync(socketPath()),
    ];
    for (const step of steps) {
      try {
        step();
      } catch (e) {
        log('bridge', `退出时出错（忽略）：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    void Promise.allSettled(transports.map((t) => Promise.resolve().then(() => t.stop()))).then(() => setTimeout(die, 100));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function request(req: unknown, timeoutMs = 3000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath());
    let buf = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('timeout'));
    }, timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'));
    sock.on('data', (c: string) => (buf += c));
    sock.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.on('close', () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buf));
      } catch {
        reject(new Error('bad reply'));
      }
    });
  });
}

async function cmdStatus(args: Record<string, string | true>): Promise<void> {
  let st: Record<string, unknown>;
  try {
    st = (await request({ kind: 'status' })) as Record<string, unknown>;
  } catch {
    console.log(`bridge 没有在运行（${socketPath()}）`);
    process.exitCode = 1;
    return;
  }
  if (args.json === true) {
    console.log(JSON.stringify(st, null, 2));
    return;
  }
  const links = st.links as { id: string; online: boolean; fw?: string; bat?: number; pwr?: string }[];
  console.log('bridge 正在运行');
  console.log(`传输: ${(st.transports as string[]).join('，') || '（无）'}`);
  console.log('连接:');
  if (links.length === 0) console.log('  （没有机器人连接）');
  for (const l of links) console.log(`  ${l.id} ${l.online ? '在线' : '已连接但未握手'}${l.fw ? ` 固件 ${l.fw}` : ''}${l.bat !== undefined ? ` 电量 ${l.bat}%` : ''}${l.pwr === 'chg' ? '（充电中）' : l.pwr === 'full' ? '（已充满）' : ''}`);
  console.log('额度:');
  const cs = st.claudeSource as { source: string | null; atMs: number } | undefined;
  for (const q of st.quotas as QuotaMsg[]) {
    const from = q.src === 'claude' && cs?.source ? `  ← ${cs.source === 'statusline' ? '状态栏' : 'OAuth 接口'}，${fmtAge(cs.atMs)}前` : '';
    console.log(`  ${fmtQuota(q)}${from}`);
  }
  console.log('会话:');
  const sessions = st.sessions as { id: string; src: string; name: string; state: string }[];
  if (sessions.length === 0) console.log('  （无）');
  for (const s of sessions) console.log(`  ${s.id} ${s.src} ${s.name} ${s.state}`);
  console.log(`待答授权: ${String(st.pendingAsks)}`);
}

function fmtAge(atMs: number): string {
  const s = Math.max(0, Math.round((Date.now() - atMs) / 1000));
  return s < 90 ? `${s} 秒` : s < 5400 ? `${Math.round(s / 60)} 分钟` : `${Math.round(s / 3600)} 小时`;
}

async function cmdQuota(): Promise<void> {
  const cfg = loadConfig();
  for (const p of providers(cfg)) {
    const r = await p.fetch();
    if (r.ok) console.log(fmtQuota({ t: 'quota', src: p.src, win: r.win, stale: false }));
    else if (p.src === 'claude' && showSavedClaude(cfg, r.kind)) continue;
    else console.log(`${p.src.padEnd(6)} 失败: ${r.kind}${r.kind === 'error' ? ` (${r.detail})` : ''}${r.kind === 'rate' && r.retryAfterSec !== undefined ? ` (retry-after ${r.retryAfterSec}s)` : ''}`);
  }
}

/** OAuth 接口取不到时，退而显示状态栏来源落盘的值。 */
function showSavedClaude(cfg: Config, failure: string): boolean {
  const store = new ClaudeQuotaStore(claudeQuotaPath(), cfg.statuslineStaleSec * 1000);
  if (!store.load()) return false;
  const msg = store.current(Date.now());
  if (msg.win.length === 0) return false;
  const info = store.info();
  console.log(`${fmtQuota(msg)}  ← ${info.source === 'statusline' ? '状态栏' : 'OAuth 接口'}保存的值，${fmtAge(info.atMs)}前（OAuth 接口: ${failure}）`);
  return true;
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function cmdInstall(args: Record<string, string | true>, uninstall: boolean): void {
  if (args['apply-statusline'] === true) {
    // 只写 statusLine 这一处（带备份）。hooks 不写。
    const settingsPath = typeof args.settings === 'string' ? args.settings : join(homedir(), '.claude', 'settings.json');
    ensureHome();
    const r = applyStatusLine({
      settingsPath,
      configPath: configPath(),
      nodePath: process.execPath,
      scriptPath: join(HERE, 'statusline.js'),
      uninstall,
    });
    console.log(r.message);
    if (r.changed) {
      console.log(`改动的文件: ${settingsPath}（只有 "statusLine"）、${configPath()}（只有 "statuslineCommand"）`);
      if (r.backupPath) console.log(`备份: ${r.backupPath}`);
      console.log(uninstall ? '' : `还原: node ${fileURLToPath(import.meta.url)} uninstall --apply-statusline${r.backupPath ? `\n  或直接: cp "${r.backupPath}" "${settingsPath}"` : ''}`);
    }
    return;
  }
  const cfg = loadConfig();
  const hookPath = join(HERE, 'hook.js');
  const targets: { agent: 'claude' | 'codex'; path: string; label: string }[] = [
    { agent: 'claude', path: join(homedir(), '.claude', 'settings.json'), label: 'Claude Code' },
    { agent: 'codex', path: join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'hooks.json'), label: 'Codex' },
  ];
  if (args['apply-hooks'] === true) {
    // 真正写入 hooks：一次只动一家，只改目标文件的 "hooks" 一个键。
    const t = targets.find((x) => x.agent === args.agent);
    if (!t) {
      console.log('--apply-hooks 要同时指定 --agent claude 或 --agent codex');
      process.exitCode = 1;
      return;
    }
    const settingsPath = typeof args.settings === 'string' ? args.settings : t.path;
    if (!uninstall && !existsSync(hookPath)) {
      console.log(`找不到 ${hookPath}，先运行 npm run build`);
      process.exitCode = 1;
      return;
    }
    let r;
    try {
      r = applyHooks({ agent: t.agent, settingsPath, nodePath: process.execPath, hookPath, askTtlSec: cfg.askTtlSec, uninstall });
    } catch (e) {
      console.log(`没有完成: ${e instanceof Error ? e.message : 'error'}`);
      process.exitCode = 1;
      return;
    }
    if (!r.changed) {
      console.log(`无需改动: ${settingsPath}${uninstall ? '（里面没有我们的 hook）' : `（${t.label} 的 hook 已经装好，${r.events.length} 个事件）`}`);
      return;
    }
    console.log(`${uninstall ? '已移除' : '已安装'}: ${settingsPath}（只有 "hooks"）`);
    if (r.backupPath) console.log(`备份: ${r.backupPath}`);
    else console.log('（原来没有这个文件，是新建的，没有备份）');
    console.log(`事件: ${r.events.join('、') || '（无）'}`);
    if (!uninstall && t.agent === 'codex') console.log('注意：Codex 里新增的 hook 要先在 Codex 里用 /hooks 审核信任，之后才会运行。');
    return;
  }
  if (args.apply === true) {
    console.log('没有 --apply：hooks 用 --apply-hooks --agent claude|codex，状态栏用 --apply-statusline。下面只打印改动。\n');
  }
  console.log(uninstall ? '将要移除的改动（dry-run，没有写任何文件）：' : '将要做的改动（dry-run，没有写任何文件）：');
  for (const t of targets) {
    console.log(`\n=== ${t.label}: ${t.path} 的 "hooks" 段 ===`);
    const exists = existsSync(t.path);
    const doc = exists ? readJson(t.path) : {};
    if (!doc) {
      console.log('  文件不是合法 JSON，跳过。');
      continue;
    }
    if (!exists) console.log('  （文件不存在，将新建）');
    const o: PlanOptions = { agent: t.agent, nodePath: process.execPath, hookPath, askTtlSec: cfg.askTtlSec };
    const after = uninstall ? removeOurHooks(doc.hooks) : addOurHooks(doc.hooks, o);
    const diff = hooksDiff(doc.hooks, after);
    if (diff && !uninstall) {
      const events = eventsFor(t.agent);
      console.log(`  给这些事件各加一条 hook: ${events.join('、')}`);
      console.log(`  其中 PermissionRequest 同步等待应答（超时 ${cfg.askTtlSec + 15} 秒），其余 5 秒超时${t.agent === 'claude' ? '、后台运行' : ''}。\n`);
    }
    console.log(diff || '  （无需改动）');
  }

  // 状态栏：把现有命令换成包裹器，原命令记到 bridge 自己的 config.json。
  const settingsPath = targets[0]!.path;
  const settings = existsSync(settingsPath) ? readJson(settingsPath) : {};
  console.log(`\n=== Claude Code: ${settingsPath} 的 "statusLine" ===`);
  if (!settings) {
    console.log('  文件不是合法 JSON，跳过。');
  } else {
    const scriptPath = join(dirname(fileURLToPath(import.meta.url)), 'statusline.js');
    const plan = uninstall ? unwrapStatusLine(settings.statusLine, cfg.statuslineCommand) : wrapStatusLine(settings.statusLine, cfg.statuslineCommand, process.execPath, scriptPath);
    if (!plan.changed) {
      console.log('  （无需改动）');
    } else {
      console.log(jsonDiff(settings.statusLine, plan.statusLine));
      console.log(`\n=== bridge 自己的配置: ${configPath()} 的 "statuslineCommand" ===`);
      console.log(jsonDiff(cfg.statuslineCommand, plan.savedCommand) || '  （无需改动）');
    }
  }

  console.log('\n说明：');
  console.log('- 状态栏：原命令照常运行、输出不变，包裹器只是顺带把 rate_limits 转给 bridge。');
  console.log('- 只增删带 “# stackchan-hook” 标记的条目，其他 hook 原样保留。');
  console.log('- Codex 的 notify 不改：一轮结束用 Stop hook 得到。Codex 新增或改动的 hook 需要在 Codex 里用 /hooks 审核信任后才会运行。');
  console.log('- Claude Code 设置文件里的其他内容（env、permissions 等）不显示、不改动。');
  console.log('- 真正写入：install --apply-hooks --agent claude|codex（hooks）、install --apply-statusline（状态栏）。');
}

// ---- 控制通道的客户端 ----

/** 发一条 ctl 请求，读回一行回复。 */
function ctlRequest(req: Record<string, unknown>, timeoutMs = 5000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath());
    let buf = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('timeout'));
    }, timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ kind: 'ctl', ...req }) + '\n'));
    sock.on('data', (c: string) => {
      buf += c;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      clearTimeout(timer);
      sock.destroy();
      try {
        resolve(JSON.parse(buf.slice(0, i)) as Record<string, unknown>);
      } catch {
        reject(new Error('bad reply'));
      }
    });
    sock.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.on('close', () => {
      clearTimeout(timer);
      reject(new Error('closed'));
    });
  });
}

/** `ctl '<json>'` 或 `ctl <op> [--id … --choice … --key … --value …]`：调试用。subscribe 会一直打印快照。 */
async function cmdCtl(rest: string[], args: Record<string, string | true>): Promise<void> {
  const first = rest[0];
  if (!first) return usage();
  if (first === 'dbg' || first === 'shot') return cmdCtlDebug(first, rest.slice(1), args);
  let req: Record<string, unknown>;
  if (first.startsWith('{')) req = JSON.parse(first) as Record<string, unknown>;
  else {
    req = { op: first };
    for (const k of ['id', 'choice', 'key']) if (typeof args[k] === 'string') req[k] = args[k];
    if (typeof args.value === 'string') {
      try {
        req.value = JSON.parse(args.value);
      } catch {
        req.value = args.value;
      }
    }
  }
  if (typeof args.allow === 'string') req.allow = args.allow !== 'false';
  if (req.op === 'wifi') {
    console.log('Wi-Fi 配对请用 wifi-setup（密码不该出现在命令行里）。');
    process.exitCode = 1;
    return;
  }
  if (req.op !== 'subscribe') {
    try {
      const r = await ctlRequest(req);
      console.log(JSON.stringify(r));
      if (r.t === 'err') process.exitCode = 1;
    } catch {
      console.log(`bridge 没有在运行（${socketPath()}）`);
      process.exitCode = 1;
    }
    return;
  }
  await new Promise<void>((resolve) => {
    const sock = connect(socketPath());
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ kind: 'ctl', op: 'subscribe' }) + '\n'));
    sock.on('data', (c: string) => process.stdout.write(c));
    sock.on('error', () => {
      console.log(`bridge 没有在运行（${socketPath()}）`);
      process.exitCode = 1;
    });
    sock.on('close', () => resolve());
  });
}

/** `ctl dbg '<json>' [--wait 毫秒]` 和 `ctl shot <out.png> [--lcd]`：经 bridge 给机器人发调试命令。 */
async function cmdCtlDebug(op: 'dbg' | 'shot', rest: string[], args: Record<string, string | true>): Promise<void> {
  const bad = (msg: string): void => {
    console.log(msg);
    process.exitCode = 1;
  };
  let req: Record<string, unknown>;
  let timeoutMs: number;
  let out = '';
  if (op === 'dbg') {
    let msg: unknown;
    try {
      msg = JSON.parse(rest[0] ?? '');
    } catch {
      return bad(`用法: stackchan-agent ctl dbg '{"cmd":"info"}' [--wait 毫秒]`);
    }
    const waitMs = typeof args.wait === 'string' && Number.isFinite(Number(args.wait)) ? Number(args.wait) : 2000;
    req = { op, msg, waitMs };
    timeoutMs = waitMs + 5000;
  } else {
    out = rest.find((a) => !a.startsWith('--')) ?? (typeof args.lcd === 'string' ? args.lcd : '');
    if (!out) return bad('用法: stackchan-agent ctl shot <out.png> [--lcd]');
    req = { op, lcd: 'lcd' in args };
    timeoutMs = 20_000;
  }
  let r: Record<string, unknown>;
  try {
    r = await ctlRequest(req, timeoutMs);
  } catch {
    return bad(`bridge 没有在运行，或没有回复（${socketPath()}）`);
  }
  if (r.t !== 'ok') return bad(`没有完成: ${typeof r.msg === 'string' ? r.msg : '未知错误'}`);
  if (op === 'dbg') {
    const lines = Array.isArray(r.lines) ? (r.lines as unknown[]) : [];
    for (const l of lines) console.log(JSON.stringify(l));
    if (lines.length === 0) console.log('（没有收到回复）');
    return;
  }
  const w = Number(r.w);
  const h = Number(r.h);
  writeFileSync(out, rgb565Png(Buffer.from(String(r.d), 'base64'), w, h));
  console.log(`已保存 ${out}（${w}×${h}）`);
}

// ---- 无线升级 ----

/**
 * `ota <firmware.bin>`：把固件路径交给运行中的 bridge，然后订阅快照看进度，
 * 直到机器人重启回来（打印新旧版本号）或失败（退出码非零）。
 */
async function cmdOta(rest: string[]): Promise<void> {
  const file = rest.find((a) => !a.startsWith('--'));
  if (!file) {
    console.log('用法: stackchan-agent ota <firmware.bin>');
    process.exitCode = 1;
    return;
  }
  const path = resolvePath(file);
  if (!existsSync(path)) {
    console.log(`找不到固件文件: ${path}`);
    process.exitCode = 1;
    return;
  }
  await new Promise<void>((resolve) => {
    const sock = connect(socketPath());
    let buf = '';
    let id: number | null = null;
    let lastPct = -1;
    let rebooting = false;
    let ended = false;
    const tty = process.stdout.isTTY;
    const end = (code: number, msg?: string): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (tty && lastPct >= 0 && !rebooting) process.stdout.write('\n');
      if (msg) console.log(msg);
      process.exitCode = code;
      sock.destroy();
      resolve();
    };
    const timer = setTimeout(() => end(1, '超时：一直没有等到结果'), OTA_TIMEOUT_MS + 15_000);
    const onMsg = (m: Record<string, unknown>): void => {
      if (m.t === 'err') {
        return end(1, `没有开始升级: ${typeof m.msg === 'string' ? m.msg : '未知错误'}`);
      }
      if (m.t === 'ok' && m.op === 'ota') {
        id = Number(m.id);
        console.log(`固件 ${path}（${String(m.size)} 字节，sha256 ${String(m.sha256).slice(0, 12)}…）`);
        console.log(`机器人当前固件 ${typeof m.from === 'string' ? m.from : '未知'}，从 ${String(m.host)}:${String(m.port)} 下载`);
        sock.write(JSON.stringify({ kind: 'ctl', op: 'subscribe' }) + '\n');
        return;
      }
      if (m.t !== 'state' || id === null) return;
      const o = m.ota as CtlOta | undefined;
      if (!o) return;
      if (o.last && o.last.id === id) {
        if (o.last.ok) return end(0, `升级完成：固件 ${o.last.from ?? '未知'} → ${o.last.to ?? '未知'}`);
        const why = o.last.why ?? 'unknown';
        return end(1, `升级失败: ${OTA_WHY_TEXT[why] ?? why}（${why}）`);
      }
      if (o.id !== id) return;
      if (o.state === 'downloading' && o.pct !== null && o.pct !== lastPct) {
        lastPct = o.pct;
        process.stdout.write(tty ? `\r下载并写入 ${String(o.pct).padStart(3)}%` : `下载并写入 ${o.pct}%\n`);
      } else if (o.state === 'rebooting' && !rebooting) {
        if (tty && lastPct >= 0) process.stdout.write('\n');
        rebooting = true;
        console.log('校验通过，机器人正在重启，等它重新上线…');
      }
    };
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ kind: 'ctl', op: 'ota', path }) + '\n'));
    sock.on('data', (c: string) => {
      buf += c;
      for (;;) {
        const i = buf.indexOf('\n');
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          onMsg(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // 不是 JSON，忽略
        }
      }
    });
    sock.on('error', () => end(1, id === null ? `bridge 没有在运行（${socketPath()}）` : '和 bridge 的连接断了，不知道升级结果'));
    sock.on('close', () => end(1, '和 bridge 的连接断了，不知道升级结果'));
  });
}

// ---- 开机自启 ----

function cmdService(sub: string | undefined, args: Record<string, string | true>): void {
  const o: ServiceOptions = { node: process.execPath, cli: CLI_PATH, home: agentHome(), dryRun: args['dry-run'] === true, customHome: !!process.env.STACKCHAN_AGENT_HOME };
  if (typeof args['plist-dir'] === 'string') o.plistDir = args['plist-dir'];
  switch (sub) {
    case 'install':
      if (!serviceInstall(o)) process.exitCode = 1;
      return;
    case 'uninstall':
      serviceUninstall(o);
      return;
    case 'restart':
      if (!serviceRestart(o)) process.exitCode = 1;
      return;
    case 'status': {
      const st = serviceStatus(o);
      if (args.json === true) {
        console.log(JSON.stringify(st, null, 2));
        return;
      }
      console.log(`plist: ${st.plist} ${st.installed ? '（已安装）' : '（没有安装）'}`);
      if (st.loaded === null) console.log('launchd: 没有查询（演练，或 plist 不在 ~/Library/LaunchAgents）');
      else console.log(`launchd: ${st.loaded ? `已注册，${st.state ?? '状态未知'}${st.pid ? `，pid ${st.pid}` : ''}` : '没有注册'}`);
      console.log(`日志: ${st.log}`);
      return;
    }
    default:
      console.log('用法: stackchan-agent service install|uninstall|status|restart [--plist-dir <目录>] [--dry-run]');
      process.exitCode = 1;
  }
}

// ---- Wi-Fi 配对 ----

/** 从终端读一行；hidden 为 true 时不回显（密码）。 */
function promptTty(question: string, hidden: boolean): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (d: string): void => {
      for (const ch of d) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            if (!hidden) process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch < ' ') continue;
        value += ch;
        if (!hidden) process.stdout.write(ch);
      }
    };
    stdin.on('data', onData);
  });
}

/** 不是终端时（脚本、测试）：从 stdin 按行读。 */
function readStdinLines(): Promise<string[]> {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c: string) => (data += c));
    process.stdin.on('end', () => resolve(data.split('\n').map((l) => l.replace(/\r$/, ''))));
    process.stdin.on('error', () => resolve([]));
  });
}

/**
 * 读 Wi-Fi 名称和密码，交给运行中的 bridge，由它连同本机地址和配对密钥一起经 USB 发给机器人。
 * 密码只在内存里：不接受命令行参数（会出现在进程列表里），不写文件，不打印。
 */
async function cmdWifiSetup(args: Record<string, string | true>): Promise<void> {
  if (args['enable-lan'] === true) {
    // 让 WebSocket 监听局域网：只改 bridge 自己的 config.json 里的 ws.host 和 ws.mdns。
    // mDNS 要一起开：屏幕配网的机器人靠它找到这台电脑，不广播就找不到。
    ensureHome();
    let doc: Record<string, unknown> = {};
    if (existsSync(configPath())) {
      const cur = readJson(configPath());
      if (!cur) {
        console.log(`${configPath()} 不是合法的 JSON，没有改动。`);
        process.exitCode = 1;
        return;
      }
      doc = cur;
    }
    const ws = doc.ws && typeof doc.ws === 'object' && !Array.isArray(doc.ws) ? (doc.ws as Record<string, unknown>) : {};
    const hostOk = ws.host === '0.0.0.0';
    const mdnsOk = ws.mdns === true;
    if (hostOk && mdnsOk) console.log('ws.host 已经是 0.0.0.0，ws.mdns 已经开着，没有改动。');
    else {
      doc.ws = { ...ws, host: '0.0.0.0', mdns: true };
      writeFileSync(configPath(), JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
      const did = [hostOk ? null : 'ws.host 改成 0.0.0.0（监听局域网）', mdnsOk ? null : 'ws.mdns 改成 true（在局域网广播 _stackchan-agent._tcp，屏幕配网的机器人靠它找到这台电脑）'].filter(Boolean);
      console.log(`已改 ${configPath()}：${did.join('；')}。`);
      console.log('重启 bridge 后生效（service restart），然后再运行一次 wifi-setup。');
    }
    return;
  }
  let ssid = typeof args.ssid === 'string' ? args.ssid : '';
  let pass: string;
  if (process.stdin.isTTY) {
    if (!ssid) ssid = (await promptTty('Wi-Fi 名称（2.4 GHz）: ', false)).trim();
    pass = await promptTty('Wi-Fi 密码（不显示）: ', true);
  } else {
    const lines = await readStdinLines();
    if (!ssid) ssid = (lines.shift() ?? '').trim();
    pass = lines.shift() ?? '';
  }
  if (!ssid) {
    console.log('没有输入 Wi-Fi 名称。');
    process.exitCode = 1;
    return;
  }
  const req: Record<string, unknown> = { op: 'wifi', ssid, pass };
  if (typeof args.host === 'string') req.host = args.host;
  let r: Record<string, unknown>;
  try {
    r = await ctlRequest(req);
  } catch {
    console.log(`bridge 没有在运行（${socketPath()}）。先启动 bridge，并用 USB 连上机器人。`);
    process.exitCode = 1;
    return;
  }
  if (r.t !== 'ok') {
    console.log(`没有发出去: ${typeof r.msg === 'string' ? r.msg : '未知错误'}`);
    if (typeof r.msg === 'string' && r.msg.includes('ws.host')) console.log('可以运行: stackchan-agent wifi-setup --enable-lan');
    process.exitCode = 1;
    return;
  }
  console.log(`已经通过 USB 发给机器人：Wi-Fi「${ssid}」，bridge 地址 ${String(r.host)}:${String(r.port)}，以及配对密钥。`);
  console.log('机器人连上 Wi-Fi 后会出现在 status 的连接列表里（kind 为 ws）。');
}

function usage(): void {
  console.log(`用法: stackchan-agent <命令> [选项]

  start        前台运行 bridge
                 --serial <路径>   串口设备（如 /dev/cu.usbmodem2101）；auto = 自动找（默认）；--no-serial 关闭
                 --baud <n>        串口波特率，默认 115200
                 --ws-port <n>     WebSocket 端口，默认 8765；--no-ws 关闭
                 --ws-host <地址>  监听地址，默认 127.0.0.1
                 --ask-ttl <秒>    授权请求等机器人应答的时限，默认 30
                 --poll <秒>       额度轮询间隔，默认 90（最小 30）
  status       查看正在运行的 bridge（--json 输出原始数据）
  quota        取一次额度并打印
  install      打印将要对 hooks 配置和 statusLine 做的改动（只打印，不写）
                 --apply-hooks --agent claude|codex  把 hooks 真正写入（先备份，只改 "hooks"）
                 --apply-statusline  只把 statusLine 这一处真正写入（先备份 settings.json）
                 --settings <路径>   改这个文件，而不是默认的 ~/.claude/settings.json 或 ~/.codex/hooks.json
  uninstall    打印移除这些改动的 diff（只打印，不写）
                 --apply-hooks --agent claude|codex  移除我们的 hooks
                 --apply-statusline  把 statusLine 还原成原命令
  service      开机自启（launchd 用户代理）
                 install | uninstall | status | restart
                 --plist-dir <目录>  plist 写到这个目录（不调用 launchctl，测试用）
                 --dry-run           只打印要做的事
  wifi-setup   读 Wi-Fi 名称和密码，连同本机地址和配对密钥经 USB 发给机器人（需要 bridge 在运行）
                 --ssid <名称>  --host <本机局域网地址>  --enable-lan（让 WebSocket 监听局域网）
  ota <固件.bin>  无线升级机器人的固件：机器人经 Wi-Fi 来这台电脑下载（需要 bridge 在运行并监听局域网）
  ctl          给运行中的 bridge 发一条控制请求：ctl subscribe | refresh | reload | snapshot | wifi-scan | wifi-clear
                 ctl dbg '<json>' [--wait 毫秒]   给机器人发一条调试命令，打印它的回复
                 ctl shot <out.png> [--lcd]      截机器人的屏幕存成 PNG（--lcd：读回面板上实际显示的内容）
                 ctl pair --id p1 --allow true|false
                 ctl answer --id q1 --choice allow；ctl set --key vol --value 3`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (cmd) {
    case 'start':
      return cmdStart(args);
    case 'status':
      return cmdStatus(args);
    case 'quota':
      return cmdQuota();
    case 'install':
      return cmdInstall(args, false);
    case 'uninstall':
      return cmdInstall(args, true);
    case 'service':
      return cmdService(rest[0], parseArgs(rest.slice(1)));
    case 'wifi-setup':
      return cmdWifiSetup(args);
    case 'ota':
      return cmdOta(rest);
    case 'ctl':
      return cmdCtl(rest, parseArgs(rest.slice(1)));
    default:
      usage();
      if (cmd && cmd !== 'help' && cmd !== '--help') process.exitCode = 1;
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
