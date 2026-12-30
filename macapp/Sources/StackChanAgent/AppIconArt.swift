import AppKit
import StackChanKit

/// 应用图标和图标预览图，全部用代码画，不带任何图片素材。
/// build.sh 用 `StackChanAgent --make-iconset <目录>` 生成 .iconset，再交给 iconutil 打成 .icns。
enum AppIconArt {
    /// 画一张 size×size 的应用图标（原点在左下）。
    static func draw(in ctx: CGContext, size: CGFloat) {
        let s = size / 1024
        ctx.saveGState()
        ctx.scaleBy(x: s, y: s)
        let rgb = CGColorSpaceCreateDeviceRGB()

        // 底板：macOS 图标的圆角方块，四周留边，带一点投影。
        let plate = CGRect(x: 100, y: 100, width: 824, height: 824)
        let platePath = CGPath(roundedRect: plate, cornerWidth: 186, cornerHeight: 186, transform: nil)
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 24, color: CGColor(gray: 0, alpha: 0.28))
        ctx.addPath(platePath)
        ctx.setFillColor(CGColor(red: 1, green: 0.62, blue: 0.24, alpha: 1))
        ctx.fillPath()
        ctx.restoreGState()

        ctx.saveGState()
        ctx.addPath(platePath)
        ctx.clip()
        let bg = CGGradient(colorsSpace: rgb, colors: [
            CGColor(red: 1.00, green: 0.80, blue: 0.36, alpha: 1),
            CGColor(red: 0.99, green: 0.52, blue: 0.24, alpha: 1),
        ] as CFArray, locations: [0, 1])!
        ctx.drawLinearGradient(bg, start: CGPoint(x: 512, y: 924), end: CGPoint(x: 512, y: 100), options: [])
        ctx.restoreGState()

        // 两侧的小耳朵（舵机座）。
        ctx.setFillColor(CGColor(gray: 0.82, alpha: 1))
        for x in [206.0, 762.0] {
            ctx.addPath(CGPath(roundedRect: CGRect(x: x, y: 440, width: 56, height: 150), cornerWidth: 22, cornerHeight: 22, transform: nil))
        }
        ctx.fillPath()

        // 白色的机身。
        let body = CGRect(x: 242, y: 282, width: 540, height: 470)
        let bodyPath = CGPath(roundedRect: body, cornerWidth: 112, cornerHeight: 112, transform: nil)
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -14), blur: 30, color: CGColor(red: 0.5, green: 0.2, blue: 0, alpha: 0.35))
        ctx.addPath(bodyPath)
        ctx.setFillColor(CGColor(gray: 1, alpha: 1))
        ctx.fillPath()
        ctx.restoreGState()
        ctx.saveGState()
        ctx.addPath(bodyPath)
        ctx.clip()
        let bodyGrad = CGGradient(colorsSpace: rgb, colors: [
            CGColor(gray: 1, alpha: 1), CGColor(gray: 0.91, alpha: 1),
        ] as CFArray, locations: [0, 1])!
        ctx.drawLinearGradient(bodyGrad, start: CGPoint(x: 512, y: body.maxY), end: CGPoint(x: 512, y: body.minY), options: [])
        ctx.restoreGState()

        // 屏幕。
        let screen = body.insetBy(dx: 52, dy: 52)
        let screenPath = CGPath(roundedRect: screen, cornerWidth: 66, cornerHeight: 66, transform: nil)
        ctx.saveGState()
        ctx.addPath(screenPath)
        ctx.clip()
        let screenGrad = CGGradient(colorsSpace: rgb, colors: [
            CGColor(gray: 0.19, alpha: 1), CGColor(gray: 0.07, alpha: 1),
        ] as CFArray, locations: [0, 1])!
        ctx.drawLinearGradient(screenGrad, start: CGPoint(x: 512, y: screen.maxY), end: CGPoint(x: 512, y: screen.minY), options: [])
        ctx.restoreGState()

        // 眼睛和嘴。
        ctx.setFillColor(CGColor(gray: 1, alpha: 1))
        for cx in [414.0, 610.0] {
            ctx.fillEllipse(in: CGRect(x: cx - 37, y: 500, width: 74, height: 74))
        }
        ctx.setStrokeColor(CGColor(gray: 1, alpha: 1))
        ctx.setLineWidth(24)
        ctx.setLineCap(.round)
        ctx.move(to: CGPoint(x: 462, y: 420))
        ctx.addQuadCurve(to: CGPoint(x: 562, y: 420), control: CGPoint(x: 512, y: 384))
        ctx.strokePath()

        ctx.restoreGState()
    }

    static func png(size: Int) -> Data? {
        guard let ctx = CGContext(
            data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        draw(in: ctx, size: CGFloat(size))
        guard let image = ctx.makeImage() else { return nil }
        return NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
    }

    /// 写出 iconutil 要的那一组 PNG。
    static func writeIconset(to dir: URL) throws {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        for base in [16, 32, 128, 256, 512] {
            for scale in [1, 2] {
                guard let data = png(size: base * scale) else { throw CocoaError(.fileWriteUnknown) }
                let name = "icon_\(base)x\(base)\(scale == 2 ? "@2x" : "").png"
                try data.write(to: dir.appendingPathComponent(name))
            }
        }
    }

    /// 菜单栏图标预览：四种状态各画在浅色和深色菜单栏上，用来检查分不分得清。
    static func statusIconSheet() -> Data? {
        let states: [(String, IconStatus)] = [
            ("在线", IconStatus(tone: .green, badge: false)),
            ("机器人不在线", IconStatus(tone: .gray, badge: false)),
            ("bridge 没在运行", IconStatus(tone: .red, badge: false)),
            ("有待处理的授权", IconStatus(tone: .green, badge: true)),
        ]
        let scale: CGFloat = 4
        let cellW: CGFloat = 110, barH: CGFloat = 24, labelH: CGFloat = 18
        let width = cellW * CGFloat(states.count), height = barH * 2 + labelH
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(width * scale), pixelsHigh: Int(height * scale),
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ) else { return nil }
        rep.size = NSSize(width: width, height: height)
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        guard let gc = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        NSGraphicsContext.current = gc

        NSColor.white.setFill()
        NSRect(x: 0, y: 0, width: width, height: height).fill()
        NSColor(white: 0.90, alpha: 1).setFill()
        NSRect(x: 0, y: barH, width: width, height: barH).fill()
        NSColor(white: 0.13, alpha: 1).setFill()
        NSRect(x: 0, y: 0, width: width, height: barH).fill()

        for (i, (name, status)) in states.enumerated() {
            let x = cellW * CGFloat(i)
            (name as NSString).draw(
                at: NSPoint(x: x + 6, y: barH * 2 + 3),
                withAttributes: [.font: NSFont.systemFont(ofSize: 10), .foregroundColor: NSColor.black]
            )
            for (row, tint) in [(1, NSColor.black), (0, NSColor.white)] {
                let origin = NSPoint(x: x + (cellW - StatusIcon.size.width) / 2, y: barH * CGFloat(row) + (barH - StatusIcon.size.height) / 2)
                // 模板图着色：先在透明图层里画黑的，再用 sourceIn 换成菜单栏的前景色。
                let cg = gc.cgContext
                cg.saveGState()
                cg.translateBy(x: origin.x, y: origin.y)
                cg.beginTransparencyLayer(auxiliaryInfo: nil)
                StatusIcon.draw(status)
                cg.setBlendMode(.sourceIn)
                cg.setFillColor(tint.cgColor)
                cg.fill(CGRect(origin: .zero, size: StatusIcon.size))
                cg.endTransparencyLayer()
                cg.restoreGState()
            }
        }
        gc.flushGraphics()
        return rep.representation(using: .png, properties: [:])
    }
}
