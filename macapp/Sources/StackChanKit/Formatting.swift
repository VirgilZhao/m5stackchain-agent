import Foundation

/// 面板上用到的文字格式化。
public enum Fmt {
    /// 一段时长的粗略说法：「45 秒」「12 分钟」「3 小时 5 分」「2 天 4 小时」。
    public static func duration(_ seconds: Int) -> String {
        let s = max(0, seconds)
        if s < 60 { return "\(s) 秒" }
        let m = s / 60
        if m < 60 { return "\(m) 分钟" }
        let h = m / 60
        if h < 24 {
            let rm = m % 60
            return rm == 0 ? "\(h) 小时" : "\(h) 小时 \(rm) 分"
        }
        let d = h / 24
        let rh = h % 24
        return rh == 0 ? "\(d) 天" : "\(d) 天 \(rh) 小时"
    }

    /// 额度重置时间：「2 小时 5 分后重置」；未知或已过时返回 nil。
    public static func reset(_ epoch: Int, now: Date = Date()) -> String? {
        guard epoch > 0 else { return nil }
        let left = epoch - Int(now.timeIntervalSince1970)
        guard left > 0 else { return nil }
        return "\(duration(left))后重置"
    }

    /// 毫秒耗时：「600 毫秒」「3.0 秒」。
    public static func millis(_ ms: Int) -> String {
        ms < 1000 ? "\(ms) 毫秒" : String(format: "%.1f 秒", Double(ms) / 1000)
    }

    /// 授权剩余时间：一分钟以上「1:53」，以内「45 秒」。
    public static func countdown(_ seconds: Int) -> String {
        let s = max(0, seconds)
        return s >= 60 ? String(format: "%d:%02d", s / 60, s % 60) : "\(s) 秒"
    }

    public static func percent(_ pct: Double) -> String {
        "\(Int(pct.rounded()))%"
    }
}
