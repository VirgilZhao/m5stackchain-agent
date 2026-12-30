import Foundation

/// 写进 config.json 的值。
public enum ConfigValue: Equatable, Sendable {
    case string(String)
    case int(Int)
    case bool(Bool)
    case null
    /// 把这个键删掉（回到 bridge 的默认值）。
    case remove

    var jsonObject: Any? {
        switch self {
        case .string(let s): return s
        case .int(let i): return i
        case .bool(let b): return b
        case .null: return NSNull()
        case .remove: return nil
        }
    }
}

public struct ConfigEdit: Equatable, Sendable {
    public var path: [String]
    public var value: ConfigValue

    public init(_ path: [String], _ value: ConfigValue) {
        self.path = path
        self.value = value
    }
}

public enum ConfigError: Error, LocalizedError, Equatable {
    case notJSONObject
    case writeFailed(String)

    public var errorDescription: String? {
        switch self {
        case .notJSONObject: return "config.json 不是合法的 JSON 对象，没有改动它。请先手工修好。"
        case .writeFailed(let why): return "写入 config.json 失败：\(why)"
        }
    }
}

/// config.json 的内容。只按路径取值，不认识的键原样留着。
public struct ConfigDocument {
    public private(set) var root: [String: Any]

    public init(root: [String: Any] = [:]) {
        self.root = root
    }

    public func value(_ path: [String]) -> Any? {
        var cur: Any? = root
        for key in path {
            cur = (cur as? [String: Any])?[key]
        }
        return cur
    }

    public func string(_ path: [String]) -> String? { JSON.string(value(path)) }
    public func bool(_ path: [String]) -> Bool? { JSON.bool(value(path)) }
    public func int(_ path: [String]) -> Int? { JSON.int(value(path)) }
    /// 键存在且为 null。
    public func isNull(_ path: [String]) -> Bool { value(path) is NSNull }

    public mutating func apply(_ edit: ConfigEdit) {
        guard !edit.path.isEmpty else { return }
        root = Self.setting(root, edit.path[...], edit.value)
    }

    private static func setting(_ dict: [String: Any], _ path: ArraySlice<String>, _ value: ConfigValue) -> [String: Any] {
        var dict = dict
        let key = path[path.startIndex]
        if path.count == 1 {
            if let v = value.jsonObject { dict[key] = v } else { dict.removeValue(forKey: key) }
            return dict
        }
        // 中间一层不是对象（或不存在）时：删除操作不必建它，写入操作换成对象。
        let child = dict[key] as? [String: Any]
        if child == nil && value == .remove { return dict }
        dict[key] = setting(child ?? [:], path.dropFirst(), value)
        return dict
    }
}

/// 读写 `<agentHome>/config.json`。
public enum ConfigStore {
    /// 文件不存在时返回空文档；存在但不是 JSON 对象时抛错（这时不能写，免得把用户的文件冲掉）。
    public static func load(_ url: URL) throws -> ConfigDocument {
        guard let data = try? Data(contentsOf: url) else {
            if FileManager.default.fileExists(atPath: url.path) {
                throw ConfigError.writeFailed("读不了 \(url.path)")
            }
            return ConfigDocument()
        }
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            throw ConfigError.notJSONObject
        }
        return ConfigDocument(root: obj)
    }

    /// 重新读一遍文件、套上改动、原子写回。
    /// 每次都重读，是因为 bridge 也会写这个文件（比如 statuslineCommand），不能拿设置窗口打开时的旧内容整个盖回去。
    @discardableResult
    public static func update(_ url: URL, edits: [ConfigEdit]) throws -> ConfigDocument {
        var doc = try load(url)
        for e in edits { doc.apply(e) }
        try write(doc, to: url)
        return doc
    }

    static func write(_ doc: ConfigDocument, to url: URL) throws {
        let fm = FileManager.default
        // 是符号链接就写到它指向的文件，不把链接换成普通文件。
        let target = url.resolvingSymlinksInPath()
        let dir = target.deletingLastPathComponent()
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            var data = try JSONSerialization.data(withJSONObject: doc.root, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
            data.append(0x0A)
            // 保留原文件权限；新文件用 0600。
            let mode = (try? fm.attributesOfItem(atPath: target.path)[.posixPermissions] as? NSNumber)?.intValue ?? 0o600
            let tmp = dir.appendingPathComponent(".config.json.tmp-\(ProcessInfo.processInfo.processIdentifier)-\(UInt32.random(in: 0...UInt32.max))")
            guard fm.createFile(atPath: tmp.path, contents: data, attributes: [.posixPermissions: mode]) else {
                throw ConfigError.writeFailed("建不了临时文件")
            }
            // 同目录内 rename，原子替换。
            if rename(tmp.path, target.path) != 0 {
                let why = String(cString: strerror(errno))
                try? fm.removeItem(at: tmp)
                throw ConfigError.writeFailed(why)
            }
        } catch let e as ConfigError {
            throw e
        } catch {
            throw ConfigError.writeFailed(error.localizedDescription)
        }
    }
}
