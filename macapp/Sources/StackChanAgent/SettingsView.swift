import SwiftUI
import StackChanKit

/// 设置窗口：通用、语音、授权、集成四页，标准的 macOS 设置样式（工具栏式标签页 + 分组表单）。
/// 每个控件一改就写 config.json 并让 bridge 重新读取。
struct SettingsView: View {
    @EnvironmentObject var app: AppModel
    @StateObject private var model = SettingsModel()

    var body: some View {
        TabView(selection: $app.settingsTab) {
            Tab("通用", systemImage: "gearshape", value: SettingsTab.general) {
                SettingsPage(model: model, height: 452) { GeneralPage(model: model) }
            }
            Tab("语音", systemImage: "waveform", value: SettingsTab.voice) {
                SettingsPage(model: model, height: 344) { VoicePage(model: model) }
            }
            Tab("授权", systemImage: "hand.raised", value: SettingsTab.approval) {
                SettingsPage(model: model, height: 262) { ApprovalPage(model: model) }
            }
            Tab("Wi-Fi", systemImage: "wifi", value: SettingsTab.wifi) {
                SettingsPage(model: model, height: 600) { WifiPage(model: model) }
            }
            Tab("集成", systemImage: "puzzlepiece.extension", value: SettingsTab.integration) {
                SettingsPage(model: model, height: 560) { IntegrationPage() }
            }
        }
        .onAppear { model.load(paths: app.paths) }
        // 窗口重新回到前台时重读，免得显示的是别处改过之前的旧值。
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            model.load(paths: app.paths)
        }
    }
}

/// 一页设置：上面是表单，下面在有事要说的时候出现一条状态栏。
private struct SettingsPage<Content: View>: View {
    @EnvironmentObject var app: AppModel
    @ObservedObject var model: SettingsModel
    let height: CGFloat
    @ViewBuilder var content: Content

    var body: some View {
        VStack(spacing: 0) {
            content
                .formStyle(.grouped)
                .scrollBounceBehavior(.basedOnSize)
                .disabled(!model.loaded)
            banners
        }
        .frame(width: 540, height: height)
    }

    @ViewBuilder
    private var banners: some View {
        if let err = model.loadError {
            Banner(symbol: "exclamationmark.triangle.fill", color: Color(nsColor: .systemRed), text: err)
        } else if let status = model.status {
            Banner(
                symbol: model.statusIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill",
                color: model.statusIsError ? Color(nsColor: .systemRed) : Color(nsColor: .systemGreen),
                text: status
            )
        }
        if !app.restartKeys.isEmpty {
            Banner(
                symbol: "arrow.clockwise.circle.fill",
                color: Color(nsColor: .systemOrange),
                text: "这些设置要重启 bridge 才生效：\(app.restartKeys.joined(separator: "、"))"
            ) {
                Button("重启 bridge") { app.restartBridge() }
                    .controlSize(.small)
                    .disabled(app.installInfo == nil || app.serviceBusy)
            }
        }
    }
}

private struct Banner<Trailing: View>: View {
    let symbol: String
    let color: Color
    let text: String
    @ViewBuilder var trailing: Trailing

    var body: some View {
        VStack(spacing: 0) {
            Divider()
            HStack(spacing: 7) {
                Image(systemName: symbol)
                    .foregroundStyle(color)
                Text(text)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .textSelection(.enabled)
                Spacer(minLength: 8)
                trailing
            }
            .font(.callout)
            .padding(.horizontal, 20)
            .padding(.vertical, 8)
        }
        .background(.bar)
    }
}

extension Banner where Trailing == EmptyView {
    init(symbol: String, color: Color, text: String) {
        self.init(symbol: symbol, color: color, text: text) { EmptyView() }
    }
}

/// 分组下面的说明文字。
private struct Footnote: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// 一行路径：中间省略，旁边一个「在访达中显示」。
private struct PathValue: View {
    let url: URL

    var body: some View {
        HStack(spacing: 6) {
            Text((url.path as NSString).abbreviatingWithTildeInPath)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
                .textSelection(.enabled)
                .help(url.path)
            Button {
                // 文件还不存在时退到它所在的目录；只是看，不创建任何东西。
                let fm = FileManager.default
                let target = fm.fileExists(atPath: url.path) ? url : url.deletingLastPathComponent()
                if fm.fileExists(atPath: target.path) {
                    NSWorkspace.shared.activateFileViewerSelecting([target])
                }
            } label: {
                Image(systemName: "magnifyingglass.circle.fill")
                    .foregroundStyle(.tertiary)
            }
            .buttonStyle(.plain)
            .help("在访达中显示")
        }
    }
}

// MARK: - 固件无线升级

private struct FirmwareSection: View {
    @EnvironmentObject var app: AppModel
    @State private var pending: URL?

    private var ota: OtaStatus { app.state?.ota ?? OtaStatus() }
    private var conn: RobotConn? { app.state?.primaryConn }
    private var online: Bool { app.connected && conn?.online == true }

    var body: some View {
        Section {
            LabeledContent("当前固件") {
                Text(online ? (conn?.fw ?? "未知") : "机器人不在线")
                    .foregroundStyle(.secondary)
            }
            if ota.state == "downloading" {
                LabeledContent("正在升级") {
                    HStack(spacing: 8) {
                        ProgressView(value: Double(ota.pct ?? 0), total: 100)
                            .frame(width: 160)
                        Text("\(ota.pct ?? 0)%")
                            .font(.callout.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
            } else if ota.state == "rebooting" {
                LabeledContent("正在升级") {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("校验通过，机器人正在重启…").foregroundStyle(.secondary)
                    }
                }
            } else {
                LabeledContent("无线升级") {
                    HStack(spacing: 8) {
                        if let built = app.builtFirmware {
                            Button("用刚编译的固件") { pending = built }
                                .help(built.path)
                        }
                        Button("选择文件…") { choose() }
                    }
                    .disabled(!online)
                }
                if let line = lastLine {
                    LabeledContent("上次升级") {
                        Text(line.text)
                            .foregroundStyle(line.isError ? Color(nsColor: .systemRed) : .secondary)
                    }
                }
            }
            if let n = app.otaNotice {
                Text(n.text)
                    .font(.callout)
                    .foregroundStyle(n.isError ? Color(nsColor: .systemRed) : .secondary)
            }
        } header: {
            Text("固件")
        } footer: {
            Footnote("机器人经 Wi-Fi 从这台电脑下载固件，校验后重启，约 40 秒。需要机器人连着 Wi-Fi 并已配对；升级期间不要断电。新固件 3 分钟内联系不上电脑会自己退回旧版本。")
        }
        .confirmationDialog("把机器人升级到这个固件？", isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }), presenting: pending) { url in
            Button("升级") {
                app.startOta(path: url.path)
                pending = nil
            }
            Button("取消", role: .cancel) { pending = nil }
        } message: { url in
            Text("\(url.lastPathComponent)，\(Self.describe(url))\n当前固件 \(conn?.fw ?? "未知")。")
        }
    }

    private var lastLine: (text: String, isError: Bool)? {
        guard let ok = ota.lastOk else { return nil }
        let when = ota.lastAt.map { " · " + Self.clock($0) } ?? ""
        if ok { return ("成功：\(ota.lastFrom ?? "?") → \(ota.lastTo ?? "?")\(when)", false) }
        return ("失败：\(OtaStatus.reason(ota.lastWhy))\(when)", true)
    }

    private func choose() {
        let panel = NSOpenPanel()
        panel.title = "选择固件文件"
        panel.allowedContentTypes = [.init(filenameExtension: "bin") ?? .data]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        if let dir = app.builtFirmware?.deletingLastPathComponent() { panel.directoryURL = dir }
        if panel.runModal() == .OK, let url = panel.url { pending = url }
    }

    private static func describe(_ url: URL) -> String {
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        let size = (attrs?[.size] as? NSNumber)?.doubleValue ?? 0
        let date = attrs?[.modificationDate] as? Date
        let f = DateFormatter()
        f.dateFormat = "M 月 d 日 HH:mm"
        return String(format: "%.1f MB", size / 1_048_576) + (date.map { "，修改于 " + f.string(from: $0) } ?? "")
    }

    private static func clock(_ unix: Int) -> String {
        let f = DateFormatter()
        f.dateFormat = "M 月 d 日 HH:mm"
        return f.string(from: Date(timeIntervalSince1970: TimeInterval(unix)))
    }
}

// MARK: - 通用

private struct GeneralPage: View {
    @EnvironmentObject var app: AppModel
    @ObservedObject var model: SettingsModel

    var body: some View {
        Form {
            Section {
                Toggle(isOn: Binding(get: { model.loginItem }, set: { model.setLoginItem($0, app: app) })) {
                    Text("登录时启动")
                    Text(model.loginItemHint)
                }
                .disabled(!model.canManageLoginItem || app.serviceBusy)
            }

            Section {
                Picker("串口设备", selection: Binding(get: { model.serialPath }, set: { model.setSerial($0, app: app) })) {
                    Text("自动").tag(SettingsModel.serialAuto)
                    Text("不使用串口").tag(SettingsModel.serialNone)
                    Divider()
                    ForEach(serialOptions, id: \.self) { path in
                        Text(path).tag(path)
                    }
                }
                .disabled(model.loadError != nil)
            } header: {
                Text("连接")
            } footer: {
                HStack(alignment: .firstTextBaseline) {
                    Footnote("「自动」由 bridge 去找 /dev/cu.usbmodem*。这里只列出设备名，不打开串口。")
                    Button("重新扫描") { model.scanSerialDevices() }
                        .controlSize(.small)
                }
            }

            FirmwareSection()

            Section("状态") {
                LabeledContent("bridge") {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(app.connected ? Color(nsColor: .systemGreen) : Color(nsColor: .systemRed))
                            .frame(width: 8, height: 8)
                        Text(bridgeLine)
                            .foregroundStyle(.secondary)
                    }
                }
                LabeledContent("机器人") {
                    Text(robotLine)
                        .foregroundStyle(.secondary)
                }
                LabeledContent("状态目录") { PathValue(url: app.paths.home) }
                LabeledContent("配置文件") { PathValue(url: app.paths.config) }
            }
        }
    }

    /// 已配置但现在没插着的设备也要能显示出来。
    private var serialOptions: [String] {
        var list = model.serialDevices
        let cur = model.serialPath
        if cur != SettingsModel.serialAuto, cur != SettingsModel.serialNone, !list.contains(cur) {
            list.insert(cur, at: 0)
        }
        return list
    }

    private var bridgeLine: String {
        guard app.connected, let b = app.state?.bridge else { return "没在运行" }
        var parts: [String] = []
        if let v = b.version { parts.append("版本 \(v)") }
        if let pid = b.pid { parts.append("进程 \(pid)") }
        if let t = b.startedAt, t > 0 {
            parts.append("已运行 \(Fmt.duration(Int(Date().timeIntervalSince1970) - t))")
        }
        return parts.isEmpty ? "运行中" : parts.joined(separator: " · ")
    }

    private var robotLine: String {
        guard app.connected, let state = app.state else { return "未知" }
        guard let conn = state.primaryConn, conn.online else { return "不在线" }
        var parts = ["在线", conn.transportName]
        if let fw = conn.fw, !fw.isEmpty { parts.append("固件 \(fw)") }
        if let bat = conn.bat { parts.append("电量 \(bat)%" + (conn.pwr == "chg" ? "（充电中）" : conn.pwr == "full" ? "（已充满）" : "")) }
        return parts.joined(separator: " · ")
    }
}

// MARK: - 语音

private struct VoicePage: View {
    @EnvironmentObject var app: AppModel
    @ObservedObject var model: SettingsModel

    private static let langs: [(String, String)] = [("auto", "自动判断"), ("zh", "中文"), ("en", "英语"), ("ja", "日语")]

    var body: some View {
        Form {
            Section {
                Picker("识别模型", selection: Binding(get: { model.voiceModel }, set: { model.setVoiceModel($0, app: app) })) {
                    ForEach(modelOptions, id: \.self) { path in
                        Text((path as NSString).lastPathComponent).tag(path)
                    }
                }
                LabeledContent {
                    Button("选择文件…") { chooseModel() }
                } label: {
                    Text("模型文件")
                    Text(modelExists ? shortModelPath : "找不到文件：\(shortModelPath)")
                        .foregroundStyle(modelExists ? AnyShapeStyle(.secondary) : AnyShapeStyle(Color(nsColor: .systemRed)))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(model.voiceModel)
                }
                Picker("识别语言", selection: Binding(get: { model.voiceLang }, set: { model.setVoiceLang($0, app: app) })) {
                    ForEach(langOptions, id: \.0) { code, name in
                        Text(name).tag(code)
                    }
                }
            } header: {
                Text("识别")
            } footer: {
                Footnote("用 whisper.cpp 在本机识别，模型是 ggml-*.bin 文件。")
            }

            Section {
                Picker("合成声音", selection: Binding(get: { model.sayVoice }, set: { model.setSayVoice($0, app: app) })) {
                    Text("系统默认").tag(SettingsModel.voiceSystem)
                    Divider()
                    ForEach(voiceOptions) { v in
                        Text("\(v.name)（\(v.locale)）").tag(v.name)
                    }
                }
                Picker("默认回答方", selection: Binding(get: { model.defaultTarget }, set: { model.setDefaultTarget($0, app: app) })) {
                    Text("Claude").tag("claude")
                    Text("Codex").tag("codex")
                }
                .pickerStyle(.segmented)
            } header: {
                Text("回答")
            }
        }
        .disabled(model.loadError != nil)
    }

    private var modelExists: Bool {
        FileManager.default.fileExists(atPath: (model.voiceModel as NSString).expandingTildeInPath)
    }

    private var shortModelPath: String {
        (model.voiceModel as NSString).abbreviatingWithTildeInPath
    }

    private var modelOptions: [String] {
        var list = model.modelFiles
        if !model.voiceModel.isEmpty, !list.contains(model.voiceModel) { list.insert(model.voiceModel, at: 0) }
        return list
    }

    private var langOptions: [(String, String)] {
        var list = Self.langs
        if !list.contains(where: { $0.0 == model.voiceLang }) { list.append((model.voiceLang, model.voiceLang)) }
        return list
    }

    private var voiceOptions: [SayVoice] {
        var list = model.voices
        if model.sayVoice != SettingsModel.voiceSystem, !list.contains(where: { $0.name == model.sayVoice }) {
            list.insert(.init(name: model.sayVoice, locale: "本机未找到"), at: 0)
        }
        return list
    }

    private func chooseModel() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.message = "选择 whisper.cpp 的模型文件（ggml-*.bin）"
        if FileManager.default.fileExists(atPath: app.paths.models.path) {
            panel.directoryURL = app.paths.models
        }
        if panel.runModal() == .OK, let url = panel.url {
            model.setVoiceModel(url.path, app: app)
            model.scanModels()
        }
    }
}

// MARK: - 授权

private struct ApprovalPage: View {
    @EnvironmentObject var app: AppModel
    @ObservedObject var model: SettingsModel

    var body: some View {
        Form {
            Section {
                Toggle(isOn: Binding(get: { model.remoteApprove }, set: { model.setRemoteApprove($0, app: app) })) {
                    Text("远程批准")
                    Text("总开关。关闭后机器人和 Mac 面板上都不再出现授权卡片，全部回终端处理。")
                }
                Toggle(isOn: Binding(get: { model.macApproval }, set: { model.setMacApproval($0, app: app) })) {
                    Text("允许在 Mac 面板上批准")
                    Text("在面板上点「允许」等同于在终端里按允许。")
                }
                .disabled(!model.remoteApprove)
            } footer: {
                Footnote("语音始终不能批准授权。")
            }

            Section {
                LabeledContent {
                    HStack(spacing: 8) {
                        Text("\(model.askTtl) 秒")
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                        Stepper("等待应答的时限", value: Binding(get: { model.askTtl }, set: { model.setAskTtl($0, app: app) }), in: 1...300, step: 5)
                            .labelsHidden()
                    }
                } label: {
                    Text("等待应答的时限")
                    Text("超过这个时间没人应答，请求回到终端里处理。")
                }
            }
        }
        .disabled(model.loadError != nil)
    }
}

// MARK: - Wi-Fi

/// 局域网开关、机器人的 Wi-Fi 状态、经 USB 配网（DESIGN 4.1）。
/// 密码只放在这个视图的内存状态里：发送后清空，离开这一页也清空，不写配置、不写日志。
private struct WifiPage: View {
    @EnvironmentObject var app: AppModel
    @ObservedObject var model: SettingsModel

    @State private var ssid = ""
    @State private var password = ""
    @State private var showPassword = false
    @State private var confirmClear = false

    var body: some View {
        Form {
            Section {
                Toggle(isOn: Binding(get: { model.lanEnabled }, set: { model.setLan($0, app: app) })) {
                    Text("允许机器人经 Wi-Fi 连接")
                    Text("打开后 bridge 在局域网上监听并广播自己，机器人不插 USB 也能连上；没配对过的机器人要在面板上确认配对码。改动要重启 bridge 才生效。")
                }
                .disabled(model.loadError != nil)
                if let lan = app.state?.wifi.lan, app.connected, lan != model.lanEnabled {
                    LabeledContent {
                        Button("重启 bridge") { app.restartBridge() }
                            .disabled(app.installInfo == nil || app.serviceBusy)
                    } label: {
                        Label("还没生效：bridge 现在\(lan ? "仍在" : "没有在")局域网上监听。", systemImage: "arrow.clockwise.circle.fill")
                            .foregroundStyle(Color(nsColor: .systemOrange))
                    }
                }
            }

            Section("机器人") {
                LabeledContent("当前连接") {
                    HStack(spacing: 6) {
                        Image(systemName: linkSymbol)
                        Text(linkText)
                    }
                    .foregroundStyle(.secondary)
                }
                LabeledContent("Wi-Fi 网络") {
                    HStack(spacing: 6) {
                        if let name = robot?.ssid {
                            Text(name).textSelection(.enabled)
                        }
                        if let robot {
                            Pill(text: robot.stateLabel, color: robot.state == "up" ? Color(nsColor: .systemGreen) : .secondary)
                        } else {
                            Text("未知")
                        }
                    }
                    .foregroundStyle(.secondary)
                }
                LabeledContent("IP 地址") {
                    Text(robot?.ip ?? "—")
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                        .textSelection(.enabled)
                }
            }

            Section {
                if !usb {
                    Label("需要用 USB 线连上机器人，或在机器人屏幕的设置里配置。", systemImage: "cable.connector")
                        .foregroundStyle(.secondary)
                }
                Group {
                    LabeledContent {
                        Button {
                            app.scanWifi()
                        } label: {
                            HStack(spacing: 5) {
                                if scanning { ProgressView().controlSize(.small) }
                                Text(scanning ? "正在扫描…" : "扫描")
                            }
                        }
                        .disabled(scanning)
                    } label: {
                        Text("附近的网络")
                        Text(netsHint)
                    }
                    if let nets = app.state?.wifi.nets, !nets.isEmpty {
                        VStack(spacing: 0) {
                            ForEach(nets) { net in
                                NetRow(net: net, selected: net.ssid == ssid) { ssid = net.ssid }
                            }
                        }
                        .padding(.vertical, -4)
                    }
                    TextField("网络名称", text: $ssid, prompt: Text("选一个，或者手动输入"))
                        .autocorrectionDisabled()
                    LabeledContent("密码") {
                        HStack(spacing: 6) {
                            Group {
                                if showPassword {
                                    TextField("密码", text: $password, prompt: Text("开放网络留空"))
                                } else {
                                    SecureField("密码", text: $password, prompt: Text("开放网络留空"))
                                }
                            }
                            .labelsHidden()
                            .autocorrectionDisabled()
                            .multilineTextAlignment(.trailing)
                            Button {
                                showPassword.toggle()
                            } label: {
                                Image(systemName: showPassword ? "eye.slash" : "eye")
                                    .foregroundStyle(.secondary)
                                    .frame(width: 18)
                            }
                            .buttonStyle(.plain)
                            .help(showPassword ? "隐藏密码" : "显示密码")
                        }
                    }
                    LabeledContent {
                        Button("发送给机器人") { send() }
                            .buttonStyle(.borderedProminent)
                            .disabled(ssid.trimmingCharacters(in: .whitespaces).isEmpty)
                    } label: {
                        if let notice = app.wifiNotice {
                            Label(notice.text, systemImage: notice.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                                .foregroundStyle(notice.isError ? Color(nsColor: .systemRed) : Color(nsColor: .systemGreen))
                                .font(.callout)
                        } else {
                            Text("经 USB 发给机器人，密码不会留在这台电脑上。")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .disabled(!usb)
            } header: {
                Text("配网")
            }

            Section {
                LabeledContent {
                    Button("清除…", role: .destructive) { confirmClear = true }
                        .disabled(!usb)
                } label: {
                    Text("清除机器人的 Wi-Fi 设置")
                    Text("机器人会忘掉存下的 Wi-Fi 网络和密码，之后要经 USB 连接，直到重新配网。")
                }
            }
        }
        .confirmationDialog("清除机器人的 Wi-Fi 设置？", isPresented: $confirmClear) {
            Button("清除", role: .destructive) { app.clearWifi() }
            Button("取消", role: .cancel) {}
        } message: {
            Text("机器人会忘掉存下的 Wi-Fi 网络和密码。要再用 Wi-Fi 得重新配一次。")
        }
        .onDisappear {
            password = ""
            showPassword = false
        }
    }

    private var robot: RobotWifi? { app.connected ? app.state?.wifi.robot : nil }
    private var usb: Bool { app.connected && app.state?.usbOnline == true }
    private var scanning: Bool { app.state?.wifi.scanning == true }

    private var linkSymbol: String {
        guard app.connected, let conn = app.state?.primaryConn, conn.online else { return "bolt.horizontal.circle" }
        return usb ? "cable.connector" : "wifi"
    }

    /// 同时有 USB 和 Wi-Fi 时两个都说。
    private var linkText: String {
        guard app.connected, let state = app.state else { return "bridge 没在运行" }
        let kinds = state.conns.filter(\.online).map(\.transportName)
        if kinds.isEmpty { return "不在线" }
        return Array(NSOrderedSet(array: kinds)).compactMap { $0 as? String }.joined(separator: " + ")
    }

    private var netsHint: String {
        guard let nets = app.state?.wifi.nets else { return "让机器人列出它看到的网络。" }
        return nets.isEmpty ? "机器人没有扫到网络。" : "点一个填入名称。隐藏的网络不会列出，可以手动输入。"
    }

    private func send() {
        let name = ssid.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return }
        if app.sendWifi(ssid: name, pass: password) {
            // 发出去就不再留着。
            password = ""
            showPassword = false
        }
    }
}

private struct NetRow: View {
    let net: WifiNet
    let selected: Bool
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: "wifi", variableValue: Double(net.bars) / 3)
                    .frame(width: 20)
                Text(net.ssid)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if net.lock {
                    Image(systemName: "lock.fill")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                }
                Spacer()
                if let rssi = net.rssi {
                    Text("\(rssi) dBm")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.tertiary)
                }
                Image(systemName: "checkmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                    .opacity(selected ? 1 : 0)
            }
            .padding(.vertical, 5)
            .padding(.horizontal, 6)
            .background(
                Color.primary.opacity(selected ? 0.08 : hovering ? 0.05 : 0),
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .accessibilityLabel("\(net.ssid)，\(net.lock ? "加密" : "开放")")
    }
}

// MARK: - 集成

/// 只显示 bridge 报告的安装状态和对应的命令。菜单栏程序不改 ~/.claude 或 ~/.codex 下的任何文件。
private struct IntegrationPage: View {
    @EnvironmentObject var app: AppModel

    var body: some View {
        Form {
            Section {
                row("Claude Code hook", "把会话状态和授权请求转给 bridge", "curlybraces", app.state?.integrations.claudeHooks)
                row("Codex hook", "同上，对应 Codex", "curlybraces", app.state?.integrations.codexHooks)
                row("状态栏包裹命令", "从 Claude Code 状态栏取额度", "menubar.rectangle", app.state?.integrations.statusline)
            } footer: {
                Footnote(app.connected ? "安装状态由 bridge 报告。" : "bridge 没在运行，暂时不知道安装状态。")
            }

            Section {
                command("查看将要做的改动（只显示 diff，不写文件）", "\(cli) install")
                command("写入状态栏包裹命令", "\(cli) install --apply-statusline")
                command("还原状态栏包裹命令", "\(cli) uninstall --apply-statusline")
            } header: {
                Text("安装或移除")
            } footer: {
                Footnote("这些命令要在终端里执行。菜单栏程序不会改 ~/.claude 或 ~/.codex 里的文件；各命令的确切行为以 bridge/README.md 为准。")
            }
        }
    }

    /// 有 install.json 就用它记下的路径；没有就给相对写法，不猜绝对路径。
    private var cli: String {
        if let info = app.installInfo {
            return "\(quote(info.node)) \(quote(info.cli))"
        }
        return "node dist/src/cli.js"
    }

    private func quote(_ s: String) -> String {
        s.contains(" ") ? "'\(s.replacingOccurrences(of: "'", with: "'\\''"))'" : s
    }

    private func command(_ title: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title)
                .font(.callout)
            CommandBox(text: text)
        }
        .padding(.vertical, 2)
    }

    private func row(_ title: String, _ detail: String, _ symbol: String, _ installed: Bool?) -> some View {
        LabeledContent {
            switch installed {
            case true?:
                Pill(text: "已安装", symbol: "checkmark", color: Color(nsColor: .systemGreen))
            case false?:
                Pill(text: "未安装", symbol: "minus", color: .secondary)
            case nil:
                Pill(text: "未知", symbol: "questionmark", color: .secondary)
            }
        } label: {
            Label {
                Text(title)
                Text(detail)
            } icon: {
                Image(systemName: symbol)
                    .foregroundStyle(.secondary)
            }
        }
    }
}
