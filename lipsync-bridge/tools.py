"""Reference-audio acquisition: fetch MV audio, extract features, cache.

Decision (docs/phase5-lipsync-spec.md 9.1): the reference is the MV's own
audio fetched with yt-dlp, for accuracy. The downloaded file is deleted
right after feature extraction; only the feature array (.npy, float16)
is kept, and the cache is bounded. Using yt-dlp on YouTube is each
user's own responsibility under YouTube's terms (see README).
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import wave

import numpy as np

from features import extract, resample, SR, FEAT_VERSION

# YTVJ_LIPSYNC_CACHE overrides the location (tests keep it in the project);
# the data folder (settings, log, downloaded tools) is then the same place.
_OVERRIDE = os.environ.get("YTVJ_LIPSYNC_CACHE")
DATA_DIR = _OVERRIDE or os.path.join(os.path.expanduser("~"), ".ytvj-lipsync")
CACHE_DIR = _OVERRIDE or os.path.join(DATA_DIR, "refs")
SETTINGS = os.path.join(DATA_DIR, "settings.json")


def load_settings():
    try:
        with open(SETTINGS, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, ValueError):
        return {}


def save_settings(**kw):
    s = load_settings()
    s.update(kw)
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = SETTINGS + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(s, f, ensure_ascii=False)
    os.replace(tmp, SETTINGS)
    return s


# ---- JavaScript runtime for yt-dlp (Deno) ----
# YouTube needs a JS runtime for yt-dlp. If Deno is not installed, it is
# downloaded once (official release zip) into the data folder.
DENO_URLS = {
    "win32": "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip",
    "linux": "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip",
    "darwin": "https://github.com/denoland/deno/releases/latest/download/deno-aarch64-apple-darwin.zip",
}


def deno_path(download=True, log=print):
    found = shutil.which("deno")
    if found:
        return found
    exe = os.path.join(DATA_DIR, "tools", "deno.exe" if os.name == "nt" else "deno")
    if os.path.exists(exe):
        return exe
    if not download:
        return None
    url = DENO_URLS.get(sys.platform)
    if not url:
        return None
    import urllib.request
    import zipfile
    os.makedirs(os.path.dirname(exe), exist_ok=True)
    log("[lipsync] downloading Deno (JavaScript runtime for yt-dlp), once")
    tmp = exe + ".zip"
    urllib.request.urlretrieve(url, tmp)
    with zipfile.ZipFile(tmp) as z:
        z.extract(os.path.basename(exe), os.path.dirname(exe))
    os.remove(tmp)
    if os.name != "nt":
        os.chmod(exe, 0o755)
    return exe


def _ydl_opts(**kw):
    opts = {"quiet": True, "no_warnings": True, "noprogress": True}
    try:
        d = deno_path()
    except Exception:
        d = None
    if d:
        opts["js_runtimes"] = {"deno": {"path": d}}
    opts.update(kw)
    return opts
CACHE_MAX_FILES = 400          # ~1.4MB per 5-minute song
CACHE_MAX_BYTES = 800 * 1024 * 1024


class RefError(Exception):
    """Reference fetch failed. code: age | unavailable | ytdlp | runtime | rate | decode | other."""
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


def cache_path(video_id):
    return os.path.join(CACHE_DIR, f"{video_id}.v{FEAT_VERSION}.npy")


def prints_path(video_id):
    """The song's fingerprints (fingerprint.py), next to its features."""
    import fingerprint
    return os.path.join(CACHE_DIR, f"{video_id}.fp{fingerprint.VERSION}.npz")


def has_prints(video_id):
    return os.path.exists(prints_path(video_id))


def load_prints(video_id):
    """(hashes, times) or None."""
    try:
        with np.load(prints_path(video_id)) as z:
            return z["h"].astype(np.int32), z["t"].astype(np.uint16)
    except (OSError, ValueError, KeyError):
        return None


def save_prints(video_id, audio16):
    import fingerprint
    h, t = fingerprint.song_prints(audio16)
    os.makedirs(CACHE_DIR, exist_ok=True)
    tmp = prints_path(video_id) + ".tmp.npz"
    np.savez(tmp, h=h, t=t)
    os.replace(tmp, prints_path(video_id))
    return h, t




def prune_cache(keep=()):
    """Drop the least recently used references beyond the limits. Ids in
    `keep` (the pool) are never dropped; pool.json is left alone."""
    try:
        files = [os.path.join(CACHE_DIR, f) for f in os.listdir(CACHE_DIR)]
    except FileNotFoundError:
        return
    keep = {cache_path(i) for i in keep}
    import fingerprint
    fp_end = f".fp{fingerprint.VERSION}.npz"
    # leftovers of interrupted runs or of older feature versions
    for f in files:
        if os.path.basename(f) == "pool.json":
            continue
        if not (f.endswith(f".v{FEAT_VERSION}.npy") or (f.endswith(fp_end) and not f.endswith(".tmp" + fp_end))):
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
            try:   # its fingerprints go with it
                os.remove(f[:-len(f".v{FEAT_VERSION}.npy")] + fp_end)
            except OSError:
                pass


def decode_to_16k_mono(path, allow_ffmpeg=True):
    """Decode an audio file to 16kHz mono float32. Tries PyAV (the only
    decoder in the Windows build), then ffmpeg, then the stdlib wave
    module (WAV only). When all fail, says why each one did."""
    why = []
    try:
        import av
        with av.open(path) as container:
            stream = container.streams.audio[0]
            resampler = av.AudioResampler(format="fltp", layout="mono", rate=SR)
            chunks = []
            for frame in container.decode(stream):
                for out in resampler.resample(frame):
                    chunks.append(out.to_ndarray()[0])
            for out in resampler.resample(None):   # flush
                chunks.append(out.to_ndarray()[0])
        if chunks:
            return np.concatenate(chunks).astype(np.float32)
        why.append("av: no audio frames")
    except Exception as e:
        why.append(f"av: {type(e).__name__}: {e}")
    if allow_ffmpeg:
        try:
            out = subprocess.run(
                ["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(SR),
                 "-f", "f32le", "-"],
                capture_output=True, timeout=120)
            if out.returncode == 0 and out.stdout:
                return np.frombuffer(out.stdout, dtype=np.float32).copy()
            why.append(f"ffmpeg: exit {out.returncode}")
        except Exception as e:
            why.append(f"ffmpeg: {type(e).__name__}")
    try:
        with wave.open(path, "rb") as w:
            raw = w.readframes(w.getnframes())
            dtype = {1: np.int8, 2: np.int16, 4: np.int32}[w.getsampwidth()]
            data = np.frombuffer(raw, dtype=dtype).astype(np.float32)
            if w.getnchannels() > 1:
                data = data.reshape(-1, w.getnchannels()).mean(axis=1)
            data /= float(np.iinfo(dtype).max)
            return resample(data, w.getframerate())
    except Exception as e:
        why.append(f"wave: {e}")
    raise RefError("decode", f"cannot decode {os.path.basename(path)}: " + "; ".join(why))


def features_from_file(path):
    return extract(decode_to_16k_mono(path))


def is_cached(video_id):
    return os.path.exists(cache_path(video_id))


def classify_ytdlp_error(stderr):
    s = (stderr or "").lower()
    # YouTube throttling a burst of fetches (a pool of hundreds): not the
    # video's fault; the pool worker waits and tries again.
    if "not a bot" in s or "http error 429" in s or "too many requests" in s or "rate-limit" in s or "rate limit" in s:
        return "rate"
    if "confirm your age" in s or "age-restricted" in s or "inappropriate for some users" in s:
        return "age"
    if "playlist does not exist" in s or "playlist is private" in s or "this playlist type is unviewable" in s:
        return "unavailable"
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
    yt-dlp's flat listing (no media is fetched). yt-dlp runs in-process:
    the frozen (exe) build has no Python to start it with. A Mix
    (list=RD...) is YouTube's endless auto playlist, not a curated one:
    refused rather than adding hundreds of songs."""
    import urllib.parse
    lid = (urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get("list") or [""])[0]
    if lid.startswith("RD"):
        raise RefError("mix", "a YouTube Mix (list=RD...) cannot be used as a pool")
    try:
        import yt_dlp
        with yt_dlp.YoutubeDL(_ydl_opts(extract_flat="in_playlist", skip_download=True)) as ydl:
            info = ydl.extract_info(url, download=False)
    except ImportError:
        raise RefError("ytdlp", "yt-dlp is not installed")
    except Exception as e:
        raise RefError(classify_ytdlp_error(str(e)), str(e)[-300:])
    return parse_playlist_json(info)


def parse_playlist_json(info):
    if isinstance(info, str):
        info = json.loads(info)
    entries = info.get("entries")
    if entries is None:  # a single video
        entries = [info]
    out = []
    for e in entries:
        vid = (e or {}).get("id")
        if vid and len(vid) == 11:
            out.append((vid, (e.get("title") or "").strip()))
    return out


def title_missing(title, video_id=""):
    """A pool title that is not a title: empty, the id, or a link (songs
    added by URL or from a list that had no names)."""
    t = (title or "").strip()
    return not t or t == video_id or bool(re.search(r"https?://|youtu\.?be|watch\?v=", t, re.I))


def video_title(video_id, timeout=6):
    """The video's title from YouTube's oEmbed (small and quick; no
    yt-dlp, no download). None when it cannot be had."""
    import urllib.parse
    import urllib.request
    url = "https://www.youtube.com/oembed?format=json&url=" + urllib.parse.quote(f"https://www.youtube.com/watch?v={video_id}", safe="")
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=timeout) as r:
            return (json.loads(r.read().decode("utf-8")).get("title") or "").strip() or None
    except Exception:
        return None


def fetch_reference(video_id, log=print, need_prints=False, force=False):
    """Return reference features for a YouTube video id (cached). Every
    download also leaves the song's fingerprints; with need_prints a
    song cached without them (analysed before 0.6.8) is fetched again;
    with force it is fetched again anyway (re-analysis: the old cache is
    replaced only when the new one is made)."""
    cp = cache_path(video_id)
    if not force and os.path.exists(cp) and (not need_prints or has_prints(video_id)):
        os.utime(cp)  # keep recently used references
        return np.load(cp).astype(np.float32)
    os.makedirs(CACHE_DIR, exist_ok=True)
    url = f"https://www.youtube.com/watch?v={video_id}"
    # ignore_cleanup_errors: on Windows a file still open (a decoder that
    # did not close it) cannot be deleted; that must not fail the song.
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
        tmpl = os.path.join(td, "audio.%(ext)s")
        log(f"[lipsync] fetching reference audio: {video_id}")
        try:
            import yt_dlp
            with yt_dlp.YoutubeDL(_ydl_opts(noplaylist=True, format="bestaudio[acodec=opus]/bestaudio/best",
                                            outtmpl=tmpl, socket_timeout=30)) as ydl:
                ydl.download([url])
        except ImportError:
            raise RefError("ytdlp", "yt-dlp is not installed")
        except Exception as e:
            raise RefError(classify_ytdlp_error(str(e)), str(e)[-300:])
        files = [os.path.join(td, f) for f in os.listdir(td)]
        if not files:
            raise RefError("other", "yt-dlp produced no file")
        audio = decode_to_16k_mono(files[0])
        feats = extract(audio)
        # the temporary directory (with the audio) is deleted here
    if len(feats) < 500:
        raise RefError("other", "reference too short or silent")
    np.save(cp, feats.astype(np.float16))
    try:
        save_prints(video_id, audio)
    except Exception as e:      # the features alone still work
        log(f"[lipsync] fingerprints failed for {video_id}: {e}")
    del audio
    prune_cache(POOL_KEEP)
    log(f"[lipsync] reference cached: {video_id} ({len(feats)} frames)")
    return feats


def reference_from_local_file(video_id, path):
    """Cache reference features from a local audio file (tests / offline)."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    audio = decode_to_16k_mono(path)
    feats = extract(audio)
    np.save(cache_path(video_id), feats.astype(np.float16))
    save_prints(video_id, audio)
    return feats
