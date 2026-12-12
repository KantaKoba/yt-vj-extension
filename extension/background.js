// One click: launch the app windows (chromeless, app-style).
// Console window first; the console itself opens the output window.
async function openConsole() {
  const consoleUrl = chrome.runtime.getURL("console.html");
  const tabs = await chrome.tabs.query({ url: consoleUrl });
  if (tabs.length && tabs[0].windowId != null) {
    // Single-instance: focus the first console, close any duplicates
    // (stale windows left behind by reloads must not accumulate).
    for (const extra of tabs.slice(1)) { try { await chrome.tabs.remove(extra.id); } catch (e) {} }
    await chrome.windows.update(tabs[0].windowId, { focused: true });
    await chrome.tabs.update(tabs[0].id, { active: true }).catch(() => {});
    return;
  }
  // Console opens maximized on the primary display (1920x1080): decks fit in one row.
  await chrome.windows.create({ url: consoleUrl, type: "popup", state: "maximized" });
}
chrome.action.onClicked.addListener(openConsole);

// After a self-reload (update flow), reopen the console automatically.
// The delay lets the old console tab finish closing, so the tab query in
// openConsole does not mistake the dying tab for a live one.
async function maybeReopenConsole() {
  const s = await chrome.storage.local.get("reopenConsole");
  if (s.reopenConsole) {
    await chrome.storage.local.remove("reopenConsole");
    setTimeout(openConsole, 800);
  }
}
maybeReopenConsole();
chrome.runtime.onInstalled.addListener(maybeReopenConsole);

// ---- Search window (docs/search-window-spec.md) -------------------------
// Ordinary youtube.com in one popup window beside the console. Its tab
// opens muted (no preview sound reaches the venue) and gets the "send to
// deck" bar injected; no other YouTube tab is touched.
const SEARCH_URL = "https://www.youtube.com/";
async function getSearchWin() { return (await chrome.storage.session.get("searchWin")).searchWin || null; }
async function openSearch(consoleBounds) {
  const cur = await getSearchWin();
  if (cur) {
    try {
      await chrome.windows.get(cur.winId);
      await chrome.windows.update(cur.winId, { focused: true, state: "normal" });
      return { ok: true, reused: true };
    } catch (e) { /* closed while the worker slept: open a new one */ }
  }
  // Place it on the console's display, at its right edge, unless the
  // user has moved or resized it before.
  const saved = (await chrome.storage.local.get("searchBounds")).searchBounds;
  let b = saved;
  if (!b && consoleBounds) {
    const width = Math.max(480, Math.min(720, Math.round(consoleBounds.width * 0.36)));
    b = { left: consoleBounds.left + consoleBounds.width - width, top: consoleBounds.top, width, height: consoleBounds.height };
  }
  // Keep it on a real screen: clamp to the work area of the display the
  // console is on (a saved position can be stale after a display change),
  // and if Chrome still refuses the bounds, let it place the window.
  if (b) b = await clampToDisplay(b, consoleBounds);
  // Open blank, mute, then load YouTube: no sound can play before the
  // mute is in place.
  let win;
  try { win = await chrome.windows.create(Object.assign({ url: "about:blank", type: "popup", focused: true }, b || {})); }
  catch (e) { win = await chrome.windows.create({ url: "about:blank", type: "popup", focused: true }); }
  const tabId = win.tabs && win.tabs[0] && win.tabs[0].id;
  await chrome.storage.session.set({ searchWin: { winId: win.id, tabId } });
  if (tabId != null) {
    await chrome.tabs.update(tabId, { muted: true }).catch(() => {});
    await chrome.tabs.update(tabId, { url: SEARCH_URL });
  }
  return { ok: true, reused: false };
}
async function clampToDisplay(b, consoleBounds) {
  try {
    const ds = await chrome.system.display.getInfo();
    const ref = consoleBounds || b;
    const cx = ref.left + ref.width / 2, cy = ref.top + ref.height / 2;
    const d = ds.find(x => cx >= x.bounds.left && cx < x.bounds.left + x.bounds.width && cy >= x.bounds.top && cy < x.bounds.top + x.bounds.height) || ds.find(x => x.isPrimary) || ds[0];
    if (!d) return b;
    const wa = d.workArea;
    const width = Math.min(b.width, wa.width), height = Math.min(b.height, wa.height);
    const left = Math.min(Math.max(b.left, wa.left), wa.left + wa.width - width);
    const top = Math.min(Math.max(b.top, wa.top), wa.top + wa.height - height);
    return { left, top, width, height };
  } catch (e) { return b; }
}
async function injectSearchBridge(tabId) {
  try { await chrome.scripting.executeScript({ target: { tabId }, files: ["search-bridge.js"] }); } catch (e) { /* page not ready or not YouTube */ }
}
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== "complete" || !tab.url || !tab.url.startsWith(SEARCH_URL)) return;
  const sw = await getSearchWin();
  if (sw && tab.windowId === sw.winId) injectSearchBridge(tabId);
});
chrome.windows.onRemoved.addListener(async (winId) => {
  const sw = await getSearchWin();
  if (sw && sw.winId === winId) await chrome.storage.session.remove("searchWin");
});
chrome.windows.onBoundsChanged.addListener(async (win) => {
  const sw = await getSearchWin();
  if (sw && sw.winId === win.id && win.state === "normal") {
    await chrome.storage.local.set({ searchBounds: { left: win.left, top: win.top, width: win.width, height: win.height } });
  }
});
chrome.runtime.onMessage.addListener((m, sender, sendResponse) => {
  if (!m || typeof m.t !== "string") return false;
  if (m.t === "ytvjOpenSearch") { openSearch(m.bounds).then(sendResponse, e => sendResponse({ ok: false, err: String(e) })); return true; }
  // Mute state of the search tab itself (the bar's speaker button).
  if (m.t === "ytvjSearchMute" && sender.tab) {
    const set = typeof m.muted === "boolean" ? chrome.tabs.update(sender.tab.id, { muted: m.muted }) : chrome.tabs.get(sender.tab.id);
    set.then(t => sendResponse({ muted: !!(t && t.mutedInfo && t.mutedInfo.muted) }), () => sendResponse({ muted: null }));
    return true;
  }
  return false; // ytvjSearchLoad is answered by the console
});
