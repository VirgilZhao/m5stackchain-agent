import SwiftUI
import StackChanKit

/// 点开菜单栏图标后的面板。自上而下：机器人头部、待处理授权、额度、会话、最近一次语音、勿扰和音量、底栏。
struct PanelView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openSettings) private var openSettings
    /// 滚动区里内容的实际高度。
    @State private var contentHeight: CGFloat = 320
    @State private var totalHeight: CGFloat = 0

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.cardSpacing) {
                    if let state = model.state, model.connected {
                        PanelHeader(state: state)
                        ForEach(state.pairing) { request in
                            PairingCard(request: request)
                        }
                        AskSection(state: state)
                        QuotaCard(state: state)
                        SessionCard(sessions: state.sessions)
                        if state.voice.hasContent {
                            VoiceCard(voice: state.voice)
                        }
                        ControlCard(settings: state.settings, robotOnline: state.robotOnline)
                    } else {
                        PanelHeader(state: nil)
                        BridgeDownCard()
                    }
                }
                .padding(Theme.outerPadding)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(contentHeight, maxContentHeight))

            if let notice = model.notice {
                NoticeBar(notice: notice)
            }
            Divider().opacity(0.6)
            footer
        }
        .frame(width: Theme.panelWidth)
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { totalHeight = $0 }
        .background(PanelWindowSizer(height: totalHeight))
    }

    /// 内容比屏幕还高时（授权很多）改成滚动，底栏始终留在面板里。
    private var maxContentHeight: CGFloat {
        max(300, (NSScreen.main?.visibleFrame.height ?? 800) - 90)
    }

    private var footer: some View {
        HStack(spacing: 2) {
            Button {
                model.restartBridge()
            } label: {
                HStack(spacing: 4) {
                    if model.serviceBusy {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                    Text(model.connected ? "重启 bridge" : "启动 bridge")
                }
            }
            .disabled(model.installInfo == nil || model.serviceBusy)
            .help(model.installInfo == nil ? "尚未安装后台服务" : "通过 launchd 重启 bridge")

            Button {
                model.openLogs()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "doc.text")
                    Text("日志")
                }
            }
            .help("打开日志目录")

            Spacer(minLength: 4)

            if model.connected, let v = model.state?.bridge.version {
                Text("bridge \(v)")
                    .font(.system(size: 10))
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .padding(.trailing, 4)
            }

            Button {
                openSettings()
                NSApp.activate(ignoringOtherApps: true)
            } label: {
                Image(systemName: "gearshape")
            }
            .help("设置")

            Button {
                NSApp.terminate(nil)
            } label: {
                Image(systemName: "power")
            }
            .help("退出菜单栏程序（bridge 不受影响）")
        }
        .buttonStyle(HoverButtonStyle())
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
    }
}

/// 面板打开期间内容变矮（比如授权被答掉）时，MenuBarExtra 的窗口不会自己缩回去，内容会悬在中间。
/// 这里按内容高度调整窗口，保持上沿不动。
private struct PanelWindowSizer: NSViewRepresentable {
    let height: CGFloat

    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        let target = height
        guard target > 0 else { return }
        DispatchQueue.main.async {
            guard let window = view.window else { return }
            let frame = window.frame
            guard abs(frame.height - target) > 0.5 else { return }
            window.setFrame(NSRect(x: frame.minX, y: frame.maxY - target, width: frame.width, height: target), display: true)
        }
    }
}

/// 底栏上方的一行提示（命令出错、重启结果等）。
private struct NoticeBar: View {
    let notice: AppModel.Notice

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: notice.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(notice.isError ? Color(nsColor: .systemRed) : Color(nsColor: .systemGreen))
            Text(notice.text)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .font(.system(size: 11))
        .padding(.horizontal, Theme.outerPadding + 2)
        .padding(.vertical, 7)
        .background((notice.isError ? Color(nsColor: .systemRed) : Color.primary).opacity(0.07))
    }
}

// MARK: - 头部

/// 机器人脸、名字、在线状态、连接方式、固件、电量。state 为 nil 表示 bridge 没在运行。
private struct PanelHeader: View {
    let state: BridgeState?

    var body: some View {
        HStack(spacing: 11) {
            RobotFace(mood: mood)
                .frame(width: 42, height: 42)
                .shadow(color: .black.opacity(0.18), radius: 2, y: 1)

            VStack(alignment: .leading, spacing: 3) {
                Text("StackChan")
                    .font(.system(size: 15, weight: .semibold))
                HStack(spacing: 4) {
                    Circle().fill(statusColor).frame(width: 7, height: 7)
                    Text(statusText)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(state == nil ? Color(nsColor: .systemRed) : .primary)
                    if !detail.isEmpty {
                        Text(detail)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            }

            Spacer(minLength: 4)

            if let bat = conn?.bat, conn?.online == true {
                BatteryBadge(percent: bat, pwr: conn?.pwr)
            }
        }
        .padding(.horizontal, 3)
        .padding(.top, 2)
        .padding(.bottom, 4)
    }

    private var conn: RobotConn? { state?.primaryConn }
    private var online: Bool { conn?.online == true }

    private var mood: RobotFace.Mood {
        guard state != nil else { return .down }
        return online ? .awake : .asleep
    }

    private var statusColor: Color {
        guard state != nil else { return Color(nsColor: .systemRed) }
        return online ? Color(nsColor: .systemGreen) : Color(nsColor: .systemGray)
    }

    private var statusText: String {
        guard state != nil else { return "bridge 没在运行" }
        return online ? "在线" : "不在线"
    }

    private var detail: String {
        guard state != nil else { return "" }
        guard let conn else { return "· 等机器人连上" }
        var parts = [conn.transportName]
        if let fw = conn.fw, !fw.isEmpty { parts.append("固件 \(fw)") }
        return "· " + parts.joined(separator: " · ")
    }
}

private struct BatteryBadge: View {
    let percent: Int
    /// "bat" / "chg" / "full"；nil 表示固件没报。
    var pwr: String? = nil

    private var plugged: Bool { pwr == "chg" || pwr == "full" }

    var body: some View {
        HStack(spacing: 4) {
            Text("\(percent)%")
                .font(.system(size: 11.5, weight: .medium).monospacedDigit())
            Image(systemName: symbol)
                .font(.system(size: 14))
                .symbolRenderingMode(.hierarchical)
        }
        .foregroundStyle(plugged ? Color(nsColor: .systemGreen) : percent <= 15 ? Color(nsColor: .systemRed) : .secondary)
        .help(helpText)
    }

    private var helpText: String {
        switch pwr {
        case "chg": return "机器人电量 \(percent)%，插着电源，充电中"
        case "full": return "机器人电量 \(percent)%，插着电源，已充满"
        case "bat": return "机器人电量 \(percent)%，用电池供电"
        default: return "机器人电量 \(percent)%"
        }
    }

    private var symbol: String {
        if plugged { return "battery.100percent.bolt" }
        switch percent {
        case ..<13: return "battery.0percent"
        case ..<38: return "battery.25percent"
        case ..<63: return "battery.50percent"
        case ..<88: return "battery.75percent"
        default: return "battery.100percent"
        }
    }
}

// MARK: - bridge 没在运行

private struct BridgeDownCard: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        Card(padding: 16) {
            VStack(spacing: 10) {
                Image(systemName: model.installInfo == nil ? "shippingbox" : "powerplug.fill")
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(.secondary)
                    .frame(width: 46, height: 46)
                    .background(Color.primary.opacity(0.07), in: Circle())

                if model.installInfo == nil {
                    notInstalled
                } else {
                    stopped
                }

                Text(model.paths.socket.path)
                    .font(.system(size: 9.5, design: .monospaced))
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
                    .help("控制通道的位置，每 2 秒重连一次")
            }
            .frame(maxWidth: .infinity)
        }
    }

    private var stopped: some View {
        VStack(spacing: 10) {
            VStack(spacing: 3) {
                Text("连不上 bridge")
                    .font(.system(size: 13, weight: .semibold))
                Text("后台服务已安装，但现在没在运行。\n正在每 2 秒重连一次。")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            HStack(spacing: 6) {
                Button {
                    model.restartBridge()
                } label: {
                    HStack(spacing: 5) {
                        if model.serviceBusy {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "play.fill").font(.system(size: 9))
                        }
                        Text("启动 bridge")
                    }
                }
                .buttonStyle(PanelButtonStyle(kind: .prominent))
                .disabled(model.serviceBusy)

                Button("看日志") { model.openLogs() }
                    .buttonStyle(PanelButtonStyle())
            }
        }
    }

    private var notInstalled: some View {
        VStack(spacing: 10) {
            VStack(spacing: 3) {
                Text("尚未安装后台服务")
                    .font(.system(size: 13, weight: .semibold))
                Text("找不到 install.json。在仓库的 bridge 目录里运行下面的命令，装好后这里会自动连上。")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            CommandBox(text: "npm run build && node dist/src/cli.js service install")
        }
    }
}

// MARK: - 配对请求

/// 没有密钥的机器人经 Wi-Fi 请求配对。和授权卡片同一套样式，但用青色，中间是一组大数字。
private struct PairingCard: View {
    @EnvironmentObject var model: AppModel
    let request: PairingRequest
    @State private var initialLeft: Int?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Image(systemName: "link")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 24, height: 24)
                    .background(Theme.pairing.gradient, in: RoundedRectangle(cornerRadius: 6.5, style: .continuous))
                VStack(alignment: .leading, spacing: 0) {
                    Text("配对请求")
                        .font(.system(size: 12.5, weight: .semibold))
                    Text(origin)
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                }
                Spacer(minLength: 4)
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    if let left = request.remaining(now: ctx.date) {
                        Pill(
                            text: Fmt.countdown(left),
                            symbol: "timer",
                            color: left <= 10 ? Color(nsColor: .systemRed) : .secondary
                        )
                        .monospacedDigit()
                        .help("还剩 \(left) 秒，过后自动拒绝")
                    }
                }
            }

            VStack(spacing: 5) {
                Text("有机器人请求配对，它屏幕上的数字是")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                HStack(spacing: 7) {
                    ForEach(Array(digits.enumerated()), id: \.offset) { _, ch in
                        Text(String(ch))
                            .font(.system(size: 22, weight: .semibold, design: .monospaced))
                            .frame(width: 30, height: 36)
                            .background(.background.opacity(0.7), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                            .overlay {
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                            }
                    }
                    Text("吗？")
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("有机器人请求配对，它屏幕上的数字是 \(request.code) 吗？")

            HStack(spacing: 6) {
                Button {
                    model.answerPairing(request, allow: true)
                } label: {
                    Text("允许").frame(maxWidth: .infinity)
                }
                .buttonStyle(PanelButtonStyle(kind: .prominent))
                Button {
                    model.answerPairing(request, allow: false)
                } label: {
                    Text("拒绝").frame(maxWidth: .infinity)
                }
                .buttonStyle(PanelButtonStyle(kind: .destructive))
            }
            .disabled(model.pairingAnswered.contains(request.id))
        }
        .padding(10)
        .background {
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .fill(Theme.pairing.opacity(0.13))
        }
        .overlay(alignment: .bottom) {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                if let left = request.remaining(now: ctx.date), let total = initialLeft, total > 0 {
                    GeometryReader { geo in
                        Rectangle()
                            .fill(left <= 10 ? Color(nsColor: .systemRed) : Theme.pairing)
                            .frame(width: geo.size.width * min(1, CGFloat(left) / CGFloat(total)))
                            .animation(.linear(duration: 1), value: left)
                    }
                    .frame(height: 2.5)
                }
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.pairing.opacity(0.5), lineWidth: 1)
        }
        .onAppear { initialLeft = request.remaining() }
    }

    /// 没给数字时显示问号，免得卡片中间是空的。
    private var digits: [Character] {
        request.code.isEmpty ? Array("????") : Array(request.code.prefix(8))
    }

    private var origin: String {
        [request.name, request.addr].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

// MARK: - 待处理授权

private struct AskSection: View {
    let state: BridgeState

    var body: some View {
        if state.asks.isEmpty {
            HStack(spacing: 6) {
                Image(systemName: "checkmark.shield.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(Color(nsColor: .systemGreen))
                Text("没有待处理的授权")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Theme.cardPadding)
            .padding(.vertical, 7)
            .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        } else {
            ForEach(Array(state.asks.enumerated()), id: \.element.id) { index, ask in
                AskCard(
                    ask: ask,
                    sessionName: state.sessions.first { $0.id == ask.session }?.name,
                    settings: state.settings,
                    isFirst: index == 0
                )
            }
        }
    }
}

private struct AskCard: View {
    @EnvironmentObject var model: AppModel
    let ask: PendingAsk
    let sessionName: String?
    let settings: RobotSettings
    let isFirst: Bool
    /// 第一次看到这张卡片时的剩余秒数，用来画底部那条越来越短的时间线。
    @State private var initialLeft: Int?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Image(systemName: "hand.raised.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(.white)
                    .frame(width: 24, height: 24)
                    .background(Theme.ask.gradient, in: RoundedRectangle(cornerRadius: 6.5, style: .continuous))
                VStack(alignment: .leading, spacing: 0) {
                    Text(ask.tool.isEmpty ? "授权请求" : "\(ask.tool) 请求授权")
                        .font(.system(size: 12.5, weight: .semibold))
                    HStack(spacing: 4) {
                        SourceIcon(src: ask.src, size: 12)
                        Text(origin)
                            .font(.system(size: 10.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    if let left = ask.remaining(now: ctx.date) {
                        Pill(
                            text: Fmt.countdown(left),
                            symbol: "timer",
                            color: left <= 10 ? Color(nsColor: .systemRed) : .secondary
                        )
                        .monospacedDigit()
                        .help("还剩 \(left) 秒，过后回到终端里处理")
                    }
                }
            }

            if !ask.summary.isEmpty {
                Text(ask.summary)
                    .font(.system(size: 11.5, design: .monospaced))
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(.background.opacity(0.7), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                    }
            }

            actions
        }
        .padding(10)
        .background {
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .fill(Theme.ask.opacity(0.13))
        }
        .overlay(alignment: .bottom) { timeline }
        .clipShape(RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.ask.opacity(0.45), lineWidth: 1)
        }
        .onAppear { initialLeft = ask.remaining() }
    }

    private var origin: String {
        var parts = [ask.src.displayName]
        if let sessionName, !sessionName.isEmpty { parts.append(sessionName) }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private var actions: some View {
        if !settings.canApproveOnMac {
            hint("已关闭在 Mac 上应答，请在机器人或终端里处理。")
        } else if ask.choices.isEmpty {
            hint("这个请求只能在终端里处理。")
        } else {
            HStack(spacing: 6) {
                ForEach(ask.choices, id: \.self) { choice in
                    Button {
                        model.answer(ask, choice)
                    } label: {
                        HStack(spacing: 4) {
                            if choice == .pc {
                                Image(systemName: "apple.terminal").font(.system(size: 10.5))
                            }
                            Text(choice.label)
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PanelButtonStyle(kind: kind(choice), height: 26))
                    .keyboardShortcut(choice == .allow && isFirst ? .defaultAction : nil)
                    // 「允许」比另外两个宽，一眼能分出主次。
                    .layoutPriority(choice == .allow ? 1 : 0)
                    .frame(minWidth: choice == .allow ? 120 : nil)
                }
            }
            .disabled(model.answered.contains(ask.id))
        }
    }

    private func kind(_ choice: AskChoice) -> PanelButtonStyle.Kind {
        switch choice {
        case .allow: return .prominent
        case .deny: return .destructive
        case .pc: return .normal
        }
    }

    private func hint(_ text: String) -> some View {
        Label(text, systemImage: "info.circle")
            .font(.system(size: 11))
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
    }

    /// 卡片底边的时间线：从第一次看到时的长度一路缩到零。
    private var timeline: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            if let left = ask.remaining(now: ctx.date), let total = initialLeft, total > 0 {
                GeometryReader { geo in
                    Rectangle()
                        .fill(left <= 10 ? Color(nsColor: .systemRed) : Theme.ask)
                        .frame(width: geo.size.width * min(1, CGFloat(left) / CGFloat(total)))
                        .animation(.linear(duration: 1), value: left)
                }
                .frame(height: 2.5)
            }
        }
    }
}

// MARK: - 额度

private struct QuotaCard: View {
    @EnvironmentObject var model: AppModel
    let state: BridgeState

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: 8) {
                CardHeader("额度", symbol: "gauge.with.needle") {
                    Button {
                        model.refreshQuota()
                    } label: {
                        if model.refreshing {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 10.5, weight: .semibold))
                        }
                    }
                    .buttonStyle(.plain)
                    .frame(width: 18, height: 16)
                    .contentShape(Rectangle())
                    .disabled(model.refreshing)
                    .help("刷新额度")
                }

                if state.quota.isEmpty {
                    EmptyRow(symbol: "chart.bar.xaxis", title: "还没有额度数据", detail: "bridge 取到后会显示在这里，也可以点右上角刷新。")
                }
                ForEach(Array(state.quota.enumerated()), id: \.element.id) { index, q in
                    if index > 0 {
                        Divider().opacity(0.5)
                    }
                    QuotaSourceView(quota: q)
                }
            }
        }
    }
}

private struct QuotaSourceView: View {
    let quota: Quota

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                SourceIcon(src: quota.src, size: 16)
                Text(quota.src.displayName)
                    .font(.system(size: 12.5, weight: .semibold))
                Spacer(minLength: 4)
                if let problem = quota.problem {
                    Pill(text: problem, symbol: problemSymbol, color: problemColor)
                        .help(problemHelp)
                }
            }
            if quota.windows.isEmpty {
                Text("没有数据")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
            } else {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(quota.windows) { w in
                        QuotaGauge(window: w, dimmed: dimmed)
                            .frame(maxWidth: .infinity)
                    }
                    // 只有一个窗口时撑满整行，不留半边空白。
                }
            }
        }
    }

    private var dimmed: Bool { quota.stale || quota.err != nil }

    private var problemSymbol: String {
        guard let err = quota.err, !err.isEmpty else { return "clock.arrow.circlepath" }
        return err == "auth" ? "person.crop.circle.badge.exclamationmark" : "exclamationmark.triangle.fill"
    }

    private var problemColor: Color {
        guard let err = quota.err, !err.isEmpty else { return .secondary }
        return Color(nsColor: err == "auth" ? .systemOrange : .systemRed)
    }

    private var problemHelp: String {
        guard let err = quota.err, !err.isEmpty else { return "最近一次刷新没成功，下面是上一次取到的数字。" }
        return err == "auth"
            ? "请在电脑上重新登录 \(quota.src.displayName)，下面是上一次取到的数字。"
            : "取额度时出错：\(err)"
    }
}

/// 一个额度窗口：名字、百分比、进度条、重置倒计时。
private struct QuotaGauge: View {
    let window: QuotaWindow
    let dimmed: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Text(window.label)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 2)
                Text("\(Int(window.pct.rounded()))")
                    .font(.system(size: 14, weight: .semibold, design: .rounded).monospacedDigit())
                Text("%")
                    .font(.system(size: 10, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
                    .padding(.leading, 1)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.primary.opacity(0.1))
                    Capsule()
                        .fill(dimmed ? Color(nsColor: .systemGray) : Theme.color(window.level))
                        .frame(width: max(5, geo.size.width * window.pct / 100))
                        .opacity(window.pct > 0 ? 1 : 0)
                }
            }
            .frame(height: 5)
            TimelineView(.periodic(from: .now, by: 30)) { ctx in
                Text(Fmt.reset(window.reset, now: ctx.date) ?? "重置时间未知")
                    .font(.system(size: 10))
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
                    .help(resetHelp)
            }
        }
        .opacity(dimmed ? 0.6 : 1)
        .animation(.easeOut(duration: 0.3), value: window.pct)
    }

    private var resetHelp: String {
        guard window.reset > 0 else { return "重置时间未知" }
        let date = Date(timeIntervalSince1970: TimeInterval(window.reset))
        return "重置时间：" + date.formatted(date: .abbreviated, time: .shortened)
    }
}

// MARK: - 会话

private struct SessionCard: View {
    let sessions: [AgentSession]

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: 6) {
                CardHeader("会话", symbol: "terminal") {
                    if !sessions.isEmpty {
                        Text("\(sessions.count)")
                            .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                            .foregroundStyle(.tertiary)
                    }
                }
                if sessions.isEmpty {
                    EmptyRow(symbol: "moon.zzz", title: "没有进行中的会话", detail: "在终端里开一个 Claude Code 或 Codex，会出现在这里。")
                        .padding(.top, 2)
                } else {
                    VStack(spacing: 5) {
                        ForEach(sessions) { s in
                            HStack(spacing: 6) {
                                StatusDot(color: Theme.color(s.state), pulsing: s.state == .working)
                                SourceIcon(src: s.src, size: 14)
                                Text(s.name)
                                    .font(.system(size: 12.5, weight: .medium))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Text(s.src.displayName)
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(.tertiary)
                                Spacer(minLength: 4)
                                Text(s.state.label)
                                    .font(.system(size: 11))
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
        }
    }
}

// MARK: - 最近一次语音

private struct VoiceCard: View {
    let voice: VoiceStatus

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: 7) {
                CardHeader("最近一次语音", symbol: "waveform") {
                    if voice.state != "idle" {
                        Pill(text: voice.stateLabel, color: Color(nsColor: .systemBlue))
                    } else if let project = voice.project, !project.isEmpty {
                        Text(project)
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                    }
                }
                if let text = voice.lastText, !text.isEmpty {
                    line(symbol: "mic.fill", who: "你", text: text)
                }
                if let reply = voice.lastReply, !reply.isEmpty {
                    line(symbol: "bubble.left.fill", who: voice.target?.displayName ?? "回答", text: reply)
                } else if let target = voice.target, voice.state != "idle" {
                    line(symbol: "bubble.left.fill", who: target.displayName, text: "…")
                }
                if let err = voice.err, !err.isEmpty {
                    Label(err, systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(Color(nsColor: .systemRed))
                        .fixedSize(horizontal: false, vertical: true)
                }
                if !voice.lastMs.isEmpty {
                    HStack(spacing: 10) {
                        if let v = voice.lastMs.stt { timing("识别", v) }
                        if let v = voice.lastMs.first { timing("首声", v) }
                        if let v = voice.lastMs.total { timing("全程", v) }
                    }
                    .padding(.leading, 21)
                    .help("识别：说完到识别完；首声：说完到开始播放；全程：说完到播完")
                }
            }
        }
    }

    private func line(symbol: String, who: String, text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: symbol)
                .font(.system(size: 10))
                .foregroundStyle(.tertiary)
                .frame(width: 15)
            (Text(who + "  ").foregroundStyle(.secondary).font(.system(size: 11)) + Text(text))
                .font(.system(size: 12.5))
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        }
    }

    private func timing(_ label: String, _ ms: Int) -> some View {
        HStack(spacing: 3) {
            Text(label).foregroundStyle(.tertiary)
            Text(Fmt.millis(ms)).foregroundStyle(.secondary).monospacedDigit()
        }
        .font(.system(size: 10))
    }
}

// MARK: - 勿扰和音量

private struct ControlCard: View {
    @EnvironmentObject var model: AppModel
    let settings: RobotSettings
    let robotOnline: Bool

    /// 拖动中的音量；nil 表示跟随 bridge 报的值。
    @State private var draftVol: Int?

    var body: some View {
        Card(padding: 0) {
            VStack(spacing: 0) {
                HStack(spacing: 9) {
                    badge("moon.fill", on: model.dnd, color: Color(nsColor: .systemIndigo))
                    Text("勿扰")
                        .font(.system(size: 12.5))
                    Spacer()
                    Toggle("勿扰", isOn: Binding(get: { model.dnd }, set: { model.setDnd($0) }))
                        .labelsHidden()
                        .toggleStyle(.switch)
                        .controlSize(.mini)
                }
                .padding(.horizontal, Theme.cardPadding)
                .frame(height: 36)

                Divider().opacity(0.5).padding(.leading, 42)

                HStack(spacing: 9) {
                    badge(volume == 0 ? "speaker.slash.fill" : "speaker.wave.2.fill", on: volume > 0, color: Color(nsColor: .systemBlue))
                    Text("音量")
                        .font(.system(size: 12.5))
                    VolumeBar(value: volume) { v, done in
                        draftVol = v
                        if done { model.setVolume(v) }
                    }
                    Text(volume == 0 ? "静音" : "\(volume) 档")
                        .font(.system(size: 11).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .frame(width: 28, alignment: .trailing)
                }
                .padding(.horizontal, Theme.cardPadding)
                .frame(height: 36)

                if !settings.known {
                    Divider().opacity(0.5)
                    Label(
                        robotOnline ? "机器人还没上报当前的勿扰和音量。" : "机器人不在线，这里的值上线后才会同步。",
                        systemImage: "info.circle"
                    )
                    .font(.system(size: 10.5))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Theme.cardPadding)
                    .padding(.vertical, 7)
                }
            }
        }
        .onChange(of: settings.vol) { _, _ in draftVol = nil }
    }

    private var volume: Int { draftVol ?? settings.vol }

    private func badge(_ symbol: String, on: Bool, color: Color) -> some View {
        Image(systemName: symbol)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(on ? Color.white : Color.secondary)
            .frame(width: 22, height: 22)
            .background(on ? AnyShapeStyle(color.gradient) : AnyShapeStyle(Color.primary.opacity(0.1)), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
}

/// 0…5 档的音量条：五格，点或拖都行，松手才发命令。
private struct VolumeBar: View {
    let value: Int
    /// (新的档位, 是否已松手)
    let onChange: (Int, Bool) -> Void
    private let steps = 5

    var body: some View {
        GeometryReader { geo in
            HStack(spacing: 3) {
                ForEach(1...steps, id: \.self) { i in
                    Capsule()
                        .fill(i <= value ? Color.accentColor : Color.primary.opacity(0.12))
                        .frame(height: i <= value ? 7 : 5)
                        .frame(maxHeight: .infinity)
                        .animation(.easeOut(duration: 0.12), value: value)
                }
            }
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { g in onChange(level(at: g.location.x, width: geo.size.width), false) }
                    .onEnded { g in onChange(level(at: g.location.x, width: geo.size.width), true) }
            )
        }
        .frame(height: 22)
        .accessibilityElement()
        .accessibilityLabel("音量")
        .accessibilityValue(value == 0 ? "静音" : "\(value) 档")
        .accessibilityAdjustableAction { direction in
            let next = direction == .increment ? min(steps, value + 1) : max(0, value - 1)
            onChange(next, true)
        }
        .help("点或拖动调节音量，最左边是静音")
    }

    /// 最左边四分之一格以内算静音，其余按格取整。
    private func level(at x: CGFloat, width: CGFloat) -> Int {
        guard width > 0 else { return value }
        let cell = width / CGFloat(steps)
        if x < cell * 0.25 { return 0 }
        return min(steps, max(1, Int(ceil(x / cell))))
    }
}
