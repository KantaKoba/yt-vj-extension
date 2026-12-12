"""Native Messaging tests (no Chrome, no audio device, no network).

1. message framing round trip
2. registration: manifest with the console's origin, kept origins, launcher
3. a Chrome-style launch: the bridge answers `started` on the pipe, a
   console's `hello` registers it, and once the pipe closes and no
   console is left it exits by itself
4. a second launch while one runs answers `already` and leaves
Run: python -B test_native.py
"""
import asyncio
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.join(HERE, "..", "..", ".tmp")
os.makedirs(TMP, exist_ok=True)
DATA = tempfile.mkdtemp(prefix="lipsync-native-", dir=TMP)
os.environ["YTVJ_LIPSYNC_CACHE"] = DATA
os.environ["YTVJ_NATIVE_DIR"] = os.path.join(DATA, "hosts")

import native  # noqa: E402

EXT = "abcdefghijklmnopabcdefghijklmnop"
EXT2 = "ponmlkjihgfedcbaponmlkjihgfedcba"
failed = 0


def check(name, ok, extra=""):
    global failed
    print(("PASS  " if ok else "FAIL  ") + name + (f"  ({extra})" if extra else ""))
    failed += 0 if ok else 1


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


# 1. framing
buf = io.BytesIO()
native.write_msg(buf, {"type": "x", "s": "日本語"})
buf.seek(0)
check("framing round trip", native.read_msg(buf) == {"type": "x", "s": "日本語"} and native.read_msg(buf) is None)

# 2. registration
p = native.register(EXT)
man = json.load(open(p, encoding="utf-8"))
check("manifest names the console's origin", man["name"] == native.HOST_NAME and man["allowed_origins"] == [f"chrome-extension://{EXT}/"] and man["type"] == "stdio")
check("launcher exists outside the code folder", os.path.exists(man["path"]) and os.path.dirname(man["path"]) == DATA)
native.register(EXT2)
check("other origins are kept", json.load(open(p, encoding="utf-8"))["allowed_origins"] == [f"chrome-extension://{EXT}/", f"chrome-extension://{EXT2}/"])
check("same id twice changes nothing", native.register(EXT2) is None)
try:
    native.register("not-an-id"); check("bad id rejected", False)
except ValueError:
    check("bad id rejected", True)


# 3. Chrome-style launch
async def launch_flow():
    import websockets
    port = free_port()
    env = dict(os.environ, YTVJ_IDLE_EXIT_S="3")
    proc = subprocess.Popen([sys.executable, "-B", os.path.join(HERE, "bridge.py"), f"chrome-extension://{EXT}/", "--port", str(port)],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
    first = await asyncio.to_thread(native.read_msg, proc.stdout)
    check("started message on the pipe", first and first.get("type") == "started" and first.get("port") == port, json.dumps(first))
    async with websockets.connect(f"ws://127.0.0.1:{port}") as ws:
        await ws.send(json.dumps({"type": "hello", "ext": EXT}))
        info = None
        t_end = time.monotonic() + 5
        while time.monotonic() < t_end:
            m = json.loads(await asyncio.wait_for(ws.recv(), 5))
            if m["type"] == "bridge-info":
                info = m
                break
        check("hello answered (native mode)", info and info["native"] is True and info["version"], json.dumps(info))
        # 4. a second launch while this one runs
        p2 = subprocess.Popen([sys.executable, "-B", os.path.join(HERE, "bridge.py"), f"chrome-extension://{EXT}/", "--port", str(port)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
        m2 = await asyncio.to_thread(native.read_msg, p2.stdout)
        try:
            rc2 = p2.wait(10)
        except subprocess.TimeoutExpired:
            p2.kill(); rc2 = None
        check("second launch answers 'already' and leaves", m2 and m2.get("type") == "already" and rc2 == 0, f"{m2} rc={rc2}")
        proc.stdin.close()   # Chrome closes the pipe (console closed)
        await asyncio.sleep(1)
        check("still running while a console is connected", proc.poll() is None)
    t0 = time.monotonic()
    try:
        rc = await asyncio.to_thread(proc.wait, 20)
    except subprocess.TimeoutExpired:
        proc.kill(); rc = None
    check("exits by itself when nobody uses it", rc == 0, f"rc={rc} after {time.monotonic() - t0:.1f}s")
    log = os.path.join(DATA, "bridge.log")
    check("native mode logs to a file, not the pipe", os.path.exists(log) and "started by Chrome" in open(log, encoding="utf-8").read())

asyncio.run(launch_flow())
print("PASS" if not failed else f"{failed} FAILED")
sys.exit(1 if failed else 0)
