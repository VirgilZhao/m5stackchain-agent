/**
 * 开机自启：把 bridge 注册成 launchd 用户代理（登录即启动，退出后自动拉起）。
 *
 *   ~/Library/LaunchAgents/com.stackchan.agent.bridge.plist
 *   日志 <agentHome>/logs/bridge.log
 *   <agentHome>/install.json  {"node":…,"cli":…}，菜单栏程序靠它找到 CLI
 *
 * launchctl 只在目标目录是真正的 ~/Library/LaunchAgents 且不是 --dry-run 时才调用；
 * 用 --plist-dir 指到别处时只写文件，方便测试。
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const SERVICE_LABEL = 'com.stackchan.agent.bridge';
const LAUNCHCTL = '/bin/launchctl';

export const realLaunchAgentsDir = (): string => join(homedir(), 'Library', 'LaunchAgents');

export interface ServiceOptions {
  /** node 可执行文件的绝对路径。 */
  node: string;
  /** dist/src/cli.js 的绝对路径。 */
  cli: string;
  /** 状态目录（<agentHome>）。 */
  home: string;
  /** plist 放在哪个目录；缺省是 ~/Library/LaunchAgents。 */
  plistDir?: string;
  dryRun?: boolean;
  /** 状态目录是不是用环境变量换过位置（是的话写进 plist，让 launchd 启动的 bridge 用同一个）。 */
  customHome?: boolean;
  /** 测试用：替换 launchctl 调用。 */
  launchctl?: (args: string[]) => { ok: boolean; out: string };
  print?: (line: string) => void;
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** launchd 给的 PATH 很短；语音要调 claude / codex / whisper-cli，把常见位置补上。 */
export function servicePath(node: string): string {
  const dirs = [dirname(node), join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return [...new Set(dirs)].join(':');
}

export function plistPath(o: Pick<ServiceOptions, 'plistDir'>): string {
  return join(o.plistDir ?? realLaunchAgentsDir(), `${SERVICE_LABEL}.plist`);
}

export function logPath(home: string): string {
  return join(home, 'logs', 'bridge.log');
}

export function plistXml(o: Pick<ServiceOptions, 'node' | 'cli' | 'home' | 'customHome'>): string {
  const env: [string, string][] = [['PATH', servicePath(o.node)]];
  if (o.customHome) env.push(['STACKCHAN_AGENT_HOME', o.home]);
  const log = logPath(o.home);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(o.node)}</string>
    <string>${xml(o.cli)}</string>
    <string>start</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>WorkingDirectory</key>
  <string>${xml(o.home)}</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`).join('\n')}
  </dict>
</dict>
</plist>
`;
}

function defaultLaunchctl(args: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: execFileSync(LAUNCHCTL, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 }) };
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message?: string };
    return { ok: false, out: `${err.stdout ?? ''}${err.stderr ?? ''}`.trim() || (err.message ?? 'launchctl 失败') };
  }
}

const domain = (): string => `gui/${userInfo().uid}`;
const target = (): string => `${domain()}/${SERVICE_LABEL}`;

/** 只有目标就是真正的 LaunchAgents 目录、且不是演练时才动 launchd。 */
function usesLaunchd(o: ServiceOptions): boolean {
  return !o.dryRun && resolve(o.plistDir ?? realLaunchAgentsDir()) === resolve(realLaunchAgentsDir());
}

function writeAtomic(path: string, text: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.stackchan-tmp`;
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

export function installInfoJson(o: Pick<ServiceOptions, 'node' | 'cli'>): string {
  return JSON.stringify({ node: o.node, cli: o.cli }, null, 2) + '\n';
}

/** 只写 install.json（`start` 每次启动也会调用，保证菜单栏程序总能找到当前的 CLI）。 */
export function writeInstallInfo(home: string, o: Pick<ServiceOptions, 'node' | 'cli'>): void {
  const path = join(home, 'install.json');
  const text = installInfoJson(o);
  try {
    if (existsSync(path) && readFileSync(path, 'utf8') === text) return;
  } catch {
    // 读不了就重写
  }
  writeAtomic(path, text, 0o600);
}

export function serviceInstall(o: ServiceOptions): boolean {
  const print = o.print ?? console.log;
  const lc = o.launchctl ?? defaultLaunchctl;
  const plist = plistPath(o);
  const text = plistXml(o);
  const infoPath = join(o.home, 'install.json');
  if (o.dryRun) {
    print(`（演练，不写任何文件、不调用 launchctl）`);
    print(`将写入 ${plist}：\n${text}`);
    print(`将写入 ${infoPath}：\n${installInfoJson(o)}`);
    print(`将创建日志目录 ${dirname(logPath(o.home))}`);
    print(`将执行: launchctl bootout ${target()}（没装过时会失败，忽略）`);
    print(`将执行: launchctl bootstrap ${domain()} ${plist}`);
    return true;
  }
  mkdirSync(dirname(logPath(o.home)), { recursive: true, mode: 0o700 });
  writeInstallInfo(o.home, o);
  writeAtomic(plist, text, 0o644);
  print(`已写入 ${plist}`);
  print(`已写入 ${infoPath}`);
  print(`日志: ${logPath(o.home)}`);
  if (!usesLaunchd(o)) {
    print('plist 不在 ~/Library/LaunchAgents 里，没有调用 launchctl。');
    return true;
  }
  lc(['bootout', target()]); // 之前装过就先卸掉；没装过会失败，不用管
  // 服务正在运行时 bootout 之后要过一小会儿才真正卸掉，马上 bootstrap 会失败（Input/output error）：隔半秒重试几次。
  let r = lc(['bootstrap', domain(), plist]);
  for (let i = 0; i < 10 && !r.ok && !o.launchctl; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    r = lc(['bootstrap', domain(), plist]);
  }
  if (!r.ok) {
    print(`launchctl bootstrap 失败: ${r.out}`);
    return false;
  }
  print('已注册到 launchd：登录时自动启动，退出后自动拉起。');
  return true;
}

export function serviceUninstall(o: ServiceOptions): boolean {
  const print = o.print ?? console.log;
  const lc = o.launchctl ?? defaultLaunchctl;
  const plist = plistPath(o);
  if (o.dryRun) {
    print('（演练，不删任何文件、不调用 launchctl）');
    print(`将执行: launchctl bootout ${target()}`);
    print(`将删除 ${plist}${existsSync(plist) ? '' : '（现在不存在）'}`);
    return true;
  }
  if (usesLaunchd(o)) {
    const r = lc(['bootout', target()]);
    print(r.ok ? '已从 launchd 移除（bridge 已停止）。' : '没有在 launchd 里注册（或已移除）。');
  }
  if (existsSync(plist)) {
    unlinkSync(plist);
    print(`已删除 ${plist}`);
  } else print(`${plist} 不存在`);
  return true;
}

export function serviceRestart(o: ServiceOptions): boolean {
  const print = o.print ?? console.log;
  const lc = o.launchctl ?? defaultLaunchctl;
  if (!usesLaunchd(o)) {
    print(`将执行: launchctl kickstart -k ${target()}（演练或 plist 不在 ~/Library/LaunchAgents，未执行）`);
    return true;
  }
  const r = lc(['kickstart', '-k', target()]);
  print(r.ok ? '已重启。' : `重启失败（可能还没有 service install）: ${r.out}`);
  return r.ok;
}

export interface ServiceStatus {
  plist: string;
  installed: boolean;
  /** launchd 里有没有这个服务；没查（演练 / 别的目录）时为 null。 */
  loaded: boolean | null;
  pid: number | null;
  state: string | null;
  log: string;
}

export function serviceStatus(o: ServiceOptions): ServiceStatus {
  const lc = o.launchctl ?? defaultLaunchctl;
  const plist = plistPath(o);
  const st: ServiceStatus = { plist, installed: existsSync(plist), loaded: null, pid: null, state: null, log: logPath(o.home) };
  if (!usesLaunchd(o)) return st;
  const r = lc(['print', target()]);
  st.loaded = r.ok;
  if (r.ok) {
    const pid = /^\s*pid = (\d+)/m.exec(r.out);
    const state = /^\s*state = (.+)$/m.exec(r.out);
    if (pid) st.pid = Number(pid[1]);
    if (state) st.state = state[1]!.trim();
  }
  return st;
}
