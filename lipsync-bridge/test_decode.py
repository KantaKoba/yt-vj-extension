"""Decoding tests (no network). Run: python -B test_decode.py

The released v0.4.2 opened the downloaded audio with PyAV and never
closed it. On Windows an open file cannot be deleted, so leaving the
temporary folder failed and nearly every pool song ended as "取得失敗"
(on Linux, where tests ran, deleting an open file is allowed). These run
on the Windows build server too.
1. a webm/opus file decodes with PyAV alone and the folder can be removed
2. (shows the failure mode) a file left open blocks the removal on Windows
"""
import os
import sys
import tempfile

import numpy as np

import tools
from features import SR

failed = 0


def check(name, ok, extra=""):
    global failed
    print(("PASS  " if ok else "FAIL  ") + name + (f"  ({extra})" if extra else ""))
    failed += 0 if ok else 1


def make_webm(path):
    import av
    with av.open(path, "w", format="webm") as c:
        st = None
        for name in ("libopus", "opus"):
            try:
                st = c.add_stream(name, rate=48000)
                break
            except Exception:
                continue
        if st.codec_context.name == "opus":
            st.codec_context.options = {"strict": "experimental"}
        try:
            st.codec_context.layout = "mono"
        except Exception:
            st.layout = "mono"
        t = np.arange(48000 * 3) / 48000.0
        fr = av.AudioFrame.from_ndarray((0.3 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)[None, :], format="flt", layout="mono")
        fr.sample_rate = 48000
        for pk in st.encode(fr):
            c.mux(pk)
        for pk in st.encode(None):
            c.mux(pk)


# 1
err = None
n = 0
try:
    with tempfile.TemporaryDirectory() as td:
        p = os.path.join(td, "audio.webm")
        make_webm(p)
        n = len(tools.decode_to_16k_mono(p, allow_ffmpeg=False))
except Exception as e:
    err = f"{type(e).__name__}: {e}"
check("PyAV decodes and leaves the file closed (folder removable)", err is None and n > 2 * SR, err or f"{n} samples")

# 2
if os.name == "nt":
    import av
    blocked = False
    try:
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "audio.webm")
            make_webm(p)
            c = av.open(p)   # the v0.4.2 way: opened, never closed
            list(c.decode(c.streams.audio[0]))
    except PermissionError:
        blocked = True
    check("Windows: a file left open blocks the folder removal (v0.4.2 failure)", blocked)

print("PASS" if not failed else f"{failed} FAILED")
sys.exit(1 if failed else 0)
