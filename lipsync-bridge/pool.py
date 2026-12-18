"""Pool: a curated set of MVs whose references are analysed ahead, and the
identifier that tells which pool song the DJ is playing.

Why (docs/pool-brief.md): LipSync must know which MV to follow, and the
DJ's PC is separate. Songs are identified by matching the microphone
against every pool reference at once.

Identification: each song's coarse features (12.5fps x 12 bands, z-norm)
are laid end to end on one long timeline with silent gaps; the live
window (last 3s) is correlated against the whole timeline per rate
(0.91-1.09 in steps of 0.03) by blockwise FFT, so a few hundred songs
cost a fraction of a second. The best song must clear a score and a
margin over the best *other* song, then be confirmed by a second scan at
least 1s later that agrees in position: the place in the song must have
moved on by exactly the time that passed (what an offline pool knows and
Shazam does not).

Speed (2026-12-18, docs/claude-spec-v2-log.md): the window was 8s with 3
agreeing scans 1s apart, about 10s after a song came in. Measured on 16
real MVs (DJ tempo x0.96-1.04, speaker, room noise down to 3dB SNR, hard
cuts and 8s crossfades): 3s and 2 scans confirm a hard cut in 3.5s
(median; was 11s) with no wrong song; 2.5s confirmed wrong songs. The
first scan's answer, when it clears a stricter score, is offered at once
as a candidate (about 2.5-3s).

At scale (bridge 0.6.9; ~1100 songs simulated with decoys): band energy
named songs for music not in the pool; songs with fingerprints are now
found by them only, and band energy (for songs still without them) only
confirms, with stricter rules, and offers no candidates.

Fingerprints (bridge 0.6.8, fingerprint.py): songs analysed with their
fingerprints are looked for by those first, in 1.5s, 2s and 3s windows
at once; a hard cut is then offered after 1.0s and confirmed after 2.0s
(16 real MVs, 60 mixes; no wrong song). A song confirmed and still the
loudest does not hide the next one coming in: the next one is judged
against the other songs only (safe with fingerprints, where a song not
playing gathers about 5 agreeing landmarks; with the band-energy
correlation this confirmed songs that were not playing). Songs without
fingerprints are found the band-energy way as before.
"""
import json
import os
import threading
import time

import numpy as np

from features import FPS, CENTER_S, SR, znorm
import fingerprint
import tools

ID_FACTOR = 8                  # 100fps -> 12.5fps
ID_FPS = FPS / ID_FACTOR
ID_BANDS = 12
ID_WIN_S = 3.0
ID_RATES = np.round(np.arange(0.91, 1.0901, 0.03), 2)
# Band energy (songs without fingerprints). Measured at a pool of ~500
# songs (2026-12-18, docs/claude-spec-v2-log.md, 2000曲で誤検出): with
# 0.15 / 0.05 / 2 scans over 1s, music not in the pool was confirmed as
# some song in 1 run of 16 and offered as a candidate in 7 (at 150 songs:
# 2 and 16). With these, none; a hard cut then takes 5s. No candidates.
ID_SCORE_MIN = 0.20
ID_MARGIN_MIN = 0.08
ID_CONFIRM = 3
ID_SPAN_S = 2.0                # the agreeing scans span at least this long
FP_CONFIRM = 2                 # fingerprints: 2 scans over 1s (no wrong
FP_SPAN_S = 1.0                #   song at ~1100 songs, in or out of the pool)
ID_AGREE_S = 0.35
FP_WINS = (1.5, 2.0, 3.0)      # fingerprint windows, shortest first
FP_CMIN3 = 10                  # agreeing landmarks needed in 3s (in
FP_FLOOR = 5                   #   proportion for shorter, at least 5)
FP_RATIO = 2.5                 # ... and this many times the next song's
FP_REBUILD_S = 5.0             # rebuild the index at most this often
GAP = 24                       # silent frames between songs
BLOCK_N = 32768                # FFT size per block


def id_coarse(feats):
    t = (len(feats) // ID_FACTOR) * ID_FACTOR
    if t == 0:
        return np.zeros((0, ID_BANDS), dtype=np.float32)
    f = feats[:t].reshape(-1, ID_FACTOR, feats.shape[1]).mean(axis=1)
    f = f.reshape(len(f), ID_BANDS, -1).mean(axis=2)
    return f.astype(np.float32)


def _resample(f, rate):
    n = max(2, int(round(len(f) * rate)))
    idx = np.linspace(0, len(f) - 1, n)
    lo = np.floor(idx).astype(int)
    hi = np.minimum(lo + 1, len(f) - 1)
    w = (idx - lo)[:, None]
    return (f[lo] * (1 - w) + f[hi] * w).astype(np.float32)


def id_features(feats):
    """What the identifier keeps per song: coarse and normalised (about
    0.14MB for 4 minutes, against 2.3MB for the full features)."""
    return znorm(id_coarse(np.asarray(feats, dtype=np.float32)))


class Index:
    """Immutable search structure over the analysed pool songs; `refs`
    maps ids to id_features()."""
    def __init__(self, refs):
        self.ids = []
        parts, starts = [], []
        pos = 0
        for vid, c in refs.items():
            if len(c) < 4 * ID_FPS:
                continue
            self.ids.append(vid)
            starts.append(pos)
            parts.append(c)
            parts.append(np.zeros((GAP, ID_BANDS), dtype=np.float32))
            pos += len(c) + GAP
        self.starts = np.array(starts, dtype=int)
        self.lens = np.array([len(p) for p in parts[0::2]], dtype=int)
        self.total = pos
        self.lmax = int(ID_WIN_S * ID_FPS * ID_RATES.max()) + 2
        self.hop = BLOCK_N - self.lmax
        self.blocks = []
        if not self.ids:
            return
        tl = np.concatenate(parts)
        for b0 in range(0, self.total, self.hop):
            seg = tl[b0:b0 + BLOCK_N]
            self.blocks.append((b0, len(seg), np.fft.rfft(seg, BLOCK_N, axis=0).astype(np.complex64)))
        # all blocks' spectra in one array: one batched product and inverse
        # FFT per rate instead of a Python loop over blocks (2026-12-19:
        # 2000 songs, 506ms -> see docs/claude-spec-v2-log.md)
        self.spec = np.stack([b[2] for b in self.blocks])
        self.b0s = np.array([b[0] for b in self.blocks])
        self.bns = np.array([b[1] for b in self.blocks])

    def scan(self, live_feats):
        """Best (song index, MV seconds of the newest frame, rate, score,
        margin over the best other song), or None."""
        if not self.ids:
            return None
        live = id_coarse(live_feats[-int(ID_WIN_S * FPS) // ID_FACTOR * ID_FACTOR:])
        if len(live) < ID_WIN_S * ID_FPS * 0.75:
            return None
        song_best = np.full(len(self.ids), -1.0)
        best = None
        for r in ID_RATES:
            lr = znorm(_resample(live, float(r)))
            L = len(lr)
            fl = np.fft.rfft(lr[::-1], BLOCK_N, axis=0)
            scores = np.full(self.total, -1.0, dtype=np.float32)
            conv = np.fft.irfft(np.einsum("bfk,fk->bf", self.spec, fl.astype(np.complex64)), BLOCK_N, axis=1)
            for j in range(len(self.blocks)):
                # lag k (window start at b0+k) is valid while it fits the block
                b0, n = int(self.b0s[j]), int(self.bns[j])
                valid = min(self.hop, n - L + 1)
                if valid > 0:
                    scores[b0:b0 + valid] = conv[j, L - 1:L - 1 + valid] / (L * ID_BANDS)
            # per song: window must start inside the song and fit in it
            # (the maximum of each song's stretch at once, not song by song)
            fit = self.lens >= L
            if not fit.any():
                continue
            st, en = self.starts[fit], self.starts[fit] + self.lens[fit] - L + 1
            bounds = np.ravel(np.column_stack([st, en]))
            if bounds[-1] >= len(scores):
                bounds = bounds[:-1]
            mx = np.maximum.reduceat(scores, bounds)[0::2]
            songs = np.nonzero(fit)[0]
            better = mx > song_best[songs]
            if better.any():
                song_best[songs[better]] = mx[better]
                j = int(np.argmax(np.where(better, mx, -np.inf)))
                if best is None or mx[j] > best[0]:
                    s = int(songs[j])
                    k = int(np.argmax(scores[self.starts[s]:self.starts[s] + self.lens[s] - L + 1]))
                    best = (float(mx[j]), s, k, float(r), L)
        if best is None:
            return None
        score, s, k, r, L = best
        others = np.delete(song_best, s)
        margin = score - (float(others.max()) if len(others) else 0.0)
        end_pos = ((k + L - 1) * ID_FACTOR + (ID_FACTOR - 1) / 2) / FPS + CENTER_S + (ID_FACTOR - 1) / 2 / FPS * r
        return s, end_pos, r, score, margin


class Identifier:
    """Confirmed song detection over repeated scans."""
    def __init__(self):
        self.refs = {}
        self.index = Index({})
        self.dirty = False
        self.lock = threading.Lock()
        self.pending = None
        self.current = None     # {"id", "pos", "rate", "t", "score"}
        self.last_seen = 0.0
        self.prints = {}        # id -> (hashes, times)
        self.fp_index = fingerprint.FpIndex({})
        self.fp_dirty = False
        self._fp_built = 0.0

    def candidate(self):
        """The song the last scan heard, not confirmed yet, when it is
        clear enough to offer (a song other than the confirmed one)."""
        p = self.pending
        if not p or (self.current and self.current["id"] == p["id"]):
            return None
        if not p.get("fp"):
            # a single band-energy scan is never offered: at a large pool
            # it named some song for music not in the pool in most runs
            return None
        return p

    def set_ref(self, vid, feats):
        """Keep only the coarse form: the full features of hundreds of
        songs would take a gigabyte; the matcher loads one from the cache
        when LipSync follows it."""
        c = id_features(feats)
        with self.lock:
            self.refs[vid] = c
            self.dirty = True

    def set_prints(self, vid, prints):
        with self.lock:
            self.prints[vid] = prints
            self.fp_dirty = True

    def drop(self, vid):
        with self.lock:
            if self.refs.pop(vid, None) is not None:
                self.dirty = True
            if self.prints.pop(vid, None) is not None:
                self.fp_dirty = True

    def rebuild_if_needed(self):
        with self.lock:
            if not self.dirty:
                return
            # songs found by their fingerprints are left out: at a pool of
            # ~1200 songs the band-energy scan confirmed some song for
            # music not in the pool in 15 runs of 16 (fingerprints: none)
            fp = set(self.fp_index.ids)
            refs = {k: v for k, v in self.refs.items() if k not in fp}
            self.dirty = False
        self.index = Index(refs)  # swapped in whole: scans use a snapshot

    def rebuild_prints_if_needed(self, now=None):
        now = time.monotonic() if now is None else now
        with self.lock:
            if not self.fp_dirty or (len(self.fp_index.ids) and now - self._fp_built < FP_REBUILD_S):
                return
            prints = dict(self.prints)
            self.fp_dirty = False
        self.fp_index = fingerprint.FpIndex(prints)
        self._fp_built = now
        with self.lock:
            self.dirty = True       # the band-energy index leaves these songs out

    def _fp_scan(self, audio, t):
        """The fingerprint answer (id, pos, rate, score) or None; keeps the
        confirmed song alive while it is still heard."""
        fx = self.fp_index
        for w in FP_WINS:
            x = audio[-int(w * SR):]
            if len(x) < int(w * SR * 0.9):
                continue
            cmin = max(FP_FLOOR, round(FP_CMIN3 * w / 3))
            v = fx.votes(x)
            if v and self.current and fx.ids[v[0][0]] == self.current["id"]:
                k, (c, r, off) = v[0]
                if c >= cmin:
                    self.current.update(pos=fx.end_pos(r, off, len(x)), rate=r, t=t)
                    self.last_seen = t
                v = v[1:]          # look for the song coming in beside it
            if v and v[0][1][0] >= cmin and v[0][1][0] >= FP_RATIO * max(v[1][1][0] if len(v) > 1 else 0, 1):
                k, (c, r, off) = v[0]
                return fx.ids[k], fx.end_pos(r, off, len(x)), r, min(0.99, c / 40.0)
        return None

    def step(self, live_feats, t, audio=None):
        """One scan at time t (the newest frame's time); `audio` (16kHz,
        ending at the same moment) for the fingerprints. Returns the
        confirmed detection or None."""
        fp = None
        if audio is not None and len(self.fp_index.ids):
            fp = self._fp_scan(audio, t)
        if fp is not None:
            vid, pos, rate, score = fp
            margin = 1.0
        else:
            idx = self.index
            res = idx.scan(live_feats)
            if res is None or res[3] < ID_SCORE_MIN or res[4] < ID_MARGIN_MIN:
                self.pending = None
                if self.current and t - self.last_seen > 12.0:
                    self.current = None
                return self.current
            s, pos, rate, score, margin = res
            vid = idx.ids[s]
        p = self.pending
        if p and p["id"] == vid and abs(pos - (p["pos"] + p["rate"] * (t - p["t"]))) < ID_AGREE_S:
            p.update(pos=pos, rate=rate, t=t, hits=p["hits"] + 1, score=score, margin=max(p["margin"], margin))
        else:
            p = self.pending = {"id": vid, "pos": pos, "rate": rate, "t": t, "t0": t, "hits": 1, "score": score, "margin": margin}
        p["fp"] = fp is not None
        need, span = (FP_CONFIRM, FP_SPAN_S) if p["fp"] else (ID_CONFIRM, ID_SPAN_S)
        if p["hits"] >= need and t - p["t0"] >= span:
            self.current = {"id": vid, "pos": pos, "rate": rate, "t": t, "score": score, "fp": p["fp"]}
            self.last_seen = t
        elif self.current and self.current["id"] == vid:
            self.current.update(pos=pos, rate=rate, t=t, score=score)
            self.last_seen = t
        return self.current


class Pool:
    """The pool list, persisted next to the reference cache."""
    def __init__(self, path=None):
        self.path = path or os.path.join(tools.CACHE_DIR, "pool.json")
        self.items = {}   # id -> {"title", "state", "code", "added"}
        self.load()

    def load(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
            for it in data.get("items", []):
                self.items[it["id"]] = {"title": it.get("title", ""), "state": "pending", "code": None, "added": it.get("added", 0)}
        except (FileNotFoundError, ValueError):
            pass
        tools.POOL_KEEP.update(self.items)

    def save(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"items": [{"id": k, "title": v["title"], "added": v["added"]} for k, v in self.items.items()]}, f, ensure_ascii=False)
        os.replace(tmp, self.path)

    def add(self, pairs):
        n = 0
        for vid, title in pairs:
            if vid in self.items:
                if title and tools.title_missing(self.items[vid]["title"], vid) and not tools.title_missing(title, vid):
                    self.items[vid]["title"] = title
                continue
            self.items[vid] = {"title": title or "", "state": "pending", "code": None, "added": time.time()}
            n += 1
        tools.POOL_KEEP.update(self.items)
        self.save()
        return n

    def replace(self, pairs):
        """Make the pool exactly `pairs` (the user's JSON file is the
        source of truth): others leave, new ones queue, kept ones keep
        their state. Returns the ids that left."""
        want = dict(pairs)
        gone = [k for k in self.items if k not in want]
        for k in gone:
            del self.items[k]
        for vid, title in pairs:
            if vid in self.items:
                if title:
                    self.items[vid]["title"] = title
            else:
                self.items[vid] = {"title": title or "", "state": "pending", "code": None, "added": time.time()}
        tools.POOL_KEEP.clear()
        tools.POOL_KEEP.update(self.items)
        self.save()
        return gone

    def remove(self, vid):
        if self.items.pop(vid, None) is not None:
            tools.POOL_KEEP.discard(vid)
            self.save()

    def summary(self, paused_s=0):
        items = [{"id": k, "title": v["title"], "state": v["state"], "code": v["code"], "msg": v.get("msg"),
                  "fp": bool(v.get("fp")), "fpBusy": bool(v.get("fpBusy")), "redo": bool(v.get("redo"))} for k, v in self.items.items()]
        done = sum(1 for v in self.items.values() if v["state"] in ("ready", "error"))
        return {"type": "pool", "items": items, "done": done, "total": len(items),
                "ready": sum(1 for v in self.items.values() if v["state"] == "ready"),
                "fp": sum(1 for v in self.items.values() if v["state"] == "ready" and v.get("fp")),
                "paused": int(paused_s)}
