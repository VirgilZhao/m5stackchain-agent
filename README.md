# StackChan Agent Monitor

让 M5Stack StackChan 显示 Claude / Codex 额度、提示作业事件、在机器人上应答授权，并能语音对话。设计见 [docs/DESIGN.md](docs/DESIGN.md)。

![机器人屏幕总览](docs/screenshots/overview.png)

机器人屏幕的真实截图（320×240 放大两倍）。第一行：待机、工作中、任务完成、在听、在想；第二行：在说、额度总览、Claude 额度、Codex 额度、授权卡片。表情和语音状态是用调试命令摆出来的，授权卡片和 Codex 会话是演示数据。

- `firmware/`：机器人固件（PlatformIO + Arduino + 官方 StackChan-BSP）
- `bridge/`：电脑端守护进程（Node），详见 [bridge/README.md](bridge/README.md)
- `macapp/`：Mac 菜单栏程序（Swift），详见 [macapp/README.md](macapp/README.md)
- `backup/stackchan-factory-16MB.bin`：出厂固件的完整备份（2026-12-29 读出）

## 当前状态（2026-12-30，固件 0.5.1）

机器人上跑的是本项目固件 0.3.0，经 USB 与电脑上的 bridge 连接。菜单栏程序已能连上真实的 bridge。

### 已在真机上验证（通过串口读回状态和屏幕截图）

- 屏幕各页面渲染、中文显示。
- 与 bridge 握手，收到真实的 Claude 和 Codex 额度（接口各只返回了 7 天窗口）。
- 授权卡片：用手工构造的请求喂给 hook，在机器人上「允许 / 拒绝 / 回电脑」三种应答，hook 的输出都正确。应答是用调试命令模拟的触摸。
- 真实 Claude Code 会话的状态（工作中 / 空闲）出现在机器人会话页上。
- 任务完成提示：横幅、开心表情。
- 舵机：按指令到位（角度反馈吻合）。
- 语音：真实麦克风录音 → 本地识别 → Claude 回答 → 合成 → 播放，整轮走通（问题是用电脑扬声器放出来的）。说完到出声约 5–6 秒。
- 语音播放不断流：播放改到独立任务后，固件自带的统计显示喇叭空转 0 次（改之前一轮 33 次）。
- 设置同步：电脑改音量 / 勿扰，机器人照做并回报；音量档位重启后保留。
- bridge 控制通道：`ctl snapshot` 取到完整状态；菜单栏程序据此显示。

### 没有验证，需要人在场确认

- 修复后的**播放听感**、各音量档的实际响度。
- **灯带**实际显示。
- **真实手指触摸屏幕**（包括按住 0.6 秒允许）。
- **真人说话的识别准确率**：换成 large-v3-turbo 后没有可信的对比（合成语音不适合当测试材料）。
- **接近亮屏**：传感器有读数，阈值是估的。
- **真实的授权卡片**：hook 已装，还没有一次真实授权请求触发过；与本机其他 PermissionRequest hook 并存时谁的决定生效未测。
- **Codex 的 hook**：已在 Codex 里用 `/hooks` 信任。2026-12-30 实测：会话状态和任务结束事件能送到；Codex 切到会询问的权限模式（on-request）后，真实的审批请求在机器人上弹出卡片并能应答（试的是拒绝，允许没试）。Codex 处在不询问的权限模式时不会发起审批，机器人也就没有卡片，这是正常的。
- **菜单栏程序的按钮**：界面重做后没有点过（重做前对假 bridge 点过，动作代码未改）。

### 已知未完成

- **固件版本号**：0.5.0 这个号在 2026-12-30 当天对应过好几版内容（无线升级、电池供电状态、两家状态标签都是在它上面加的）。从 0.5.1 起，每次改动固件都要升版本号。
- 菜单栏程序的设置窗口「通用」页有「固件」一栏：显示当前版本和上次升级结果，可以用项目里刚编译的固件或另选文件做无线升级，带进度。2026-12-30 从这里实际升级过一次，成功。
- 脸页两家状态标签的「等你」状态、语音对象切成 Codex 时的排版没看过实际效果。

- **Wi-Fi**：USB 配网和屏幕配网加配对都已在真机上走通（见下面的 Wi-Fi 一节）；Wi-Fi 下的语音和断线重连没测。
- **机器人屏幕界面**：已重做（Bloub 风格的脸、官方图标、新授权卡片、屏幕配网页面），只看过真机静帧截屏；动画观感、真实手指触摸未验证。
- **无线升级和调试**（固件 0.5.0 起）：`stackchan-agent ota <firmware.bin>` 让机器人经 Wi-Fi 拉取新固件，校验 SHA-256 后写进空闲槽位并重启；新固件 3 分钟内联系不上电脑会自己回滚。`stackchan-agent ctl dbg '<json>'` 和 `ctl shot <out.png>` 经 bridge 发调试命令和截屏，USB 和 Wi-Fi 都能走。2026-12-30 在真机上用真正的 bridge 升级过一次（约 40 秒，槽位切换成功），之后拔掉 USB 又升级了一次，命令、进度和下载全走 Wi-Fi，也成功；不插 USB 时的截屏和查状态也正常。没测的：升级中途断网、电量低或正在语音时拒绝升级、新固件崩溃时的回滚。唤醒词模型不随固件更新，仍需 USB。经 Wi-Fi 来的调试命令不能应答授权卡片，也不能在 Wi-Fi 页面里输入。
- **唤醒词**：固件 0.4.0 起可以说「你好小智」或「Hi Stack Chan」唤醒（乐鑫 ESP-SR，在机器人本地识别）。「你好小智」由两个模型同时听。2026-12-30 真人试过有反应；唤醒率和误唤醒率没有统计过，合成语音测试里出现过把「你好小张」当成唤醒词的情况。灵敏度可调（`sens`，-10 到 20，默认 5）。开着唤醒词待机更耗电，多多少没测。唤醒词和任何语音都不能应答授权卡片。
- **项目模式语音**默认关闭（`voice.project.enabled`），开启后每句话在最近活跃的项目目录里回答，更慢。默认只读；再打开 `voice.project.allowWrite` 后，Claude 语音会话要改文件或跑命令时会弹授权卡片，必须在屏幕或菜单栏上应答（Codex 语音保持只读）。2026-12-30 在真机上走通：唤醒后语音让它改文件，屏幕弹卡片，按住允许后文件确实被改；语音让它删文件，点拒绝后文件还在，两次它都接着用语音说明了结果。测完开关已关回。没测的：免打扰时的表现、在菜单栏上应答、Wi-Fi 下。已知不足：改文件的卡片只显示路径不显示改动内容；每条命令都会弹一次卡片。
- Codex 语音较慢（说完到出声 9–12 秒）。

## 日常使用

- **点一下脸** → 额度页；**左右滑** → 详情、会话、设置；10 秒不动回到脸。
- **摸一下头** → 提示音后说话，停顿约 1 秒。回答播完后会自动再听一轮，不说话就安静结束。脸页左上角点一下可在 Claude / Codex 之间切换。
- **脸页顶部**：左上角是语音对话的对象；它右边是 Claude 和 Codex 各自的运行状态标签（工作 / 等你 / 空闲），两家同时可见，某一家没有会话时不显示它的标签。
- **电池图标**（屏幕右下角和菜单栏面板右上角）：插着电源时变绿并带闪电，充电中按当前电量填充，充满后填满；没插电时是灰色，低于 20% 变红。电量百分比按电池电压估算，插电时会偏高十个点左右。菜单栏上的供电状态随心跳更新，最多晚 30 秒。
- **音量**：设置页「音量」一行的 `-` / `+`，五档，0 为静音。也可以在菜单栏面板里调。
- **授权**：卡片上按住「允许」0.6 秒，或点「拒绝」「回电脑」；也可以在菜单栏面板里应答。语音不能批准授权。
- 手工触发一张授权卡片 / 一次「任务完成」：

```bash
cd bridge && echo '{"session_id":"t1","cwd":"/tmp/my-project","hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"npm run build"}}' | node dist/src/hook.js
```

```bash
cd bridge && echo '{"session_id":"t1","cwd":"/tmp/my-project","hook_event_name":"Stop"}' | node dist/src/hook.js
```

## 运行

平时由开机自启的后台服务运行（见下）。烧录固件：

```bash
firmware/tools/reflash.sh --no-flash   # 重启代理和 bridge，不烧录
firmware/tools/reflash.sh              # 编译、烧录、重启
```

不需要调试时可以不用代理，直接：

```bash
cd bridge && node dist/src/cli.js start --serial /dev/cu.usbmodem2101
```

查看状态：`cd bridge && node dist/src/cli.js status`

菜单栏程序：

```bash
cd macapp && ./build.sh && open "build/StackChan Agent.app"
```

### 开机自启（已安装，2026-12-29）

bridge 由 launchd 用户代理 `com.stackchan.agent.bridge` 运行：登录时启动，退出后自动拉起，直接打开机器人的串口，日志在 `~/.stackchan-agent/logs/bridge.log`。已验证：安装后机器人连上并取到额度；强杀和普通结束后约 10 秒内自动恢复；`service restart` 可用。电脑重启后是否自动连上没有验证。服务运行中重装（`service install`）曾经会失败并把服务留在卸掉的状态，2026-12-30 已修（重新注册失败时重试）。

```bash
cd bridge && node dist/src/cli.js service status      # 也有 install / uninstall / restart
```

烧录固件用 `firmware/tools/reflash.sh`，它会在烧录期间让出串口再把服务装回去。要用调试代理截屏时用 `reflash.sh --no-flash --debug`（会卸掉服务），调完用 `service install` 恢复。

### Wi-Fi（2026-12-29 真机实测通过）

两种配网方式都在真实网络上走通了：

- **插着 USB**：菜单栏程序的设置 → Wi-Fi 页选网络、输密码；配对密钥经 USB 交给机器人，拔线后十几秒内改走 Wi-Fi。
- **没有 USB**：机器人屏幕的设置 → Wi-Fi，选网络、用屏幕键盘输密码；它用 mDNS 找到电脑，屏幕显示 4 位配对码，在菜单栏面板核对后点允许。

电脑端需要 `~/.stackchan-agent/config.json` 里 `ws.host` 为 `0.0.0.0`、`ws.mdns` 为 `true`（`wifi-setup --enable-lan` 只改前者）。屏幕上的「忘记此网络」保留配对；连配对一起清要插 USB 后运行 `node bridge/dist/src/cli.js ctl wifi-clear`。

没测：Wi-Fi 下的语音对话、路由器重启或电脑换地址后的自动重连、配对被拒绝和超时的真机表现。

## 对电脑做过的改动

- `brew install platformio`。
- `~/.claude/settings.json` 的 `statusLine` 换成了包裹命令（原命令照常执行）。备份：`~/.claude/settings.json.stackchan-backup-20261228-171207`。还原：`node bridge/dist/src/cli.js uninstall --apply-statusline`。
- 新建 `~/.stackchan-agent/`（配置、识别模型、日志）。
- Claude Code 的 hook 已装进 `~/.claude/settings.json` 的 `hooks`（10 个事件，各追加一条，别人的条目不动）。备份：`~/.claude/settings.json.stackchan-backup-20261229-020728`。移除：`node bridge/dist/src/cli.js uninstall --apply-hooks --agent claude`。bridge 没在运行或机器人不在线时 hook 不输出任何决定，授权照常在电脑上问。
- Codex 的 hook 已装进 `~/.codex/hooks.json`（8 个事件）。备份：`~/.codex/hooks.json.stackchan-backup-20261229-025117`。移除：`node bridge/dist/src/cli.js uninstall --apply-hooks --agent codex`。
- `~/.stackchan-agent/config.json`：识别模型改为 `ggml-large-v3-turbo.bin`（约 1.6 GB，已下载到 `~/.stackchan-agent/models/`），识别语言固定中文，额度轮询 180 秒，项目模式语音关闭。
- 开机自启：`~/Library/LaunchAgents/com.stackchan.agent.bridge.plist`。移除：`node bridge/dist/src/cli.js service uninstall`。
- 菜单栏程序已注册为登录项（2026-12-30，在它的设置里打开了「登录时启动」）。登录项指向 `macapp/build/StackChan Agent.app`，移动或删除项目目录后会失效。这个开关同时管 bridge 后台服务：关掉它会把后台服务一起卸掉。电脑重启后是否都自动起来没有验证。

## 恢复出厂固件

```bash
~/.platformio/packages/tool-esptool/esptool --chip esp32s3 --port /dev/cu.usbmodem2101 write-flash 0 backup/stackchan-factory-16MB.bin
```

先停掉代理和 bridge。这条恢复命令没有实际执行过；也可以用官方的 M5Burner。

## 许可

本项目的代码以 MIT 协议发布，见 [LICENSE](LICENSE)。第三方内容不在其内，各按自己的许可：动画参考的来源见 [firmware/THIRD_PARTY_NOTICES.md](firmware/THIRD_PARTY_NOTICES.md)；`firmware/models/` 下的唤醒词模型来自乐鑫 ESP-SR，许可见 `firmware/models/LICENSE.esp-sr`；固件里的 Claude、Codex 图标是各自公司的商标。
