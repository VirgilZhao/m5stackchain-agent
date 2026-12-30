import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Config {
  /** path：`auto` = 自动找 /dev/cu.usbmodem*；具体路径 = 手选；null = 不用串口。 */
  serial: { path: string | null; baud: number };
  ws: { enabled: boolean; host: string; port: number; mdns: boolean };
  /** 额度轮询间隔（秒）。 */
  pollSec: number;
  /** 授权请求等待机器人应答的秒数。 */
  askTtlSec: number;
  remoteApprove: {
    /** 关闭后机器人上不出现授权卡片，全部回电脑处理。 */
    enabled: boolean;
    /** 只对这些工具开放「允许」；null 表示不限制。 */
    allowTools: string[] | null;
  };
  /** 允许在 Mac 菜单栏面板上应答授权（另受 remoteApprove.enabled 总开关管）。 */
  allowMacApproval: boolean;
  providers: { claude: boolean; codex: boolean };
  /** Claude Code 凭据所在的钥匙串条目名（macOS）。用了 CLAUDE_CONFIG_DIR 的话条目名会带后缀。 */
  claudeKeychainService: string;
  /** stackchan-statusline 包裹的原状态栏命令；null 表示没有。 */
  statuslineCommand: string | null;
  /** 状态栏来源的额度超过多少秒没更新就标陈旧。 */
  statuslineStaleSec: number;
  voice: VoiceConfig;
}

/** 语音对话。每个环节（识别、合成、对话）都只是一条外部命令，可以各自换掉。 */
export interface VoiceConfig {
  enabled: boolean;
  whisperBin: string;
  /** 识别模型文件。 */
  model: string;
  /** 识别语言，`auto` 自动判断。 */
  lang: string;
  /** 给识别器的提示语（把中文引向简体）；空串不用。 */
  sttPrompt: string;
  sayBin: string;
  /** 中文语音名（`say -v '?'` 里的名字）；null 用系统默认。 */
  sayVoice: string | null;
  /** 整句是英文时用的语音；null 表示和 sayVoice 相同。 */
  sayVoiceEn: string | null;
  claudeBin: string;
  codexBin: string;
  claudeModel: string | null;
  codexModel: string | null;
  codexEffort: string | null;
  /** 对话命令的工作目录（一个空目录）。 */
  chatDir: string;
  /** 这么多秒没有语音就开新会话。 */
  sessionIdleSec: number;
  silenceMs: number;
  maxSec: number;
  noSpeechSec: number;
  /** 判为有声音的最低幅度（0–32768）。 */
  vadMinRms: number;
  /** Claude 未登录时改用 Codex 回答。 */
  fallbackToCodex: boolean;
  /** 机器人发起语音时没指定对象就用它。 */
  defaultTarget: 'claude' | 'codex';
  /**
   * 项目模式：在某个项目目录里回答（只读）。dir 为 null 时取最近活跃会话的工作目录，
   * 没有活跃会话就退回闲聊模式（chatDir）。
   */
  project: {
    enabled: boolean;
    dir: string | null;
    recentSec: number;
    /**
     * 允许项目模式动手改东西（只有 Claude）。每一次改文件、每一条命令都先变成授权卡片，
     * 有人在机器人或 Mac 面板上按了允许才执行。默认关。
     */
    allowWrite: boolean;
  };
}

const firstExisting = (paths: string[], fallback: string): string => paths.find((p) => existsSync(p)) ?? fallback;

export function defaultVoiceConfig(): VoiceConfig {
  const home = agentHome();
  return {
    enabled: true,
    whisperBin: firstExisting(['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli'], 'whisper-cli'),
    model: join(home, 'models', 'ggml-base.bin'),
    lang: 'auto',
    sttPrompt: '以下是普通话的句子。',
    sayBin: '/usr/bin/say',
    sayVoice: 'Tingting',
    sayVoiceEn: 'Samantha',
    claudeBin: firstExisting([join(homedir(), '.local', 'bin', 'claude')], 'claude'),
    codexBin: firstExisting([join(homedir(), '.local', 'bin', 'codex')], 'codex'),
    claudeModel: null,
    codexModel: null,
    codexEffort: 'low',
    chatDir: join(home, 'chat'),
    sessionIdleSec: 300,
    silenceMs: 1000,
    maxSec: 20,
    noSpeechSec: 3,
    vadMinRms: 300,
    fallbackToCodex: true,
    defaultTarget: 'claude',
    project: { enabled: true, dir: null, recentSec: 3600, allowWrite: false },
  };
}

export const DEFAULT_CONFIG: Config = {
  serial: { path: 'auto', baud: 115200 },
  // 默认只监听本机（给模拟器用）。机器人走 Wi-Fi 时把 host 改成 0.0.0.0（仍只接受局域网来源 + 配对密钥）。
  ws: { enabled: true, host: '127.0.0.1', port: 8765, mdns: false },
  pollSec: 90,
  askTtlSec: 30,
  remoteApprove: { enabled: true, allowTools: null },
  allowMacApproval: true,
  providers: { claude: true, codex: true },
  claudeKeychainService: 'Claude Code-credentials',
  statuslineCommand: null,
  statuslineStaleSec: 900,
  // 路径依赖状态目录，在 mergeConfig 里现算。
  voice: undefined as unknown as VoiceConfig,
};

/** 状态目录，默认 `~/.stackchan-agent`，可用环境变量 STACKCHAN_AGENT_HOME 覆盖（测试用）。 */
export function agentHome(): string {
  return process.env.STACKCHAN_AGENT_HOME || join(homedir(), '.stackchan-agent');
}
export const socketPath = (): string => join(agentHome(), 'bridge.sock');
export const configPath = (): string => join(agentHome(), 'config.json');
export const pairingKeyPath = (): string => join(agentHome(), 'pairing.key');
export const claudeQuotaPath = (): string => join(agentHome(), 'claude-quota.json');
export const logsDir = (): string => join(agentHome(), 'logs');
export const bridgeLogPath = (): string => join(logsDir(), 'bridge.log');
export const installInfoPath = (): string => join(agentHome(), 'install.json');

export function ensureHome(): string {
  const dir = agentHome();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 把用户配置合并到默认值上，类型不对的字段忽略。 */
export function mergeConfig(raw: unknown): Config {
  const c: Config = { ...structuredClone({ ...DEFAULT_CONFIG, voice: null }), voice: defaultVoiceConfig() };
  if (!isObj(raw)) return c;
  if (isObj(raw.voice)) {
    const v = c.voice as unknown as Record<string, unknown>;
    const nullable = new Set(['sayVoice', 'sayVoiceEn', 'claudeModel', 'codexModel', 'codexEffort']);
    for (const [k, def] of Object.entries(defaultVoiceConfig())) {
      const x = raw.voice[k];
      if (x === null && nullable.has(k)) v[k] = null;
      else if (typeof x === 'string' && (typeof def === 'string' || nullable.has(k)) && (x || k === 'sttPrompt')) v[k] = x;
      else if (typeof x === 'boolean' && typeof def === 'boolean') v[k] = x;
      else if (typeof x === 'number' && typeof def === 'number' && Number.isFinite(x) && x > 0) v[k] = x;
    }
    c.voice.defaultTarget = raw.voice.defaultTarget === 'codex' ? 'codex' : 'claude';
    c.voice.project = { ...defaultVoiceConfig().project };
    const pr = raw.voice.project;
    if (isObj(pr)) {
      if (typeof pr.enabled === 'boolean') c.voice.project.enabled = pr.enabled;
      if (typeof pr.dir === 'string' && pr.dir.startsWith('/')) c.voice.project.dir = pr.dir;
      if (typeof pr.recentSec === 'number' && pr.recentSec >= 60) c.voice.project.recentSec = pr.recentSec;
      if (typeof pr.allowWrite === 'boolean') c.voice.project.allowWrite = pr.allowWrite;
    }
  }
  if (isObj(raw.serial)) {
    if (typeof raw.serial.path === 'string' || raw.serial.path === null) c.serial.path = raw.serial.path;
    if (typeof raw.serial.baud === 'number') c.serial.baud = raw.serial.baud;
  }
  if (isObj(raw.ws)) {
    if (typeof raw.ws.enabled === 'boolean') c.ws.enabled = raw.ws.enabled;
    if (typeof raw.ws.host === 'string') c.ws.host = raw.ws.host;
    if (typeof raw.ws.port === 'number') c.ws.port = raw.ws.port;
    if (typeof raw.ws.mdns === 'boolean') c.ws.mdns = raw.ws.mdns;
  }
  if (typeof raw.pollSec === 'number' && raw.pollSec >= 30) c.pollSec = raw.pollSec;
  if (typeof raw.askTtlSec === 'number' && raw.askTtlSec >= 1 && raw.askTtlSec <= 300) c.askTtlSec = raw.askTtlSec;
  if (isObj(raw.remoteApprove)) {
    if (typeof raw.remoteApprove.enabled === 'boolean') c.remoteApprove.enabled = raw.remoteApprove.enabled;
    const a = raw.remoteApprove.allowTools;
    if (a === null) c.remoteApprove.allowTools = null;
    else if (Array.isArray(a)) c.remoteApprove.allowTools = a.filter((x): x is string => typeof x === 'string');
  }
  if (typeof raw.allowMacApproval === 'boolean') c.allowMacApproval = raw.allowMacApproval;
  if (isObj(raw.providers)) {
    if (typeof raw.providers.claude === 'boolean') c.providers.claude = raw.providers.claude;
    if (typeof raw.providers.codex === 'boolean') c.providers.codex = raw.providers.codex;
  }
  if (typeof raw.claudeKeychainService === 'string' && raw.claudeKeychainService) c.claudeKeychainService = raw.claudeKeychainService;
  if (typeof raw.statuslineCommand === 'string' && raw.statuslineCommand) c.statuslineCommand = raw.statuslineCommand;
  if (typeof raw.statuslineStaleSec === 'number' && raw.statuslineStaleSec >= 60) c.statuslineStaleSec = raw.statuslineStaleSec;
  return c;
}

export function loadConfig(): Config {
  try {
    return mergeConfig(JSON.parse(readFileSync(configPath(), 'utf8')));
  } catch {
    return mergeConfig(null);
  }
}

/** 读取配对密钥；不存在且 create 为 true 时生成一个（权限 0600）。 */
export function loadPairingKey(create: boolean): string | null {
  const p = pairingKeyPath();
  if (existsSync(p)) {
    const k = readFileSync(p, 'utf8').trim();
    if (k.length >= 16) return k;
  }
  if (!create) return null;
  ensureHome();
  const key = randomBytes(24).toString('hex');
  writeFileSync(p, key + '\n', { mode: 0o600 });
  chmodSync(p, 0o600);
  return key;
}
