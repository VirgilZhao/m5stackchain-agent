#!/usr/bin/env python3
"""把 AwA.Bloub 的身体轮廓（SVG 三次贝塞尔路径，中心在原点、参考半径 100）转成极坐标半径表 src/blob_shapes.h。

  python3 tools/gen_blob.py <BloubContours.cs 的路径> [预览.svg]

只读取那个文件里的路径字符串，不执行参考项目里的任何东西。
轮廓数据来自 AwA.Bloub / meowsora/bloub（MIT），见 firmware/THIRD_PARTY_NOTICES.md。
角度从 +x 起、屏幕坐标下顺时针（y 向下），N 等分；半径以参考半径 100 为 1.0。
"""
import math, os, re, sys

N = 96
PICK = [("OCTOPUS", "Octopus"), ("CLOUD", "Cloud")]  # Claude 用章鱼，Codex 用云
OUT = os.path.join(os.path.dirname(__file__), "..", "src", "blob_shapes.h")


def points(path, per=24):
    t = re.findall(r"[MCZ]|-?\d+\.?\d*(?:e-?\d+)?", path)
    i = 0; cur = None; pts = []
    while i < len(t):
        c = t[i]
        if c == "M":
            cur = (float(t[i + 1]), float(t[i + 2])); i += 3
        elif c == "C":
            i += 1
            while i < len(t) and t[i] not in "MCZ":
                p1 = (float(t[i]), float(t[i + 1])); p2 = (float(t[i + 2]), float(t[i + 3])); p3 = (float(t[i + 4]), float(t[i + 5])); i += 6
                for k in range(per):
                    u = k / per; v = 1 - u
                    pts.append(tuple(v ** 3 * cur[j] + 3 * v * v * u * p1[j] + 3 * v * u * u * p2[j] + u ** 3 * p3[j] for j in (0, 1)))
                cur = p3
        else:
            i += 1
    return pts


def radii(pts):
    """每个方向上取射线与轮廓的最远交点"""
    out = []
    for k in range(N):
        a = 2 * math.pi * k / N; dx, dy = math.cos(a), math.sin(a); best = 0.0
        for j in range(len(pts)):
            (x1, y1), (x2, y2) = pts[j], pts[(j + 1) % len(pts)]
            ex, ey = x2 - x1, y2 - y1
            den = dx * ey - dy * ex
            if abs(den) < 1e-12: continue
            r = (x1 * ey - y1 * ex) / den
            s = (x1 * dy - y1 * dx) / den
            if r > 0 and -1e-9 <= s <= 1 + 1e-9: best = max(best, r)
        out.append(best / 100.0)
    return out


def main():
    src = open(sys.argv[1], encoding="utf-8").read()
    h = ["// 由 tools/gen_blob.py 生成，不要手改。", "// 身体轮廓来自 AwA.Bloub / meowsora/bloub（MIT 许可），见 firmware/THIRD_PARTY_NOTICES.md。",
         "#pragma once", "", f"static const int BLOB_N = {N};"]
    svg = []
    for idx, (cname, key) in enumerate(PICK):
        m = re.search(r'const string %s = "([^"]+)"' % key, src)
        rr = radii(points(m.group(1)))
        h.append(f"static const float BLOB_{cname}[BLOB_N] = {{" + ", ".join(f"{v:.3f}f" for v in rr) + "};")
        d = " ".join(f"{'M' if k == 0 else 'L'}{idx * 260 + 130 + 100 * r * math.cos(2 * math.pi * k / N):.1f},{130 + 100 * r * math.sin(2 * math.pi * k / N):.1f}"
                     for k, r in enumerate(rr)) + "Z"
        svg.append(f'<path d="{d}" fill="#D97757"/><text x="{idx * 260 + 100}" y="255" fill="#fff" font-size="16">{key}</text>')
    open(OUT, "w", encoding="utf-8").write("\n".join(h) + "\n")
    print("wrote", os.path.normpath(OUT))
    if len(sys.argv) > 2:
        open(sys.argv[2], "w").write(f'<svg xmlns="http://www.w3.org/2000/svg" width="{260 * len(PICK)}" height="262"><rect width="100%" height="100%" fill="#090B11"/>' + "".join(svg) + "</svg>")


main()
