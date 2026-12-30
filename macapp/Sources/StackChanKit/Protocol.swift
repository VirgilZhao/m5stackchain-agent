import Foundation

// 控制通道的行协议：每行一个 UTF-8 JSON。
// 这里只做编码和解析，不碰 socket。

/// 发给 bridge 的控制命令。
public enum CtlCommand: Equatable, Sendable {
    case subscribe
    case answer(id: String, choice: AskChoice)
    case refresh
    case setDnd(Bool)
    case setVol(Int)
    case reload
    /// 让机器人扫描附近的 Wi-Fi。
    case wifiScan
    /// 把 Wi-Fi 名称和密码经 USB 发给机器人。
    case wifi(ssid: String, pass: String)
    /// 清除机器人存的 Wi-Fi 设置。
    case wifiClear
    /// 应答配对请求。
    case pair(id: String, allow: Bool)
    /// 让机器人无线升级到这个固件文件（绝对路径，bridge 来读）。
    case ota(path: String)

    public var op: String {
        switch self {
        case .subscribe: return "subscribe"
        case .answer: return "answer"
        case .refresh: return "refresh"
        case .setDnd, .setVol: return "set"
        case .reload: return "reload"
        case .wifiScan: return "wifi-scan"
        case .wifi: return "wifi"
        case .wifiClear: return "wifi-clear"
        case .pair: return "pair"
        case .ota: return "ota"
        }
    }

    /// 一行 JSON，不带换行。
    public func encoded() -> String {
        var obj: [String: Any] = ["kind": "ctl", "op": op]
        switch self {
        case .answer(let id, let choice):
            obj["id"] = id
            obj["choice"] = choice.rawValue
        case .setDnd(let on):
            obj["key"] = "dnd"
            obj["value"] = on
        case .setVol(let v):
            obj["key"] = "vol"
            obj["value"] = min(5, max(0, v))
        case .wifi(let ssid, let pass):
            obj["ssid"] = ssid
            obj["pass"] = pass
        case .pair(let id, let allow):
            obj["id"] = id
            obj["allow"] = allow
        case .ota(let path):
            obj["path"] = path
        case .subscribe, .refresh, .reload, .wifiScan, .wifiClear:
            break
        }
        // 这些对象一定能序列化；sortedKeys 让输出稳定，方便测试。
        let data = (try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8)
        return String(decoding: data, as: UTF8.self)
    }
}

// 命令里可能带 Wi-Fi 密码：万一被 print 或插进字符串，只给出不含密码的样子。
extension CtlCommand: CustomStringConvertible, CustomDebugStringConvertible {
    public var description: String {
        switch self {
        case .wifi(let ssid, _): return "wifi(ssid: \(ssid), pass: <隐去>)"
        case .answer(let id, let choice): return "answer(\(id), \(choice.rawValue))"
        case .pair(let id, let allow): return "pair(\(id), \(allow))"
        case .ota(let path): return "ota(\(path))"
        case .setDnd(let on): return "set(dnd, \(on))"
        case .setVol(let v): return "set(vol, \(v))"
        case .subscribe, .refresh, .reload, .wifiScan, .wifiClear: return op
        }
    }

    public var debugDescription: String { description }
}

/// bridge 发来的一行。
public enum BridgeMessage: Equatable, Sendable {
    case state(BridgeState)
    /// restart：reload 之后要重启 bridge 才生效的配置键（其他命令为空）。
    case ok(op: String?, restart: [String])
    case err(op: String?, msg: String)
    /// 认不出的消息（未知的 t），忽略即可。
    case unknown

    /// 解析一行；不是 JSON 对象时返回 nil。
    public static func parse(line: String) -> BridgeMessage? {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let obj = (try? JSONSerialization.jsonObject(with: Data(trimmed.utf8))) as? [String: Any]
        else { return nil }
        switch JSON.string(obj["t"]) {
        case "state": return .state(BridgeState(json: obj))
        case "ok":
            let restart = ((obj["restart"] as? [Any]) ?? []).compactMap { $0 as? String }
            return .ok(op: JSON.string(obj["op"]), restart: restart)
        case "err": return .err(op: JSON.string(obj["op"]), msg: JSON.string(obj["msg"]) ?? "未知错误")
        default: return .unknown
        }
    }
}

/// 宽容取值的小工具：类型不对一律当作没有。
enum JSON {
    static func string(_ v: Any?) -> String? { v as? String }

    static func bool(_ v: Any?) -> Bool? {
        guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
        return n.boolValue
    }

    /// 数字（不把布尔当数字）。
    static func double(_ v: Any?) -> Double? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let d = n.doubleValue
        return d.isFinite ? d : nil
    }

    static func int(_ v: Any?) -> Int? {
        guard let d = double(v), abs(d) < 9e15 else { return nil }
        return Int(d.rounded())
    }

    static func object(_ v: Any?) -> [String: Any]? { v as? [String: Any] }

    /// 数组里不是对象的元素丢掉。
    static func objects(_ v: Any?) -> [[String: Any]] {
        ((v as? [Any]) ?? []).compactMap { $0 as? [String: Any] }
    }
}

extension BridgeState {
    public init(json obj: [String: Any]) {
        self.init()
        if let b = JSON.object(obj["bridge"]) {
            bridge = BridgeInfo(version: JSON.string(b["version"]), pid: JSON.int(b["pid"]), startedAt: JSON.int(b["startedAt"]))
        }
        conns = JSON.objects(obj["conns"]).enumerated().map { i, c in
            RobotConn(
                id: JSON.string(c["id"]) ?? "conn#\(i)",
                kind: JSON.string(c["kind"]) ?? "",
                online: JSON.bool(c["online"]) ?? false,
                fw: JSON.string(c["fw"]),
                bat: JSON.int(c["bat"]).map { min(100, max(0, $0)) },
                pwr: JSON.string(c["pwr"])
            )
        }
        quota = JSON.objects(obj["quota"]).compactMap { q in
            guard let src = JSON.string(q["src"]) else { return nil }
            let wins = JSON.objects(q["win"]).enumerated().map { i, w in
                QuotaWindow(
                    id: JSON.string(w["id"]) ?? "w\(i)",
                    pct: min(100, max(0, JSON.double(w["pct"]) ?? 0)),
                    reset: max(0, JSON.int(w["reset"]) ?? 0)
                )
            }
            return Quota(src: AgentSource(raw: src), windows: wins, stale: JSON.bool(q["stale"]) ?? false, err: JSON.string(q["err"]))
        }
        sessions = JSON.objects(obj["sessions"]).compactMap { s in
            guard let id = JSON.string(s["id"]) else { return nil }
            return AgentSession(
                id: id,
                src: AgentSource(raw: JSON.string(s["src"]) ?? ""),
                name: JSON.string(s["name"]) ?? id,
                state: SessionState(raw: JSON.string(s["state"]) ?? "")
            )
        }
        asks = JSON.objects(obj["asks"]).compactMap { a in
            // 没有 id 的授权没法应答，丢掉。
            guard let id = JSON.string(a["id"]), !id.isEmpty else { return nil }
            // opts 缺失时三个都给；给了就只留认识的，并按固定顺序排。
            let choices: [AskChoice]
            if let opts = a["opts"] as? [Any] {
                let set = Set(opts.compactMap { ($0 as? String).flatMap(AskChoice.init(rawValue:)) })
                choices = AskChoice.allCases.filter(set.contains)
            } else {
                choices = AskChoice.allCases
            }
            return PendingAsk(
                id: id,
                src: AgentSource(raw: JSON.string(a["src"]) ?? ""),
                session: JSON.string(a["session"]),
                tool: JSON.string(a["tool"]) ?? "",
                summary: JSON.string(a["summary"]) ?? "",
                choices: choices,
                expiresAt: max(0, JSON.int(a["expiresAt"]) ?? 0)
            )
        }
        if let v = JSON.object(obj["voice"]) {
            let ms = JSON.object(v["lastMs"]) ?? [:]
            voice = VoiceStatus(
                state: JSON.string(v["state"]) ?? "idle",
                target: JSON.string(v["target"]).map(AgentSource.init(raw:)),
                project: JSON.string(v["project"]),
                lastText: JSON.string(v["lastText"]),
                lastReply: JSON.string(v["lastReply"]),
                lastMs: VoiceTimings(stt: JSON.int(ms["stt"]), first: JSON.int(ms["first"]), total: JSON.int(ms["total"])),
                err: JSON.string(v["err"])
            )
        }
        if let s = JSON.object(obj["settings"]) {
            settings = RobotSettings(
                dnd: JSON.bool(s["dnd"]) ?? false,
                vol: min(5, max(0, JSON.int(s["vol"]) ?? 0)),
                known: JSON.bool(s["known"]) ?? true,
                macApproval: JSON.bool(s["macApproval"]),
                remoteApprove: JSON.bool(s["remoteApprove"])
            )
        }
        if let w = JSON.object(obj["wifi"]) {
            wifi.lan = JSON.bool(w["lan"])
            wifi.mdns = JSON.bool(w["mdns"])
            wifi.scanning = JSON.bool(w["scanning"]) ?? false
            if let r = JSON.object(w["robot"]) {
                wifi.robot = RobotWifi(
                    state: JSON.string(r["state"]) ?? "",
                    ssid: JSON.string(r["ssid"]).flatMap { $0.isEmpty ? nil : $0 },
                    ip: JSON.string(r["ip"]).flatMap { $0.isEmpty ? nil : $0 }
                )
            }
            // nets 为 null 或缺失表示还没扫过；空数组表示扫过但没有。没有名字的和重名的丢掉。
            if w["nets"] is [Any] {
                var seen = Set<String>()
                wifi.nets = JSON.objects(w["nets"]).compactMap { n in
                    guard let ssid = JSON.string(n["ssid"]), !ssid.isEmpty, seen.insert(ssid).inserted else { return nil }
                    return WifiNet(ssid: ssid, rssi: JSON.int(n["rssi"]), lock: JSON.bool(n["lock"]) ?? false)
                }
            }
        }
        pairing = JSON.objects(obj["pairing"]).compactMap { p in
            // 没有 id 的没法应答，丢掉。
            guard let id = JSON.string(p["id"]), !id.isEmpty else { return nil }
            return PairingRequest(
                id: id,
                code: JSON.string(p["code"]) ?? JSON.int(p["code"]).map(String.init) ?? "",
                name: JSON.string(p["name"]) ?? "",
                addr: JSON.string(p["addr"]) ?? "",
                expiresAt: max(0, JSON.int(p["expiresAt"]) ?? 0)
            )
        }
        if let o = JSON.object(obj["ota"]) {
            ota.state = JSON.string(o["state"]) ?? "idle"
            ota.pct = JSON.int(o["pct"]).map { min(100, max(0, $0)) }
            if let l = JSON.object(o["last"]) {
                ota.lastOk = JSON.bool(l["ok"])
                ota.lastWhy = JSON.string(l["why"])
                ota.lastFrom = JSON.string(l["from"])
                ota.lastTo = JSON.string(l["to"])
                ota.lastAt = JSON.int(l["at"])
            }
        }
        if let i = JSON.object(obj["integrations"]) {
            integrations = Integrations(
                claudeHooks: JSON.bool(i["claudeHooks"]),
                codexHooks: JSON.bool(i["codexHooks"]),
                statusline: JSON.bool(i["statusline"])
            )
        }
    }
}

/// 把字节流切成行。单行超过上限时整行丢弃（防止坏数据把内存吃光）。
public struct LineBuffer {
    private var buf = Data()
    private var dropping = false
    public let maxLine: Int

    public init(maxLine: Int = 1 << 20) {
        self.maxLine = maxLine
    }

    public mutating func append(_ data: Data) -> [String] {
        var lines: [String] = []
        for byte in data {
            if byte == 0x0A {
                if !dropping, let s = String(data: buf, encoding: .utf8) {
                    lines.append(s)
                }
                buf.removeAll(keepingCapacity: true)
                dropping = false
            } else if !dropping {
                buf.append(byte)
                if buf.count > maxLine {
                    buf.removeAll(keepingCapacity: true)
                    dropping = true
                }
            }
        }
        return lines
    }
}
