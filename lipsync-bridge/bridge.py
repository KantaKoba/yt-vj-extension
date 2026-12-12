"""LipSync bridge v0.3: DJ-audio capture -> matching -> WebSocket clock.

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

WebSocket ws://127.0.0.1:8765 (JSON, field `type`)
  console -> bridge
    video {id}        the deck to follow (its reference is loaded)
    prefetch {id}     load a reference ahead (every LOADed deck)
    relock            manual operation on the deck: search again
    devices           list input devices
    device {id}       switch the input device (null = default)
  bridge -> console
    clock {pos, rate, playing, conf, state, hold}   ~30Hz
        pos: MV seconds of what is heard now (extrapolated); state:
        search|track|wait; hold=true means "do not move the video"
    ref {id, state: loading|ready|error, code, msg}
    level {db, quiet, silent}                       ~5Hz
    devices {list:[{id,name,default}], current, error}
    status {msg}
"""
import argparse
import asyncio
import json
import time

import numpy as np

from features import extract, last_frame_lag, resample, SR, FPS
from matcher import Matcher
import tools

SPAN_S = 14.0         # audio kept for feature extraction
LIVE_S = 12.0         # features handed to the matcher
TICK_S = 0.2          # matcher update interval
SILENCE_RMS = 0.004   # below this (about -48 dBFS) the DJ counts as silent
QUIET_DB = -45.0      # warn: input level too low for matching


class AudioInput:
    """sounddevice input stream; switchable at run time. Delivers 16kHz
    mono blocks with the time the last sample was captured."""
    def __init__(self, on_block):
        self.on_block = on_block
        self.stream = None
        self.device = None
        self.rate = SR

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
        self.stream.start()
        return info["name"]

    def _cb(self, indata, frames, t, status):
        block = indata[:, 0].astype(np.float32).copy()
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
        self.refs = {}             # id -> {"state", "feats", "code", "msg"}
        self.samples = np.zeros(0, dtype=np.float32)
        self.samples_t = None      # capture time of the newest sample
        self.level_db = -120.0
        self.silent_since = None
        self.last_clock = None     # (t, pos, rate, playing, conf, state)
        self.audio = None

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
    async def load_ref(self, video_id):
        r = self.refs.get(video_id)
        if r and r["state"] in ("loading", "ready"):
            if r["state"] == "ready":
                await self.broadcast({"type": "ref", "id": video_id, "state": "ready"})
            return
        self.refs[video_id] = {"state": "loading"}
        await self.broadcast({"type": "ref", "id": video_id, "state": "loading"})
        try:
            feats = await asyncio.to_thread(tools.fetch_reference, video_id)
            self.refs[video_id] = {"state": "ready", "feats": feats}
            await self.broadcast({"type": "ref", "id": video_id, "state": "ready"})
        except tools.RefError as e:
            self.refs[video_id] = {"state": "error", "code": e.code, "msg": str(e)}
            await self.broadcast({"type": "ref", "id": video_id, "state": "error", "code": e.code, "msg": str(e)[-200:]})
        except Exception as e:
            self.refs[video_id] = {"state": "error", "code": "other", "msg": str(e)}
            await self.broadcast({"type": "ref", "id": video_id, "state": "error", "code": "other", "msg": str(e)[-200:]})
        if video_id == self.video_id:
            self._arm()

    def _arm(self):
        r = self.refs.get(self.video_id)
        if r and r["state"] == "ready":
            self.matcher = Matcher(r["feats"].astype(np.float32))
        else:
            self.matcher = None
        self.last_clock = None

    async def set_video(self, video_id):
        self.video_id = video_id
        self._arm()
        await self.load_ref(video_id)

    def relock(self):
        if self.matcher:
            self.matcher.relock(time.monotonic())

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

    async def level_loop(self):
        while True:
            await asyncio.sleep(0.2)
            if self.clients:
                db = round(float(self.level_db), 1)
                await self.broadcast({"type": "level", "db": db, "quiet": bool(db < QUIET_DB),
                                      "silent": self.silent_since is not None})

    async def handle(self, ws):
        self.clients.add(ws)
        try:
            for vid, r in self.refs.items():
                await ws.send(json.dumps({"type": "ref", "id": vid, "state": r["state"],
                                          "code": r.get("code"), "msg": r.get("msg")}))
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
        bridge._arm()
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


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--device", default=None, help="input device index or name")
    ap.add_argument("--list-devices", action="store_true")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--audio-latency", type=float, default=0.0,
                    help="extra seconds added to the reported position")
    ap.add_argument("--prefetch", action="append", default=[])
    ap.add_argument("--simulate", metavar="FILE")
    ap.add_argument("--offset", type=float, default=10.0)
    ap.add_argument("--rate", type=float, default=1.0)
    args = ap.parse_args()
    device = int(args.device) if args.device is not None and str(args.device).isdigit() else args.device

    if args.list_devices:
        for d in AudioInput.list_devices():
            print(f"{d['id']:3d}  {'*' if d['default'] else ' '} {d['name']}")
        return
    for vid in args.prefetch:
        tools.fetch_reference(vid)
    if args.prefetch and not args.simulate and args.device is None:
        return

    import websockets
    bridge = Bridge(audio_latency=args.audio_latency)
    bridge.loop = asyncio.get_running_loop()
    await websockets.serve(bridge.handle, "127.0.0.1", args.port)
    print(f"[lipsync] ws://127.0.0.1:{args.port}")
    tasks = [bridge.clock_loop(), bridge.level_loop(), bridge.tick_loop()]
    if args.simulate:
        tasks.append(run_simulate(bridge, args.simulate, args.offset, args.rate))
    else:
        bridge.audio = AudioInput(bridge.push_from_thread)
        try:
            name = bridge.audio.open(device)
            print(f"[lipsync] input: {name}")
        except Exception as e:
            print(f"[lipsync] no input yet ({e}); choose one in the console (詳細)")
    await asyncio.gather(*tasks)


if __name__ == "__main__":
    asyncio.run(main())
