import SwiftUI
import StackChanKit

/// 程序入口。平时直接启动菜单栏程序；带下面两个参数时只生成图片然后退出（build.sh 和检查图标时用）。
@main
enum Entry {
    static func main() {
        let args = ProcessInfo.processInfo.arguments
        do {
            if let i = args.firstIndex(of: "--make-iconset"), i + 1 < args.count {
                try AppIconArt.writeIconset(to: URL(fileURLWithPath: args[i + 1]))
                return
            }
            if let i = args.firstIndex(of: "--status-icon-sheet"), i + 1 < args.count {
                guard let data = AppIconArt.statusIconSheet() else { throw CocoaError(.fileWriteUnknown) }
                try data.write(to: URL(fileURLWithPath: args[i + 1]))
                return
            }
        } catch {
            FileHandle.standardError.write(Data("生成图片失败：\(error.localizedDescription)\n".utf8))
            exit(1)
        }
        StackChanAgentApp.main()
    }
}

/// StackChan Agent 菜单栏程序。只有菜单栏图标和弹出面板，外加一个设置窗口；不显示 Dock 图标（Info.plist 里的 LSUIElement）。
struct StackChanAgentApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var model = AppModel.shared

    var body: some Scene {
        MenuBarExtra {
            PanelView()
                .environmentObject(model)
        } label: {
            MenuBarLabel()
                .environmentObject(model)
        }
        .menuBarExtraStyle(.window)

        Settings {
            SettingsView()
                .environmentObject(model)
        }
    }
}

private struct MenuBarLabel: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        Image(nsImage: StatusIcon.image(for: model.icon))
            .accessibilityLabel(model.iconDescription)
            .onReceive(NotificationCenter.default.publisher(for: UIDebug.openSettings)) { note in
                if let tab = note.object as? SettingsTab { model.settingsTab = tab }
                openSettings()
                NSApp.activate(ignoringOtherApps: true)
            }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        UIDebug.apply()
    }
}

/// 看界面、截图用的开关，平时不设就什么都不做。设了以后每 2 秒把本程序的窗口（编号、类名、位置大小）
/// 写到标准错误，供 `screencapture -l <编号>` 只截本程序的窗口。
/// 环境变量 STACKCHAN_UI_DEBUG，逗号分隔：
/// - `dark` / `light`：强制深色或浅色外观（只影响本程序）。
/// - `preview`：启动后把面板另外显示在一个无边框的小窗口里（不用点菜单栏图标）。
/// - `settings=general|voice|approval|integration`：启动后打开设置窗口的那一页。
/// - `shot=<路径>`：启动 3.5 秒后（可用 STACKCHAN_UI_SHOT_DELAY 改）把本程序自己的窗口画成 PNG 存到这个路径（程序自己画，不需要屏幕录制权限）。
enum UIDebug {
    static let openSettings = Notification.Name("StackChanUIDebugOpenSettings")

    @MainActor
    static func apply() {
        guard let raw = ProcessInfo.processInfo.environment["STACKCHAN_UI_DEBUG"], !raw.isEmpty else { return }
        Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in
            MainActor.assumeIsolated {
                let lines = NSApp.windows.filter(\.isVisible).map {
                    "window \($0.windowNumber) \($0.className) \(Int($0.frame.width))x\(Int($0.frame.height)) at \(Int($0.frame.midX)),\(Int(($0.screen?.frame.maxY ?? 0) - $0.frame.midY))"
                }
                FileHandle.standardError.write(Data((lines.joined(separator: "\n") + "\n--\n").utf8))
            }
        }
        for item in raw.split(separator: ",").map({ $0.trimmingCharacters(in: .whitespaces) }) {
            switch item {
            case "dark":
                NSApp.appearance = NSAppearance(named: .darkAqua)
            case "light":
                NSApp.appearance = NSAppearance(named: .aqua)
            case "preview":
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { showPreview() }
            default:
                if item.hasPrefix("shot=") {
                    let path = String(item.dropFirst("shot=".count))
                    let delay = Double(ProcessInfo.processInfo.environment["STACKCHAN_UI_SHOT_DELAY"] ?? "") ?? 3.5
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { snapshot(to: path) }
                } else if item.hasPrefix("settings") {
                    let name = item.split(separator: "=").dropFirst().first.map(String.init) ?? "general"
                    let tab = SettingsTab(rawValue: name) ?? .general
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
                        NotificationCenter.default.post(name: openSettings, object: tab)
                    }
                }
            }
        }
    }

    /// 把本程序可见的窗口（菜单栏图标除外）各存成一张 PNG；多于一个时文件名后面加序号。
    @MainActor
    private static func snapshot(to path: String) {
        let windows = NSApp.windows.filter { $0.isVisible && !$0.className.contains("StatusBar") }
        for (i, window) in windows.enumerated() {
            guard let content = window.contentView else { continue }
            let view = content.superview ?? content
            guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { continue }
            view.cacheDisplay(in: view.bounds, to: rep)
            let url = URL(fileURLWithPath: i == 0 ? path : path.replacingOccurrences(of: ".png", with: "-\(i + 1).png"))
            try? rep.representation(using: .png, properties: [:])?.write(to: url)
        }
        FileHandle.standardError.write(Data("snapshot \(windows.count) -> \(path)\n".utf8))
    }

    private static var previewWindow: NSWindow?

    /// 把面板放进一个普通的无边框窗口（同样的毛玻璃底和圆角），不用去点菜单栏图标就能看和截图。
    @MainActor
    private static func showPreview() {
        let effect = NSVisualEffectView()
        effect.material = .popover
        effect.state = .active
        effect.blendingMode = .behindWindow
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 13
        effect.layer?.masksToBounds = true
        let host = NSHostingView(rootView: PanelView().environmentObject(AppModel.shared))
        host.frame = effect.bounds
        host.autoresizingMask = [.width, .height]
        effect.addSubview(host)

        let window = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: Theme.panelWidth, height: 400),
            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false
        )
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = true
        window.level = .floating
        window.contentView = effect
        if let screen = NSScreen.main?.visibleFrame {
            window.setFrameTopLeftPoint(NSPoint(x: screen.maxX - Theme.panelWidth - 24, y: screen.maxY - 12))
        }
        window.orderFrontRegardless()
        previewWindow = window
    }
}
