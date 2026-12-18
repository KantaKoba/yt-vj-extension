"""Audio fingerprints for pool identification (docs/claude-spec-v2-log.md,
"プールの識別を指紋方式に").

What Shazam does, for the pool's own songs: the peaks of a fine
spectrogram (8kHz, 64ms window, 16ms hop, 150-3500Hz) are paired into
landmarks (f1, f2 - f1, t2 - t1); a song is found where many landmarks of
the microphone agree on one time offset into it. Peaks survive mixing:
a song coming in under another one, room noise and the DJ's EQ leave
many of them in place, and a song shares almost none with another song
(on 16 real MVs: the right song 10-400 agreeing landmarks in 3s, any
other about 5).

The DJ's tempo: 0.92-1.08 in steps of 0.01, each both as resampled
(pitch follows: frequencies scale too) and with key lock (only time).

Speed: several windows are asked at once (1.5s, 2s, 3s). Right after a
hard cut the short one holds no audio of the song before; measured on
real MVs, a hard cut is offered after 1.0s and confirmed after 2.2s
(was 2.5s and 3.5s with the band-energy correlation of pool.py).

Storage per song: landmark hash (int32) and time (uint16, frames) for
about 180 landmarks a second, ~250KB for 4 minutes, in the reference
cache next to the features (tools.prints_path). In memory 8 bytes a
landmark: about 175MB for 500 songs of 4 minutes. (A sparser setting,
20 peaks a second and 4 landmarks each, confirmed a hard cut only after
3.0s instead of 2.0s.)
"""
import numpy as np

SR_IN = 16000
SR = 8000
N = 512
HOP = 128
FPS = SR / HOP                     # 62.5 frames a second
F_LO = int(150 / (SR / N))         # bins kept: 150 Hz ..
F_HI = int(3500 / (SR / N))        # .. 3500 Hz
NT, NF = 8, 8                      # peak neighbourhood: +-128ms, +-125Hz
DENSITY = 30                       # peaks kept per second (the strongest)
FAN = 6                            # landmarks per anchor peak
DT_MAX = 50                        # frames (0.8s)
DF_MAX = 60                        # bins
RATES = np.round(np.arange(0.92, 1.0801, 0.01), 2)
VERSION = 1
_WIN = np.hanning(N).astype(np.float32)


def spectrogram(x16):
    """log magnitude, frames x bins (F_LO..F_HI), from 16kHz mono."""
    x = np.asarray(x16, dtype=np.float32)
    n2 = len(x) // 2 * 2
    x = (x[:n2:2] + x[1:n2:2]) * 0.5          # 16k -> 8k (a pair average is the low-pass)
    if len(x) < N:
        return np.zeros((0, F_HI - F_LO), dtype=np.float32)
    n = 1 + (len(x) - N) // HOP
    fr = np.lib.stride_tricks.as_strided(x, shape=(n, N), strides=(x.strides[0] * HOP, x.strides[0]))
    s = np.log(np.abs(np.fft.rfft(fr * _WIN, axis=1))[:, F_LO:F_HI] + 1e-6).astype(np.float32)
    return s


def _maxfilter(a, nt, nf):
    """Rectangular max filter (separable: time, then frequency)."""
    out = a.copy()
    p = np.pad(a, ((nt, nt), (0, 0)), constant_values=-1e9)
    for k in range(2 * nt + 1):
        np.maximum(out, p[k:k + len(a)], out=out)
    p = np.pad(out, ((0, 0), (nf, nf)), constant_values=-1e9)
    res = out.copy()
    for k in range(2 * nf + 1):
        np.maximum(res, p[:, k:k + a.shape[1]], out=res)
    return res


def peaks(spec):
    """(t, f) of the local maxima, the strongest DENSITY a second, sorted
    by time then frequency. f counts from 0 Hz (bin index)."""
    if len(spec) == 0:
        return np.zeros(0), np.zeros(0)
    m = _maxfilter(spec, NT, NF)
    t, f = np.nonzero((spec >= m) & (spec > spec.mean()))
    if len(t) == 0:
        return np.zeros(0), np.zeros(0)
    v = spec[t, f]
    sec = (t // int(FPS)).astype(np.int64)
    order = np.lexsort((-v, sec))              # by second, strongest first
    sec_o = sec[order]
    first = np.r_[0, np.nonzero(np.diff(sec_o))[0] + 1]
    rank = np.arange(len(order)) - np.repeat(first, np.diff(np.r_[first, len(order)]))
    keep = order[rank < DENSITY]
    o = np.lexsort((f[keep], t[keep]))
    keep = keep[o]
    return t[keep].astype(np.float64), (f[keep] + F_LO).astype(np.float64)


def landmarks(t, f, tscale=1.0, fscale=1.0):
    """(hash int32, anchor time) pairs; times scaled by tscale and
    frequencies by fscale first (the tempo hypotheses)."""
    n = len(t)
    if n < 2:
        return np.zeros(0, dtype=np.int32), np.zeros(0)
    t = t * tscale
    f = f * fscale
    K = FAN * 3
    i = np.arange(n)[:, None]
    j = i + np.arange(1, K + 1)[None, :]
    ok = j < n
    j = np.minimum(j, n - 1)
    dt = t[j] - t[i]
    df = f[j] - f[i]
    ok &= (dt >= 1) & (dt <= DT_MAX) & (np.abs(df) <= DF_MAX)
    ok &= np.cumsum(ok, axis=1) <= FAN
    ii, kk = np.nonzero(ok)
    jj = j[ii, kk]
    h = ((np.round(f[ii]).astype(np.int64) * 128 + np.round(f[jj] - f[ii]).astype(np.int64) + 64) * 64
         + np.round(t[jj] - t[ii]).astype(np.int64))
    return h.astype(np.int32), t[ii]


def song_prints(x16):
    """What is kept per song: landmark hashes and their times (frames)."""
    t, f = peaks(spectrogram(x16))
    h, tt = landmarks(t, f)
    return h, np.minimum(np.round(tt), 65535).astype(np.uint16)


class FpIndex:
    """All fingerprinted pool songs: hashes sorted, with song and time."""
    def __init__(self, prints):
        self.ids = list(prints)
        if not self.ids:
            self.h = np.zeros(0, dtype=np.int32)
            return
        hs = [prints[v][0] for v in self.ids]
        ts = [prints[v][1] for v in self.ids]
        sdt = np.int16 if len(self.ids) < 32767 else np.int32
        ss = [np.full(len(h), k, dtype=sdt) for k, h in enumerate(hs)]
        h = np.concatenate(hs)
        o = np.argsort(h, kind="stable")
        self.h = h[o]
        self.s = np.concatenate(ss)[o]
        self.t = np.concatenate(ts)[o]            # uint16 frames

    def votes(self, x16):
        """Per song, its best (count, rate, offset frames), strongest first,
        for audio x16 (16kHz). Each tempo hypothesis is tried resampled
        and with key lock."""
        if not len(self.h):
            return []
        t, f = peaks(spectrogram(x16))
        if len(t) < 4:
            return []
        per = {}
        for r in RATES:
            for fs in (1.0 / r, 1.0):
                h, tq = landmarks(t, f, tscale=r, fscale=fs)
                if not len(h):
                    continue
                lo = np.searchsorted(self.h, h, "left")
                hi = np.searchsorted(self.h, h, "right")
                cnt = hi - lo
                tot = int(cnt.sum())
                if not tot:
                    continue
                # the matching entries, without a Python loop per hash
                start = np.repeat(lo - np.r_[0, np.cumsum(cnt)[:-1]], cnt)
                idx = start + np.arange(tot)
                off = self.t[idx].astype(np.float64) - np.repeat(tq, cnt)
                key = self.s[idx].astype(np.int64) * 1_000_000 + np.round(off / 2).astype(np.int64) + 500_000
                u, c = np.unique(key, return_counts=True)
                top = np.argsort(-c)[:12]
                for kk, cc in zip(u[top], c[top]):
                    s = int(kk // 1_000_000)
                    if cc > per.get(s, (0,))[0]:
                        per[s] = (int(cc), float(r), float(((kk % 1_000_000) - 500_000) * 2))
        return sorted(per.items(), key=lambda x: -x[1][0])

    def end_pos(self, rate, off, n_samples):
        """MV seconds of the newest sample of the query."""
        return (off + n_samples / SR_IN * FPS * rate) / FPS
