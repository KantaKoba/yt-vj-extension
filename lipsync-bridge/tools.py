"""Reference-audio acquisition: fetch MV audio, extract features, cache.

The source audio file is deleted right after feature extraction; only the
feature array (.npy) is kept. Fetching YouTube audio is the user's
responsibility under YouTube's terms.
"""
import os
import subprocess
import sys
import tempfile
import wave

import numpy as np

from features import extract, SR

CACHE_DIR = os.path.join(os.path.expanduser("~"), ".ytvj-lipsync", "refs")


def cache_path(video_id):
    return os.path.join(CACHE_DIR, f"{video_id}.npy")


def decode_to_16k_mono(path):
    """Decode an audio file to 16kHz mono float32. Tries PyAV, then
    ffmpeg, then the stdlib wave module (WAV only)."""
    try:
        import av
        container = av.open(path)
        stream = container.streams.audio[0]
        resampler = av.AudioResampler(format="fltp", layout="mono", rate=SR)
        chunks = []
        for frame in container.decode(stream):
            for out in resampler.resample(frame):
                chunks.append(out.to_ndarray()[0])
        if chunks:
            return np.concatenate(chunks).astype(np.float32)
    except Exception:
        pass
    try:
        out = subprocess.run(
            ["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(SR),
             "-f", "f32le", "-"],
            capture_output=True, timeout=120)
        if out.returncode == 0 and out.stdout:
            return np.frombuffer(out.stdout, dtype=np.float32).copy()
    except Exception:
        pass
    with wave.open(path, "rb") as w:
        n = w.getnframes()
        raw = w.readframes(n)
        dtype = {1: np.int8, 2: np.int16, 4: np.int32}[w.getsampwidth()]
        data = np.frombuffer(raw, dtype=dtype).astype(np.float32)
        if w.getnchannels() > 1:
            data = data.reshape(-1, w.getnchannels()).mean(axis=1)
        data /= float(np.iinfo(dtype).max)
        if w.getframerate() != SR:
            m = int(len(data) * SR / w.getframerate())
            data = np.interp(np.linspace(0, len(data) - 1, m),
                             np.arange(len(data)), data).astype(np.float32)
        return data


def features_from_file(path):
    return extract(decode_to_16k_mono(path))


def fetch_reference(video_id, log=print):
    """Return reference features for a YouTube video id (cached)."""
    cp = cache_path(video_id)
    if os.path.exists(cp):
        return np.load(cp)
    os.makedirs(CACHE_DIR, exist_ok=True)
    url = f"https://www.youtube.com/watch?v={video_id}"
    with tempfile.TemporaryDirectory() as td:
        tmpl = os.path.join(td, "audio.%(ext)s")
        log(f"[lipsync] fetching reference audio: {video_id}")
        r = subprocess.run(
            [sys.executable, "-m", "yt_dlp", "-f", "bestaudio[ext=webm]/bestaudio/best",
             "--no-playlist", "-o", tmpl, url],
            capture_output=True, text=True, timeout=300)
        files = [os.path.join(td, f) for f in os.listdir(td)]
        if r.returncode != 0 or not files:
            raise RuntimeError(f"yt-dlp failed: {r.stderr.strip()[-300:]}")
        feats = features_from_file(files[0])
    np.save(cp, feats.astype(np.float16))
    log(f"[lipsync] reference cached: {video_id} ({len(feats)} frames)")
    return feats


def reference_from_local_file(video_id, path):
    """Cache reference features from a local audio file (testing / offline)."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    feats = features_from_file(path)
    np.save(cache_path(video_id), feats.astype(np.float16))
    return feats
