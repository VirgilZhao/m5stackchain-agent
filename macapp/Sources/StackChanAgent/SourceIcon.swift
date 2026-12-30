import AppKit
import StackChanKit
import SwiftUI

/// Claude / Codex 的官方图标。
///
/// 直接取本机已安装的官方应用的图标（Claude 桌面版、Codex 桌面版），不把图标文件放进仓库；
/// 找不到对应应用时退回一个带首字母的小圆块，不自己画一个去冒充官方图标。
struct SourceIcon: View {
    let src: AgentSource
    var size: CGFloat = 16

    var body: some View {
        if let image = SourceIconCache.shared.icon(for: src) {
            Image(nsImage: image)
                .resizable()
                .interpolation(.high)
                .frame(width: size, height: size)
                .accessibilityLabel(src.displayName)
        } else {
            Text(String(src.displayName.prefix(1)))
                .font(.system(size: size * 0.62, weight: .bold, design: .rounded))
                .foregroundStyle(.secondary)
                .frame(width: size, height: size)
                .background(Circle().fill(.quaternary))
                .accessibilityLabel(src.displayName)
        }
    }
}

@MainActor
final class SourceIconCache {
    static let shared = SourceIconCache()
    private var cache: [String: NSImage?] = [:]

    /// 每个来源按顺序试这些应用。
    private static let bundleIDs: [String: [String]] = [
        "claude": ["com.anthropic.claudefordesktop"],
        "codex": ["com.openai.codex", "com.openai.chat"],
    ]

    func icon(for src: AgentSource) -> NSImage? {
        let key = src.raw
        if let hit = cache[key] { return hit }
        var found: NSImage?
        for id in Self.bundleIDs[key] ?? [] {
            if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) {
                found = NSWorkspace.shared.icon(forFile: url.path)
                break
            }
        }
        cache[key] = found
        return found
    }
}
