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
- anison*.csv           the anison.info song database (番組ID, 番組分類,
                        番組名, 摘要, 放映順, 楽曲ID, 楽曲名, 歌手名),
                        placed here by the VJ (not in the repository: it
                        is their data). Looked up after anime-songs.csv:
                        about 25,000 openings/endings up to 2025.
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


def main_title(t):
    """Title without what is in brackets ("(TV size)", "~...~")."""
    t = unicodedata.normalize("NFKC", t or "")
    t = re.sub(r"[\(（\[【〔].*?[\)）\]】〕]|[~〜～].*?[~〜～]", " ", t)
    return t.strip()


def artist_tokens(a):
    """Names in an artist credit: split on &, ×, /, 、, feat., with; the
    character part of "名前(CV:声優)" kept as well as the voice actor."""
    a = unicodedata.normalize("NFKC", a or "")
    parts = re.split(r"\s*(?:&|×|/|、|,|feat\.?|ft\.|with|\(CV[:：]?|\)|\(|（|）)\s*", a, flags=re.I)
    return [p for p in (norm(x) for x in parts) if len(p) >= 2]


def tokens_meet(a, b):
    return any(x == y or (len(x) >= 3 and len(y) >= 3 and (x in y or y in x)) for x in a for y in b)


class Library:
    def __init__(self, folder):
        self.folder = folder
        self.videos = None          # song key -> {...}
        self.picks = None           # song key -> {video id: count}
        self.anime = {}             # norm(title) -> [(artist norm, anime, anime_en, kind)]
        self.anison = {}            # norm(title) -> [(artist tokens, anime, OP/ED, 番組分類)]
        self.anison_songs = {}      # anime -> its song titles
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

    def _load_anison(self):
        """anison.info's CSV (any anison*.csv in the folder), indexed by
        song title (full and without brackets/subtitles)."""
        import glob
        files = sorted(glob.glob(self._path("anison*.csv"))) if self.folder else []
        sig = tuple((f, os.path.getmtime(f)) for f in files if os.path.exists(f))
        if sig == getattr(self, "_anison_sig", None):
            return
        self._anison_sig = sig
        self.anison = {}
        self.anison_songs = {}
        for f in files:
            try:
                with open(f, encoding="utf-8-sig", newline="") as fh:
                    for r in csv.DictReader(fh):
                        t, prog = (r.get("楽曲名") or "").strip(), (r.get("番組名") or "").strip()
                        if not (t and prog):
                            continue
                        row = (artist_tokens(r.get("歌手名") or ""), prog, (r.get("摘要") or "").strip(), (r.get("番組分類") or "").strip())
                        self.anison_songs.setdefault(prog, set()).add(t)
                        for k in {norm(t), norm(main_title(t))}:
                            if k:
                                self.anison.setdefault(k, []).append(row)
            except (OSError, csv.Error):
                pass

    def anison_for(self, titles, artist=""):
        """Anime for a song from anison.info's data: rows with the title;
        the artist decides between same-named songs (when it cannot, and
        the rows name different anime, nothing is said)."""
        self._load_anison()
        mine = artist_tokens(artist)
        for t in titles:
            rows = self.anison.get(norm(t)) or self.anison.get(norm(main_title(t)))
            if not rows:
                continue
            same = [r for r in rows if mine and tokens_meet(mine, r[0])]
            if not same and len({r[1] for r in rows}) == 1:
                same = rows
            if not same:
                continue
            # TV series first, then films and others; one name per anime
            same.sort(key=lambda r: 0 if r[3] == "TV" else 1)
            out = []
            for r in same:
                if r[1] not in out:
                    out.append(r[1])
            return out[:2]
        return []

    def other_songs(self, anime_names, title):
        """The other songs of these anime (anison.info): a creditless video
        naming one of them, or naming none when there are others, may be
        another season's opening."""
        self._load_anison()
        mine = {norm(title), norm(main_title(title))}
        out = set()
        for a in anime_names:
            for t in self.anison_songs.get(a, ()):
                if norm(t) not in mine and norm(main_title(t)) not in mine:
                    out.add(main_title(t) or t)
        return sorted(out)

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
        return self.anison_for(titles, artist)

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
