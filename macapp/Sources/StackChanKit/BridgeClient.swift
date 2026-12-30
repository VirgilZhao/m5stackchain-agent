import Foundation

/// 连 bridge 的 Unix socket：连上就订阅，逐行读消息；断了每隔 reconnectInterval 秒重连。
/// 回调在内部线程上触发，使用方自己切回主线程。
public final class BridgeClient: @unchecked Sendable {
    public typealias ConnectionHandler = @Sendable (Bool) -> Void
    public typealias MessageHandler = @Sendable (BridgeMessage) -> Void

    private let socketPath: String
    private let reconnectInterval: TimeInterval
    private let onConnection: ConnectionHandler
    private let onMessage: MessageHandler

    private let lock = NSLock()
    private var fd: Int32 = -1
    private var running = false
    private let wake = DispatchSemaphore(value: 0)

    public init(socketPath: String,
                reconnectInterval: TimeInterval = 2,
                onConnection: @escaping ConnectionHandler,
                onMessage: @escaping MessageHandler) {
        self.socketPath = socketPath
        self.reconnectInterval = reconnectInterval
        self.onConnection = onConnection
        self.onMessage = onMessage
    }

    deinit { stop() }

    public func start() {
        lock.lock()
        let already = running
        running = true
        lock.unlock()
        guard !already else { return }
        let thread = Thread { [weak self] in self?.run() }
        thread.name = "stackchan.bridge-client"
        thread.start()
    }

    public func stop() {
        lock.lock()
        running = false
        if fd >= 0 { shutdown(fd, SHUT_RDWR) }
        lock.unlock()
        wake.signal()
    }

    /// 在订阅连接上发一条命令。没连上时返回 false。
    @discardableResult
    public func send(_ command: CtlCommand) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard fd >= 0 else { return false }
        return Self.writeLine(fd, command.encoded())
    }

    public var isConnected: Bool {
        lock.lock()
        defer { lock.unlock() }
        return fd >= 0
    }

    // MARK: - 内部

    private var isRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return running
    }

    private func run() {
        while isRunning {
            let s = Self.connectUnix(path: socketPath)
            if s < 0 {
                _ = wake.wait(timeout: .now() + reconnectInterval)
                continue
            }
            lock.lock()
            let stillRunning = running
            if stillRunning { fd = s }
            lock.unlock()
            guard stillRunning else {
                close(s)
                break
            }

            if Self.writeLine(s, CtlCommand.subscribe.encoded()) {
                onConnection(true)
                readLoop(s)
                onConnection(false)
            }

            lock.lock()
            fd = -1
            close(s)
            lock.unlock()

            if isRunning { _ = wake.wait(timeout: .now() + reconnectInterval) }
        }
    }

    private func readLoop(_ s: Int32) {
        var lines = LineBuffer()
        var chunk = [UInt8](repeating: 0, count: 16 * 1024)
        while true {
            let n = chunk.withUnsafeMutableBytes { read(s, $0.baseAddress, $0.count) }
            if n > 0 {
                for line in lines.append(Data(chunk[0..<n])) {
                    if let msg = BridgeMessage.parse(line: line) { onMessage(msg) }
                }
            } else if n == 0 {
                return
            } else if errno != EINTR {
                return
            }
        }
    }

    /// 连接 Unix socket，失败返回 -1。路径超过 sun_path 长度也算失败。
    static func connectUnix(path: String) -> Int32 {
        var addr = sockaddr_un()
        let bytes = Array(path.utf8)
        let capacity = MemoryLayout.size(ofValue: addr.sun_path)
        guard bytes.count < capacity else { return -1 }
        let s = socket(AF_UNIX, SOCK_STREAM, 0)
        guard s >= 0 else { return -1 }
        var one: Int32 = 1
        setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        addr.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            raw.copyBytes(from: bytes)
        }
        let len = socklen_t(MemoryLayout<sockaddr_un>.size)
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(s, $0, len) }
        }
        if rc != 0 {
            close(s)
            return -1
        }
        return s
    }

    static func writeLine(_ s: Int32, _ line: String) -> Bool {
        let data = Array((line + "\n").utf8)
        var off = 0
        while off < data.count {
            let n = data[off...].withUnsafeBytes { write(s, $0.baseAddress, $0.count) }
            if n > 0 {
                off += n
            } else if n < 0 && errno == EINTR {
                continue
            } else {
                return false
            }
        }
        return true
    }
}
