"""Windows Firewall for the phone link on a public network (docs/phone-link.md).

Windows treats an unknown network (a university, a venue) as "public" and
blocks connections from other devices to this program there. The VJ may
not want to make the whole network "private"; instead, on request (a
button in the console, then Windows' administrator prompt), two rules are
added that let only the phone link in, only on public networks, and only
from the same subnet:
  - TCP 28780-28781 (the phone link) for this program
  - UDP 5353 (the fixed name, mdns.py) for this program
If Windows had made "block" rules for this program when the first prompt
was answered with "private" only, they are turned off (they would win over
an allow rule) and their names kept, so that taking the permission away
turns them on again. The other ports of the bridge listen on 127.0.0.1
only, so nothing else becomes reachable.

All rules carry the group "YT-VJ LipSync"; nothing else is touched.
"""
import base64
import json
import os
import subprocess
import sys

import tools

GROUP = "YT-VJ LipSync"
DISABLED = "firewall-disabled.txt"     # block rules we turned off
RESULT = "firewall-result.txt"         # what the elevated script said


def program():
    return os.path.abspath(sys.executable)


def _q(s):
    return "'" + str(s).replace("'", "''") + "'"


def status_script():
    return f"""$ErrorActionPreference='SilentlyContinue'
$p = @(Get-NetConnectionProfile | ForEach-Object {{ @{{name=[string]$_.Name; cat=[string]$_.NetworkCategory}} }})
$n = @(Get-NetFirewallRule -Group {_q(GROUP)} | Where-Object {{ [string]$_.Enabled -eq 'True' }}).Count
@{{profiles=$p; ours=$n}} | ConvertTo-Json -Compress -Depth 4
"""


def allow_script(exe, folder):
    return f"""$ErrorActionPreference='Stop'
$exe = {_q(exe)}; $g = {_q(GROUP)}
$dis = Join-Path {_q(folder)} {_q(DISABLED)}; $res = Join-Path {_q(folder)} {_q(RESULT)}
try {{
  Get-NetFirewallRule -Group $g -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -DisplayName 'YT-VJ LipSync phone link (TCP)' -Group $g -Direction Inbound -Action Allow -Program $exe -Protocol TCP -LocalPort 28780-28781 -RemoteAddress LocalSubnet -Profile Public | Out-Null
  New-NetFirewallRule -DisplayName 'YT-VJ LipSync phone link name (UDP 5353)' -Group $g -Direction Inbound -Action Allow -Program $exe -Protocol UDP -LocalPort 5353 -RemoteAddress LocalSubnet -Profile Public | Out-Null
  $b = @(Get-NetFirewallApplicationFilter | Where-Object {{ $_.Program -and ([Environment]::ExpandEnvironmentVariables($_.Program) -ieq $exe) }} | Get-NetFirewallRule | Where-Object {{ [string]$_.Direction -eq 'Inbound' -and [string]$_.Action -eq 'Block' -and [string]$_.Enabled -eq 'True' }})
  $b | Disable-NetFirewallRule
  $names = @($b | ForEach-Object {{ $_.Name }})
  if (Test-Path $dis) {{ $names += @(Get-Content $dis) }}
  $names | Select-Object -Unique | Set-Content -Encoding UTF8 $dis
  Set-Content -Encoding UTF8 $res "ok $($b.Count)"
}} catch {{ Set-Content -Encoding UTF8 $res ("error " + $_.Exception.Message); exit 1 }}
"""


def remove_script(folder):
    return f"""$ErrorActionPreference='Stop'
$g = {_q(GROUP)}
$dis = Join-Path {_q(folder)} {_q(DISABLED)}; $res = Join-Path {_q(folder)} {_q(RESULT)}
try {{
  Get-NetFirewallRule -Group $g -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  if (Test-Path $dis) {{ Get-Content $dis | ForEach-Object {{ Enable-NetFirewallRule -Name $_ -ErrorAction SilentlyContinue }}; Remove-Item $dis }}
  Set-Content -Encoding UTF8 $res 'ok 0'
}} catch {{ Set-Content -Encoding UTF8 $res ("error " + $_.Exception.Message); exit 1 }}
"""


def _encoded(script):
    return base64.b64encode(script.encode("utf-16-le")).decode("ascii")


def _run(args, timeout):
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.run(args, capture_output=True, timeout=timeout, creationflags=flags)


def _powershell(script, timeout=20):
    r = _run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
              "-EncodedCommand", _encoded(script)], timeout)
    return r.returncode, r.stdout.decode("utf-8", "replace"), r.stderr.decode("utf-8", "replace")


def status():
    """{"public": bool, "networks": [...], "allowed": bool} or None
    (not Windows, or PowerShell could not tell)."""
    if os.name != "nt":
        return None
    try:
        code, out, _ = _powershell(status_script())
        d = json.loads(out.strip() or "null")
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if not isinstance(d, dict):
        return None
    profs = d.get("profiles") or []
    if isinstance(profs, dict):
        profs = [profs]
    return {"public": any(p.get("cat") == "Public" for p in profs),
            "networks": [f"{p.get('name', '')} ({p.get('cat', '')})" for p in profs],
            "allowed": int(d.get("ours") or 0) >= 2}


def elevated(script, folder=None, timeout=120):
    """Run `script` as administrator (Windows asks the VJ). (ok, message)."""
    folder = folder or tools.DATA_DIR
    os.makedirs(folder, exist_ok=True)
    res = os.path.join(folder, RESULT)
    try:
        os.remove(res)
    except OSError:
        pass
    outer = ("$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList "
             f"'-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','{_encoded(script)}'; exit $p.ExitCode")
    try:
        code, out, err = _powershell(outer, timeout)
    except (OSError, subprocess.SubprocessError) as e:
        return False, f"{type(e).__name__}: {e}"
    try:
        with open(res, encoding="utf-8-sig") as f:
            said = f.read().strip()
    except OSError:
        said = ""
    if said.startswith("ok"):
        return True, said
    if not said and ("cancel" in err.lower() or "取り消" in err or "キャンセル" in err):
        return False, "管理者の確認が取り消された"
    return False, said[6:] if said.startswith("error") else (err.strip().splitlines() or [f"exit {code}"])[-1]


def allow(folder=None):
    return elevated(allow_script(program(), folder or tools.DATA_DIR), folder)


def remove(folder=None):
    return elevated(remove_script(folder or tools.DATA_DIR), folder)
