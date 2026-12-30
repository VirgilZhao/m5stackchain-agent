import XCTest
@testable import StackChanKit

final class ClientTests: XCTestCase {
    var home: URL!
    var server: FakeBridgeServer!

    override func setUpWithError() throws {
        home = try makeTempHome()
        server = FakeBridgeServer(path: AgentPaths(home: home).socket.path)
    }

    override func tearDown() {
        server.stop()
        try? FileManager.default.removeItem(at: home)
    }

    func makeClient(conn: Collector<Bool>, msgs: Collector<BridgeMessage>) -> BridgeClient {
        BridgeClient(socketPath: server.path, reconnectInterval: 0.2,
                     onConnection: { conn.add($0) }, onMessage: { msgs.add($0) })
    }

    /// 连上 → 订阅 → 收快照 → 发 answer → 收 ok。
    func testSubscribeSnapshotAndAnswer() throws {
        server.responder = { line in
            if line.contains(#""op":"subscribe""#) { return [ProtocolTests.fullSnapshot] }
            if line.contains(#""op":"answer""#) { return [#"{"t":"ok","op":"answer"}"#] }
            return [#"{"t":"err","op":"?","msg":"不认识"}"#]
        }
        try server.start()
        let conn = Collector<Bool>(), msgs = Collector<BridgeMessage>()
        let client = makeClient(conn: conn, msgs: msgs)
        client.start()
        defer { client.stop() }

        XCTAssertTrue(waitUntil { msgs.all.count >= 1 })
        XCTAssertEqual(conn.all, [true])
        guard case .state(let s) = msgs.all[0] else { return XCTFail("第一条应是快照") }
        XCTAssertEqual(s.asks.first?.id, "q7")
        XCTAssertEqual(server.lines, [#"{"kind":"ctl","op":"subscribe"}"#])

        XCTAssertTrue(client.send(.answer(id: "q7", choice: .allow)))
        XCTAssertTrue(waitUntil { msgs.all.count >= 2 })
        XCTAssertEqual(msgs.all[1], .ok(op: "answer", restart: []))
        XCTAssertEqual(server.lines.last, #"{"choice":"allow","id":"q7","kind":"ctl","op":"answer"}"#)

        // 之后的状态变化继续推过来。
        server.push(#"{"t":"state","asks":[]}"#)
        XCTAssertTrue(waitUntil { msgs.all.count >= 3 })
        guard case .state(let s2) = msgs.all[2] else { return XCTFail("应是快照") }
        XCTAssertTrue(s2.asks.isEmpty)
    }

    /// bridge 没起来时不报连上；起来后自动连上；掐断后报断开并重连、重新订阅。
    func testReconnect() throws {
        let conn = Collector<Bool>(), msgs = Collector<BridgeMessage>()
        let client = makeClient(conn: conn, msgs: msgs)
        client.start()
        defer { client.stop() }

        Thread.sleep(forTimeInterval: 0.5)
        XCTAssertEqual(conn.all, [])
        XCTAssertFalse(client.isConnected)
        XCTAssertFalse(client.send(.refresh))

        let responder: @Sendable (String) -> [String] = { $0.contains("subscribe") ? [#"{"t":"state","settings":{"vol":2}}"#] : [] }
        server.responder = responder
        try server.start()
        XCTAssertTrue(waitUntil { conn.all == [true] && msgs.all.count == 1 })

        server.stop()
        XCTAssertTrue(waitUntil { conn.all == [true, false] })
        XCTAssertFalse(client.isConnected)

        let server2 = FakeBridgeServer(path: server.path)
        server2.responder = responder
        try server2.start()
        defer { server2.stop() }
        XCTAssertTrue(waitUntil { conn.all == [true, false, true] && msgs.all.count == 2 })
        XCTAssertEqual(server2.lines, [#"{"kind":"ctl","op":"subscribe"}"#])
    }

    /// stop 之后不再重连。
    func testStopDisconnectsAndStays() throws {
        try server.start()
        let conn = Collector<Bool>(), msgs = Collector<BridgeMessage>()
        let client = makeClient(conn: conn, msgs: msgs)
        client.start()
        XCTAssertTrue(waitUntil { conn.all == [true] })
        client.stop()
        XCTAssertTrue(waitUntil { conn.all == [true, false] && self.server.clientCount == 0 })
        Thread.sleep(forTimeInterval: 0.6)
        XCTAssertEqual(conn.all, [true, false])
        XCTAssertEqual(server.clientCount, 0)
    }

    /// 坏行和半行都不影响后面的消息。
    func testGarbageLinesAreSkipped() throws {
        server.responder = { _ in ["garbage", "", #"{"t":"sta"#] }
        try server.start()
        let conn = Collector<Bool>(), msgs = Collector<BridgeMessage>()
        let client = makeClient(conn: conn, msgs: msgs)
        client.start()
        defer { client.stop() }
        XCTAssertTrue(waitUntil { conn.all == [true] })
        Thread.sleep(forTimeInterval: 0.2)
        XCTAssertEqual(msgs.all, [])
        server.push(#"{"t":"state","settings":{"dnd":true}}"#)
        XCTAssertTrue(waitUntil { msgs.all.count == 1 })
        guard case .state(let s) = msgs.all[0] else { return XCTFail() }
        XCTAssertTrue(s.settings.dnd)
    }

    func testPathTooLongFailsCleanly() {
        XCTAssertEqual(BridgeClient.connectUnix(path: "/tmp/" + String(repeating: "x", count: 200)), -1)
    }
}
