// Search window bridge (docs/search-window-spec.md). Injected by the
// background worker only into the YouTube tab of the console's search
// window; never registered as a content script, so ordinary YouTube tabs
// are untouched. It reads nothing but link hrefs (the video id) and adds
// its own buttons in a shadow root; YouTube's elements are not modified.
(() => {
  if (window.__ytvjSearchBridge) return;
  window.__ytvjSearchBridge = true;

  const ID = /^[\w-]{11}$/;
  function vidOf(href) {
    try {
      const u = new URL(href, location.href);
      if (u.hostname !== "www.youtube.com" && u.hostname !== "m.youtube.com") return null;
      if (u.pathname === "/watch") { const v = u.searchParams.get("v"); return v && ID.test(v) ? v : null; }
      const m = u.pathname.match(/^\/shorts\/([\w-]{11})/);
      return m ? m[1] : null;
    } catch (e) { return null; }
  }

  const host = document.createElement("div");
  host.id = "ytvj-search-bridge";
  host.style.cssText = "all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647";
  const root = host.attachShadow({ mode: "open" });
  const decks = [1, 2, 3, 4].map(n => `<button data-deck="${n - 1}">D${n}</button>`).join("") + `<button data-pool title="プール（曲の特定用）に追加">＋POOL</button>`;
  root.innerHTML = `<style>
    :host{all:initial}
    .bar{position:fixed;display:flex;gap:4px;align-items:center;padding:4px;background:rgba(10,10,12,.92);border:1px solid #3a3a44;border-top:2px solid #c8ff00;font:700 12px/1 ui-monospace,Consolas,monospace;color:#ecece6;box-shadow:0 2px 10px rgba(0,0,0,.5)}
    .bar[hidden]{display:none}
    button{all:unset;cursor:pointer;padding:6px 9px;border:1px solid #3a3a44;background:#000;color:#ecece6;font:700 12px/1 ui-monospace,Consolas,monospace}
    button:hover{border-color:#c8ff00;color:#c8ff00}
    .lbl{padding:0 6px;color:#8b8b95;letter-spacing:.12em;white-space:nowrap}
    .lbl b{color:#c8ff00;font-weight:700}
    .msg{padding:0 6px;color:#c8ff00;white-space:nowrap}
    .msg.err{color:#ff3355}
    .mute.on{border-color:#ff3355;color:#ff3355}
  </style>
  <div class="bar dock"><span class="lbl">YT<b>·</b>VJ</span><span class="cur" hidden><span class="lbl">この動画 →</span>${decks}</span><button class="mute" title="この検索ウィンドウの音（本番中は消しておく）">🔇 音なし</button><span class="msg"></span></div>
  <div class="bar hov" hidden><span class="lbl">→</span>${decks}<span class="msg"></span></div>`;
  (document.body || document.documentElement).appendChild(host);
  const dock = root.querySelector(".dock"), cur = root.querySelector(".cur"), hov = root.querySelector(".hov"), muteBtn = root.querySelector(".mute");
  dock.style.cssText = "right:12px;top:64px";

  // Send a video to a console deck and show the outcome on the bar.
  // Add a video to the pool (the console relays it to the bridge).
  async function addPool(id, bar) {
    const msg = bar.querySelector(".msg");
    let ok = false;
    try { const r = await chrome.runtime.sendMessage({ t: "ytvjSearchPool", id }); ok = !!(r && r.ok); msg.textContent = ok ? "✓ POOL" : (r && r.err === "bridge" ? "ブリッジ未接続" : "コンソールが開いていません"); }
    catch (e) { msg.textContent = "コンソールが開いていません"; }
    msg.classList.toggle("err", !ok);
    clearTimeout(bar._msgT);
    bar._msgT = setTimeout(() => { msg.textContent = ""; }, 1800);
  }
  async function send(deck, id, bar) {
    const msg = bar.querySelector(".msg");
    let ok = false, text;
    try {
      const r = await chrome.runtime.sendMessage({ t: "ytvjSearchLoad", deck, id });
      ok = !!(r && r.ok);
      text = ok ? `✓ D${deck + 1}` : "コンソールが開いていません";
    } catch (e) {
      text = /invalidated/i.test(String(e)) ? "拡張が更新されました。検索を開き直してね" : "コンソールが開いていません";
    }
    msg.textContent = text;
    msg.classList.toggle("err", !ok);
    clearTimeout(bar._msgT);
    bar._msgT = setTimeout(() => { msg.textContent = ""; }, 1800);
  }

  // Watch / Shorts page: the dock offers the video being shown.
  let curId = null;
  function syncCur() {
    const id = vidOf(location.href);
    if (id === curId) return;
    curId = id;
    cur.hidden = !id;
  }
  cur.addEventListener("click", e => {
    const b = e.target.closest("button[data-deck], button[data-pool]");
    if (!b || !curId) return;
    if (b.hasAttribute("data-pool")) addPool(curId, dock); else send(+b.dataset.deck, curId, dock);
  });
  window.addEventListener("yt-navigate-finish", syncCur);
  setInterval(syncCur, 500);
  syncCur();

  // Thumbnails: one shared bar follows the pointer onto any video link
  // that looks like a thumbnail (has an image or is at least 120x60).
  let hovId = null, hideT = null, overHov = false;
  function showHov(a, id) {
    const r = (a.querySelector("img") || a).getBoundingClientRect();
    if (r.width < 120 || r.height < 60) return;
    hovId = id;
    hov.hidden = false;
    hov.style.left = Math.max(4, r.left + 6) + "px";
    hov.style.top = Math.max(4, r.top + 6) + "px";
    clearTimeout(hideT);
  }
  function hideHovSoon() { clearTimeout(hideT); hideT = setTimeout(() => { if (!overHov) hov.hidden = true; }, 300); }
  document.addEventListener("mouseover", e => {
    const a = e.target && e.target.closest && e.target.closest('a[href*="/watch?v="], a[href*="/shorts/"]');
    const id = a && vidOf(a.href);
    if (id) showHov(a, id); else hideHovSoon();
  }, { capture: true, passive: true });
  hov.addEventListener("mouseenter", () => { overHov = true; clearTimeout(hideT); });
  hov.addEventListener("mouseleave", () => { overHov = false; hideHovSoon(); });
  hov.addEventListener("click", e => {
    const b = e.target.closest("button[data-deck], button[data-pool]");
    if (!b || !hovId) return;
    e.preventDefault(); e.stopPropagation();
    if (b.hasAttribute("data-pool")) addPool(hovId, hov); else send(+b.dataset.deck, hovId, hov);
  });
  window.addEventListener("scroll", () => { if (!overHov) hov.hidden = true; }, { passive: true });

  // Sound of this tab (opens muted).
  function showMute(m) {
    if (m == null) return;
    muteBtn.textContent = m ? "🔇 音なし" : "🔊 音あり";
    muteBtn.classList.toggle("on", !m);
    muteBtn.dataset.muted = m ? "1" : "0";
  }
  muteBtn.addEventListener("click", async () => {
    try { const r = await chrome.runtime.sendMessage({ t: "ytvjSearchMute", muted: muteBtn.dataset.muted !== "1" }); showMute(r && r.muted); } catch (e) {}
  });
  chrome.runtime.sendMessage({ t: "ytvjSearchMute" }).then(r => showMute(r && r.muted), () => {});
})();
