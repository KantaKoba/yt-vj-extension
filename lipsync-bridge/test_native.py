"""Native Messaging tests (no Chrome, no audio device, no network).

1. message framing round trip
2. registration: manifest with the console's origin, kept origins, launcher
3. a Chrome-style launch: the bridge answers `started` on the pipe, a
   console's `hello` registers it, and once the pipe closes and no
   console is left it exits by itself
4. a second launch while one runs answers `already` and leaves
5. update.bat's registration: the id Chrome derives from the extension
   folder (and the ids Chrome's profiles use for it), via --register
6. started hidden by update.bat (--exit-when-idle): logs to a file
7. double-clicked while one runs: says so and exits cleanly (no crash)
8. a port Windows will not let us use (bound, nobody answers): Chrome's
   launch reports `port-blocked` instead of a false `already`
9. another program on the first port: the next port is used, found
   through /ytvj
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


# 5. registration from the extension folder (update.bat)
# Chromium's own test value (id_util_unittest: GenerateId("test")).
check("id alphabet as Chromium", native.ext_id_for_path("test", windows=False) == "jpignaibiiemhngfjkcpokkamffknabf")
w = native.ext_id_for_path(r"C:\Users\vj\yt-vj-extension\extension", windows=True)
import hashlib  # noqa: E402
want = "".join(chr(97 + int(c, 16)) for c in hashlib.sha256(r"C:\Users\vj\yt-vj-extension\extension".encode("utf-16-le")).hexdigest()[:32])
check("Windows path hashed as UTF-16, drive letter upper case",
      w == want and native.ext_id_for_path(r"c:\Users\vj\yt-vj-extension\extension", windows=True) == w
      and native.ext_id_for_path("C:\\Users\\vj\\yt-vj-extension\\extension\\", windows=True) == w)
ud = os.path.join(DATA, "User Data")
EXT3 = "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk"
for prof, eid, path in (("Default", EXT3, r"C:\USERS\VJ\yt-vj-extension\extension"), ("Profile 1", EXT2, r"C:\elsewhere")):
    os.makedirs(os.path.join(ud, prof))
    with open(os.path.join(ud, prof, "Secure Preferences"), "w", encoding="utf-8") as f:
        json.dump({"extensions": {"settings": {eid: {"path": path, "location": 4}}}}, f)
open(os.path.join(ud, "Local State"), "w").write("{}")
check("ids Chrome uses for the folder are found (case-insensitive)",
      native.ids_in_chrome(r"C:\Users\vj\yt-vj-extension\extension", ud) == [EXT3])
ext_dir = os.path.join(DATA, "yt-vj-extension", "extension")
os.makedirs(ext_dir)
r = subprocess.run([sys.executable, "-B", os.path.join(HERE, "bridge.py"), "--register", ext_dir],
                   capture_output=True, text=True, timeout=60)
origins = json.load(open(p, encoding="utf-8"))["allowed_origins"]
check("--register adds the folder's id and exits", r.returncode == 0 and f"chrome-extension://{native.ext_id_for_path(ext_dir)}/" in origins
      and f"chrome-extension://{EXT}/" in origins, (r.stdout + r.stderr).strip()[-200:])
check("is_registered", native.is_registered(native.ext_id_for_path(ext_dir)) and not native.is_registered("lllllllllllllllllllllllllllllll"))

# 6. started hidden by update.bat
port6 = free_port()
r = subprocess.run([sys.executable, "-B", os.path.join(HERE, "bridge.py"), "--exit-when-idle", "--port", str(port6)],
                   capture_output=True, text=True, timeout=60, env=dict(os.environ, YTVJ_IDLE_EXIT_S="2"))
log6 = os.path.join(DATA, "bridge.log")
check("hidden start logs to a file and leaves when idle",
      r.returncode == 0 and os.path.exists(log6) and "started by update.bat" in open(log6, encoding="utf-8").read(), f"rc={r.returncode}")


# 8. blocked port: held without listening, like a reserved range
blk = socket.socket(); blk.bind(("127.0.0.1", 0)); port8 = blk.getsockname()[1]
pb = subprocess.Popen([sys.executable, "-B", os.path.join(HERE, "bridge.py"), f"chrome-extension://{EXT}/", "--port", str(port8)],
                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
m8 = native.read_msg(pb.stdout)
try:
    rc8 = pb.wait(20)
except subprocess.TimeoutExpired:
    pb.kill(); rc8 = None
blk.close()
check("blocked port reported as such, not as 'already'", m8 == {"type": "port-blocked", "ports": [port8]} and rc8 == 0, f"{m8} rc={rc8}")

# 9. another program holds the first port (8765 on the user's PC): the
# bridge takes the next one, says which, and answers /ytvj there; a
# second launch finds it there and answers 'already'.
import urllib.request  # noqa: E402
foreign = socket.socket(); foreign.bind(("127.0.0.1", 0)); foreign.listen(4); portA = foreign.getsockname()[1]
portB = free_port()
env9 = dict(os.environ, YTVJ_BRIDGE_PORTS=f"{portA},{portB}", YTVJ_IDLE_EXIT_S="3")
p9 = subprocess.Popen([sys.executable, "-B", os.path.join(HERE, "bridge.py"), f"chrome-extension://{EXT}/"],
                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env9)
m9 = native.read_msg(p9.stdout)
check("port taken by another program: next port used", m9 and m9.get("type") == "started" and m9.get("port") == portB, json.dumps(m9))
try:
    ident = urllib.request.urlopen(f"http://127.0.0.1:{portB}/ytvj", timeout=3).read().decode()
except Exception as e:
    ident = repr(e)
check("bridge answers /ytvj (how the console finds it)", ident.startswith("ytvj-lipsync"), ident.strip())
p9b = subprocess.Popen([sys.executable, "-B", os.path.join(HERE, "bridge.py"), f"chrome-extension://{EXT}/"],
                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env9)
m9b = native.read_msg(p9b.stdout)
p9b.wait(20)
check("second launch finds it past the other program", m9b == {"type": "already", "port": portB}, json.dumps(m9b))
p9.stdin.close()
try:
    p9.wait(20)
except subprocess.TimeoutExpired:
    p9.kill()
foreign.close()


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
        # 7. double-clicked by hand while this one runs
        r7 = await asyncio.to_thread(subprocess.run, [sys.executable, "-B", os.path.join(HERE, "bridge.py"), "--port", str(port)],
                                     capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
        check("hand launch while running: message, no crash", r7.returncode == 0 and "already running" in r7.stdout
              and "Traceback" not in r7.stdout + r7.stderr, (r7.stdout + r7.stderr).strip()[-200:])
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
