"""Feature extraction for audio-matching sync.

16kHz mono -> 100fps x 24-band log-energy features. Each band is
high-passed by a causal one-pole average (~0.5s), the frame's mean across
bands is removed, and values are clipped. The same causal pipeline runs
on the reference and on the live window, so the newest live frame is
computed exactly like the reference frame it should match (a centred
average would treat the window's end differently). DJ-side EQ, gain and
room coloration mostly cancel out.

Frame k covers samples [k*HOP, k*HOP + FRAME); its centre is at
k/FPS + CENTER_S seconds of the input.
"""
import numpy as np

SR = 16000
FRAME = 1024          # 64ms
HOP = 160             # 10ms -> 100fps
FPS = SR / HOP
CENTER_S = FRAME / 2 / SR
BANDS = 24
FMIN, FMAX = 80.0, 8000.0
HP_ALPHA = 1.0 / 50   # one-pole high-pass, time constant ~0.5s
CLIP = 2.5
# Bump when the pipeline changes: cached reference features carry it in
# their file name, so stale caches are never matched against new ones.
FEAT_VERSION = 2


def _band_edges():
    return np.exp(np.linspace(np.log(FMIN), np.log(FMAX), BANDS + 1))


def _band_matrix():
    freqs = np.fft.rfftfreq(FRAME, 1.0 / SR)
    edges = _band_edges()
    m = np.zeros((len(freqs), BANDS), dtype=np.float32)
    for b in range(BANDS):
        sel = (freqs >= edges[b]) & (freqs < edges[b + 1])
        if not sel.any():  # narrow low band: take the nearest bin
            sel = np.zeros(len(freqs), dtype=bool)
            sel[int(np.argmin(np.abs(freqs - np.sqrt(edges[b] * edges[b + 1]))))] = True
        m[sel, b] = 1.0 / sel.sum()
    return m


_BANDM = _band_matrix()
_WIN = np.hanning(FRAME).astype(np.float32)


def resample(samples, sr):
    """Linear resample to SR (the bridge feeds 16kHz; files may differ)."""
    if sr == SR:
        return samples.astype(np.float32)
    n = int(len(samples) * SR / sr)
    return np.interp(np.linspace(0, len(samples) - 1, n),
                     np.arange(len(samples)), samples).astype(np.float32)


def _causal_highpass(x):
    """Subtract a one-pole running mean along time (per band)."""
    out = np.empty_like(x)
    m = x[0].copy()
    for t in range(len(x)):
        m += HP_ALPHA * (x[t] - m)
        out[t] = x[t] - m
    return out


def extract(samples, sr=SR):
    """samples: float32 mono. Returns (T, BANDS) float32 features."""
    samples = resample(np.asarray(samples, dtype=np.float32), sr)
    if len(samples) < FRAME:
        return np.zeros((0, BANDS), dtype=np.float32)
    n_frames = 1 + (len(samples) - FRAME) // HOP
    frames = np.lib.stride_tricks.as_strided(
        samples, shape=(n_frames, FRAME),
        strides=(samples.strides[0] * HOP, samples.strides[0]))
    spec = np.abs(np.fft.rfft(frames * _WIN, axis=1)) ** 2
    feats = np.log(spec.astype(np.float32) @ _BANDM + 1e-8)
    feats = _causal_highpass(feats)
    feats -= feats.mean(axis=1, keepdims=True)
    return np.clip(feats, -CLIP, CLIP).astype(np.float32)


def last_frame_lag(n_samples):
    """Seconds from the newest frame's centre to the end of an input of
    n_samples: the time the matcher's `pos` refers to is the end of the
    input minus this."""
    if n_samples < FRAME:
        return 0.0
    last_start = (n_samples - FRAME) // HOP * HOP
    return (n_samples - (last_start + FRAME / 2)) / SR


def znorm(f):
    """Per band: zero mean, unit variance over time."""
    if len(f) == 0:
        return f
    sd = f.std(axis=0)
    return ((f - f.mean(axis=0)) / np.maximum(sd, 1e-6)).astype(np.float32)


def coarse(feats, time_factor=4, band_factor=2):
    """Downsample for the search stage: 25fps x 12 bands."""
    t = (len(feats) // time_factor) * time_factor
    if t == 0:
        return np.zeros((0, BANDS // band_factor), dtype=np.float32)
    f = feats[:t].reshape(-1, time_factor, BANDS).mean(axis=1)
    return f.reshape(len(f), BANDS // band_factor, band_factor).mean(axis=2).astype(np.float32)
