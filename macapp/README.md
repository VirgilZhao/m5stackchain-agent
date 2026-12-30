# StackChan Agent 菜单栏程序

bridge 的管理者和观察者：在 Mac 菜单栏里看机器人是否在线、额度、会话、待处理的授权和最近一次语音，并能应答授权、调勿扰和音量、重启 bridge、改配置。设计见 [../docs/DESIGN.md](../docs/DESIGN.md) 第 8 节。

它不碰串口、不取额度、不读登录令牌、不跑语音，这些都在 bridge 里。菜单栏程序退出或崩溃，机器人照常工作。

状态（2026-12-29）：单元测试通过；对一个假 bridge 验证过面板和设置窗口的各种状态。**还没有和真的 bridge 联调过**，见[验证情况](#验证情况)。

## 编译和运行

需要 macOS 15 以上和 Xcode 自带的 Swift 工具链，没有第三方依赖。

```bash
swift build          # 编译
swift test           # 单元测试
./build.sh           # 打包成 build/StackChan Agent.app（release，带应用图标，ad-hoc 签名）
                     # STACKCHAN_APP_OUT=<目录> ./build.sh 可以打到别处，不动 build/ 里正在运行的那份
open "build/StackChan Agent.app"
```

想常驻就把它拷到 `~/Applications/`，再在「设置 → 通用」里打开「登录时启动」。只在本机自用，不公证、不分发。

`swift run StackChanAgent` 也能跑，但那样不是 `.app` 包：会出现 Dock 图标，也设不了登录项。

## 界面

- **菜单栏图标**：一张小机器人脸，模板图（只有黑和透明，由系统按菜单栏的深浅着色），所以四种状态靠形状区分：

  | 状态 | 样子 |
  |---|---|
  | bridge 在运行，机器人在线 | 实心脸，眼睛和嘴镂空 |
  | bridge 在运行，机器人不在线 | 空心脸，闭着眼 |
  | 连不上 bridge | 空心脸，一道斜杠划过 |
  | 有待处理的授权或配对请求 | 实心脸，右上角多一个圆点 |

- **面板**（点图标弹出，宽 344，一块块圆角卡片，自上而下）：
  - 头部：机器人脸（在线睁眼、不在线闭眼、bridge 没运行时变灰打叉）、在线状态、连接方式、固件版本，右边是电量。
  - 配对请求（有才显示，在最上面）：青色卡片。「有机器人请求配对，它屏幕上的数字是 4821 吗？」，数字一格一格放大显示，上面是机器人名字和来源地址，右上角剩余时间，「允许 / 拒绝」。「允许」不绑回车，免得没核对数字就按掉。
  - 待处理授权：橙色卡片，在配对请求下面、其余内容上面。工具名、来自哪个会话、右上角剩余时间（最后 10 秒变红），底边一条随时间缩短的线；命令摘要用等宽字体放在单独的框里；「允许」是实心主按钮（第一张卡片的「允许」响应回车），「拒绝」红字，「回终端」普通。按 bridge 给的 `opts` 决定显示哪几个。没有授权时这里是一行「没有待处理的授权」。
  - 额度：每个来源一行名字，下面各窗口并排，各有百分比、进度条和重置倒计时。进度条低于 60% 绿，60–85% 黄，高于 85% 红。数据陈旧或需要重新登录时名字右边有一粒小标签，数字和进度条变灰。右上角刷新。
  - 会话：状态色点（工作中蓝色带呼吸光晕、等输入黄、等授权橙、完成绿、空闲灰）、名字、来源、状态文字。
  - 最近一次语音：听到的话、谁回答的、各环节耗时；正在进行时右上角显示「聆听中 / 思考中 / 朗读中」。
  - 勿扰开关和五格音量条（点或拖，松手才发命令，最左边是静音）。
  - 底栏：重启 bridge、日志、bridge 版本、设置、退出。命令出错或重启结果显示在底栏上方。
  - 空状态：没有额度数据、没有会话各有图标加两行说明；连不上 bridge 时整块换成「连不上 bridge」（带「启动 bridge」「看日志」）或「尚未安装后台服务」（带可复制的安装命令）。
  - 内容比屏幕高时（授权很多）中间部分可以滚动，底栏始终在。
- **设置窗口**：标准的 macOS 设置样式（工具栏式标签页、分组表单）。通用（登录时启动、串口设备、bridge 和机器人的状态、状态目录和配置文件的位置）、语音（识别模型、识别语言、合成声音、默认回答方）、授权（远程批准、允许在 Mac 面板上批准、等待时限）、Wi-Fi（见下）、集成（三项集成的安装状态和对应命令）。保存结果、配置文件读不了、「要重启 bridge 才生效」在窗口底部出现一条提示，后者带「重启 bridge」按钮。
- **设置里的 Wi-Fi 页**（DESIGN 4.1）：
  - 「允许机器人经 Wi-Fi 连接」开关。改的是 config.json，要重启 bridge 才生效；配置和 bridge 实际状态（快照里的 `wifi.lan`）不一致时开关下面多一行「还没生效」和「重启 bridge」。
  - 机器人现在走 USB 还是 Wi-Fi（看在线连接的 `kind`，两条都在线时都列出）、它连的网络名和状态、IP。
  - 配网：「扫描」让机器人列出附近的网络（信号强度、是否加密），点一行填入名称，也可以手输；密码框默认不显示，旁边的眼睛可切换；「发送给机器人」。再下面是「清除机器人的 Wi-Fi 设置」，要在确认框里再点一次。
  - 机器人不经 USB 在线时（没有 `kind` 为 `serial` 且在线的连接），配网和清除都停用，并显示「需要用 USB 线连上机器人，或在机器人屏幕的设置里配置。」
  - 密码只在这一页的输入框里（内存中）：发出去就清空，离开这一页也清空；不写 config.json，不进提示文字。`CtlCommand` 被打印时密码显示为「<隐去>」。
- **应用图标**：橙色底上的白色小机器人，代码画的（`AppIconArt.swift`），`build.sh` 生成 `AppIcon.icns`。菜单栏程序平时没有 Dock 图标，这个图标出现在访达、登录项列表和设置窗口切换器里。
- 深色和浅色都支持，颜色用的是系统语义色。

## 与 bridge 的对接

状态目录默认 `~/.stackchan-agent`，可用环境变量 `STACKCHAN_AGENT_HOME` 覆盖（和 bridge 一致）。

| 路径 | 用途 |
|---|---|
| `bridge.sock` | 控制通道。连上就发 `{"kind":"ctl","op":"subscribe"}`，之后每收到一条 `{"t":"state",…}` 就整个替换面板状态 |
| `install.json` | `{"node":"…","cli":"…"}`，用来调用 `node cli.js service install\|uninstall\|restart`。不存在时面板提示「尚未安装后台服务」，不猜路径 |
| `config.json` | 唯一的配置来源。设置窗口每改一项就重读文件、只改那一个键、原子写回，然后发 `reload` |
| `logs/` | 「日志」按钮打开的目录 |

发出的命令（都走订阅的那条连接）：

```json
{"kind":"ctl","op":"answer","id":"…","choice":"allow|deny|pc"}
{"kind":"ctl","op":"refresh"}
{"kind":"ctl","op":"set","key":"dnd","value":true}
{"kind":"ctl","op":"set","key":"vol","value":3}
{"kind":"ctl","op":"reload"}
{"kind":"ctl","op":"wifi-scan"}
{"kind":"ctl","op":"wifi","ssid":"…","pass":"…"}
{"kind":"ctl","op":"wifi-clear"}
{"kind":"ctl","op":"pair","id":"p1","allow":true}
```

快照里除了机器人、额度、会话、授权、语音、设置、集成，还读这两块（都可以缺失）：

```json
"wifi":{"lan":true,"mdns":true,"robot":{"state":"up","ssid":"Home","ip":"192.168.1.37"},"nets":[{"ssid":"Home","rssi":-52,"lock":true}],"scanning":false}
"pairing":[{"id":"p1","code":"4821","name":"stackchan","addr":"192.168.1.37","expiresAt":1798460120}]
```

`wifi.robot` 为 null 表示还不知道机器人的 Wi-Fi 状态；`wifi.nets` 为 null 表示还没扫过，空数组表示扫过但没有；没有名字和重名的网络丢掉。`pairing` 里没有 `id` 的丢掉。`wifi` 开头的命令出错时，`msg` 显示在 Wi-Fi 页上而不是面板底部。

- 连接断开时图标变成带斜杠的空心脸，每 2 秒重连；断开期间面板不显示旧数据。
- 快照解析是宽容的：字段缺失、为 null、类型不对都退回默认值，未知字段忽略，未知的枚举值原样显示。会话状态同时认 `working / waiting / asking / idle / ended` 和 `input / ask / done`。
- `{"t":"err",…}` 的 `msg` 显示在面板底部。`reload` 回复里的 `restart` 列表（要重启 bridge 才生效的键）显示在设置窗口底部。
- 快照里 `settings.macApproval` 或 `settings.remoteApprove` 为 false 时，面板不给授权按钮，只提示去机器人或终端处理。

设置窗口写的配置键（其余键原样保留）：

| 界面 | 键 | 取值 |
|---|---|---|
| 串口设备 | `serial.path` | `"auto"`、设备路径、`null`（不使用串口） |
| 识别模型 | `voice.model` | 模型文件路径 |
| 识别语言 | `voice.lang` | `auto` / `zh` / `en` / `ja` |
| 合成声音 | `voice.sayVoice` | `say -v '?'` 里的名字，`null` 为系统默认 |
| 默认回答方 | `voice.defaultTarget` | `claude` / `codex` |
| 等待应答的时限 | `askTtlSec` | 1–300 |
| 远程批准 | `remoteApprove.enabled` | 布尔 |
| 允许在 Mac 面板上批准 | `allowMacApproval` | 布尔 |
| 允许机器人经 Wi-Fi 连接 | `ws.host` 和 `ws.mdns` | 开：`"0.0.0.0"` 和 `true`；关：`"127.0.0.1"` 和 `false`。读的时候两项都满足才算开 |

`config.json` 存在但不是合法 JSON 时，设置窗口只报错，不写文件。写回时键按字母序排、两格缩进，原来的排版和键顺序不保留。

「登录时启动」用 `SMAppService.mainApp`，只在点开关时注册或移除；同时调用 `service install` / `service uninstall` 管 bridge 的 launchd 代理（标签 `com.stackchan.agent.bridge`）。**关掉这个开关会让 bridge 停止。** 设了 `STACKCHAN_AGENT_HOME` 或不是从 `.app` 启动时这个开关不可用。

集成页只读：显示 bridge 报告的安装状态和要在终端里执行的命令。菜单栏程序不改 `~/.claude` 和 `~/.codex` 下的任何文件。

## 代码结构

```
Package.swift
Sources/StackChanKit/        可测试的库，不依赖界面
  Models.swift               状态快照的各个类型、图标状态
  Protocol.swift             命令编码、消息解析、按行切分
  BridgeClient.swift         Unix socket 客户端：订阅、发命令、断线重连
  ConfigStore.swift          config.json 的读取和按键原子更新
  ServiceManager.swift       install.json 和 `service` 子命令
  AgentPaths.swift / Formatting.swift / SayVoices.swift
Sources/StackChanAgent/      SwiftUI 程序
  App.swift                  入口、MenuBarExtra + 设置窗口、看界面用的调试开关
  AppModel.swift             全部运行时状态和动作
  Theme.swift                尺寸、颜色、卡片、小标签、按钮样式等共用部件
  RobotFace.swift            面板头部的机器人脸
  StatusIcon.swift           菜单栏图标（代码画的模板图）
  AppIconArt.swift           应用图标、菜单栏图标预览图
  PanelView.swift            面板
  SettingsModel.swift / SettingsView.swift
Tests/StackChanKitTests/     单元测试，含一个进程内的假 bridge
tools/fake-bridge.mjs        独立的假 bridge，看界面用
build.sh / Resources/Info.plist
```

## 不接真 bridge 看界面

```bash
export STACKCHAN_AGENT_HOME=/tmp/stackchan-dev     # 一定要设，假 bridge 拒绝用真实目录
node tools/fake-bridge.mjs &                       # 参数见下
"build/StackChan Agent.app/Contents/MacOS/StackChanAgent" &
```

假 bridge 的参数：`--offline`（机器人不在线）、`--no-ask`（没有授权）、`--empty`（没有额度、会话、语音记录）、`--listening`（语音正在进行）、`--pairing`（有一个配对请求）、`--wifi-only`（机器人经 Wi-Fi 在线、没插 USB）、`--scanned`（网络列表里已有扫描结果）、`--lan`（bridge 报告已在局域网上监听）。它把收到的每一行追加到 `$STACKCHAN_AGENT_HOME/fake-bridge.log`（`wifi` 命令里的密码换成「<隐去>」再记），可以对照面板上的操作。

看界面、截图用的开关（环境变量 `STACKCHAN_UI_DEBUG`，逗号分隔，平时不设就什么都不做）：

| 值 | 作用 |
|---|---|
| `dark` / `light` | 强制深色或浅色外观，只影响本程序 |
| `preview` | 启动后把面板另外显示在一个无边框的小窗口里，不用去点菜单栏图标 |
| `settings=general\|voice\|approval\|wifi\|integration` | 启动后打开设置窗口的那一页 |
| `shot=<路径.png>` | 启动 3.5 秒后（`STACKCHAN_UI_SHOT_DELAY` 可改）把本程序自己的窗口画成 PNG，不需要屏幕录制权限 |

```bash
STACKCHAN_UI_DEBUG="preview,dark,shot=/tmp/panel.png" "build/StackChan Agent.app/Contents/MacOS/StackChanAgent"
```

`shot` 是程序自己把视图画出来，画不出窗口后面的毛玻璃，所以截图里面板的底色是一块平的灰，真面板会透出后面的桌面。

另有两个只生成图片就退出的参数：`--make-iconset <目录>`（`build.sh` 用它生成应用图标）、`--status-icon-sheet <文件.png>`（把菜单栏图标的四种状态画在浅色和深色菜单栏上，检查分不分得清）。

## 验证情况

已验证（2026-12-29，macOS 27.2，Swift 6.4.2）：

- `swift build`、`swift test`（29 个测试）通过。测试覆盖：完整快照和残缺快照的解析、Wi-Fi 和配对字段的解析、命令编码（含四条新命令，以及密码不出现在命令的文字描述里）、图标状态（只有配对请求时也有圆点）、额度档位和倒计时格式、按行切分、对进程内假 bridge 的订阅 / 应答 / 断线重连 / 停止、config.json 的保留未知键 / 原子写 / 权限保留 / 坏文件不覆盖 / 符号链接、install.json 和 `service` 调用方式。
- `./build.sh` 产出的 `.app` 能启动、签名校验通过、带 `AppIcon.icns`。
- 界面重做后（2026-12-29），对 `tools/fake-bridge.mjs` 用 `preview` + `shot` 逐个状态看过截图：面板有两张授权、没有授权、语音进行中、机器人不在线且全空、连不上 bridge（已安装 / 未安装）；设置四页。面板的深色和浅色、设置的通用页和授权页的深色和浅色都看过。菜单栏图标四种状态看的是 `--status-icon-sheet` 画出来的图。
- Wi-Fi 页和配对卡片（2026-12-29）：同样用 `preview` + `shot` 看过截图——带配对卡片的面板（深浅色，以及和授权卡片同时出现）、Wi-Fi 页在机器人经 USB 在线且有扫描结果时、在机器人只经 Wi-Fi 在线时（深浅色）。另用一个小脚本直接往假 bridge 的 socket 发了 `wifi-scan`、`wifi`、`pair`、`wifi-clear`，回应和快照变化符合预期，日志里没有密码。
- 界面重做之前（同一天早些时候）点过：「允许」「拒绝」「回终端」「刷新」、勿扰、音量后假 bridge 收到的命令与上面的格式一致；授权被答掉后卡片消失、面板高度回缩；停掉假 bridge 图标变红，再启动后自动连上并重新订阅；「重启 bridge」按 install.json 调用了 `<node> <cli> service restart`；设置窗口改「等待时限」和「允许在 Mac 面板上批准」后 config.json 里不认识的键都还在，并发出了 `reload`。这些动作背后的代码（`AppModel`、`SettingsModel`、`StackChanKit`）重做界面时没有改。

没有验证：

- **真的 bridge**：控制通道和 `service` 子命令由 bridge 那边同时在实现，这里只按约定对了一遍，没有连过真进程。
- **登录时启动**：`SMAppService` 的注册和 `service install / uninstall` 的真实调用都没有执行过。
- **Wi-Fi 页和配对卡片没有点过**，原因同下一条：扫描、点选网络填入名称、输入和显示/隐藏密码、「发送给机器人」后密码框清空、清除的确认框、局域网开关写 config.json、配对的「允许 / 拒绝」，都只有截图和单元测试，没有在界面上操作过。真的 bridge 和真的机器人上的配网、配对也没有试过。
- **界面重做之后没有用鼠标点过任何控件**（做这件事的会话发不了鼠标点击）。所以这些只看过样子、没试过手感和效果：从菜单栏图标弹出的真面板（看的是 `preview` 窗口，里面是同一个视图，窗口高度也是同一段代码在调）、新的五格音量条的点和拖、授权卡片的三个按钮、底栏的按钮、「启动 bridge」「看日志」、设置窗口从面板上的齿轮打开、设置页里的各个控件、底部提示条里的「重启 bridge」。
- 菜单栏图标在真实菜单栏里的样子（只看过预览图）；应用图标在访达里的样子（只看过生成的 PNG）。
- 内容超过屏幕高度时的滚动（两张授权时在 900 点高的屏幕上会出现，截图里能看到被截断，但没有实际滚过）。
- 设置里的串口选择、模型选择、语言、合成声音、默认回答方、远程批准这几个控件没有逐个点过（它们和验证过的两个控件走同一条写配置的路径）。

## 已知未完成

- 集成页不能直接安装或移除（DESIGN 8.1 写的是逐项安装、显示 diff、写前备份）。现在只显示状态和命令，改动要在终端里用 bridge 的 CLI 做。
- 「打开日志」只打开目录，没有内置的日志查看。
- 没有系统通知：有新的授权请求时只是图标右上角多一个圆点。
- bridge 起不来时不显示原因（`service status` 的输出没有接到界面上）。
- 菜单栏图标是模板图，没有颜色：有待处理的授权时不会变色，只多一个圆点。
- 授权卡片底边的时间线从面板第一次看到这张卡片时算起，不是从请求发出时算起（快照里只有过期时间，没有总时限）。
- 关掉「登录时启动」会连 bridge 的后台服务一起移除，这是按 DESIGN 8.2 做的，没有单独只管菜单栏程序的开关。
