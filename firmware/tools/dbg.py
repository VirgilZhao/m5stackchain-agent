#!/usr/bin/env python3
"""真机调试小工具（不依赖第三方库）。bridge 占用串口时不能同时使用。

  dbg.py send '<json>' ['<json>' ...] [--wait 秒]   发送若干行并打印收到的 JSON 行
  dbg.py shot out.png [--pre '<json>' ...]           截取屏幕存成 PNG（可先发几行）
"""
import base64, json, os, select, struct, sys, termios, time, zlib

PORT = os.environ.get("STACKCHAN_PORT", "/dev/cu.usbmodem2101")


def open_port():
    fd = os.open(PORT, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    a = termios.tcgetattr(fd)
    a[0] = 0; a[1] = 0; a[3] = 0
    a[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
    a[4] = a[5] = termios.B115200
    termios.tcsetattr(fd, termios.TCSANOW, a)
    return fd


def lines(fd, seconds, stop=None):
    buf = b""; end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.1)
        if not r:
            continue
        try:
            buf += os.read(fd, 65536)
        except BlockingIOError:
            continue
        while b"\n" in buf:
            ln, buf = buf.split(b"\n", 1)
            ln = ln.strip()
            if not ln:
                continue
            yield ln
            if stop and stop(ln):
                return


def send(fd, s):
    os.write(fd, (s.strip() + "\n").encode())


def png(path, rows):
    raw = b""
    for row in rows:
        px = struct.unpack("<320H", row)
        raw += b"\0" + b"".join(bytes(((p >> 11) * 255 // 31, ((p >> 5) & 63) * 255 // 63, (p & 31) * 255 // 31)) for p in px)
    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 320, len(rows), 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def main():
    a = sys.argv[1:]
    wait = 2.0
    if "--wait" in a:
        i = a.index("--wait"); wait = float(a[i + 1]); del a[i:i + 2]
    fd = open_port()
    if a[0] == "send":
        for s in a[1:]:
            send(fd, s); time.sleep(0.15)
        for ln in lines(fd, wait):
            if ln.startswith(b'{"t":"au"') or ln.startswith(b'{"t":"shot"'):
                continue
            print(ln.decode("utf-8", "replace"))
    elif a[0] == "shot":
        out = a[1]
        pre = a[3:] if len(a) > 2 and a[2] == "--pre" else []
        for s in pre:
            send(fd, s); time.sleep(0.25)
        for _ in lines(fd, 0.3):
            pass
        send(fd, '{"t":"dbg","cmd":"shot"}')
        rows = {}
        for ln in lines(fd, 15, stop=lambda l: b'"end":1' in l):
            if ln.startswith(b'{"t":"shot","y"'):
                d = json.loads(ln); rows[d["y"]] = base64.b64decode(d["d"])
        if len(rows) != 240:
            sys.exit(f"只收到 {len(rows)} 行")
        png(out, [rows[y] for y in range(240)])
        print("saved", out)


main()
