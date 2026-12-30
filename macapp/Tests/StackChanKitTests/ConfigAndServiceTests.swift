import XCTest
@testable import StackChanKit

final class ConfigAndServiceTests: XCTestCase {
    var home: URL!
    var paths: AgentPaths!

    override func setUpWithError() throws {
        home = try makeTempHome()
        paths = AgentPaths(home: home)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: home)
    }

    func readJSON(_ url: URL) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    func testPaths() {
        let d = AgentPaths(environment: [:], userHome: URL(fileURLWithPath: "/Users/x"))
        XCTAssertEqual(d.home.path, "/Users/x/.stackchan-agent")
        XCTAssertEqual(d.socket.path, "/Users/x/.stackchan-agent/bridge.sock")
        XCTAssertEqual(d.config.path, "/Users/x/.stackchan-agent/config.json")
        XCTAssertEqual(d.installInfo.path, "/Users/x/.stackchan-agent/install.json")
        XCTAssertEqual(d.logs.path, "/Users/x/.stackchan-agent/logs")
        let o = AgentPaths(environment: ["STACKCHAN_AGENT_HOME": "/tmp/sc"], userHome: URL(fileURLWithPath: "/Users/x"))
        XCTAssertEqual(o.home.path, "/tmp/sc")
        XCTAssertTrue(o.isOverridden)
        // 空串等于没设。
        XCTAssertEqual(AgentPaths(environment: ["STACKCHAN_AGENT_HOME": ""], userHome: URL(fileURLWithPath: "/Users/x")).home.path, "/Users/x/.stackchan-agent")
    }

    func testUpdatePreservesUnknownKeys() throws {
        let original = """
        {"askTtlSec":30,"mystery":{"keep":[1,2,{"a":null}],"flag":true},"voice":{"lang":"auto","vadMinRms":300,"sayVoice":"Tingting","custom":"x"},"serial":{"path":"/dev/cu.usbmodem2101","baud":115200},"statuslineCommand":"npx foo --bar"}
        """
        try Data(original.utf8).write(to: paths.config)
        chmod(paths.config.path, 0o640)

        try ConfigStore.update(paths.config, edits: [
            ConfigEdit(["askTtlSec"], .int(45)),
            ConfigEdit(["voice", "lang"], .string("zh")),
            ConfigEdit(["voice", "sayVoice"], .null),
            ConfigEdit(["voice", "model"], .string("/m/ggml-small.bin")),
            ConfigEdit(["serial", "path"], .null),
            ConfigEdit(["remoteApprove", "enabled"], .bool(false)),
            ConfigEdit(["voice", "custom2"], .remove),
        ])

        let j = try readJSON(paths.config)
        XCTAssertEqual(j["askTtlSec"] as? Int, 45)
        XCTAssertEqual(j["statuslineCommand"] as? String, "npx foo --bar")
        XCTAssertEqual(j["mystery"] as? NSDictionary, ["keep": [1, 2, ["a": NSNull()]], "flag": true])
        let voice = try XCTUnwrap(j["voice"] as? [String: Any])
        XCTAssertEqual(voice["lang"] as? String, "zh")
        XCTAssertTrue(voice["sayVoice"] is NSNull)
        XCTAssertEqual(voice["vadMinRms"] as? Int, 300)
        XCTAssertEqual(voice["custom"] as? String, "x")
        let serial = try XCTUnwrap(j["serial"] as? [String: Any])
        XCTAssertTrue(serial["path"] is NSNull)
        XCTAssertEqual(serial["baud"] as? Int, 115200)
        XCTAssertEqual((j["remoteApprove"] as? [String: Any])?["enabled"] as? Bool, false)

        // 布尔仍是布尔、整数仍是整数（没被写成 1/0 或 30.0），斜杠不转义。
        let text = try String(contentsOf: paths.config, encoding: .utf8)
        XCTAssertTrue(text.contains(#""flag" : true"#))
        XCTAssertTrue(text.contains(#""enabled" : false"#))
        XCTAssertTrue(text.contains(#""baud" : 115200"#))
        XCTAssertTrue(text.contains(#""/m/ggml-small.bin""#))
        XCTAssertTrue(text.hasSuffix("\n"))

        // 权限保留，目录里没留下临时文件。
        let mode = try XCTUnwrap(FileManager.default.attributesOfItem(atPath: paths.config.path)[.posixPermissions] as? NSNumber)
        XCTAssertEqual(mode.intValue, 0o640)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: home.path), ["config.json"])
    }

    func testUpdateRereadsFileEachTime() throws {
        try Data(#"{"askTtlSec":30}"#.utf8).write(to: paths.config)
        _ = try ConfigStore.load(paths.config)
        // 别的进程（bridge）在这期间加了一个键。
        try Data(#"{"askTtlSec":30,"statuslineCommand":"orig"}"#.utf8).write(to: paths.config)
        try ConfigStore.update(paths.config, edits: [ConfigEdit(["askTtlSec"], .int(60))])
        let j = try readJSON(paths.config)
        XCTAssertEqual(j["statuslineCommand"] as? String, "orig")
        XCTAssertEqual(j["askTtlSec"] as? Int, 60)
    }

    func testMissingFileIsCreatedWith0600() throws {
        let nested = AgentPaths(home: home.appendingPathComponent("sub"))
        XCTAssertNil(try ConfigStore.load(nested.config).value(["askTtlSec"]))
        try ConfigStore.update(nested.config, edits: [ConfigEdit(["voice", "lang"], .string("en"))])
        XCTAssertEqual(try readJSON(nested.config) as NSDictionary, ["voice": ["lang": "en"]])
        let mode = try XCTUnwrap(FileManager.default.attributesOfItem(atPath: nested.config.path)[.posixPermissions] as? NSNumber)
        XCTAssertEqual(mode.intValue, 0o600)
    }

    func testInvalidFileIsNotOverwritten() throws {
        let bad = "{ 这不是 json"
        try Data(bad.utf8).write(to: paths.config)
        XCTAssertThrowsError(try ConfigStore.update(paths.config, edits: [ConfigEdit(["askTtlSec"], .int(1))])) {
            XCTAssertEqual($0 as? ConfigError, .notJSONObject)
        }
        XCTAssertEqual(try String(contentsOf: paths.config, encoding: .utf8), bad)
        try Data("[1]".utf8).write(to: paths.config)
        XCTAssertThrowsError(try ConfigStore.load(paths.config))
    }

    func testSymlinkIsFollowed() throws {
        let real = home.appendingPathComponent("real.json")
        try Data(#"{"a":1}"#.utf8).write(to: real)
        try FileManager.default.createSymbolicLink(at: paths.config, withDestinationURL: real)
        try ConfigStore.update(paths.config, edits: [ConfigEdit(["b"], .int(2))])
        XCTAssertEqual(try readJSON(real) as NSDictionary, ["a": 1, "b": 2])
        XCTAssertNotNil(try? FileManager.default.destinationOfSymbolicLink(atPath: paths.config.path))
    }

    func testDocumentAccessors() {
        var d = ConfigDocument(root: ["a": ["b": true, "n": NSNull(), "i": 3], "s": "x"])
        XCTAssertEqual(d.bool(["a", "b"]), true)
        XCTAssertNil(d.int(["a", "b"]))
        XCTAssertEqual(d.int(["a", "i"]), 3)
        XCTAssertTrue(d.isNull(["a", "n"]))
        XCTAssertFalse(d.isNull(["a", "zzz"]))
        XCTAssertNil(d.string(["s", "deeper"]))
        d.apply(ConfigEdit(["s", "deeper"], .remove))       // 中间不是对象：删除不动它
        XCTAssertEqual(d.string(["s"]), "x")
        d.apply(ConfigEdit(["a", "b"], .remove))
        XCTAssertNil(d.value(["a", "b"]))
        XCTAssertEqual(d.int(["a", "i"]), 3)
    }

    // MARK: - 服务

    func testInstallInfo() throws {
        XCTAssertNil(ServiceManager(paths: paths).installInfo)
        XCTAssertThrowsError(try ServiceManager(paths: paths).run(.status)) {
            XCTAssertEqual($0 as? ServiceError, .notInstalled)
        }
        try Data(#"{"node":"/usr/local/bin/node"}"#.utf8).write(to: paths.installInfo)
        XCTAssertNil(ServiceManager(paths: paths).installInfo)
        try Data("nope".utf8).write(to: paths.installInfo)
        XCTAssertNil(ServiceManager(paths: paths).installInfo)
        try Data(#"{"node":"/n/node","cli":"/b/dist/src/cli.js","extra":1}"#.utf8).write(to: paths.installInfo)
        let info = try XCTUnwrap(ServiceManager(paths: paths).installInfo)
        XCTAssertEqual(info, InstallInfo(node: "/n/node", cli: "/b/dist/src/cli.js"))
        XCTAssertEqual(ServiceManager.arguments(info, .restart), ["/b/dist/src/cli.js", "service", "restart"])
        XCTAssertEqual(ServiceManager.arguments(info, .install), ["/b/dist/src/cli.js", "service", "install"])
    }

    /// 用一个假的 "node"（shell 脚本）确认调用方式、环境变量、输出和退出码。
    func testRunInvokesNodeWithCli() throws {
        let fakeNode = home.appendingPathComponent("fake-node.sh")
        try Data("""
        #!/bin/sh
        echo "args: $*"
        echo "home: $STACKCHAN_AGENT_HOME" >&2
        [ "$3" = "status" ] && exit 3
        exit 0
        """.utf8).write(to: fakeNode)
        chmod(fakeNode.path, 0o755)
        let json = try JSONSerialization.data(withJSONObject: ["node": fakeNode.path, "cli": "/x/cli.js"])
        try json.write(to: paths.installInfo)

        let m = ServiceManager(paths: paths)
        let r = try m.run(.restart)
        XCTAssertTrue(r.ok)
        XCTAssertTrue(r.output.contains("args: /x/cli.js service restart"))
        XCTAssertTrue(r.output.contains("home: \(home.path)"))
        let s = try m.run(.status)
        XCTAssertEqual(s.exitCode, 3)
        XCTAssertFalse(s.ok)
    }

    func testRunReportsLaunchFailure() throws {
        try Data(#"{"node":"/nonexistent/node","cli":"/x/cli.js"}"#.utf8).write(to: paths.installInfo)
        XCTAssertThrowsError(try ServiceManager(paths: paths).run(.status)) {
            guard case .launchFailed? = $0 as? ServiceError else { return XCTFail("应是 launchFailed") }
        }
    }
}
