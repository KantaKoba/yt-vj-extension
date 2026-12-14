"""Shazam tests (no network: Shazam, the YouTube search and the
storyboard check are faked).

1. ranking: official MV, creditless OP and live footage first; covers,
   karaoke, other songs with the same short name out; audio-only and
   lyric uploads, Topic stills, remixes down; English titles match too
2. still images: candidates whose storyboard does not move are dropped
3. a press listens from the press: answers only when two looks agree
   (a one-off cover match is not taken); a lone answer is offered as
   unconfirmed; stopped audio is reported; a second press joins.
   Faster: the pre-roll (8s before the press) can confirm at the first
   look; the search starts on the first answer and is reused for the
   same song; the pool answers as soon as it knows the song
4. automatic: a match is shown only after a second look agrees
5. Shazam's rate limit (about 3 recognitions a minute, HTTP 429): our own
   count stops before it; a refusal is not retried and quiets the bridge
   for the cool-down; automatic looks leave room for a press; the
   English title is remembered and skipped when requests are short
6. bridge over WebSocket: progress, answer to the pressing deck, the
   LipSync hint; a pool song is answered at once from the pool
Run: python -B test_shazam.py
"""
import asyncio
import json
import os
import socket
import sys
import tempfile
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.join(HERE, "..", "..", ".tmp")
os.makedirs(TMP, exist_ok=True)
os.environ["YTVJ_LIPSYNC_CACHE"] = tempfile.mkdtemp(prefix="lipsync-shazam-", dir=TMP)

import bridge as B  # noqa: E402
import shazam  # noqa: E402
import tools  # noqa: E402
from features import extract, SR  # noqa: E402
from test_matcher import make_ref_audio  # noqa: E402

failed = 0


def check(name, ok, extra=""):
    global failed
    print(("PASS  " if ok else "FAIL  ") + name + (f"  ({extra})" if extra else ""))
    failed += 0 if ok else 1


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


# 1. ranking
match = {"title": "アイドル", "artist": "YOASOBI", "genre": "Anime", "title_en": "Idol", "artist_en": "YOASOBI"}
entries = [
    {"id": "cover000001", "title": "アイドル / YOASOBI 歌ってみた", "channel": "someone", "duration": 220},
    {"id": "karaoke0001", "title": "【カラオケ】アイドル YOASOBI", "channel": "karaoke ch", "duration": 220},
    {"id": "topic000001", "title": "アイドル", "channel": "YOASOBI - Topic", "duration": 213},
    {"id": "other000001", "title": "未来型アイドル（ノンクレジット）", "channel": "fan", "duration": 91},
    {"id": "remix000001", "title": "YOASOBI「アイドル」(xx Remix)", "channel": "dj", "duration": 200},
    {"id": "lyric000001", "title": "YOASOBI - Idol「アイドル」Lyrics [Kan/Rom/Eng]", "channel": "subs", "duration": 214},
    {"id": "audio000001", "title": "Yoasobi - Idol (Official Audio)", "channel": "Kokoro", "duration": 214},
    {"id": "live0000001", "title": "YOASOBI「アイドル」from ARENA TOUR 2023", "channel": "YOASOBI", "duration": 293},
    {"id": "enlive00001", "title": '"Idol" - YOASOBI live at GRAMMY Museum', "channel": "GRAMMY Museum", "duration": 300},
    {"id": "ncop0000001", "title": "【OSHI NO KO】 Non-Credit Opening", "channel": "TVアニメ【推しの子】公式チャンネル", "duration": 90, "_kind": "nc", "_rank": 0},
    {"id": "officialmv1", "title": "YOASOBI「アイドル」 Official Music Video", "channel": "YOASOBI", "duration": 226},
    {"id": "officialmv1", "title": "duplicate", "channel": "x", "duration": 226},
    {"id": "ncseason003", "title": '【OSHI NO KO】 Season 3 Non-Credit Opening | CHANMINA "TEST ME"', "channel": "TVアニメ【推しの子】公式チャンネル", "duration": 90, "_kind": "nc", "_rank": 1},
]
r = shazam.rank(entries, match)
ids = [c["id"] for c in r]
check("official MV, live footage and the creditless OP rank first", ids[0] == "officialmv1" and set(ids[:4]) == {"officialmv1", "live0000001", "enlive00001", "ncop0000001"}, str(ids))
check("creditless OP found without the song's name (from the creditless query)", "ncop0000001" in ids)
check("English title matches (live at the GRAMMY Museum)", "enlive00001" in ids[:5], str(ids))
check("covers, karaoke, another song with the same short name, another season's opening are out",
      not {"cover000001", "karaoke0001", "other000001", "ncseason003"} & set(ids), str(ids))
low = {"topic000001", "lyric000001", "audio000001", "remix000001"}
check("Topic stills, audio-only, lyric uploads and remixes rank last", set(ids[-len(low):]) == low and len(ids) == len(set(ids)), str(ids))
qs = [q for q, _ in shazam.queries(match)]
check("queries: Japanese, English, live and creditless", any(q.startswith("Idol") for q in qs) and any(q.endswith("live") for q in qs)
      and any("ノンクレジット" in q for q in qs), str(qs))
check("title pieces: bracketed and subtitle parts are searched with MV", shazam.parts("アイドル (From 推しの子)") == ["アイドル", "推しの子"]
      and any(q == "アイドル MV" for q, _ in shazam.queries({"title": "アイドル (From 推しの子)", "artist": "YOASOBI", "genre": "Pop"}))
      and shazam.parts("残酷な天使のテーゼ - TV size") == ["残酷な天使のテーゼ"], str(shazam.queries({"title": "アイドル (From 推しの子)", "artist": "YOASOBI", "genre": "Pop"})))
check("a video named by the title's main part matches", "plainmv0001" in [c["id"] for c in shazam.rank(
    [{"id": "plainmv0001", "title": "YOASOBI「アイドル」Official Music Video", "channel": "YOASOBI", "duration": 226}],
    {"title": "アイドル (From 推しの子)", "artist": "YOASOBI", "genre": "Pop"})])
check("2.5D franchise: a live-footage query is made", any("ライブ映像" in q for q, _ in shazam.queries({"title": "Dream Believers", "artist": "蓮ノ空女学院スクールアイドルクラブ", "genre": "Anime"})))


# 1b. anime songs: the anime's name read from the first results, then
# searched (openings/endings are often found only that way); "edit" in
# "Non-Credit" is not a remix
bbbb = {"title": "Bling-Bang-Bang-Born", "artist": "Creepy Nuts", "genre": ""}
first_wave = [
    {"id": "bbbbmv00001", "title": "Creepy Nuts「Bling-Bang-Bang-Born」×TV Anime「マッシュル-MASHLE-」", "channel": "Creepy Nuts", "duration": 200},
    {"id": "karaokebbb1", "title": "Bling-Bang-Bang-Born【カラオケ】Onボーカル", "channel": "k", "duration": 200},
    {"id": "otheranime1", "title": "【陽キャ集団】Bling-Bang-Bang-Born 踊ってみた", "channel": "x", "duration": 200},
]
names = shazam.anime_titles(first_wave, bbbb)
check("anime name from 'TV Anime「X」'; no karaoke or stray names", names == ["マッシュル-MASHLE-"], str(names))
check("'Non-Credit' is not a remix (no 'edit' penalty)", (shazam.score_entry({"id": "x", "title": "【OSHI NO KO】 Non-Credit Opening", "channel": "TVアニメ【推しの子】公式チャンネル", "duration": 90, "_kind": "nc", "_rank": 0}, match) or 0) >= 18)


async def wave_checks():
    def search(q):
        if q.startswith("マッシュル"):
            return [{"id": "bbbbncop001", "title": "TVアニメ「マッシュル-MASHLE-」第2期ノンクレジットOPムービー", "channel": "アニプレックス チャンネル", "duration": 90}]
        return first_wave
    parts = []
    t0 = time.monotonic()
    out = await shazam.find_videos(dict(bbbb), search, None, on_partial=lambda c, more: parts.append(([x["id"] for x in c], more)))
    ids = [c["id"] for c in out]
    check("second wave by the anime's name adds its creditless opening", "bbbbncop001" in ids and parts and parts[0][1] and "bbbbncop001" not in parts[0][0],
          f"{parts} -> {ids}")
    sv = shazam.ShazamService(recognize=None, search=search, english=None, motion_fn=None)
    en, cands, err, final = await sv.candidates({"key": "bbbb", "title": "Bling-Bang-Bang-Born", "artist": "Creepy Nuts", "genre": "", "offset": None, "timeskew": 0.0})
    later = await final if final else None
    check("service: the first list at once, the longer one after", final is not None and "bbbbncop001" not in [c["id"] for c in cands]
          and later and "bbbbncop001" in [c["id"] for c in later[1]], str([c["id"] for c in cands]))
    # remembered on disk: a new bridge (next event) has the videos at once
    d = tempfile.mkdtemp(prefix="shz-disk-", dir=TMP)
    n = []

    def counting(q):
        n.append(q)
        return search(q)
    sv1 = shazam.ShazamService(recognize=None, search=counting, english=None, motion_fn=None, save_dir=d)
    m = {"key": "bbbb2", "title": "Bling-Bang-Bang-Born", "artist": "Creepy Nuts", "genre": "", "offset": None, "timeskew": 0.0}
    _, _, _, f1 = await sv1.candidates(dict(m))
    if f1:
        await f1
    k1 = len(n)
    sv2 = shazam.ShazamService(recognize=None, search=counting, english=None, motion_fn=None, save_dir=d)
    t1 = time.monotonic()
    _, c2, _, f2 = await sv2.candidates(dict(m))
    check("a song's videos are remembered on disk (no search next time)", k1 > 0 and len(n) == k1 and f2 is None
          and "bbbbncop001" in [c["id"] for c in c2] and time.monotonic() - t1 < 0.1, f"{k1} {len(n)}")
asyncio.run(wave_checks())


# 2. still images
async def still_checks():
    def search(q):
        return [{"id": "movingmv001", "title": "Band「Song」Official Music Video", "channel": "Band", "duration": 200},
                {"id": "stillmv0001", "title": "Band「Song」MV", "channel": "Band", "duration": 200},
                {"id": "unknownmv01", "title": "Band「Song」MV short", "channel": "Band", "duration": 120}]
    mo = {"movingmv001": 61.0, "stillmv0001": 2.7, "unknownmv01": None}
    out = await shazam.find_videos({"title": "Song", "artist": "Band", "genre": "Pop"}, search, lambda v: mo[v])
    ids = [c["id"] for c in out]
    check("still images (storyboard does not move) are dropped", ids == ["movingmv001", "unknownmv01"], str([(c["id"], c.get("motion")) for c in out]))
asyncio.run(still_checks())


# 3./4. service
class Mic:
    """A microphone that keeps producing audio (real clock)."""
    def __init__(self, level=0.1):
        self.t0 = time.monotonic()
        self.level = level
        self.stopped_at = None

    def __call__(self):
        now = time.monotonic() if self.stopped_at is None else self.stopped_at
        n = int(min(14.0, now - self.t0 + 14.0) * SR)
        return np.random.default_rng(int(now * 10)).normal(0, self.level, n).astype(np.float32), now


def fake(answers):
    """recognize(): answers in order (None = no match); offsets given at
    the press, as Shazam reports them for windows starting there."""
    calls = []

    async def rec(x):
        a = answers[min(len(calls), len(answers) - 1)]
        calls.append(len(x) / SR)
        if a is None:
            return {}
        return {"track": {"key": a[0], "title": a[1], "subtitle": "Artist", "genres": {"primary": "J-Pop"}},
                "matches": [{"offset": a[2], "timeskew": 0.0}]}
    return rec, calls


def search(q):
    return [{"id": "aaaaaaaaaaa", "title": "Artist「Song」MV", "channel": "Artist", "duration": 200}]


FAST = (0.2, 0.4, 0.6, 0.8)


async def service_checks():
    rec, calls = fake([("1", "Song", 61.5), ("1", "Song", 61.6)])
    sv = shazam.ShazamService(recognize=rec, search=search, english=None, motion_fn=None, listen_at=FAST, preroll=0)
    prog = []

    async def p(sec):
        prog.append(sec)
    res = await sv.listen(Mic(), p)
    check("press: confirmed when two looks agree; listens from the press",
          res["found"] and res["confirmed"] and res["title"] == "Song" and len(calls) == 2 and calls[0] < calls[1] <= 0.6 and len(prog) == 2,
          f"calls={calls} prog={prog}")
    rec, calls = fake([("9", "Cover of Song", 147.8), ("1", "Song", 61.5), ("1", "Song", 61.5)])
    sv = shazam.ShazamService(recognize=rec, search=search, english=None, motion_fn=None, listen_at=FAST, preroll=0)
    res = await sv.listen(Mic())
    check("a one-off cover match is not taken", res["found"] and res["confirmed"] and res["title"] == "Song", res.get("title"))
    rec, calls = fake([None, ("1", "Song", 61.5), None, None])
    sv = shazam.ShazamService(recognize=rec, search=search, english=None, motion_fn=None, listen_at=FAST, preroll=0)
    res = await sv.listen(Mic())
    check("a lone answer is offered as unconfirmed (within the 3-request budget)", res["found"] and not res["confirmed"] and len(calls) == shazam.RATE_N, f"calls={len(calls)}")
    rec, calls = fake([("1", "Song", 61.5)])
    sv = shazam.ShazamService(recognize=rec, search=search, english=None, motion_fn=None, listen_at=FAST, preroll=0)
    mic = Mic()
    mic.stopped_at = time.monotonic() - 3.0
    res = await sv.listen(mic)
    check("audio that stopped coming is reported (not an old answer)", res == {"found": False, "error": "noaudio"} and not calls)
    rec, calls = fake([("1", "Song", 61.5), ("1", "Song", 61.5)])
    sv = shazam.ShazamService(recognize=rec, search=search, english=None, motion_fn=None, listen_at=FAST, preroll=0)
    m = Mic()
    r1, r2 = await asyncio.gather(sv.listen(m), sv.listen(m))
    check("a second press during a listening joins it", r1["title"] == r2["title"] == "Song" and len(calls) == 2, f"calls={len(calls)}")
    # pre-roll: the 8s before the press agree with the first look -> done
    rec, calls = fake([("1", "Song", 50.0), ("1", "Song", 58.0)])
    searched = []

    def search_logged(q):
        searched.append(time.monotonic())
        return search(q)
    sv = shazam.ShazamService(recognize=rec, search=search_logged, english=None, motion_fn=None, listen_at=FAST)
    t_press = time.monotonic()
    res = await sv.listen(Mic())
    check("pre-roll: the audio before the press confirms at the first look", res["found"] and res["confirmed"] and calls[0] == 8.0 and len(calls) == 2, f"calls={calls}")
    check("video search starts on the first answer (before confirmation)", searched and min(searched) - t_press < 0.2, f"{(min(searched) - t_press) if searched else None}")
    n_search = len(searched)
    rec2, calls2 = fake([("1", "Song", 50.0), ("1", "Song", 58.0)])
    sv.recognize = rec2
    await sv.listen(Mic())
    check("the same song again: search results reused", len(searched) == n_search, f"{n_search} -> {len(searched)}")
    # the pool learns the song while Shazam listens: its answer at once
    rec, calls = fake([None])
    sv = shazam.ShazamService(recognize=rec, search=search, english=None, motion_fn=None, listen_at=(5.0, 9.0), preroll=0)
    t1 = time.monotonic()
    pool_ans = {"found": True, "source": "pool", "title": "Pool Song"}
    res = await sv.listen(Mic(), pool=lambda: pool_ans if time.monotonic() - t1 > 0.5 else None)
    check("pool answers during the listening, at once", res is pool_ans and time.monotonic() - t1 < 1.5)
    # Shazam's limit (about 3 a minute, measured): our own count stops first
    rec, calls = fake([None])
    sv = shazam.ShazamService(recognize=rec, search=search, english=None, motion_fn=None, listen_at=FAST, preroll=0)
    await sv.listen(Mic())
    n1 = len(calls)
    res = await sv.listen(Mic())
    check("budget used up: a press says to wait, sends nothing", n1 == shazam.RATE_N and len(calls) == n1 and res["error"] == "rate" and 0 < res["retry"] <= shazam.RATE_W,
          f"{n1} {len(calls)} {res}")

    async def refused(x):
        calls.append(1)
        raise shazam.RateLimited("429")
    calls = []
    sv = shazam.ShazamService(recognize=refused, search=search, english=None, motion_fn=None, listen_at=FAST, preroll=0)
    r1 = await sv.listen(Mic())
    r2 = await sv.listen(Mic())
    check("Shazam refuses (429): no retries, then quiet for the cool-down", r1["error"] == "rate" and r2["error"] == "rate" and len(calls) == 1
          and r2["retry"] >= shazam.RATE_COOLDOWN_S - 2, f"calls={len(calls)} {r1} {r2}")
    clock = [1000.0]
    sv = shazam.ShazamService(recognize=rec, search=search, english=None, motion_fn=None, clock=lambda: clock[0])
    due0 = sv.auto_due()
    sv.last_press = clock[0]
    due1 = sv.auto_due()
    clock[0] += shazam.AUTO_AFTER_PRESS_S + 1
    sv.budget.take()
    due2 = sv.auto_due()
    clock[0] += shazam.RATE_W + 1
    due3 = sv.auto_due()
    b = shazam.Budget(clock=lambda: clock[0])
    b.refused(); w1 = b.wait()
    clock[0] += w1 + 1
    b.refused(); w2 = b.wait()
    b.ok()
    check("refusals in a row double the silence; a success resets it", abs(w1 - shazam.RATE_COOLDOWN_S) < 1e-6 and abs(w2 - 2 * shazam.RATE_COOLDOWN_S) < 1e-6
          and b.cooldown == shazam.RATE_COOLDOWN_S, f"{w1} {w2}")
    check("automatic looks: only with a full budget, and not soon after a press", due0 and not due1 and not due2 and due3, f"{due0} {due1} {due2} {due3}")
    en_calls = []

    async def english(key):
        en_calls.append(key)
        return "Song EN", "Artist"
    sv = shazam.ShazamService(recognize=rec, search=search, english=english, motion_fn=None)
    a = await sv._english("123")
    b = await sv._english("123")
    sv.budget.take(); sv.budget.take()
    c = await sv._english("456")
    check("English title: remembered per song, skipped when the budget is short", a == b == ("Song EN", "Artist") and en_calls == ["123"] and c == ("", ""), f"{en_calls} {c}")
    rec, calls = fake([("1", "Song", 30.0), ("1", "Song", 36.1)])
    sv = shazam.ShazamService(recognize=rec, search=search, english=None, motion_fn=None)
    s0 = time.monotonic()
    first = await sv.identify(*Mic()(), auto=True)
    first["match"]["t0"] = s0
    samples, st = Mic()()
    sv.clock = lambda: st
    second = await sv.confirm(dict(first["match"], t0=st - 10.0 - 6.0), samples, st)
    check("automatic: shown only after a second look agrees", first["error"] == "pending" and second["found"] and second["confirmed"], json.dumps(second)[:120])

    async def broken(x):
        raise OSError("offline")
    sv2 = shazam.ShazamService(recognize=broken, search=search, english=None, motion_fn=None)
    r1 = await sv2.identify(*Mic()(), auto=True)
    gap1 = sv2.next_auto - sv2.clock()
    r2 = await sv2.identify(*Mic()(), auto=True)
    gap2 = sv2.next_auto - sv2.clock()
    check("errors back off the automatic requests", r1["error"] == "network" and gap2 > gap1 >= shazam.AUTO_GAP_S - 1, f"{gap1:.0f} {gap2:.0f}")

asyncio.run(service_checks())


# 3. bridge over WebSocket
async def feed(br, audio, offset, rate):
    t0 = time.monotonic()
    fed = 0
    while True:
        await asyncio.sleep(0.02)
        want = int((time.monotonic() - t0) * SR)
        if want > fed:
            idx = (offset + np.arange(fed, want) / SR * rate) * SR
            br.push_samples(np.interp(idx, np.arange(len(audio)), audio).astype(np.float32))
            fed = want


async def bridge_checks():
    import websockets
    audio = make_ref_audio(60, seed=301)
    vid = "mvshazam001"
    np.save(tools.cache_path(vid), extract(audio).astype(np.float16))

    async def rec(x):
        # "Shazam": position at the start of the sample, in the original
        # recording, which starts 0.8s before the MV
        start = time.monotonic() - len(x) / SR
        return {"track": {"key": "5", "title": "Hint Song", "subtitle": "Band", "genres": {"primary": "Anime"}},
                "matches": [{"offset": 20.0 + (start - t_feed) - 0.8, "timeskew": 0.0}]}

    br = B.Bridge()
    br.loop = asyncio.get_running_loop()
    br.shazam = shazam.ShazamService(recognize=rec, english=None, motion_fn=None, listen_at=(1.0, 2.0, 3.0), search=lambda q: [
        {"id": vid, "title": "Band「Hint Song」Official Music Video", "channel": "Band", "duration": 60}])
    port = free_port()
    server = await websockets.serve(br.handle, "127.0.0.1", port)
    t_feed = time.monotonic()
    tasks = [asyncio.create_task(c) for c in (br.clock_loop(), br.tick_loop(), feed(br, audio, 20.0, 1.0))]
    try:
        async with websockets.connect(f"ws://127.0.0.1:{port}") as ws:
            await asyncio.sleep(4.0)
            t_press = time.monotonic()
            await ws.send(json.dumps({"type": "shazam", "deck": 2, "req": 7}))
            got, prog = None, []
            t_end = time.monotonic() + 15
            while time.monotonic() < t_end and not got:
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "shazam-progress":
                    prog.append(m["sec"])
                if m["type"] == "shazam":
                    got = (time.monotonic(), m)
            check("deck's press: progress, then the answer to that deck", got and got[1]["deck"] == 2 and got[1]["req"] == 7 and got[1]["found"]
                  and got[1]["confirmed"] and got[1]["title"] == "Hint Song" and got[1]["candidates"][0]["id"] == vid and prog[:1] == [1]
                  and got[0] - t_press >= 2.0, json.dumps(got and got[1])[:200] + f" prog={prog}")
            if got:
                truth = 20.0 + (got[0] - t_feed) - 0.8
                check("position = what is heard now (original recording)", abs(got[1]["pos"] - truth) < 0.3, f"{got[1]['pos']:.2f} vs {truth:.2f}")
            await ws.send(json.dumps({"type": "video", "id": vid}))
            hinted = None
            for _ in range(50):
                await asyncio.sleep(0.1)
                if br.matcher is not None:
                    hinted = br.matcher.hint_ is not None or br.matcher.state == "track"
                    break
            check("choosing the candidate arms LipSync with Shazam's hint", hinted is True)
            # the MV's tempo comes with 'ready' (the test audio beats at 120)
            await ws.send(json.dumps({"type": "prefetch", "id": vid}))
            rm = None
            t_end = time.monotonic() + 8
            while time.monotonic() < t_end and not rm:
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "ref" and m["id"] == vid and m["state"] == "ready" and m.get("bpm"):
                    rm = m
            check("'ready' carries the MV's BPM and first beat", rm and abs(rm["bpm"] - 120) < 0.5 and rm.get("beat0") is not None, json.dumps(rm))
            # a pool song: answered at once from the pool's own detection
            br.pool.items["poolsong001"] = {"title": "Pool Song", "state": "ready", "code": None, "added": 0}
            br.ident.current = {"id": "poolsong001", "pos": 33.0, "rate": 1.0, "t": time.monotonic(), "score": 0.5}
            br.detected = "poolsong001"
            t0 = time.monotonic()
            await ws.send(json.dumps({"type": "shazam", "deck": 0, "req": 8}))
            pm = None
            while time.monotonic() - t0 < 5 and not pm:
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "shazam" and m.get("req") == 8:
                    pm = m
            check("pool song: answered at once from the pool", pm and pm["source"] == "pool" and pm["candidates"][0]["id"] == "poolsong001"
                  and time.monotonic() - t0 < 1.0 and abs(pm["pos"] - 33.0) < 0.5, json.dumps(pm)[:160])
    finally:
        for t in tasks:
            t.cancel()
        server.close()

asyncio.run(bridge_checks())
print("PASS" if not failed else f"{failed} FAILED")
sys.exit(1 if failed else 0)
