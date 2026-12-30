import XCTest
@testable import StackChanKit

final class ProtocolTests: XCTestCase {
    static let fullSnapshot = """
    {"t":"state",
     "bridge":{"version":"0.3.0","pid":123,"startedAt":1798460000},
     "conns":[{"id":"serial#1","kind":"serial","online":true,"fw":"0.2.1","bat":90}],
     "quota":[{"src":"claude","win":[{"id":"5h","pct":33,"reset":1798467200},{"id":"7d","pct":18.6,"reset":0}],"stale":false,"err":null},
              {"src":"codex","win":[{"id":"7d","pct":31,"reset":1798800000}],"stale":true,"err":"auth"}],
     "sessions":[{"id":"s1","src":"claude","name":"bridge","state":"working"},{"id":"s2","src":"codex","name":"fw","state":"asking"}],
     "asks":[{"id":"q7","src":"claude","session":"s1","tool":"Bash","summary":"npm run build","opts":["allow","deny","pc"],"expiresAt":1798460030}],
     "voice":{"state":"idle","target":"claude","project":"bridge","lastText":"今天星期几","lastReply":"星期二","lastMs":{"stt":600,"first":3000,"total":5000},"err":null},
     "settings":{"dnd":true,"vol":4,"known":true,"macApproval":true,"remoteApprove":true},
     "integrations":{"claudeHooks":true,"codexHooks":false,"statusline":true}}
    """.replacingOccurrences(of: "\n", with: " ")

    func state(_ line: String) -> BridgeState? {
        if case .state(let s)? = BridgeMessage.parse(line: line) { return s }
        return nil
    }

    func testFullSnapshot() throws {
        let s = try XCTUnwrap(state(Self.fullSnapshot))
        XCTAssertEqual(s.bridge, BridgeInfo(version: "0.3.0", pid: 123, startedAt: 1798460000))
        XCTAssertEqual(s.conns, [RobotConn(id: "serial#1", kind: "serial", online: true, fw: "0.2.1", bat: 90)])
        XCTAssertEqual(s.primaryConn?.transportName, "USB")
        XCTAssertTrue(s.robotOnline)

        XCTAssertEqual(s.quota.count, 2)
        XCTAssertEqual(s.quota[0].src, .claude)
        XCTAssertEqual(s.quota[0].windows.map(\.id), ["5h", "7d"])
        XCTAssertEqual(s.quota[0].windows[0].pct, 33)
        XCTAssertEqual(s.quota[0].windows[1].pct, 18.6)
        XCTAssertEqual(s.quota[0].windows[1].reset, 0)
        XCTAssertNil(s.quota[0].problem)
        XCTAssertEqual(s.quota[1].err, "auth")
        XCTAssertEqual(s.quota[1].problem, "需要重新登录")

        XCTAssertEqual(s.sessions.map(\.state), [.working, .ask])
        XCTAssertEqual(s.asks.count, 1)
        XCTAssertEqual(s.asks[0].tool, "Bash")
        XCTAssertEqual(s.asks[0].summary, "npm run build")
        XCTAssertEqual(s.asks[0].choices, [.allow, .deny, .pc])
        XCTAssertEqual(s.asks[0].expiresAt, 1798460030)

        XCTAssertEqual(s.voice.target, .claude)
        XCTAssertEqual(s.voice.project, "bridge")
        XCTAssertEqual(s.voice.lastText, "今天星期几")
        XCTAssertEqual(s.voice.lastMs, VoiceTimings(stt: 600, first: 3000, total: 5000))
        XCTAssertNil(s.voice.err)
        XCTAssertTrue(s.settings.dnd)
        XCTAssertEqual(s.settings.vol, 4)
        XCTAssertTrue(s.settings.known)
        XCTAssertTrue(s.settings.canApproveOnMac)
        XCTAssertEqual(s.integrations, Integrations(claudeHooks: true, codexHooks: false, statusline: true))
    }

    func testEmptyStateUsesDefaults() throws {
        let s = try XCTUnwrap(state(#"{"t":"state"}"#))
        XCTAssertEqual(s, BridgeState())
        XCTAssertFalse(s.robotOnline)
        XCTAssertNil(s.integrations.claudeHooks)
        XCTAssertFalse(s.voice.hasContent)
        // 没报告开关时不拦按钮，由 bridge 决定是否接受。
        XCTAssertTrue(s.settings.canApproveOnMac)
        XCTAssertTrue(s.settings.known)
    }

    func testSettingsExtras() throws {
        let a = try XCTUnwrap(state(#"{"t":"state","settings":{"dnd":false,"vol":0,"known":false,"macApproval":false,"remoteApprove":true}}"#))
        XCTAssertFalse(a.settings.known)
        XCTAssertFalse(a.settings.canApproveOnMac)
        let b = try XCTUnwrap(state(#"{"t":"state","settings":{"macApproval":true,"remoteApprove":false}}"#))
        XCTAssertFalse(b.settings.canApproveOnMac)
        // 语音没发生过：三项都是 null。
        let c = try XCTUnwrap(state(#"{"t":"state","voice":{"state":"idle","target":"codex","project":null,"lastText":null,"lastReply":null,"lastMs":null,"err":null}}"#))
        XCTAssertFalse(c.voice.hasContent)
        XCTAssertEqual(c.voice.target, .codex)
    }

    func testNullsAndWrongTypesAreTolerated() throws {
        let line = """
        {"t":"state","bridge":null,"conns":[null,7,{"kind":"ws","online":"yes","bat":250,"fw":null}],"quota":[{"win":[]},{"src":"claude","win":[{"pct":"x"},{"id":"5h","pct":140,"reset":-5}],"stale":null}],\
        "sessions":[{"name":"无 id"},{"id":"s9","state":null}],"asks":[{"tool":"Bash"},{"id":"a1","opts":["deny","later",3]},{"id":"a2","opts":null}],\
        "voice":{"lastMs":null,"target":null},"settings":{"dnd":1,"vol":99},"integrations":{"claudeHooks":"true"},"future":{"x":1}}
        """
        let s = try XCTUnwrap(state(line))
        XCTAssertEqual(s.conns.count, 1)
        XCTAssertEqual(s.conns[0].transportName, "Wi-Fi")
        XCTAssertFalse(s.conns[0].online)            // "yes" 不是布尔
        XCTAssertEqual(s.conns[0].bat, 100)          // 夹到 100
        XCTAssertNil(s.conns[0].fw)
        XCTAssertEqual(s.quota.count, 1)             // 没有 src 的丢掉
        XCTAssertEqual(s.quota[0].windows.map(\.pct), [0, 100])
        XCTAssertEqual(s.quota[0].windows[1].reset, 0)
        XCTAssertFalse(s.quota[0].stale)
        XCTAssertEqual(s.sessions.count, 1)
        XCTAssertEqual(s.sessions[0].name, "s9")
        XCTAssertEqual(s.sessions[0].state, .other(""))
        XCTAssertEqual(s.asks.map(\.id), ["a1", "a2"])
        XCTAssertEqual(s.asks[0].choices, [.deny])   // 未知选项丢掉
        XCTAssertEqual(s.asks[1].choices, [.allow, .deny, .pc])
        XCTAssertNil(s.asks[0].remaining())
        XCTAssertNil(s.voice.target)
        XCTAssertTrue(s.voice.lastMs.isEmpty)
        XCTAssertFalse(s.settings.dnd)               // 1 不是布尔
        XCTAssertEqual(s.settings.vol, 5)
        XCTAssertNil(s.integrations.claudeHooks)
    }

    func testUnknownEnumValuesAreKept() throws {
        let s = try XCTUnwrap(state(#"{"t":"state","sessions":[{"id":"a","src":"gemini","state":"compacting"},{"id":"b","src":"claude","state":"waiting"},{"id":"c","src":"codex","state":"ended"},{"id":"d","state":"asking"},{"id":"e","state":"input"},{"id":"f","state":"done"},{"id":"g","state":"idle"}],"voice":{"state":"dreaming"},"conns":[{"id":"x","kind":"ble","online":true}]}"#))
        XCTAssertEqual(s.sessions[0].src, .other("gemini"))
        XCTAssertEqual(s.sessions[0].state, .other("compacting"))
        XCTAssertEqual(s.sessions[0].state.label, "compacting")
        XCTAssertEqual(s.sessions[1].state, .input)
        XCTAssertEqual(s.sessions[2].state, .done)
        XCTAssertEqual(s.sessions[3].state, .ask)
        XCTAssertEqual(s.sessions[4].state, .input)
        XCTAssertEqual(s.sessions[5].state, .done)
        XCTAssertEqual(s.sessions[6].state, .idle)
        XCTAssertEqual(s.voice.stateLabel, "dreaming")
        XCTAssertEqual(s.conns[0].transportName, "ble")
    }

    func testRepliesAndGarbage() {
        XCTAssertEqual(BridgeMessage.parse(line: #"{"t":"ok","op":"answer"}"#), .ok(op: "answer", restart: []))
        XCTAssertEqual(BridgeMessage.parse(line: #"{"t":"ok","op":"reload","applied":["askTtlSec"],"restart":["serial.path",3]}"#), .ok(op: "reload", restart: ["serial.path"]))
        XCTAssertEqual(BridgeMessage.parse(line: #"{"t":"err","op":"set","msg":"vol 超出范围"}"#), .err(op: "set", msg: "vol 超出范围"))
        XCTAssertEqual(BridgeMessage.parse(line: #"{"t":"err"}"#), .err(op: nil, msg: "未知错误"))
        XCTAssertEqual(BridgeMessage.parse(line: #"{"t":"whatever"}"#), .unknown)
        XCTAssertEqual(BridgeMessage.parse(line: #"{"x":1}"#), .unknown)
        XCTAssertNil(BridgeMessage.parse(line: "not json"))
        XCTAssertNil(BridgeMessage.parse(line: "[1,2]"))
        XCTAssertNil(BridgeMessage.parse(line: "   "))
    }

    func decode(_ c: CtlCommand) -> NSDictionary {
        let obj = try! JSONSerialization.jsonObject(with: Data(c.encoded().utf8))
        return obj as! NSDictionary
    }

    func testCommandEncoding() {
        XCTAssertEqual(decode(.subscribe), ["kind": "ctl", "op": "subscribe"])
        XCTAssertEqual(decode(.refresh), ["kind": "ctl", "op": "refresh"])
        XCTAssertEqual(decode(.reload), ["kind": "ctl", "op": "reload"])
        XCTAssertEqual(decode(.answer(id: "q7", choice: .allow)), ["kind": "ctl", "op": "answer", "id": "q7", "choice": "allow"])
        XCTAssertEqual(decode(.answer(id: "q7", choice: .pc)), ["kind": "ctl", "op": "answer", "id": "q7", "choice": "pc"])
        XCTAssertEqual(decode(.setVol(4)), ["kind": "ctl", "op": "set", "key": "vol", "value": 4])
        XCTAssertEqual(decode(.setVol(9)), ["kind": "ctl", "op": "set", "key": "vol", "value": 5])
        // dnd 必须编码成 JSON 布尔，不是 0/1。
        XCTAssertTrue(CtlCommand.setDnd(true).encoded().contains(#""value":true"#))
        XCTAssertTrue(CtlCommand.setDnd(false).encoded().contains(#""value":false"#))
        XCTAssertFalse(CtlCommand.answer(id: "a\nb", choice: .deny).encoded().contains("\n"))
    }

    func testIconStatus() throws {
        let online = try XCTUnwrap(state(Self.fullSnapshot))
        XCTAssertEqual(IconStatus.from(connected: true, state: online), IconStatus(tone: .green, badge: true))
        var offline = online
        offline.conns[0].online = false
        offline.asks = []
        XCTAssertEqual(IconStatus.from(connected: true, state: offline), IconStatus(tone: .gray, badge: false))
        XCTAssertEqual(IconStatus.from(connected: false, state: online), IconStatus(tone: .red, badge: false))
        XCTAssertEqual(IconStatus.from(connected: true, state: nil), IconStatus(tone: .red, badge: false))
    }

    func testWifiAndPairingParsing() throws {
        let s = try XCTUnwrap(state(#"""
        {"t":"state","conns":[{"id":"serial#1","kind":"serial","online":true},{"id":"ws#1","kind":"ws","online":true}],
         "wifi":{"lan":true,"mdns":false,"robot":{"state":"up","ssid":"Home","ip":"192.168.1.37"},
                 "nets":[{"ssid":"Home","rssi":-52,"lock":true},{"ssid":"Cafe","rssi":-80},{"ssid":"Home","rssi":-70},{"rssi":-40},"x",{"ssid":""}],
                 "scanning":true},
         "pairing":[{"id":"p1","code":"4821","name":"stackchan","addr":"192.168.1.37","expiresAt":1798460120},{"code":"0000"},{"id":"p2","code":731}]}
        """#.replacingOccurrences(of: "\n", with: " ")))
        XCTAssertEqual(s.wifi.lan, true)
        XCTAssertEqual(s.wifi.mdns, false)
        XCTAssertTrue(s.wifi.scanning)
        XCTAssertEqual(s.wifi.robot, RobotWifi(state: "up", ssid: "Home", ip: "192.168.1.37"))
        XCTAssertEqual(s.wifi.robot?.stateLabel, "已连接")
        XCTAssertEqual(s.wifi.nets, [WifiNet(ssid: "Home", rssi: -52, lock: true), WifiNet(ssid: "Cafe", rssi: -80, lock: false)])
        XCTAssertEqual(s.wifi.nets?.map(\.bars), [3, 1])
        XCTAssertTrue(s.usbOnline)
        XCTAssertEqual(s.pairing.map(\.id), ["p1", "p2"])
        XCTAssertEqual(s.pairing[0], PairingRequest(id: "p1", code: "4821", name: "stackchan", addr: "192.168.1.37", expiresAt: 1798460120))
        XCTAssertEqual(s.pairing[0].remaining(now: Date(timeIntervalSince1970: 1798460100)), 20)
        XCTAssertEqual(s.pairing[1].code, "731")
        XCTAssertNil(s.pairing[1].remaining())
        // 只有配对请求、没有授权时图标也要有圆点。
        XCTAssertEqual(IconStatus.from(connected: true, state: s), IconStatus(tone: .green, badge: true))

        // 缺失、null、类型不对：都退回默认值。
        let empty = try XCTUnwrap(state(#"{"t":"state","wifi":{"robot":null,"nets":null,"lan":"yes"},"pairing":"no"}"#))
        XCTAssertEqual(empty.wifi, WifiStatus())
        XCTAssertNil(empty.wifi.nets)
        XCTAssertTrue(empty.pairing.isEmpty)
        XCTAssertFalse(empty.usbOnline)
        let none = try XCTUnwrap(state(#"{"t":"state","conns":[{"kind":"ws","online":true},{"kind":"serial","online":false}],"wifi":{"nets":[],"robot":{"state":"weird","ssid":""}}}"#))
        XCTAssertEqual(none.wifi.nets, [])
        XCTAssertEqual(none.wifi.robot, RobotWifi(state: "weird", ssid: nil, ip: nil))
        XCTAssertEqual(none.wifi.robot?.stateLabel, "weird")
        XCTAssertFalse(none.usbOnline)
        XCTAssertTrue(none.robotOnline)
    }

    func testWifiAndPairingCommands() {
        XCTAssertEqual(decode(.wifiScan), ["kind": "ctl", "op": "wifi-scan"])
        XCTAssertEqual(decode(.wifiClear), ["kind": "ctl", "op": "wifi-clear"])
        XCTAssertEqual(decode(.wifi(ssid: "Home 5G", pass: "p\"a ss/1")), ["kind": "ctl", "op": "wifi", "ssid": "Home 5G", "pass": "p\"a ss/1"])
        XCTAssertEqual(decode(.wifi(ssid: "Open", pass: "")), ["kind": "ctl", "op": "wifi", "ssid": "Open", "pass": ""])
        XCTAssertTrue(CtlCommand.pair(id: "p1", allow: true).encoded().contains(#""allow":true"#))
        XCTAssertEqual(decode(.pair(id: "p1", allow: false)), ["kind": "ctl", "op": "pair", "id": "p1", "allow": false])
        // 密码不能出现在命令的文字描述里（防止被顺手打进日志）。
        let cmd = CtlCommand.wifi(ssid: "Home", pass: "s3cret-pass")
        XCTAssertFalse("\(cmd)".contains("s3cret-pass"))
        XCTAssertFalse(String(describing: cmd).contains("s3cret-pass"))
        XCTAssertFalse(String(reflecting: cmd).contains("s3cret-pass"))
    }

    func testQuotaLevelAndCountdown() {
        XCTAssertEqual(QuotaLevel(pct: 0), .ok)
        XCTAssertEqual(QuotaLevel(pct: 59.9), .ok)
        XCTAssertEqual(QuotaLevel(pct: 60), .warn)
        XCTAssertEqual(QuotaLevel(pct: 85), .warn)
        XCTAssertEqual(QuotaLevel(pct: 85.1), .critical)
        XCTAssertEqual(QuotaLevel(pct: 100), .critical)
        XCTAssertEqual(QuotaWindow(id: "5h", pct: 76, reset: 0).level, .warn)
        XCTAssertEqual(Fmt.countdown(113), "1:53")
        XCTAssertEqual(Fmt.countdown(60), "1:00")
        XCTAssertEqual(Fmt.countdown(45), "45 秒")
        XCTAssertEqual(Fmt.countdown(-3), "0 秒")
    }

    func testLineBuffer() {
        var b = LineBuffer(maxLine: 8)
        XCTAssertEqual(b.append(Data("ab".utf8)), [])
        XCTAssertEqual(b.append(Data("c\nde\n\nf".utf8)), ["abc", "de", ""])
        // 超长的一行整行丢掉，之后恢复正常。
        XCTAssertEqual(b.append(Data("0123456789\nok\n".utf8)), ["ok"])
        // 多字节字符被拆在两次读取之间。
        var c = LineBuffer()
        let bytes = Array("你好\n".utf8)
        XCTAssertEqual(c.append(Data(bytes[0..<2])), [])
        XCTAssertEqual(c.append(Data(bytes[2...])), ["你好"])
    }

    func testFormatting() {
        XCTAssertEqual(Fmt.duration(45), "45 秒")
        XCTAssertEqual(Fmt.duration(12 * 60 + 3), "12 分钟")
        XCTAssertEqual(Fmt.duration(3 * 3600 + 5 * 60), "3 小时 5 分")
        XCTAssertEqual(Fmt.duration(2 * 3600), "2 小时")
        XCTAssertEqual(Fmt.duration(2 * 86400 + 4 * 3600), "2 天 4 小时")
        let now = Date(timeIntervalSince1970: 1000)
        XCTAssertEqual(Fmt.reset(1000 + 7500, now: now), "2 小时 5 分后重置")
        XCTAssertNil(Fmt.reset(0, now: now))
        XCTAssertNil(Fmt.reset(900, now: now))
        XCTAssertEqual(Fmt.millis(600), "600 毫秒")
        XCTAssertEqual(Fmt.millis(3000), "3.0 秒")
        XCTAssertEqual(Fmt.percent(18.6), "19%")
        let ask = PendingAsk(id: "a", src: .claude, session: nil, tool: "", summary: "", choices: [], expiresAt: 1012)
        XCTAssertEqual(ask.remaining(now: now), 12)
        XCTAssertEqual(ask.remaining(now: Date(timeIntervalSince1970: 2000)), 0)
    }

    func testSayVoiceParsing() {
        let text = """
        Albert              en_US    # Hello! My name is Albert.
        Eddy (Chinese (China mainland)) zh_CN    # 你好！我叫Eddy。
        Kyoko               ja_JP    # こんにちは! 私の名前はKyokoです。
        Bad News            en_US    # # 号也可能出现在示例里
        Tingting            zh_CN    # 你好，我叫Tingting。
        Tingting            zh_CN    # 重复的丢掉
        这一行不是语音
        """
        let v = SayVoice.parse(text)
        XCTAssertEqual(v.map(\.name), ["Eddy (Chinese (China mainland))", "Tingting", "Albert", "Bad News", "Kyoko"])
        XCTAssertEqual(v.map(\.locale), ["zh_CN", "zh_CN", "en_US", "en_US", "ja_JP"])
        XCTAssertEqual(SayVoice.parse(""), [])
    }
}
