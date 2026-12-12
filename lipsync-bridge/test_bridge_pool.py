"""Bridge pool flow over WebSocket (no audio device, no network).

Pool songs are registered whose reference features are already in the
cache (so no yt-dlp run happens); the bridge hears one of them; with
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


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


async def feed(br, audio, offset, rate):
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
    songs = {f"pool{k:07d}": make_ref_audio(50, seed=200 + k) for k in range(4)}
    os.makedirs(tools.CACHE_DIR, exist_ok=True)
    for vid, a in songs.items():
        np.save(tools.cache_path(vid), extract(a).astype(np.float16))
    target, offset, rate = "pool0000002", 15.0, 1.03
    br = B.Bridge()
    br.loop = asyncio.get_running_loop()
    port = free_port()
    server = await websockets.serve(br.handle, "127.0.0.1", port)
    tasks = [asyncio.create_task(c) for c in (br.clock_loop(), br.tick_loop(), br.pool_worker(), br.detect_loop(),
                                               feed(br, make_ref_audio(50, seed=202), offset, rate))]
    ok = True
    try:
        async with websockets.connect(f"ws://127.0.0.1:{port}") as ws:
            await ws.send(json.dumps({"type": "pool-add", "items": [{"id": k, "title": "T" + k[-1]} for k in songs]}))
            await ws.send(json.dumps({"type": "detect", "on": True}))
            pool_ready = det = None
            t_end = time.monotonic() + 25
            while time.monotonic() < t_end and det is None:
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if m["type"] == "pool":
                    pool_ready = (m["ready"], m["total"])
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
    finally:
        for t in tasks:
            t.cancel()
        server.close()
    print("PASS" if ok else "FAILED")
    return ok


if __name__ == "__main__":
    sys.exit(0 if asyncio.run(main()) else 1)
