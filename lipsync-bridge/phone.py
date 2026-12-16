"""Phone link: songs recognised by the Shazam app on the VJ's phone reach
the console (docs/phone-link.md). Shazam's service limits how often the
bridge itself may ask (about 3 a minute); the phone's own Shazam app is
not limited that way.

The phone sends the song over the local network (same Wi-Fi):
  GET or POST http://<VJ PC>:28780/phone/send?k=<key>&title=..&text=..
    - title / text: a notification's title and text (automation apps
      such as MacroDroid forward Shazam's result notification), or
    - text: what Shazam's share button gives ("I used Shazam to discover
      <title> by <artist>. https://www.shazam.com/...") in any language
      we recognise.
  GET http://<VJ PC>:28780/phone?k=<key>   a page to paste/share by hand.
Off by default; the key (random, kept in the settings) must match.
Nothing is ever sent to the phone except these small replies.
"""
import asyncio
import html
import json
import re
import secrets
import socket
import time
import urllib.parse

PORT = 28780
MAX_REQUEST = 16 * 1024
DUP_S = 30.0          # the same song again within this long is ignored

SHAZAM_LINK = re.compile(r"https?://(?:www\.)?shazam\.com/(?:[a-z-]+/)?(track|song)/(\d+)[^\s]*", re.I)
PATTERNS = [
    # English share text
    re.compile(r"discover(?:ed)?\s+(?P<title>.+?)\s+by\s+(?P<artist>.+?)(?:\s*[.。]\s*|\s+https?://|$)", re.I),
    # Japanese share text (variants seen in Shazam's wording)
    re.compile(r"Shazam\s*(?:で|を使って)\s*(?P<artist>.+?)\s*の\s*[「『\"]?(?P<title>.+?)[」』\"]?\s*を(?:見つけ|発見)", re.I),
    re.compile(r"[「『](?P<title>.+?)[」』]\s*(?:by|/|-|－|–)\s*(?P<artist>[^\n。]+?)(?:\s*[.。]|\s+https?://|$)", re.I),
    # "Title - Artist" / "Title by Artist"
    re.compile(r"^(?P<title>[^\n]+?)\s+(?:-|–|—|by)\s+(?P<artist>[^\n]+?)$", re.I),
]
# notifications that are not a result
NOISE = re.compile(r"^(shazam|listening|聞き取り中|認識中|検索中|見つかりません|no result|couldn't find|tap to|タップ)", re.I)


def new_key():
    return secrets.token_hex(3)          # 6 hex characters: typed once into the phone


def parse(title="", text="", url=""):
    """(title, artist, shazam_link) or None. A notification gives title +
    text; a share gives one text with a link."""
    title = (title or "").strip()
    text = (text or "").strip()
    blob = " ".join(x for x in (text, url) if x)
    link = SHAZAM_LINK.search(f"{title} {blob}")
    link = link.group(0) if link else None
    if title and text and not SHAZAM_LINK.search(text) and not NOISE.search(title):
        # a notification: title = song, text = artist (strip "by ")
        artist = re.sub(r"^(by|アーティスト[:：])\s*", "", text, flags=re.I).split("\n")[0].strip()
        return title, artist, link
    plain = SHAZAM_LINK.sub(" ", f"{title}\n{blob}" if title else blob).strip()
    for p in PATTERNS:
        for line in [plain] + plain.splitlines():
            m = p.search(line.strip())
            if m and m.group("title").strip() and m.group("artist").strip():
                return m.group("title").strip(" 「」『』\""), m.group("artist").strip(" 。.\""), link
    if link:
        # a bare link: its last part names the song (.../track/<id>/idol)
        slug = urllib.parse.unquote(link.rstrip("/").split("/")[-1].split("?")[0])
        if slug and not slug.isdigit():
            return slug.replace("-", " "), "", link
        return "", "", link
    return None


def track_key(link):
    """Shazam's track key from a /track/<key> link (a /song/<id> link
    carries an Apple Music id instead)."""
    m = SHAZAM_LINK.search(link or "")
    return m.group(2) if m and m.group(1).lower() == "track" else None


def lan_addresses(private_only=True):
    """This PC's private IPv4 addresses (for the URL shown to the VJ);
    with private_only=False every address but loopback (the fixed name
    listens on all of them: a venue may use other ranges)."""
    out = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("192.0.2.1", 9))        # no packet is sent (UDP connect)
        out.append(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for a in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            out.append(a[4][0])
    except OSError:
        pass
    if not private_only:
        return [a for a in dict.fromkeys(out) if not a.startswith("127.")]
    priv = [a for a in dict.fromkeys(out) if re.match(r"^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)", a)]
    return priv


PAGE = """<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>YT-VJ phone</title><style>body{font:16px sans-serif;background:#0a0a0c;color:#ecece6;margin:16px}textarea{width:100%;height:9em;background:#000;color:#fff;border:1px solid #c8ff00;font-size:16px}
button{margin-top:10px;width:100%;padding:14px;font-size:18px;background:#c8ff00;color:#000;border:0}p{color:#9a9aa5;font-size:13px}#r{margin-top:12px}</style>
<h3>YT-VJ ← Shazam</h3><p>Shazam の「共有」の文、または「曲名 - アーティスト」を貼って送る。</p>
<textarea id="t"></textarea><button onclick="go()">VJ に送る</button><div id="r"></div>
<script>async function go(){const t=document.getElementById('t').value;const r=await fetch('/phone/send?k=__KEY__',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'text='+encodeURIComponent(t)});
const j=await r.json();document.getElementById('r').textContent=j.ok?('送った: '+j.title+' / '+j.artist):('読めなかった: '+(j.error||''));}
navigator.clipboard&&navigator.clipboard.readText&&navigator.clipboard.readText().then(x=>{if(x)document.getElementById('t').value=x}).catch(()=>{});</script></html>"""


class PhoneLink:
    """The small LAN server. on_song(title, artist, link, raw) is awaited
    for each song received."""
    def __init__(self, key, on_song, host="0.0.0.0", port=PORT):
        self.key = key
        self.on_song = on_song
        self.host, self.port = host, port
        self.server = None
        self.last = {}           # (title, artist) -> time
        self.error = None

    async def start(self):
        for p in (self.port, self.port + 1):
            try:
                self.server = await asyncio.start_server(self._client, self.host, p)
                self.port = p
                self.error = None
                return True
            except OSError as e:
                self.error = f"{type(e).__name__}: {e}"
        return False

    async def stop(self):
        if self.server:
            self.server.close()
            try:
                await self.server.wait_closed()
            except Exception:
                pass
            self.server = None

    async def _client(self, reader, writer):
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10)
            if len(head) > MAX_REQUEST:
                return await self._reply(writer, 413, {"ok": False})
            lines = head.decode("latin-1").split("\r\n")
            method, target = lines[0].split(" ")[:2]
            headers = {l.split(":", 1)[0].strip().lower(): l.split(":", 1)[1].strip() for l in lines[1:] if ":" in l}
            body = b""
            n = int(headers.get("content-length") or 0)
            if 0 < n <= MAX_REQUEST:
                body = await asyncio.wait_for(reader.readexactly(n), 10)
            u = urllib.parse.urlsplit(target)
            q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query, keep_blank_values=True).items()}
            if body:
                ctype = headers.get("content-type", "")
                b = body.decode("utf-8", "replace")
                if "json" in ctype:
                    try:
                        q.update({k: str(v) for k, v in json.loads(b).items()})
                    except ValueError:
                        pass
                elif "x-www-form-urlencoded" in ctype:
                    q.update({k: v[0] for k, v in urllib.parse.parse_qs(b, keep_blank_values=True).items()})
                else:
                    q.setdefault("text", b)
            if q.get("k") != self.key:
                return await self._reply(writer, 403, {"ok": False, "error": "key"})
            if u.path == "/phone":
                return await self._reply(writer, 200, PAGE.replace("__KEY__", html.escape(self.key)), "text/html; charset=utf-8")
            if u.path == "/phone/send" and method in ("GET", "POST"):
                got = parse(q.get("title", ""), q.get("text", ""), q.get("url", ""))
                raw = {k: q.get(k, "")[:300] for k in ("title", "text", "url")}
                print(f"[lipsync] phone: {json.dumps(raw, ensure_ascii=False)} -> {got}")
                if not got:
                    return await self._reply(writer, 200, {"ok": False, "error": "曲名とアーティストを読み取れなかった"})
                t, a, link = got
                if not t and not link:
                    return await self._reply(writer, 200, {"ok": False, "error": "曲名とアーティストを読み取れなかった"})
                now = time.monotonic()
                if now - self.last.get((t, a), -1e9) < DUP_S:
                    return await self._reply(writer, 200, {"ok": True, "title": t, "artist": a, "dup": True})
                self.last[(t, a)] = now
                asyncio.create_task(self.on_song(t, a, link, raw))
                return await self._reply(writer, 200, {"ok": True, "title": t, "artist": a})
            return await self._reply(writer, 404, {"ok": False})
        except Exception:
            try:
                await self._reply(writer, 400, {"ok": False})
            except Exception:
                pass
        finally:
            try:
                writer.close()
            except Exception:
                pass

    async def _reply(self, writer, status, body, ctype="application/json; charset=utf-8"):
        data = (body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)).encode("utf-8")
        reason = {200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 413: "Too Large"}.get(status, "OK")
        writer.write(f"HTTP/1.1 {status} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {len(data)}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n".encode() + data)
        await writer.drain()
