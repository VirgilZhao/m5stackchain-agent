import Foundation

/// bridge 安装时写下的 `<agentHome>/install.json`：`{"node":"…","cli":"…"}`。
public struct InstallInfo: Equatable, Sendable {
    public var node: String
    public var cli: String

    /// 文件不存在、不是 JSON、或缺字段时返回 nil。这里不猜路径。
    public static func load(_ url: URL) -> InstallInfo? {
        guard let data = try? Data(contentsOf: url),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let node = obj["node"] as? String, !node.isEmpty,
              let cli = obj["cli"] as? String, !cli.isEmpty
        else { return nil }
        return InstallInfo(node: node, cli: cli)
    }
}

public enum ServiceAction: String, Sendable {
    case install, uninstall, status, restart
}

public struct ServiceResult: Equatable, Sendable {
    public var exitCode: Int32
    public var output: String
    public var ok: Bool { exitCode == 0 }
}

public enum ServiceError: Error, LocalizedError, Equatable {
    case notInstalled
    case launchFailed(String)
    case timedOut

    public var errorDescription: String? {
        switch self {
        case .notInstalled: return "尚未安装后台服务（找不到 install.json）"
        case .launchFailed(let why): return "启动命令失败：\(why)"
        case .timedOut: return "命令超时"
        }
    }
}

/// 通过 `node cli.js service <动作>` 管理 bridge 的 launchd 用户代理（标签 com.stackchan.agent.bridge）。
/// 菜单栏程序自己不碰 launchctl，也不写 plist。
public struct ServiceManager: Sendable {
    public static let launchdLabel = "com.stackchan.agent.bridge"

    public let paths: AgentPaths

    public init(paths: AgentPaths) {
        self.paths = paths
    }

    public var installInfo: InstallInfo? { InstallInfo.load(paths.installInfo) }

    public static func arguments(_ info: InstallInfo, _ action: ServiceAction) -> [String] {
        [info.cli, "service", action.rawValue]
    }

    /// 同步执行，调用方放到后台线程。输出合并了 stdout 和 stderr。
    public func run(_ action: ServiceAction, timeout: TimeInterval = 30) throws -> ServiceResult {
        guard let info = installInfo else { throw ServiceError.notInstalled }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: info.node)
        proc.arguments = Self.arguments(info, action)
        // 把状态目录明确传下去，保证 cli 和菜单栏程序看的是同一个目录。
        var env = ProcessInfo.processInfo.environment
        env["STACKCHAN_AGENT_HOME"] = paths.home.path
        proc.environment = env
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe
        proc.standardInput = FileHandle.nullDevice

        let done = DispatchSemaphore(value: 0)
        proc.terminationHandler = { _ in done.signal() }
        do {
            try proc.run()
        } catch {
            throw ServiceError.launchFailed(error.localizedDescription)
        }
        // 另起线程读输出，免得子进程写满管道卡住。
        let box = OutputBox()
        let reader = Thread {
            box.set(pipe.fileHandleForReading.readDataToEndOfFile())
        }
        reader.start()
        if done.wait(timeout: .now() + timeout) == .timedOut {
            proc.terminate()
            throw ServiceError.timedOut
        }
        let data = box.wait(timeout: 2)
        let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return ServiceResult(exitCode: proc.terminationStatus, output: text)
    }
}

private final class OutputBox: @unchecked Sendable {
    private let lock = NSLock()
    private var data = Data()
    private let ready = DispatchSemaphore(value: 0)

    func set(_ d: Data) {
        lock.lock()
        data = d
        lock.unlock()
        ready.signal()
    }

    func wait(timeout: TimeInterval) -> Data {
        _ = ready.wait(timeout: .now() + timeout)
        lock.lock()
        defer { lock.unlock() }
        return data
    }
}
