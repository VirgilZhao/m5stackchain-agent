import AppKit
import StackChanKit

/// 菜单栏图标：一张小机器人脸，模板图（只有黑和透明，由系统按菜单栏深浅着色）。
/// 没有颜色可用，四种状态靠形状区分：
/// - 在线：实心脸，眼睛和嘴镂空。
/// - 机器人不在线：空心脸，闭着眼。
/// - bridge 没在运行：空心脸，一道斜杠划过。
/// - 有待处理的授权：实心脸，右上角多一个圆点。
enum StatusIcon {
    private static var cache: [String: NSImage] = [:]
    static let size = NSSize(width: 22, height: 18)

    static func image(for status: IconStatus) -> NSImage {
        let key = "\(status.tone)-\(status.badge)"
        if let img = cache[key] { return img }
        let img = NSImage(size: size, flipped: false) { _ in
            draw(status)
            return true
        }
        img.isTemplate = true
        cache[key] = img
        return img
    }

    /// 在当前图形上下文里画（原点在左下，画布 22×18）。只用黑色和透明。
    static func draw(_ status: IconStatus) {
        guard let ctx = NSGraphicsContext.current else { return }
        NSColor.black.set()
        // 有圆点时脸往左让一点，圆点才不会压住右眼。
        let dx: CGFloat = status.badge ? -2 : 0
        let face = NSRect(x: 3 + dx, y: 2.5, width: 16, height: 13)

        switch status.tone {
        case .green:
            NSBezierPath(roundedRect: face, xRadius: 4, yRadius: 4).fill()
            ctx.compositingOperation = .clear
            NSBezierPath(ovalIn: NSRect(x: 6.5 + dx, y: 8.6, width: 3, height: 3)).fill()
            NSBezierPath(ovalIn: NSRect(x: 12.5 + dx, y: 8.6, width: 3, height: 3)).fill()
            NSBezierPath(roundedRect: NSRect(x: 9 + dx, y: 5.1, width: 4, height: 1.5), xRadius: 0.75, yRadius: 0.75).fill()
            ctx.compositingOperation = .sourceOver

        case .gray:
            outline(face)
            // 闭着的眼睛：两道向下弯的弧。
            for cx in [8.0, 14.0] {
                let eye = NSBezierPath()
                eye.move(to: NSPoint(x: cx - 1.6, y: 10))
                eye.curve(to: NSPoint(x: cx + 1.6, y: 10),
                          controlPoint1: NSPoint(x: cx - 0.8, y: 8.4),
                          controlPoint2: NSPoint(x: cx + 0.8, y: 8.4))
                eye.lineWidth = 1.3
                eye.lineCapStyle = .round
                eye.stroke()
            }

        case .red:
            outline(face)
            NSBezierPath(ovalIn: NSRect(x: 6.7, y: 8.6, width: 2.6, height: 2.6)).fill()
            NSBezierPath(ovalIn: NSRect(x: 12.7, y: 8.6, width: 2.6, height: 2.6)).fill()
            // 斜杠：先擦出一道空隙，再画线，和系统的 .slash 符号一个做法。
            let slash = NSBezierPath()
            slash.move(to: NSPoint(x: 3.2, y: 16.6))
            slash.line(to: NSPoint(x: 18.8, y: 1.4))
            slash.lineCapStyle = .round
            ctx.compositingOperation = .clear
            slash.lineWidth = 4.2
            slash.stroke()
            ctx.compositingOperation = .sourceOver
            slash.lineWidth = 1.5
            slash.stroke()
        }

        if status.badge {
            let dot = NSRect(x: 15, y: 11.2, width: 6.8, height: 6.8)
            // 先擦出一圈空隙，圆点才不会和脸糊在一起。
            ctx.compositingOperation = .clear
            NSBezierPath(ovalIn: dot.insetBy(dx: -1.4, dy: -1.4)).fill()
            ctx.compositingOperation = .sourceOver
            NSBezierPath(ovalIn: dot).fill()
        }
    }

    private static func outline(_ face: NSRect) {
        let path = NSBezierPath(roundedRect: face.insetBy(dx: 0.7, dy: 0.7), xRadius: 3.4, yRadius: 3.4)
        path.lineWidth = 1.4
        path.stroke()
    }
}
