"""Tempo of a reference (an MV): BPM and where the beats fall.

Used to let SYNC decks (generic VJ clips) follow the DJ: the DJ's BPM is
the LipSync deck's BPM times the rate LipSync follows (docs/claude-spec-
v2-log.md, "TARGET BPM を外して DJ の BPM を自動に").

From the matcher's features (100fps x 24 bands, log energy, high-passed):
an onset strength (rises summed over bands, low bands weighted up),
its autocorrelation over 70-210 BPM with a mild preference for the
middle of the range, the octave settled by comparing the half and double
periods, and the phase by folding the onsets on the period.
"""
import numpy as np

from features import FPS, CENTER_S

BPM_MIN, BPM_MAX = 70.0, 210.0


def onset_strength(feats):
    f = np.asarray(feats, dtype=np.float32)
    if len(f) < 3:
        return np.zeros(0, dtype=np.float32)
    d = np.diff(f, axis=0)
    d = np.maximum(d, 0)
    w = np.ones(f.shape[1], dtype=np.float32)
    w[:6] = 2.0                      # kick / bass bands
    o = d @ w
    o = o - np.convolve(o, np.ones(41) / 41, mode="same")   # local mean (0.4s) out
    return np.maximum(o, 0).astype(np.float32)


def _acf(o, lag):
    return float(np.dot(o[:-lag], o[lag:]) / (len(o) - lag)) if 0 < lag < len(o) else 0.0


def estimate(feats):
    """(bpm, first_beat_seconds, confidence 0-1) or None."""
    o = onset_strength(feats)
    if len(o) < 20 * FPS or not o.any():
        return None
    o = o / (np.linalg.norm(o) / np.sqrt(len(o)) + 1e-9)
    lags = np.arange(int(FPS * 60 / BPM_MAX), int(FPS * 60 / BPM_MIN) + 1)
    n = 1 << int(np.ceil(np.log2(2 * len(o))))
    spec = np.fft.rfft(o, n)
    ac = np.fft.irfft(spec * np.conj(spec), n)[:lags[-1] * 2 + 4] / len(o)
    # beats rarely fall on whole frames: their energy spreads over
    # neighbouring lags, so compare lags by a 3-lag sum
    ac = np.convolve(ac, np.ones(3), mode="same")
    bpms = 60 * FPS / lags
    # mild preference for 100-180 (log-gaussian around 140)
    prior = np.exp(-0.5 * (np.log2(bpms / 140.0) / 0.9) ** 2)
    score = ac[lags] * prior
    k = int(np.argmax(score))
    lag = float(lags[k])
    # sub-frame peak
    if 0 < k < len(lags) - 1:
        a, b, c = ac[lags[k] - 1], ac[lags[k]], ac[lags[k] + 1]
        den = a - 2 * b + c
        if den < 0:
            lag += float(np.clip(0.5 * (a - c) / den, -0.5, 0.5))
    bpm = 60 * FPS / lag
    # octave: a strong peak at half the period means twice the tempo
    h = lag / 2
    half = max(ac[int(np.floor(h))], ac[int(np.ceil(h))]) if h >= 1 else 0
    if bpm * 2 <= BPM_MAX and half > 0.7 * max(ac[int(np.floor(lag))], ac[int(np.ceil(lag))]):
        bpm *= 2
        lag /= 2
    # refine the period over the whole song (beats line up over minutes)
    best = (-1.0, lag)
    for cand in np.linspace(lag * 0.995, lag * 1.005, 41):
        idx = np.arange(0, len(o) - 1, cand)
        s = max(float(o[np.clip((idx + ph).astype(int), 0, len(o) - 1)].sum()) for ph in np.linspace(0, cand, 8, endpoint=False))
        if s > best[0]:
            best = (s, cand)
    lag = best[1]
    bpm = 60 * FPS / lag
    # phase: fold onsets on the period
    phases = np.linspace(0, lag, int(np.ceil(lag)) * 2, endpoint=False)
    idx = np.arange(0, len(o) - 1 - lag, lag)
    sums = [float(o[(idx + ph).astype(int)].sum()) for ph in phases]
    ph = float(phases[int(np.argmax(sums))])
    # a rise in frame k+1 (the diff), whose window reaches the onset about
    # 30ms before its centre (measured on synthetic kicks: 27-40ms early)
    first = ph / FPS + CENTER_S + 1.0 / FPS + 0.03
    conf = float(np.clip(ac[int(round(lag))] / (ac[0] + 1e-9), 0, 1))
    return round(float(bpm), 2), round(first, 3), round(conf, 3)
