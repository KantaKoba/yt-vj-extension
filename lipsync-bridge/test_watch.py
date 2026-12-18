"""Input watchdog and pool titles (no audio device, no network).

1. the input watchdog: a stream whose callback stopped, or that delivers
   exact zeros, is seen as dead (a quiet room is not); the bridge opens it
   again by itself, and backs off while it stays dead
2. pool titles: a song added by URL (or by id) shows its link; the bridge
   asks for the real title (faked here) and a real title is never
   replaced by a link
Run: python -B test_watch.py
"""
import asyncio
import os
import sys
import tempfile
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.join(HERE, "..", "..", ".tmp")
os.makedirs(TMP, exist_ok=True)
os.environ["YTVJ_LIPSYNC_CACHE"] = tempfile.mkdtemp(prefix="lipsync-watch-", dir=TMP)

import bridge as B  # noqa: E402
import tools  # noqa: E402

failed = 0


def check(name, ok, extra=""):
    global failed
    print(("PASS  " if ok else "FAIL  ") + name + (f"  ({extra})" if extra else ""))
    failed += 0 if ok else 1


# 1. the watchdog
a = B.AudioInput(lambda block, t: None)
a.stream = object()          # "open"
a.rate = B.SR
now = time.monotonic()
a.last_cb = now
quiet = (np.random.default_rng(1).normal(0, 1e-4, 320)).astype(np.float32)[:, None]
a.stream = type("S", (), {"latency": 0.0})()
a._cb(quiet, 320, None, None)
check("a quiet room is alive", a.stalled(time.monotonic()) is None)
a.last_cb = time.monotonic() - 3.0
check("no callback for 3s: dead", (a.stalled(time.monotonic()) or "").startswith("no audio"))
a._cb(np.zeros((320, 1), dtype=np.float32), 320, None, None)
a.zero_since = time.monotonic() - 7.0
check("exact zeros for 7s: dead", (a.stalled(time.monotonic()) or "").startswith("digital silence"))
a._cb(quiet, 320, None, None)
check("sound again: alive", a.stalled(time.monotonic()) is None and a.zero_since is None)


class FakeInput:
    def __init__(self):
        self.reopened = 0
        self.dead = True
        self.zero_since = None
        self.device = None

    def stalled(self, now):
        return "no audio for 3.0s" if self.dead else None

    def reopen(self):
        self.reopened += 1
        return "Fake Mic"


async def watch_checks():
    br = B.Bridge()
    br.loop = asyncio.get_running_loop()
    br.audio = FakeInput()
    br.audio_watch_s = 0.05
    sent = []

    async def broadcast(m):
        sent.append(m)
    br.broadcast = broadcast

    async def send_devices(ws=None, error=None):
        sent.append({"type": "devices", "error": error})
    br.send_devices = send_devices
    task = asyncio.create_task(br.audio_watch_loop())
    await asyncio.sleep(0.4)
    first = br.audio.reopened
    await asyncio.sleep(1.0)
    check("a dead input is opened again by itself, and the console is told",
          first == 1 and any(m.get("type") == "status" and "開き直した" in m.get("msg", "") for m in sent), f"reopened {first}, {sent[:2]}")
    check("while it stays dead, the next try waits (no reopen storm)", br.audio.reopened == 1, f"reopened {br.audio.reopened}")
    task.cancel()

asyncio.run(watch_checks())


# 2. pool titles
check("a link, the id or nothing is not a title",
      tools.title_missing("https://www.youtube.com/watch?v=abcdefghijk", "abcdefghijk") and tools.title_missing("", "x")
      and tools.title_missing("abcdefghijk", "abcdefghijk") and tools.title_missing("youtu.be/abcdefghijk")
      and not tools.title_missing("YOASOBI「アイドル」 Official Music Video", "ZRtdQ81jPUQ"))


async def title_checks():
    br = B.Bridge()
    br.loop = asyncio.get_running_loop()
    br.pool.items.clear()
    br.pool.add([("aaaaaaaaaaa", "https://www.youtube.com/watch?v=aaaaaaaaaaa"), ("bbbbbbbbbbb", "Song B / Artist")])
    asked = []

    def title_fn(vid):
        asked.append(vid)
        return {"aaaaaaaaaaa": "Real Title A"}.get(vid)
    br.title_fn = title_fn
    sent = []

    async def broadcast(m):
        sent.append(m)
    br.broadcast = broadcast
    task = asyncio.create_task(br.pool_title_loop())
    await asyncio.sleep(2.8)
    task.cancel()
    check("a song shown as its link gets its real title (and only that one is asked)",
          br.pool.items["aaaaaaaaaaa"]["title"] == "Real Title A" and asked == ["aaaaaaaaaaa"]
          and any(m.get("type") == "pool" for m in sent), f"{br.pool.items['aaaaaaaaaaa']} asked {asked}")
    br.pool.add([("bbbbbbbbbbb", "https://youtu.be/bbbbbbbbbbb")])
    br.pool.add([("ccccccccccc", "https://youtu.be/ccccccccccc")])
    br.pool.add([("ccccccccccc", "Song C / Artist")])
    check("a real title is never replaced by a link; a link is replaced by a real title",
          br.pool.items["bbbbbbbbbbb"]["title"] == "Song B / Artist" and br.pool.items["ccccccccccc"]["title"] == "Song C / Artist")

asyncio.run(title_checks())
print("PASS" if not failed else f"{failed} FAILED")
sys.exit(1 if failed else 0)
