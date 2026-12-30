import AppKit
import Combine
import StackChanKit

enum SettingsTab: String, Hashable {
    case general, voice, approval, wifi, integration
}

/// 菜单栏程序的全部状态。只在主线程上读写。
@MainActor
final class AppModel: ObservableObject {
    static let shared = AppModel()

    let paths: AgentPaths
    let service: ServiceManager

    /// 订阅连接是否连着（即 bridge 是否在运行）。
    @Published private(set) var connected = false
    /// 最近一次快照；断线时清空，免得把旧数据当现状。
    @Published private(set) var state: BridgeState?
    /// 面板底部的一行提示（命令出错、重启结果等）。
    @Published var notice: Notice?
    /// install.json 是否存在且可用。
    @Published private(set) var installInfo: InstallInfo?
    @Published private(set) var serviceBusy = false
    /// 已经点过按钮、还在等 bridge 收走的授权。
    @Published private(set) var answered: Set<String> = []
    /// 点了勿扰开关、还没等到快照确认时的值。
    @Published private(set) var pendingDnd: Bool?
    @Published private(set) var refreshing = false
    /// 最近一次 reload 后 bridge 说要重启才生效的键。
    @Published private(set) var restartKeys: [String] = []

    /// 已经点过按钮、还在等 bridge 收走的配对请求。
    @Published private(set) var pairingAnswered: Set<String> = []
    /// Wi-Fi 页上最近一次操作的结果（发送、清除、扫描出错）。
    @Published var wifiNotice: Notice?
    /// 设置窗口当前在哪一页。
    @Published var settingsTab: SettingsTab = .general

    struct Notice: Equatable {
        var text: String
        var isError: Bool
    }

    private var client: BridgeClient?
    private var noticeToken = 0

    init() {
        paths = AgentPaths()
        service = ServiceManager(paths: paths)
        installInfo = service.installInfo
        let client = BridgeClient(
            socketPath: paths.socket.path,
            onConnection: { [weak self] up in
                Task { @MainActor in self?.connectionChanged(up) }
            },
            onMessage: { [weak self] msg in
                Task { @MainActor in self?.handle(msg) }
            }
        )
        self.client = client
        client.start()
    }

    // MARK: - 派生状态

    var icon: IconStatus { IconStatus.from(connected: connected, state: state) }

    var iconDescription: String {
        switch icon.tone {
        case .red: return "StackChan：bridge 没在运行"
        case .gray: return "StackChan：机器人不在线"
        case .green:
            if state?.pairing.isEmpty == false { return "StackChan：有机器人请求配对" }
            return icon.badge ? "StackChan：有待处理的授权" : "StackChan：在线"
        }
    }

    var dnd: Bool { pendingDnd ?? state?.settings.dnd ?? false }

    // MARK: - 来自 bridge

    private func connectionChanged(_ up: Bool) {
        connected = up
        if !up {
            state = nil
            answered = []
            pairingAnswered = []
            pendingDnd = nil
            refreshing = false
        }
        installInfo = service.installInfo
    }

    private func handle(_ msg: BridgeMessage) {
        switch msg {
        case .state(let s):
            state = s
            pendingDnd = nil
            refreshing = false
            // 快照里已经没有的授权，不用再记。
            answered.formIntersection(Set(s.asks.map(\.id)))
            pairingAnswered.formIntersection(Set(s.pairing.map(\.id)))
        case .ok(let op, let restart):
            if op == "reload" {
                restartKeys = restart
            } else if op == "wifi" {
                wifiNotice = Notice(text: "已发送给机器人，它会存下来并尝试连接。", isError: false)
            } else if op == "wifi-clear" {
                wifiNotice = Notice(text: "已让机器人清除 Wi-Fi 设置。", isError: false)
            }
        case .err(let op, let msg):
            if op == "answer" { answered = [] }
            if op == "set" { pendingDnd = nil }
            if op == "refresh" { refreshing = false }
            if op == "pair" { pairingAnswered = [] }
            if op == "ota" {
                otaNotice = Notice(text: msg, isError: true)
                return
            }
            if let op, op.hasPrefix("wifi") {
                // Wi-Fi 的错误显示在设置窗口那一页上，面板上不重复。
                wifiNotice = Notice(text: msg, isError: true)
                return
            }
            show(msg, isError: true)
        case .unknown:
            break
        }
    }

    // MARK: - 命令

    private func send(_ cmd: CtlCommand) -> Bool {
        guard let client, client.send(cmd) else {
            show("bridge 没在运行，命令没有发出", isError: true)
            return false
        }
        return true
    }

    func answer(_ ask: PendingAsk, _ choice: AskChoice) {
        if send(.answer(id: ask.id, choice: choice)) {
            answered.insert(ask.id)
        }
    }

    func answerPairing(_ request: PairingRequest, allow: Bool) {
        if send(.pair(id: request.id, allow: allow)) {
            pairingAnswered.insert(request.id)
        }
    }

    // MARK: - Wi-Fi 配网（只在机器人经 USB 在线时可用）

    func scanWifi() {
        wifiNotice = nil
        if !send(.wifiScan) { wifiNotice = Notice(text: "bridge 没在运行，命令没有发出", isError: true) }
    }

    /// 密码只经过这里交给 socket，不保存、不显示、不进任何提示文字。
    func sendWifi(ssid: String, pass: String) -> Bool {
        wifiNotice = nil
        guard send(.wifi(ssid: ssid, pass: pass)) else {
            wifiNotice = Notice(text: "bridge 没在运行，命令没有发出", isError: true)
            return false
        }
        return true
    }

    func clearWifi() {
        wifiNotice = nil
        if !send(.wifiClear) { wifiNotice = Notice(text: "bridge 没在运行，命令没有发出", isError: true) }
    }

    // MARK: - 无线升级固件

    /// 升级命令被 bridge 拒绝时的说明（显示在设置窗口的「固件」一栏）。
    @Published var otaNotice: Notice?

    func startOta(path: String) {
        otaNotice = nil
        if !send(.ota(path: path)) { otaNotice = Notice(text: "bridge 没在运行，命令没有发出", isError: true) }
    }

    /// 项目里刚编译出来的固件（按后台服务的安装位置推出项目目录）；没有就是 nil。
    var builtFirmware: URL? {
        guard let cli = installInfo?.cli else { return nil }
        let root = URL(fileURLWithPath: cli).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let bin = root.appendingPathComponent("firmware/.pio/build/stackchan/firmware.bin")
        return FileManager.default.fileExists(atPath: bin.path) ? bin : nil
    }

    func refreshQuota() {
        if send(.refresh) {
            refreshing = true
            // bridge 没推新快照（额度没变）时也别一直转。
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(5))
                self?.refreshing = false
            }
        }
    }

    func setDnd(_ on: Bool) {
        if send(.setDnd(on)) { pendingDnd = on }
    }

    func setVolume(_ v: Int) {
        _ = send(.setVol(v))
    }

    /// 设置窗口写完 config.json 后调用。
    func reloadConfig() -> Bool {
        guard let client else { return false }
        return client.send(.reload)
    }

    // MARK: - 后台服务

    func restartBridge() {
        runService(.restart, okText: "已重启 bridge")
    }

    /// 跑一条 `service` 子命令，结果显示在面板底部。
    func runService(_ action: ServiceAction, okText: String, completion: ((Result<ServiceResult, Error>) -> Void)? = nil) {
        installInfo = service.installInfo
        guard installInfo != nil else {
            show("尚未安装后台服务", isError: true)
            completion?(.failure(ServiceError.notInstalled))
            return
        }
        guard !serviceBusy else { return }
        serviceBusy = true
        let service = self.service
        Task.detached {
            let result = Result { try service.run(action) }
            await MainActor.run {
                self.serviceBusy = false
                switch result {
                case .success(let r) where r.ok:
                    self.show(okText, isError: false)
                case .success(let r):
                    let tail = r.output.split(separator: "\n").last.map(String.init) ?? ""
                    self.show("service \(action.rawValue) 失败（退出码 \(r.exitCode)）\(tail.isEmpty ? "" : "：\(tail)")", isError: true)
                case .failure(let e):
                    self.show(e.localizedDescription, isError: true)
                }
                completion?(result)
            }
        }
    }

    func openLogs() {
        let fm = FileManager.default
        // 日志目录还没有时打开状态目录；两个都没有就只提示，不替 bridge 建目录。
        if fm.fileExists(atPath: paths.logs.path) {
            NSWorkspace.shared.open(paths.logs)
        } else if fm.fileExists(atPath: paths.home.path) {
            NSWorkspace.shared.open(paths.home)
            show("还没有日志目录，已打开状态目录", isError: false)
        } else {
            show("状态目录不存在：\(paths.home.path)", isError: true)
        }
    }

    func show(_ text: String, isError: Bool) {
        notice = Notice(text: text, isError: isError)
        noticeToken += 1
        let token = noticeToken
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(isError ? 8 : 4))
            guard let self, self.noticeToken == token else { return }
            self.notice = nil
        }
    }
}
