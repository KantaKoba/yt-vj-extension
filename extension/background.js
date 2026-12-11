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
