# YT-VJ BPM Sync

YouTube VJ console Chrome extension (4 decks, BPM sync, Resolume-style mixer).

## Update

Run `update.bat` (with `update-extension.ps1` next to it). It downloads
`yt-vj-bpm-sync-extension.zip` from this repo, extracts it to
`%USERPROFILE%\yt-vj-extension`, and the open console reloads itself.

First time only: load the unpacked extension from
`%USERPROFILE%\yt-vj-extension\extension` via chrome://extensions
(developer mode).

`version.txt` holds the latest released version; the console polls it
to show an update badge.

## Development

The extension source is inside `yt-vj-bpm-sync-extension.zip`
(unzip to get `extension/`). Automated tests live in `tests/`
(Playwright + mock embed; `cd tests && npm install && npx playwright
install chromium && node ext-test.mjs`).

`CLAUDE_CODE_BRIEF.md` is a handoff brief for exploring faster
post-skip display; it documents the architecture, latency chain,
open questions, and constraints.
