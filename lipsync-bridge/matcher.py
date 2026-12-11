"""Matcher: locate live DJ-audio features inside a reference timeline.

Search stage: FFT cross-correlation over the whole reference at coarse
resolution, for rate candidates 0.90-1.10. Track stage: local correlation
around the predicted position at full resolution + alpha-beta filter.
Positions are in seconds of the reference (MV) timeline; `pos` is the
reference time corresponding to the *end* of the live window.
"""
import numpy as np

from features import coarse

FPS = 100.0
RATES = np.round(np.arange(0.90, 1.1001, 0.01), 2)


def _corr_scores(ref, live):
    """Normalized correlation of live (L,B) against ref (T,B) at all lags.
    Returns scores (T-L+1,) in [-1,1] (sum over bands of per-band corr)."""
    T, B = ref.shape
    L = len(live)
    if T < L or L == 0:
        return np.zeros(0)
    n = 1 << int(np.ceil(np.log2(T + L)))
    score = np.zeros(T - L + 1)
    for b in range(B):
        fr = np.fft.rfft(ref[:, b], n)
        fl = np.fft.rfft(live[::-1, b], n)
        conv = np.fft.irfft(fr * fl, n)[L - 1:T]
        score += conv
    # live frames are unit-norm across bands; ref frames too -> the sum is
    # already a cosine-like score per lag, averaged over the window:
    return score / L


def _resample(feats, rate):
    """Stretch live features onto the reference timeline: at rate>1 the
    DJ covers more reference time per second, so a live window of length
    L corresponds to L*rate reference frames."""
    n = max(1, int(round(len(feats) * rate)))
    idx = np.linspace(0, len(feats) - 1, n)
    lo = np.floor(idx).astype(int)
    hi = np.minimum(lo + 1, len(feats) - 1)
    w = (idx - lo)[:, None]
    return (feats[lo] * (1 - w) + feats[hi] * w).astype(np.float32)


class Matcher:
    def __init__(self, ref_feats):
        self.ref = ref_feats
        self.ref_c = coarse(ref_feats)
        self.state = "search"
        self.pos = 0.0      # reference time at live-window end
        self.rate = 1.0
        self.conf = 0.0
        self._last_t = None

    def search(self, live_feats):
        live_c = coarse(live_feats)
        if len(live_c) < 50 or len(self.ref_c) < len(live_c):
            return None
        per_rate = []
        for rate in RATES:
            live_r = _resample(live_c, rate)
            scores = _corr_scores(self.ref_c, live_r)
            if len(scores) == 0:
                continue
            per_rate.append((float(rate), scores, len(live_r)))
        if not per_rate:
            return None
        # Global best; margin is measured against the best score at a
        # *different position* (>1s away), since adjacent rates always
        # score similarly at the true position.
        best = None
        for rate, scores, live_len in per_rate:
            lag = int(np.argmax(scores))
            if best is None or scores[lag] > best[0]:
                best = (float(scores[lag]), lag, rate, live_len)
        score, lag, rate, live_len = best
        second = 0.0
        for _, scores, _ in per_rate:
            masked = scores.copy()
            lo = max(0, lag - 25); hi = min(len(masked), lag + 26)
            masked[lo:hi] = -1.0
            if len(masked):
                second = max(second, float(masked.max()))
        if score < 0.12 or score - second < 0.04:
            self.conf = score
            return None
        # coarse lag -> seconds: lag frames at 25fps, window end position
        pos = (lag + live_len) / 25.0
        self.pos, self.rate, self.conf = pos, rate, score
        self.state = "track"
        return pos, rate, score

    def track(self, live_feats, dt):
        if self.state != "track":
            return self.search(live_feats)
        pred = self.pos + self.rate * dt
        # Stretch the live window onto the reference timeline at the
        # current rate estimate, so correlation is not smeared by drift.
        live_r = _resample(live_feats, self.rate)
        L = len(live_r)
        center = int(pred * FPS)
        lo = max(0, center - L - 60)
        hi = min(len(self.ref), center + 60)
        if hi - lo < L:
            self.state = "search"
            return self.search(live_feats)
        scores = _corr_scores(self.ref[lo:hi], live_r)
        if len(scores) == 0:
            self.state = "search"
            return self.search(live_feats)
        lag = int(np.argmax(scores))
        score = float(scores[lag])
        # parabolic interpolation for sub-frame offset
        off = 0.0
        if 0 < lag < len(scores) - 1:
            a, b, c = scores[lag - 1], scores[lag], scores[lag + 1]
            denom = (a - 2 * b + c)
            if abs(denom) > 1e-9:
                off = 0.5 * (a - c) / denom
        meas = (lo + lag + off + L) / FPS
        if score < 0.08:
            self.state = "search"
            self.conf = score
            return self.search(live_feats)
        # alpha-beta filter; rate step is bounded per update so 10Hz
        # updates do not amplify measurement noise into rate railing.
        resid = meas - pred
        self.pos = pred + 0.4 * resid
        if dt > 0:
            self.rate += float(np.clip(0.06 * resid, -0.003, 0.003))
            self.rate = float(np.clip(self.rate, 0.85, 1.15))
        self.conf = score
        return self.pos, self.rate, score

    def update(self, live_feats, now):
        dt = 0.0 if self._last_t is None else now - self._last_t
        self._last_t = now
        return self.track(live_feats, dt)
