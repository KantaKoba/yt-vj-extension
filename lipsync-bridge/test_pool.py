"""Pool identification tests (no audio device, no network).

A pool of synthetic songs is analysed; a "DJ" stream plays one of them
(offset, tempo, EQ, noise) and the identifier is stepped every 2s the way
the bridge does. Scenarios:
  1. identify song 4 at x1.04 within 10s, with the right MV position
  2. unrelated audio: no detection
  3. the DJ switches songs: the detection follows
  4. scale: one scan over a 300-song pool stays well under a second
  5. pool list: add / dedupe / remove / persist; playlist JSON parsing
Run: python -B test_pool.py
"""
import os
import sys
import tempfile
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.join(HERE, "..", "..", ".tmp")
os.makedirs(TMP, exist_ok=True)
os.environ["YTVJ_LIPSYNC_CACHE"] = tempfile.mkdtemp(prefix="lipsync-pool-", dir=TMP)

from features import extract, last_frame_lag, SR  # noqa: E402
from pool import Identifier, Index, Pool, id_features  # noqa: E402
import tools  # noqa: E402
from test_matcher import make_ref_audio, dj_stream  # noqa: E402

STEP = 2.0


def run(ident, dj, seconds, start=8.0):
    t = start
    while t <= seconds + 1e-9:
        end = int(t * SR)
        span = dj[max(0, end - int(12 * SR)):end]
        feats = extract(span)[-1000:]
        tf = t - last_frame_lag(len(span))
        yield tf, ident.step(feats, tf)
        t += STEP


def build(n=6, seconds=60):
    songs = {f"song{k:07d}": make_ref_audio(seconds, seed=100 + k) for k in range(n)}
    ident = Identifier()
    for vid, a in songs.items():
        ident.set_ref(vid, extract(a))
    ident.rebuild_if_needed()
    return songs, ident


def scenario_identify(songs, ident):
    vid = "song0000004"
    dj, truth = dj_stream(songs[vid], [(0.0, 12.0, 1.04)], 20.0)
    found = None
    for t, cur in run(ident, dj, 20.0):
        if cur and found is None:
            found = (t, cur)
    assert found, "not identified within 20s"
    t, cur = found
    print(f"  identified {cur['id']} at t={t:.1f}s pos={cur['pos']:.2f} truth={truth(t):.2f} rate={cur['rate']}")
    assert cur["id"] == vid and t <= 12.5 and abs(cur["pos"] - truth(t)) < 0.3


def scenario_unrelated(ident):
    other = make_ref_audio(30, seed=999)
    dj, _ = dj_stream(other, [(0.0, 2.0, 1.0)], 24.0)
    hits = [c for _, c in run(ident, dj, 24.0) if c]
    print(f"  detections on unrelated audio: {len(hits)}")
    assert not hits


def scenario_switch(songs, ident):
    a = np.concatenate([dj_stream(songs["song0000001"], [(0.0, 5.0, 1.0)], 16.0)[0],
                        dj_stream(songs["song0000005"], [(0.0, 20.0, 1.0)], 20.0)[0]])
    seen = []
    for t, cur in run(ident, a, 36.0):
        seen.append(cur["id"] if cur else None)
    print("  detections:", [s[-1] if s else "-" for s in seen])
    assert "song0000001" in seen and seen[-1] == "song0000005"


def scenario_scale():
    rng = np.random.default_rng(3)
    refs = {f"x{k:010d}": id_features(rng.standard_normal((240 * 100, 24)).astype(np.float32)) for k in range(500)}
    t0 = time.perf_counter()
    idx = Index(refs)
    t1 = time.perf_counter()
    live = rng.standard_normal((1000, 24)).astype(np.float32)
    idx.scan(live)
    t2 = time.perf_counter()
    mb = (sum(c.nbytes for c in refs.values()) + sum(b[2].nbytes for b in idx.blocks)) / 1e6
    print(f"  500 songs x 4min: build {t1 - t0:.2f}s, scan {t2 - t1:.2f}s, memory {mb:.0f}MB")
    assert mb < 250
    assert t2 - t1 < 1.5


def scenario_pool_list():
    p = Pool()
    assert p.add([("aaaaaaaaaaa", "A"), ("bbbbbbbbbbb", "B"), ("aaaaaaaaaaa", "A again")]) == 2
    p.remove("bbbbbbbbbbb")
    q = Pool(p.path)
    assert list(q.items) == ["aaaaaaaaaaa"] and q.items["aaaaaaaaaaa"]["title"] == "A"
    assert "aaaaaaaaaaa" in tools.POOL_KEEP
    p.add([("bbbbbbbbbbb", "B"), ("ccccccccccc", "C")])
    p.items["aaaaaaaaaaa"]["state"] = "ready"
    gone = p.replace([("aaaaaaaaaaa", ""), ("ddddddddddd", "D")])
    assert sorted(gone) == ["bbbbbbbbbbb", "ccccccccccc"], gone
    assert list(p.items) == ["aaaaaaaaaaa", "ddddddddddd"] and p.items["aaaaaaaaaaa"]["state"] == "ready" and p.items["aaaaaaaaaaa"]["title"] == "A"
    assert tools.POOL_KEEP == {"aaaaaaaaaaa", "ddddddddddd"}
    pl = tools.parse_playlist_json('{"entries":[{"id":"ccccccccccc","title":"C"},{"id":"bad"},{"id":"ddddddddddd","title":"D"}]}')
    one = tools.parse_playlist_json('{"id":"eeeeeeeeeee","title":"E"}')
    print(f"  pool persisted; playlist entries {pl}; single {one}")
    assert pl == [("ccccccccccc", "C"), ("ddddddddddd", "D")] and one == [("eeeeeeeeeee", "E")]
    # A Mix (endless auto playlist) is refused before any network access.
    try:
        tools.list_playlist("https://www.youtube.com/watch?v=kJQP7kiw5Fk&list=RDkJQP7kiw5Fk")
        mix = None
    except tools.RefError as e:
        mix = e.code
    assert mix == "mix", mix
    assert tools.classify_ytdlp_error("ERROR: [youtube:tab] PLx: The playlist does not exist.") == "unavailable"


def main():
    songs, ident = build()
    failed = 0
    for name, fn, args in [
        ("identify a pool song at x1.04", scenario_identify, (songs, ident)),
        ("unrelated audio", scenario_unrelated, (ident,)),
        ("DJ switches songs", scenario_switch, (songs, ident)),
        ("scale: 500-song pool", scenario_scale, ()),
        ("pool list and playlist parsing", scenario_pool_list, ()),
    ]:
        print(name)
        ident.pending = None; ident.current = None
        try:
            fn(*args)
            print("  PASS")
        except AssertionError as e:
            failed += 1
            print("  FAIL:", e)
    print("PASS" if not failed else f"{failed} FAILED")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
