"""Shazam: name the song the DJ plays when the pool does not know it, and
find its music video on YouTube (docs/shazam-study.md).

- Recognition uses the shazamio package (MIT): the audio fingerprint is
  computed locally and sent to Shazam's (unofficial) recognition service.
  The bridge already keeps the last seconds of the microphone, so a
  request is answered from audio heard *before* the press: no waiting.
- A match carries `offset` (seconds into the original recording at the
  start of the sample) and `timeskew` (how much faster it plays, about
  rate - 1). Measured: the offset is exact to the recording; an MV can
  be shifted by its intro (0.8s in the song tried), so the bridge only
  uses it to narrow LipSync's search, never as the final position.
- Video search: yt-dlp's YouTube search (no download), then our own
  ranking: official MVs and creditless anime openings/endings first,
  covers / karaoke / fan edits out, live videos of 2.5D franchises kept.
- Rate limits: one request at a time; a press within MANUAL_REUSE_S of
  the last answer gets that answer (the microphone heard the same song);
  automatic requests are spaced AUTO_GAP_S and back off after errors.
"""
import asyncio
import io
import re
import time
import unicodedata
import wave

import numpy as np

SR = 16000
SAMPLE_S = 10.0          # audio sent per request (Shazam needs about 3-12s)
MIN_SAMPLE_S = 4.0
MANUAL_REUSE_S = 8.0
AUTO_GAP_S = 40.0
BACKOFF_MAX_S = 600.0
SEARCH_N = 8             # results per search query

# ---------- recognition ----------


def wav_bytes(x):
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype(np.int16).tobytes())
    return b.getvalue()


def prepare(x):
    """Microphone audio for Shazam: rumble removed (first-order high-pass
    at about 70Hz) and brought to a steady level."""
    x = np.asarray(x, dtype=np.float32)
    if not len(x):
        return x
    a = float(np.exp(-2 * np.pi * 70 / SR))
    # y[n] = a * (y[n-1] + x[n] - x[n-1])
    y = a * _iir1(np.diff(x, prepend=x[0]).astype(np.float64), a)
    rms = float(np.sqrt(np.mean(y ** 2)))
    if rms > 1e-5:
        y = y * min(20.0, 0.16 / rms)
    return np.clip(y, -0.95, 0.95).astype(np.float32)


def _iir1(d, a, block=256):
    """y[n] = a*y[n-1] + d[n], in short blocks (no per-sample loop)."""
    out = np.empty(len(d))
    p_all = a ** np.arange(block)
    carry = 0.0
    for s in range(0, len(d), block):
        seg = d[s:s + block]
        p = p_all[:len(seg)]
        acc = np.cumsum(seg / p) * p + carry * a * p
        out[s:s + len(seg)] = acc
        carry = acc[-1]
    return out


def parse_match(res):
    """Shazam's answer -> {title, artist, genre, offset, timeskew} or None."""
    t = (res or {}).get("track") or {}
    if not t.get("title"):
        return None
    m = ((res or {}).get("matches") or [{}])[0] or {}
    genre = ((t.get("genres") or {}).get("primary")) or ""
    return {"title": t.get("title", ""), "artist": t.get("subtitle", ""), "genre": genre,
            "offset": float(m["offset"]) if m.get("offset") is not None else None,
            "timeskew": float(m.get("timeskew") or 0.0), "key": t.get("key")}


async def shazam_recognize(samples):
    """Default recognizer (network)."""
    from shazamio import Shazam
    sh = Shazam(language="ja-JP", endpoint_country="JP")
    return await asyncio.wait_for(sh.recognize(wav_bytes(samples)), 20)


# ---------- video search and ranking ----------

def norm(s):
    s = unicodedata.normalize("NFKC", s or "").lower()
    return re.sub(r"[\s\-_・·,.!?！？'\"“”‘’()（）\[\]【】「」『』/／&＆:：~〜]+", "", s)


# Not the song as released: covers, karaoke, fan edits, game charts...
EXCLUDE = re.compile(
    r"歌ってみた|弾いてみた|叩いてみた|踊ってみた|演奏してみた|cover|カバー|covered|karaoke|カラオケ|off ?vocal|instrumental|"
    r"inst\b|piano|ピアノ|guitar|ギター|drum|ドラム|オルゴール|music ?box|8bit|nightcore|slowed|reverb|sped ?up|8d audio|"
    r"耐久|1 ?hour|1時間|作業用|メドレー|medley|reaction|リアクション|mmd|amv|\bmad\b|譜面|太鼓|ビートセイバー|beat ?saber|"
    r"ai ?cover|ai歌|vtuber|切り抜き|tiktok|shorts", re.I)
# What a VJ wants: the official video, or the creditless opening/ending.
OFFICIAL = re.compile(r"official|music ?video|\bmv\b|\bpv\b|公式|ミュージックビデオ|lyric ?video|リリックビデオ", re.I)
CREDITLESS = re.compile(r"ノンクレジット|non-?credit|creditless|clean (opening|ending)|\bnc ?(op|ed)\b|\bncop|\bnced", re.I)
OPED = re.compile(r"\bop\b|\bed\b|opening|ending|オープニング|エンディング|主題歌", re.I)
LIVE = re.compile(r"\blive\b|ライブ|live ?ver|ライヴ", re.I)
# 2.5D franchises: their live footage is the act itself, keep it.
FRANCHISE = re.compile(
    r"ラブライブ|love ?live|蓮ノ空|liella|aqours|虹ヶ咲|μ's|bang ?dream|バンドリ|mygo|roselia|poppin'?party|"
    r"アイドルマスター|アイマス|idolm@ster|シャニマス|学マス|初星学園|ウマ娘|プロセカ|プロジェクトセカイ|"
    r"ヒプノシスマイク|d4dj|あんスタ|あんさんぶる|うたプリ|ナナシス|ゾンビランドサガ", re.I)
LABEL = re.compile(
    r"lantis|ランティス|aniplex|アニプレックス|king ?records|キングレコード|pony ?canyon|ポニーキャニオン|flying ?dog|"
    r"sony ?music|ソニーミュージック|avex|エイベックス|victor|ビクター|universal|ユニバーサル|warner|ワーナー|"
    r"bandai ?namco|バンダイナムコ|toho ?animation|東宝|kadokawa|カドカワ|nbc ?universal|columbia|コロムビア|"
    r"vevo|tokuma|徳間|teichiku|テイチク|being|添付", re.I)


def is_anime(match):
    g = (match.get("genre") or "").lower()
    return "anime" in g or "アニメ" in g


def queries(match):
    t, a = match["title"], match["artist"]
    q = [f"{t} {a}", f"{t} {a} MV"]
    if is_anime(match):
        q.append(f"{t} ノンクレジット")
    if FRANCHISE.search(f"{t} {a}"):
        q.append(f"{t} {a} LIVE")
    return q


REMIX = re.compile(r"remix|リミックス|bootleg|mashup|マッシュアップ|visuali[sz]er|nightcore|speed ?up|edit\b", re.I)
FANSUB = re.compile(r"eng ?sub|lyrics|歌詞|romaji|ローマ字|中文|字幕|vietsub|sub español|kan/rom", re.I)


def score_entry(e, match):
    """Rank a search result for the VJ; None = not a candidate."""
    title = e.get("title") or ""
    ch = e.get("channel") or e.get("uploader") or ""
    both = f"{title} {ch}"
    dur = e.get("duration")
    if EXCLUDE.search(title):
        return None
    if dur and (dur < 45 or dur > 900):
        return None
    nt, nc = norm(title), norm(ch)
    song = norm(match["title"])
    artist = norm(re.split(r"&|＆|feat\.?|ft\.|×|,|、", match["artist"] or "")[0])
    by_artist = bool(artist) and artist in nc
    named_artist = bool(artist) and (artist in nt or by_artist)
    # The song's name must appear. Short names ("アイドル") also appear in
    # other songs' names: then it must be quoted 「...」 or come with the
    # artist.
    quoted = bool(re.search(r"[「『\"“]\s*" + re.escape(unicodedata.normalize("NFKC", match["title"]).lower()) + r"\s*[」』\"”]",
                            unicodedata.normalize("NFKC", title).lower()))
    if song and song not in nt and not (len(song) > 8 and song[:8] in nt):
        return None
    if len(song) <= 6 and not (quoted or named_artist):
        return None
    s = 10.0
    if by_artist:
        s += 4
    elif named_artist:
        s += 1
    if quoted:
        s += 1
    if OFFICIAL.search(title):
        s += 4
    if CREDITLESS.search(title):
        s += 5
    elif OPED.search(title) and is_anime(match):
        s += 2
    official_ch = bool(LABEL.search(ch)) or "official" in ch.lower() or "公式" in ch or by_artist
    if official_ch:
        s += 3
    elif FANSUB.search(title):
        s -= 4     # a re-upload with subtitles
    if REMIX.search(title) and not REMIX.search(match["title"]):
        s -= 6
    if LIVE.search(title):
        s += 1 if FRANCHISE.search(both + " " + match["artist"]) else -3
    if ch.endswith(" - Topic") or ch.endswith("- トピック"):
        s -= 6   # a still image: useless as a visual
    if dur and 72 <= dur <= 100 and CREDITLESS.search(title):
        s += 1   # TV-size opening/ending
    return s


def rank(entries, match, limit=5):
    seen, out = set(), []
    for e in entries:
        vid = e.get("id")
        if not vid or len(vid) != 11 or vid in seen:
            continue
        seen.add(vid)
        s = score_entry(e, match)
        if s is not None:
            out.append({"id": vid, "title": e.get("title") or "", "channel": e.get("channel") or e.get("uploader") or "",
                        "duration": e.get("duration"), "score": s, "order": len(out)})
    out.sort(key=lambda c: (-c["score"], c["order"]))
    for c in out:
        del c["order"]
    return out[:limit]


def ytsearch(query, n=SEARCH_N):
    """Flat YouTube search through yt-dlp (no video is fetched)."""
    import yt_dlp
    import tools
    with yt_dlp.YoutubeDL(tools._ydl_opts(extract_flat="in_playlist", skip_download=True)) as ydl:
        info = ydl.extract_info(f"ytsearch{n}:{query}", download=False)
    return list(info.get("entries") or [])


async def find_videos(match, search=ytsearch):
    qs = queries(match)
    results = await asyncio.gather(*[asyncio.to_thread(search, q) for q in qs], return_exceptions=True)
    entries = []
    for r in results:
        if isinstance(r, list):
            entries.extend(r)
    return rank(entries, match)


# ---------- service ----------

class ShazamService:
    """One request at a time, answers shared, automatic use paced."""
    def __init__(self, recognize=shazam_recognize, search=ytsearch, clock=time.monotonic):
        self.recognize = recognize
        self.search = search
        self.clock = clock
        self.lock = asyncio.Lock()
        self.last = None          # last answer (dict), with "t"
        self.next_auto = 0.0
        self.backoff = AUTO_GAP_S

    def sample(self, samples, samples_t):
        """The last SAMPLE_S of audio and the time of its first sample."""
        if samples_t is None or len(samples) < int(MIN_SAMPLE_S * SR):
            return None, None
        x = samples[-int(SAMPLE_S * SR):]
        return x, samples_t - len(x) / SR

    async def identify(self, samples, samples_t, auto=False):
        """{found, title, artist, genre, pos, t, rate, candidates, error}.
        pos is the position in the original recording at bridge time t."""
        async with self.lock:
            now = self.clock()
            if self.last and now - self.last["t_answer"] < MANUAL_REUSE_S and not auto:
                return dict(self.last, reused=True)
            x, t0 = self.sample(samples, samples_t)
            if x is None:
                return {"found": False, "error": "short"}
            if float(np.sqrt(np.mean(x ** 2))) < 0.004:
                return {"found": False, "error": "silent"}
            try:
                res = await self.recognize(prepare(x))
            except Exception as e:
                self.backoff = min(BACKOFF_MAX_S, self.backoff * 2)
                self.next_auto = self.clock() + self.backoff
                return {"found": False, "error": "network", "msg": f"{type(e).__name__}: {e}"[-200:]}
            self.backoff = AUTO_GAP_S
            m = parse_match(res)
            if not m:
                out = {"found": False, "error": "nomatch", "t_answer": self.clock()}
                self.last = out
                return dict(out)
            rate = 1.0 + m["timeskew"] if abs(m["timeskew"]) < 0.12 else 1.0
            out = {"found": True, "title": m["title"], "artist": m["artist"], "genre": m["genre"],
                   "pos": (m["offset"] or 0.0), "t": t0, "rate": rate, "has_pos": m["offset"] is not None}
            try:
                out["candidates"] = await find_videos(m, self.search)
            except Exception as e:
                out["candidates"] = []
                out["search_error"] = f"{type(e).__name__}: {e}"[-200:]
            out["t_answer"] = self.clock()
            self.last = out
            return dict(out)

    def auto_due(self):
        return self.clock() >= self.next_auto and not self.lock.locked()

    def auto_done(self):
        self.next_auto = self.clock() + max(AUTO_GAP_S, self.backoff)
