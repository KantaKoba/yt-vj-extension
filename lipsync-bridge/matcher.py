"""Matcher: locate live DJ-audio features inside the MV reference timeline.

Positions are seconds of the reference (MV) timeline; `pos` is the MV
time of the newest live frame. Design (docs/phase5-lipsync-spec.md 9.3):

- search: coarse features (25fps x 12 bands), normalized correlation over
  the whole reference for rates 0.90-1.10. The live window grows with the
  time since lock was lost (3 -> 10s). A candidate must clear a score and
  a margin over the best position >1s away (repeated choruses), then be
  confirmed by consecutive hits that agree in time (2, or 3 when the
  margin is thin) before it locks. Failed searches back off.
- track: fine features over the last 4s, +-0.3s around the prediction,
  five rates near the current one, sub-frame peak; position and rate are
  pulled toward the measurement. A miss is a weak score, a weak score in
  the newest second only, or a far measurement; repeated misses fall
  back to search.
- jumps (DJ hot cue / loop): while tracking, a 2s coarse search at the
  current rate runs every second; a clearly better position elsewhere,
  confirmed twice, moves the lock there.
"""
import numpy as np

from features import FPS, CENTER_S, coarse, znorm

CFPS = FPS / 4
RATES = np.round(np.arange(0.90, 1.1001, 0.01), 2)
SCORE_MIN = 0.12
MARGIN_MIN = 0.04
MARGIN_STRONG = 0.12
AGREE_S = 0.15
EXCLUDE_S = 1.0
TRACK_WIN_S = 4.0
TRACK_REACH_S = 0.3
TAIL_S = 1.0
JUMP_CHECK_S = 1.0
JUMP_WIN_S = 2.0
LOST_MISSES = 12
HINT_SPAN_S = 20.0   # Shazam's position vs the MV: intro differences
HINT_TTL_S = 20.0    # a hint that finds nothing is dropped after this


def _fast_len(n):
    m = 1
    while m < n:
        m <<= 1
    return m


def _resample(feats, rate):
    """Stretch a live window onto the reference timeline: at rate>1 the
    DJ covers more reference time per second, so L live frames span
    L*rate reference frames. The last frame stays the last frame."""
    n = max(2, int(round(len(feats) * rate)))
    idx = np.linspace(0, len(feats) - 1, n)
    lo = np.floor(idx).astype(int)
    hi = np.minimum(lo + 1, len(feats) - 1)
    w = (idx - lo)[:, None]
    return (feats[lo] * (1 - w) + feats[hi] * w).astype(np.float32)


def _corr(ref_fft, n, live, T):
    """Correlation of live (L,B) against the reference whose per-band
    FFTs (length n) are given; returns scores for lags 0..T-L."""
    L, B = live.shape
    if L == 0 or T < L:
        return np.zeros(0)
    fl = np.fft.rfft(live[::-1], n, axis=0)
    conv = np.fft.irfft((ref_fft * fl).sum(axis=1), n)
    return conv[L - 1:T] / (L * B)


def _local_corr(seg, live):
    """Direct correlation for a short reference segment."""
    L = len(live)
    T = len(seg)
    if T < L:
        return np.zeros(0)
    n = _fast_len(T + L)
    fr = np.fft.rfft(seg, n, axis=0)
    fl = np.fft.rfft(live[::-1], n, axis=0)
    conv = np.fft.irfft((fr * fl).sum(axis=1), n)
    return conv[L - 1:T] / (L * live.shape[1])


class Matcher:
    def __init__(self, ref_feats):
        self.ref = znorm(ref_feats.astype(np.float32))
        self.ref_c = znorm(coarse(ref_feats.astype(np.float32)))
        self.Tc = len(self.ref_c)
        self.nc = _fast_len(self.Tc + int(10 * CFPS * 1.2) + 4)
        self.ref_c_fft = np.fft.rfft(self.ref_c, self.nc, axis=0)
        self.duration = len(self.ref) / FPS
        self.state = "search"
        self.pos = 0.0
        self.rate = 1.0
        self.conf = 0.0
        self.lock_score = 0.0
        self.tail_lock = None
        self.misses = 0
        self.lost_at = None
        self.next_search_at = -1e9
        self.fails = 0
        self.pending = None       # search candidate awaiting confirmation
        self.jump_pending = None  # jump candidate while tracking
        self.last_jump_check = -1e9
        self._last_t = None
        self.hint_ = None         # {"pos", "rate", "t", "until"} from Shazam

    # ---------- coarse search ----------
    def _coarse_window(self, live, seconds):
        n = int(seconds * FPS) // 4 * 4
        w = live[-n:] if len(live) >= n else live[len(live) % 4:]
        return coarse(w)

    def _scan(self, live_c, rates, window=None):
        """Best (score, end_pos, rate) and margin over positions >1s away.
        window=(lo, hi): only end positions (MV seconds) inside it count."""
        per = []
        for r in rates:
            lr = znorm(_resample(live_c, float(r)))
            s = _corr(self.ref_c_fft, self.nc, lr, self.Tc)
            if len(s) and window is not None:
                L = len(lr)
                k = np.arange(len(s))
                end = ((k + L - 1) * 4 + 1.5) / FPS + CENTER_S + 1.5 / FPS * r
                s = np.where((end >= window[0]) & (end <= window[1]), s, -1.0)
            if len(s):
                per.append((float(r), s, len(lr)))
        if not per:
            return None
        best = None
        for r, s, L in per:
            k = int(np.argmax(s))
            if best is None or s[k] > best[0]:
                best = (float(s[k]), k, r, L)
        score, k, r, L = best
        ex = int(EXCLUDE_S * CFPS)
        second = -1.0
        for _, s, _ in per:
            m = s.copy()
            m[max(0, k - ex):k + ex + 1] = -1.0
            second = max(second, float(m.max()))
        # The last coarse frame averages fine frames ending at the newest
        # one: its centre is 1.5 fine frames earlier.
        end_pos = ((k + L - 1) * 4 + 1.5) / FPS + CENTER_S + 1.5 / FPS * r
        return score, end_pos, r, score - second, per, k, L

    def _search(self, live, now):
        lost_for = 0.0 if self.lost_at is None else now - self.lost_at
        win = float(np.clip(lost_for + 2.0, 3.0, 10.0))
        live_c = self._coarse_window(live, win)
        if len(live_c) < 3 * CFPS:
            return None
        h = self.hint_
        if h and h["until"] is None:
            h["until"] = now + HINT_TTL_S   # counted from the first search
        if h and now > h["until"]:
            h = self.hint_ = None
        if h:
            # Shazam said where we are (in the original recording): look
            # only around there, at rates near the one it heard.
            c = h["pos"] + h["rate"] * (now - h["t"])
            rates = [r for r in RATES if abs(r - h["rate"]) <= 0.03] or RATES
            res = self._scan(live_c, rates, (c - HINT_SPAN_S, c + HINT_SPAN_S))
        else:
            res = self._scan(live_c, RATES)
        if res is None:
            return None
        score, pos, rate, margin = res[:4]
        if score < SCORE_MIN or margin < MARGIN_MIN:
            self.conf = max(0.0, score)
            self.fails += 1
            self.next_search_at = now + min(1.0, 0.5 * 1.5 ** self.fails)
            return None
        self.fails = 0
        p = self.pending
        if p and abs(pos - (p["pos"] + p["rate"] * (now - p["t"]))) < AGREE_S:
            p.update(pos=pos, rate=rate, t=now, hits=p["hits"] + 1,
                     need=min(p["need"], 2 if margin >= MARGIN_STRONG else 3), score=score)
        else:
            p = self.pending = {"pos": pos, "rate": rate, "t": now, "hits": 1,
                                "need": 2 if margin >= MARGIN_STRONG else 3, "score": score}
        self.conf = score
        if p["hits"] < p["need"]:
            return None
        # Confirmed: lock.
        self.pending = None
        self.hint_ = None
        self.state = "track"
        self.pos, self.rate = p["pos"], p["rate"]
        self.lock_score, self.tail_lock = score, None
        self.misses = 0
        self.lost_at = None
        self.last_jump_check = now
        return self.pos, self.rate, self.conf

    # ---------- fine tracking ----------
    def _measure(self, live, pred, rate):
        win = live[-int(TRACK_WIN_S * FPS):]
        reach = int(TRACK_REACH_S * FPS)
        best = None
        for r in (rate - 0.01, rate - 0.005, rate, rate + 0.005, rate + 0.01):
            lr = znorm(_resample(win, r))
            L = len(lr)
            end = int(round((pred - CENTER_S) * FPS))
            lo, hi = end - L + 1 - reach, end + 1 + reach
            if lo < 0 or hi > len(self.ref):
                continue
            s = _local_corr(self.ref[lo:hi], lr)
            if not len(s):
                continue
            k = int(np.argmax(s))
            if best is None or s[k] > best[0]:
                best = (float(s[k]), k, r, lo, L, s, lr)
        if best is None:
            return None
        score, k, r, lo, L, s, lr = best
        off = 0.0
        if 0 < k < len(s) - 1:
            a, b, c = s[k - 1], s[k], s[k + 1]
            den = a - 2 * b + c
            if den < 0:
                off = float(np.clip(0.5 * (a - c) / den, -0.5, 0.5))
        meas = (lo + k + off + L - 1) / FPS + CENTER_S
        nt = min(L, int(TAIL_S * FPS))
        seg = self.ref[lo + k + L - nt:lo + k + L]
        tail = float((seg * lr[-nt:]).sum() / (nt * lr.shape[1])) if len(seg) == nt else 0.0
        return score, meas, r, tail

    def _track(self, live, now, dt):
        pred = self.pos + self.rate * dt
        m = self._measure(live, pred, self.rate) if dt >= 0 else None
        miss = m is None
        if m:
            score, meas, best_r, tail = m
            miss = (score < max(0.08, 0.45 * self.lock_score)
                    or (self.tail_lock is not None and tail < max(0.05, 0.35 * self.tail_lock))
                    or abs(meas - pred) > 0.5)
        if not miss:
            resid = meas - pred
            self.pos = pred + 0.5 * resid
            if dt > 0:
                # The position-error term is kept small: timestamp jitter
                # of a few ms would otherwise shake the rate estimate.
                self.rate += 0.04 * resid / max(dt, 0.1) + 0.1 * (best_r - self.rate)
                self.rate = float(np.clip(self.rate, 0.85, 1.15))
            self.lock_score = 0.95 * self.lock_score + 0.05 * score
            self.tail_lock = tail if self.tail_lock is None else 0.9 * self.tail_lock + 0.1 * tail
            self.conf = 0.8 * self.conf + 0.2 * score
            self.misses = 0
            return
        self.pos = pred
        self.conf *= 0.8
        self.misses += 1
        if self.misses > LOST_MISSES:
            self.state = "search"
            self.lost_at = now
            self.pending = None
            self.next_search_at = now

    def _jump_check(self, live, now):
        """A DJ hot cue / loop: is there a clearly better place elsewhere?"""
        self.last_jump_check = now
        live_c = self._coarse_window(live, JUMP_WIN_S)
        if len(live_c) < JUMP_WIN_S * CFPS * 0.8:
            return
        res = self._scan(live_c, [self.rate])
        if res is None:
            return
        score, pos, _, _, per, k, L = res
        if abs(pos - self.pos) < 0.5:
            self.jump_pending = None
            return
        # best score near the current lock, for comparison
        s = per[0][1]
        here_k = int(round(((self.pos - CENTER_S - 1.5 / FPS * self.rate) * FPS - 1.5) / 4)) - (L - 1)
        ex = int(0.5 * CFPS)
        lo, hi = max(0, here_k - ex), min(len(s), here_k + ex + 1)
        here = float(s[lo:hi].max()) if hi > lo else -1.0
        if score < SCORE_MIN or score < here + 0.15:
            self.jump_pending = None
            return
        j = self.jump_pending
        if j and abs(pos - (j["pos"] + self.rate * (now - j["t"]))) < AGREE_S:
            self.pending = None
            self.jump_pending = None
            self.pos = pos
            self.misses = 0
            self.tail_lock = None
            self.conf = max(self.conf, score)
        else:
            self.jump_pending = {"pos": pos, "t": now}

    # ---------- entry point ----------
    def update(self, live_feats, now):
        """live_feats: up to ~12s of features whose last frame is `now`.
        Returns (pos, rate, conf) while tracking, else None."""
        dt = 0.0 if self._last_t is None else now - self._last_t
        self._last_t = now
        if self.state == "track":
            self._track(live_feats, now, dt)
            if self.state == "track" and now - self.last_jump_check >= JUMP_CHECK_S:
                self._jump_check(live_feats, now)
            if self.state == "track":
                return self.pos, self.rate, self.conf
            return None
        if self.lost_at is None:
            self.lost_at = now
        if now < self.next_search_at:
            return None
        return self._search(live_feats, now)

    def seed(self, pos, rate, t, score):
        """Start tracking from a known position (the pool identifier
        already located the song), skipping the search."""
        self.state = "track"
        self.pos, self.rate, self.conf = float(pos), float(rate), float(score)
        self.lock_score, self.tail_lock = float(score), None
        self.misses = 0
        self.pending = self.jump_pending = None
        self.lost_at = None
        self.last_jump_check = t
        self._last_t = t

    def hint(self, pos, rate, t):
        """Search near pos (original-recording seconds at time t, playing at
        rate) first; forgotten after a lock or HINT_TTL_S without one."""
        self.hint_ = {"pos": float(pos), "rate": float(rate), "t": float(t), "until": None}
        if self.state == "search":
            self.rate = float(rate)

    def relock(self, now=None):
        """Forget the lock (manual operation on the deck): search again."""
        self.state = "search"
        self.pending = None
        self.jump_pending = None
        self.lost_at = now
        self.next_search_at = -1e9
        self.fails = 0
