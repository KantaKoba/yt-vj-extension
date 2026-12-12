"""Bridge integration test over WebSocket (no audio device, no network).

Starts the bridge in simulate mode on a free port with a synthetic
reference (written as WAV into a temporary folder inside the project),
connects as the console would, and checks: the reference is reported
ready, the clock reaches `track` with the right MV position, level
messages arrive, and a device request without an audio stack answers
instead of crashing.
Run: python -B test_bridge.py
"""
import asyncio
import json
import os
import socket
import sys
import tempfile
import time
import wave

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.join(HERE, "..", "..", ".tmp")
os.makedirs(TMP, exist_ok=True)
os.environ["YTVJ_LIPSYNC_CACHE"] = tempfile.mkdtemp(prefix="lipsync-cache-", dir=TMP)

import bridge as B  # noqa: E402  (after the cache override)
from features import SR  # noqa: E402
from test_matcher import make_ref_audio  # noqa: E402


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


async def main():
    import websockets
    wav = os.path.join(tempfile.mkdtemp(prefix="lipsync-ref-", dir=TMP), "ref.wav")
    with wave.open(wav, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((np.clip(make_ref_audio(60), -1, 1) * 32000).astype(np.int16).tobytes())
    br = B.Bridge()
    br.loop = asyncio.get_running_loop()
    port = free_port()
    server = await websockets.serve(br.handle, "127.0.0.1", port)
    offset, rate = 20.0, 1.02
    tasks = [asyncio.create_task(c) for c in (br.clock_loop(), br.level_loop(), br.tick_loop(),
                                               B.run_simulate(br, wav, offset, rate))]
    ok = True
    try:
        async with websockets.connect(f"ws://127.0.0.1:{port}") as ws:
            await ws.send(json.dumps({"type": "devices"}))
            # One loop reads every message (the socket queues them, so a
            # reader that pauses would judge stale clocks); it stops 3s
            # after tracking starts and judges the newest clock.
            seen = {"ref": None, "level": False, "devices": None, "track": None, "final": None}
            t_end = time.monotonic() + 20
            while time.monotonic() < t_end:
                m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                el = time.monotonic() - getattr(br, "sim_t0", time.monotonic())
                if m["type"] == "ref" and m["id"] == "simtest":
                    seen["ref"] = m["state"]
                elif m["type"] == "level":
                    seen["level"] = True
                elif m["type"] == "devices":
                    seen["devices"] = m
                elif m["type"] == "clock" and m["state"] == "track" and not m["hold"]:
                    if seen["track"] is None:
                        seen["track"] = el
                    seen["final"] = (el, m)
                if seen["track"] is not None and el - seen["track"] >= 3 and seen["level"] and seen["devices"] is not None:
                    break
        print("seen:", {k: (v if k != "devices" else bool(v)) for k, v in seen.items() if k != "final"})
        print("ref:", seen["ref"], "| level:", seen["level"], "| devices:", (seen["devices"] or {}).get("error") or len((seen["devices"] or {}).get("list", [])))
        if not seen["track"]:
            print("FAIL: no track state within 15s"); ok = False
        else:
            print(f"track after {seen['track']:.1f}s")
            el, m = seen["final"]
            truth = offset + el * rate
            err = m["pos"] - truth
            print(f"pos={m['pos']:.3f} truth={truth:.3f} err={err*1000:.0f}ms rate={m['rate']}")
            # The simulated stream has no capture latency; allow for the
            # 30Hz clock and the 20ms feed granularity.
            if abs(err) > 0.08 or abs(m["rate"] - rate) > 0.01:
                print("FAIL: position or rate off"); ok = False
        if seen["ref"] != "ready":
            print("FAIL: reference not reported ready"); ok = False
        if not seen["level"]:
            print("FAIL: no level messages"); ok = False
        if seen["devices"] is None:
            print("FAIL: no devices answer"); ok = False
    finally:
        for t in tasks:
            t.cancel()
        server.close()
    print("PASS" if ok else "FAILED")
    return ok


if __name__ == "__main__":
    sys.exit(0 if asyncio.run(main()) else 1)
