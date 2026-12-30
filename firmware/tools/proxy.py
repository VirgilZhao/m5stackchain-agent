#!/usr/bin/env python3
"""串口代理：真机 <-> 伪终端（给 bridge 用），同时允许调试注入和截屏。

  proxy.py run                      启动；伪终端路径写到 $DIR/pty，流量日志写到 $DIR/traffic.log
  proxy.py send '<json>'... [--wait 秒]   经代理向真机注入若干行，打印真机发回的 dbg 行
  proxy.py shot out.png [lcd]       经代理截屏；加 lcd 时读回面板上实际显示的内容
DIR 默认 ~/.stackchan-agent/proxy
"""
import base64, json, os, pty, select, socket, struct, sys, termios, time, tty, zlib

DIR = os.path.expanduser(os.environ.get("STACKCHAN_PROXY_DIR", "~/.stackchan-agent/proxy"))
PORT = os.environ.get("STACKCHAN_PORT", "/dev/cu.usbmodem2101")
SOCK = os.path.join(DIR, "ctl.sock")


def run():
    os.makedirs(DIR, exist_ok=True)
    dev = os.open(PORT, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    a = termios.tcgetattr(dev)
    a[0] = 0; a[1] = 0; a[3] = 0
    a[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
    termios.tcsetattr(dev, termios.TCSANOW, a)
    m, s = pty.openpty()
    tty.setraw(m); tty.setraw(s)
    os.set_blocking(m, False)
    open(os.path.join(DIR, "pty"), "w").write(os.ttyname(s))
    if os.path.exists(SOCK):
        os.unlink(SOCK)
    srv = socket.socket(socket.AF_UNIX); srv.bind(SOCK); srv.listen(4)
    log = open(os.path.join(DIR, "traffic.log"), "a", buffering=1)
    clients = []
    devbuf = b""; out_dev = b""; out_pty = b""

    def logline(tag, ln):
        if ln.startswith(b'{"t":"au"') or ln.startswith(b'{"t":"shot"'):
            return
        if b'"t":"wifi"' in ln and b'"pass"' in ln:
            ln = b'{"t":"wifi", <redacted>}'  # Wi-Fi 密码不进日志
        log.write(f"{time.strftime('%H:%M:%S')} {tag} {ln.decode('utf-8', 'replace')}\n")

    ptybuf = b""
    while True:
        w = ([dev] if out_dev else []) + ([m] if out_pty else [])
        r, ww, _ = select.select([dev, m, srv] + clients, w, [], 1)
        for f in r:
            if f is srv:
                c, _ = srv.accept(); c.setblocking(False); clients.append(c)
            elif f == dev:
                try: d = os.read(dev, 65536)
                except BlockingIOError: d = b""
                devbuf += d
                while b"\n" in devbuf:
                    ln, devbuf = devbuf.split(b"\n", 1)
                    logline("<", ln)
                    if ln.startswith(b'{"t":"dbg"') or ln.startswith(b'{"t":"shot"'):
                        for c in list(clients):
                            try: c.sendall(ln + b"\n")
                            except OSError: clients.remove(c)
                    else:
                        out_pty += ln + b"\n"
            elif f == m:
                try: d = os.read(m, 65536)
                except (BlockingIOError, OSError): d = b""
                out_dev += d
                ptybuf += d
                while b"\n" in ptybuf:
                    ln, ptybuf = ptybuf.split(b"\n", 1); logline(">", ln)
            else:
                try: d = f.recv(65536)
                except OSError: d = b""
                if not d:
                    clients.remove(f); f.close()
                else:
                    # 以 @ 开头的行冒充真机发给 bridge，其余注入真机
                    for ln in d.split(b"\n"):
                        if not ln: continue
                        if ln.startswith(b"@"):
                            out_pty += ln[1:] + b"\n"; logline("@", ln[1:])
                        else:
                            out_dev += ln + b"\n"; logline("!", ln)
        if out_dev and dev in ww:
            try: n = os.write(dev, out_dev[:4096]); out_dev = out_dev[n:]
            except BlockingIOError: pass
        if out_pty and m in ww:
            try: n = os.write(m, out_pty[:4096]); out_pty = out_pty[n:]
            except (BlockingIOError, OSError): out_pty = b""
        if len(out_pty) > 1 << 20:
            out_pty = b""  # 没有 bridge 在读时丢弃


def client_lines(c, seconds, stop=None):
    buf = b""; end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([c], [], [], 0.1)
        if not r: continue
        d = c.recv(65536)
        if not d: return
        buf += d
        while b"\n" in buf:
            ln, buf = buf.split(b"\n", 1)
            yield ln
            if stop and stop(ln): return


def png(path, rows):
    raw = b""
    for row in rows:
        px = struct.unpack("<320H", row)
        raw += b"\0" + b"".join(bytes(((p >> 11) * 255 // 31, ((p >> 5) & 63) * 255 // 63, (p & 31) * 255 // 31)) for p in px)
    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    open(path, "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 320, len(rows), 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def main():
    a = sys.argv[1:]
    if a[0] == "run":
        return run()
    wait = 1.5
    if "--wait" in a:
        i = a.index("--wait"); wait = float(a[i + 1]); del a[i:i + 2]
    c = socket.socket(socket.AF_UNIX); c.connect(SOCK)
    if a[0] == "feed":
        # feed <16k s16le pcm 文件> <claude|codex>：冒充真机把文件当麦克风喂给 bridge
        pcm = open(a[1], "rb").read() + b"\0" * 32000 * 2
        c.sendall(b'@{"t":"voice","op":"start","target":"%s"}\n' % a[2].encode())
        t0 = time.time()
        for i in range(0, len(pcm) - 639, 640):
            c.sendall(b'@{"t":"au","d":"' + base64.b64encode(pcm[i:i + 640]) + b'"}\n')
            d = t0 + (i / 640 + 1) * 0.02 - time.time()
            if d > 0: time.sleep(d)
        return
    if a[0] == "send":
        for s in a[1:]:
            c.sendall(s.strip().encode() + b"\n"); time.sleep(0.15)
        for ln in client_lines(c, wait):
            if not ln.startswith(b'{"t":"shot"'): print(ln.decode("utf-8", "replace"))
    elif a[0] == "shot":
        # 第三个参数写 lcd 时不重画，直接从屏幕面板读回实际显示的内容（用来核对局部刷新）
        c.sendall(b'{"t":"dbg","cmd":"lcdshot"}\n' if len(a) > 2 and a[2] == "lcd" else b'{"t":"dbg","cmd":"shot"}\n')
        rows = {}
        for ln in client_lines(c, 15, stop=lambda l: b'"end":1' in l):
            if ln.startswith(b'{"t":"shot","y"'):
                d = json.loads(ln); rows[d["y"]] = base64.b64decode(d["d"])
        if len(rows) != 240: sys.exit(f"只收到 {len(rows)} 行")
        png(a[1], [rows[y] for y in range(240)]); print("saved", a[1])


main()
