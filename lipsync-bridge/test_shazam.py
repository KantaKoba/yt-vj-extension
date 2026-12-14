"""Shazam tests (no network: Shazam and the YouTube search are faked).

1. ranking: official MV and creditless OP first; covers, karaoke, remixes,
   "- Topic" stills and other songs with the same short name pushed out
2. service: position and rate from Shazam's answer, a press soon after an
   answer reuses it, silence is not sent, errors back off the auto mode
3. bridge over WebSocket: `shazam` from a deck comes back to that deck
   with the song, the heard position and candidates; choosing a candidate
   arms LipSync with Shazam's position as a search hint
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
match = {"title": "アイドル", "artist": "YOASOBI", "genre": "Anime"}
entries = [
    {"id": "cover000001", "title": "アイドル / YOASOBI 歌ってみた", "channel": "someone", "duration": 220},
    {"id": "karaoke0001", "title": "【カラオケ】アイドル YOASOBI", "channel": "karaoke ch", "duration": 220},
    {"id": "topic000001", "title": "アイドル", "channel": "YOASOBI - Topic", "duration": 213},
    {"id": "other000001", "title": "未来型アイドル（ノンクレジット）", "channel": "fan", "duration": 91},
    {"id": "remix000001", "title": "YOASOBI「アイドル」(xx Remix)", "channel": "dj", "duration": 200},
    {"id": "fansub00001", "title": "YOASOBI - Idol「アイドル」Lyrics [Kan/Rom/Eng]", "channel": "subs", "duration": 214},
    {"id": "ncop0000001", "title": "TVアニメ『推しの子』ノンクレジットOP｜YOASOBI「アイドル」", "channel": "KADOKAWAanime", "duration": 90},
    {"id": "officialmv1", "title": "YOASOBI「アイドル」 Official Music Video", "channel": "YOASOBI", "duration": 226},
    {"id": "officialmv1", "title": "duplicate", "channel": "x", "duration": 226},
]
r = shazam.rank(entries, match)
ids = [c["id"] for c in r]
check("official MV and creditless OP rank first", ids[:2] == ["officialmv1", "ncop0000001"], str(ids))
check("covers, karaoke and another song with the same short name are out",
      not {"cover000001", "karaoke0001", "other000001"} & set(ids), str(ids))
check("remix, fan subtitles and Topic stills rank below", set(ids[2:]) <= {"remix000001", "fansub00001", "topic000001"} and len(ids) == len(set(ids)), str(ids))
check("anime: a creditless query is made", any("ノンクレジット" in q for q in shazam.queries(match)))
check("2.5D franchise: a LIVE query is made", any(q.endswith("LIVE") for q in shazam.queries({"title": "Dream Believers", "artist": "蓮ノ空女学院スクールアイドルクラブ", "genre": "Anime"})))


# 2. service
class Clock:
    t = 1000.0

    def __call__(self):
        return self.t


async def service_checks():
    clock = Clock()
    calls = []

    async def rec(x):
        calls.append(len(x))
        return {"track": {"title": "Song", "subtitle": "Artist", "genres": {"primary": "J-Pop"}},
                "matches": [{"offset": 61.5, "timeskew": 0.0396}]}

    def search(q):
        return [{"id": "aaaaaaaaaaa", "title": "Artist「Song」MV", "channel": "Artist", "duration": 200}]
    sv = shazam.ShazamService(recognize=rec, search=search, clock=clock)
    rng = np.random.default_rng(1)
    loud = rng.normal(0, 0.1, 12 * SR).astype(np.float32)
    res = await sv.identify(loud, 500.0)
    check("answer: song, position at the sample start, rate from timeskew",
          res["found"] and res["title"] == "Song" and res["pos"] == 61.5 and abs(res["t"] - (500.0 - 10.0)) < 1e-6
          and abs(res["rate"] - 1.0396) < 1e-9 and res["candidates"][0]["id"] == "aaaaaaaaaaa", json.dumps({k: v for k, v in res.items() if k != "candidates"}))
    check("10s of audio sent", calls == [10 * SR], str(calls))
    clock.t += 3
    res2 = await sv.identify(loud, 503.0)
    check("a press 3s later reuses the answer (no second request)", res2.get("reused") and len(calls) == 1)
    clock.t += 20
    res3 = await sv.identify(np.zeros(12 * SR, dtype=np.float32), 523.0)
    check("silence is not sent", res3["error"] == "silent" and len(calls) == 1)

    async def broken(x):
        raise OSError("offline")
    sv2 = shazam.ShazamService(recognize=broken, search=search, clock=clock)
    r1 = await sv2.identify(loud, 600.0, auto=True)
    gap1 = sv2.next_auto - clock.t
    r2 = await sv2.identify(loud, 600.0, auto=True)
    gap2 = sv2.next_auto - clock.t
    check("errors back off the automatic requests", r1["error"] == "network" and gap2 > gap1 >= shazam.AUTO_GAP_S, f"{gap1} {gap2}")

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
    heard_at = {}

    async def rec(x):
        # "Shazam": the original recording starts 0.8s before the MV
        heard_at["t"] = time.monotonic()
        return {"track": {"title": "Hint Song", "subtitle": "Band", "genres": {"primary": "Anime"}},
                "matches": [{"offset": 20.0 + (heard_at["t"] - t_feed) - 10.0 - 0.8, "timeskew": 0.0}]}

    br = B.Bridge()
    br.loop = asyncio.get_running_loop()
    br.shazam = shazam.ShazamService(recognize=rec, search=lambda q: [
        {"id": vid, "title": "Band「Hint Song」Official Music Video", "channel": "Band", "duration": 60}])
    port = free_port()
    server = await websockets.serve(br.handle, "127.0.0.1", port)
    t_feed = time.monotonic()
    tasks = [asyncio.create_task(c) for c in (br.clock_loop(), br.tick_loop(), feed(br, audio, 20.0, 1.0))]
    try:
        async with websockets.connect(f"ws://127.0.0.1:{port}") as ws:
            await asyncio.sleep(10.5)
            await ws.send(json.dumps({"type": "shazam", "deck": 2, "req": 7}))
            got = None
            t_end = time.monotonic() + 10
            while time.monotonic() < t_end and not got:
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "shazam":
                    got = (time.monotonic(), m)
            check("deck's request answered to that deck", got and got[1]["deck"] == 2 and got[1]["req"] == 7 and got[1]["found"]
                  and got[1]["title"] == "Hint Song" and got[1]["candidates"][0]["id"] == vid, json.dumps(got and got[1])[:200])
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
    finally:
        for t in tasks:
            t.cancel()
        server.close()

asyncio.run(bridge_checks())
print("PASS" if not failed else f"{failed} FAILED")
sys.exit(1 if failed else 0)
