import Foundation

/// 测试用的假 bridge：在临时目录里起一个 Unix socket，记下收到的每一行，可以随时往客户端推一行或掐断连接。
final class FakeBridgeServer: @unchecked Sendable {
    let path: String
    private var listenFD: Int32 = -1
    private let lock = NSLock()
    private var clients: [Int32] = []
    private var received: [String] = []
    private var _responder: (@Sendable (String) -> [String])?
    /// 收到一行后的自动应答（返回要回给这个客户端的若干行）。
    var responder: (@Sendable (String) -> [String])? {
        get { lock.lock(); defer { lock.unlock() }; return _responder }
        set { lock.lock(); _responder = newValue; lock.unlock() }
    }

    init(path: String) {
        self.path = path
    }

    func start() throws {
        unlink(path)
        let s = socket(AF_UNIX, SOCK_STREAM, 0)
        guard s >= 0 else { throw POSIXError(.EIO) }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        precondition(bytes.count < MemoryLayout.size(ofValue: addr.sun_path), "socket 路径太长")
        withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: bytes) }
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(s, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard rc == 0, listen(s, 8) == 0 else {
            close(s)
            throw POSIXError(.EADDRINUSE)
        }
        lock.lock()
        listenFD = s
        lock.unlock()
        Thread { [self] in acceptLoop(s) }.start()
    }

    /// 停止监听并断开所有客户端（模拟 bridge 退出）。
    func stop() {
        lock.lock()
        let l = listenFD
        listenFD = -1
        let cs = clients
        clients = []
        lock.unlock()
        // 先删路径，保证之后的 connect 立刻失败。
        unlink(path)
        if l >= 0 { shutdown(l, SHUT_RDWR); close(l) }
        for c in cs { shutdown(c, SHUT_RDWR) }
    }

    func push(_ line: String) {
        lock.lock()
        let cs = clients
        lock.unlock()
        for c in cs { Self.write(c, line) }
    }

    var lines: [String] {
        lock.lock()
        defer { lock.unlock() }
        return received
    }

    var clientCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return clients.count
    }

    private func acceptLoop(_ s: Int32) {
        while true {
            let c = accept(s, nil, nil)
            if c < 0 { return }
            var one: Int32 = 1
            setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            lock.lock()
            let open = listenFD >= 0
            if open { clients.append(c) }
            lock.unlock()
            guard open else { close(c); return }
            Thread { [self] in readLoop(c) }.start()
        }
    }

    private func readLoop(_ c: Int32) {
        var pending = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        while true {
            let n = chunk.withUnsafeMutableBytes { read(c, $0.baseAddress, $0.count) }
            if n <= 0 { break }
            pending.append(contentsOf: chunk[0..<n])
            while let nl = pending.firstIndex(of: 0x0A) {
                let line = String(decoding: pending[pending.startIndex..<nl], as: UTF8.self)
                pending.removeSubrange(pending.startIndex...nl)
                lock.lock()
                received.append(line)
                let r = _responder
                lock.unlock()
                for reply in r?(line) ?? [] { Self.write(c, reply) }
            }
        }
        lock.lock()
        clients.removeAll { $0 == c }
        lock.unlock()
        close(c)
    }

    private static func write(_ fd: Int32, _ line: String) {
        let data = Array((line + "\n").utf8)
        var off = 0
        while off < data.count {
            let n = data[off...].withUnsafeBytes { Foundation.write(fd, $0.baseAddress, $0.count) }
            if n <= 0 { return }
            off += n
        }
    }
}

/// 线程安全的小盒子，收集回调里的值。
final class Collector<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []
    func add(_ x: T) { lock.lock(); items.append(x); lock.unlock() }
    var all: [T] { lock.lock(); defer { lock.unlock() }; return items }
}

/// 轮询等条件成立。
func waitUntil(timeout: TimeInterval = 5, _ cond: () -> Bool) -> Bool {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
        if cond() { return true }
        Thread.sleep(forTimeInterval: 0.02)
    }
    return cond()
}

/// 路径够短的临时目录（Unix socket 路径上限约 104 字节）。
func makeTempHome() throws -> URL {
    let base = URL(fileURLWithPath: "/private/tmp", isDirectory: true)
    let dir = base.appendingPathComponent("sckit-\(UInt32.random(in: 0...UInt32.max))", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
}
