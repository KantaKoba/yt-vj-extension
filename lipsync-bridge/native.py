"""Chrome Native Messaging: lets the console start the bridge by itself.

The console calls chrome.runtime.connectNative(HOST_NAME); Chrome then
runs the registered host (this bridge) with stdin/stdout as the message
pipe. Registration needs the extension's id. update.bat registers it
(`--register <extension folder>`): an unpacked extension's id follows
from its folder, and Chrome's profiles are read for the id they use.
As a fallback, a console that reaches the bridge over WebSocket sends
`hello` with its id and is registered too. From then on, opening the
console is enough.

Windows: the host manifest is written to the data folder and pointed to
by HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\<name> (no admin
rights needed). Other systems: the manifest goes to Chrome's per-user
NativeMessagingHosts folder. YTVJ_NATIVE_DIR overrides that folder and
skips the registry (tests keep everything inside the project).
"""
import hashlib
import json
import os
import struct
import sys

import tools

HOST_NAME = "com.ytvj.lipsync"


def read_msg(stream):
    """One native message (4-byte little-endian length + UTF-8 JSON), or
    None at end of stream."""
    head = stream.read(4)
    if len(head) < 4:
        return None
    n = struct.unpack("<I", head)[0]
    body = stream.read(n)
    if len(body) < n:
        return None
    return json.loads(body.decode("utf-8"))


def write_msg(stream, obj):
    data = json.dumps(obj).encode("utf-8")
    stream.write(struct.pack("<I", len(data)) + data)
    stream.flush()


def is_native_launch(argv):
    """Chrome passes the caller's origin (chrome-extension://id/)."""
    return any(a.startswith("chrome-extension://") for a in argv[1:])


def host_command():
    """What Chrome should run. A frozen build runs itself; a script build
    gets a small launcher (in the data folder) that starts Python on
    bridge.py."""
    if getattr(sys, "frozen", False):
        return sys.executable
    here = os.path.dirname(os.path.abspath(__file__))
    os.makedirs(tools.DATA_DIR, exist_ok=True)
    if os.name == "nt":
        bat = os.path.join(tools.DATA_DIR, "ytvj-lipsync-host.bat")
        with open(bat, "w", encoding="ascii", newline="\r\n") as f:
            f.write("@echo off\n")
            f.write(f'"{sys.executable}" -B "{os.path.join(here, "bridge.py")}" %*\n')
        return bat
    sh = os.path.join(tools.DATA_DIR, "ytvj-lipsync-host.sh")
    with open(sh, "w", encoding="ascii") as f:
        f.write(f'#!/bin/sh\nexec "{sys.executable}" -B "{os.path.join(here, "bridge.py")}" "$@"\n')
    os.chmod(sh, 0o755)
    return sh


def _manifest_dir():
    over = os.environ.get("YTVJ_NATIVE_DIR")
    if over:
        return over
    if os.name == "nt":
        return tools.DATA_DIR
    if sys.platform == "darwin":
        return os.path.expanduser("~/Library/Application Support/Google/Chrome/NativeMessagingHosts")
    return os.path.expanduser("~/.config/google-chrome/NativeMessagingHosts")


def ext_id_for_path(path, windows=None):
    """The id Chrome gives an unpacked extension loaded from `path`
    (Chromium components/crx_file/id_util.cc, GenerateIdForPath): SHA-256
    of the path as stored (UTF-16LE on Windows, drive letter upper case),
    first 16 bytes in hex, each hex digit 0-f written as a letter a-p."""
    windows = os.name == "nt" if windows is None else windows
    p = path.rstrip("\\/") if len(path) > 3 else path
    if windows and len(p) >= 2 and p[1] == ":" and "a" <= p[0] <= "z":
        p = p[0].upper() + p[1:]
    h = hashlib.sha256(p.encode("utf-16-le" if windows else "utf-8")).hexdigest()[:32]
    return "".join(chr(ord("a") + int(c, 16)) for c in h)


def _same_path(a, b):
    def n(p):
        return p.replace("/", "\\").rstrip("\\").lower()
    return n(a) == n(b)


def ids_in_chrome(ext_dir, user_data=None):
    """Ids under which Chrome profiles have the unpacked extension at
    `ext_dir` loaded (read from each profile's preferences; nothing is
    written). Covers a path Chrome stored with a different case."""
    if user_data is None:
        base = os.environ.get("LOCALAPPDATA")
        if not base:
            return []
        user_data = os.path.join(base, "Google", "Chrome", "User Data")
    found = []
    try:
        profiles = os.listdir(user_data)
    except OSError:
        return []
    for prof in profiles:
        for fn in ("Secure Preferences", "Preferences"):
            try:
                with open(os.path.join(user_data, prof, fn), encoding="utf-8") as f:
                    settings = json.load(f).get("extensions", {}).get("settings", {})
            except (OSError, ValueError, AttributeError):
                continue
            for eid, s in settings.items():
                if isinstance(s, dict) and isinstance(s.get("path"), str) and _same_path(s["path"], ext_dir):
                    found.append(eid)
    return list(dict.fromkeys(found))


def register_path(ext_dir, user_data=None):
    """Register the extension installed at `ext_dir` (update.bat knows the
    folder, not the id): the id Chrome derives from the folder, plus any
    id Chrome's profiles use for it. Returns the ids registered."""
    ids = list(dict.fromkeys([ext_id_for_path(ext_dir)] + ids_in_chrome(ext_dir, user_data)))
    register(*ids)
    return ids


def is_registered(ext_id):
    try:
        with open(os.path.join(_manifest_dir(), HOST_NAME + ".json"), encoding="utf-8") as f:
            return f"chrome-extension://{ext_id}/" in (json.load(f).get("allowed_origins") or [])
    except (OSError, ValueError):
        return False


def register(*ext_ids):
    """Allow the extensions `ext_ids` to start this bridge. Keeps origins
    registered before (several consoles / reinstalls). Returns the
    manifest path, or None when nothing changed."""
    for ext_id in ext_ids:
        if not ext_id or not all(c in "abcdefghijklmnop" for c in ext_id) or len(ext_id) != 32:
            raise ValueError("bad extension id")
    if not ext_ids:
        raise ValueError("no extension id")
    d = _manifest_dir()
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, HOST_NAME + ".json")
    new = [f"chrome-extension://{e}/" for e in ext_ids]
    cmd = host_command()
    try:
        with open(path, encoding="utf-8") as f:
            old = json.load(f)
    except (FileNotFoundError, ValueError):
        old = {}
    origins = list(dict.fromkeys((old.get("allowed_origins") or []) + new))
    man = {"name": HOST_NAME, "description": "YT-VJ LipSync bridge", "path": cmd,
           "type": "stdio", "allowed_origins": origins}
    changed = man != old
    if changed:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(man, f, indent=1)
    if os.name == "nt" and not os.environ.get("YTVJ_NATIVE_DIR"):
        import winreg
        key = winreg.CreateKey(winreg.HKEY_CURRENT_USER, rf"Software\Google\Chrome\NativeMessagingHosts\{HOST_NAME}")
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, path)
        winreg.CloseKey(key)
    return path if changed else None
