import AppKit
import ServiceManagement
import StackChanKit

/// 设置窗口的状态。config.json 是唯一的配置来源：这里只读它、按键改它，不另存一份。
@MainActor
final class SettingsModel: ObservableObject {
    /// 串口选项的特殊值。
    static let serialAuto = "auto"
    static let serialNone = ""
    /// 合成声音的「系统默认」。
    static let voiceSystem = ""

    @Published var loaded = false
    /// config.json 读不了时的原因；这时所有控件停用。
    @Published var loadError: String?
    @Published var status: String?
    @Published var statusIsError = false

    @Published var loginItem = false
    @Published var serialPath = serialAuto
    @Published var voiceModel = ""
    @Published var voiceLang = "auto"
    @Published var sayVoice = "Tingting"
    @Published var defaultTarget = "claude"
    @Published var askTtl = 30
    @Published var remoteApprove = true
    @Published var macApproval = true
    /// 「允许机器人经 Wi-Fi 连接」：ws.host 不是回环地址且 ws.mdns 打开。
    @Published var lanEnabled = false

    @Published var serialDevices: [String] = []
    @Published var modelFiles: [String] = []
    @Published var voices: [SayVoice] = []

    private(set) var paths = AgentPaths()

    /// 是不是从 .app 包里启动的（`swift run` 直接跑可执行文件时没法注册登录项）。
    var canManageLoginItem: Bool {
        Bundle.main.bundleIdentifier != nil && Bundle.main.bundleURL.pathExtension == "app" && !paths.isOverridden
    }

    var loginItemHint: String {
        if paths.isOverridden { return "当前用的是 STACKCHAN_AGENT_HOME 指定的测试目录，不注册登录项。" }
        if !canManageLoginItem { return "需要从打包好的 .app 启动才能设置。" }
        return "同时管菜单栏程序和 bridge 后台服务：打开会注册登录项并安装 launchd 代理，关闭会两样都移除（bridge 随之停止）。"
    }

    func load(paths: AgentPaths) {
        self.paths = paths
        do {
            let doc = try ConfigStore.load(paths.config)
            loadError = nil
            // 键缺失时显示 bridge 的默认值（见 bridge/src/config.ts）。
            if doc.isNull(["serial", "path"]) {
                serialPath = Self.serialNone
            } else {
                serialPath = doc.string(["serial", "path"]) ?? Self.serialAuto
            }
            voiceModel = doc.string(["voice", "model"]) ?? paths.models.appendingPathComponent("ggml-base.bin").path
            voiceLang = doc.string(["voice", "lang"]) ?? "auto"
            sayVoice = doc.isNull(["voice", "sayVoice"]) ? Self.voiceSystem : (doc.string(["voice", "sayVoice"]) ?? "Tingting")
            defaultTarget = doc.string(["voice", "defaultTarget"]) ?? "claude"
            askTtl = min(300, max(1, doc.int(["askTtlSec"]) ?? 30))
            remoteApprove = doc.bool(["remoteApprove", "enabled"]) ?? true
            macApproval = doc.bool(["allowMacApproval"]) ?? true
            let host = doc.string(["ws", "host"]) ?? "127.0.0.1"
            lanEnabled = !["127.0.0.1", "localhost", "::1"].contains(host) && (doc.bool(["ws", "mdns"]) ?? false)
        } catch {
            loadError = error.localizedDescription
        }
        loginItem = SMAppService.mainApp.status == .enabled
        scanSerialDevices()
        scanModels()
        loaded = true
        if voices.isEmpty { loadVoices() }
    }

    // MARK: - 写配置

    /// 写入 config.json（重读、只改这几个键、原子替换），然后让 bridge 重新读取。
    func save(_ edits: [ConfigEdit], app: AppModel) {
        guard loadError == nil else { return }
        do {
            try ConfigStore.update(paths.config, edits: edits)
            if app.reloadConfig() {
                setStatus("已保存，并已通知 bridge 重新读取。", error: false)
            } else {
                setStatus("已保存。bridge 没在运行，下次启动时生效。", error: false)
            }
        } catch {
            setStatus(error.localizedDescription, error: true)
        }
    }

    func setSerial(_ value: String, app: AppModel) {
        serialPath = value
        save([ConfigEdit(["serial", "path"], value == Self.serialNone ? .null : .string(value))], app: app)
    }

    func setVoiceModel(_ path: String, app: AppModel) {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        voiceModel = trimmed
        save([ConfigEdit(["voice", "model"], .string(trimmed))], app: app)
    }

    func setVoiceLang(_ lang: String, app: AppModel) {
        voiceLang = lang
        save([ConfigEdit(["voice", "lang"], .string(lang))], app: app)
    }

    func setSayVoice(_ name: String, app: AppModel) {
        sayVoice = name
        save([ConfigEdit(["voice", "sayVoice"], name == Self.voiceSystem ? .null : .string(name))], app: app)
    }

    func setDefaultTarget(_ target: String, app: AppModel) {
        defaultTarget = target
        save([ConfigEdit(["voice", "defaultTarget"], .string(target))], app: app)
    }

    func setAskTtl(_ sec: Int, app: AppModel) {
        askTtl = min(300, max(1, sec))
        save([ConfigEdit(["askTtlSec"], .int(askTtl))], app: app)
    }

    func setRemoteApprove(_ on: Bool, app: AppModel) {
        remoteApprove = on
        save([ConfigEdit(["remoteApprove", "enabled"], .bool(on))], app: app)
    }

    func setMacApproval(_ on: Bool, app: AppModel) {
        macApproval = on
        save([ConfigEdit(["allowMacApproval"], .bool(on))], app: app)
    }

    /// 局域网监听：开 = 监听所有网卡并用 mDNS 广播；关 = 只听本机。要重启 bridge 才生效。
    func setLan(_ on: Bool, app: AppModel) {
        lanEnabled = on
        save([
            ConfigEdit(["ws", "host"], .string(on ? "0.0.0.0" : "127.0.0.1")),
            ConfigEdit(["ws", "mdns"], .bool(on)),
        ], app: app)
    }

    // MARK: - 登录时启动

    /// 只在用户点开关时调用。
    func setLoginItem(_ on: Bool, app: AppModel) {
        guard canManageLoginItem else { return }
        do {
            if on {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
        } catch {
            setStatus("登录项\(on ? "注册" : "移除")失败：\(error.localizedDescription)", error: true)
            loginItem = SMAppService.mainApp.status == .enabled
            return
        }
        loginItem = SMAppService.mainApp.status == .enabled
        if app.installInfo == nil {
            setStatus("登录项已\(on ? "注册" : "移除")。bridge 后台服务尚未安装（找不到 install.json），没有动它。", error: false)
            return
        }
        app.runService(on ? .install : .uninstall, okText: on ? "已安装 bridge 后台服务" : "已移除 bridge 后台服务") { [weak self] result in
            switch result {
            case .success(let r) where r.ok:
                self?.setStatus("登录项和 bridge 后台服务都已\(on ? "启用" : "移除")。", error: false)
            case .success(let r):
                self?.setStatus("登录项已\(on ? "注册" : "移除")，但 service \(on ? "install" : "uninstall") 失败（退出码 \(r.exitCode)）。", error: true)
            case .failure(let e):
                self?.setStatus("登录项已\(on ? "注册" : "移除")，但后台服务没处理成：\(e.localizedDescription)", error: true)
            }
        }
    }

    // MARK: - 选项来源

    /// 只列目录项，不打开设备。
    func scanSerialDevices() {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: "/dev")) ?? []
        serialDevices = names
            .filter { $0.hasPrefix("cu.usbmodem") || $0.hasPrefix("cu.usbserial") || $0.hasPrefix("cu.wchusbserial") || $0.hasPrefix("cu.SLAB") }
            .sorted()
            .map { "/dev/" + $0 }
    }

    func scanModels() {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: paths.models.path)) ?? []
        modelFiles = names.filter { $0.hasSuffix(".bin") }.sorted().map { paths.models.appendingPathComponent($0).path }
    }

    /// 用 `say -v '?'` 取本机的语音列表（bridge 合成用的就是 say）。
    func loadVoices() {
        Task.detached {
            let list = Self.querySayVoices()
            await MainActor.run { self.voices = list }
        }
    }

    nonisolated static func querySayVoices() -> [SayVoice] {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/say")
        proc.arguments = ["-v", "?"]
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = FileHandle.nullDevice
        guard (try? proc.run()) != nil else { return [] }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        return SayVoice.parse(String(decoding: data, as: UTF8.self))
    }

    private func setStatus(_ text: String, error: Bool) {
        status = text
        statusIsError = error
    }
}
