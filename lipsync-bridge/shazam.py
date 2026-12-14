"""Shazam: name the song the DJ plays when the pool does not know it, and
find a music video for it on YouTube (docs/shazam-study.md).

- Recognition: the shazamio package (MIT) computes the fingerprint here
  and asks Shazam's (unofficial) recognition service.
- A press listens from that moment (like the Shazam app): queries at 4,
  7, 10 and 13 seconds of fresh audio, each over everything heard since
  the press. An answer counts when two queries name the same track at
  the same place (offset within 1.5s); a lone answer is offered without
  loading. Measured: degraded microphone audio can match a *cover* of the
  song once; two agreeing answers rule that out.
- Songs of the pool are answered at once from the pool's own detection.
- A match carries `offset` (seconds into the original recording at the
  start of the sample) and `timeskew` (about rate - 1). An MV can be
  shifted by its intro, so the bridge only uses the offset to narrow
  LipSync's search.
- Videos: YouTube search (yt-dlp, no download) with the Japanese and the
  English title, "live" and (anime) creditless queries; ranked for a VJ:
  official MVs, creditless openings and live footage first; covers,
  karaoke, fan edits out; still images (a jacket with the audio) are
  detected from YouTube's storyboard thumbnails and dropped.
"""
import asyncio
import io
import json
import re
import time
import unicodedata
import wave

import numpy as np

from library import song_key

SR = 16000
SAMPLE_S = 10.0          # audio sent per automatic request
MIN_SAMPLE_S = 4.0
LISTEN_AT_S = (4.0, 7.0, 10.0, 13.0)   # a press: query at these seconds of fresh audio
LISTEN_MAX_S = 12.0      # longest sample sent
PREROLL_S = 8.0          # a press also asks about the audio just before it
CACHE_S = 1800.0         # search results / storyboard checks kept this long (memory)
AGREE_OFFSET_S = 1.5
AUTO_GAP_S = 90.0
AUTO_CONFIRM_S = 6.0     # automatic: a second look this long after a match
AUTO_AFTER_PRESS_S = 120.0   # automatic looks pause after a press
# Shazam's service refuses more than about RATE_N recognitions per RATE_W
# seconds from one address (HTTP 429, measured 2026-12-14), and keeps
# refusing while it is asked again. shazamio retried 429s inside, which
# showed as 20s hangs and "Shazam に届かない". The bridge now counts its
# own requests and stops before the limit.
# Asking again while refused keeps the refusal going (measured: probes a
# minute apart stayed refused), so each refusal in a row doubles the
# silence, up to RATE_COOLDOWN_MAX_S; a success resets it.
RATE_N = 3
RATE_W = 75.0       # measured: 1 every 20s was refused once in 6; 1 every 12s half the time
RATE_COOLDOWN_S = 60.0
RATE_COOLDOWN_MAX_S = 600.0
STILL_MOTION = 12.0      # storyboard tile difference below this = still image
CHECK_N = 12             # candidates checked for motion
LIMIT = 8                # candidates shown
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
    if rms > 1e-6:
        y = y * min(60.0, 0.12 / rms)
    return np.tanh(y).astype(np.float32)   # soft limit: no hard clipping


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
            "timeskew": float(m.get("timeskew") or 0.0), "key": str(t.get("key") or t.get("title"))}


class RateLimited(Exception):
    """Shazam refused (HTTP 429), or our own count says it would."""


_clients = {}


def _client(language, country):
    """One client per language, kept (one connection pool), with no
    automatic retries: a retry of a refused request only prolongs the
    refusal."""
    key = (language, country)
    if key not in _clients:
        from aiohttp_retry import ExponentialRetry
        from shazamio import Shazam
        from shazamio.client import HTTPClient
        _clients[key] = Shazam(language=language, endpoint_country=country,
                               http_client=HTTPClient(retry_options=ExponentialRetry(attempts=1)))
    return _clients[key]


async def shazam_recognize(samples):
    """Default recognizer (network)."""
    import shazamio
    try:
        return await asyncio.wait_for(_client("ja-JP", "JP").recognize(wav_bytes(samples)), 15)
    except shazamio.RateLimited as e:
        raise RateLimited(str(e)) from e


async def shazam_english(key):
    """The track's English title and artist (one metadata request)."""
    import shazamio
    try:
        t = await asyncio.wait_for(_client("en-US", "US").track_about(int(key)), 10)
    except shazamio.RateLimited as e:
        raise RateLimited(str(e)) from e
    return (t or {}).get("title") or "", (t or {}).get("subtitle") or ""


class Budget:
    """At most n requests in any w seconds, and none while refused."""
    def __init__(self, n=RATE_N, w=RATE_W, clock=time.monotonic):
        self.n, self.w, self.clock = n, w, clock
        self.times = []
        self.blocked_until = 0.0
        self.cooldown = RATE_COOLDOWN_S

    def _prune(self):
        now = self.clock()
        self.times = [t for t in self.times if now - t < self.w]

    def free(self):
        self._prune()
        return 0 if self.clock() < self.blocked_until else self.n - len(self.times)

    def wait(self):
        """Seconds until one request may go."""
        self._prune()
        now = self.clock()
        w = max(0.0, self.blocked_until - now)
        if len(self.times) >= self.n:
            w = max(w, self.times[0] + self.w - now)
        return w

    def take(self):
        self.times.append(self.clock())

    def refused(self):
        self.blocked_until = self.clock() + self.cooldown
        self.cooldown = min(RATE_COOLDOWN_MAX_S, self.cooldown * 2)

    def ok(self):
        self.cooldown = RATE_COOLDOWN_S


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


SPLIT = re.compile(r"\s*(?:[\(（\[【〔「『].*?[\)）\]】〕」』]|\s[-–—/／~〜]\s|\s(?:feat\.?|ft\.)\s.*$)\s*", re.I)


def parts(title):
    """Pieces of a title worth searching alone: the name without what is
    in brackets or after a dash/slash ("アイドル (From 推しの子)" ->
    "アイドル", "推しの子"), and the bracketed text itself."""
    t = unicodedata.normalize("NFKC", title or "").strip()
    out = []
    main = SPLIT.sub(" ", t).strip()
    for p in [main] + re.findall(r"[\(（\[【〔「『](.*?)[\)）\]】〕」』]", t) + re.split(r"\s[-–—/／~〜]\s", t):
        p = re.sub(r"^(?:from|feat\.?|ft\.|tv ?size|ver\.?|version)\s*", "", p.strip(), flags=re.I).strip()
        if len(norm(p)) >= 2 and norm(p) != norm(t) and p not in out:
            out.append(p)
    return out[:3]


def titles(match):
    """The song's names to look for: Japanese and English (when known),
    and the main part of each (without brackets / subtitles)."""
    out = [match["title"]]
    en = match.get("title_en")
    if en and norm(en) != norm(match["title"]):
        out.append(en)
    for t in list(out):
        p = parts(t)
        if p and len(norm(p[0])) >= 3 and p[0] not in out:
            out.append(p[0])
    return out


def queries(match):
    """(query, kind) pairs. kind "nc": a creditless-video query, whose
    top results may omit the song's name (official anime channels title
    them by the anime)."""
    t, a = match["title"], match["artist"]
    en, en_a = match.get("title_en") or "", match.get("artist_en") or a
    q = [(f"{t} {a}", ""), (f"{t} {a} MV", ""), (f"{t} {a} live", "")]
    if en and norm(en) != norm(t):
        q += [(f"{en} {en_a}", ""), (f"{en} {en_a} live", "")]
    if is_anime(match):
        q.append((f"{t} ノンクレジット", "nc"))
    if FRANCHISE.search(f"{t} {a}"):
        q.append((f"{t} {a} LIVE ライブ映像", ""))
    # pieces of the title: alone with "MV" (and the artist)
    for p in parts(t) + (parts(en) if en else []):
        q.append((f"{p} {a} MV", ""))
        q.append((f"{p} MV", ""))
    seen, out = set(), []
    for x in q:
        if x[0].lower() not in seen:
            seen.add(x[0].lower())
            out.append(x)
    return out[:10]


REMIX = re.compile(r"remix|リミックス|bootleg|mashup|マッシュアップ|nightcore|speed ?up|(?<![a-z])edit\b", re.I)   # not the "edit" in "Non-Credit"
FANSUB = re.compile(r"eng ?sub|歌詞|romaji|ローマ字|中文|字幕|vietsub|sub español|kan/rom", re.I)
# Usually a still image with the audio: not wanted as a visual.
STILLISH = re.compile(r"official audio|\baudio\b|lyrics?|リリック|歌詞|visuali[sz]er|full album|試聴|xfd|クロスフェード|crossfade|jacket|ジャケット", re.I)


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
    artists = [norm(re.split(r"&|＆|feat\.?|ft\.|×|,|、", x or "")[0]) for x in (match["artist"], match.get("artist_en"))]
    artists = [x for x in artists if x]
    by_artist = any(x in nc for x in artists)
    named_artist = by_artist or any(x in nt for x in artists)
    t_ok = quoted = False
    for name in titles(match):
        song = norm(name)
        if song and (song in nt or (len(song) > 8 and song[:8] in nt)):
            # Short names ("アイドル", "Idol") also appear in other songs'
            # names: then quoted 「...」/"..." or with the artist.
            q = bool(re.search(r"[「『\"“]\s*" + re.escape(unicodedata.normalize("NFKC", name).lower()) + r"\s*[」』\"”]",
                               unicodedata.normalize("NFKC", title).lower()))
            if len(song) > 6 or q or named_artist:
                t_ok, quoted = True, quoted or q
    official_ch = bool(LABEL.search(ch)) or "official" in ch.lower() or "公式" in ch or by_artist
    # a creditless video titled by the anime only; one that quotes a song
    # name (another season's opening) is not it
    known = [norm(x) for x in titles(match) + list(match.get("anime") or [])]
    quoted = [norm(q) for q in re.findall(r"[「『\"“](.+?)[」』\"”]", unicodedata.normalize("NFKC", title))]
    other_song = any(q and not any(k and (k in q or q in k) for k in known) for q in quoted)
    # the anime's other songs (anison.info): a video naming one of them is
    # another opening/ending; one naming no song is trusted only when the
    # anime has no other song
    others = [norm(x) for x in match.get("anime_other") or [] if len(norm(x)) >= 3]
    if others and any(o in nt for o in others) and not t_ok:
        return None
    nc_ok = (e.get("_kind") == "nc" and e.get("_rank", 9) < 3 and CREDITLESS.search(title) and official_ch
             and not other_song and not others)
    if not (t_ok or nc_ok):
        return None
    s = 10.0
    if by_artist:
        s += 4
    elif named_artist:
        s += 1
    if quoted:
        s += 1
    if OFFICIAL.search(title) and not STILLISH.search(title):
        s += 4
    if CREDITLESS.search(title):
        s += 5
    elif OPED.search(title) and is_anime(match):
        s += 2
    if official_ch:
        s += 3
    elif FANSUB.search(title):
        s -= 4     # a re-upload with subtitles
    if LIVE.search(title):
        s += 4     # live footage is what the VJ wants
    if STILLISH.search(title):
        s -= 8
    if REMIX.search(title) and not REMIX.search(match["title"]):
        s -= 6
    if ch.endswith(" - Topic") or ch.endswith("- トピック"):
        s -= 12    # a still image
    if dur and 72 <= dur <= 100 and CREDITLESS.search(title):
        s += 1     # TV-size opening/ending
    return s


def rank(entries, match, limit=None):
    """A video found by several queries keeps its best score (a creditless
    opening may come low in one search and first in another)."""
    best, out = {}, []
    for e in entries:
        vid = e.get("id")
        if not vid or len(vid) != 11:
            continue
        s = score_entry(e, match)
        if s is None:
            continue
        if vid in best:
            if s > best[vid]["score"]:
                best[vid]["score"] = s
            continue
        best[vid] = {"id": vid, "title": e.get("title") or "", "channel": e.get("channel") or e.get("uploader") or "",
                     "duration": e.get("duration"), "score": s, "order": len(out)}
        out.append(best[vid])
    out.sort(key=lambda c: (-c["score"], c["order"]))
    for c in out:
        del c["order"]
    return out[:limit] if limit else out


def ytsearch(query, n=SEARCH_N):
    """Flat YouTube search through yt-dlp (no video is fetched)."""
    import yt_dlp
    import tools
    with yt_dlp.YoutubeDL(tools._ydl_opts(extract_flat="in_playlist", skip_download=True)) as ydl:
        info = ydl.extract_info(f"ytsearch{n}:{query}", download=False)
    return list(info.get("entries") or [])


def motion(video_id):
    """How much the picture changes: YouTube keeps three frames of every
    video (thumbnails 1/2/3.jpg, taken at about 1/4, 1/2 and 3/4 of it);
    the median difference between them. Measured: a still image (jacket
    + audio, lyric slides) 2-3; music videos, anime openings, live
    footage 30-120. Three small images (~0.5s) instead of the storyboard
    via the YouTube player (~2.5s), and no player request at all.
    None when it cannot be told."""
    import concurrent.futures
    import urllib.request
    import av

    def img(k):
        data = urllib.request.urlopen(f"https://i.ytimg.com/vi/{video_id}/{k}.jpg", timeout=5).read()
        with av.open(io.BytesIO(data)) as c:
            return next(c.decode(video=0)).to_ndarray(format="gray").astype(np.float32)
    with concurrent.futures.ThreadPoolExecutor(3) as ex:
        ims = list(ex.map(img, (1, 2, 3)))
    h = min(i.shape[0] for i in ims)
    w = min(i.shape[1] for i in ims)
    ims = [i[:h, :w] for i in ims]
    return float(np.median([np.abs(ims[x] - ims[y]).mean() for x, y in ((0, 1), (1, 2), (0, 2))]))


_motion_cache = {}


def cached_motion(fn):
    """motion() remembered per video for CACHE_S (the same MVs come up
    for the same song)."""
    def wrapped(vid):
        hit = _motion_cache.get(vid)
        if hit and time.monotonic() - hit[1] < CACHE_S:
            return hit[0]
        m = fn(vid)
        _motion_cache[vid] = (m, time.monotonic())
        return m
    return wrapped


GENERIC = re.compile(r"^(?:official|music ?video|mv|pv|op|ed|opening|ending|ノンクレジット|non-?credit|creditless|full|tv ?size|"
                     r"lyric|lyrics|live|ライブ|映像|主題歌|オープニング|エンディング|テーマ|theme|anime|アニメ|tvアニメ|ver\.?)$", re.I)


def anime_titles(entries, match):
    """Anime a song belongs to, read from the first search results:
    official anime channels title their videos by the anime
    (「【推しの子】ノンクレジットOP」, "【OSHI NO KO】 OP Theme “Idol”",
    「TVアニメ『呪術廻戦』…」). From results that name the song (or are
    creditless/opening videos), the bracketed names other than the song
    and the artist; most frequent first."""
    names = {}
    song_keys = [norm(t) for t in titles(match)]
    artist = norm(match.get("artist") or "")
    for e in entries:
        t = unicodedata.normalize("NFKC", e.get("title") or "")
        nt = norm(t)
        about_song = any(k and k in nt for k in song_keys)
        if not about_song:
            continue
        # "TVアニメ「X」" / "TV Anime「X」" says it outright; other brackets
        # count only on an opening/ending/creditless video
        explicit = re.findall(r"(?:TV ?アニメ|テレビアニメ|TV ?Anime|アニメ)\s*[「『【]([^」』】]{2,40})[」』】]", t, re.I)
        found = [(x, 2) for x in explicit]
        if OPED.search(t) or CREDITLESS.search(t):
            found += [(next(x for x in g if x), 1) for g in re.findall(r"【([^】]{2,40})】|『([^』]{2,40})』", t)]
        for name, weight in found:
            name = name.strip()
            name = re.sub(r"^(?:TVアニメ|テレビアニメ|アニメ|劇場版)\s*", "", name).strip("『』「」 ")
            nn = norm(name)
            if (len(nn) < 2 or GENERIC.match(name) or nn in song_keys or (artist and artist in nn)
                    or any(k and k in nn for k in song_keys) or EXCLUDE.search(name) or LIVE.search(name)
                    or CREDITLESS.search(name) or OPED.search(name) or OFFICIAL.search(name)
                    or re.search(r"歌詞|lyrics?|full|ver\.?|翻譯|翻訳|sub|\d{4}", name, re.I)):
                continue
            names[name] = names.get(name, 0) + weight
    # said outright once, or seen on two videos: a stray name is not used
    return [n for n, w in sorted(names.items(), key=lambda kv: -kv[1]) if w >= 2][:2]


def anime_queries(names, match):
    out = []
    for n in names:
        out += [(f"{n} ノンクレジット", "nc"), (f"{n} OP ED {match['title']}", "")]
    return out


async def _search_all(qs, search):
    results = await asyncio.gather(*[asyncio.to_thread(search, q) for q, _ in qs], return_exceptions=True)
    entries = []
    for (q, kind), r in zip(qs, results):
        if isinstance(r, list):
            for k, e in enumerate(r):
                entries.append(dict(e, _kind=kind, _rank=k))
    return entries


async def _moving(ranked, motion_fn, limit):
    """Drop still images among the best few (checked side by side)."""
    if motion_fn is None:
        return ranked[:limit]
    top = ranked[:CHECK_N]
    mf = cached_motion(motion_fn)
    ms = await asyncio.gather(*[asyncio.wait_for(asyncio.to_thread(mf, c["id"]), 8) for c in top], return_exceptions=True)
    out = []
    for c, m in zip(top, ms):
        m = m if isinstance(m, float) else None
        if m is not None and m < STILL_MOTION:
            continue
        c = dict(c, motion=None if m is None else round(m, 1))
        if m is None:
            c["score"] -= 2   # unknown: below the ones seen moving
        out.append(c)
    out.sort(key=lambda c: -c["score"])
    return out[:limit]


async def find_videos(match, search=ytsearch, motion_fn=motion, limit=LIMIT, on_partial=None, known_anime=None):
    """Two waves: the song's own queries, then - when the results show the
    song belongs to an anime - queries by the anime's name (openings and
    endings are often only found that way). on_partial(candidates, more)
    gets the first wave's list as soon as it is ready. known_anime (from
    anime-songs.csv): its queries go into the first wave, no second wave."""
    if known_anime:
        match["anime"] = list(known_anime)
        entries = await _search_all(queries(match) + anime_queries(known_anime, match), search)
        out = await _moving(rank(entries, dict(match, genre=match.get("genre") or "Anime")), motion_fn, limit)
        if on_partial:
            on_partial(out, False)
        return out
    entries = await _search_all(queries(match), search)
    first = await _moving(rank(entries, match), motion_fn, limit)
    names = anime_titles(entries, match)
    match["anime"] = names
    if on_partial:
        on_partial(first, bool(names))
    if not names:
        return first
    entries += await _search_all(anime_queries(names, match), search)
    return await _moving(rank(entries, dict(match, genre=match.get("genre") or "Anime")), motion_fn, limit)


# ---------- service ----------

def agree(a, b):
    return a["key"] == b["key"] and a["offset"] is not None and b["offset"] is not None and abs(a["offset"] - b["offset"]) < AGREE_OFFSET_S


class ShazamService:
    """Presses listen from the press; one listening at a time (a press
    while one runs gets its answer: one microphone, one song).

    Faster answers:
    - the audio just before the press is asked about at once (pre-roll);
      the first look after the press can then confirm it (about 4s);
    - the video search starts on the first answer, while the second
      look confirms it, and results are kept per song (CACHE_S);
    - the pool, checked all along, answers at once when it knows the song
      (the caller passes pool()).
    Every request counts against the shared Budget (presses and the
    automatic mode): when it is used up a press says so ("rate", with the
    seconds to wait) instead of sending what Shazam would refuse."""
    def __init__(self, recognize=shazam_recognize, search=ytsearch, clock=time.monotonic,
                 english=shazam_english, motion_fn=motion, listen_at=LISTEN_AT_S, save_dir=None, preroll=PREROLL_S,
                 budget=None):
        self.recognize = recognize
        self.search = search
        self.clock = clock
        self.english = english
        self.motion_fn = motion_fn
        self.listen_at = listen_at
        self.save_dir = save_dir
        self.preroll = preroll
        self.lock = asyncio.Lock()
        self.running = None        # the listening in progress (a Task)
        self.next_auto = 0.0
        self.backoff = AUTO_GAP_S
        self.videos = {}           # track key -> (Task of (title_en, candidates), time)
        self.budget = budget or Budget(clock=clock)
        from library import Library
        self.library = Library(save_dir)
        self.english_cache = {}    # track key -> (title_en, artist_en)
        self.last_press = -1e9

    def _save(self, x):
        """Keep the last sample sent (bridge data folder) to check what
        Shazam heard. Overwritten each time; never sent anywhere else."""
        if not self.save_dir:
            return
        try:
            import os
            with open(os.path.join(self.save_dir, "shazam-last.wav"), "wb") as f:
                f.write(wav_bytes(x))
        except OSError:
            pass

    async def _ask(self, x):
        if self.budget.free() <= 0:
            raise RateLimited("own limit")
        y = prepare(x)
        self._save(y)
        self.budget.take()
        try:
            res = await self.recognize(y)
        except RateLimited:
            self.budget.refused()
            raise
        self.budget.ok()
        return parse_match(res)

    async def _english(self, key):
        """English title: remembered per song; asked only when a request
        is left for the listening after it."""
        if key in self.english_cache:
            return self.english_cache[key]
        if not (self.english and str(key).isdigit()) or self.budget.free() < 2:
            return "", ""
        self.budget.take()
        try:
            out = await self.english(key)
        except RateLimited:
            self.budget.refused()
            return "", ""
        except Exception:
            return "", ""
        self.english_cache[key] = out
        return out

    async def _find(self, m, part):
        en, en_a = await self._english(m["key"])
        mm = dict(m, title_en=en, artist_en=en_a)
        known = self.library.anime_for(titles(mm), m["artist"])
        if known:
            mm["anime_other"] = self.library.other_songs(known, m["title"])
        try:
            cands = await find_videos(mm, self.search, self.motion_fn, on_partial=part, known_anime=known)
        except Exception as e:
            return en, [], f"{type(e).__name__}: {e}"[-200:]
        m["anime"] = mm.get("anime") or []
        if not known and m["anime"]:
            self.library.learn_anime(m["title"], m["artist"], m["anime"])
        return en, cands, None

    def _videos(self, m):
        """The search for this song: started once, shared, kept CACHE_S in
        memory and for good in shazam-library.json (the same songs come
        back at the next event: their videos are there at once).
        Returns (final task, first-wave future)."""
        from library import song_key
        lib = self.library.get_videos(song_key(m["title"], m["artist"]))
        if lib and lib.get("cands") and m["key"] not in self.videos:
            loop = asyncio.get_running_loop()
            task, first = loop.create_future(), loop.create_future()
            task.set_result((lib.get("title_en", ""), lib["cands"], None))
            first.set_result(None)
            self.videos[m["key"]] = (task, self.clock(), first)
            return task, first
        hit = self.videos.get(m["key"])
        if hit and (self.clock() - hit[1] < CACHE_S) and not (hit[0].done() and not hit[0].result()[1]):
            return hit[0], hit[2]
        first = asyncio.get_running_loop().create_future()

        def part(cands, more):
            if not first.done():
                first.set_result((cands, more))
        task = asyncio.ensure_future(self._find(m, part))
        task.add_done_callback(lambda t: first.done() or first.set_result(None))

        def keep(t):
            if not t.cancelled() and t.exception() is None:
                en, cands, err = t.result()
                if not err:
                    self.library.put_videos(song_key(m["title"], m["artist"]), m["title"], m["artist"], en,
                                            m.get("anime"), cands)
        task.add_done_callback(keep)
        self.videos[m["key"]] = (task, self.clock(), first)
        return task, first

    def with_picks(self, m, cands):
        """Videos the VJ picked for this song before come first, marked."""
        picked = self.library.picked(m["title"], m["artist"])
        out = []
        for c in cands:
            c = dict(c)
            n = picked.get(c["id"], 0)
            if n:
                c["picked"] = n
                c["score"] = c.get("score", 0) + 20 + n
            out.append(c)
        out.sort(key=lambda c: -c.get("score", 0))
        return out

    async def candidates(self, m):
        """As soon as the first wave is ready: (title_en, candidates, error,
        final task or None). The final task (more candidates found by the
        anime's name) is returned only while it still runs."""
        task, first = self._videos(m)
        got = await first
        if got is None or task.done():
            en, cands, err = await task
            return en, self.with_picks(m, cands), err, None
        cands, more = got
        en = self.english_cache.get(m["key"], ("", ""))[0]
        return en, self.with_picks(m, cands), None, (task if more else None)

    async def _answer(self, m, t0, confirmed):
        rate = 1.0 + m["timeskew"] if abs(m["timeskew"]) < 0.12 else 1.0
        out = {"found": True, "confirmed": confirmed, "title": m["title"], "artist": m["artist"], "genre": m["genre"],
               "pos": (m["offset"] or 0.0), "t": t0, "rate": rate, "has_pos": m["offset"] is not None}
        en, cands, err, final = await self.candidates(m)
        out["title_en"], out["candidates"] = en, cands
        out["more"] = final is not None
        out["_final"] = final      # the caller sends the longer list when it is ready
        if err:
            out["search_error"] = err
        return out

    async def listen(self, audio, progress=None, pool=None):
        """A press: listen from now. audio() -> (samples, samples_t);
        pool() -> an answer when the pool knows the song, else None."""
        if self.running and not self.running.done():
            return await asyncio.shield(self.running)
        self.running = asyncio.ensure_future(self._listen(audio, progress, pool))
        return await asyncio.shield(self.running)

    async def _listen(self, audio, progress, pool):
        async with self.lock:
            t_press = self.last_press = self.clock()
            seen = []
            last_err = None
            pre = None
            samples, st = audio()
            if self.budget.free() <= 0 and not (pool and pool()):
                return {"found": False, "error": "rate", "retry": round(self.budget.wait())}
            # the pre-roll only when a look after the press can follow it
            if self.preroll and self.budget.free() >= 2 and st is not None and self.clock() - st < 1.5 and len(samples) >= int(self.preroll * SR):
                x = samples[-int(self.preroll * SR):]
                if float(np.sqrt(np.mean(x ** 2))) >= 0.0005:
                    pre = (asyncio.ensure_future(self._ask(x)), st - len(x) / SR)

            def consider(m, t0):
                """Add an answer; the confirmed one when two agree."""
                m["t0"] = t0
                self._videos(m)          # start the search now
                for o in seen:
                    if agree(o, dict(m, offset=(m["offset"] or 0) - (t0 - o["t0"]) * (1.0 + m["timeskew"]))):
                        return m
                seen.append(m)
                return None

            async def take_pre():
                nonlocal pre
                if pre and pre[0].done():
                    task, t0 = pre
                    pre = None
                    try:
                        m = task.result()
                    except Exception:
                        m = None
                    if m:
                        return consider(m, t0)
                return None

            for at in self.listen_at:
                while True:
                    if pool:
                        p = pool()
                        if p:
                            return p
                    hit = await take_pre()
                    if hit:
                        return await self._answer(hit, hit["t0"], True)
                    samples, st = audio()
                    if st is None or self.clock() - st > 1.5:
                        return {"found": False, "error": "noaudio"}
                    if st - t_press >= at:
                        break
                    await asyncio.sleep(0.1)
                n = int(min(st - t_press, LISTEN_MAX_S) * SR)
                x = samples[-n:]
                t0 = st - len(x) / SR
                if progress:
                    await progress(round(at))
                if float(np.sqrt(np.mean(x ** 2))) < 0.0005:
                    last_err = "silent"
                    continue
                if self.budget.free() <= 0 and self.budget.wait() > 6:
                    break        # out of requests: answer with what we have
                if self.budget.free() <= 0:
                    await asyncio.sleep(self.budget.wait())
                try:
                    m = await self._ask(x)
                except RateLimited:
                    if seen:
                        break
                    return {"found": False, "error": "rate", "retry": round(self.budget.wait())}
                except Exception as e:
                    return {"found": False, "error": "network", "msg": f"{type(e).__name__}: {e}"[-200:]}
                if pre and not pre[0].done():
                    try:
                        await asyncio.wait_for(asyncio.shield(pre[0]), 3)
                    except Exception:
                        pass
                hit = await take_pre()
                if hit:
                    return await self._answer(hit, hit["t0"], True)
                if not m:
                    last_err = last_err or "nomatch"
                    continue
                hit = consider(m, t0)
                if hit:
                    return await self._answer(hit, t0, True)
            if seen:
                # one answer only (or answers that disagree): offer, not load
                keys = [o["key"] for o in seen]
                best = max(seen, key=lambda o: keys.count(o["key"]))
                return await self._answer(best, best["t0"], False)
            return {"found": False, "error": last_err or "nomatch"}

    async def identify(self, samples, samples_t, auto=False):
        """Automatic look at the last SAMPLE_S (no waiting); a match is
        confirmed by a second look AUTO_CONFIRM_S later."""
        async with self.lock:
            if samples_t is None or len(samples) < int(MIN_SAMPLE_S * SR):
                return {"found": False, "error": "short"}
            if self.clock() - samples_t > 1.5:
                return {"found": False, "error": "noaudio"}
            x = samples[-int(SAMPLE_S * SR):]
            t0 = samples_t - len(x) / SR
            if float(np.sqrt(np.mean(x ** 2))) < 0.004:
                return {"found": False, "error": "silent"}
            try:
                m = await self._ask(x)
            except RateLimited:
                self.next_auto = self.clock() + max(AUTO_GAP_S, self.budget.wait() + RATE_W)
                return {"found": False, "error": "rate"}
            except Exception as e:
                self.backoff = min(BACKOFF_MAX_S, self.backoff * 2)
                self.next_auto = self.clock() + self.backoff
                return {"found": False, "error": "network", "msg": f"{type(e).__name__}: {e}"[-200:]}
            self.backoff = AUTO_GAP_S
            if not m:
                return {"found": False, "error": "nomatch"}
            m["t0"] = t0
            return {"found": False, "error": "pending", "match": m}

    async def confirm(self, first, samples, samples_t):
        """Second automatic look: the same track, moved on by the time
        that passed. Returns the answer or a not-found."""
        async with self.lock:
            x = samples[-int(SAMPLE_S * SR):]
            t0 = samples_t - len(x) / SR
            try:
                m = await self._ask(x)
            except RateLimited:
                return {"found": False, "error": "rate"}
            except Exception as e:
                return {"found": False, "error": "network", "msg": f"{type(e).__name__}: {e}"[-200:]}
            if m and agree(first, dict(m, offset=(m["offset"] or 0) - (t0 - first["t0"]) * 1.0)):
                return await self._answer(m, t0, True)
            return {"found": False, "error": "unconfirmed"}

    def auto_due(self):
        """Automatic looks use only a full budget (a press always finds
        room) and wait AUTO_AFTER_PRESS_S after a press."""
        return (self.clock() >= self.next_auto and not self.lock.locked() and self.budget.free() >= self.budget.n
                and self.clock() - self.last_press > AUTO_AFTER_PRESS_S)

    def auto_done(self):
        self.next_auto = self.clock() + max(AUTO_GAP_S, self.backoff)
