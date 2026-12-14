"""Synthetic matcher tests (no audio device, no network).

A pseudo-musical reference is generated; a "DJ" stream is derived from it
(offset, rate, EQ tilt, gain, noise) and fed to the matcher every 0.25s
the way the bridge does: features are extracted from the last 14s of
audio and the matcher gets up to 12s of them.

Scenarios:
  1. lock and track: offset 37.42s, rate 1.03
  2. hot cue: the DJ jumps from ~32s to 55s; the lock must follow
  3. tempo change: 1.00 -> 1.04 while tracking
  4. repeated section: [10,20) is copied to [50,60); the DJ plays from
     52s; the matcher must never report a position more than 1s off
  5. unrelated audio: no lock at all
Run: python -B test_matcher.py
"""
import sys

import numpy as np

from features import extract, last_frame_lag, SR
from matcher import Matcher

STEP = 0.25
SPAN_S = 14.0
LIVE_S = 12.0


def make_ref_audio(seconds=90, seed=7):
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    audio = np.zeros(n, dtype=np.float32)
    t = np.arange(n) / SR
    for _ in range(int(seconds * 7)):
        start = rng.uniform(0, seconds - 0.3)
        dur = rng.uniform(0.05, 0.3)
        freq = float(np.exp(rng.uniform(np.log(90), np.log(7000))))
        i0, i1 = int(start * SR), int((start + dur) * SR)
        audio[i0:i1] += (0.5 * np.hanning(i1 - i0) * np.sin(2 * np.pi * freq * t[i0:i1])).astype(np.float32)
    for beat in np.arange(0, seconds, 0.5):  # steady beat, as in dance music
        i0 = int(beat * SR)
        i1 = min(n, i0 + int(0.08 * SR))
        audio[i0:i1] += (0.3 * np.hanning(i1 - i0) * np.sin(2 * np.pi * 120 * t[i0:i1])).astype(np.float32)
    return audio


def dj_stream(ref, segments, seconds, seed=11):
    """segments: list of (t_start, ref_offset, rate). Returns DJ audio and
    the true reference position at time t."""
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    tt = np.arange(n) / SR
    idx = np.zeros(n)
    for k, (ts, off, rate) in enumerate(segments):
        te = segments[k + 1][0] if k + 1 < len(segments) else seconds
        m = (tt >= ts) & (tt < te)
        idx[m] = (off + (tt[m] - ts) * rate) * SR
    dj = np.interp(idx, np.arange(len(ref)), ref).astype(np.float32)
    lp = np.convolve(dj, np.ones(8) / 8, mode="same")
    dj = (0.6 * dj + 0.8 * lp) * 0.5 + rng.normal(0, 0.02, n).astype(np.float32)

    def truth(t):
        seg = [s for s in segments if s[0] <= t][-1]
        return seg[1] + (t - seg[0]) * seg[2]
    return dj.astype(np.float32), truth


def run(m, dj, seconds, start=3.0):
    """Yield (tf, result) every STEP seconds, where tf is the time of the
    newest frame's centre (what `pos` refers to; the bridge stamps its
    clock the same way)."""
    t = start
    while t <= seconds + 1e-9:
        end = int(t * SR)
        span = dj[max(0, end - int(SPAN_S * SR)):end]
        feats = extract(span)[-int(LIVE_S * 100):]
        tf = t - last_frame_lag(len(span))
        yield tf, m.update(feats, tf)
        t += STEP


def scenario_lock_track(ref, ref_f):
    dj, truth = dj_stream(ref, [(0.0, 37.42, 1.03)], 16.0)
    m = Matcher(ref_f)
    lock_t = None
    for t, res in run(m, dj, 16.0):
        if res and lock_t is None:
            lock_t = t
            assert abs(res[0] - truth(t)) < 0.1, f"locked off by {res[0]-truth(t):.3f}s"
    assert lock_t is not None and lock_t <= 5.0, f"no lock by 5s ({lock_t})"
    err = res[0] - truth(t)
    print(f"  lock at t={lock_t:.2f}s; t={t:.2f}: err={err*1000:.0f}ms rate={res[1]:.4f}")
    assert abs(err) < 0.03 and abs(res[1] - 1.03) < 0.006


def scenario_hot_cue(ref, ref_f):
    dj, truth = dj_stream(ref, [(0.0, 20.0, 1.0), (12.0, 55.0, 1.0)], 22.0)
    m = Matcher(ref_f)
    back_t = None
    for t, res in run(m, dj, 22.0):
        if t > 12.0 and res and back_t is None and abs(res[0] - truth(t)) < 0.1:
            back_t = t
    print(f"  jump at 12.0s followed at t={back_t}")
    assert back_t is not None and back_t - 12.0 <= 4.5, "hot cue not followed within 4.5s"
    assert abs(res[0] - truth(t)) < 0.05


def scenario_tempo_change(ref, ref_f):
    dj, truth = dj_stream(ref, [(0.0, 15.0, 1.0), (8.0, 23.0, 1.04)], 20.0)
    m = Matcher(ref_f)
    for t, res in run(m, dj, 20.0):
        pass
    err = res[0] - truth(t)
    print(f"  t={t:.2f}: err={err*1000:.0f}ms rate={res[1]:.4f}")
    assert abs(err) < 0.04 and abs(res[1] - 1.04) < 0.006


def scenario_repeat(ref_rep, ref_rep_f):
    dj, truth = dj_stream(ref_rep, [(0.0, 52.0, 1.0)], 14.0)
    m = Matcher(ref_rep_f)
    worst = 0.0
    locked = False
    for t, res in run(m, dj, 14.0):
        if res:
            locked = True
            worst = max(worst, abs(res[0] - truth(t)))
    print(f"  locked={locked} worst error while locked={worst:.3f}s")
    assert worst < 1.0, "locked onto the repeated copy"


ref_f_audio = []


def scenario_hint(ref_rep, ref_rep_f):
    """Shazam's position settles an exact repeat (10-20s copied to 50-60s):
    without it the two places tie and nothing locks; with it the right
    one locks."""
    dj, truth = dj_stream(ref_rep, [(0.0, 12.0, 1.02)], 14.0)
    plain = Matcher(ref_rep_f)
    plain_locked = [res for _, res in run(plain, dj, 14.0) if res]
    hinted = Matcher(ref_rep_f)
    hinted.hint(12.0 - 0.8, 1.02, 0.0)      # Shazam: original 0.8s earlier
    worst, first = 0.0, None
    for t, res in run(hinted, dj, 14.0):
        if res:
            first = t if first is None else first
            worst = max(worst, abs(res[0] - truth(t)))
    print(f"  without hint locked={bool(plain_locked)}; with hint first lock at {first}s, worst error {worst:.3f}s")
    assert first is not None and first < 8.0 and worst < 0.3, "hint did not lead to the right place"


def scenario_hint_wrong(ref_f):
    """A hint far from the truth must not stop the normal search."""
    dj, truth = dj_stream(ref_f_audio[0], [(0.0, 37.0, 1.0)], 34.0)
    m = Matcher(ref_f)
    m.hint(85.0, 1.0, 0.0)
    got = None
    for t, res in run(m, dj, 34.0):
        if res and abs(res[0] - truth(t)) < 0.3:
            got = t
            break
    print(f"  locked correctly at {got}s despite the wrong hint")
    assert got is not None, "never locked after the hint expired"


def scenario_unrelated(ref_f):
    other = make_ref_audio(30, seed=99)
    dj, _ = dj_stream(other, [(0.0, 2.0, 1.0)], 14.0, seed=5)
    m = Matcher(ref_f)
    hits = [t for t, res in run(m, dj, 14.0) if res]
    print(f"  locks on unrelated audio: {len(hits)}")
    assert not hits, "locked onto unrelated audio"


def main():
    ref = make_ref_audio()
    ref_f = extract(ref)
    ref_f_audio[:] = [ref]
    rep = ref.copy()
    rep[50 * SR:60 * SR] = ref[10 * SR:20 * SR]
    rep_f = extract(rep)
    print("ref feats:", ref_f.shape)
    failed = 0
    for name, fn, args in [
        ("lock and track (offset 37.42, rate 1.03)", scenario_lock_track, (ref, ref_f)),
        ("hot cue jump 32s -> 55s", scenario_hot_cue, (ref, ref_f)),
        ("tempo change 1.00 -> 1.04", scenario_tempo_change, (ref, ref_f)),
        ("repeated section", scenario_repeat, (rep, rep_f)),
        ("unrelated audio", scenario_unrelated, (ref_f,)),
        ("Shazam hint settles a repeated section", scenario_hint, (rep, rep_f)),
        ("wrong Shazam hint expires", scenario_hint_wrong, (ref_f,)),
    ]:
        print(name)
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
