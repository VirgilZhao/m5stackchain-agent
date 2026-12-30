import Foundation

/// 状态目录下各文件的位置。默认 `~/.stackchan-agent`，可用环境变量 STACKCHAN_AGENT_HOME 覆盖（与 bridge 一致）。
public struct AgentPaths: Equatable, Sendable {
    public let home: URL

    public init(home: URL) {
        self.home = home
    }

    public init(environment: [String: String] = ProcessInfo.processInfo.environment,
                userHome: URL = FileManager.default.homeDirectoryForCurrentUser) {
        if let override = environment["STACKCHAN_AGENT_HOME"], !override.isEmpty {
            self.home = URL(fileURLWithPath: (override as NSString).expandingTildeInPath, isDirectory: true)
        } else {
            self.home = userHome.appendingPathComponent(".stackchan-agent", isDirectory: true)
        }
    }

    public var socket: URL { home.appendingPathComponent("bridge.sock") }
    public var config: URL { home.appendingPathComponent("config.json") }
    public var installInfo: URL { home.appendingPathComponent("install.json") }
    public var logs: URL { home.appendingPathComponent("logs", isDirectory: true) }
    public var models: URL { home.appendingPathComponent("models", isDirectory: true) }

    /// 是否被环境变量指到了别处（界面上提示一下，免得误以为在看真实数据）。
    public var isOverridden: Bool {
        home.standardizedFileURL.path != FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".stackchan-agent").standardizedFileURL.path
    }
}
