"""LipSync bridge v0.4: DJ-audio capture -> matching -> WebSocket clock.

Runs on the VJ PC. The DJ's sound reaches it through an input device
(the PC microphone, a line input or an audio interface). The reference
is the MV's own audio (tools.py, yt-dlp; only features are kept).

Usage:
  python -B bridge.py                     # default input device
  python -B bridge.py --device N          # or pick it later from the console
  python -B bridge.py --list-devices
  python -B bridge.py --prefetch VIDEO_ID # fetch reference features only
  python -B bridge.py --simulate ref.wav --offset 37.42 --rate 1.03
      # test mode: a synthetic DJ stream from a local file (no network)
  python -B bridge.py --selftest          # check the build (imports etc.)

Started by Chrome (Native Messaging, native.py) when the console opens;
the console registers it on first contact (`hello`). In that mode it
logs to bridge.log in the data folder and exits once no console has
been connected for a minute. Settings (input device by name, detection
on/off) are remembered in settings.json.

WebSocket ws://127.0.0.1:8765 (JSON, field `type`)
  console -> bridge
    video {id}        the deck to follow (its reference is loaded)
    prefetch {id}     load a reference ahead (every LOADed deck)
    relock            manual operation on the deck: search again
    devices           list input devices
    device {id}       switch the input device (null = default; remembered)
    hello {ext}       the console's extension id: register for auto-start
  bridge -> console
    clock {pos, rate, playing, conf, state, hold}   ~30Hz
        pos: MV seconds of what is heard now (extrapolated); state:
        search|track|wait; hold=true means "do not move the video"
    ref {id, state: loading|ready|error, code, msg, bpm, beat0, bpm_conf}
        bpm / beat0: the MV's tempo and first beat (tempo.py), when ready
    level {db, quiet, silent}                       ~5Hz
    devices {list:[{id,name,default}], current, error}
    status {msg}
  pool (docs/pool-brief.md)
  console -> bridge
    pool-list | pool-add {items:[{id,title}]} | pool-add-playlist {url}
    pool-set {items:[{id,title}]}   make the pool exactly this list
    pool-remove {id} | pool-retry | pool-reanalyze {id} or {all: true} | detect {on}
  bridge -> console
    pool {items:[{id,title,state,code,fp,fpBusy,redo}], done, total, ready, fp}
      fp: the song has fingerprints (else found the band-energy way);
      fpBusy: being fetched again (for them, or redo); redo: re-analysis asked
    pool-error {code, msg}
    detect {id, title, pos, rate, score, cand} | detect {id: null}
      cand: heard in one scan only (offered at once, not confirmed yet)
      fp: found by the song's fingerprints (else by band energy)
    detect-stats {ms, p95, period, fp, band}   every 3s while detecting:
      one scan's time (median / p95), the interval between scans, and
      how many songs are found by fingerprints / by band energy
        pos: MV seconds of what is heard now; sent about every half second
    console -> bridge (Shazam, docs/shazam-study.md)
    shazam {deck|null, req}       name the song heard from now on
    shazam-auto {on}              ask Shazam by itself when the pool
                                  does not know the song
    shazam-pick {song_title, song_artist, id, title, deck, source}
                                  a candidate was loaded (shazam-picks.csv)
  bridge -> console
    shazam-progress {deck, req, sec}   listening (seconds of fresh audio)
    shazam {deck|null, req, auto, found, confirmed, source, title,
            title_en, artist, pos, rate, more, update,
            candidates:[{id,title,channel,duration,score,motion}], error}
        more: a longer list follows (found by the anime's name) as the
        same answer with update: true
        pos: original-recording seconds of what is heard now (pool: MV)
    shazam-state {on}
  phone link (docs/phone-link.md)
    console -> bridge: phone {on}
    bridge -> console: phone-info {on, urls, name, key, port, error}
      name: ytvj-<key>.local, answered by multicast DNS (mdns.py), so
      the URL does not change with the network; urls[0] uses it
      name_seen / name_answered: multicast DNS packets that reached the
      bridge / questions for the name it answered; name_error
      fw: Windows Firewall on a public network (firewall.py), or null:
        {public, networks, allowed}; fw_msg: what the last change said
    console -> bridge: phone-firewall {allow}  let the phone link in on
      public networks (Windows asks for the administrator) / take it back
    songs from the phone arrive as  shazam {source: "phone", req: "phone", ...}
"""
import argparse
import asyncio
import collections
import json
import os
import sys
import threading
import time

import numpy as np

from features import extract, last_frame_lag, resample, SR, FPS
from matcher import Matcher
from pool import Identifier, Pool, ID_WIN_S
import firewall
import mdns
import native
import phone
import shazam
import tempo
import tools

BRIDGE_VERSION = "0.6.10"

SPAN_S = 14.0         # audio kept for feature extraction
LIVE_S = 12.0         # features handed to the matcher
TICK_S = 0.2          # matcher update interval
DETECT_S = 0.5        # pool identification interval (longer when a scan takes longer)
POOL_FETCH_GAP_S = 2.0      # between two real downloads of the pool
POOL_RATE_WAIT_S = 600.0    # YouTube rate limit: wait this long
SILENCE_RMS = 0.004   # below this (about -48 dBFS) the DJ counts as silent
QUIET_DB = -45.0      # warn: input level too low for matching
IDLE_EXIT_S = float(os.environ.get("YTVJ_IDLE_EXIT_S", 60))  # auto-started: quit after this long alone


class AudioInput:
    """sounddevice input stream; switchable at run time. Delivers 16kHz
    mono blocks with the time the last sample was captured."""
    def __init__(self, on_block):
        self.on_block = on_block
        self.stream = None
        self.device = None
        self.name = None
        self.rate = SR
        # watchdog (Bridge.audio_watch_loop): when the last block came, and
        # since when the blocks are exact zeros (a device that stopped)
        self.last_cb = None
        self.zero_since = None

    @staticmethod
    def list_devices():
        import sounddevice as sd
        out = []
        default_in = sd.default.device[0] if isinstance(sd.default.device, (list, tuple)) else sd.default.device
        for i, d in enumerate(sd.query_devices()):
            if d.get("max_input_channels", 0) > 0:
                out.append({"id": i, "name": d["name"], "default": i == default_in})
        return out

    def open(self, device=None):
        import sounddevice as sd
        self.close()
        info = sd.query_devices(device, "input")
        # Prefer 16kHz; fall back to the device rate and resample.
        for rate in (SR, int(info["default_samplerate"])):
            try:
                self.stream = sd.InputStream(samplerate=rate, channels=1, dtype="float32",
                                             blocksize=int(rate * 0.02), latency="low",
                                             device=device, callback=self._cb)
                self.rate = rate
                break
            except Exception:
                self.stream = None
        if self.stream is None:
            raise RuntimeError(f"cannot open input device {device}")
        self.device = device
        self.name = info["name"]
        self.last_cb = time.monotonic()
        self.zero_since = None
        self.stream.start()
        return info["name"]

    def stalled(self, now, gap_s=2.0, zero_s=6.0):
        """Why the input looks dead, or None. Seen on Windows: the stream
        stays open but its callback stops (the level froze), or it goes on
        with exact zeros, after the device was reset or taken by another
        program; choosing the device again brought it back."""
        if self.stream is None or self.last_cb is None:
            return None
        if now - self.last_cb > gap_s:
            return f"no audio for {now - self.last_cb:.1f}s"
        if self.zero_since is not None and now - self.zero_since > zero_s:
            return f"digital silence for {now - self.zero_since:.1f}s"
        return None

    def reopen(self):
        """Open the same device again, after asking the audio system for
        its devices afresh (a reset device may come back under another
        index). By name, then the old choice, then the default."""
        import sounddevice as sd
        self.close()
        try:
            sd._terminate()
            sd._initialize()
        except Exception:
            pass
        for dev in (self.name, self.device, None):
            try:
                return self.open(dev)
            except Exception:
                continue
        raise RuntimeError("no input device")

    def _cb(self, indata, frames, t, status):
        block = indata[:, 0].astype(np.float32).copy()
        now = time.monotonic()
        self.last_cb = now
        if block.any():
            self.zero_since = None
        elif self.zero_since is None:
            self.zero_since = now
        if self.rate != SR:
            block = resample(block, self.rate)
        # Time the newest sample was heard: now minus the input latency.
        lat = self.stream.latency if self.stream is not None else 0.0
        self.on_block(block, time.monotonic() - float(lat or 0.0))

    def close(self):
        if self.stream is not None:
            try:
                self.stream.stop(); self.stream.close()
            except Exception:
                pass
        self.stream = None


class Bridge:
    def __init__(self, audio_latency=0.0):
        self.audio_latency = audio_latency
        self.clients = set()
        self.loop = None
        self.matcher = None
        self.video_id = None
        # id -> {"state", "code", "msg"}; features stay in the disk cache
        # (only the identifier's coarse copy is in memory), except a
        # simulated reference, which carries "feats".
        self.refs = {}
        self.pool_pause_until = 0.0
        self.samples = np.zeros(0, dtype=np.float32)
        self.samples_t = None      # capture time of the newest sample
        self.level_db = -120.0
        self.silent_since = None
        self.last_clock = None     # (t, pos, rate, playing, conf, state)
        self.audio = None
        self.audio_watch_s = 1.0
        self.pool = Pool()
        self.ident = Identifier()
        self.detect_on = False
        self.detected = None       # last broadcast detection id
        self.scan_times = collections.deque(maxlen=60)
        self._stats_sent = self._stats_logged = 0.0
        self._pool_sent = 0.0
        self.native = False        # started by Chrome (Native Messaging)
        self.native_open = False   # the Chrome pipe is still connected
        self.last_client_at = time.monotonic()
        # Detection: the remembered choice, else ON when the pool has songs.
        saved = tools.load_settings().get("detect")
        self.detect_on = bool(saved) if saved is not None else bool(self.pool.items)
        # Shazam: names songs the pool does not know (docs/shazam-study.md)
        self.shazam = shazam.ShazamService(save_dir=tools.DATA_DIR)
        auto = tools.load_settings().get("shazam_auto")
        self.shazam_auto = True if auto is None else bool(auto)
        self.shazam_hints = {}     # video id -> (pos, rate, t): LipSync search hint
        self.shazam_auto_last = None
        self.tempos = {}           # video id -> (bpm, first beat s, confidence)
        # Phone link (docs/phone-link.md): off until the VJ turns it on.
        st = tools.load_settings()
        self.phone_key = st.get("phone_key") or phone.new_key()
        if not st.get("phone_key"):
            tools.save_settings(phone_key=self.phone_key)
        self.phone_on = bool(st.get("phone_on"))
        self.phone = None
        self.mdns = None
        self.mdns_error = None
        self.fw = None
        self.fw_msg = None
        self.firewall = firewall
        self.title_fn = tools.video_title
        self.fp_failed = set()     # pool songs whose fingerprints could not be made

    # ---------- audio ----------
    def push_samples(self, block, t=None):
        self.samples = np.concatenate([self.samples, block])[-int(SPAN_S * SR):]
        self.samples_t = time.monotonic() if t is None else t
        rms = float(np.sqrt(np.mean(block ** 2))) if len(block) else 0.0
        db = 20 * float(np.log10(max(rms, 1e-6)))
        self.level_db = 0.9 * self.level_db + 0.1 * db

    def push_from_thread(self, block, t):
        if self.loop:
            self.loop.call_soon_threadsafe(self.push_samples, block, t)

    def matcher_tick(self):
        if self.samples_t is None or len(self.samples) < int(4 * SR):
            return
        now = time.monotonic()
        win = self.samples[-int(4 * SR):]
        rms = float(np.sqrt(np.mean(win ** 2)))
        # Silence hangover: a quiet breakdown must not flap playing=false.
        if rms >= SILENCE_RMS:
            self.silent_since = None
            playing = True
        else:
            if self.silent_since is None:
                self.silent_since = now
            playing = now - self.silent_since < 1.5
        if self.matcher is None:
            self.last_clock = (now, 0.0, 1.0, playing, 0.0, "wait")
            return
        span = self.samples
        feats = extract(span)[-int(LIVE_S * FPS):]
        # pos refers to the newest frame's centre: stamp it so.
        t_frame = self.samples_t - last_frame_lag(len(span))
        if not playing:
            m = self.matcher
            self.last_clock = (t_frame, m.pos, m.rate, False, m.conf, m.state)
            return
        res = self.matcher.update(feats, t_frame)
        m = self.matcher
        if res:
            pos, rate, conf = res
            self.last_clock = (t_frame, pos + self.audio_latency * rate, rate, True, conf, "track")
        else:
            self.last_clock = (t_frame, m.pos, m.rate, True, m.conf, m.state)

    # ---------- reference ----------
    def _ready_msg(self, video_id):
        """'ready', with the MV's tempo when known (SYNC decks follow the
        DJ's BPM = this BPM x the rate LipSync follows)."""
        m = {"type": "ref", "id": video_id, "state": "ready"}
        t = self.tempos.get(video_id)
        if t:
            m.update(bpm=t[0], beat0=t[1], bpm_conf=t[2])
        return m

    async def _measure_tempo(self, video_id, feats):
        if video_id in self.tempos:
            return
        try:
            t = await asyncio.to_thread(tempo.estimate, feats)
        except Exception as e:
            print(f"[lipsync] tempo {video_id}: {e}")
            t = None
        if t:
            self.tempos[video_id] = t

    async def load_ref(self, video_id):
        r = self.refs.get(video_id)
        if r and r["state"] in ("loading", "ready"):
            if r["state"] == "ready":
                if video_id not in self.tempos:
                    try:
                        await self._measure_tempo(video_id, await asyncio.to_thread(tools.fetch_reference, video_id))
                    except Exception:
                        pass
                await self.broadcast(self._ready_msg(video_id))
            return
        self.refs[video_id] = {"state": "loading"}
        await self.broadcast({"type": "ref", "id": video_id, "state": "loading"})
        try:
            feats = await asyncio.to_thread(tools.fetch_reference, video_id)
            self.refs[video_id] = {"state": "ready"}
            self.ident.set_ref(video_id, feats)
            await self._measure_tempo(video_id, feats)
            del feats
            await self.broadcast(self._ready_msg(video_id))
        except tools.RefError as e:
            self.refs[video_id] = {"state": "error", "code": e.code, "msg": str(e)}
            await self.broadcast({"type": "ref", "id": video_id, "state": "error", "code": e.code, "msg": str(e)[-200:]})
        except Exception as e:
            self.refs[video_id] = {"state": "error", "code": "other", "msg": str(e)}
            await self.broadcast({"type": "ref", "id": video_id, "state": "error", "code": "other", "msg": str(e)[-200:]})
        if video_id == self.video_id:
            await self._arm()

    async def _arm(self):
        vid = self.video_id
        r = self.refs.get(vid)
        self.matcher = None
        self.last_clock = None
        if not (r and r["state"] == "ready"):
            return
        feats = r.get("feats")
        if feats is None:  # from the disk cache (a few ms)
            try:
                feats = await asyncio.to_thread(tools.fetch_reference, vid)
            except Exception:
                return
        if vid != self.video_id:
            return  # another video was chosen meanwhile
        self.matcher = Matcher(np.asarray(feats, dtype=np.float32))
        # The pool identifier may already know where we are.
        cur = self.ident.current
        if cur and cur["id"] == vid and time.monotonic() - cur["t"] < 5.0:
            self.matcher.seed(cur["pos"], cur["rate"], cur["t"], cur["score"])
        elif vid in self.shazam_hints:
            # Shazam heard where we are in the original recording: search
            # around there first (an MV can differ by its intro).
            pos, rate, t = self.shazam_hints[vid]
            if time.monotonic() - t < 300:
                self.matcher.hint(pos, rate, t)

    async def set_video(self, video_id):
        self.video_id = video_id
        await self._arm()
        await self.load_ref(video_id)

    def relock(self):
        if self.matcher:
            self.matcher.relock(time.monotonic())

    # ---------- pool ----------
    async def send_pool(self, ws=None, force=True):
        now = time.monotonic()
        if not force and now - self._pool_sent < 1.0:
            return
        self._pool_sent = now
        msg = self.pool.summary(max(0.0, self.pool_pause_until - time.monotonic()))
        if ws is not None:
            await ws.send(json.dumps(msg))
        else:
            await self.broadcast(msg)

    async def pool_title_loop(self):
        """Give pool songs their real titles: ones added by URL showed the
        link (or the id). One oEmbed request at a time, paced."""
        tried = set()
        while True:
            await asyncio.sleep(2.0)
            todo = [k for k, v in list(self.pool.items.items()) if k not in tried and tools.title_missing(v.get("title"), k)]
            changed = False
            for vid in todo[:20]:
                tried.add(vid)
                title = await asyncio.to_thread(self.title_fn, vid)
                it = self.pool.items.get(vid)
                if title and it is not None:
                    it["title"] = title
                    changed = True
                await asyncio.sleep(0.3)
            if changed:
                self.pool.save()
                await self.send_pool()

    async def pool_add(self, pairs):
        self.pool.add(pairs)
        await self.send_pool()

    async def pool_add_playlist(self, url):
        try:
            pairs = await asyncio.to_thread(tools.list_playlist, url)
        except tools.RefError as e:
            print(f"[lipsync] playlist failed ({e.code}): {e}")
            await self.broadcast({"type": "pool-error", "code": e.code, "msg": str(e)[-200:]})
            return
        if not pairs:
            await self.broadcast({"type": "pool-error", "code": "empty", "msg": "no videos in the playlist"})
            return
        await self.pool_add(pairs)
        await self.broadcast({"type": "status", "msg": f"pool: {len(pairs)} videos from the playlist"})

    async def pool_worker(self):
        """Analyse pool songs one at a time (cached ones load at once).
        When none is waiting, songs analysed before 0.6.8 (features
        only) are fetched again, one at a time, for their fingerprints."""
        while True:
            pending = [k for k, v in self.pool.items.items() if v["state"] == "pending"]
            backfill = redo = False
            if not pending:
                # re-analysis asked by the VJ: the song keeps working from
                # its current analysis until the new one replaces it
                pending = [k for k, v in self.pool.items.items() if v["state"] == "ready" and v.get("redo")]
                redo = backfill = bool(pending)
            if not pending:
                pending = [k for k, v in self.pool.items.items()
                           if v["state"] == "ready" and not v.get("fp") and k not in self.fp_failed]
                backfill = True
            if not pending:
                await asyncio.sleep(0.5)
                continue
            if time.monotonic() < self.pool_pause_until:
                await asyncio.sleep(1)
                continue
            vid = pending[0]
            item = self.pool.items[vid]
            if not backfill:
                item["state"] = "loading"
            item["fpBusy"] = backfill
            await self.send_pool(force=False)
            fetched = not tools.is_cached(vid) or backfill
            try:
                feats = await asyncio.to_thread(tools.fetch_reference, vid, print, backfill, redo)
                item["state"], item["code"] = "ready", None
                self.refs[vid] = {"state": "ready"}
                self.ident.set_ref(vid, feats)
                del feats
                prints = await asyncio.to_thread(tools.load_prints, vid)
                if prints is not None:
                    self.ident.set_prints(vid, prints)
                item["fp"] = prints is not None
                if backfill and prints is None:
                    self.fp_failed.add(vid)
            except tools.RefError as e:
                if backfill:
                    # the song still works from its features: note it and
                    # go on (a rate limit pauses like any download)
                    if e.code == "rate":
                        self.pool_pause_until = time.monotonic() + POOL_RATE_WAIT_S
                        print(f"[lipsync] YouTube rate limit: pausing pool analysis for {POOL_RATE_WAIT_S:.0f}s")
                    else:
                        self.fp_failed.add(vid)
                        print(f"[lipsync] pool {vid}: fingerprints not made ({e.code}): {e}")
                elif e.code == "rate":
                    # YouTube is throttling the burst: wait, then go on
                    # with this same song (not a failure of the song).
                    item["state"], item["code"] = "pending", "rate"
                    self.pool_pause_until = time.monotonic() + POOL_RATE_WAIT_S
                    print(f"[lipsync] YouTube rate limit: pausing pool analysis for {POOL_RATE_WAIT_S:.0f}s")
                else:
                    item["state"], item["code"], item["msg"] = "error", e.code, str(e)[-200:]
                    print(f"[lipsync] pool {vid} failed ({e.code}): {e}")
            except Exception as e:
                import traceback
                if backfill:
                    self.fp_failed.add(vid)
                else:
                    item["state"], item["code"], item["msg"] = "error", "other", f"{type(e).__name__}: {e}"[-200:]
                print(f"[lipsync] pool {vid} failed: {traceback.format_exc()}")
            item["fpBusy"] = False
            item["redo"] = False
            if fetched:
                await asyncio.sleep(POOL_FETCH_GAP_S)  # pace real downloads
            await self.send_pool(force=not any(v["state"] == "pending" for v in self.pool.items.values()))

    async def detect_loop(self):
        took = 0.0
        while True:
            # every 0.5s; a large pool whose scan takes longer is scanned
            # back to back with a little room for the rest of the bridge
            await asyncio.sleep(max(0.05, DETECT_S - took, 0.2 * took))
            # (fingerprints answer from 1.5s of sound; the band-energy
            # scan waits for its own window by itself)
            if not self.detect_on or self.samples_t is None or len(self.samples) < int(1.6 * SR):
                if self.detected is not None and not self.detect_on:
                    self.detected = None
                    await self.broadcast({"type": "detect", "id": None})
                continue
            if self.silent_since is not None:
                continue
            t0 = time.monotonic()
            try:
                cur, cand = await asyncio.to_thread(self._detect_step)
            except Exception as e:
                print(f"[lipsync] detect error: {e}")
                continue
            took = time.monotonic() - t0
            await self._scan_stats(took)
            if cand:
                # heard once, clearly: offered at once (the console marks
                # it 候補); the confirmed song, if any, stays known here
                title = (self.pool.items.get(cand["id"]) or {}).get("title", "")
                now = time.monotonic()
                await self.broadcast({"type": "detect", "id": cand["id"], "title": title, "cand": True, "fp": bool(cand.get("fp")),
                                      "pos": round(float(cand["pos"] + cand["rate"] * (now - cand["t"])), 3),
                                      "rate": round(float(cand["rate"]), 3), "score": round(float(cand["score"]), 3)})
                if not cur:
                    self.detected = None
            elif cur:
                title = (self.pool.items.get(cur["id"]) or {}).get("title", "")
                now = time.monotonic()
                await self.broadcast({"type": "detect", "id": cur["id"], "title": title, "fp": bool(cur.get("fp")),
                                      "pos": round(float(cur["pos"] + cur["rate"] * (now - cur["t"])), 3),
                                      "rate": round(float(cur["rate"]), 3), "score": round(float(cur["score"]), 3)})
                self.detected = cur["id"]
            elif self.detected is not None:
                self.detected = None
                await self.broadcast({"type": "detect", "id": None})

    async def _scan_stats(self, took):
        """How long one identification scan takes on this PC, and how many
        songs are found by fingerprints / by band energy: sent to the
        console every 3s and logged every minute (proposal A, 2026-12-19:
        the scan's cost sets how often it runs, so how soon a song is
        found; it depends on the PC and on what else runs on it)."""
        self.scan_times.append(took)
        now = time.monotonic()
        if now - self._stats_sent < 3.0:
            return
        self._stats_sent = now
        ts = sorted(self.scan_times)
        med, p95 = ts[len(ts) // 2], ts[min(len(ts) - 1, int(len(ts) * 0.95))]
        msg = {"type": "detect-stats", "ms": round(med * 1000), "p95": round(p95 * 1000),
               "period": round(max(DETECT_S, med + max(0.05, DETECT_S - med, 0.2 * med)) * 1000),
               "fp": len(self.ident.fp_index.ids), "band": len(self.ident.index.ids)}
        await self.broadcast(msg)
        if now - self._stats_logged >= 60.0:
            self._stats_logged = now
            print(f"[lipsync] detect: scan {msg['ms']}ms (p95 {msg['p95']}ms), every {msg['period']}ms;"
                  f" songs by fingerprints {msg['fp']}, by band energy {msg['band']}")

    def _detect_step(self):
        self.ident.rebuild_prints_if_needed()
        self.ident.rebuild_if_needed()
        # only what the identifier looks at (plus the features' context)
        span = self.samples[-int((ID_WIN_S + 1.5) * SR):]
        feats = extract(span)
        cur = self.ident.step(feats, self.samples_t - last_frame_lag(len(span)), audio=span)
        return cur, self.ident.candidate()

    # ---------- Shazam ----------
    def _shazam_msg(self, res, deck=None, req=None, auto=False):
        out = {"type": "shazam", "deck": deck, "req": req, "auto": auto, "found": bool(res.get("found")),
               "error": res.get("error"), "retry": res.get("retry"), "msg": res.get("msg") or res.get("search_error")}
        if res.get("found"):
            now = time.monotonic()
            pos = res["pos"] + res["rate"] * (now - res["t"]) if res.get("has_pos") else None
            out.update(title=res["title"], artist=res["artist"], genre=res.get("genre"), title_en=res.get("title_en"), more=bool(res.get("more")),
                       confirmed=bool(res.get("confirmed")), source=res.get("source", "shazam"),
                       pos=round(pos, 3) if pos is not None else None, rate=round(res["rate"], 4),
                       candidates=res.get("candidates") or [])
            if res.get("has_pos") and res.get("source") != "pool":
                for c in out["candidates"]:
                    self.shazam_hints[c["id"]] = (res["pos"], res["rate"], res["t"])
        return out

    def _pool_answer(self):
        """The pool already knows the song (its own detection, exact for
        the MV itself): answer at once, no Shazam."""
        cur = self.ident.current
        if not cur or time.monotonic() - cur["t"] > 3.0 or self.detected != cur["id"]:
            return None
        title = (self.pool.items.get(cur["id"]) or {}).get("title", "")
        return {"found": True, "confirmed": True, "source": "pool", "title": title or cur["id"], "artist": "",
                "pos": cur["pos"], "t": cur["t"], "rate": cur["rate"], "has_pos": True,
                "candidates": [{"id": cur["id"], "title": title, "channel": "プール", "score": 99}]}

    async def send_answer(self, res, deck=None, req=None, auto=False):
        """The answer with the first wave of videos at once; when the
        anime's name found more, the longer list follows (update)."""
        final = res.pop("_final", None)
        msg = self._shazam_msg(res, deck, req, auto)
        await self.broadcast(msg)
        if res.get("found") and res.get("source") != "pool":
            for c in (res.get("candidates") or [])[:2]:
                asyncio.create_task(self.load_ref(c["id"]))
        if final is not None:
            try:
                en, cands, err = await final
            except Exception:
                return
            res.update(candidates=self.shazam.with_picks(res, cands), more=False, title_en=en or res.get("title_en"))
            upd = self._shazam_msg(res, deck, req, auto)
            upd["update"] = True
            print(f"[lipsync] shazam: {len(cands)} videos with the anime's name")
            await self.broadcast(upd)

    async def shazam_request(self, deck, req):
        res = self._pool_answer()
        if res is None:
            async def progress(sec):
                await self.broadcast({"type": "shazam-progress", "deck": deck, "req": req, "sec": sec})
            res = await self.shazam.listen(lambda: (self.samples, self.samples_t), progress, self._pool_answer)
        print(f"[lipsync] shazam (deck {deck}): " + (f"{res['title']} / {res['artist']} [{res.get('source', 'shazam')}{'' if res.get('confirmed') else ', unconfirmed'}], {len(res.get('candidates') or [])} videos"
                                                    if res.get("found") else f"no result ({res.get('error')}) {res.get('msg') or ''}"))
        # the likely picks are analysed ahead (LipSync ready sooner)
        await self.send_answer(res, deck, req)

    async def shazam_loop(self):
        """Ask Shazam by itself while the pool does not know the song; a
        match is looked at again AUTO_CONFIRM_S later before it is shown."""
        while True:
            await asyncio.sleep(2)
            if not (self.shazam_auto and self.clients) or self.samples_t is None:
                continue
            if self.silent_since is not None or self.detected is not None:
                continue
            m = self.matcher
            if m is not None and m.state == "track":
                continue
            if not self.shazam.auto_due():
                continue
            res = await self.shazam.identify(self.samples, self.samples_t, auto=True)
            if res.get("error") == "pending":
                await asyncio.sleep(shazam.AUTO_CONFIRM_S)
                res = await self.shazam.confirm(res["match"], self.samples, self.samples_t)
            self.shazam.auto_done()
            if not res.get("found"):
                if res.get("error") == "network":
                    print(f"[lipsync] shazam (auto): {res.get('msg')}")
                continue
            key = (res["title"], res["artist"])
            if self.shazam_auto_last and self.shazam_auto_last[0] == key and time.monotonic() - self.shazam_auto_last[1] < 180:
                continue   # same song as the last suggestion
            self.shazam_auto_last = (key, time.monotonic())
            print(f"[lipsync] shazam (auto): {res['title']} / {res['artist']}")
            asyncio.create_task(self.send_answer(res, auto=True))

    # ---------- phone link ----------
    def _phone_info(self):
        port = self.phone.port if self.phone else phone.PORT
        name = mdns.host_name(self.phone_key) if self.mdns else None
        urls = [f"http://{h}:{port}/phone?k={self.phone_key}" for h in ([name] if name else []) + phone.lan_addresses()]
        r = self.mdns
        return {"type": "phone-info", "on": bool(self.phone and self.phone.server), "urls": urls, "name": name, "key": self.phone_key,
                "fw": self.fw, "fw_msg": self.fw_msg,
                "name_seen": r.seen if r else 0, "name_answered": r.answered if r else 0, "name_error": r.error if r else self.mdns_error,
                "port": self.phone.port if self.phone else phone.PORT, "error": self.phone.error if self.phone else None}

    async def set_phone(self, on):
        self.phone_on = bool(on)
        tools.save_settings(phone_on=self.phone_on)
        if self.phone_on and not (self.phone and self.phone.server):
            self.phone = phone.PhoneLink(self.phone_key, self.phone_song, host=getattr(self, "phone_host", "0.0.0.0"),
                                         port=getattr(self, "phone_port", phone.PORT))
            if not await self.phone.start():
                print(f"[lipsync] phone link: could not listen ({self.phone.error})")
            elif not self.mdns:
                # the fixed name (the IP address changes with the network)
                r = mdns.Responder(mdns.host_name(self.phone_key), lambda: phone.lan_addresses(False),
                                   port=getattr(self, "mdns_port", mdns.PORT), on_answer=self._name_answered)
                if await r.start():
                    self.mdns, self.mdns_error = r, None
                    print(f"[lipsync] phone link: {r.name} on {', '.join(sorted(r.joined)) or 'no network'}")
                    asyncio.create_task(self._name_watch(r))
                else:
                    self.mdns_error = r.error
                    print(f"[lipsync] phone link: no fixed name ({r.error})")
        elif not self.phone_on and self.phone:
            await self.phone.stop()
            if self.mdns:
                self.mdns.stop()
                self.mdns = None
        await self.broadcast(self._phone_info())
        if self.phone_on:
            await self.check_firewall()

    async def check_firewall(self):
        self.fw = await asyncio.to_thread(self.firewall.status)
        await self.broadcast(self._phone_info())

    async def set_firewall(self, allow):
        ok, msg = await asyncio.to_thread(self.firewall.allow if allow else self.firewall.remove)
        print(f"[lipsync] phone link: firewall {'allow' if allow else 'remove'}: {msg}")
        self.fw_msg = ("パブリックの回線でも受け付けるようにした" if allow else "パブリックでの許可を外した") if ok else f"変更できなかった: {msg}"
        await self.check_firewall()

    def _name_answered(self, asker, ip):
        print(f"[lipsync] phone link: told {asker} that {self.mdns.name} is {ip}")
        asyncio.get_running_loop().create_task(self.broadcast(self._phone_info()))

    async def _name_watch(self, r):
        """Refresh the counts in the console while the name is answered."""
        last, n = -1, 0
        while self.mdns is r:
            if r.seen != last:
                last = r.seen
                await self.broadcast(self._phone_info())
            await asyncio.sleep(10)
            n += 1
            if n % 6 == 0:            # the PC may have moved to another network
                await self.check_firewall()

    async def phone_song(self, title, artist, link, raw):
        """A song from the phone's Shazam: find its videos like a Shazam
        answer (no position: the MV starts from the top, LipSync finds
        the place)."""
        key = phone.track_key(link)
        if key and (not artist or not title):
            try:
                t = await asyncio.wait_for(shazam._client("ja-JP", "JP").track_about(int(key)), 10)
                title, artist = t.get("title") or title, t.get("subtitle") or artist
            except Exception as e:
                print(f"[lipsync] phone: track {key}: {e}")
        m = {"key": key or f"phone:{title}|{artist}", "title": title, "artist": artist, "genre": "", "offset": None, "timeskew": 0.0}
        en, cands, err, final = await self.shazam.candidates(m)
        res = {"found": True, "confirmed": True, "source": "phone", "title": title, "artist": artist, "title_en": en,
               "pos": 0.0, "t": time.monotonic(), "rate": 1.0, "has_pos": False, "candidates": cands,
               "more": final is not None, "_final": final}
        if err:
            res["search_error"] = err
        print(f"[lipsync] phone: {title} / {artist}, {len(cands)} videos")
        await self.send_answer(res, req="phone")

    # ---------- devices ----------
    async def send_devices(self, ws=None, error=None):
        try:
            lst = await asyncio.to_thread(AudioInput.list_devices)
        except Exception as e:
            lst, error = [], error or f"audio unavailable: {e}"
        msg = {"type": "devices", "list": lst,
               "current": self.audio.device if self.audio else None, "error": error}
        if ws is not None:
            await ws.send(json.dumps(msg))
        else:
            await self.broadcast(msg)

    async def set_device(self, device):
        if self.audio is None:
            await self.send_devices(error="simulate mode: no input device")
            return
        try:
            name = await asyncio.to_thread(self.audio.open, device)
            self.samples = np.zeros(0, dtype=np.float32)
            # Remember the device by name (indices change between boots).
            tools.save_settings(device=None if device is None else name)
            await self.broadcast({"type": "status", "msg": f"input: {name}"})
            await self.send_devices()
        except Exception as e:
            await self.send_devices(error=str(e))

    # ---------- websocket ----------
    async def broadcast(self, obj):
        if not self.clients:
            return
        msg = json.dumps(obj)
        for ws in list(self.clients):
            try:
                await ws.send(msg)
            except Exception:
                self.clients.discard(ws)

    async def clock_loop(self):
        while True:
            await asyncio.sleep(1 / 30)
            if not self.clients:
                continue
            if self.last_clock is None:
                await self.broadcast({"type": "clock", "pos": 0, "rate": 1, "playing": False,
                                      "conf": 0, "state": "wait", "hold": True})
                continue
            t, pos, rate, playing, conf, state = self.last_clock
            if playing and state == "track":
                pos = pos + rate * (time.monotonic() - t)
            # Plain Python types only: a numpy scalar would make
            # json.dumps raise and silently end this loop.
            await self.broadcast({"type": "clock", "pos": round(float(pos), 3), "rate": round(float(rate), 4),
                                  "playing": bool(playing), "conf": round(float(conf), 3), "state": state,
                                  "hold": state != "track"})

    async def audio_watch_loop(self):
        """Bring a dead input back by itself (the VJ used to choose the
        device again in the console)."""
        last_try, tries = 0.0, 0
        while True:
            await asyncio.sleep(self.audio_watch_s)
            a = self.audio
            if a is None:
                continue
            now = time.monotonic()
            why = a.stalled(now)
            if not why:
                if a.zero_since is None:
                    tries = 0          # real sound again
                continue
            # 5s, 10s, 20s ... 60s between tries while it stays dead (a
            # line input that is really silent gives exact zeros too)
            if now - last_try < min(60.0, 5.0 * 2 ** tries):
                continue
            last_try, tries = now, tries + 1
            print(f"[lipsync] input stopped ({why}); opening it again")
            try:
                name = await asyncio.to_thread(a.reopen)
                self.samples = np.zeros(0, dtype=np.float32)
                print(f"[lipsync] input back: {name}")
                await self.broadcast({"type": "status", "msg": f"入力が止まっていたので開き直した: {name}"})
                await self.send_devices()
            except Exception as e:
                print(f"[lipsync] input could not be opened again: {e}")
                await self.send_devices(error=f"入力が止まった（{why}）。開き直せなかった: {e}")

    async def level_loop(self):
        while True:
            await asyncio.sleep(0.2)
            if self.clients:
                db = round(float(self.level_db), 1)
                await self.broadcast({"type": "level", "db": db, "quiet": bool(db < QUIET_DB),
                                      "silent": self.silent_since is not None})

    async def hello(self, ws, ext_id):
        """The console introduced itself: register it for auto-start (a
        fallback: update.bat registers the installed folder already)."""
        registered, err = False, None
        known = native.is_registered(ext_id)
        try:
            registered = await asyncio.to_thread(native.register, ext_id) is not None
        except Exception as e:
            err = str(e)
        print(f"[lipsync] hello from {ext_id}: {'already registered' if known else 'registered now' if registered else 'not registered: ' + str(err)}")
        await ws.send(json.dumps({"type": "bridge-info", "version": BRIDGE_VERSION, "native": self.native,
                                  "frozen": bool(getattr(sys, "frozen", False)), "registered": registered,
                                  "error": err}))

    async def idle_loop(self, enabled):
        """An auto-started bridge leaves when nobody uses it any more."""
        while True:
            await asyncio.sleep(5)
            if self.clients or self.native_open:
                self.last_client_at = time.monotonic()
            elif enabled and time.monotonic() - self.last_client_at > IDLE_EXIT_S:
                print("[lipsync] no console for a minute: exiting")
                os._exit(0)

    async def handle(self, ws):
        self.clients.add(ws)
        self.last_client_at = time.monotonic()
        try:
            for vid, r in self.refs.items():
                m = self._ready_msg(vid) if r["state"] == "ready" else {"type": "ref", "id": vid, "state": r["state"],
                                                                         "code": r.get("code"), "msg": r.get("msg")}
                await ws.send(json.dumps(m))
            await self.send_pool(ws)
            await ws.send(json.dumps({"type": "detect-state", "on": self.detect_on}))
            await ws.send(json.dumps({"type": "shazam-state", "on": self.shazam_auto}))
            await ws.send(json.dumps(self._phone_info()))
            async for raw in ws:
                try:
                    m = json.loads(raw)
                except Exception:
                    continue
                t = m.get("type")
                if t == "video" and m.get("id"):
                    asyncio.create_task(self.set_video(m["id"]))
                elif t == "prefetch" and m.get("id"):
                    asyncio.create_task(self.load_ref(m["id"]))
                elif t == "relock":
                    self.relock()
                elif t == "devices":
                    asyncio.create_task(self.send_devices(ws))
                elif t == "device":
                    asyncio.create_task(self.set_device(m.get("id")))
                elif t == "pool-list":
                    asyncio.create_task(self.send_pool(ws))
                elif t == "pool-add":
                    pairs = [(x.get("id"), x.get("title", "")) for x in m.get("items", []) if isinstance(x, dict) and len(str(x.get("id", ""))) == 11]
                    asyncio.create_task(self.pool_add(pairs))
                elif t == "pool-set":
                    pairs = [(x.get("id"), x.get("title", "")) for x in m.get("items", []) if isinstance(x, dict) and len(str(x.get("id", ""))) == 11]
                    for gone in self.pool.replace(pairs):
                        self.ident.drop(gone)
                    asyncio.create_task(self.send_pool())
                elif t == "pool-add-playlist" and m.get("url"):
                    asyncio.create_task(self.pool_add_playlist(m["url"]))
                elif t == "pool-remove" and m.get("id"):
                    self.pool.remove(m["id"])
                    self.ident.drop(m["id"])
                    asyncio.create_task(self.send_pool())
                elif t == "pool-reanalyze":
                    # analyse again from YouTube (features and fingerprints):
                    # one song, or every song. A usable song stays usable
                    # meanwhile; a failed one is simply tried again.
                    ids = list(self.pool.items) if m.get("all") else [m.get("id")]
                    for vid in ids:
                        it = self.pool.items.get(vid)
                        if not it:
                            continue
                        self.fp_failed.discard(vid)
                        if it["state"] == "ready":
                            it["redo"] = True
                        elif it["state"] != "loading":
                            it.update(state="pending", code=None, msg=None)
                    print(f"[lipsync] pool: analysing {len(ids)} song(s) again")
                    asyncio.create_task(self.send_pool())
                elif t == "pool-retry":
                    for v in self.pool.items.values():
                        if v["state"] == "error":
                            v["state"], v["code"] = "pending", None
                    asyncio.create_task(self.send_pool())
                elif t == "detect":
                    self.detect_on = bool(m.get("on"))
                    tools.save_settings(detect=self.detect_on)
                    await self.broadcast({"type": "detect-state", "on": self.detect_on})
                elif t == "shazam":
                    asyncio.create_task(self.shazam_request(m.get("deck"), m.get("req")))
                elif t == "shazam-pick" and m.get("id"):
                    # the VJ loaded a candidate: kept for good (shazam-picks.csv)
                    self.shazam.library.pick(str(m.get("song_title") or ""), str(m.get("song_artist") or ""), str(m["id"]),
                                             str(m.get("title") or ""), m.get("deck"), str(m.get("source") or "shazam"))
                elif t == "shazam-auto":
                    self.shazam_auto = bool(m.get("on"))
                    tools.save_settings(shazam_auto=self.shazam_auto)
                    await self.broadcast({"type": "shazam-state", "on": self.shazam_auto})
                elif t == "phone":
                    asyncio.create_task(self.set_phone(m.get("on")))
                elif t == "phone-firewall":
                    asyncio.create_task(self.set_firewall(bool(m.get("allow"))))
                elif t == "hello" and m.get("ext"):
                    asyncio.create_task(self.hello(ws, m["ext"]))
        finally:
            self.clients.discard(ws)

    async def tick_loop(self):
        while True:
            await asyncio.sleep(TICK_S)
            try:
                await asyncio.to_thread(self.matcher_tick)
            except Exception as e:
                print(f"[lipsync] tick error: {e}")


async def run_simulate(bridge, ref_path, offset, rate, video_id="simtest"):
    """Feed a synthetic DJ stream derived from a local reference file."""
    feats = await asyncio.to_thread(tools.reference_from_local_file, video_id, ref_path)
    bridge.refs[video_id] = {"state": "ready", "feats": feats}
    if bridge.video_id in (None, video_id):
        bridge.video_id = video_id
        await bridge._arm()
    await bridge.broadcast({"type": "ref", "id": video_id, "state": "ready"})
    ref_audio = await asyncio.to_thread(tools.decode_to_16k_mono, ref_path)
    print(f"[lipsync] simulate: offset={offset}s rate={rate} ref={len(ref_audio)/SR:.1f}s")
    t0 = bridge.sim_t0 = time.monotonic()
    fed = 0
    while True:
        await asyncio.sleep(0.02)
        want = int((time.monotonic() - t0) * SR)
        if want > fed:
            idx = (offset + np.arange(fed, want) / SR * rate) * SR
            bridge.push_samples(np.interp(idx, np.arange(len(ref_audio)), ref_audio).astype(np.float32))
            fed = want


def selftest_decode():
    import tempfile
    try:
        import av
    except Exception as e:
        return f"FAIL import av: {e}"
    res = []
    with tempfile.TemporaryDirectory() as td:
        for fmt, ext, codecs in (("webm", "webm", ("libopus", "opus")), ("mp4", "m4a", ("aac",))):
            path = os.path.join(td, "t." + ext)
            try:
                with av.open(path, "w", format=fmt) as c:
                    st = None
                    for name in codecs:
                        try:
                            st = c.add_stream(name, rate=48000)
                            break
                        except Exception:
                            continue
                    if st is None:
                        res.append(f"{ext}: no encoder to make a sample (skipped)")
                        continue
                    if st.codec_context.name == "opus":
                        st.codec_context.options = {"strict": "experimental"}
                    try:
                        st.codec_context.layout = "mono"
                    except Exception:
                        st.layout = "mono"
                    t = np.arange(48000 * 2) / 48000.0
                    pcm = (0.3 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)[None, :]
                    fr = av.AudioFrame.from_ndarray(pcm, format="flt", layout="mono")
                    fr.sample_rate = 48000
                    for pk in st.encode(fr):
                        c.mux(pk)
                    for pk in st.encode(None):
                        c.mux(pk)
                x = tools.decode_to_16k_mono(path, allow_ffmpeg=False)
                if len(x) < SR:
                    res.append(f"{ext}: FAIL decoded {len(x)} samples")
            except Exception as e:
                res.append(f"{ext}: FAIL {type(e).__name__}: {e}")
    fails = [r for r in res if "FAIL" in r]
    return "ok" if not fails else "; ".join(fails)


def selftest():
    """Check a build: every part the bridge needs imports and works."""
    out, ok = {"version": BRIDGE_VERSION, "frozen": bool(getattr(sys, "frozen", False))}, True
    for mod in ("numpy", "websockets", "yt_dlp", "yt_dlp_ejs", "av", "sounddevice", "shazamio", "shazamio_core"):
        try:
            __import__(mod)
            out[mod] = "ok"
        except Exception as e:
            out[mod] = f"FAIL {e}"
            ok = ok and mod == "sounddevice"   # no audio stack on a build server is fine
    try:
        out["devices"] = len(AudioInput.list_devices())
    except Exception as e:
        out["devices"] = f"unavailable: {e}"
    # Shazam's fingerprint is computed here (only the lookup needs the net)
    try:
        import shazamio_core
        x = (0.3 * np.sin(np.arange(SR * 6) * 2 * np.pi * 440 / SR)).astype(np.float32)
        # (selftest runs inside the bridge's event loop: use a thread)
        import concurrent.futures
        with concurrent.futures.ThreadPoolExecutor(1) as ex:
            async def sig():
                return await shazamio_core.Recognizer().recognize_bytes(shazam.wav_bytes(x))
            ex.submit(asyncio.run, sig()).result(30)
        out["shazam_signature"] = "ok"
    except Exception as e:
        out["shazam_signature"] = f"FAIL {type(e).__name__}: {e}"
        ok = False
    # decoding the formats YouTube serves (opus in webm, aac in m4a) with
    # PyAV alone: the Windows build has no ffmpeg to fall back on
    out["decode"] = selftest_decode()
    ok = ok and out["decode"] == "ok"
    # matcher on a synthetic signal
    rng = np.random.default_rng(1)
    ref = (rng.standard_normal(40 * SR) * np.repeat(rng.random(400), SR // 10)).astype(np.float32)
    feats = extract(ref)
    m = Matcher(feats)
    live = extract(ref[int(10 * SR):int(16 * SR)])
    res = None
    for k in range(4):
        res = m.update(live, 16.0 + 0.0 * k) or res
    out["matcher"] = "ok" if res and abs(res[0] - 16.0) < 0.3 else f"FAIL {res}"
    ok = ok and out["matcher"] == "ok"
    print(json.dumps(out))
    return ok


# Ports the bridge may listen on, in order. Another program on the PC
# can hold 8765 (it is a common default): the bridge then takes the next
# free one. The console learns the port from Chrome's launch, or finds
# it by asking each port for /ytvj (only this bridge answers that).
PORTS = [int(p) for p in os.environ.get("YTVJ_BRIDGE_PORTS", "8765,28765,38765").split(",")]
ID_PATH = "/ytvj"
ID_TEXT = "ytvj-lipsync"


def port_state(port):
    """"free", "ours" (this bridge already runs there) or "other"
    (another program holds it, or Windows will not let us use it)."""
    import socket
    import urllib.request
    s = socket.socket()
    try:
        s.bind(("127.0.0.1", port))
        return "free"
    except OSError:
        pass
    finally:
        s.close()
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{ID_PATH}", timeout=1.5) as r:
            return "ours" if r.read(64).decode("ascii", "replace").startswith(ID_TEXT) else "other"
    except Exception:
        return "other"


def pick_port(ports):
    """("ours", port) if a bridge already runs, ("free", port) for the
    first port we can take, or (None, None) when every port is taken."""
    others = []
    for p in ports:
        st = port_state(p)
        if st == "ours":
            return "ours", p
        if st == "free":
            for o in others:
                print(f"[lipsync] port {o} is used by another program: using {p}")
            return "free", p
        others.append(p)
    return None, None


NO_PORT_HELP = ("ports {ports} are all used by other programs. "
                "Find them with: netstat -ano | findstr LISTENING")


def identify(connection, request):
    """websockets process_request: answer /ytvj over plain HTTP so the
    console and a second launch can tell this bridge from other programs."""
    if request.path.split("?")[0] == ID_PATH:
        resp = connection.respond(200, f"{ID_TEXT} {BRIDGE_VERSION}\n")
        resp.headers["Access-Control-Allow-Origin"] = "*"
        return resp
    return None


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--device", default=None, help="input device index or name")
    ap.add_argument("--list-devices", action="store_true")
    ap.add_argument("--port", type=int, default=None, help="listen only on this port (default: the first free of PORTS)")
    ap.add_argument("--audio-latency", type=float, default=0.0,
                    help="extra seconds added to the reported position")
    ap.add_argument("--prefetch", action="append", default=[])
    ap.add_argument("--simulate", metavar="FILE")
    ap.add_argument("--offset", type=float, default=10.0)
    ap.add_argument("--rate", type=float, default=1.0)
    ap.add_argument("--exit-when-idle", action="store_true",
                    help="quit after a minute without a console (used by update.bat)")
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--list-playlist", metavar="URL", help="print the videos of a playlist (to check fetching), then exit")
    ap.add_argument("--register", metavar="EXT_DIR",
                    help="let the extension installed in EXT_DIR start this bridge (update.bat), then exit")
    is_native = native.is_native_launch(sys.argv)
    args, _ = ap.parse_known_args()   # Chrome adds its own arguments
    if args.selftest:
        sys.exit(0 if selftest() else 1)
    if args.list_playlist:
        try:
            pairs = tools.list_playlist(args.list_playlist)
            print(f"[lipsync] {len(pairs)} videos")
            for vid, title in pairs[:5]:
                print(f"  {vid}  {title.encode('ascii', 'replace').decode()}")
        except tools.RefError as e:
            print(f"[lipsync] playlist failed ({e.code}): {str(e).encode('ascii', 'replace').decode()}")
            pause_if_window()
            sys.exit(1)
        return
    if args.register:
        try:
            ids = native.register_path(os.path.abspath(args.register))
            print(f"[lipsync] auto-start registered for: {', '.join(ids)}")
        except Exception as e:
            print(f"[lipsync] auto-start registration failed: {e}")
            sys.exit(1)
        return
    device = int(args.device) if args.device is not None and str(args.device).isdigit() else args.device

    if args.list_devices and not is_native:
        for d in AudioInput.list_devices():
            print(f"{d['id']:3d}  {'*' if d['default'] else ' '} {d['name']}")
        return
    for vid in args.prefetch:
        try:
            tools.fetch_reference(vid)
        except Exception as e:
            import traceback
            code = getattr(e, "code", type(e).__name__)
            print(f"[lipsync] {vid} failed ({code}): {str(e).encode('ascii', 'replace').decode()}")
            if not isinstance(e, tools.RefError):
                traceback.print_exc()
    if args.prefetch and not args.simulate and args.device is None:
        return

    ports = [args.port] if args.port else PORTS
    pipe_out = None
    if is_native:
        # stdout is Chrome's message pipe: everything else goes to a log.
        pipe_out = sys.stdout.buffer
        os.makedirs(tools.DATA_DIR, exist_ok=True)
        log = open(os.path.join(tools.DATA_DIR, "bridge.log"), "a", encoding="utf-8", buffering=1)
        sys.stdout = sys.stderr = log
        print(f"[lipsync] started by Chrome {time.strftime('%Y-%m-%d %H:%M:%S')}")
        st, port = pick_port(ports)
        if st == "ours":
            native.write_msg(pipe_out, {"type": "already", "port": port})
            print(f"[lipsync] a bridge is already running on port {port}: leaving")
            return
        if st is None:
            native.write_msg(pipe_out, {"type": "port-blocked", "ports": ports})
            print("[lipsync] " + NO_PORT_HELP.format(ports=ports))
            return
    elif args.exit_when_idle:
        st, port = pick_port(ports)
        # Started hidden (update.bat): nobody sees the window, so log.
        os.makedirs(tools.DATA_DIR, exist_ok=True)
        log = open(os.path.join(tools.DATA_DIR, "bridge.log"), "a", encoding="utf-8", buffering=1)
        sys.stdout = sys.stderr = log
        print(f"[lipsync] started by update.bat {time.strftime('%Y-%m-%d %H:%M:%S')}")
        if st != "free":
            print(f"[lipsync] a bridge is already running on port {port}: leaving" if st else "[lipsync] " + NO_PORT_HELP.format(ports=ports))
            return
    else:
        st, port = pick_port(ports)
        if st != "free":
            # Double-clicked while one already runs (update.bat or Chrome
            # started it): say so instead of failing and closing the window.
            if st == "ours":
                print(f"[lipsync] the bridge is already running (port {port}). Nothing to do.")
                print("[lipsync] To restart it, end ytvj-lipsync.exe in Task Manager first.")
            else:
                print("[lipsync] " + NO_PORT_HELP.format(ports=ports))
            pause_if_window()
            return


    import websockets
    bridge = Bridge(audio_latency=args.audio_latency)
    bridge.loop = asyncio.get_running_loop()
    bridge.native = is_native
    await websockets.serve(bridge.handle, "127.0.0.1", port, process_request=identify)
    print(f"[lipsync] ws://127.0.0.1:{port}")
    if is_native:
        bridge.native_open = True
        native.write_msg(pipe_out, {"type": "started", "port": port, "version": BRIDGE_VERSION})

        def watch_pipe():
            while native.read_msg(sys.stdin.buffer) is not None:
                pass
            bridge.loop.call_soon_threadsafe(setattr, bridge, "native_open", False)
        threading.Thread(target=watch_pipe, daemon=True).start()
    if bridge.phone_on:
        await bridge.set_phone(True)
    tasks = [bridge.clock_loop(), bridge.level_loop(), bridge.tick_loop(), bridge.pool_worker(), bridge.pool_title_loop(), bridge.detect_loop(), bridge.shazam_loop(), bridge.audio_watch_loop(),
             bridge.idle_loop(is_native or args.exit_when_idle)]
    if args.simulate:
        tasks.append(run_simulate(bridge, args.simulate, args.offset, args.rate))
    else:
        bridge.audio = AudioInput(bridge.push_from_thread)
        if device is None:
            device = tools.load_settings().get("device")  # remembered by name
        try:
            name = bridge.audio.open(device)
            print(f"[lipsync] input: {name}")
        except Exception as e:
            try:
                name = bridge.audio.open(None)
                print(f"[lipsync] input {device!r} not found ({e}); using the default: {name}")
            except Exception as e2:
                print(f"[lipsync] no input yet ({e2}); choose one in the console (Advanced menu)")
    await asyncio.gather(*tasks)


def pause_if_window():
    """Keep a double-clicked window open long enough to be read."""
    try:
        if sys.stdin and sys.stdin.isatty() and sys.stdout and sys.stdout.isatty():
            input("Press Enter to close.")
    except Exception:
        pass


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except (KeyboardInterrupt, SystemExit):
        raise
    except BaseException:
        import traceback
        err = traceback.format_exc()
        print(err)
        try:
            os.makedirs(tools.DATA_DIR, exist_ok=True)
            with open(os.path.join(tools.DATA_DIR, "bridge.log"), "a", encoding="utf-8") as f:
                f.write(f"[lipsync] stopped by an error {time.strftime('%Y-%m-%d %H:%M:%S')}\n{err}\n")
        except Exception:
            pass
        pause_if_window()
        sys.exit(1)
