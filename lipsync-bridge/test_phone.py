"""Phone link tests (no network beyond this machine's loopback; Shazam and
the YouTube search are faked).

1. reading what the phone sends: a notification (title + artist), the
   English and Japanese share texts, "Title - Artist", a bare link;
   "listening" notifications are not songs
2. the server: the key is required; the page; GET and POST (form) send;
   the same song twice within 30s counts once
3. through the bridge: turning it on answers phone-info with the key;
   a song sent by the phone reaches the console as a Shazam answer
   (source "phone") with video candidates; the fixed name
   ytvj-<key>.local comes first in the URLs
4. the fixed name (mdns.py): a question for ytvj-<key>.local, asked the
   way a phone's resolver asks (plain DNS to the multicast DNS port, here
   a loopback port), is answered with this PC's address; an IPv6
   question gets "none"; other names get nothing; packets reaching it
   and answers are counted (shown in the console to find where it breaks)
5. Windows Firewall on a public network (firewall.py): the rules are for
   this program, public networks, the same subnet and the two ports only;
   the console's request reaches it (faked here). On Windows in CI (an
   administrator without a prompt) the rules are really added, seen and
   taken away again.
Run: python -B test_phone.py
"""
import asyncio
import json
import os
import socket
import struct
import sys
import tempfile
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.join(HERE, "..", "..", ".tmp")
os.makedirs(TMP, exist_ok=True)
os.environ["YTVJ_LIPSYNC_CACHE"] = tempfile.mkdtemp(prefix="lipsync-phone-", dir=TMP)

import bridge as B  # noqa: E402
import firewall  # noqa: E402
import mdns  # noqa: E402
import phone  # noqa: E402
import shazam  # noqa: E402

failed = 0


def check(name, ok, extra=""):
    global failed
    print(("PASS  " if ok else "FAIL  ") + name + (f"  ({extra})" if extra else ""))
    failed += 0 if ok else 1


def free_udp_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


# 1. parsing
cases = [
    (("アイドル", "YOASOBI", ""), ("アイドル", "YOASOBI")),
    (("", "I used Shazam to discover Idol by YOASOBI. https://www.shazam.com/track/660972515/idol", ""), ("Idol", "YOASOBI")),
    (("", "Shazamで YOASOBI の「アイドル」を見つけました。 https://www.shazam.com/ja/track/660972515", ""), ("アイドル", "YOASOBI")),
    (("", "アイドル - YOASOBI", ""), ("アイドル", "YOASOBI")),
    (("", "https://www.shazam.com/track/660972515/idol", ""), ("idol", "")),
]
for args, want in cases:
    got = phone.parse(*args)
    check(f"parse {args[0] or args[1][:30]!r}", got is not None and got[:2] == want, str(got))
check("a 'listening' notification is not a song", phone.parse("Shazam", "聞き取り中…") is None)
check("track key from a /track/ link", phone.track_key("https://www.shazam.com/track/660972515/idol") == "660972515"
      and phone.track_key("https://www.shazam.com/song/1667978585/idol") is None)


def get(url, data=None):
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/x-www-form-urlencoded"} if data else {})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, r.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8")


# 2. the server
async def server_checks():
    got = []

    async def on_song(t, a, link, raw):
        got.append((t, a))
    port = free_port()
    link = phone.PhoneLink("abc123", on_song, host="127.0.0.1", port=port)
    await link.start()
    base = f"http://127.0.0.1:{link.port}"
    st, _ = await asyncio.to_thread(get, f"{base}/phone/send?k=wrong&title=a&text=b")
    check("wrong key refused", st == 403 and not got)
    st, body = await asyncio.to_thread(get, f"{base}/phone?k=abc123")
    check("the page for pasting by hand", st == 200 and "VJ に送る" in body and "abc123" in body)
    st, body = await asyncio.to_thread(get, f"{base}/phone/send?k=abc123&" + urllib.parse.urlencode({"title": "アイドル", "text": "YOASOBI"}))
    await asyncio.sleep(0.1)
    check("GET with a notification's title and text", st == 200 and json.loads(body)["ok"] and got == [("アイドル", "YOASOBI")], body)
    st, body = await asyncio.to_thread(get, f"{base}/phone/send?k=abc123", urllib.parse.urlencode({"text": "I used Shazam to discover Idol by YOASOBI."}).encode())
    await asyncio.sleep(0.1)
    check("POST (form) with a share text", st == 200 and got[-1] == ("Idol", "YOASOBI"), body)
    st, body = await asyncio.to_thread(get, f"{base}/phone/send?k=abc123&" + urllib.parse.urlencode({"title": "アイドル", "text": "YOASOBI"}))
    await asyncio.sleep(0.1)
    check("the same song again within 30s counts once", json.loads(body).get("dup") and len(got) == 2)
    await link.stop()

asyncio.run(server_checks())


# 3. through the bridge
async def bridge_checks():
    import websockets
    br = B.Bridge()
    br.loop = asyncio.get_running_loop()
    br.shazam = shazam.ShazamService(recognize=None, english=None, motion_fn=None, search=lambda q: [
        {"id": "phonemv0001", "title": "YOASOBI「アイドル」Official Music Video", "channel": "YOASOBI", "duration": 226}])
    br.phone_host, br.phone_port = "127.0.0.1", free_port()
    br.mdns_port = free_udp_port()
    fw_calls = []

    class FakeFirewall:
        allowed = False

        def status(self):
            return {"public": True, "networks": ["eduroam (Public)"], "allowed": self.allowed}

        def allow(self):
            fw_calls.append("allow"); self.allowed = True; return True, "ok 1"

        def remove(self):
            fw_calls.append("remove"); self.allowed = False; return True, "ok 0"
    br.firewall = FakeFirewall()
    br.load_ref = lambda vid: asyncio.sleep(0)     # no reference fetching here
    port = free_port()
    server = await websockets.serve(br.handle, "127.0.0.1", port)
    try:
        async with websockets.connect(f"ws://127.0.0.1:{port}") as ws:
            await ws.send(json.dumps({"type": "phone", "on": True}))
            info = sh = None
            for _ in range(30):
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "phone-info" and m["on"]:
                    info = m
                    break
            check("turning it on: phone-info with the key", info and info["key"] == br.phone_key and len(br.phone_key) == 6, json.dumps(info))
            check("the fixed name comes first (the URL stays the same on any network)",
                  info and info.get("name") == f"ytvj-{br.phone_key}.local" and info["urls"][0].startswith(f"http://ytvj-{br.phone_key}.local:"), json.dumps(info))
            st, body = await asyncio.to_thread(get, f"http://127.0.0.1:{br.phone.port}/phone/send?k={br.phone_key}&" + urllib.parse.urlencode({"title": "アイドル", "text": "YOASOBI"}))
            for _ in range(30):
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "shazam" and m.get("source") == "phone":
                    sh = m
                    break
            check("a phone song reaches the console as a Shazam answer with candidates",
                  sh and sh["title"] == "アイドル" and sh["artist"] == "YOASOBI" and sh["candidates"][0]["id"] == "phonemv0001" and sh["pos"] is None,
                  json.dumps(sh, ensure_ascii=False)[:200])
            check("turning it on tells whether this network is public", br.fw and br.fw["public"], json.dumps(br.fw))
            await ws.send(json.dumps({"type": "phone-firewall", "allow": True}))
            fwi = None
            for _ in range(30):
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "phone-info" and (m.get("fw") or {}).get("allowed"):
                    fwi = m
                    break
            check("the console's request lets the phone link in on public networks", fw_calls == ["allow"] and fwi and "受け付ける" in fwi["fw_msg"], json.dumps(fwi, ensure_ascii=False)[:200])
            await ws.send(json.dumps({"type": "phone", "on": False}))
            await asyncio.sleep(0.3)
            closed = False
            try:
                socket.create_connection(("127.0.0.1", br.phone.port), timeout=1).close()
            except OSError:
                closed = True
            check("turning it off stops listening (and answering the name)", closed and br.mdns is None)
    finally:
        server.close()
        if br.phone:
            await br.phone.stop()

asyncio.run(bridge_checks())

# 4. the fixed name
def dns_query(name, qtype, qid=0x1234):
    q = b"".join(bytes([len(p)]) + p.encode() for p in name.split(".")) + b"\0"
    return struct.pack("!HHHHHH", qid, 0, 1, 0, 0, 0) + q + struct.pack("!HH", qtype, 1)


def ask(port, name, qtype):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(1.0)
    try:
        s.sendto(dns_query(name, qtype), ("127.0.0.1", port))
        return s.recv(512)
    except socket.timeout:
        return None
    finally:
        s.close()


async def mdns_checks():
    port = free_udp_port()
    told = []
    r = mdns.Responder("ytvj-abc123.local", lambda: ["127.0.0.1"], port=port, on_answer=lambda asker, ip: told.append(ip))
    check("the name answerer starts", await r.start(), r.error or "")
    a = await asyncio.to_thread(ask, port, "YTVJ-ABC123.local", mdns.T_A)
    ok = a is not None and struct.unpack("!H", a[:2])[0] == 0x1234 and a[2] & 0x80 and struct.unpack("!H", a[6:8])[0] == 1 \
        and a[-4:] == socket.inet_aton("127.0.0.1")
    check("a question for ytvj-<key>.local gets this PC's address (any letter case)", ok, a.hex() if a else "no answer")
    six = await asyncio.to_thread(ask, port, "ytvj-abc123.local", mdns.T_AAAA)
    check("an IPv6 question gets 'none' (NSEC), so the phone does not wait",
          six is not None and struct.pack("!H", mdns.T_NSEC) in six and six.endswith(b"\x00\x01\x40"), six.hex() if six else "no answer")
    other = await asyncio.to_thread(ask, port, "printer.local", mdns.T_A)
    check("other names are not answered", other is None)
    check("what reached it is counted (3 questions or more, 2 answered, the bridge told)", r.seen >= 3 and r.answered == 2 and told == ["127.0.0.1"] * 2,
          f"seen {r.seen} answered {r.answered} told {told}")
    check("garbage is ignored", mdns.parse_query(b"\xff" * 5) is None and mdns.parse_query(b"\0\0\0\0\0\1\0\0\0\0\0\0\xc0\x0c") is None)
    r.stop()

asyncio.run(mdns_checks())

# 5. the firewall rules
s = firewall.allow_script(r"C:\Users\O'Neil\ytvj\ytvj-lipsync.exe", r"C:\Users\O'Neil\.ytvj-lipsync")
check("rules: this program only, public networks, same subnet, the two ports",
      "-Program $exe" in s and s.count("-Profile Public") == 2 and s.count("-RemoteAddress LocalSubnet") == 2
      and "-LocalPort 28780-28781" in s and "-Protocol UDP -LocalPort 5353" in s and "'C:\\Users\\O''Neil\\ytvj\\ytvj-lipsync.exe'" in s)
check("rules: only our group is removed; block rules we turn off are remembered and turned on again",
      "Remove-NetFirewallRule" in s and "-Group $g" in s and "Disable-NetFirewallRule" in s and "Set-Content" in s
      and "Enable-NetFirewallRule -Name" in firewall.remove_script("x") and "Remove-NetFirewallRule" in firewall.remove_script("x"))
if os.name == "nt" and os.environ.get("CI"):
    st0 = firewall.status()
    check("Windows: the network kind can be read without an administrator", st0 is not None and "public" in st0, json.dumps(st0))
    folder = tempfile.mkdtemp(prefix="fw-", dir=TMP)
    ok, msg = firewall.allow(folder)
    st1 = firewall.status()
    check("Windows: the rules are added (as administrator)", ok and st1 and st1["allowed"], f"{msg} {st1}")
    ok, msg = firewall.remove(folder)
    st2 = firewall.status()
    check("Windows: and taken away again", ok and st2 and not st2["allowed"], f"{msg} {st2}")
print("PASS" if not failed else f"{failed} FAILED")
sys.exit(1 if failed else 0)
