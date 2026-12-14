"""What Shazam found and what the VJ picked, kept for good (no expiry),
and the anime each song belongs to (docs/shazam-study.md, 13).

Files in the bridge's data folder (%USERPROFILE%\\.ytvj-lipsync\\):
- shazam-library.json   per song: its video candidates (the search is not
                        repeated for a song seen before).
- shazam-picks.csv      one row per video loaded from Shazam / the phone:
                        when, song, artist, video id, video title, deck,
                        source. Never trimmed; opens in Excel (UTF-8 BOM).
                        Videos picked before come first next time.
- anime-songs.csv       song <-> anime: 曲名, アーティスト, アニメ,
                        アニメ(英語), 種類, 出どころ. Hand-editable; the
                        bridge adds what it learns from YouTube ("自動").
                        A song found here is searched by its anime's name
                        in the first wave (no second wave: the full list
                        comes at once). Re-read when the file changes.
"""
import csv
import json
import os
import re
import time
import unicodedata

ANIME_HEAD = ["曲名", "アーティスト", "アニメ", "アニメ(英語)", "種類", "出どころ"]
PICK_HEAD = ["日時", "曲名", "アーティスト", "動画ID", "動画の題名", "デッキ", "出どころ"]


def norm(s):
    s = unicodedata.normalize("NFKC", s or "").lower()
    return re.sub(r"[\s\-_・·,.!?！？'\"“”‘’()（）\[\]【】「」『』/／&＆:：~〜]+", "", s)


def song_key(title, artist=""):
    return f"{norm(title)}|{norm(artist)}"


class Library:
    def __init__(self, folder):
        self.folder = folder
        self.videos = None          # song key -> {...}
        self.picks = None           # song key -> {video id: count}
        self.anime = {}             # norm(title) -> [(artist norm, anime, anime_en, kind)]
        self._anime_mtime = None

    def _path(self, name):
        return os.path.join(self.folder, name) if self.folder else None

    # ---------- videos ----------
    def _load_videos(self):
        if self.videos is None:
            self.videos = {}
            p = self._path("shazam-library.json")
            if p:
                try:
                    with open(p, encoding="utf-8") as f:
                        self.videos = json.load(f)
                except (OSError, ValueError):
                    pass
                # older bridges (0.6.1) kept them for 7 days in another file
                if not self.videos:
                    try:
                        with open(self._path("shazam-videos.json"), encoding="utf-8") as f:
                            for k, v in json.load(f).items():
                                self.videos[k] = {"title_en": v.get("en", ""), "cands": v.get("cands", []), "saved": v.get("t")}
                    except (OSError, ValueError):
                        pass
        return self.videos

    def get_videos(self, key):
        return self._load_videos().get(key)

    def put_videos(self, key, title, artist, title_en, anime, cands):
        if not (self.folder and cands):
            return
        d = self._load_videos()
        d[key] = {"title": title, "artist": artist, "title_en": title_en, "anime": list(anime or []),
                  "cands": cands, "saved": time.time()}
        p = self._path("shazam-library.json")
        try:
            os.makedirs(self.folder, exist_ok=True)
            with open(p + ".tmp", "w", encoding="utf-8") as f:
                json.dump(d, f, ensure_ascii=False, indent=1)
            os.replace(p + ".tmp", p)
        except OSError:
            pass

    # ---------- picks ----------
    def _load_picks(self):
        if self.picks is None:
            self.picks = {}
            p = self._path("shazam-picks.csv")
            if p and os.path.exists(p):
                try:
                    with open(p, encoding="utf-8-sig", newline="") as f:
                        for r in csv.DictReader(f):
                            k = song_key(r.get("曲名", ""), r.get("アーティスト", ""))
                            vid = r.get("動画ID", "")
                            if vid:
                                self.picks.setdefault(k, {})
                                self.picks[k][vid] = self.picks[k].get(vid, 0) + 1
                except (OSError, csv.Error):
                    pass
        return self.picks

    def picked(self, title, artist):
        return self._load_picks().get(song_key(title, artist), {})

    def pick(self, title, artist, video_id, video_title, deck, source):
        k = song_key(title, artist)
        picks = self._load_picks()
        picks.setdefault(k, {})
        picks[k][video_id] = picks[k].get(video_id, 0) + 1
        p = self._path("shazam-picks.csv")
        if not p:
            return
        try:
            os.makedirs(self.folder, exist_ok=True)
            new = not os.path.exists(p)
            with open(p, "a", encoding="utf-8-sig" if new else "utf-8", newline="") as f:
                w = csv.writer(f)
                if new:
                    w.writerow(PICK_HEAD)
                w.writerow([time.strftime("%Y-%m-%d %H:%M:%S"), title, artist, video_id, video_title,
                            "" if deck is None else f"D{int(deck) + 1}", source or ""])
        except OSError:
            pass

    # ---------- anime ----------
    def _load_anime(self):
        p = self._path("anime-songs.csv")
        try:
            mt = os.path.getmtime(p) if p else None
        except OSError:
            mt = None
        if mt == self._anime_mtime:
            return
        self._anime_mtime = mt
        self.anime = {}
        if mt is None:
            return
        try:
            with open(p, encoding="utf-8-sig", newline="") as f:
                for r in csv.DictReader(f):
                    t = norm(r.get("曲名", ""))
                    a = (r.get("アニメ") or "").strip()
                    if t and a:
                        self.anime.setdefault(t, []).append((norm(r.get("アーティスト", "")), a,
                                                            (r.get("アニメ(英語)") or "").strip(), (r.get("種類") or "").strip()))
        except (OSError, csv.Error):
            pass

    def anime_for(self, titles, artist=""):
        """Anime names (Japanese, then English) for a song, from the CSV:
        by title (any of `titles`); when several rows share the title, the
        one with the same artist."""
        self._load_anime()
        na = norm(artist)
        for t in titles:
            rows = self.anime.get(norm(t))
            if not rows:
                continue
            same = [r for r in rows if r[0] and na and (r[0] in na or na in r[0])]
            use = same or [r for r in rows if not r[0]] or rows
            out = []
            for _, a, en, _ in use:
                out += [x for x in (a, en) if x and x not in out]
            return out[:3]
        return []

    def learn_anime(self, title, artist, names):
        """Add what YouTube's titles said (only songs not in the CSV yet)."""
        if not (self.folder and names) or self.anime_for([title], artist):
            return
        p = self._path("anime-songs.csv")
        try:
            os.makedirs(self.folder, exist_ok=True)
            new = not os.path.exists(p)
            with open(p, "a", encoding="utf-8-sig" if new else "utf-8", newline="") as f:
                w = csv.writer(f)
                if new:
                    w.writerow(ANIME_HEAD)
                w.writerow([title, artist, names[0], names[1] if len(names) > 1 else "", "", "自動"])
        except OSError:
            pass
        self._anime_mtime = None      # re-read next time
