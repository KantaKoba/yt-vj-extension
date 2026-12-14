"""Library tests (no network): kept for good, picks, the anime CSV.

1. a song's videos are kept for good and read back by a new bridge; the
   7-day file of 0.6.1 is taken over
2. picks are appended to shazam-picks.csv (Excel-readable) and the videos
   picked before come first, marked
3. anime-songs.csv: a hand-written row is used (artist decides between
   songs of the same name); learned names are added as "自動" once; the
   file is re-read when it changes
3b. anison.info's CSV: the artist decides between same-named songs; TV
   first; "(TV size)" and "名前(CV:声優)" handled
4. a song in the CSV is searched by its anime's name in the first wave:
   the full list at once, no second wave
Run: python -B test_library.py
"""
import asyncio
import csv
import json
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.join(HERE, "..", "..", ".tmp")
os.makedirs(TMP, exist_ok=True)

import library  # noqa: E402
import shazam  # noqa: E402

failed = 0


def check(name, ok, extra=""):
    global failed
    print(("PASS  " if ok else "FAIL  ") + name + (f"  ({extra})" if extra else ""))
    failed += 0 if ok else 1


d = tempfile.mkdtemp(prefix="lib-", dir=TMP)

# 1
lib = library.Library(d)
k = library.song_key("アイドル", "YOASOBI")
lib.put_videos(k, "アイドル", "YOASOBI", "Idol", ["【推しの子】"], [{"id": "ZRtdQ81jPUQ", "title": "MV", "score": 22}])
again = library.Library(d).get_videos(k)
check("videos kept for good, read by a new instance", again and again["cands"][0]["id"] == "ZRtdQ81jPUQ" and again["anime"] == ["【推しの子】"] and "saved" in again)
d_old = tempfile.mkdtemp(prefix="lib-old-", dir=TMP)
with open(os.path.join(d_old, "shazam-videos.json"), "w", encoding="utf-8") as f:
    json.dump({"x|y": {"t": 1, "en": "E", "cands": [{"id": "aaaaaaaaaaa"}]}}, f)
check("0.6.1's 7-day file is taken over", (library.Library(d_old).get_videos("x|y") or {}).get("cands", [{}])[0].get("id") == "aaaaaaaaaaa")

# 2
lib.pick("アイドル", "YOASOBI", "IvMFMA89Yi8", "DOME LIVE", 1, "shazam")
lib.pick("アイドル", "YOASOBI", "IvMFMA89Yi8", "DOME LIVE", 2, "phone")
with open(os.path.join(d, "shazam-picks.csv"), "rb") as f:
    raw = f.read()
rows = list(csv.reader(raw.decode("utf-8-sig").splitlines()))
check("picks appended to shazam-picks.csv with a header (UTF-8 BOM for Excel)", raw.startswith(b"\xef\xbb\xbf") and rows[0] == library.PICK_HEAD
      and len(rows) == 3 and rows[1][3] == "IvMFMA89Yi8" and rows[1][5] == "D2" and rows[2][6] == "phone", str(rows))
sv = shazam.ShazamService(recognize=None, search=None, english=None, motion_fn=None, save_dir=d)
ordered = sv.with_picks({"title": "アイドル", "artist": "YOASOBI"}, [{"id": "ZRtdQ81jPUQ", "score": 22}, {"id": "IvMFMA89Yi8", "score": 18}])
check("videos picked before come first, marked", ordered[0]["id"] == "IvMFMA89Yi8" and ordered[0]["picked"] == 2 and "picked" not in ordered[1], str(ordered))

# 3
with open(os.path.join(d, "anime-songs.csv"), "w", encoding="utf-8-sig", newline="") as f:
    w = csv.writer(f)
    w.writerow(library.ANIME_HEAD)
    w.writerow(["怪物", "YOASOBI", "BEASTARS", "Beastars", "OP", "手入力"])
    w.writerow(["怪物", "別の人", "別のアニメ", "", "ED", "手入力"])
check("hand-written row used; the artist decides", lib.anime_for(["怪物"], "YOASOBI") == ["BEASTARS", "Beastars"] and lib.anime_for(["怪物"], "別の人") == ["別のアニメ"],
      str(lib.anime_for(["怪物"], "YOASOBI")))
lib.learn_anime("青のすみか", "キタニタツヤ", ["呪術廻戦"])
lib.learn_anime("青のすみか", "キタニタツヤ", ["呪術廻戦"])
lib.learn_anime("怪物", "YOASOBI", ["違う"])
with open(os.path.join(d, "anime-songs.csv"), encoding="utf-8-sig") as f:
    rows = list(csv.reader(f))
check("learned names added once as '自動'; known songs untouched", sum(1 for r in rows if r[0] == "青のすみか") == 1
      and any(r[0] == "青のすみか" and r[5] == "自動" for r in rows) and not any(r[2] == "違う" for r in rows), str(rows[-2:]))
time.sleep(0.05)
with open(os.path.join(d, "anime-songs.csv"), "a", encoding="utf-8", newline="") as f:
    csv.writer(f).writerow(["夜に駆ける", "YOASOBI", "テストアニメ", "", "", "手入力"])
os.utime(os.path.join(d, "anime-songs.csv"), (time.time() + 5, time.time() + 5))
check("edited file is re-read", lib.anime_for(["夜に駆ける"], "YOASOBI") == ["テストアニメ"])


# 3b. anison.info's CSV (a small made-up sample in the same format)
da = tempfile.mkdtemp(prefix="lib-anison-", dir=TMP)
with open(os.path.join(da, "anison.csv"), "w", encoding="utf-8", newline="") as f:
    w = csv.writer(f)
    w.writerow(["番組ID", "番組分類", "番組名", "摘要", "放映順", "楽曲ID", "楽曲名", "歌手名"])
    w.writerow([1, "TV", "【推しの子】", "OP", "", 10, "アイドル", "YOASOBI"])
    w.writerow([2, "TV", "別のアニメ", "ED", "", 11, "アイドル", "別の人"])
    w.writerow([3, "MV", "劇場版 呪術廻戦", "OP", "", 12, "青のすみか", "キタニタツヤ"])
    w.writerow([4, "TV", "呪術廻戦", "OP", "2", 12, "青のすみか", "キタニタツヤ"])
    w.writerow([5, "TV", "学園アニメ", "OP", "", 13, "Luna say maybe (TV size)", "月村手毬(CV:長月あおい)"])
la = library.Library(da)
check("anison.csv: the artist decides between same-named songs", la.anime_for(["アイドル"], "YOASOBI") == ["【推しの子】"]
      and la.anime_for(["アイドル"], "別の人") == ["別のアニメ"] and la.anime_for(["アイドル"], "誰か") == [], str(la.anime_for(["アイドル"], "YOASOBI")))
check("anison.csv: TV series first; brackets and character credits handled",
      la.anime_for(["青のすみか"], "キタニタツヤ") == ["呪術廻戦", "劇場版 呪術廻戦"] and la.anime_for(["Luna say maybe"], "初星学園 & 月村手毬") == ["学園アニメ"],
      str(la.anime_for(["Luna say maybe"], "初星学園 & 月村手毬")))
check("anison.csv: a song not in it gives nothing", la.anime_for(["夜に駆ける"], "YOASOBI") == [])
with open(os.path.join(da, "anison.csv"), "a", encoding="utf-8", newline="") as f:
    csv.writer(f).writerow([6, "TV", "呪術廻戦", "OP", "1", 14, "廻廻奇譚", "Eve"])
os.utime(os.path.join(da, "anison.csv"), (time.time() + 5, time.time() + 5))
check("anison.csv: the anime's other songs are known", la.other_songs(["呪術廻戦"], "青のすみか") == ["廻廻奇譚"], str(la.other_songs(["呪術廻戦"], "青のすみか")))
m_jjk = {"title": "青のすみか", "artist": "キタニタツヤ", "genre": "Anime", "anime": ["呪術廻戦"], "anime_other": ["廻廻奇譚"]}
nc = lambda t: shazam.score_entry({"id": "x", "title": t, "channel": "TOHO animation チャンネル", "duration": 90, "_kind": "nc", "_rank": 0}, m_jjk)
check("another opening of the same anime is not offered; a nameless one neither (the anime has others)",
      nc("TVアニメ『呪術廻戦』ノンクレジットOP「廻廻奇譚」") is None and nc("TVアニメ『呪術廻戦』ノンクレジットOP") is None
      and (nc("TVアニメ『呪術廻戦』第2期ノンクレジットOP／キタニタツヤ「青のすみか」") or 0) > 15)


# 4
async def known_checks():
    calls = []

    def search(q):
        calls.append(q)
        if q.startswith("BEASTARS"):
            return [{"id": "beastncop01", "title": "TVアニメ「BEASTARS」ノンクレジットOP", "channel": "公式", "duration": 90}]
        return [{"id": "kaibutsumv1", "title": "YOASOBI「怪物」Official Music Video", "channel": "YOASOBI", "duration": 200}]
    sv = shazam.ShazamService(recognize=None, search=search, english=None, motion_fn=None, save_dir=d)
    t0 = time.monotonic()
    en, cands, err, final = await sv.candidates({"key": "kaibutsu", "title": "怪物", "artist": "YOASOBI", "genre": "", "offset": None, "timeskew": 0.0})
    ids = [c["id"] for c in cands]
    check("CSV song: the anime's videos in the first list, no second wave", final is None and "beastncop01" in ids and "kaibutsumv1" in ids
          and any(q.startswith("BEASTARS") for q in calls), f"{ids} {calls}")
asyncio.run(known_checks())
print("PASS" if not failed else f"{failed} FAILED")
sys.exit(1 if failed else 0)
