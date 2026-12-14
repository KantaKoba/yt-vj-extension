"""Tempo tests (no network): synthetic kicks at 174, 128 and 92 BPM in
noise; the BPM within 0.3 and the first beat within 70ms (modulo the
beat). The octave (174 not 87) must be right.
Run: python -B test_tempo.py
"""
import sys

import numpy as np

import tempo
from features import extract, SR

failed = 0
for bpm, first in ((174, 0.37), (128, 1.2), (92, 0.6)):
    rng = np.random.default_rng(1)
    x = rng.normal(0, 0.01, 90 * SR).astype(np.float32)
    for b in np.arange(first, 88, 60 / bpm):
        i, L = int(b * SR), 1200
        x[i:i + L] += (np.exp(-np.arange(L) / 200) * (np.sin(2 * np.pi * 90 * np.arange(L) / SR) + 0.5 * rng.normal(0, 1, L))).astype(np.float32) * 0.6
    est = tempo.estimate(extract(x))
    period = 60 / bpm
    ok = est is not None and abs(est[0] - bpm) < 0.3
    if ok:
        d = (est[1] - first) % period
        ok = min(d, period - d) < 0.07
    print(("PASS  " if ok else "FAIL  ") + f"{bpm} BPM, first beat {first}s -> {est}")
    failed += 0 if ok else 1
print("PASS" if not failed else f"{failed} FAILED")
sys.exit(1 if failed else 0)
