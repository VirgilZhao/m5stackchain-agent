import Foundation

// bridge 推来的完整状态快照（{"t":"state",…}）。
// 解析一律宽容：字段缺失、为 null、类型不对都退回默认值；未知字段忽略；未知枚举值保留原始字符串。

/// 来源：Claude 或 Codex。未知值保留原文。
public enum AgentSource: Equatable, Hashable, Sendable {
    case claude
    case codex
    case other(String)

    public init(raw: String) {
        switch raw.lowercased() {
        case "claude": self = .claude
        case "codex": self = .codex
        default: self = .other(raw)
        }
    }

    public var raw: String {
        switch self {
        case .claude: return "claude"
        case .codex: return "codex"
        case .other(let s): return s
        }
    }

    public var displayName: String {
        switch self {
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .other(let s): return s.isEmpty ? "未知" : s
        }
    }
}

public struct BridgeInfo: Equatable, Sendable {
    public var version: String?
    public var pid: Int?
    public var startedAt: Int?
}

public struct RobotConn: Equatable, Identifiable, Sendable {
    public var id: String
    /// "serial" / "ws"，其他值原样保留。
    public var kind: String
    public var online: Bool
    public var fw: String?
    public var bat: Int?
    /// 供电："bat" 用电池，"chg" 插着电在充，"full" 插着电已充满；旧固件不报，为 nil。
    public var pwr: String? = nil

    public var pluggedIn: Bool { pwr == "chg" || pwr == "full" }

    public var transportName: String {
        switch kind {
        case "serial": return "USB"
        case "ws": return "Wi-Fi"
        default: return kind.isEmpty ? "未知" : kind
        }
    }
}

public struct QuotaWindow: Equatable, Identifiable, Sendable {
    public var id: String
    /// 已用百分比，夹在 0…100。
    public var pct: Double
    /// 重置时间（epoch 秒），0 表示未知。
    public var reset: Int

    public var label: String {
        switch id {
        case "5h": return "5 小时"
        case "7d": return "7 天"
        default: return id
        }
    }
}

/// 用量档位，界面按它给进度条上色。
public enum QuotaLevel: Equatable, Sendable {
    /// 低于 60%。
    case ok
    /// 60%–85%。
    case warn
    /// 高于 85%。
    case critical

    public init(pct: Double) {
        if pct > 85 { self = .critical }
        else if pct >= 60 { self = .warn }
        else { self = .ok }
    }
}

extension QuotaWindow {
    public var level: QuotaLevel { QuotaLevel(pct: pct) }
}

public struct Quota: Equatable, Identifiable, Sendable {
    public var src: AgentSource
    public var windows: [QuotaWindow]
    public var stale: Bool
    /// "auth" 表示需要在电脑上重新登录；其他值原样显示。
    public var err: String?

    public var id: String { src.raw }

    /// 给人看的异常原因；一切正常时为 nil。
    public var problem: String? {
        if let err, !err.isEmpty {
            return err == "auth" ? "需要重新登录" : "出错：\(err)"
        }
        return stale ? "数据陈旧" : nil
    }
}

public enum SessionState: Equatable, Sendable {
    case working, idle, input, ask, done
    case other(String)

    /// 同时接受控制通道的名字和行协议（DESIGN 第 4 节）里的名字。
    public init(raw: String) {
        switch raw.lowercased() {
        case "working": self = .working
        case "idle": self = .idle
        case "input", "waiting": self = .input
        case "ask", "asking": self = .ask
        case "done", "ended": self = .done
        default: self = .other(raw)
        }
    }

    public var label: String {
        switch self {
        case .working: return "工作中"
        case .idle: return "空闲"
        case .input: return "等输入"
        case .ask: return "等授权"
        case .done: return "完成"
        case .other(let s): return s.isEmpty ? "未知" : s
        }
    }
}

public struct AgentSession: Equatable, Identifiable, Sendable {
    public var id: String
    public var src: AgentSource
    public var name: String
    public var state: SessionState
}

public enum AskChoice: String, CaseIterable, Sendable {
    case allow, deny, pc

    public var label: String {
        switch self {
        case .allow: return "允许"
        case .deny: return "拒绝"
        case .pc: return "回终端"
        }
    }
}

public struct PendingAsk: Equatable, Identifiable, Sendable {
    public var id: String
    public var src: AgentSource
    public var session: String?
    public var tool: String
    public var summary: String
    /// 可显示的按钮，按「允许 / 拒绝 / 回终端」的固定顺序。opts 里不认识的值已丢掉。
    public var choices: [AskChoice]
    /// 过期时间（epoch 秒），0 表示未知。
    public var expiresAt: Int

    /// 剩余秒数；过期时间未知时为 nil。
    public func remaining(now: Date = Date()) -> Int? {
        guard expiresAt > 0 else { return nil }
        return max(0, expiresAt - Int(now.timeIntervalSince1970))
    }
}

public struct VoiceTimings: Equatable, Sendable {
    public var stt: Int?
    public var first: Int?
    public var total: Int?

    public var isEmpty: Bool { stt == nil && first == nil && total == nil }
}

public struct VoiceStatus: Equatable, Sendable {
    /// idle / listening / thinking / speaking，其他值原样保留。
    public var state: String = "idle"
    public var target: AgentSource?
    /// 本轮（或上一轮）语音用的项目目录名；没有则为 nil。
    public var project: String?
    public var lastText: String?
    public var lastReply: String?
    public var lastMs: VoiceTimings = VoiceTimings()
    public var err: String?

    public var stateLabel: String {
        switch state {
        case "idle": return "空闲"
        case "listening": return "聆听中"
        case "thinking": return "思考中"
        case "speaking": return "朗读中"
        default: return state
        }
    }

    /// 有没有值得显示的「最近一次语音」。
    public var hasContent: Bool {
        !(lastText ?? "").isEmpty || !(lastReply ?? "").isEmpty || !(err ?? "").isEmpty || state != "idle"
    }
}

public struct RobotSettings: Equatable, Sendable {
    public var dnd: Bool = false
    /// 音量 0…5。
    public var vol: Int = 0
    /// false 表示机器人还没上报过勿扰和音量，上面两个值只是占位。
    public var known: Bool = true
    /// 「允许在 Mac 面板上批准」的当前生效值；nil 表示 bridge 没报告。
    public var macApproval: Bool?
    /// 「远程批准」总开关的当前生效值；nil 表示 bridge 没报告。
    public var remoteApprove: Bool?

    /// 面板上能不能给「允许」。两个开关任一关闭时 bridge 会拒绝，所以按钮直接不给。
    /// 没报告时不拦，由 bridge 说了算。
    public var canApproveOnMac: Bool { macApproval != false && remoteApprove != false }
}

/// 各集成的安装状态；nil 表示 bridge 没报告。
public struct Integrations: Equatable, Sendable {
    public var claudeHooks: Bool?
    public var codexHooks: Bool?
    public var statusline: Bool?
}

/// 机器人扫到的一个 Wi-Fi 网络。
public struct WifiNet: Equatable, Identifiable, Sendable {
    public var ssid: String
    /// 信号强度（dBm，负数）；没报告时为 nil。
    public var rssi: Int?
    /// 是否加密。
    public var lock: Bool

    public var id: String { ssid }

    /// 信号格数 0…3，给界面画图标用。
    public var bars: Int {
        guard let rssi else { return 0 }
        if rssi >= -60 { return 3 }
        if rssi >= -72 { return 2 }
        return 1
    }
}

/// 机器人自己报告的 Wi-Fi 状态（DESIGN 4.1）。永远不含密码。
public struct RobotWifi: Equatable, Sendable {
    /// up / down / none / saved / cleared，其他值原样保留。
    public var state: String
    public var ssid: String?
    public var ip: String?

    public var stateLabel: String {
        switch state {
        case "up": return "已连接"
        case "down": return "未连上"
        case "none": return "未配置"
        case "saved": return "已保存，正在连接"
        case "cleared": return "已清除"
        default: return state.isEmpty ? "未知" : state
        }
    }
}

public struct WifiStatus: Equatable, Sendable {
    /// bridge 现在是否在局域网上监听；nil 表示没报告。
    public var lan: Bool?
    public var mdns: Bool?
    /// 机器人的 Wi-Fi 状态；nil 表示还不知道。
    public var robot: RobotWifi?
    /// 最近一次扫描的结果；nil 表示还没扫过。
    public var nets: [WifiNet]?
    public var scanning: Bool = false
}

/// 没有密钥的机器人经 Wi-Fi 发来的配对请求（DESIGN 4.1）。
public struct PairingRequest: Equatable, Identifiable, Sendable {
    public var id: String
    /// 机器人屏幕上显示的 4 位数字。
    public var code: String
    public var name: String
    /// 来源地址。
    public var addr: String
    /// 过期时间（epoch 秒），0 表示未知。
    public var expiresAt: Int

    public func remaining(now: Date = Date()) -> Int? {
        guard expiresAt > 0 else { return nil }
        return max(0, expiresAt - Int(now.timeIntervalSince1970))
    }
}

/// 无线升级固件的状态（快照里的 `ota` 段）。
public struct OtaStatus: Equatable, Sendable {
    /// "idle" / "downloading" / "rebooting"。
    public var state = "idle"
    public var pct: Int?
    /// 上一次升级的结果；没升过为 nil。
    public var lastOk: Bool?
    public var lastWhy: String?
    public var lastFrom: String?
    public var lastTo: String?
    public var lastAt: Int?

    public init() {}

    public var busy: Bool { state != "idle" }

    /// 机器人报的失败原因换成人话。
    public static func reason(_ why: String?) -> String {
        switch why {
        case "busy": return "机器人正忙（在语音对话或有待答授权）"
        case "battery": return "电量低于 30% 且没插电"
        case "nowifi": return "机器人没连上 Wi-Fi"
        case "nokey": return "机器人还没配对"
        case "size": return "固件太大或大小不对"
        case "args": return "参数不对"
        case "http": return "下载失败（连不上电脑或中途断开）"
        case "write": return "写入失败或固件无效"
        case "sha": return "校验不一致，没有切换固件"
        case "timeout": return "超时"
        case "offline": return "机器人掉线了"
        case let w?: return w
        case nil: return "未知原因"
        }
    }
}

public struct BridgeState: Equatable, Sendable {
    public var bridge = BridgeInfo()
    public var conns: [RobotConn] = []
    public var quota: [Quota] = []
    public var sessions: [AgentSession] = []
    public var asks: [PendingAsk] = []
    public var voice = VoiceStatus()
    public var settings = RobotSettings()
    public var integrations = Integrations()
    public var wifi = WifiStatus()
    public var pairing: [PairingRequest] = []
    public var ota = OtaStatus()

    public init() {}

    /// 机器人是否经 USB 在线。配网只能走 USB。
    public var usbOnline: Bool { conns.contains { $0.online && $0.kind == "serial" } }
    /// 有没有等用户处理的东西（授权或配对），图标按它显示圆点。
    public var hasPending: Bool { !asks.isEmpty || !pairing.isEmpty }

    public var robotOnline: Bool { conns.contains { $0.online } }
    /// 面板「机器人」一栏显示的连接：优先在线的那条。
    public var primaryConn: RobotConn? { conns.first { $0.online } ?? conns.first }
}

/// 菜单栏图标的底色。
public enum IconTone: Equatable, Sendable {
    /// bridge 在运行，机器人在线。
    case green
    /// bridge 在运行，机器人不在线。
    case gray
    /// bridge 没在运行或连不上。
    case red
}

public struct IconStatus: Equatable, Sendable {
    public var tone: IconTone
    /// 有待处理的授权或配对请求时显示圆点角标。
    public var badge: Bool

    public init(tone: IconTone, badge: Bool) {
        self.tone = tone
        self.badge = badge
    }

    public static func from(connected: Bool, state: BridgeState?) -> IconStatus {
        guard connected, let state else { return IconStatus(tone: .red, badge: false) }
        return IconStatus(tone: state.robotOnline ? .green : .gray, badge: state.hasPending)
    }
}
