// YT-VJ BPM Sync content script: runs on youtube.com watch pages.
// Controls the native <video> element, so there is no embed and no error 153.
(() => {
  if (window.__ytvjInjected) return;
  window.__ytvjInjected = true;

  const state = {
    targetBpm: 174,
    sourceBpm: 140,
    syncOn: true,
    cues: {},
    loop: null, // {start, beats}
    blackout: false,
    fallback: false,
    ccOn: false
  };

  const videoId = () => new URLSearchParams(location.search).get("v") || location.pathname.split("/").pop();
  const video = () => document.querySelector("video.html5-main-video") || document.querySelector("video");

  // VJ clean output: hide hover title bar; captions follow the console toggle.
  function cleanPlayerUI() {
    if (!document.getElementById("ytvj-clean-style")) {
      const st = document.createElement("style");
      st.id = "ytvj-clean-style";
      st.textContent = ".ytp-chrome-top,.ytp-gradient-top,.ytp-title,.ytp-cards-teaser,.ytp-large-play-button,.ytp-bezel,.ytp-bezel-text-wrapper{display:none!important}" +
        "@font-face{font-family:'DotGothic16';src:url('" + chrome.runtime.getURL("fonts/DotGothic16.ttf") + "') format('truetype')}" +
        "@font-face{font-family:'Orbitron';src:url('" + chrome.runtime.getURL("fonts/Orbitron-800.ttf") + "') format('truetype');font-weight:800}";
      document.head.appendChild(st);
    }
    const cc = document.querySelector(".ytp-subtitles-button");
    if (cc) {
      const on = cc.getAttribute("aria-pressed") === "true";
      if (on && !state.ccOn) cc.click();
      if (!on && state.ccOn) cc.click();
    }
  }
  setInterval(cleanPlayerUI, 2000);
  const rate = () => (state.sourceBpm > 0 && state.targetBpm > 0) ? state.targetBpm / state.sourceBpm : 1;
  const clampRate = r => Math.min(4, Math.max(0.1, r));

  function baseRate() { return state.rateOverride != null ? clampRate(state.rateOverride) : (state.syncOn ? clampRate(rate()) : 1); }
  // Small-skip catch-up (modeled on youtube-vj's approach): instead of a
  // hard seek (which stalls on buffering), temporarily bend the playback
  // rate so the position glides to the target. No visible jump.
  function catchUpRate(v) {
    const cu = state.catchUp; if (!cu) return null;
    const base = baseRate();
    const expected = cu.target0 + (performance.now() - cu.t0) / 1000 * base;
    const diff = expected - v.currentTime;
    if (Math.abs(diff) < 0.015 || v.paused) { state.catchUp = null; return base; }
    const factor = Math.max(0.3, Math.min(2.2, 1 + diff * 2.2));
    return Math.max(0.25, Math.min(2.5, base * factor));
  }
  function applyRate() {
    const v = video(); if (!v) return;
    const r = catchUpRate(v) ?? baseRate();
    if (Math.abs(v.playbackRate - r) > 0.0005) { v.preservesPitch = true; v.playbackRate = r; }
    const el = document.getElementById("ytvj-rate");
    if (el) el.textContent = r.toFixed(4) + "x";
  }

  function savePerVideo() {
    const id = videoId(); if (!id) return;
    chrome.storage.local.set({ ["v_" + id]: { sourceBpm: state.sourceBpm, cues: state.cues } });
  }
  function loadPerVideo() {
    const id = videoId(); if (!id) return;
    chrome.storage.local.get(["v_" + id, "targetBpm"], out => {
      if (out.targetBpm) state.targetBpm = out.targetBpm;
      const saved = out["v_" + id];
      if (saved) { state.sourceBpm = saved.sourceBpm || state.sourceBpm; state.cues = saved.cues || {}; }
      syncInputs(); applyRate();
    });
  }

  function overlay(id, text) {
    let o = document.getElementById(id);
    if (!o) {
      o = document.createElement("div"); o.id = id; o.textContent = text;
      o.style.cssText = "position:absolute;inset:0;background:#000;color:#777;display:none;place-items:center;z-index:60;font-size:24px;transition:opacity .5s";
      const player = document.getElementById("movie_player");
      if (player) { player.style.position = "relative"; player.appendChild(o); }
    }
    return o;
  }
  function setOverlay(id, on) { const o = overlay(id, id === "ytvj-blackout" ? "" : "STANDBY"); o.style.display = on ? "grid" : "none"; }

  function buildPanel() {
    if (document.getElementById("ytvj-panel")) return;
    const p = document.createElement("div");
    p.id = "ytvj-panel";
    p.style.cssText = "position:fixed;top:70px;right:16px;width:300px;background:#0a0a0a;color:#f5f5f5;border:2px solid #c8ff00;border-radius:8px;padding:12px;z-index:99999;font-family:'DotGothic16',system-ui,sans-serif;font-size:14px;box-shadow:0 4px 24px rgba(0,0,0,.7)";
    p.innerHTML = `
      <div id="ytvj-head" style="cursor:move;font-weight:800;margin-bottom:6px;color:#c8ff00">YT-VJ BPM Sync <button id="ytvj-min" style="float:right;background:#c8ff00;color:#000;border:0;border-radius:4px;padding:2px 10px">−</button></div>
      <div id="ytvj-body">
      <div>Target BPM <input id="ytvj-target" type="number" step="0.1" style="width:70px"> <button id="ytvj-tap">TAP</button></div>
      <div>Source BPM <input id="ytvj-source" type="number" step="0.1" style="width:70px"> <button data-x="0.5">x0.5</button><button data-x="2">x2</button></div>
      <div>Rate <span id="ytvj-rate" style="color:#8ef;font-size:18px">-</span> <label><input id="ytvj-sync" type="checkbox" checked> SYNC</label></div>
      <div>Nudge <button data-n="-100">-100</button><button data-n="-10">-10</button><button data-n="10">+10</button><button data-n="100">+100</button>ms <button id="ytvj-bar">小節頭へ</button></div>
      <div>Loop <button data-loop="4">4拍</button><button data-loop="8">8拍</button><button data-loop="16">16拍</button><button id="ytvj-loopoff">OFF</button></div>
      <div><button id="ytvj-black">BLACKOUT</button> <button id="ytvj-fall">FALLBACK</button> <button id="ytvj-deckb">Deck Bを開く</button></div>
      <div id="ytvj-status" style="color:#9c9"></div>
      </div>`;
    document.body.appendChild(p);

    const $ = s => p.querySelector(s);
    $("#ytvj-target").addEventListener("input", e => {
      state.targetBpm = parseFloat(e.target.value) || state.targetBpm;
      chrome.storage.local.set({ targetBpm: state.targetBpm }); applyRate();
    });
    $("#ytvj-source").addEventListener("input", e => {
      state.sourceBpm = parseFloat(e.target.value) || state.sourceBpm; savePerVideo(); applyRate();
    });
    $("#ytvj-sync").addEventListener("change", e => { state.syncOn = e.target.checked; applyRate(); });
    let taps = [];
    $("#ytvj-tap").onclick = () => {
      const now = performance.now(); taps = taps.filter(t => now - t < 3000); taps.push(now);
      if (taps.length > 1) {
        state.targetBpm = Math.round((60000 / ((taps[taps.length-1]-taps[0])/(taps.length-1))) * 10) / 10;
        chrome.storage.local.set({ targetBpm: state.targetBpm }); syncInputs(); applyRate();
      }
    };
    p.querySelectorAll("[data-x]").forEach(b => b.onclick = () => { state.sourceBpm = Math.round(state.sourceBpm * parseFloat(b.dataset.x) * 10) / 10; savePerVideo(); syncInputs(); applyRate(); });
    p.querySelectorAll("[data-n]").forEach(b => b.onclick = () => { const v = video(); if (v) v.currentTime += parseInt(b.dataset.n) / 1000; });
    $("#ytvj-bar").onclick = () => { const v = video(); if (!v || !(state.sourceBpm > 0)) return; const bar = 240 / state.sourceBpm; v.currentTime = Math.max(0, Math.floor(v.currentTime / bar) * bar); };
    p.querySelectorAll("[data-loop]").forEach(b => b.onclick = () => { const v = video(); if (v) state.loop = { start: v.currentTime, beats: parseInt(b.dataset.loop) }; });
    $("#ytvj-loopoff").onclick = () => { state.loop = null; };
    $("#ytvj-black").onclick = () => { state.blackout = !state.blackout; setOverlay("ytvj-blackout", state.blackout); };
    $("#ytvj-fall").onclick = () => { state.fallback = !state.fallback; setOverlay("ytvj-fallback", state.fallback); };
    $("#ytvj-deckb").onclick = () => window.open("https://www.youtube.com/", "_blank");
    $("#ytvj-min").onclick = () => { const b = $("#ytvj-body"); b.style.display = b.style.display === "none" ? "block" : "none"; };

    // drag
    let drag = null;
    $("#ytvj-head").addEventListener("mousedown", e => { drag = { x: e.clientX - p.offsetLeft, y: e.clientY - p.offsetTop }; });
    document.addEventListener("mousemove", e => { if (drag) { p.style.left = (e.clientX - drag.x) + "px"; p.style.top = (e.clientY - drag.y) + "px"; p.style.right = "auto"; } });
    document.addEventListener("mouseup", () => { drag = null; });
    syncInputs();
  }

  function syncInputs() {
    const t = document.getElementById("ytvj-target"), s = document.getElementById("ytvj-source");
    if (t) t.value = state.targetBpm;
    if (s) s.value = state.sourceBpm;
  }

  function tick() {
    const v = video();
    if (v) {
      applyRate();
      if (state.loop && state.sourceBpm > 0) {
        const len = state.loop.beats * 60 / state.sourceBpm;
        if (v.currentTime >= state.loop.start + len) v.currentTime = state.loop.start;
      }
      const st = document.getElementById("ytvj-status");
      if (st) st.textContent = "video検出OK / " + (videoId() || "");
    }
  }

  // Console control channel: the console window drives this tab as a deck.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== "ytvj-control") return;
    const v = video();
    const reply = () => sendResponse({
      ok: !!v,
      title: document.title.replace(/ - YouTube$/, ""),
      videoId: videoId(),
      url: location.href,
      currentTime: v ? v.currentTime : 0,
      duration: v && isFinite(v.duration) ? v.duration : 0,
      volume: v ? Math.round(v.volume * 100) : 100,
      muted: v ? v.muted : false,
      playbackRate: v ? v.playbackRate : 1,
      paused: v ? v.paused : true,
      sourceBpm: state.sourceBpm,
      targetBpm: state.targetBpm
    });
    if (msg.action === "getState") { reply(); return true; }
    if (!v) { reply(); return true; }
    if (msg.action === "setSourceBpm") { state.sourceBpm = msg.value; savePerVideo(); syncInputs(); applyRate(); }
    if (msg.action === "setTargetBpm") { state.targetBpm = msg.value; chrome.storage.local.set({ targetBpm: state.targetBpm }); syncInputs(); applyRate(); }
    if (msg.action === "nudge") {
      const delta = msg.ms / 1000;
      if (!v.paused && Math.abs(delta) <= 1.0) {
        // Glide to the target with rate bending (no seek stall).
        const base = baseRate();
        const now = performance.now();
        const curTarget = state.catchUp ? state.catchUp.target0 + (now - state.catchUp.t0) / 1000 * base : v.currentTime;
        state.catchUp = { target0: curTarget + delta, t0: now };
        applyRate();
      } else {
        state.catchUp = null;
        v.currentTime += delta;
      }
    }
    if (msg.action === "navigate") {
      // SPA navigation: a synthetic anchor click lets YouTube's router
      // swap the video without a full page reload (player stays resident).
      const a = document.createElement("a");
      a.href = msg.url;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    if (msg.action === "bar") { const bar = 240 / state.sourceBpm; v.currentTime = Math.max(0, Math.floor(v.currentTime / bar) * bar); }
    if (msg.action === "loop") state.loop = msg.beats ? { start: v.currentTime, beats: msg.beats } : null;
    if (msg.action === "setRate") { state.rateOverride = msg.value; applyRate(); }
    if (msg.action === "play") { const p = v.play(); if (p && p.catch) p.catch(() => { v.muted = true; v.play().then(() => { if (!state.muted) v.muted = false; }).catch(() => {}); }); }
    if (msg.action === "pause") v.pause();
    if (msg.action === "seek") { state.catchUp = null; v.currentTime = msg.time; }
    if (msg.action === "setVolume") { v.volume = Math.min(1, Math.max(0, msg.value / 100)); if (msg.value > 0) v.muted = false; }
    if (msg.action === "setMuted") v.muted = !!msg.value;
    if (msg.action === "setCaptions") { state.ccOn = !!msg.value; cleanPlayerUI(); }
    reply();
    return true;
  });

  chrome.storage.onChanged.addListener(changes => {
    if (changes.targetBpm && changes.targetBpm.newValue !== state.targetBpm) {
      state.targetBpm = changes.targetBpm.newValue; syncInputs(); applyRate();
    }
  });
  document.addEventListener("yt-navigate-finish", () => { buildPanel(); loadPerVideo(); });
  new MutationObserver(() => { if (video()) buildPanel(); }).observe(document.documentElement, { childList: true, subtree: true });
  buildPanel(); loadPerVideo();
  setInterval(tick, 500);
  setInterval(() => { if (state.catchUp) applyRate(); }, 100);
})();
