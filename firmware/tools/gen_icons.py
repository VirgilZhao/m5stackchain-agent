#!/usr/bin/env python3
"""从本机已安装的应用里取 Claude 和 Codex 的官方图标，生成固件用的小位图 src/icons.h。

  python3 tools/gen_icons.py [预览.png]

需要 ImageMagick（magick）。来源：
  Claude：/Applications/Claude.app 的菜单栏模板图标（单色星芒），着品牌橙色 #D97757。
  Codex ：/Applications/ChatGPT.app 里的 icon-codex-dark-color.png，去掉深色圆角底板，只留中间的标志。
图标是各自公司的商标，这里只用来标识对应的产品，形状不做改动。
每个图标输出几个尺寸，格式是 RGB565 颜色 + 8 位透明度，绘制时和背景混合。
"""
import os, subprocess, sys, tempfile

SIZES = [16, 20, 24, 40]
CLAUDE = "/Applications/Claude.app/Contents/Resources/TrayIconTemplate@3x.png"
CODEX = "/Applications/ChatGPT.app/Contents/Resources/icon-codex-dark-color.png"
OUT = os.path.join(os.path.dirname(__file__), "..", "src", "icons.h")


def run(*a):
    return subprocess.run(a, check=True, capture_output=True).stdout


def prep(tmp):
    """得到两张带透明度、裁到标志外接框的大图"""
    c = os.path.join(tmp, "claude.png")
    # 模板图标：只用它的 alpha 作形状，填品牌橙
    run("magick", CLAUDE, "-alpha", "extract", "-background", "#D97757", "-alpha", "shape", "-trim", "+repage", c)
    x = os.path.join(tmp, "codex.png")
    # 先裁掉底板的边（边上有一圈高光）。底板很暗、标志很亮：按"最亮通道"做一条平滑的透明度斜坡，把底板抠掉
    run("magick", CODEX, "-gravity", "center", "-crop", "700x700+0+0", "+repage", "(", "+clone", "-alpha", "off", "-channel", "RGB", "-separate", "+channel", "-evaluate-sequence", "max",
        "-level", "30%,48%", ")", "-alpha", "off", "-compose", "CopyOpacity", "-composite", "-trim", "+repage", x)
    return [("claude", c), ("codex", x)]


def rgba(path, n):
    """缩到 n×n（保持比例，居中，四周透明），返回 RGBA 字节"""
    return run("magick", path, "-filter", "Lanczos", "-resize", f"{n}x{n}", "-background", "none", "-gravity", "center",
               "-extent", f"{n}x{n}", "-depth", "8", "rgba:-")


def main():
    with tempfile.TemporaryDirectory() as tmp:
        srcs = prep(tmp)
        h = ["// 由 tools/gen_icons.py 生成，不要手改。", "// Claude 与 Codex 的图标是各自所有者的商标，这里只用来标识对应的产品。", "#pragma once",
             "#include <stdint.h>", "", "struct IconBmp {", "    uint8_t size;", "    const uint16_t* rgb;  // RGB565", "    const uint8_t* a;     // 透明度",
             "};", ""]
        for name, path in srcs:
            for n in SIZES:
                d = rgba(path, n)
                px = [d[i:i + 4] for i in range(0, len(d), 4)]
                rgb = [((p[0] & 0xF8) << 8) | ((p[1] & 0xFC) << 3) | (p[2] >> 3) for p in px]
                al = [p[3] for p in px]
                h.append(f"static const uint16_t ICON_{name.upper()}_{n}_RGB[] = {{" + ",".join(f"0x{v:04X}" for v in rgb) + "};")
                h.append(f"static const uint8_t ICON_{name.upper()}_{n}_A[] = {{" + ",".join(str(v) for v in al) + "};")
        h.append("")
        h.append(f"static const int ICON_SIZES = {len(SIZES)};")
        for name, _ in srcs:
            h.append(f"static const IconBmp ICON_{name.upper()}[] = {{" +
                     ", ".join(f"{{{n}, ICON_{name.upper()}_{n}_RGB, ICON_{name.upper()}_{n}_A}}" for n in SIZES) + "};")
        open(OUT, "w", encoding="utf-8").write("\n".join(h) + "\n")
        print("wrote", os.path.normpath(OUT))
        if len(sys.argv) > 1:  # 预览：各尺寸放大 6 倍贴在深色底上
            parts = []
            for name, path in srcs:
                for n in SIZES:
                    parts += ["(", path, "-filter", "Lanczos", "-resize", f"{n}x{n}", "-background", "none", "-gravity", "center", "-extent",
                              f"{n}x{n}", "-background", "#090B11", "-flatten", "-filter", "point", "-resize", "600%", "-bordercolor", "#090B11",
                              "-border", "12", ")"]
            run("magick", *parts, "+append", sys.argv[1])
            print("preview", sys.argv[1])


main()
