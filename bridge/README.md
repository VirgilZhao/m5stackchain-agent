# stackchan-agent bridge

StackChan Agent Monitor 的电脑端程序。它在 Mac 上取 Claude / Codex 的额度、接收 Claude Code 和 Codex 的 hook 事件，用「每行一个 JSON」的行协议推给机器人，并把机器人上的应答（允许 / 拒绝 / 回电脑）交还给 CLI。整体设计见 [../docs/DESIGN.md](../docs/DESIGN.md)，这里覆盖 M1、M2 的电脑端部分。

状态（2026-12-29）：单元测试和对模拟器的端到端都通过。Claude 额度有两个来源：OAuth 接口和 Claude Code 状态栏数据。当天新增了控制通道（给 Mac 菜单栏程序用）、hooks 的真正写入、launchd 自启、Wi-Fi 配对的电脑侧、项目模式语音，这几样都只在临时目录和模拟器上验证过，见[验证情况](#验证情况)。

## 运行

需要 Node 22 以上。运行时依赖只有 `ws` 一个包。

```bash
npm install
npm run build
npm test
```

启动 bridge（前台运行，Ctrl-C 退出）：

```bash
node dist/src/cli.js start
```

**注意**：不带参数时 bridge 会自动找 `/dev/cu.usbmodem*` 并打开它（`serial.path` 默认是 `auto`）。只想对着模拟器试、不想碰真机时加 `--no-serial`。

另开一个终端启动模拟器：

```bash
node dist/src/sim/sim.js
```

模拟器按键：`a` 允许、`d` 拒绝、`p` 回电脑、`k` 知道了、`r` 刷新额度、`q` 退出。输出不是终端时（或加 `--plain`）改为逐行打印收发的消息，可用 `--auto allow|deny|pc` 自动应答，方便脚本测试。

手工喂一条授权事件：

```bash
echo '{"session_id":"t1","cwd":"/tmp/my-project","hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"npm run build"}}' | node dist/src/hook.js; echo "exit=$?"
```

在模拟器上按 `a` 或 `d`，上面的命令会打印对应的决策 JSON。按 `p`、等到超时、或没有机器人在线时，它什么都不打印，退出码都是 0。

手工喂一条状态栏数据（Claude 额度的第二个来源，见[额度](#额度)）。`resets_at` 要填将来的时间：

```bash
echo "{\"rate_limits\":{\"five_hour\":{\"used_percentage\":37.4,\"resets_at\":$(($(date +%s)+7200))}}}" | node dist/src/statusline.js --cmd 'cat >/dev/null; echo 原状态栏输出'
```

它会打印「原状态栏输出」，同时模拟器和 `status` 里出现 Claude 的 `5h 37%`。

其他命令：

| 命令 | 作用 |
|---|---|
| `node dist/src/cli.js status` | 查看运行中的 bridge：连接、额度、会话、待答数 |
| `node dist/src/cli.js quota` | 取一次额度并打印，不需要 bridge 在运行 |
| `node dist/src/cli.js install` | 打印将要对 hooks 配置和 `statusLine` 做的改动。**只打印，不写文件** |
| `node dist/src/cli.js uninstall` | 打印移除这些改动的 diff。同样只打印 |
| `node dist/src/cli.js install --apply-hooks --agent claude\|codex` | **真正写入** hooks，一次一家（见下） |
| `node dist/src/cli.js uninstall --apply-hooks --agent claude\|codex` | 移除我们的 hooks |
| `node dist/src/cli.js install --apply-statusline` | **真正写入**，但只写 `statusLine` 这一处（见下） |
| `node dist/src/cli.js uninstall --apply-statusline` | 把 `statusLine` 还原成原命令 |
| `node dist/src/cli.js service install\|uninstall\|status\|restart` | 开机自启（launchd），见[开机自启](#开机自启launchd) |
| `node dist/src/cli.js wifi-setup` | 把 Wi-Fi 信息和配对密钥经 USB 发给机器人，见[Wi-Fi 配对](#wi-fi-配对) |
| `node dist/src/cli.js ota <固件.bin>` | 无线升级机器人的固件，见[无线升级固件](#无线升级固件) |
| `node dist/src/cli.js ctl dbg '<json>'`、`ctl shot <out.png>` | 经 bridge 给机器人发调试命令、截屏，见[调试命令转发](#调试命令转发) |
| `node dist/src/cli.js ctl <op>` | 给运行中的 bridge 发一条控制请求，调试用，见[控制协议](#控制协议) |

#### 写入 hooks（`--apply-hooks --agent claude|codex`）

只改目标文件的 `hooks` 一个键：给每个事件加一条带 `# stackchan-hook` 标记的条目，排在该事件已有条目的后面；别人的条目和其他键都不动。

| | 目标文件（可用 `--settings <路径>` 换） | 事件 |
|---|---|---|
| `--agent claude` | `~/.claude/settings.json` | `SessionStart`、`SessionEnd`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`PermissionRequest`、`Notification`、`Stop`、`StopFailure`（10 个） |
| `--agent codex` | `$CODEX_HOME/hooks.json`，默认 `~/.codex/hooks.json` | `SessionStart`、`SessionEnd`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PermissionRequest`、`Stop`、`Interrupt`（8 个） |

- `PermissionRequest` 同步等应答，超时 `askTtlSec + 15` 秒；其余事件 5 秒超时，Claude Code 上放后台（`async: true`），Codex 上保持同步。
- Claude 的列表里没有 `Interrupt`：Claude Code 2.1.322 不认这个事件名。以前装进去的 `Interrupt` 条目会在下一次 install 时清掉。
- 写之前把目标文件备份成同目录下的 `<文件名>.stackchan-backup-<年月日-时分秒>`（UTC；同一秒内已有一份时加 `-2`、`-3`，不覆盖）。目标文件不存在时新建，没有备份。
- 写之后重新读回逐键核对：除 `hooks` 外有任何不同，或 `hooks` 和预期不一致，就用备份还原并报错。
- 文件不是合法 JSON 时什么都不动。已经装好时输出「无需改动」，不写、不备份（比较的是内容，不看键的顺序）。
- uninstall 只去掉带标记的条目；去掉后一条不剩时删掉 `hooks` 键。
- Codex 不动 `notify`（本机已被别的程序占用），一轮结束靠 `Stop` hook。**Codex 里新增的 hook 要先在 Codex 里用 `/hooks` 审核信任才会运行**；它的信任记录按「文件:事件:第几组:第几条」存，我们的条目总是追加在最后，不改变已有条目的位置。

#### 写入 statusLine（`--apply-statusline`）

只改两处：`~/.claude/settings.json` 的 `statusLine`（换成包裹器），和 `~/.stackchan-agent/config.json` 的 `statuslineCommand`（记下原命令）。其他键不动，hooks 不写。

- 写之前把 `settings.json` 备份成同目录下的 `settings.json.stackchan-backup-<年月日-时分秒>`（UTC），权限与原文件相同。
- 写之后重新读回，逐键比对，除 `statusLine` 外有任何不同就用备份还原并报错。
- `settings.json` 不是合法 JSON 时什么都不动。已经是包裹器时不改也不再备份。
- 还原：`node dist/src/cli.js uninstall --apply-statusline`，或者直接把备份文件拷回去。
- 可以用 `--settings <路径>` 指向别的文件先试一遍。

`--apply-statusline` 和 `--apply-hooks` 是否已经在真实配置上运行过，看 `status` / 控制通道快照里的 `integrations`，或直接看配置文件。

### 语音对话

机器人上发起语音后，bridge 做「识别 → 问 Claude Code 或 Codex → 合成」，音频和文字都走同一条行协议（串口或 WebSocket）。消息格式见下面「语音协议」一节。

准备（都在本机，不上传录音）：

1. 识别用 whisper.cpp 的 `whisper-cli`（`brew install whisper-cpp`），模型放在 `~/.stackchan-agent/models/ggml-base.bin`：

   ```bash
   curl -L --fail -o ~/.stackchan-agent/models/ggml-base.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin
   ```

   `base` 模型 141 MB，识别一句话约 0.6 秒（开机后第一次要多花几秒加载），中文偶有同音错字。想更准就换大一点的：把上面两处 `ggml-base.bin` 换成 `ggml-small.bin`（466 MB）、`ggml-medium.bin`（1.5 GB）或 `ggml-large-v3-turbo.bin`（1.6 GB），再把 `config.json` 的 `voice.model` 指过去。
2. 合成用 macOS 自带的 `say`。默认中文语音 `Tingting`、英文 `Samantha`，可用 `say -v '?'` 看本机有哪些，改 `voice.sayVoice` / `voice.sayVoiceEn`。配置的语音不存在时退回系统默认语音。
3. 对话用本机的 `claude` 和 `codex` 命令，需要各自已经登录。

不接真机也能试，用模拟器把一段录音当麦克风：

```bash
node dist/src/sim/sim.js --voice-target codex --play     # 进界面后按 v；t 换对象，x 取消
node dist/src/sim/sim.js --plain --voice-once --voice-target codex --voice-text "今天星期几？" --voice-out /tmp/answer.wav
```

- 不给 `--voice-file`（16 kHz 单声道 16 位 wav）时，用 `say` 把 `--voice-text` 合成出来当问题。
- 回答的音频存到 `--voice-out`（默认在系统临时目录），加 `--play` 会用 `afplay` 放出来。
- 默认送完文件后继续送静音，让 bridge 自己断句；加 `--voice-stop` 则送完立刻发 `stop`。
- `--pty`：不走 WebSocket，开一个伪终端冒充串口。先启动模拟器，把它打印的 `/dev/ttysNNN` 给 bridge：`node dist/src/cli.js start --serial /dev/ttysNNN --no-ws`。这样走的是 bridge 真正的串口代码。

### 接真机（串口）

```bash
node dist/src/cli.js start                                   # 自动找 /dev/cu.usbmodem*
node dist/src/cli.js start --serial /dev/cu.usbmodem2101     # 指定设备
```

- `serial.path`（或 `--serial`）取 `auto`（默认）时，每次（重）连都重新找一遍 `/dev/cu.usbmodem*`：没有设备就等着，每 3 秒再找一次，机器人插上（或换了个口插回来）后自动连上。有多个设备时用名字排序后的第一个，并在日志里提醒；要用别的就把路径写明。
- 写明路径时，打不开或中途拔掉都不会退出，同样每 3 秒重试。
- `serial.path` 为 `null`（或 `--no-serial`）不用串口。
- 同一时间只能有一个程序占用串口，烧录或开串口监视器前先停掉 bridge（装了自启的话用 `service uninstall`，否则 launchd 会把它拉起来）。

### 开机自启（launchd）

```bash
node dist/src/cli.js service install     # 写 plist 并注册，立即启动
node dist/src/cli.js service status
node dist/src/cli.js service restart     # launchctl kickstart -k
node dist/src/cli.js service uninstall   # 停止并删除 plist
```

- plist 是 `~/Library/LaunchAgents/com.stackchan.agent.bridge.plist`：`RunAtLoad`、`KeepAlive`（退出后 10 秒内拉起），运行的是 `<node 绝对路径> <cli.js 绝对路径> start`，标准输出和标准错误都追加到 `<状态目录>/logs/bridge.log`。bridge 启动时发现这个文件超过 10 MB，会留一份 `bridge.log.1` 再清空。
- node 和 cli.js 的路径取自运行 `service install` 的那个 node 和这份代码所在的位置。换了 node 版本（比如 nvm 切换后删了旧版本）或移动了仓库，要重新 `service install`。
- plist 里的 `PATH` 补上了 node 所在目录、`~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`，语音要调的 `claude` / `codex` / `whisper-cli` 靠它找到。
- 由 launchd 启动时没有命令行参数，全部按 `config.json` 来，串口默认自动找。
- 同时写 `<状态目录>/install.json`：`{"node":"<node 绝对路径>","cli":"<cli.js 绝对路径>"}`，菜单栏程序靠它找到 CLI。bridge 每次启动也会更新这个文件。
- `--dry-run`：只打印要写的内容和要执行的 launchctl 命令。`--plist-dir <目录>`：plist 写到这个目录，**不调用 launchctl**（只有目标是真正的 `~/Library/LaunchAgents` 时才调用），测试用。
- 已经有一个手工启动的 bridge 在运行时，launchd 启动的那个会因为「已有 bridge 在运行」退出，然后每 10 秒重试一次，直到手工的那个停掉。所以 `service install` 之前先停掉手工启动的。

### Wi-Fi 配对

机器人第一次用 Wi-Fi 之前，要经 USB 告诉它 Wi-Fi 名称、密码、bridge 的地址和配对密钥。

1. 让 WebSocket 监听局域网：`node dist/src/cli.js wifi-setup --enable-lan`（把 `config.json` 的 `ws.host` 改成 `0.0.0.0`，并把 `ws.mdns` 设为 `true`——屏幕配网的机器人靠 mDNS 广播找到电脑，不开就找不到），然后重启 bridge。监听局域网后仍然只接受回环和私有网段的来源地址，并且握手要带配对密钥。
2. 机器人用 USB 连着、bridge 在运行时：`node dist/src/cli.js wifi-setup`。它问 Wi-Fi 名称和密码（密码不回显），交给运行中的 bridge，由 bridge 取本机局域网地址（优先 `en0`，可用 `--host` 指定）、读配对密钥（没有就生成），经**串口**给机器人发一行：

   ```json
   {"t":"wifi","ssid":"…","pass":"…","host":"192.168.1.10","port":8765,"key":"…"}
   ```

- 这条消息只发给串口上在线的机器人，不发给 WebSocket 连接。没有 USB 上在线的机器人时报错。
- 密码只在内存里经过：不接受命令行参数（会出现在进程列表里），不写任何文件，不进日志，出错信息里也不带。bridge 的日志只记一句「已把 Wi-Fi 配对信息发给 USB 上的机器人（内容不记录）」；模拟器打印收到的行时把这条整条打码（`protocol.ts` 的 `redactLine`）。**固件那边打日志时也要自己打码。**
- `ssid` 最长 32 字节，`pass` 最长 63 个字符；开放网络密码留空。不是终端时从标准输入读两行（名称、密码），或 `--ssid <名称>` 加一行密码。
- 在 Mac 菜单栏面板里做同一件事走控制通道：`wifi-scan` 让机器人扫描附近的网络（结果在快照的 `wifi.nets`），`wifi` 发配网信息，`wifi-clear` 让机器人忘掉。机器人的 Wi-Fi 状态在快照的 `wifi.robot`。三个操作都只发给 **USB 上**在线的机器人。

#### 没有 USB 时的配对（`/pair`）

机器人已经在 Wi-Fi 上、但没有配对密钥（或密钥被 401 拒了）时，不用插 USB 也能配对（设计文档 4.1 节）：

1. bridge 的 `ws.host` 是局域网地址且 `ws.mdns` 为 true 时，用 `dns-sd -R "StackChan Agent" _stackchan-agent._tcp local <端口>` 广播自己，机器人据此找到地址和端口。`ws.mdns` 开着但只监听本机时不广播。
2. 机器人**不带密钥**连 `ws://<地址>:<端口>/pair`，发 `{"t":"pair","code":"4821","name":"stackchan","fw":"0.3.0"}`。`code` 是它自己生成并显示在屏幕上的 4 位数字。
3. 请求出现在快照的 `pairing` 里；用户核对配对码后用控制通道的 `pair` 操作应答。允许 → bridge 发 `{"t":"pair","ok":true,"key":"…"}` 后关闭连接，机器人存下密钥改连 `/`；拒绝、或 2 分钟没人理 → `{"t":"pair","ok":false}` 后关闭。

`/pair` 上的限制：

| 情况 | 结果 |
|---|---|
| WebSocket 只监听本机 | 握手回 403 |
| 来源不是回环 / 私有网段地址 | 403（和 `/` 一样） |
| 同一来源地址一分钟内第 4 次连接 | 429。握手被拒的也计数 |
| 已经有一个待确认的请求 | 409（同一时间只留一个） |
| 连上后 10 秒内没发合法的 `pair` | 断开 |
| `pair` 以外的消息、`code` 不是 4 位数字 | 忽略 |
| 机器人自己断开 | 请求从 `pairing` 里消失 |

`/pair` 上的连接不算机器人连接，不出现在 `conns` 里，也收不到任何状态。密钥不进日志（日志只记「已允许，密钥已发给机器人」）。`/` 路径的密钥校验不变。

模拟器可以走一遍：`node dist/src/sim/sim.js --pair [--pair-code 4821] --url ws://127.0.0.1:<端口>`（不读本机的配对密钥，拿到密钥后只留在内存里，然后改连 `/`）。

- 音频帧在 WebSocket 上仍是文本帧里的 `{"t":"au",…}`，每帧一条消息，每秒 50 帧。连接关了压缩、关了 Nagle（`ws` 库的默认行为）；待发数据超过 128 KB（约 3 秒音频）时丢弃新帧，和串口一样。

### 配置

状态目录是 `~/.stackchan-agent/`（可用环境变量 `STACKCHAN_AGENT_HOME` 换位置）：

| 文件 | 内容 |
|---|---|
| `bridge.sock` | hook 用的 Unix socket，权限 0600 |
| `pairing.key` | WebSocket 配对密钥，首次启动时生成，权限 0600 |
| `claude-quota.json` | 最近一次的 Claude 额度，只有百分比和时间，权限 0600 |
| `install.json` | `{"node":…,"cli":…}`，菜单栏程序靠它找到 CLI。`service install` 和 bridge 每次启动时写 |
| `logs/bridge.log` | 由 launchd 启动时的日志 |
| `config.json` | 可选。下面是全部字段和默认值 |

```json
{
  "serial": { "path": "auto", "baud": 115200 },
  "ws": { "enabled": true, "host": "127.0.0.1", "port": 8765, "mdns": false },
  "pollSec": 90,
  "askTtlSec": 30,
  "remoteApprove": { "enabled": true, "allowTools": null },
  "allowMacApproval": true,
  "providers": { "claude": true, "codex": true },
  "claudeKeychainService": "Claude Code-credentials",
  "statuslineCommand": null,
  "statuslineStaleSec": 900,
  "voice": {
    "enabled": true,
    "whisperBin": "/opt/homebrew/bin/whisper-cli",
    "model": "~/.stackchan-agent/models/ggml-base.bin",
    "lang": "auto",
    "sttPrompt": "以下是普通话的句子。",
    "sayBin": "/usr/bin/say",
    "sayVoice": "Tingting",
    "sayVoiceEn": "Samantha",
    "claudeBin": "~/.local/bin/claude",
    "codexBin": "~/.local/bin/codex",
    "claudeModel": null,
    "codexModel": null,
    "codexEffort": "low",
    "chatDir": "~/.stackchan-agent/chat",
    "sessionIdleSec": 300,
    "silenceMs": 1000,
    "maxSec": 20,
    "noSpeechSec": 3,
    "vadMinRms": 300,
    "fallbackToCodex": true,
    "defaultTarget": "claude",
    "project": { "enabled": true, "dir": null, "recentSec": 3600, "allowWrite": false }
  }
}
```

（`voice` 里的路径在配置文件中要写完整的绝对路径，上面的 `~` 只是为了好读。）

- `serial.path`：`"auto"` 自动找 `/dev/cu.usbmodem*`，具体路径是手选，`null` 不用串口。
- `ws.host` 默认只监听本机，够模拟器用。机器人走 Wi-Fi 时改成 `0.0.0.0`。
- `remoteApprove.enabled = false`：远程批准的总开关。关掉后机器人上不出授权卡片，Mac 面板上也没有，全部回终端处理。
- `allowMacApproval = false`：授权卡片照常出现在机器人上，但不能在 Mac 菜单栏面板上应答（控制通道的 `answer` 回 `err`）。
- `voice.defaultTarget`：机器人发起语音时没指定对象就用它。
- `voice.project`：项目模式语音，见[语音对话的行为](#语音对话的行为)。`voice.project.allowWrite`（默认 `false`）打开后，项目模式里的 Claude 可以改文件、跑命令，每一次都先出授权卡片，见[项目模式里动手](#项目模式里动手写操作走授权卡片)。
- 哪些键改了之后 `ctl reload` 就生效、哪些要重启，见[控制协议](#控制协议)的 `reload`。
- `remoteApprove.allowTools = ["Read", "Grep"]`：只有名单里的工具能在机器人上「允许」，其余只能拒绝或回电脑。
- `statuslineCommand`：`stackchan-statusline` 包裹的原状态栏命令。
- `statuslineStaleSec`：状态栏来源的额度多久没更新就标陈旧，最小 60。
- `voice.sttPrompt`：给识别器的提示语，作用是让中文输出简体字（不加时 `base` 模型常出繁体）。对英文识别没有影响（实测）。
- `voice.vadMinRms`：判为「有声音」的最低幅度（0–32768）。真机麦克风的底噪和增益还没测过，联调时可能要调。
- `voice.claudeModel` / `voice.codexModel`：对话用的模型，null 表示用各自命令行的默认值。语音场景想快一点可以指定小模型。
- `voice.fallbackToCodex`：选了 Claude 但 Claude 没登录时，改由 Codex 回答，并且先念一句「Claude 没登录，这次由 Codex 回答。」。设为 false 则直接以 `idle` + `err` 结束。
- 命令行参数（`--serial`、`--ws-port`、`--ask-ttl` 等，见 `node dist/src/cli.js help`）优先于配置文件。

## 结构

| 文件 | 职责 |
|---|---|
| `src/protocol.ts` | 行协议的类型、编解码、文本清洗截断、按行切分 |
| `src/providers/claude.ts`、`codex.ts` | 取额度，解析成 `{id, pct, reset}` 窗口列表 |
| `src/providers/poller.ts` | 轮询、退避、失败时保留旧值并标陈旧 |
| `src/hooks/events.ts` | 把 Claude Code / Codex 的 hook 事件归一化；生成决策 JSON |
| `src/hooks/sessions.ts` | 会话状态机 |
| `src/hooks/pending.ts` | 待答队列和超时 |
| `src/hooks/server.ts` | Unix socket 服务 |
| `src/hook.ts` | `stackchan-hook`：把事件转发给 socket，只依赖 Node 内置模块 |
| `src/statusline.ts` | `stackchan-statusline`：包裹原状态栏命令，顺带转发 `rate_limits` |
| `src/providers/claude-store.ts` | 合并 Claude 额度的两个来源并落盘 |
| `src/bridge.ts` | 核心：持有全部状态，广播给各连接，处理机器人消息 |
| `src/ctl.ts` | 控制通道：快照、订阅与去抖、各条命令、集成安装状态的检测 |
| `src/ota.ts` | 无线升级：读固件、一次性下载口令、进度和结果的状态机 |
| `src/png.ts` | 把机器人的截屏（RGB565）编码成 PNG |
| `src/service.ts` | launchd 用户代理的 plist、`install.json`、launchctl 调用 |
| `src/transport/serial.ts`、`ws.ts`、`mdns.ts` | 串口、WebSocket、mDNS 广播接口 |
| `src/sim/sim.ts` | 终端模拟器 |
| `src/sim/voice-client.ts` | 模拟器的语音测试：用文件当麦克风，收集下行文字和音频 |
| `src/sim/ota-client.ts` | 模拟器的无线升级：照 `ota start` 去拉固件、核对、回报进度 |
| `src/cli.ts`、`install.ts` | 命令行、install 的 diff 计算、`--apply-hooks` / `--apply-statusline` 的写入 |
| `src/voice/frames.ts` | 音频帧编解码、切帧、wav 读写 |
| `src/voice/vad.ts` | 静音检测（断句） |
| `src/voice/sentences.ts` | 流式分句；念出来之前去掉 Markdown、代码、网址、长路径 |
| `src/voice/stt.ts` | 识别：`whisper-cli` |
| `src/voice/tts.ts` | 合成：`say` |
| `src/voice/chat.ts` | 对话后端：`claude -p` 和 `codex exec` |
| `src/voice/engine.ts` | 语音状态机，把上面几样串起来 |
| `src/voice/proc.ts` | 运行外部命令（可取消、有超时） |

识别、合成、对话三个环节在 `engine.ts` 里都是接口（`Stt`、`Tts`、`ChatBackend`），换实现只需要在 `cli.ts` 里换一个对象。

## 行为要点

### 额度

- 每 90 秒各取一次。429 按 `retry-after` 等待（不短于 90 秒），没有该头或其他失败则指数退避，上限 1 小时。
- 失败时保留上一次的窗口，`stale` 置为 true。
- 令牌每次轮询从钥匙串 / `~/.codex/auth.json` 现读，只在内存里用一下，不缓存、不写日志、不发给机器人。日志里只有百分比、HTTP 状态码这类信息。
- 不刷新令牌。令牌过期（本地 `expiresAt` 已过，或接口返回 401）时发 `"stale":true,"err":"auth"`，等用户在电脑上运行一次 `claude` / `codex`。
  - 2026-12-29 查过「Claude 额度标成陈旧、过一阵又自己好了」：不是瞬时失败。当天的日志里 `claude: auth` 从 10:10 UTC 连续到 13:22 UTC（60 多次，中间重启过两次 bridge 也一样），13:25 恢复；恢复后钥匙串里的令牌到期时间是 21:23 UTC，也就是 13:2x 刚换发的 8 小时令牌。所以那三个小时是访问令牌真的过期了，直到有一个 `claude` 命令行进程（比如一次 Claude 语音对话）把它刷新。桌面应用里的会话不会刷新这个钥匙串条目。「连续失败几次才提示」对这种情况没有用，所以判定逻辑没有改。真正能避免的办法是装上状态栏来源（`install --apply-statusline`），当天日志里没有任何状态栏数据进来。
- 钥匙串读取失败后 10 分钟内不再尝试，避免反复弹系统授权框。

#### Claude 额度的第二个来源：状态栏数据

Claude Code 每次刷新状态栏，都会把会话数据写到状态栏命令的 stdin，订阅用户的数据里有 `rate_limits`。`stackchan-statusline` 包在用户原来的状态栏命令外面：

- 把同一份 stdin 边读边交给原命令，原命令的 stdout、stderr、退出码原样透传。原命令从 `--cmd`、环境变量 `STACKCHAN_STATUSLINE_CMD`、或 `config.json` 的 `statuslineCommand` 里取，按这个顺序。
- 只挑出 `five_hour` / `seven_day` 的 `used_percentage` 和 `resets_at` 发给 bridge，会话里的其他数据不离开这个进程。
- 转发和原命令并行，最多等 200 毫秒。bridge 不在线、输入不是 JSON、没有 `rate_limits`，都不影响原状态栏。
- 代价是每次刷新多启动一个 Node 进程。实测包裹 claude-dashboard 时一次刷新从约 70 毫秒变成约 100 毫秒。

bridge 按窗口合并两个来源，取较新的一份：

| 情况 | 推给机器人的 Claude 额度 |
|---|---|
| OAuth 接口成功 | 用它的结果，整体替换 |
| OAuth 报 `auth`，状态栏有数据 | 用状态栏的值，`stale` 为 false，不带 `err` |
| 状态栏数据超过 `statuslineStaleSec`（默认 15 分钟）没更新 | 值保留，`stale` 为 true；OAuth 仍报 `auth` 的话重新带上 `err` |
| 最近的数据来自 OAuth，而它开始失败 | 值保留，立即 `stale` 为 true |
| 某个窗口过了重置时间 | 这个窗口从 `win` 里去掉，因为旧百分比已经不对 |

状态栏只有 `5h` 和 `7d` 两个窗口；`7d-opus`、`7d-sonnet` 只有 OAuth 接口有，合并时保留它们上一次的值。

状态栏数据只在有 Claude Code 会话活动时才更新，所以没人用 Claude Code 超过 15 分钟后，Claude 额度会显示为陈旧。这段时间里在 claude.ai 网页或桌面应用上的用量 bridge 看不到。

最近的值存在 `~/.stackchan-agent/claude-quota.json`，bridge 重启后先用它，并按保存时间判断是否陈旧。OAuth 接口取不到时，`quota` 命令也会显示这份保存的值。

### 授权请求

`stackchan-hook` 收到 `PermissionRequest` 后等 bridge 的结果：

| 情况 | hook 的行为 |
|---|---|
| 机器人上允许 / 拒绝 | 输出决策 JSON，退出码 0 |
| 机器人上选「回电脑」 | 无输出，退出码 0 |
| 超过 `askTtlSec`（默认 30 秒）没人应答 | 无输出，退出码 0 |
| 没有机器人在线，或等待中机器人断开 | 立即无输出，退出码 0 |
| bridge 没在运行、输入不是 JSON、任何内部错误 | 立即无输出，退出码 0 |
| `remoteApprove` 关闭，或工具是 `AskUserQuestion` / `ExitPlanMode` | 立即无输出，退出码 0 |

无输出时 CLI 走它原本的终端授权，所以机器人只是多一个应答入口。

「在线」的定义是收到过机器人的 `hello`。串口开着但固件没在说话不算在线。

hook 进程在得到结果前退出时（例如被 CLI 终止），bridge 会取消对应的卡片并给机器人发 `cancel`。该会话出现新的用户输入、一轮结束或会话结束时也一样。

### 控制协议

给 Mac 菜单栏程序（和 `cli.js ctl`）用。走 bridge 已有的 Unix socket `<状态目录>/bridge.sock`（权限 0600，只有本机同一用户能连），每行一个 JSON、`\n` 结尾。请求都带 `"kind":"ctl"`。原有的 `kind:"hook"`、`"status"` 等请求不变（一问一答后关闭）。

连接规则：

- 第一行是 `kind:"ctl"` 的连接是控制连接：bridge 不会主动关它，可以在上面连续发任意多条请求，由客户端自己关。
- 每条命令回一行 `{"t":"ok","op":"<同请求>",…}` 或 `{"t":"err","op":"<同请求>","msg":"<中文原因>"}`，按请求的顺序。
- `subscribe` 不回 `ok`，直接回第一条快照。订阅之后快照和命令回复会穿插出现在同一条连接上，按 `t` 区分：`state` 是快照，`ok` / `err` 是命令回复。
- 也可以为每条命令开一条新连接，读到一行回复后关掉。
- 一行请求上限 64 KB。不是合法 JSON 的行、或不带 `kind:"ctl"` 的行，回 `{"t":"err","op":"","msg":…}`，连接不断。

#### subscribe

```json
{"kind":"ctl","op":"subscribe"}
```

bridge 立刻回一条完整快照；此后任何状态变化都再推一条**完整**快照（不是增量）。变化有 100 ms 去抖，内容和上一条完全相同时不推。除了事件触发，每 10 秒还会重算一次（`integrations` 是读文件得来的），有变化才推。

```json
{"t":"state",
 "bridge":{"version":"0.1.0","pid":123,"startedAt":1798511930},
 "conns":[{"id":"serial#1","kind":"serial","online":true,"fw":"0.2.1","bat":90}],
 "quota":[{"src":"claude","win":[{"id":"5h","pct":33,"reset":1798520000}],"stale":false,"err":null}],
 "sessions":[{"id":"s1","src":"claude","name":"bridge","state":"working"}],
 "asks":[{"id":"q1","src":"claude","session":"s1","tool":"Bash","summary":"npm run build","opts":["allow","deny","pc"],"expiresAt":1798511960}],
 "voice":{"state":"idle","target":"claude","lastText":"…","lastReply":"…","lastMs":{"stt":600,"first":3000,"total":5000},"err":null,"project":null},
 "settings":{"dnd":false,"vol":4,"known":true,"macApproval":true,"remoteApprove":true},
 "integrations":{"claudeHooks":true,"codexHooks":false,"statusline":true},
 "wifi":{"lan":true,"mdns":true,"robot":{"state":"up","ssid":"Home","ip":"192.168.1.37"},"nets":[{"ssid":"Home","rssi":-52,"lock":true}],"scanning":false},
 "pairing":[{"id":"p1","code":"4821","name":"stackchan","addr":"192.168.1.37","expiresAt":1798512050}],
 "ota":{"state":"idle","id":null,"pct":null,"last":{"id":1,"ok":true,"why":null,"from":"0.3.0","to":"0.4.0","at":1798598147}}}
```

（实际是一行，这里为了好读才换行。键的顺序固定如上。）

| 字段 | 说明 |
|---|---|
| `bridge.startedAt` | bridge 启动时刻，Unix 秒 |
| `conns[]` | 每条到机器人的连接。`kind` 是 `serial` 或 `ws`。`online` 为 true 表示收到过机器人的 `hello`；串口开着但固件没说话是 false。`fw`、`bat` 未知时是 `null` |
| `quota[]` | 每个来源一项，没取到过的来源不出现。`win[].id` 取 `5h`、`7d`、`7d-opus`、`7d-sonnet`；`reset` 是 Unix 秒，未知为 0；`win` 可能为空。`err` 是 `"auth"`（要在电脑上重新登录）或 `null` |
| `sessions[]` | `state` 取 **`working`、`waiting`（等输入）、`asking`（等授权）、`idle`、`ended`**。`ended` 的会话约 30 秒后从列表里消失。`id` 是短 id（`s1`、`s2`…） |
| `asks[]` | 待答的授权。`session` 是会话的短 id，对应 `sessions[].id`。`tool` 最多 40 个字符，`summary` 最多 160 个字符。`opts` 是这条授权允许的选项（开了工具白名单时可能只有 `["deny","pc"]`）。`expiresAt` 是到期时刻（Unix 秒），到期后它会从 `asks` 里消失，终端里照常弹出原本的提示 |
| `voice.state` | `idle`、`listening`、`thinking`、`speaking` |
| `voice.target` | 正在进行或最近一轮的回答方；还没有过语音时是 `voice.defaultTarget` |
| `voice.lastText` / `lastReply` | 最近一轮识别出的文字、已经念出的回答（各句用空格连起来，随着念逐句变长）。没有过语音时是 `null`；新一轮识别完时 `lastReply` 和 `lastMs` 先清成 `null` |
| `voice.lastMs` | 最近一轮**成功**的对话，从「说完」算起的毫秒数：`stt` 识别完、`first` 第一帧下行音频发出、`total` 全部播完。出错或被打断的那一轮没有，为 `null` |
| `voice.err` | 最近一轮的出错原因（和发给机器人的 `err` 相同）；成功、或新一轮开始后是 `null` |
| `voice.project` | 最近一轮用的项目目录的名字（最后一段）；闲聊模式是 `null` |
| `settings.dnd` / `vol` | 机器人上报的勿扰和音量档位（0–5）。`known` 为 false 表示机器人还没上报过（没连上，或固件的 `hello` 不带这两项），这时 `dnd:false`、`vol:0` 只是占位 |
| `settings.remoteApprove` | `remoteApprove.enabled` 的当前值 |
| `settings.macApproval` | 现在能不能在 Mac 上应答授权（`remoteApprove.enabled && allowMacApproval`） |
| `integrations` | 三项集成装没装：`claudeHooks` 和 `statusline` 看 `~/.claude/settings.json` 里有没有带我们标记的条目，`codexHooks` 看 `~/.codex/hooks.json`。只说明配置文件里有，不说明 Codex 里已经信任 |
| `wifi.lan` / `wifi.mdns` | WebSocket 是否在监听局域网（`ws.enabled` 且 `ws.host` 不是回环地址）；是否在做 mDNS 广播（`lan && ws.mdns`）。两项都是启动时定的，改配置要重启 |
| `wifi.robot` | 机器人最近一次上报的 Wi-Fi 状态。`state` 取 `up`、`down`、`none`（没存过）、`saved`（刚存下还没连上）、`cleared`；`ssid`、`ip` 没有时是 `null`。**`null` 表示 bridge 启动以来机器人没上报过**。机器人掉线后保留最后一次的值，不清空 |
| `wifi.nets` | 最近一次扫描结果（最多 12 个，机器人已按信号排好）；没扫过是 `null`。扫描超时时保留上一次的结果 |
| `wifi.scanning` | `wifi-scan` 发出后为 true，收到 `nets` 或 15 秒超时后变 false |
| `pairing[]` | 待确认的配对请求（见「没有 USB 时的配对」），目前最多一条，没有时是空数组。`addr` 是来源地址，`expiresAt` 是到期时刻（Unix 秒） |
| `ota.state` | 无线升级：`idle`、`downloading`（机器人在下载并写入）、`rebooting`（机器人报了校验通过，等它重启回来） |
| `ota.id` / `ota.pct` | 进行中的那次升级的编号（bridge 启动后从 1 数起）和机器人报的百分比；空闲时都是 `null`。`rebooting` 时 `pct` 是 100 |
| `ota.last` | 上一次升级的结果，没升级过是 `null`（bridge 重启后清空）。`ok` 为 false 时 `why` 是原因：机器人报的 `busy` `battery` `nowifi` `size` `http` `write` `sha`，或 bridge 判定的 `timeout`。`from` / `to` 是升级前后的固件版本（失败时 `to` 为 `null`），`at` 是结束时刻（Unix 秒） |

和主控最初给的约定相比：会话状态名用的是代码里原有的（没有 `input` / `ask` / `done`）；多了 `voice.project`、`settings.known`、`settings.macApproval`、`settings.remoteApprove` 四个字段；其余相同。

#### 命令

| 请求 | 作用 | 回复 |
|---|---|---|
| `{"kind":"ctl","op":"answer","id":"q1","choice":"allow"}` | 在 Mac 上应答授权，`choice` 取 `allow` / `deny` / `pc`（回终端）。效果和机器人应答相同：hook 得到结果，bridge 给机器人发 `cancel` 收起卡片 | `ok`；`err`：没有这条授权（已应答、已超时、已在终端处理）、`remoteApprove.enabled` 为 false、`allowMacApproval` 为 false、`choice` 不在这条授权的 `opts` 里（这种情况授权仍然保留） |
| `{"kind":"ctl","op":"refresh"}` | 立刻重取额度。和机器人上点刷新一样有保护：同一来源 15 秒内不重复取，正在退避的来源不提前 | `ok`（表示已受理，新数据随快照到达） |
| `{"kind":"ctl","op":"set","key":"vol","value":3}` | 给所有在线的机器人发 `{"t":"set","k":"vol","v":3}`。`vol` 是 0–5 的整数 | `ok`；`err`：值不合法、机器人不在线 |
| `{"kind":"ctl","op":"set","key":"dnd","value":true}` | 同上，发 `{"t":"set","k":"dnd","v":true}` | 同上 |
| `{"kind":"ctl","op":"reload"}` | 重新读 `config.json` | `{"t":"ok","op":"reload","applied":[…],"restart":[…]}`；文件不是合法 JSON 时 `err`，配置不变 |
| `{"kind":"ctl","op":"wifi","ssid":"…","pass":"…"}` | Wi-Fi 配对，见上面「Wi-Fi 配对」。可带 `"host"` 指定本机地址 | `{"t":"ok","op":"wifi","host":"…","port":8765}`（不含密码和密钥）；`err`：`ws.host` 只监听本机、没有 USB 上在线的机器人、参数不合法 |
| `{"kind":"ctl","op":"wifi-scan"}` | 给 USB 上的机器人发 `{"t":"wifi","scan":true}`，`wifi.scanning` 置 true | `ok`；没有 USB 上在线的机器人时 `err` |
| `{"kind":"ctl","op":"wifi-clear"}` | 给 USB 上的机器人发 `{"t":"wifi","clear":true}` | 同上 |
| `{"kind":"ctl","op":"pair","id":"p1","allow":true}` | 应答 `pairing` 里的配对请求 | `ok`；`err`：没有这个 id（已超时、机器人已断开、已经答过）、缺 `id`、`allow` 不是布尔值 |
| `{"kind":"ctl","op":"ota","path":"/绝对路径/firmware.bin"}` | 开始无线升级，见「无线升级固件」。文件由 bridge 进程来读 | `{"t":"ok","op":"ota","id":1,"size":…,"sha256":"…","host":"…","port":8765,"from":"0.3.0"}`（不含下载口令），进度和结果看快照的 `ota`；`err`：见该节 |
| `{"kind":"ctl","op":"dbg","msg":{"cmd":"info"},"waitMs":2000}` | 把 `{"t":"dbg",…}` 发给机器人，等 `waitMs`（缺省 2000，最多 15000）后回复 | `{"t":"ok","op":"dbg","lines":[…]}`，`lines` 是这段时间里收到的 `dbg` 回复（去掉了 `t`）；`err`：机器人不在线、`msg` 不是带 `cmd` 的对象、`hold` 而机器人经 WebSocket 连着 |
| `{"kind":"ctl","op":"shot","lcd":false}` | 截屏（`lcd` 为 true 发 `lcdshot`） | `{"t":"ok","op":"shot","w":320,"h":240,"fmt":"rgb565le","d":"<base64>"}`，`d` 是 320×240 个 RGB565 像素（小端，逐行，约 205 KB 的一行）；`err`：不在线、15 秒没收齐、已有一个截屏在进行 |
| `{"kind":"ctl","op":"snapshot"}` | 只要一条当前快照，不订阅 | 一条 `{"t":"state",…}` |

- `ok` 表示 bridge 已经照做（或已转发），不表示机器人已经生效。`set` 之后快照里的 `settings` **等机器人回 `cfg` 才变**，bridge 不先改。
- `reload` 的 `applied` 是这次改了并且已经生效的配置键，`restart` 是改了但要重启 bridge 才生效的键（键名是 `a.b.c` 形式）。立即生效的有：`askTtlSec`、`allowMacApproval`、`remoteApprove.enabled`、`remoteApprove.allowTools`、`voice.defaultTarget`、`voice.project.*`、`statuslineCommand`。其余（`serial.*`、`ws.*`、`pollSec`、`providers.*`、`voice` 的其他项等）要重启。比较的是「上一次读到的文件」和「这一次读到的文件」，所以启动时用命令行参数盖掉的值不受影响。
- 机器人不在线时 bridge 不排队授权（hook 立即回终端处理），所以 `asks` 为空。也就是说 Mac 面板不能代替一台不在线的机器人。

机器人这边配合的行协议消息（固件要实现，模拟器已实现）：

| 方向 | 消息 | 说明 |
|---|---|---|
| 机器人 → bridge | `{"t":"hello","v":1,"fw":"0.2.1","bat":90,"vol":4,"dnd":false}` | `hello` 里带当前的音量档位和勿扰。不带也行，只是 `settings.known` 一直是 false |
| 机器人 → bridge | `{"t":"cfg","vol":4,"dnd":false}` | 设置变了就发（在机器人上改的，或 `set` 生效了）。两个字段都可省，只带变了的那个也行。`vol` 不是 0–5 的整数、`dnd` 不是布尔值时该字段被忽略 |
| bridge → 机器人 | `{"t":"set","k":"vol","v":3}`、`{"t":"set","k":"dnd","v":true}` | 改一项设置。机器人照做后回 `cfg` |
| bridge → 机器人 | `{"t":"wifi","ssid":…,"pass":…,"host":…,"port":…,"key":…}` | 只走串口，见「Wi-Fi 配对」。bridge 总是带 `host` |
| bridge → 机器人 | `{"t":"wifi"}` | 查询 Wi-Fi 状态。机器人每次上线（`hello`）后 bridge 发一条，串口和 WebSocket 上的机器人都问 |
| bridge → 机器人 | `{"t":"wifi","scan":true}`、`{"t":"wifi","clear":true}` | 扫描、忘掉 Wi-Fi。只走串口 |
| 机器人 → bridge | `{"t":"wifi","state":"up","ssid":"Home","ip":"192.168.1.37"}` | 状态变化时发，或回应查询。`state` 取 `saved`、`up`、`down`、`none`、`cleared`，其他值整条丢弃；`ssid`、`ip` 可省。里面即使有别的字段（比如 `pass`）也不会被读取 |
| 机器人 → bridge | `{"t":"wifi","nets":[{"ssid":"Home","rssi":-52,"lock":true}]}` | 扫描结果。bridge 只留前 12 个；没有 `ssid`、`ssid` 超过 32 字节的项丢弃；`lock` 缺省当作 true。注意一行不能超过 1024 字节 |

命令行里试：

```bash
node dist/src/cli.js ctl subscribe                       # 一直打印快照，Ctrl-C 退出
node dist/src/cli.js ctl snapshot
node dist/src/cli.js ctl answer --id q1 --choice allow
node dist/src/cli.js ctl set --key vol --value 3
node dist/src/cli.js ctl refresh
node dist/src/cli.js ctl reload
```

### 语音协议

和其他消息一样，每行一个 JSON、`\n` 结尾、整行不超过 1024 字节。串口和 WebSocket 上格式相同。

音频帧，两个方向一样：

```json
{"t":"au","d":"<base64>"}
```

- 内容是 16 kHz 单声道 s16le，每帧 320 个采样（20 ms，640 字节）。base64 后 856 个字符，整行 874 字节。
- bridge 发出的帧总是整 640 字节（最后一帧补零）。bridge 接受不足 640 字节的上行帧（字节数须为偶数），超过 640 字节的丢弃。
- bridge 发出的 `au` 行，键的顺序固定是 `t` 在前、`d` 在后，没有空格。上行建议也这样写（bridge 对这种写法不做完整的 JSON 解析，省时间；别的写法也能解）。
- 带宽：每个方向满速时约 44 KB/s。

机器人 → bridge：

| 消息 | 含义 |
|---|---|
| `{"t":"voice","op":"start","target":"claude"}` | 开始一轮。`target` 是 `claude` 或 `codex`，缺省按配置的 `voice.defaultTarget`（默认 `claude`） |
| `{"t":"au","d":"…"}` | 之后连续发送麦克风音频 |
| `{"t":"voice","op":"stop"}` | 手动结束录音，bridge 立即开始识别 |
| `{"t":"voice","op":"cancel"}` | 放弃或打断。bridge 立即停止下发音频、终止正在进行的生成，并回 `idle` |

bridge → 机器人：

| 消息 | 含义 |
|---|---|
| `{"t":"voice","state":"listening"}` | 收到 `start`，在听 |
| `{"t":"voice","state":"thinking"}` | 录音结束，正在识别。**这一条没有 `text`** |
| `{"t":"voice","state":"thinking","text":"<识别出的文字>"}` | 识别完了，正在等回答 |
| `{"t":"voice","state":"speaking","text":"<当前这句>"}` | 开始念一句，后面跟这一句的 `au` 帧。每句一条 |
| `{"t":"voice","state":"idle"}` | 这一轮结束 |
| `{"t":"voice","state":"idle","err":"<简短中文原因>"}` | 这一轮出错结束 |

约定：

- `text` 最多 120 个字符，`err` 最多 40 个字符，超出时以 `…` 结尾。
- `thinking` 会来两次：先是不带文字的，识别完再来一条带文字的。固件按「同一状态、更新文字」处理即可。
- 一轮回答有几句就有几条 `speaking`，每条后面是那一句的音频。两句之间可能有短暂的空档（下一句还在合成）。
- 下行 `au` 按实时节奏发送，最多比实时领先约 300 ms，所以机器人侧缓冲 300–400 ms 就够。最后一帧发出后，bridge 等这些音频按时长播完才发 `idle`，所以收到 `idle` 时缓冲里最多只剩很少一点。
- `listening` 之外的状态下，上行 `au` 一律忽略（包括 `speaking` 期间）。要打断正在念的回答，发 `cancel`，或者直接发新的 `start`（等于先取消再开始，bridge 直接回 `listening`，不回 `idle`）。
- 断句由 bridge 做：说过话之后连续约 1 秒静音就结束；一次最长 20 秒；开头 3 秒内没有语音则直接回 `idle`（不带 `err`）。静音帧也要照常上行，bridge 靠收到的帧来计时。
- 录音期间如果 1.5 秒没收到任何 `au`：已经说过话就按说完处理；一帧都没收到则回 `idle` + `err:"没有收到声音"`。
- 同一时间只有一轮对话。连接断开时这一轮直接作废。
- bridge 没开语音时，对 `start` 回 `{"t":"voice","state":"idle","err":"语音未开启"}`。

目前会出现的 `err`：`没听清`（识别结果为空）、`没有收到声音`、`识别模型未安装`、`没装识别程序`、`识别出错`、`合成出错`、`Claude 未登录，请在电脑上登录`、`Codex 未登录，请在电脑上登录`、`Claude 出错了`、`Codex 出错了`、`Claude 没有回答`、`找不到 claude 命令`、`找不到 codex 命令`、`连接断了`、`语音未开启`、`语音出错了`（其他）。详细原因只写在 bridge 的日志里，不发给机器人。

### 项目模式里动手（写操作走授权卡片）

`voice.project.allowWrite`，默认 `false`。打开后（并且 `voice.project.enabled` 开着、这一轮取到了项目目录、对象是 Claude），用户说「帮我把版本号改成 2.0」时 Claude 可以真的动手，但**每一次改文件、每一条命令都先变成一张授权卡片**，有人用手确认了才执行。

| | 支持到什么程度 |
|---|---|
| Claude | 支持。`Edit`、`Write`、`Bash` 三个工具，每次调用一张卡片 |
| Codex | **不支持，一直只读**。`codex exec` 是非交互的，没有办法让人对单次操作作答；它的 hooks 要先在 Codex 里审核信任才会运行，不信任就只能用 `--dangerously-bypass-hook-trust`，这类参数我们不用。Claude 没登录、由 Codex 代答的那一次同样只读 |

做法（Claude，2.1.322 上实测）：

- 给语音子进程多加三个参数，别的不变：`--tools "Read,Grep,Glob,Edit,Write,Bash"`、`--allowedTools "Read,Grep,Glob"`（写类工具**不**预先放行）、`--settings '{"hooks":{"PreToolUse":[{"matcher":"Edit|Write|Bash","hooks":[{"type":"command","command":"\"node\" \"…/dist/src/hook.js\" voice","timeout":<askTtlSec+15>}]}]}}'`。这份设置只属于这一个子进程，不碰 `~/.claude/settings.json`；`--setting-sources ""` 照旧，用户自己的设置和 hooks 不会被读进来。
- 仍然是 `--permission-mode dontAsk`，没有用任何跳过权限检查的参数。写类工具被调用时先跑这个 hook：hook 回 `allow` 的那一次调用才执行；回 `deny` 不执行；**hook 没有回复（bridge 不在、超时、出错）时落回 dontAsk 的拒绝**。用 PreToolUse 而不是 PermissionRequest，是因为 `claude -p` 下后者不触发。
- `stackchan-hook voice` 把事件连同环境变量 `STACKCHAN_VOICE_TOKEN`（bridge 每一轮语音现生成的随机令牌）经本地 socket 发给 bridge（`{"kind":"voice-perm","token":…,"event":…}`）。令牌对不上当前这一轮的，不出卡片直接拒绝。
- bridge 走和 hook 授权**同一条 ask 流程**（`Bridge.requestVoicePermission`）：同样的 `ask` 消息、同样的时限（`askTtlSec`）、同样由机器人的 `answer` 或 Mac 面板的 `answer` 应答。卡片挂在一个名叫「语音·项目名」的会话条目下（机器人卡片上的小字项目名就显示这个）；控制通道快照的 `asks[]` 多了一个 `voice: true|false` 字段。一轮语音结束后这个会话条目变成 `ended`。
- 读类工具（`Read`、`Grep`、`Glob`）不经过 hook，不出卡片。`allowWrite` 关着时参数和以前一字不差，只读问题的速度不受影响。

规则：

- **语音永远不能批准授权。** 应答只来自 `answer` 消息（机器人上按住允许 / 点拒绝，或 Mac 面板）。代码里没有任何一条路径把识别出来的文字当成应答。
- **有卡片在等的时候不开始新一轮听写。** 这时机器人发来的 `start` 被忽略：同一台机器人会收到一条和当前状态一样的 `voice` 状态消息（不是 `listening`），之后发来的音频帧照旧被丢弃；别的机器人收到 `idle` + `err:"正在等待确认"`。`cancel` 仍然有效（取消这一轮，卡片收起，按不允许处理）。
- 除了明确的「允许」，其余都是不允许：拒绝、回电脑、超时、机器人掉线、这一轮被取消。
- **免打扰开着**（机器人上报的 `dnd`）：不出卡片，直接不允许，机器人念一句「免打扰开着，没有执行。」。`remoteApprove.enabled = false`、或工具不在 `remoteApprove.allowTools` 名单里时同样不出卡片，念「授权功能关着，没有执行。」。
- `Edit` / `Write` 的目标不在项目目录里（按真实路径算，符号链接绕出去也算）：不出卡片，直接不允许。`Bash` 的命令不做这种判断，全靠卡片上的人看。
- 出卡片时先念一句「需要你在屏幕上确认。」（几张卡片同时在等时只念一次）。被拒绝或没等到确认时，子进程被告知「没有执行，不要重试，不要换别的办法」，由它用一句话如实告诉用户。
- 卡片内容：`Bash` 是命令原文，`Edit` / `Write` 是相对项目目录的文件路径（看不到具体改了什么，见未解决的问题）。
- 允许动手的一轮，子进程总时限从 120 秒放宽到 300 秒（要等人按）。

打开方法（都在 `~/.stackchan-agent/config.json`，改完 `ctl reload` 即生效，不用重启）：

```jsonc
{ "voice": { "project": { "enabled": true, "allowWrite": true } } }
```

另外要求 `remoteApprove.enabled` 为 `true`（默认就是）。`voice.project.dir` 可以写死一个目录，否则取最近活跃会话的目录。

### 语音对话的行为

- **对话命令**每问一句启动一次进程。闲聊模式在空目录 `~/.stackchan-agent/chat/` 里运行；项目模式在项目目录里运行（见下一条）。
- **项目模式**（`voice.project`，默认开）：每一轮识别完之后取一次项目目录。`voice.project.dir` 写了就用它；为 `null` 时取最近有动静的那个未结束的 Claude Code / Codex 会话的工作目录（来自 hook 事件里的 `cwd`，`recentSec` 秒内，默认一小时）；都没有、或目录已经不存在，就按闲聊模式。`voice.project.enabled = false` 整个关掉。项目模式下：
  - Claude：`--tools "Read,Grep,Glob" --allowedTools "Read,Grep,Glob"`，其余参数不变（仍是 `--permission-mode dontAsk`，没列出的工具一律拒绝；仍然不读用户和项目的设置，所以项目里配的 hooks、MCP 都不生效）。也就是**只能读文件和搜索，不能改文件、不能跑命令**。
  - Codex：参数不变，只是工作目录换成项目目录。只读沙箱：能读文件、能跑只读的命令，不能写、不能联网。
  - 附加的要求最后一条换成「可以读这里的文件来回答，但只能读，不要修改」（`projectSystemPrompt`）。
  - 以上是 `voice.project.allowWrite = false`（默认）时的行为：纯只读，要它改东西它会说做不了。打开之后见下面[项目模式里动手](#项目模式里动手写操作走授权卡片)。
  - 会话按「对象 + 目录 + 能不能动手」各记各的，换了目录、或开关了 `allowWrite`，都不续接原来的会话。
  - 项目模式下回答要先读文件，比闲聊慢（实测见「验证情况」）。
  - Claude：`claude -p --output-format stream-json --verbose --include-partial-messages --tools "" --strict-mcp-config --disable-slash-commands --setting-sources "" --permission-mode dontAsk --append-system-prompt <要求> [--model …] [--resume <会话>] -- <问题>`。全部内置工具、MCP、斜杠命令都关掉，也不读用户和项目的设置（所以用户配置的 hooks 不会被触发，这些对话也不会出现在机器人的会话列表里）。回答是逐字流式到达的，出一句念一句。
  - Codex：`codex exec --json --skip-git-repo-check --ignore-user-config --ignore-rules --disable hooks -c sandbox_mode="read-only" -c model_reasoning_effort="low" -s read-only <要求 + 问题>`，续接用 `codex exec resume … <会话> <问题>`。Codex 没有「关掉全部工具」的选项，这是能用的最严的一档：只读沙箱，不能写文件、不能联网，但**仍然可以执行只读的命令**（比如 `ls`）；另外提示里要求它不调用任何工具。Codex 没有「附加系统提示」的参数，所以要求写在每个新会话第一句话的前面。Codex 的回答是整条一次给出的，不是逐字流式。
- **附加的要求**（`src/voice/chat.ts` 里的 `VOICE_SYSTEM_PROMPT`）：回答简短口语化，一两句为宜；用户说中文答简体中文，说英文答英文；不念代码、命令、网址和长路径；不用 Markdown。
- **会话续接**：Claude 和 Codex 各记各的会话。连续对话续接同一个；距上一轮结束超过 5 分钟（`voice.sessionIdleSec`）就开新会话。续接失败时开新会话重试一次。bridge 重启后从新会话开始。
- **念之前的整理**：去掉 Markdown 记号；代码块、网址、三级以上的路径不念。整理后没有内容的句子跳过。
- **出错不影响别的**：语音这一块的任何异常都被拦在 `Bridge.guardVoice` 和状态机里，额度和提示照常工作。`voice.enabled = false` 可以整个关掉。
- **Codex 的收尾**：`codex exec` 在回答完之后还要约 8 秒才退出（0.164.0 实测）。bridge 一见到 `turn.completed` 就当这一轮结束，不等进程退出，所以 `idle` 不会被拖后；但下一句如果在这 8 秒内问，要等上一个进程退出后才启动（不能让两个进程同时动同一个会话），这一句就会慢。

### 无线升级固件

```bash
node dist/src/cli.js ota /绝对或相对路径/firmware.bin
```

机器人经 Wi-Fi 用 HTTP 到这台电脑来拉固件，所以 WebSocket 要在监听局域网（`wifi-setup --enable-lan`），机器人也要连着 Wi-Fi。升级命令本身可以经 USB 或 WebSocket 发给机器人（两条都在线时走 USB）。

过程：

1. CLI 把文件的绝对路径经控制通道交给运行中的 bridge（`{"kind":"ctl","op":"ota","path":…}`）。**文件由 bridge 进程来读**；bridge 是 launchd 启动的时候，放在「文稿」「桌面」「下载」里的文件它可能没有权限读，会报「读不了这个固件文件」，换个位置即可。
2. bridge 把整个文件读进内存，算出大小和 SHA-256，生成一个一次性的下载口令（24 字节随机数的十六进制），给机器人发：
   `{"t":"ota","op":"start","host":"<本机局域网地址>","port":8765,"path":"/fw/<口令>","size":N,"sha256":"<64 个小写十六进制字符>"}`。
   `host` 的取法和 `wifi-setup` 一样：`ws.host` 写的是具体地址就用它，是 `0.0.0.0` 就取本机的局域网地址（优先 en0）。
3. 机器人 `GET http://host:port/fw/<口令>`，带配对密钥（取法和握手完全一样：`Authorization: Bearer <key>`，也认 `X-StackChan-Key` 和 `?key=`）。bridge 回整个文件，带 `Content-Length`，`Connection: close`。不支持 `Range`。
4. 机器人回报 `{"t":"ota","op":"prog","pct":0..100}`（约每 5% 一次）、`{"t":"ota","op":"err","why":"…"}`、`{"t":"ota","op":"done"}`（校验通过，马上重启）。
5. 报了 `done` 之后 bridge 等机器人重新上线，把它 `hello` 里的 `fw` 记成新版本。CLI 一路打印进度，最后打印新旧版本号；失败时打印原因并以退出码 1 结束。

下载这一步的规则：

- 只接受局域网来源（否则 403），配对密钥不对 401，不是 `GET` 405，口令不对、过期或用过 404。检查按这个顺序做，所以没有密钥的人试不出口令对不对。
- 口令 10 分钟过期；**只能用来下载一次**（一次带对了密钥和口令的 `GET` 一开始它就作废，不管这次下载有没有传完）；升级结束（成功、失败、超时）也作废。固件要是下载到一半断了，只能重新运行 `ota`。
- 被拒绝的下载记一行日志：`[ws] 固件下载被拒绝：来自 <地址>，<状态码> <原因>`，同一来源同一原因一分钟最多一行。日志、快照、`ota` 命令的回复里都没有口令和配对密钥；日志里只有文件大小和 SHA-256 的前 12 位。

不开始的情况（`ota` 回 `err`，什么都不发给机器人）：WebSocket 没开或只监听本机（会提示 `wifi-setup --enable-lan`）、找不到本机的局域网地址、机器人不在线、已经有一个升级在进行、有授权在等应答、语音对话进行中、路径不是绝对路径、文件读不了 / 是空的 / 超过 16 MB。

结束的判断：

- 机器人回 `err` 就是失败；从开始算 5 分钟没有结果（包括报了 `done` 但没等到它回来）算 `timeout`。
- 报了 `done` 之后，下面任何一种 `hello` 都算「重新上线」：机器人主动发的（不是对心跳的回复）、新连接上的第一个、`fw` 和升级前不一样的、或者 `done` 已经过了 10 秒它还在回心跳（连接一直没断的情况，比如中间隔着串口代理）。

升级进行中 bridge 不拦新的授权卡片和语音（机器人自己会报 `busy`）。

### 调试命令转发

```bash
node dist/src/cli.js ctl dbg '{"cmd":"info"}'            # 打印机器人回的每一行 dbg（去掉了 "t"）
node dist/src/cli.js ctl dbg '{"cmd":"mood","v":3}' --wait 500
node dist/src/cli.js ctl shot out.png                    # 截画布
node dist/src/cli.js ctl shot out.png --lcd              # 读回面板上实际显示的内容
```

bridge 占着串口的时候 `firmware/tools/dbg.py` 用不了，这两条命令让调试经 bridge 走（USB 和 WebSocket 都行，两条都在线时走 USB）。

- `dbg`：`msg` 里除 `t` 以外的字段原样发给机器人（`t` 固定成 `dbg`），整行不能超过 1 KB。等 `waitMs` 之后把这期间收到的 `{"t":"dbg",…}` 一并返回；不会提前返回。回复不分是哪条连接来的、也不和某条命令配对：同时发两条调试命令，两边都会看到对方的回复。
- `shot`：发 `{"t":"dbg","cmd":"shot"}`（`--lcd` 时是 `lcdshot`），收 `{"t":"shot","y":N,"d":"<320 个 RGB565 像素的 base64>"}` 共 240 行和 `{"t":"shot","end":1}`，行可以乱序。少了行就报错，不存半张图。PNG 的像素换算和 `firmware/tools/proxy.py` 的 `png()` 一样（小端 16 位，各通道按整数除法放大到 0–255），用同一屏数据比对过。
- **`hold` 不经 WebSocket 转发。** `{"cmd":"hold"}` 等于在机器人上按住「允许」，能应答授权卡片。当前用的那条连接是 WebSocket 时 bridge 直接回 `err`，不发给机器人（固件自己也会拒绝，这里是第二道）；经 USB 时照常转发。判断只看 `cmd` 是不是 `hold`（忽略大小写和首尾空白），`tap` 之类模拟触摸的命令照常转发。
- 机器人发来的 `dbg` / `shot` 行只交给正在等它们的命令，**不进日志**（量大，截屏里可能有屏幕上的内容）；调试命令本身也不记日志。没有命令在等的时候收到这两种行，悄悄丢掉。改之前它们是被当成「不认识的消息」丢掉的，同样不记日志、不报错，所以以前也不会刷日志。固件的其他调试输出（比如 `{"t":"pcm"}`）bridge 不认识，照旧丢弃。

### 对设计文档第 4 节的补充约定

消息格式没有改动，下面是设计文档没写明、实现时定下的细节。固件需要对齐，改动建议见[给设计文档的建议](#给设计文档的建议)。

- `answer.choice` 取 `allow` / `deny` / `pc`，`pc` 表示回电脑。
- `note.kind` 取 `done`（一轮结束）/ `input`（等待输入）。
- `quota.win[].id`：Claude 是 `5h`、`7d`、`7d-opus`、`7d-sonnet`；Codex 由窗口长度推出（`5h`、`7d`）。接口没返回的窗口不出现在数组里，所以数组可能只有一项甚至为空。
- `quota.win[].reset` 为 0 表示重置时间未知。
- 短 id：会话 `s1`、`s2`…，授权 `q1`…，提示 `n1`…。
- `cancel` 的 `id` 可以是授权的 id，也可以是「等待输入」提示的 id（用户回到电脑上操作后收起气泡）。
- 机器人应答之后 bridge 也会广播一条 `cancel`，这样另一条连接上的同一张卡片也能收起。机器人收到未知 id 的 `cancel` 应忽略。
- 连接建立时 bridge 发 `hello` 和全部状态。之后机器人每发一次 `hello`，bridge 再发一遍全部状态（这次不带 `hello`）。重发的 `ask` / `note` 沿用原 id，`ask.ttl` 是剩余秒数，机器人按 id 去重。
- bridge 每 30 秒发一次 `hello` 当心跳并校时。机器人可以每次回一个 `hello`（顺便更新电量）；2 秒内到达的回复不触发全量重发。回复过心跳的机器人如果 75 秒没有任何消息，会被视为离线；从不回复心跳的固件不受影响。
- 串口上不是合法协议消息的行（启动日志等）会被忽略。超过 1 KB 的行整行丢弃。
- 握手没成功时 bridge 记一行日志：`[ws] 握手被拒绝：来自 <地址>，<状态码> <原因>`。包括格式不对的 400（例如 `Sec-WebSocket-Key` 解出来不是 16 字节）、401、403、409、429。日志里不带配对密钥，也不带请求头原文；同一来源同一原因一分钟最多一行。
- WebSocket 握手时带配对密钥，三种方式任选：`Authorization: Bearer <key>`、`X-StackChan-Key: <key>`、URL 里的 `?key=<key>`。只接受回环和私有网段的来源地址。文本帧里是一行或多行协议消息，二进制帧目前忽略（留给音频）。

## 已核对的文档结论

核对日期 2026-12-28。

### Claude Code hooks

来源：<https://code.claude.com/docs/en/hooks>（读的是原文 `hooks.md`）。

- `PermissionRequest` 在 Claude Code 即将向用户请求授权时触发。stdin 里有 `session_id`、`cwd`、`permission_mode`、`hook_event_name`、`tool_name`、`tool_input`，可能有 `permission_suggestions`。**没有 `tool_use_id`**。
- 决策输出是 `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`，拒绝时 `behavior` 为 `deny`，可带 `message`。文档只给了 allow 的完整示例，deny 的写法来自字段表。
- 这个事件上退出码 2 不算决策，必须输出 `decision` 对象。
- 「退出码 0 且无输出 = 没有决策，走正常授权流程」：文档在 PreToolUse 的示例里明确写了；`PermissionRequest` 一节没有单独写这句。超时一节写的是「多数事件上，超时的 hook 不产生决策」。
- `AskUserQuestion` 和 `ExitPlanMode` 的放行需要回传 `updatedInput`，所以这两个工具不在机器人上应答。
- hook 不能批准被 deny 规则拒绝的调用。
- 命令型 hook 默认超时 600 秒，`timeout` 单位是秒。`async: true` 让 hook 在后台跑，后台 hook 不能做决策。
- `Notification` 带 `notification_type`。`permission_prompt` 在授权提示等了约 6 秒后才触发，所以授权必须用 `PermissionRequest` 才能第一时间拿到。
- **没有**「授权已在终端里处理」的事件。bridge 靠 hook 进程退出、以及同一会话的后续事件来收起卡片。

### Claude Code 状态栏

来源：<https://code.claude.com/docs/en/statusline>（读的是原文 `statusline.md`，2026-12-29）。

- stdin 里有 `rate_limits.five_hour` / `seven_day`，各带 `used_percentage`（0 到 100）和 `resets_at`（Unix 秒）。
- 只对 claude.ai 的 Pro、Max、Ultra 订阅用户出现，且在会话的第一次 API 响应之后才有。每个窗口都可能单独缺失，过了 `resets_at` 的窗口 Claude Code 会去掉。
- 另有 `rate_limits.spend_limit`，只在网关限额场景下出现，bridge 不用。
- 状态栏命令的 stdout 就是显示内容，可以多行。更新有 300 毫秒去抖；新的更新到来时，还在运行的上一次命令会被取消。
- `statusLine` 配置是 `{"type":"command","command":…}`，可带 `padding` 和 `refreshInterval`。

### Codex

来源：<https://learn.chatgpt.com/docs/hooks>、<https://learn.chatgpt.com/docs/config-file/config-advanced>（`developers.openai.com/codex/*` 现在跳转到这里），以及 openai/codex 仓库 `codex-rs/hooks` 下的源码和 schema。本机版本 `codex-cli 0.164.0`。

- **Codex 可以回传授权决定。** 它现在有和 Claude Code 同构的 hooks 系统，其中 `PermissionRequest` 可以允许、拒绝，或不做决定让正常授权继续。决策 JSON 与 Claude Code 相同。覆盖 `Bash`、`apply_patch` 和 MCP 工具。
- 文档要求 `PermissionRequest` 的输出里不要带 `updatedInput`、`updatedPermissions`、`interrupt`，带了会按失败处理。bridge 的输出只有 `behavior` 和 `message`。
- hooks 默认开启，配置在 `~/.codex/hooks.json`，格式和 Claude Code 的 `hooks` 段相同。新增或改动的 hook 要在 Codex 里用 `/hooks` 审核信任后才运行。默认超时 600 秒。
- `notify` 只有 `agent-turn-complete` 一种事件，负载作为最后一个命令行参数传入（不是 stdin），不会为授权请求触发。
- 文档没写的：`PermissionRequest` hook 超时或异常退出时的行为；hook 运行期间终端提示是否同时显示。
- 文档提醒 `main` 分支的 schema 可能包含当前发行版还没有的字段，所以 0.164.0 是否支持上面每一项没有实测。

2026-12-29 又对照本机安装的 `codex-cli 0.164.0` 核对了一遍（只读，没有改任何 Codex 配置）：

- `codex features list` 里 `hooks` 是 `stable  true`；本机 `~/.codex/config.toml` 的 `[features]` 里也有 `hooks = true`。
- 配置位置确实是 `~/.codex/hooks.json`，顶层一个 `hooks` 键，结构和 Claude Code 的 `hooks` 段相同。本机这个文件里别的工具已经在用 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PermissionRequest`、`PostToolUse`、`SubagentStart`、`SubagentStop`、`Stop`、`Interrupt`。
- 可执行文件里能找到的事件名：`session_start`、`session_end`、`user_prompt_submit`、`pre_tool_use`、`post_tool_use`、`permission_request`、`pre_compact`、`post_compact`、`subagent_start`、`subagent_stop`、`stop`、`interrupt`，以及 `pre_model_request`、`post_model_request`。没有 `Notification`、`PostToolUseFailure`、`StopFailure`。所以 install 给 Codex 用的 8 个事件名在这个版本里都存在。
- 信任记录在 `config.toml` 的 `[hooks.state."<hooks.json 路径>:<事件>:<第几组>:<第几条>"]` 下，值是 `trusted_hash`。新增的条目没有记录，要在 Codex 里用 `/hooks` 信任。
- **未核实**（只有文档依据，没有在真实 Codex 会话里跑过）：`PermissionRequest` 的输出格式被 Codex 接受；hook 无输出时 Codex 回到自己的授权提示；`Stop` 事件的 stdin 里有 `last_assistant_message`；Codex 的 `SessionEnd` 实际何时触发；Codex 对 `timeout` 字段的单位和默认值。

因此 `stackchan-hook codex` 处理 Codex 的 hook 事件，`stackchan-hook codex-notify <json>` 处理 `notify`。设计文档 3.2 节和第 11 节第 1 条的「待核对」可以改成「支持」。

### 本机现状（影响 install）

- `~/.claude/settings.json` 里已有别的工具注册的 `PermissionRequest` hook（iTerm2 的 `it2`，以及另一个带 10 秒超时的脚本）。多个 hook 同时对一次授权作答时的先后规则没有查到，需要实测。
- `~/.codex/config.toml` 的 `notify` 已被 Codex 自带的 Computer Use 客户端占用。所以 install 不动 `notify`，Codex 的「一轮结束」改从 `Stop` hook 得到。
- `~/.codex/hooks.json` 已存在并注册了别的工具的 hook。install 只追加，不改已有条目。
- `~/.claude/settings.json` 的 `statusLine` 现在是 claude-dashboard 插件的命令，路径里带版本号 `1.21.0`。install 计划把它换成包裹器，原命令记到 `config.json`。插件升级后它自己的 `update` 命令会改写 `statusLine`，那会把包裹器去掉，需要重新 install；而 `config.json` 里记的旧路径也要跟着更新。

## 验证情况

验证过：

- `npm test`：180 项全部通过（2026-12-29 晚新增 15 项：项目模式写操作走授权卡片 13 项，握手失败日志 1 项，`wifi-setup --enable-lan` 1 项）。此前的 157 项里（2026-12-29 新增的 25 项：控制通道 11 项，hooks 写入 / launchd / 串口自动发现 / WebSocket 帧率 9 项，项目模式和 Codex 提前返回 4 项，会话工作目录 1 项）。覆盖协议编解码（含与设计文档示例逐字比对、1 KB 上限、160 字符截断）、会话状态机、待答队列超时、provider 响应解析（固定样例）、轮询退避、bridge 核心、WebSocket 鉴权、install 的 diff。
- `npm run build` 通过。
- **项目模式写操作走授权卡片**（2026-12-29 晚）：
  - 单元测试（真的 `Bridge` + `VoiceEngine`，假的子进程和假的机器人连接）：允许、拒绝、回电脑、超时、免打扰、对着机器人说话试图应答卡片被忽略、两张卡片排队（一张在 Mac 面板上答、一张在机器人上答）、取消和掉线、令牌不对、目标在项目目录外、开关关着时只读、Codex 只读。
  - 真实的 `stackchan-hook voice` 进程 + 真实 Unix socket：`allow` / `deny` 的输出格式；bridge 不在时没有输出。
  - 真实的 `claude -p`（2.1.322，haiku）+ 真实 hook + 临时目录里的 bridge + 假机器人：「把版本号改成 2.0.0」→ 出一张 `Edit` 卡片，按允许后文件被改；「改成 3.0.0」→ 按拒绝后文件没变，Claude 回答「没有执行」。hook 不回复时 `Edit` 被 dontAsk 拒绝（单独用脚本验证过）。
  - 没有经过真实的语音链路（识别、合成、模拟器）跑这个功能，也没有上真机。
- 真实的 `stackchan-hook` 进程 + 真实 Unix socket（测试里机器人用假连接代替）：允许、拒绝、回电脑、超时、hook 被杀、bridge 不在、输入非法。
- 真实 bridge 进程 + 模拟器（WebSocket）+ 手工构造的 `PermissionRequest`：允许和拒绝得到对应的决策 JSON；回电脑、5 秒超时、没有机器人在线三种情况都是无输出、退出码 0。
- Codex 额度接口真实调用成功，模拟器上显示 `7d 11%`。这个账号当前只返回一个 7 天窗口，没有 5 小时窗口。
- 串口的默认打开方式（`open` + `stty raw`）在伪终端上双向收发正常。
- `install` / `uninstall` 的 dry-run 在本机真实配置上跑过，输出 hooks 和 `statusLine` 的 diff，配置文件的修改时间没有变化。
- 状态栏来源：真实 bridge + 模拟器，用手工构造的状态栏 JSON 喂给 `stackchan-statusline`，包裹的是本机真实的状态栏命令（claude-dashboard）。结果：
  - 包裹前后原命令的 stdout 和 stderr 逐字节相同，退出码都是 0。
  - 模拟器收到 `{"t":"quota","src":"claude","win":[{"id":"5h","pct":37,…},{"id":"7d","pct":52,…}],"stale":false}`，之前的 `err:auth` 消失；`status` 里显示来源是状态栏。
  - 重启 bridge 后不再喂数据，`status` 和 `quota` 仍显示保存的值。
- `stackchan-statusline` 的单元测试用真实进程和真实 socket：原命令退出码和 stderr 透传、bridge 不在线、输入非法、bridge 卡住不响应时多等不超过约 200 毫秒。

- `--apply-statusline`：只在临时文件上测过（单元测试）。写入后除 `statusLine` 外其他键、键的顺序、文件权限都不变；备份与原文件逐字相同；`uninstall --apply-statusline` 之后文件与原文件逐字相同；重复执行不改动也不重复备份；`settings.json` 损坏时不动任何文件。另外确认了本机真实的 `settings.json` 用同样的方式（2 空格缩进）重新序列化后与原文件逐字相同，也就是说写入只会改变 `statusLine` 那几行。
- 语音，单元测试：帧编解码和 1 KB 上限、wav 读写（含 `say` 写出的带额外块的文件）、静音检测（1 秒静音结束、3 秒无语音放弃、20 秒上限、有底噪时不误判）、分句、`claude` / `codex` 的参数和输出解析（样例）、状态流转（正常流程、手动 stop、cancel、打断、回答期间忽略上行音频、连接断开、各种出错、续接与 5 分钟重开、Claude 未登录改用 Codex）、下行音频的实时节奏（领先不超过约 300 ms）、bridge 路由。
- 语音，不接真机的端到端（2026-12-29，真实 bridge 进程 + 真实 `whisper-cli` + 真实 `codex exec` + 真实 `say`）。用 `say` 合成中文问题，由模拟器按 20 ms 一帧的实时节奏当作上行音频送入，送完后继续送静音让 bridge 自己断句：

  | 通道 | 问题 | bridge 识别出 | 回答（`speaking` 文字） | 下行音频 | 用 `whisper-cli` 反识别下行音频 | bridge 判定说完 → 第一帧下行音频 |
  |---|---|---|---|---|---|---|
  | WebSocket | 今天星期几？用一句话回答。 | 今天星期几,用一句话回答。 | 今天是星期二。 | 79 帧 / 1.6 s | 今天是星期二。 | 8.3 s |
  | WebSocket（续接上一句） | 那明天呢？ | 那明天呢。 | 明天是星期三。 | 83 帧 / 1.7 s | 明天使星期三。 | 6.6 s |
  | 伪终端（bridge 的串口代码） | 一加一等于几？ | 一加一等于几。 | 一加一等于二。 | 65 帧 / 1.3 s | 1+1等于2 | 7.7 s |

  - 当天确实是星期二；第二句答对说明会话续接生效。
  - 耗时里识别约 0.63 秒，从拿到回答文字到第一帧音频（合成第一句）约 0.8 秒，其余 5–7 秒都在等 `codex exec` 出回答（单独运行 `codex exec` 测得从启动到出回答 5.4–5.8 秒，推理强度设成 `none` 或 `low` 没有差别）。从最后一个有声音的帧算起，还要再加约 1 秒的静音断句。
  - 机器人用手动 `stop` 的话可以省掉那 1 秒。
- 语音，实测选 Claude 的情况：本机的 `claude -p` 当前报「Failed to authenticate: this login reached its time limit and cannot be renewed」，bridge 识别出这是未登录，念了「Claude 没登录，这次由 Codex 回答。」之后由 Codex 回答（未登录的判定用了约 2.5 秒）。
- 语音，实测中途取消：`thinking` 阶段发 `cancel`，bridge 立刻回 `idle`，之后没有再下发任何东西，`codex exec` 进程被结束（事后检查没有残留进程）。

2026-12-29 新增功能的验证（全部在临时状态目录里，真实的 `~/.claude`、`~/.codex`、`~/Library/LaunchAgents`、`~/.stackchan-agent` 没有写过）：

- **控制通道，端到端**：真实 bridge 进程 + 模拟器（伪终端冒充串口，走 bridge 真正的串口代码）+ 真实的 `stackchan-hook` 进程 + 一条订阅连接。结果：
  - `subscribe` 立刻收到快照，`conns` 里是 `serial#1` 在线、固件 `sim-0.1.0`，`settings` 是模拟器 `hello` 里报的 `vol:3`。
  - 喂一条 `PermissionRequest`：快照里出现 `asks`（`tool:"Bash"`、`summary:"npm run build"`、`session:"s1"`），模拟器收到 `ask`。
  - 在订阅连接上发 `answer allow`：hook 进程输出 `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`，模拟器收到 `cancel`，下一条快照里 `asks` 为空、会话回到 `working`。另开一条连接发 `answer deny`：hook 输出 deny。
  - `set vol 5`、`set dnd true`：模拟器收到两条 `set` 并回 `cfg`，快照里 `settings` 随之变成 `vol:5, dnd:true`。在模拟器上调音量（它发 `cfg`）：快照跟着变。
  - 改 `config.json` 后 `reload`：回复 `applied:["allowMacApproval","askTtlSec"], restart:["ws.port"]`；之后新的授权时限确实变短，`allowMacApproval=false` 时 `answer` 回 `err`、模拟器上仍可应答。`config.json` 写坏时 `reload` 回 `err`。
  - 原有的 `status` 请求照常。
- **Wi-Fi 配对，端到端**（同上的环境，bridge 以 `--ws-host 0.0.0.0`、测试端口启动）：`wifi-setup` 从标准输入读名称和密码，模拟器经伪终端收到 `wifi` 消息（名称、本机地址 `192.168.1.x`、端口、16 个字符的密码、48 个字符的密钥）。bridge 的日志、模拟器的输出、快照、`config.json`、`wifi-setup` 自己的输出里都搜不到密码。`ws.host` 是 `127.0.0.1` 时 `wifi-setup` 被拒并提示怎么改。**交互式输入（终端里不回显）没有手动试过**，只走了标准输入这条路。
- **hooks 写入**：把本机真实的 `~/.claude/settings.json`（已经用旧脚本装过）和 `~/.codex/hooks.json` 拷到临时目录，对副本运行：
  - Claude 副本上 `install --apply-hooks --agent claude`：输出「无需改动…10 个事件」，文件逐字节不变。卸载再安装后，内容和键的顺序都与真实文件相同。
  - Codex 副本上安装：8 个事件各追加一条，原有条目的内容和位置都没变；再运行是「无需改动」；卸载后内容与原文件相同。
- **launchd**：`service install --plist-dir <临时目录>` 写出的 plist 通过 `plutil -lint`；`install.json` 内容正确；`status` / `restart` / `uninstall` 在临时目录下只动文件，没有调用 launchctl。`--dry-run` 不写任何东西。**没有真的执行过 `launchctl bootstrap`**，所以「登录自启、被杀后自动拉起、launchd 环境下能读钥匙串和串口」都没有验证。
- **串口自动发现**：只有单元测试（假的设备列表和假串口）：没有设备时不打开任何东西、插上后连上、拔掉换口再插能重连。没有在真机上试。
- **WebSocket 上的音频**：单元测试里双向各 500 帧、以实时 10 倍的速度发，不丢不乱序。之前的语音端到端也是走 WebSocket。没有在真的 Wi-Fi 链路和 ESP32 上试。
- **项目模式语音，端到端**（真实 bridge + 模拟器走 WebSocket + 真实 `whisper-cli`（`large-v3-turbo` 模型）+ 真实 `claude -p` / `codex exec` + `say`），`voice.project.dir` 指向本仓库的 `bridge/`，问「这个项目的 package.json 里，name 字段写的是什么？」：

  | 对象 | 回答 | 说完 → 第一帧音频 | 说完 → 播完 |
  |---|---|---|---|
  | Codex | 「我看一下项目里的配置。」「name 字段写的是 stackchan-agent-bridge。」 | 11.7 s | 29.3 s（这次测的是加「提前返回」之前的代码） |
  | Claude | 「package.json 里的 name 是 stackchan-agent-bridge。」 | 8.6 s | 12.0 s |

  两家都确实读了文件。`claude -p` 这次是登录状态，所以 **Claude 的语音对话（含 `--resume` 续接）第一次真正跑通**：连问两句「一加一等于几？」，第二句答「等于2，还有别的想问的吗？」。没有试过让它改文件（预期被拒绝）。
- **语音延迟实测**（闲聊模式，手动 `stop`，同上的环境）：

  | 环节 | Claude | Codex |
  |---|---|---|
  | 识别（`large-v3-turbo`，每句都重新加载模型） | 1.6 s | 1.6 s |
  | 识别完 → 回答的第一段文字 | 2.9 s | 6.8–9.3 s |
  | 第一句合成（`say`）→ 第一帧音频 | 1.3 s | 0.8 s |
  | 合计：说完 → 第一帧音频 | 5.9 s | 9.3–11.7 s |

  瓶颈依次是：对话进程每句冷启动（Claude 约 3 秒，Codex 约 7–9 秒）、识别每句重新加载 1.6 GB 的模型（换回 `base` 是 0.6 秒，但识别差）、第一句的合成。分句流式合成已经有了（出一句念一句）。这次只做了一处改进：Codex 回答完就结束这一轮，不等进程收尾，「说完 → 播完」从 17.5 秒降到 10.6 秒（同一个问题）；紧接着的下一句因为要等上一个进程退出，实测「说完 → 第一帧音频」是 18 秒。要再明显缩短需要常驻的对话进程和常驻的识别服务（`whisper-server`），没有做。

- **无线升级和调试命令转发（2026-12-30）**：`test/ota.test.ts` 16 项，用真的 `Bridge`、`OtaManager`、`WsTransport`（127.0.0.1 临时端口）和真实的 HTTP 请求，机器人用假连接加模拟器的下载代码。覆盖：升级全程；401 / 403 / 404 / 405；口令过期、用过作废、升级失败后作废；`err` 各路径和超时；各种拒绝开始的情况；重新上线的几种判断；`hold` 在 WebSocket 上被拒、在 USB 上转发；截屏收齐 / 少行 / 并发；ctl 通道上的三个操作；协议编解码；日志里没有口令、密钥、调试内容。
  另外在临时目录里起了真的 bridge 进程（监听本机的局域网地址、随机端口、临时配对密钥）和 `--plain` 模拟器，用 CLI 跑了一遍：`ota`（1.5 MB 的随机文件，模拟器真的拉下来核对 SHA-256，断开重连后版本号变了，CLI 打印新旧版本、退出码 0）、`--ota-fail battery`（打印「电量太低」、退出码 1）、机器人不在线时 `ota`（退出码 1）、`ctl dbg`、`ctl dbg` 发 `hold`（被拒、退出码 1）、`ctl shot --lcd`（存下的 PNG 解出来和 `proxy.py` 的换算逐字节相同）。bridge 和模拟器的输出里没有口令和密钥。

没验证：

- **无线升级没有和真机联调。** 固件端的下载、写分区、校验、重启都没见过；真机下载几 MB 时 `prog` 的节奏、Wi-Fi 差时的表现、重启后多久回来、USB 上的机器人重启时串口是否重新枚举，都要真机确认。模拟器在本机下载是瞬间完成的，所以 CLI 的进度显示只见过 0% 直接到完成。launchd 启动的 bridge 读「文稿」「下载」里的固件文件会不会被系统拦，也没试。
- **`ctl dbg` / `ctl shot` 没有对真机试过**，尤其是经 WebSocket 时固件是否把 `dbg` 回复和截屏行发回同一条连接（现在的固件是直接往串口打印）。
- **`--apply-statusline` 我没有在真实的 `~/.claude/settings.json` 上运行**。不过端到端里控制通道的快照显示本机 `integrations` 是 `claudeHooks:true, statusline:true, codexHooks:false`，说明真实配置里这两项已经装了（不是这次装的）。
- Claude 的语音对话在 2026-12-29 跑通了（见上面「项目模式语音，端到端」），之前「未登录」的记录作废。没验证的是：长回答的逐句流式播放、`speaking` 期间打断。
- **语音没有和真机联调。** 没验证的包括：真实麦克风的音量和底噪下静音检测的门限是否合适；真机串口上 44 KB/s 双向音频是否丢数据；机器人侧缓冲和播放是否跟得上 bridge 的发送节奏；用户真人说话（而不是 `say` 合成的干净语音）的识别效果。
- 英文问答没有做端到端（只单独确认过 `whisper-cli` 加了中文提示语后英文句子仍然识别正确，以及 `say -v Samantha` 能输出需要的格式）。
- `speaking` 期间发 `cancel`、以及用新的 `start` 打断，只有单元测试，没有在真实进程上试。
- 模拟器全屏界面里的 `v` / `t` / `x` 按键和 `--play` 没有手动操作过（端到端用的是 `--plain --voice-once`）。
- **Claude 额度仍然没有取到真实数据。** OAuth 接口这边，钥匙串条目 `Claude Code-credentials` 里的访问令牌已过期，接口返回 401，用户运行过 `claude` 之后依旧如此。钥匙串里另有两个带后缀的条目（`Claude Code-credentials-5a4f27af`、`-7bba477b`），自动模式的权限检查不允许读取，没有读。状态栏这边，端到端用的是手工构造的 JSON（37% / 52% 是编的），因为 install 不写配置，真实的 Claude Code 还没有调用过 `stackchan-statusline`。
- 两个来源的解析都只用样例测过：OAuth 的样例字段来自 claude-dashboard 插件的类型定义，状态栏的样例来自官方文档的示例。
- 没验证真实 Claude Code 给状态栏命令的 stdin 里确实带 `rate_limits`（文档说订阅用户在第一次响应后才有），也没验证 Claude Code 取消运行中的状态栏命令时包裹器的表现。
- 真实的 Claude Code hooks 已由主控装到 `~/.claude/settings.json`（快照里 `claudeHooks:true`），但 bridge 这边没有做过针对性的记录：决策 JSON 被 Claude Code 接受、无输出时终端提示照常出现、hook 等待期间终端提示是否同时可用、和本机已有的其他 `PermissionRequest` hook 如何共存，这几点以主控在真实会话里的观察为准。
- Codex 的 hook（包括授权决定回传）没有在真实 Codex 会话里跑过。
- 没碰真实串口，没和固件联调。打开串口是否会让 CoreS3 复位（DTR/RTS）没有验证。
- 模拟器的全屏交互模式没在真实终端里手动操作过；画面渲染有单元测试，端到端用的是 `--plain` 模式。
- mDNS 广播在本机用 `dns-sd -B` / `-L` 查到了（实例名 `StackChan Agent`，端口正确），bridge 退出后 `dns-sd -R` 进程跟着结束；没有从另一台设备或真机上查过。
- Wi-Fi 扫描 / 状态 / 清除、`/pair` 配对：单元测试加端到端（临时目录、伪终端模拟器当 USB、另一个没有密钥的模拟器走 `/pair`，端口 18766）都通过；没和固件联调。
- 429 的退避只有单元测试，没遇到真实的 429。

## 未解决的问题

1. 状态栏包裹器和 Claude Code 的 hooks 在本机真实配置里已经装上（快照的 `integrations` 显示 `statusline:true`、`claudeHooks:true`），不是 bridge 这边的测试装的。真实 Claude Code 会话是否已经在更新 `claude-quota.json`，没有核对。
2. **Claude 凭据在哪个钥匙串条目。** 用户运行过 `claude` 后默认条目仍是过期的令牌，说明日常用的 Claude Code 把凭据存在别处，很可能是带后缀的条目。如果要用 OAuth 来源，需要用户确认条目名并写进 `config.json` 的 `claudeKeychainService`。只用状态栏来源也能工作。
3. **hook 等待期间用户体验。** 如果 Claude Code 在 hook 返回前不显示终端提示，机器人不在手边时每次授权要多等 `askTtlSec`。届时可以把时限调短，或依赖心跳更快地判定离线。
4. **Codex 的 hooks 还没有装到真实的 `~/.codex/hooks.json`**，装了之后还要在 Codex 里用 `/hooks` 信任，并在真实会话里确认授权决定能回传。
5. **launchd 自启和 Wi-Fi 配对只做了电脑侧**，都没有在真实环境里跑过；固件侧的 `wifi` / `set` / `cfg` 由固件实现。
11. **Mac 面板不能代替不在线的机器人**：机器人不在线时授权不排队，面板上看不到。要改成「有面板订阅就排队」需要先确认 hook 等待期间终端提示是否同时可用（第 3 条），否则机器人不在时每次授权都要多等一个时限。
12. **串口自动发现只按名字挑第一个 `cu.usbmodem*`**，不验证它是不是机器人。电脑上还插着别的同类设备时要手工写 `serial.path`。
13. 项目模式的写操作走授权卡片（2026-12-29 晚做了，默认关，见[项目模式里动手](#项目模式里动手写操作走授权卡片)）。还没解决的：
    - **只有 Claude 支持，Codex 一直只读。**
    - **没有在真机上验证过**：语音进行中（`thinking` / `speaking`）机器人屏幕能不能正常弹出并应答授权卡片、应答后语音状态是否正常继续、`start` 被忽略时固件的表现，都要固件侧确认。
    - `Edit` / `Write` 的卡片只显示文件路径，看不到改动内容（卡片正文上限 160 字符）。
    - `Bash` 的每一条命令都出卡片，包括只读的命令（没法可靠地判断一条命令有没有副作用）。提示语里要求读东西用 `Read` / `Grep` / `Glob`，但模型不一定每次照做。
    - 有卡片在等时只拦这一轮语音自己的 `start`；终端会话的授权卡片在等时，语音照常可以开始（它本来也应答不了卡片）。
    - `claude -p` 续接会话时沿用会话开头的系统提示，所以只读和能动手的会话是分开记的，切换开关后上下文不连续。
15. 无线升级（2026-12-30 做了电脑侧，固件侧同时在做）：
    - 下载口令是一次性的，不支持断点续传；固件的 HTTP 客户端如果会先发 `HEAD` 或失败后自动重试，第二次会得到 404。
    - 升级进行中 bridge 不拦新的授权和语音，靠机器人自己报 `busy`。
    - 机器人中途自己重启了（没报 `err` 也没报 `done`）只能等 5 分钟超时。
    - `tap` / `swipe` 这类模拟触摸的调试命令经 WebSocket 照常转发；如果某个页面上点一下就能应答授权，它们和 `hold` 是同一类风险，要不要一起拦由固件侧定。
14. 设计文档 8.2 节写的控制请求是 `{"t":"ctl",…}`，实际实现按主控的约定是 `{"kind":"ctl",…}`（和 socket 上其他请求一致）。
6. 每次工具调用都会启动一次 Node 进程来转发事件（约几十毫秒）。Claude Code 侧用 `async: true` 放到后台；Codex 侧的 `async` 没实测，install 计划里保持同步、5 秒超时。
7. **语音的响应时间**：选 Codex 时从说完到开始念要 7–9 秒，几乎全是 `codex exec` 每次启动加出回答的时间。要明显缩短，需要让对话进程常驻（比如 Codex 的 app-server，或 Claude 的流式输入模式），今晚没有做。Claude 那边是逐字流式的，预计会快一些，但未登录测不了。
8. （已解决）`claude -p` 在 2026-12-29 是登录状态，Claude 语音可用。登录过期时仍会由 Codex 代答（会先说明），除非 `voice.fallbackToCodex = false`。
9. 语音对话在 `~/.codex/sessions` 和 `~/.claude/projects` 里会留下会话记录（续接需要它们），目前不清理。
10. 没开额度来源（`providers.claude = false`）时 bridge 仍会给机器人发一条空的、标陈旧的 Claude 额度。不影响使用，顺手记一下。

## 给设计文档的建议

没有改 `docs/DESIGN.md`。建议在第 4 节补上：

1. `answer.choice` 的第三个取值 `pc`，以及 `note.kind` 的取值 `done` / `input`。
2. `quota` 增加可选字段 `"err":"auth"`，用于显示「请在电脑上运行一次 claude / codex」。只在出错时出现。
3. `ask` 增加可选字段 `"opts":["deny","pc"]`，表示这张卡片不提供「允许」（第 7 节的白名单需要它）。缺省表示三种都可选。
4. 写明 `win` 数组可能少于两项、`reset` 为 0 表示未知、窗口 id 的取值。
5. 写明心跳约定和「机器人发 `hello` 即可要回全部状态」，以及 bridge 的回应不带 `hello`（否则双方会互相 `hello` 不止，实现时踩到过）。
6. 写明 `cancel` 也用于收起「等待输入」提示，以及未知 id 的 `cancel` 应忽略。
7. 3.2 节：Codex 的授权可以经 `PermissionRequest` hook 回传；`notify` 在本机已被占用，改用 `Stop` hook。
9. 补上 `ota`（`start` / `prog` / `err` / `done`）、`dbg`、`shot` 三种消息，以及 `GET /fw/<口令>` 的规则，内容见上面「无线升级固件」「调试命令转发」两节。
8. 第 6 节（语音）：把上面「语音协议」一节的内容并进去。和主控给的草案相比，实现里多出来、需要固件知道的只有三点：`thinking` 会先来一条不带 `text` 的；新的 `start` 可以直接打断当前回答（bridge 回 `listening`，不回 `idle`）；录音期间 1.5 秒收不到任何 `au` 会被当作机器人那边停了。
