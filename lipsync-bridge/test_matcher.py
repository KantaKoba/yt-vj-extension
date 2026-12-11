"""Synthetic test: recover a known offset/rate from degraded audio.

Reference: 60s of pseudo-musical audio (band-limited noise bursts with a
distinct per-band pattern). DJ version: starts at 37.42s of the reference,
plays at rate 1.03, with EQ tilt, gain change and added noise.
The matcher must find the offset within 50ms and track rate within 0.005.
"""
import numpy as np

from features import extract, SR
from matcher import Matcher

rng = np.random.default_rng(7)


def make_ref_audio(seconds=60):
    n = int(seconds * SR)
    audio = np.zeros(n, dtype=np.float32)
    t = np.arange(n) / SR
    # distinct pattern: bursts at pseudo-random times in random bands
    for _ in range(400):
        start = rng.uniform(0, seconds - 0.3)
        dur = rng.uniform(0.05, 0.3)
        freq = float(np.exp(rng.uniform(np.log(90), np.log(7000))))
        i0, i1 = int(start * SR), int((start + dur) * SR)
        env = np.hanning(i1 - i0)
        audio[i0:i1] += (0.5 * env * np.sin(2 * np.pi * freq * t[i0:i1])).astype(np.float32)
    # steady beat component
    for beat in np.arange(0, seconds, 0.5):
        i0 = int(beat * SR)
        i1 = min(n, i0 + int(0.08 * SR))
        audio[i0:i1] += (0.3 * np.hanning(i1 - i0) * np.sin(2 * np.pi * 120 * t[i0:i1])).astype(np.float32)
    return audio


def make_dj_audio(ref, offset=37.42, rate=1.03, seconds=12):
    n = int(seconds * SR)
    idx = (offset + np.arange(n) / SR * rate) * SR
    dj = np.interp(idx, np.arange(len(ref)), ref).astype(np.float32)
    # EQ tilt (crude one-pole lowpass blend) + gain + noise
    lp = np.convolve(dj, np.ones(8) / 8, mode="same")
    dj = 0.6 * dj + 0.8 * lp
    dj = dj * 0.5 + rng.normal(0, 0.02, n).astype(np.float32)
    return dj


def main():
    ref_audio = make_ref_audio()
    ref_feats = extract(ref_audio)
    print("ref feats:", ref_feats.shape)

    offset, rate = 37.42, 1.03
    dj_audio = make_dj_audio(ref_audio, offset, rate)
    dj_feats = extract(dj_audio)

    m = Matcher(ref_feats)
    # feed 4s live window (search), then track in 0.5s steps
    live = dj_feats[:400]
    res = m.update(live, 4.0)
    assert res, "search failed"
    pos, r, score = res
    expected_pos = offset + 4.0 * rate
    print(f"search: pos={pos:.3f} expected={expected_pos:.3f} err={abs(pos-expected_pos)*1000:.0f}ms rate={r:.3f} score={score:.3f}")
    assert abs(pos - expected_pos) < 0.08, "search offset error too large"
    assert abs(r - rate) < 0.02, "search rate error too large"

    now = 4.0
    for step in range(8):
        now += 0.5
        end = int(now * 100)
        live = dj_feats[end - 400:end]
        res = m.update(live, now)
        assert res, f"track lost at {now}s"
        pos, r, score = res
        expected_pos = offset + now * rate
        print(f"track t={now:.1f}: pos={pos:.3f} expected={expected_pos:.3f} err={abs(pos-expected_pos)*1000:.0f}ms rate={r:.4f} score={score:.3f}")
    assert abs(pos - expected_pos) < 0.05, "track offset error too large"
    assert abs(r - rate) < 0.005, "track rate error too large"
    print("PASS")


if __name__ == "__main__":
    main()
