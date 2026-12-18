"""Pool identification tests (no audio device, no network).

A pool of synthetic songs is analysed; a "DJ" stream plays one of them
(offset, tempo, EQ, noise) and the identifier is stepped every 2s the way
the bridge does. Scenarios:
  1. identify song 4 at x1.04 within 10s, with the right MV position
  2. unrelated audio: no detection
  3. the DJ switches songs: the detection follows
  4. scale: one scan over a 300-song pool stays well under a second
  6. speed (2026-12-18): after a hard cut to another pool song, stepped
     every 0.5s as the bridge now does, the new song is confirmed within
     5s (the 8s window needed about 10s). Replaced in 0.6.9: it was also
     offered as a candidate within 4s; band energy no longer offers
     candidates (at a large pool they named songs for music not in it)
  7. fingerprints (bridge 0.6.8): with the songs' fingerprints, a hard cut
     at x1.04 is offered within 1.5s and confirmed within 2.5s at the
     right position; unrelated audio names nothing; in a crossfade the
     incoming song is found while the outgoing one is still confirmed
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


def scenario_fast(songs, ident):
    a = dj_stream(songs["song0000002"], [(0.0, 5.0, 1.0)], 10.0)[0]
    b, truth = dj_stream(songs["song0000003"], [(0.0, 20.0, 0.97)], 12.0)
    dj = np.concatenate([a, b])
    cand = conf = None
    offered = 0
    t = 4.0
    while t <= 22.0:
        end = int(t * SR)
        span = dj[max(0, end - int(4.5 * SR)):end]
        tf = t - last_frame_lag(len(span))
        cur = ident.step(extract(span), tf)
        c = ident.candidate()
        if c:
            offered += 1
        if t > 10.0:
            if cand is None and (c and c["id"] == "song0000003" or cur and cur["id"] == "song0000003"):
                cand = t - 10.0
            if conf is None and cur and cur["id"] == "song0000003":
                conf = (t - 10.0, cur["pos"], truth(tf - 10.0))
        t += 0.5
    print(f"  after the cut: candidate at +{cand}s, confirmed at +{conf and conf[0]}s (pos {conf and round(conf[1], 2)}, truth {conf and round(conf[2], 2)})")
    assert conf and conf[0] <= 5.0 and abs(conf[1] - conf[2]) < 0.3
    assert offered == 0, f"band energy offered {offered} candidates"


def dense_song(seconds, seed):
    """Synthetic music busy enough for spectral peaks (make_ref_audio has
    about 7 tones a second; real music gives far more peaks)."""
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    t = np.arange(n) / SR
    a = np.zeros(n, dtype=np.float32)
    for _ in range(int(seconds * 40)):
        s0 = rng.uniform(0, seconds - 0.3)
        d = rng.uniform(0.05, 0.25)
        f = float(np.exp(rng.uniform(np.log(150), np.log(3400))))
        i0, i1 = int(s0 * SR), int((s0 + d) * SR)
        a[i0:i1] += (0.3 * np.hanning(i1 - i0) * np.sin(2 * np.pi * f * t[i0:i1])).astype(np.float32)
    return a


def scenario_fingerprints(_songs):
    import fingerprint
    songs = {f"song{k:07d}": dense_song(40, 300 + k) for k in range(6)}
    ident = Identifier()
    # fingerprints only: what they do alone (the band-energy scan is not
    # made for this noise-like synthetic music)
    for vid, a in songs.items():
        ident.set_prints(vid, fingerprint.song_prints(a))
    ident.rebuild_if_needed()
    ident.rebuild_prints_if_needed()

    def stepper(dj, t0, t1, mark):
        out = []
        t = t0
        while t <= t1:
            end = int(t * SR)
            span = dj[max(0, end - int(4.5 * SR)):end]
            tf = t - last_frame_lag(len(span))
            cur = ident.step(extract(span), tf, audio=span)
            out.append((t - mark, cur, ident.candidate()))
            t += 0.5
        return out
    a = dj_stream(songs["song0000002"], [(0.0, 5.0, 1.0)], 10.0)[0]
    b, truth = dj_stream(songs["song0000003"], [(0.0, 20.0, 1.04)], 10.0)
    seen = stepper(np.concatenate([a, b]), 4.0, 18.0, 10.0)
    cand = next((dt for dt, cur, c in seen if dt > 0 and ((c and c["id"] == "song0000003") or (cur and cur["id"] == "song0000003"))), None)
    conf = next(((dt, cur) for dt, cur, c in seen if dt > 0 and cur and cur["id"] == "song0000003"), None)
    print(f"  fingerprints, hard cut x1.04: candidate +{cand}s, confirmed +{conf and conf[0]}s"
          f" (pos {conf and round(conf[1]['pos'], 2)}, truth {conf and round(truth(conf[1]['t'] - 10.0), 2)})")
    assert cand is not None and cand <= 1.5 and conf and conf[0] <= 2.5 and abs(conf[1]["pos"] - truth(conf[1]["t"] - 10.0)) < 0.3
    ident.pending = ident.current = None
    other = dj_stream(make_ref_audio(30, seed=999), [(0.0, 2.0, 1.0)], 16.0)[0]
    hits = [1 for _, cur, c in stepper(other, 3.0, 16.0, 0.0) if cur or c]
    print(f"  fingerprints, unrelated audio: {len(hits)} detections")
    assert not hits
    # crossfade: song 1 confirmed; song 4 comes in under it over 8s
    ident.pending = ident.current = None
    x1 = dj_stream(songs["song0000001"], [(0.0, 5.0, 1.0)], 20.0)[0]
    x4 = dj_stream(songs["song0000004"], [(0.0, 10.0, 1.0)], 20.0)[0]
    w = np.clip((np.arange(len(x1)) / SR - 10.0) / 8.0, 0, 1).astype(np.float32)
    mix = x1 * (1 - w) + x4 * w
    seen = stepper(mix, 4.0, 20.0, 10.0)
    had1 = any(cur and cur["id"] == "song0000001" for dt, cur, c in seen if dt <= 0)
    got4 = next((dt for dt, cur, c in seen if cur and cur["id"] == "song0000004"), None)
    print(f"  fingerprints, 8s crossfade: song 1 confirmed before {had1}, song 4 confirmed +{got4}s into the fade")
    assert had1 and got4 is not None and got4 <= 6.0
    # 0.6.10: landmarks shared by more than COMMON_CAP entries are left
    # out of the index (they made most of the vote counting)
    common = np.int32(123456)
    crowd = {f"c{k:04d}": (np.full(3, common, dtype=np.int32), np.arange(3, dtype=np.uint16)) for k in range(fingerprint.COMMON_CAP // 3 + 1)}
    crowd["rare"] = (np.array([7, 8, 9], dtype=np.int32), np.array([1, 2, 3], dtype=np.uint16))
    ci = fingerprint.FpIndex(crowd)
    print(f"  common landmarks left out of the index: {ci.dropped:.0%}, kept {sorted(set(ci.h.tolist()))}")
    assert common not in set(ci.h.tolist()) and sorted(set(ci.h.tolist())) == [7, 8, 9]
    assert len(fingerprint.HYPOTHESES) == 26
    # 0.6.9: a song with fingerprints is left out of the band-energy scan
    # (band energy named songs for music not in a large pool)
    both = Identifier()
    for k, (vid, a) in enumerate(songs.items()):
        both.set_ref(vid, extract(a))
        if k < 4:
            both.set_prints(vid, fingerprint.song_prints(a))
    both.rebuild_prints_if_needed()
    both.rebuild_if_needed()
    left = sorted(both.index.ids)
    print(f"  band-energy scan covers only the songs without fingerprints: {left}")
    assert left == sorted(list(songs)[4:])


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
        ("speed: a hard cut is confirmed within 5s", scenario_fast, (songs, ident)),
        ("fingerprints: hard cut, unrelated audio, crossfade", scenario_fingerprints, (songs,)),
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
