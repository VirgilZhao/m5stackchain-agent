#!/usr/bin/env python3
"""把 models/ 下的 ESP-SR 模型目录打成 models/srmodels.bin（烧到 model 分区）。

格式和乐鑫 esp-sr 的 model/pack_model.py 相同：
  int32 模型数；每个模型：char[32] 名字、int32 文件数；每个文件：char[32] 名字、int32 偏移、int32 长度；
  之后依次是所有文件的内容。
用法：python3 tools/pack_models.py
"""
import os
import struct

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, "..", "models")


def name32(s):
    b = s.encode("ascii")
    assert len(b) < 32, s
    return b + b"\0" * (32 - len(b))


def main():
    models = []
    for d in sorted(os.listdir(MODELS)):
        p = os.path.join(MODELS, d)
        if not os.path.isdir(p):
            continue
        files = [(f, open(os.path.join(p, f), "rb").read()) for f in sorted(os.listdir(p)) if not f.startswith(".")]
        models.append((d, files))
    nfiles = sum(len(f) for _, f in models)
    header_len = 4 + len(models) * 36 + nfiles * 40
    head = struct.pack("<I", len(models))
    data = b""
    for name, files in models:
        head += name32(name) + struct.pack("<I", len(files))
        for fname, content in files:
            head += name32(fname) + struct.pack("<II", header_len + len(data), len(content))
            data += content
    assert len(head) == header_len
    out = os.path.join(MODELS, "srmodels.bin")
    with open(out, "wb") as f:
        f.write(head + data)
    print("%s: %d 个模型，%d 字节" % (os.path.relpath(out), len(models), len(head) + len(data)))
    for name, files in models:
        info = dict(files).get("_MODEL_INFO_", b"").decode("utf-8", "replace").strip()
        print("  %s  %s" % (name, info))


if __name__ == "__main__":
    main()
