"""LipSync bridge v0.2: DJ-audio capture -> matching -> WebSocket clock.

Usage:
  python bridge.py --list-devices
  python bridge.py --device N            # live capture (line-in / loopback)
  python bridge.py --prefetch VIDEO_ID   # fetch reference features only
  python bridge.py --simulate ref.wav --offset 37.42 --rate 1.03
      # test mode: synthesize a DJ stream from a local reference file

WebSocket: ws://127.0.0.1:8765
  in : {type:'video', id} {type:'prefetch', id} {type:'relock'} {type:'subscribe'}
  out: {type:'clock', pos, rate, playing, conf, state}  (30Hz, extrapolated)
       {type:'status', msg}
"""
import argparse
import asyncio
import json
import time

import numpy as np

from features import extract, SR
from matcher import Matcher
import tools

WINDOW_S = 4.0        # live matching window
BUFFER_S = 8.0        # sample ring buffer
TICK_S = 0.1          # matcher update interval
SILENCE_RMS = 0.004   # below this the DJ is considered silent


class Bridge:
    def __init__(self, audio_latency=0.0):
        self.audio_latency = audio_latency
        self.clients = set()
        self.matcher = None
        self.video_id = None
        self.samples = np.zeros(0, dtype=np.float32)
        self.last_clock = None      # (t, pos, rate, playing, conf, state)
        self._silent_since = None
        self.status_msg = "idle"
        self.lock = asyncio.Lock()

    # ---------- audio ----------
    def push_samples(self, block):
        self.samples = np.concatenate([self.samples, block])
        keep = int(BUFFER_S * SR)
        if len(self.samples) > keep:
            self.samples = self.samples[-keep:]

    def matcher_tick(self):
        now = time.monotonic()
        if self.matcher is None or len(self.samples) < int(WINDOW_S * SR):
            return
        win = self.samples[-int(WINDOW_S * SR):]
        rms = float(np.sqrt(np.mean(win ** 2)))
        # Silence hangover: quiet breakdowns must not flap playing=false;
        # require 1.5s of continuous silence, recover instantly on sound.
        if rms >= SILENCE_RMS:
            self._silent_since = None
            playing = True
        else:
            if self._silent_since is None:
                self._silent_since = now
            playing = (now - self._silent_since) < 1.5
        # Extract over a longer span and keep only the last WINDOW_S of
        # features: the per-band high-pass has edge effects at the start
        # of the extraction span that would otherwise poison correlation.
        span = self.samples[-int((WINDOW_S + 2.0) * SR):]
        feats = extract(span)[-int(WINDOW_S * 100):]
        if not playing:
            state = self.matcher.state
            self.last_clock = (now, self.matcher.pos, self.matcher.rate, False, 0.0, state)
            return
        res = self.matcher.update(feats, now)
        if res:
            pos, rate, conf = res
            self.last_clock = (now, pos + self.audio_latency, rate, True, conf, self.matcher.state)
        else:
            self.last_clock = (now, self.matcher.pos, self.matcher.rate, True,
                               self.matcher.conf, self.matcher.state)

    # ---------- reference ----------
    async def set_video(self, video_id):
        async with self.lock:
            self.video_id = video_id
            self.status_msg = f"fetching {video_id}"
            await self.broadcast({"type": "status", "msg": self.status_msg})
            try:
                feats = await asyncio.to_thread(tools.fetch_reference, video_id)
            except Exception as e:
                self.status_msg = f"reference failed: {e}"
                await self.broadcast({"type": "status", "msg": self.status_msg})
                return
            self.matcher = Matcher(feats.astype(np.float32))
            self.last_clock = None
            self.status_msg = f"tracking {video_id}"
            await self.broadcast({"type": "status", "msg": self.status_msg})

    async def prefetch(self, video_id):
        try:
            await asyncio.to_thread(tools.fetch_reference, video_id)
            await self.broadcast({"type": "status", "msg": f"prefetched {video_id}"})
        except Exception as e:
            await self.broadcast({"type": "status", "msg": f"prefetch failed {video_id}: {e}"})

    def relock(self):
        if self.matcher:
            self.matcher.state = "search"

    # ---------- websocket ----------
    async def broadcast(self, obj):
        if not self.clients:
            return
        msg = json.dumps(obj)
        dead = []
        for ws in self.clients:
            try:
                await ws.send(msg)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)

    async def clock_loop(self):
        while True:
            await asyncio.sleep(1 / 30)
            if not self.clients or self.last_clock is None:
                continue
            t, pos, rate, playing, conf, state = self.last_clock
            if playing and state == "track":
                pos = pos + rate * (time.monotonic() - t)
            await self.broadcast({"type": "clock", "pos": round(pos, 3),
                                  "rate": round(rate, 4), "playing": playing,
                                  "conf": round(conf, 3), "state": state})

    async def handle(self, ws):
        self.clients.add(ws)
        try:
            await ws.send(json.dumps({"type": "status", "msg": self.status_msg}))
            async for raw in ws:
                try:
                    m = json.loads(raw)
                except Exception:
                    continue
                t = m.get("type")
                if t == "video" and m.get("id"):
                    asyncio.create_task(self.set_video(m["id"]))
                elif t == "prefetch" and m.get("id"):
                    asyncio.create_task(self.prefetch(m["id"]))
                elif t == "relock":
                    self.relock()
        finally:
            self.clients.discard(ws)


async def run_live(bridge, device):
    import sounddevice as sd
    loop = asyncio.get_running_loop()

    def cb(indata, frames, t, status):
        block = indata[:, 0].astype(np.float32).copy()
        loop.call_soon_threadsafe(bridge.push_samples, block)

    stream = sd.InputStream(samplerate=SR, channels=1, dtype="float32",
                            blocksize=int(SR * 0.1), device=device, callback=cb)
    stream.start()
    print(f"[lipsync] capturing device={device} @ {SR}Hz")
    try:
        while True:
            await asyncio.sleep(TICK_S)
            bridge.matcher_tick()
    finally:
        stream.stop()


async def run_simulate(bridge, ref_path, offset, rate, video_id="simtest"):
    """Feed a synthetic DJ stream derived from a local reference file."""
    feats = await asyncio.to_thread(tools.reference_from_local_file, video_id, ref_path)
    bridge.matcher = Matcher(feats.astype(np.float32))
    bridge.video_id = video_id
    ref_audio = await asyncio.to_thread(tools.decode_to_16k_mono, ref_path)
    print(f"[lipsync] simulate: offset={offset}s rate={rate} ref={len(ref_audio)/SR:.1f}s")
    t0 = time.monotonic()
    fed = 0
    while True:
        await asyncio.sleep(TICK_S)
        now = time.monotonic() - t0
        # samples that should have been fed by now
        want = int(now * SR)
        if want > fed:
            idx = (offset + np.arange(fed, want) / SR * rate) * SR
            block = np.interp(idx, np.arange(len(ref_audio)), ref_audio).astype(np.float32)
            bridge.push_samples(block)
            fed = want
        bridge.matcher_tick()


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--device", type=int, default=None)
    ap.add_argument("--list-devices", action="store_true")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--audio-latency", type=float, default=0.0,
                    help="seconds added to reported position (capture delay)")
    ap.add_argument("--prefetch", action="append", default=[])
    ap.add_argument("--simulate", metavar="FILE")
    ap.add_argument("--offset", type=float, default=10.0)
    ap.add_argument("--rate", type=float, default=1.0)
    args = ap.parse_args()

    if args.list_devices:
        import sounddevice as sd
        print(sd.query_devices())
        return
    for vid in args.prefetch:
        tools.fetch_reference(vid)
    if args.prefetch and not args.simulate and args.device is None:
        return

    import websockets
    bridge = Bridge(audio_latency=args.audio_latency)
    server = await websockets.serve(bridge.handle, "127.0.0.1", args.port)
    print(f"[lipsync] ws://127.0.0.1:{args.port}")
    tasks = [asyncio.create_task(bridge.clock_loop())]
    if args.simulate:
        tasks.append(asyncio.create_task(run_simulate(bridge, args.simulate, args.offset, args.rate)))
    else:
        tasks.append(asyncio.create_task(run_live(bridge, args.device)))
    await asyncio.gather(*tasks)


if __name__ == "__main__":
    asyncio.run(main())
