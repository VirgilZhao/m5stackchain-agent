import SwiftUI
import StackChanKit

/// 面板和设置窗口共用的尺寸、颜色和小部件。
enum Theme {
    static let panelWidth: CGFloat = 344
    static let outerPadding: CGFloat = 12
    static let cardSpacing: CGFloat = 8
    static let cardPadding: CGFloat = 11
    static let cardRadius: CGFloat = 11

    /// 额度进度条的颜色：低于 60% 绿，60–85% 黄，高于 85% 红。
    static func color(_ level: QuotaLevel) -> Color {
        switch level {
        case .ok: return Color(nsColor: .systemGreen)
        case .warn: return Color(nsColor: .systemYellow)
        case .critical: return Color(nsColor: .systemRed)
        }
    }

    static func color(_ state: SessionState) -> Color {
        switch state {
        case .working: return Color(nsColor: .systemBlue)
        case .input: return Color(nsColor: .systemYellow)
        case .ask: return Color(nsColor: .systemOrange)
        case .done: return Color(nsColor: .systemGreen)
        case .idle, .other: return Color(nsColor: .systemGray)
        }
    }

    /// 授权卡片的强调色。
    static let ask = Color(nsColor: .systemOrange)
    /// 配对卡片的强调色，和授权的橙色拉开。
    static let pairing = Color(nsColor: .systemTeal)
}

// MARK: - 卡片

/// 一块分组：浅浅的底色加一圈细边，像控制中心里的模块。
struct Card<Content: View>: View {
    var padding: CGFloat = Theme.cardPadding
    @ViewBuilder var content: Content

    var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                    .fill(Color.primary.opacity(0.055))
            }
            .overlay {
                RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                    .strokeBorder(Color.primary.opacity(0.07), lineWidth: 0.5)
            }
    }
}

/// 卡片里的小标题：左边标题，右边可放按钮或状态。
struct CardHeader<Trailing: View>: View {
    let title: String
    let symbol: String
    @ViewBuilder var trailing: Trailing

    init(_ title: String, symbol: String, @ViewBuilder trailing: () -> Trailing) {
        self.title = title
        self.symbol = symbol
        self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: symbol)
                .font(.system(size: 10, weight: .semibold))
                .frame(width: 13)
            Text(title)
                .font(.system(size: 11, weight: .semibold))
            Spacer(minLength: 4)
            trailing
        }
        .foregroundStyle(.secondary)
        .frame(height: 16)
    }
}

extension CardHeader where Trailing == EmptyView {
    init(_ title: String, symbol: String) {
        self.init(title, symbol: symbol) { EmptyView() }
    }
}

// MARK: - 小部件

/// 一粒带底色的小标签。
struct Pill: View {
    let text: String
    var symbol: String?
    var color: Color = .secondary
    @Environment(\.colorScheme) private var scheme

    /// 浅色底上彩色小字发虚，压深一点才看得清。
    private var ink: Color {
        scheme == .dark || color == .secondary ? color : color.mix(with: .black, by: 0.32)
    }

    var body: some View {
        HStack(spacing: 3) {
            if let symbol {
                Image(systemName: symbol)
                    .font(.system(size: 9, weight: .semibold))
            }
            Text(text)
                .font(.system(size: 10.5, weight: .medium))
                .lineLimit(1)
        }
        .foregroundStyle(ink)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(color.opacity(0.14), in: Capsule())
    }
}

/// 状态色点；pulsing 时外面有一圈缓慢呼吸的光晕。
struct StatusDot: View {
    let color: Color
    var pulsing = false
    var size: CGFloat = 7
    @State private var phase = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
            .background {
                if pulsing {
                    Circle()
                        .fill(color.opacity(0.35))
                        .scaleEffect(phase ? 2.1 : 1)
                        .opacity(phase ? 0 : 1)
                        .onAppear {
                            withAnimation(.easeOut(duration: 1.4).repeatForever(autoreverses: false)) { phase = true }
                        }
                }
            }
            .frame(width: size + 6, height: size + 6)
    }
}

/// 空状态：一个圆底图标，一行标题，一行说明。
struct EmptyRow: View {
    let symbol: String
    let title: String
    var detail: String?
    var tint: Color = .secondary

    var body: some View {
        HStack(spacing: 9) {
            Image(systemName: symbol)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(tint)
                .frame(width: 26, height: 26)
                .background(tint.opacity(0.13), in: Circle())
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.system(size: 12, weight: .medium))
                if let detail {
                    Text(detail)
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
        }
    }
}

/// 一行可选中、可复制的命令。
struct CommandBox: View {
    let text: String
    @State private var copied = false

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            Text(text)
                .font(.system(size: 11, design: .monospaced))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
                copied = true
                Task {
                    try? await Task.sleep(for: .seconds(1.5))
                    copied = false
                }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(copied ? Color.green : Color.secondary)
                    .frame(width: 16, height: 14)
            }
            .buttonStyle(.plain)
            .help("复制")
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
        }
    }
}

// MARK: - 按钮样式

/// 面板里的按钮。prominent：实心强调色；normal：浅底；destructive：浅底红字。
struct PanelButtonStyle: ButtonStyle {
    enum Kind { case prominent, normal, destructive }
    var kind: Kind = .normal
    var height: CGFloat = 26
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12, weight: kind == .prominent ? .semibold : .medium))
            .lineLimit(1)
            .padding(.horizontal, 10)
            .frame(height: height)
            .foregroundStyle(foreground)
            .background(background(pressed: configuration.isPressed), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            .opacity(enabled ? 1 : 0.45)
    }

    private var foreground: Color {
        switch kind {
        case .prominent: return .white
        case .normal: return .primary
        case .destructive: return Color(nsColor: .systemRed)
        }
    }

    private func background(pressed: Bool) -> Color {
        switch kind {
        case .prominent: return Color.accentColor.opacity(pressed ? 0.75 : 1)
        case .normal, .destructive: return Color.primary.opacity(pressed ? 0.18 : 0.1)
        }
    }
}

/// 底栏和标题栏里的无边框按钮：悬停时出现浅底。
struct HoverButtonStyle: ButtonStyle {
    @State private var hovering = false
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 7)
            .frame(minWidth: 26, minHeight: 24)
            .background(
                Color.primary.opacity(configuration.isPressed ? 0.16 : hovering && enabled ? 0.09 : 0),
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .contentShape(Rectangle())
            .opacity(enabled ? 1 : 0.4)
            .onHover { hovering = $0 }
    }
}
