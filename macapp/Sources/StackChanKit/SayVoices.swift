import Foundation

/// `say -v '?'` 列出的一个语音。bridge 的合成用的就是 say，所以设置里的可选项从这里来。
public struct SayVoice: Identifiable, Hashable, Sendable {
    public var name: String
    public var locale: String
    public var id: String { name }

    public init(name: String, locale: String) {
        self.name = name
        self.locale = locale
    }

    /// 解析 `say -v '?'` 的输出。每行形如 `Tingting            zh_CN    # 你好…`，
    /// 名字里可能有空格和括号（`Eddy (Chinese (China mainland)) zh_CN    # …`）。
    /// 结果中文在前，其次英文，其余按地区排。
    public static func parse(_ text: String) -> [SayVoice] {
        var out: [SayVoice] = []
        var seen = Set<String>()
        for line in text.split(separator: "\n") {
            let head = line.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? String(line)
            let trimmed = head.trimmingCharacters(in: .whitespaces)
            guard let gap = trimmed.range(of: " ", options: .backwards) else { continue }
            let locale = String(trimmed[gap.upperBound...])
            let name = trimmed[..<gap.lowerBound].trimmingCharacters(in: .whitespaces)
            guard !name.isEmpty, locale.contains("_"), seen.insert(name).inserted else { continue }
            out.append(SayVoice(name: name, locale: locale))
        }
        func rank(_ v: SayVoice) -> Int { v.locale.hasPrefix("zh") ? 0 : v.locale.hasPrefix("en") ? 1 : 2 }
        return out.sorted { (rank($0), $0.locale, $0.name) < (rank($1), $1.locale, $1.name) }
    }
}
