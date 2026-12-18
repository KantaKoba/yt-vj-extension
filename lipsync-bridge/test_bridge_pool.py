"""Bridge pool flow over WebSocket (no audio device, no network).

Pool songs are registered whose reference features and fingerprints are
already in the cache (so no yt-dlp run happens; a song without
fingerprints would be fetched again for them); the bridge hears one of them; with
detection on, a `detect` message must name it with the right position,
and choosing that video must start tracking at once (seeded from the
detection, no new search).
Run: python -B test_bridge_pool.py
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
os.environ["YTVJ_LIPSYNC_CACHE"] = tempfile.mkdtemp(prefix="lipsync-bpool-", dir=TMP)

import bridge as B  # noqa: E402
import tools  # noqa: E402
from features import extract, SR  # noqa: E402
from test_matcher import make_ref_audio  # noqa: E402
from test_pool import dense_song  # noqa: E402


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


async def feed(br, audio, offset, rate):
    # 5s of a song not in the pool first: the pool song comes in by a
    # hard cut, as in a DJ set (the microphone was already running)
    br.push_samples(make_ref_audio(6, seed=999)[:5 * SR])
    t0 = br.feed_t0 = time.monotonic()
    fed = 0
    while True:
        await asyncio.sleep(0.02)
        want = int((time.monotonic() - t0) * SR)
        if want > fed:
            idx = (offset + np.arange(fed, want) / SR * rate) * SR
            br.push_samples(np.interp(idx, np.arange(len(audio)), audio).astype(np.float32))
            fed = want


async def main():
    import websockets
    # busy enough for spectral peaks (fingerprints), like real music
    songs = {f"pool{k:07d}": dense_song(50, 200 + k) for k in range(4)}
    os.makedirs(tools.CACHE_DIR, exist_ok=True)
    for vid, a in songs.items():
        np.save(tools.cache_path(vid), extract(a).astype(np.float16))
        tools.save_prints(vid, a)
    target, offset, rate = "pool0000002", 15.0, 1.03
    br = B.Bridge()
    br.loop = asyncio.get_running_loop()
    port = free_port()
    server = await websockets.serve(br.handle, "127.0.0.1", port)
    tasks = [asyncio.create_task(c) for c in (br.clock_loop(), br.tick_loop(), br.pool_worker(), br.detect_loop(),
                                               feed(br, songs["pool0000002"], offset, rate))]
    ok = True
    try:
        async with websockets.connect(f"ws://127.0.0.1:{port}") as ws:
            await ws.send(json.dumps({"type": "pool-add", "items": [{"id": k, "title": "T" + k[-1]} for k in songs]}))
            await ws.send(json.dumps({"type": "detect", "on": True}))
            pool_ready = det = pool_fp = stats = None
            t_end = time.monotonic() + 25
            while time.monotonic() < t_end and det is None:
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "pool":
                    pool_ready = (m["ready"], m["total"])
                    pool_fp = m.get("fp")
                elif m["type"] == "detect-stats":
                    stats = m
                elif m["type"] == "detect" and m.get("id"):
                    det = (time.monotonic() - br.feed_t0, m)
            print("pool:", pool_ready)
            if not det:
                print("FAIL: no detection"); ok = False
            else:
                el, m = det
                truth = offset + el * rate
                print(f"detect after {el:.1f}s: {m['id']} title={m['title']} pos={m['pos']:.2f} truth={truth:.2f} rate={m['rate']}")
                if m["id"] != target or abs(m["pos"] - truth) > 0.3 or m["title"] != "T2":
                    print("FAIL: wrong detection"); ok = False
                # bridge 0.6.8: fingerprints (1.5s window) offer it at once
                # (about 1.5s here; a slow build server is given room)
                if not m.get("fp") or el > 3.0:
                    print("FAIL: not found by its fingerprints soon after the cut (about 1-2s)"); ok = False
                # Choose it: tracking must start at once (seeded).
                await ws.send(json.dumps({"type": "video", "id": target}))
                t_sel = time.monotonic()
                track_at = None
                while time.monotonic() - t_sel < 5 and track_at is None:
                    m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    if m["type"] == "clock" and m["state"] == "track" and not m["hold"]:
                        track_at = time.monotonic() - t_sel
                        el = time.monotonic() - br.feed_t0
                        print(f"track {track_at:.2f}s after choosing; pos={m['pos']:.2f} truth={offset + el * rate:.2f}")
                        if abs(m["pos"] - (offset + el * rate)) > 0.3:
                            print("FAIL: seeded position off"); ok = False
                if track_at is None or track_at > 1.5:
                    print("FAIL: tracking did not start at once"); ok = False
            if pool_ready != (4, 4):
                print("FAIL: pool not analysed"); ok = False
            # 0.6.10: how identification runs on this PC (every 3s)
            t_end = time.monotonic() + 8
            while (stats is None or stats["fp"] != 4) and time.monotonic() < t_end:
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "detect-stats":
                    stats = m
            print("detect stats:", stats)
            if not stats or stats["fp"] != 4 or stats["band"] != 0 or not (0 < stats["ms"] <= stats["p95"]) or stats["period"] < 500:
                print("FAIL: scan statistics not reported"); ok = False
            print("songs with fingerprints:", pool_fp)
            if pool_fp != 4:
                print("FAIL: fingerprints not loaded from the cache"); ok = False
            # Re-analysis (one song, then all): the songs are fetched again
            # (faked here: from the local audio) and stay usable meanwhile.
            fetched = []

            def fake_fetch(vid, log=print, need_prints=False, force=False):
                fetched.append(vid)
                a = songs[vid]
                np.save(tools.cache_path(vid), extract(a).astype(np.float16))
                tools.save_prints(vid, a)
                return extract(a)
            B.tools.fetch_reference = fake_fetch
            await ws.send(json.dumps({"type": "pool-reanalyze", "id": "pool0000001"}))
            first = None
            t_end = time.monotonic() + 10
            while time.monotonic() < t_end:
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "pool":
                    it = {x["id"]: x for x in m["items"]}["pool0000001"]
                    if first is None:
                        first = (it["state"], it.get("redo"))
                    if it["state"] == "ready" and it["fp"] and not it.get("redo") and fetched:
                        break
            print("re-analyse one: first", first, "fetched", fetched)
            if first != ("ready", True) or fetched != ["pool0000001"]:
                print("FAIL: one song was not analysed again"); ok = False
            await ws.send(json.dumps({"type": "pool-reanalyze", "all": True}))
            t_end = time.monotonic() + 20
            done = None
            while time.monotonic() < t_end:
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "pool" and m["ready"] != 4:
                    print("FAIL: a song became unusable during re-analysis"); ok = False
                if m["type"] == "pool" and m["ready"] == 4 and m["fp"] == 4 and len(fetched) >= 5 and not any(x.get("redo") for x in m["items"]):
                    done = m
                    break
            print("re-analyse all: fetched", sorted(set(fetched[1:])))
            if not done or sorted(set(fetched[1:])) != sorted(songs):
                print("FAIL: all songs were not analysed again"); ok = False
    finally:
        for t in tasks:
            t.cancel()
        server.close()
    print("PASS" if ok else "FAILED")
    return ok


if __name__ == "__main__":
    sys.exit(0 if asyncio.run(main()) else 1)
