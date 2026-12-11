"""Feature extraction for audio-matching sync.

16kHz mono -> 100fps x 24-band log-energy features, high-passed per band
(0.5s moving average removed) and normalized per frame, so DJ-side EQ,
gain and room coloration mostly cancel out.
"""
import numpy as np

SR = 16000
FRAME = 1024
HOP = 160  # 10ms -> 100fps
BANDS = 24
FMIN, FMAX = 80.0, 8000.0


def _band_edges():
    return np.exp(np.linspace(np.log(FMIN), np.log(FMAX), BANDS + 1))


def extract(samples, sr=SR):
    """samples: float32 mono array at `sr`. Returns (T, BANDS) float32."""
    if sr != SR:
        # simple linear resample (bridge feeds 16kHz; tests use 16kHz)
        n = int(len(samples) * SR / sr)
        samples = np.interp(np.linspace(0, len(samples) - 1, n),
                            np.arange(len(samples)), samples).astype(np.float32)
    if len(samples) < FRAME:
        return np.zeros((0, BANDS), dtype=np.float32)
    win = np.hanning(FRAME).astype(np.float32)
    n_frames = 1 + (len(samples) - FRAME) // HOP
    frames = np.lib.stride_tricks.as_strided(
        samples, shape=(n_frames, FRAME),
        strides=(samples.strides[0] * HOP, samples.strides[0])).copy()
    spec = np.abs(np.fft.rfft(frames * win, axis=1)) ** 2  # (T, F)
    freqs = np.fft.rfftfreq(FRAME, 1.0 / SR)
    edges = _band_edges()
    feats = np.zeros((n_frames, BANDS), dtype=np.float32)
    for b in range(BANDS):
        m = (freqs >= edges[b]) & (freqs < edges[b + 1])
        if m.any():
            feats[:, b] = spec[:, m].mean(axis=1)
    feats = np.log(feats + 1e-8)
    # per-band high-pass: subtract 0.5s moving average
    k = 51
    pad = np.pad(feats, ((k // 2, k // 2), (0, 0)), mode="edge")
    csum = np.vstack([np.zeros((1, BANDS), dtype=feats.dtype), np.cumsum(pad, axis=0)])
    ma = (csum[k:] - csum[:-k]) / k
    feats = feats - ma[:n_frames]
    # per-frame normalization across bands
    feats -= feats.mean(axis=1, keepdims=True)
    norm = np.linalg.norm(feats, axis=1, keepdims=True)
    feats /= np.maximum(norm, 1e-6)
    return feats.astype(np.float32)


def coarse(feats, time_factor=4, band_factor=2):
    """Downsample features for the search stage (25fps x 12 bands)."""
    t = (len(feats) // time_factor) * time_factor
    if t == 0:
        return np.zeros((0, BANDS // band_factor), dtype=np.float32)
    f = feats[:t].reshape(-1, time_factor, BANDS).mean(axis=1)
    f = f.reshape(len(f), BANDS // band_factor, band_factor).mean(axis=2)
    norm = np.linalg.norm(f, axis=1, keepdims=True)
    return (f / np.maximum(norm, 1e-6)).astype(np.float32)
