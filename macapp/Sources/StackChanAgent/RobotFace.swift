import SwiftUI

/// 面板头部的小机器人脸：一块深色屏幕，上面两只眼睛一张嘴，和机器人屏幕上的脸是一个样子。
struct RobotFace: View {
    enum Mood {
        /// 在线：睁眼。
        case awake
        /// 机器人不在线：闭眼。
        case asleep
        /// bridge 没在运行：整张脸变淡，眼睛是叉。
        case down
    }

    var mood: Mood
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        Canvas { ctx, size in
            let w = size.width, h = size.height
            let rect = CGRect(origin: .zero, size: size)
            let plate = Path(roundedRect: rect, cornerRadius: w * 0.27, style: .continuous)

            let top = mood == .down ? Color(white: 0.42) : Color(white: 0.20)
            let bottom = mood == .down ? Color(white: 0.34) : Color(white: 0.09)
            ctx.fill(plate, with: .linearGradient(
                Gradient(colors: [top, bottom]),
                startPoint: .zero, endPoint: CGPoint(x: 0, y: h)
            ))
            // 深色模式下屏幕和背景差不多黑，描一圈亮边才看得出轮廓。
            ctx.stroke(
                Path(roundedRect: rect.insetBy(dx: 0.5, dy: 0.5), cornerRadius: w * 0.27 - 0.5, style: .continuous),
                with: .color(.white.opacity(scheme == .dark ? 0.2 : 0.08)), lineWidth: 1
            )

            let ink = Color.white.opacity(mood == .awake ? 1 : mood == .asleep ? 0.75 : 0.85)
            let eyeY = h * 0.43
            let eyeDX = w * 0.19
            let r = w * 0.075
            for cx in [w / 2 - eyeDX, w / 2 + eyeDX] {
                switch mood {
                case .awake:
                    ctx.fill(Path(ellipseIn: CGRect(x: cx - r, y: eyeY - r, width: r * 2, height: r * 2)), with: .color(ink))
                case .asleep:
                    var p = Path()
                    p.move(to: CGPoint(x: cx - r * 1.3, y: eyeY))
                    p.addQuadCurve(to: CGPoint(x: cx + r * 1.3, y: eyeY), control: CGPoint(x: cx, y: eyeY + r * 1.3))
                    ctx.stroke(p, with: .color(ink), style: StrokeStyle(lineWidth: w * 0.05, lineCap: .round))
                case .down:
                    var p = Path()
                    p.move(to: CGPoint(x: cx - r, y: eyeY - r))
                    p.addLine(to: CGPoint(x: cx + r, y: eyeY + r))
                    p.move(to: CGPoint(x: cx + r, y: eyeY - r))
                    p.addLine(to: CGPoint(x: cx - r, y: eyeY + r))
                    ctx.stroke(p, with: .color(ink), style: StrokeStyle(lineWidth: w * 0.05, lineCap: .round))
                }
            }

            // 嘴：在线时微微上翘，其余是一条短横。
            let mouthY = h * 0.66
            let mw = w * (mood == .awake ? 0.11 : 0.08)
            var mouth = Path()
            mouth.move(to: CGPoint(x: w / 2 - mw, y: mouthY))
            if mood == .awake {
                mouth.addQuadCurve(to: CGPoint(x: w / 2 + mw, y: mouthY), control: CGPoint(x: w / 2, y: mouthY + h * 0.07))
            } else {
                mouth.addLine(to: CGPoint(x: w / 2 + mw, y: mouthY))
            }
            ctx.stroke(mouth, with: .color(ink), style: StrokeStyle(lineWidth: w * 0.05, lineCap: .round))
        }
        .accessibilityHidden(true)
    }
}
