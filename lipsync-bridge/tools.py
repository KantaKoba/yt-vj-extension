"""Reference-audio acquisition: fetch MV audio, extract features, cache.

Decision (docs/phase5-lipsync-spec.md 9.1): the reference is the MV's own
audio fetched with yt-dlp, for accuracy. The downloaded file is deleted
right after feature extraction; only the feature array (.npy, float16)
is kept, and the cache is bounded. Using yt-dlp on YouTube is each
user's own responsibility under YouTube's terms (see README).
"""
import os
import subprocess
import sys
import tempfile
import wave

import numpy as np

from features import extract, resample, SR, FEAT_VERSION

# YTVJ_LIPSYNC_CACHE overrides the location (tests keep it in the project).
CACHE_DIR = os.environ.get("YTVJ_LIPSYNC_CACHE") or os.path.join(os.path.expanduser("~"), ".ytvj-lipsync", "refs")
CACHE_MAX_FILES = 400          # ~1.4MB per 5-minute song
CACHE_MAX_BYTES = 800 * 1024 * 1024


class RefError(Exception):
    """Reference fetch failed. code: age | unavailable | ytdlp | runtime | other."""
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


def cache_path(video_id):
    return os.path.join(CACHE_DIR, f"{video_id}.v{FEAT_VERSION}.npy")


def prune_cache(keep=()):
    """Drop the least recently used references beyond the limits. Ids in
    `keep` (the pool) are never dropped; pool.json is left alone."""
    try:
        files = [os.path.join(CACHE_DIR, f) for f in os.listdir(CACHE_DIR)]
    except FileNotFoundError:
        return
    keep = {cache_path(i) for i in keep}
    # leftovers of interrupted runs or of older feature versions
    for f in files:
        if os.path.basename(f) == "pool.json":
            continue
        if not f.endswith(f".v{FEAT_VERSION}.npy"):
            try:
                os.remove(f)
            except OSError:
                pass
    files = [f for f in files if f.endswith(f".v{FEAT_VERSION}.npy") and os.path.exists(f) and f not in keep]
    files.sort(key=lambda f: os.path.getatime(f), reverse=True)
    total = 0
    for k, f in enumerate(files):
        total += os.path.getsize(f)
        if k >= CACHE_MAX_FILES or total > CACHE_MAX_BYTES:
            try:
                os.remove(f)
            except OSError:
                pass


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
        raw = w.readframes(w.getnframes())
        dtype = {1: np.int8, 2: np.int16, 4: np.int32}[w.getsampwidth()]
        data = np.frombuffer(raw, dtype=dtype).astype(np.float32)
        if w.getnchannels() > 1:
            data = data.reshape(-1, w.getnchannels()).mean(axis=1)
        data /= float(np.iinfo(dtype).max)
        return resample(data, w.getframerate())


def features_from_file(path):
    return extract(decode_to_16k_mono(path))


def classify_ytdlp_error(stderr):
    s = (stderr or "").lower()
    if "confirm your age" in s or "age-restricted" in s or "inappropriate for some users" in s:
        return "age"
    if "video unavailable" in s or "private video" in s or "has been removed" in s or "not available in your country" in s:
        return "unavailable"
    if "javascript runtime" in s or "js runtime" in s or "deno" in s or "jsc" in s:
        return "runtime"
    if "no module named yt_dlp" in s or "requested format is not available" in s or "nsig" in s or "signature" in s or "http error 403" in s:
        return "ytdlp"
    return "other"


# Ids of the pool, kept out of pruning (set by the bridge).
POOL_KEEP = set()


def list_playlist(url):
    """[(id, title)] of a YouTube playlist (or a single video URL), via
    yt-dlp's flat listing (no media is fetched)."""
    try:
        r = subprocess.run([sys.executable, "-m", "yt_dlp", "-J", "--flat-playlist", "--no-warnings", url],
                           capture_output=True, text=True, timeout=120)
    except subprocess.TimeoutExpired:
        raise RefError("other", "playlist listing timed out")
    if r.returncode != 0 or not r.stdout.strip():
        err = (r.stderr or "").strip()
        raise RefError(classify_ytdlp_error(err), err[-300:] or "yt-dlp failed")
    return parse_playlist_json(r.stdout)


def parse_playlist_json(text):
    import json
    info = json.loads(text)
    entries = info.get("entries")
    if entries is None:  # a single video
        entries = [info]
    out = []
    for e in entries:
        vid = (e or {}).get("id")
        if vid and len(vid) == 11:
            out.append((vid, (e.get("title") or "").strip()))
    return out


def fetch_reference(video_id, log=print):
    """Return reference features for a YouTube video id (cached)."""
    cp = cache_path(video_id)
    if os.path.exists(cp):
        os.utime(cp)  # keep recently used references
        return np.load(cp).astype(np.float32)
    os.makedirs(CACHE_DIR, exist_ok=True)
    url = f"https://www.youtube.com/watch?v={video_id}"
    with tempfile.TemporaryDirectory() as td:
        tmpl = os.path.join(td, "audio.%(ext)s")
        log(f"[lipsync] fetching reference audio: {video_id}")
        try:
            r = subprocess.run(
                [sys.executable, "-m", "yt_dlp", "-q", "--no-warnings", "--no-playlist",
                 "-f", "bestaudio[acodec=opus]/bestaudio/best", "-o", tmpl, url],
                capture_output=True, text=True, timeout=300)
        except subprocess.TimeoutExpired:
            raise RefError("other", "yt-dlp timed out")
        files = [os.path.join(td, f) for f in os.listdir(td)]
        if r.returncode != 0 or not files:
            err = (r.stderr or "").strip()
            raise RefError(classify_ytdlp_error(err), err[-300:] or "yt-dlp failed")
        feats = features_from_file(files[0])
        # the temporary directory (with the audio) is deleted here
    if len(feats) < 500:
        raise RefError("other", "reference too short or silent")
    np.save(cp, feats.astype(np.float16))
    prune_cache(POOL_KEEP)
    log(f"[lipsync] reference cached: {video_id} ({len(feats)} frames)")
    return feats


def reference_from_local_file(video_id, path):
    """Cache reference features from a local audio file (tests / offline)."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    feats = features_from_file(path)
    np.save(cache_path(video_id), feats.astype(np.float16))
    return feats
