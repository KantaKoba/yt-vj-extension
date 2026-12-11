// YT-VJ OUTPUT window: the OBS capture target. Each slot runs a resident
// embed player synced to the console's shared syncData (extrapolated
// position, rate-bend correction, hard seek only past 1s). Audio lives
// here, in the same player as the output video.
const bc = new BroadcastChannel("ytvj");
const $ = s => document.querySelector(s);
const decks = [];
let activeDeck = 0;

// Single-instance: close any other output tabs (stale windows from
// reloads), so updates never accumulate windows.
(async () => {
  try {
    const me = await chrome.tabs.getCurrent();
    const tabs = await chrome.tabs.query({ url: chrome.runtime.getURL("output.html") });
    for (const t of tabs) { if (!me || t.id !== me.id) await chrome.tabs.remove(t.id).catch(() => {}); }
  } catch (e) {}
})();

// Freeze-frame snapshot: on pause, paint the slot's last frame onto a
// canvas, then let the engine pause natively underneath it. The canvas
// hides YouTube's center play button and is pixel-still (no 0.25x creep,
// no keeper seeks, no shimmer). The self-capture stream stays warm while
// any deck is loaded, so a snapshot is a single drawImage (~1 frame)
// instead of a fresh capture setup (~300ms).
const snapVideo = document.createElement("video");
snapVideo.muted = true; snapVideo.playsInline = true;
let snapStream = null, snapStarting = null;
async function ensureSnapStream() {
  if (snapStream) return true;
  if (snapStarting) return snapStarting;
  snapStarting = (async () => {
    try {
      const tab = await chrome.tabs.getCurrent();
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      snapStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId, maxWidth: 2560, maxHeight: 1440, maxFrameRate: 60 } } });
      snapVideo.srcObject = snapStream;
      await snapVideo.play();
      return true;
    } catch (e) { snapStream = null; return false; }
    finally { snapStarting = null; }
  })();
  return snapStarting;
}
function stopSnapStream() {
  if (snapStream) { snapStream.getTracks().forEach(t => t.stop()); snapStream = null; snapVideo.srcObject = null; }
  decks.forEach(d => { d._lastFrameAt = 0; });
}
// The tab-capture stream is only the fallback freeze source now: bridge
// snapshots cover every deck that has one. Capturing this 1440p tab at
// up to 60fps costs GPU/CPU the players need, so it runs only while a
// loaded deck has no bridge frame yet (e.g. the first seconds after load).
function needsTabCapture() { return decks.some(d => d.sync && d.sync.id && !d._snapImg); }
async function snapshot(d) {
  const gen = (d._snapGen = (d._snapGen || 0) + 1);
  try {
    if (!await ensureSnapStream()) return;
    // Wait for the next captured frame so the still is current.
    await new Promise(r => {
      if (snapVideo.requestVideoFrameCallback) snapVideo.requestVideoFrameCallback(() => r());
      else setTimeout(r, 40);
      setTimeout(r, 120);
    });
    if (gen !== d._snapGen) return; // a newer snapshot superseded this one
    const r = d.slot.getBoundingClientRect();
    if (!r.width || !snapVideo.videoWidth) return;
    const sx = snapVideo.videoWidth / innerWidth, sy = snapVideo.videoHeight / innerHeight;
    const c = d.canvas;
    c.width = Math.max(2, Math.round(r.width));
    c.height = Math.max(2, Math.round(r.height));
    c.getContext("2d").drawImage(snapVideo, r.left * sx, r.top * sy, r.width * sx, r.height * sy, 0, 0, c.width, c.height);
    c.style.display = "block";
  } catch (e) { /* snapshot failed: native pause still stops the video */ }
}

// Rolling last-good frame per deck, refreshed while the deck plays
// cleanly. Seek freezes display this instantly (no async capture in the
// critical path, so the buffering-dimmed frame never reaches the screen).
function captureLastFrame(d) {
  if (!snapStream || !snapVideo.videoWidth) return;
  const r = d.slot.getBoundingClientRect();
  if (!r.width) return;
  if (!d.lastCanvas) d.lastCanvas = document.createElement("canvas");
  const sx = snapVideo.videoWidth / innerWidth, sy = snapVideo.videoHeight / innerHeight;
  const c = d.lastCanvas;
  c.width = Math.max(2, Math.round(r.width));
  c.height = Math.max(2, Math.round(r.height));
  c.getContext("2d").drawImage(snapVideo, r.left * sx, r.top * sy, r.width * sx, r.height * sy, 0, 0, c.width, c.height);
  d._lastFrameAt = Date.now();
}
function drawSnapToCanvas(d) {
  if (!d._snapImg) return false;
  ytvjDrawSnap(d.canvas, d._snapImg);
  d.canvas.style.display = "block";
  return true;
}
function showLastFrame(d) {
  // Prefer the bridge's press-moment frame; fall back to the rolling
  // tabCapture frame, then to an async snapshot.
  if (drawSnapToCanvas(d)) return;
  if (!d.lastCanvas || !d._lastFrameAt) { snapshot(d); return; }
  const c = d.canvas;
  c.width = d.lastCanvas.width;
  c.height = d.lastCanvas.height;
  c.getContext("2d").drawImage(d.lastCanvas, 0, 0);
  c.style.display = "block";
}
setInterval(() => {
  if (!needsTabCapture()) { stopSnapStream(); return; }
  ensureSnapStream();
  decks.forEach(d => {
    if (!d.sync || !d.sync.id || d.sync.paused || d._seekFreeze || d._snapImg) return;
    const ds = d.player.domState;
    if (ds && (ds.seeking || ds.readyState < 3)) return; // only capture clean frames
    captureLastFrame(d);
  });
}, 200);

function makeSlot(i) {
  const slot = document.createElement("div");
  slot.className = "slot" + (i === 0 ? " on" : "");
  slot.innerHTML = `<iframe allow="autoplay; encrypted-media" referrerpolicy="strict-origin-when-cross-origin" style="display:none"></iframe><canvas class="freezeFrame" style="display:none"></canvas>`;
  $("#slots").appendChild(slot);
  const d = { i, sync: null, ccOn: false };
  d.slot = slot;
  d.iframe = slot.querySelector("iframe");
  d.canvas = slot.querySelector("canvas");
  d.player = ytvjCreatePlayer(d.iframe, st => { if (d.engine) d.engine.onStateChange(st); });
  d.engine = ytvjCreateEngine({
    player: d.player, getSync: () => d.sync, freeze: false, pauseDelayMs: 180,
    // Audio owner is the console monitor player (the output document
    // has no user activation, so unMute here is unreliable). The
    // output player stays muted.
    applyAudio: () => { d.player.setVolume(0); d.player.mute(); },
    applyCc: sd => { const c = (f, a) => d.player.cmd(f, a); if (sd && sd.ccOn) ytvjCaptionsOn(c); else ytvjCaptionsOffRepeat(c); },
    onSnap: data => ytvjSnapSource(data, img => {
      d._snapImg = ytvjSnapReplace(d._snapImg, img);
      if (d._seekFreeze || (d.sync && d.sync.paused)) drawSnapToCanvas(d);
    }),
    onPauseStart: () => { d._seekFreeze = false; if (!drawSnapToCanvas(d)) snapshot(d); },
    onPlayStart: () => { d._seekFreeze = false; d.canvas.style.display = "none"; },
    // Seek freeze: cover YouTube's seek buffering (black frame + spinner)
    // with the press-moment frame from the bridge, shown synchronously
    // so the darkened buffering frame never reaches the screen.
    onSeekStart: () => {
      if (d.sync && d.sync.paused) return;
      d._seekFreeze = true;
      showLastFrame(d);
      clearTimeout(d._seekFreezeTimer);
      // Safety release only; normal release is seek landing.
      d._seekFreezeTimer = setTimeout(() => { if (d._seekFreeze && !(d.sync && d.sync.paused)) { d._seekFreeze = false; d.canvas.style.display = "none"; } }, 6000);
    },
    onSeekEnd: () => {
      if (d._seekFreeze && !(d.sync && d.sync.paused)) { d._seekFreeze = false; d.canvas.style.display = "none"; }
    }
  });
  decks[i] = d;
  return d;
}
function ensureDeck(i) { while (decks.length <= i) makeSlot(decks.length); return decks[i]; }
function applyFx(d) {
  if (!d.sync) return;
  const fx = d.sync.fx;
  // The freeze canvas shows a capture of the already-composited output,
  // so it must not re-apply filter/transform/blend (double application).
  // Every state message lands here for every deck; write only what
  // changed so unchanged decks cause no style work on the stage.
  const key = JSON.stringify(fx);
  if (key === d._fxKey) return;
  d._fxKey = key;
  d.iframe.style.filter = ytvjFxFilterFull(fx, d.i);
  d.iframe.style.transform = ytvjFxTransform(fx);
  d.slot.style.mixBlendMode = ytvjBlendMode(fx);
  ytvjUpdateChromaFilter(fx, d.i);
}
function applyMix(mixState) {
  const visible = [];
  decks.forEach((d, j) => {
    const eff = ytvjEffOpacity(mixState, j);
    d.slot.style.opacity = eff;
    d.slot.style.visibility = eff < 0.01 ? "hidden" : "visible";
    d.slot.style.zIndex = j + 1;
    if (eff > 0.02) visible.push("D" + (j + 1));
  });
  $("#stageLabel").textContent = "[ " + (visible.join("+") || "—") + " ]";
}

function applyState(s) {
  $("#stageBlackout").style.opacity = s.blackout ? "1" : "0";
  $("#stageFallback").style.display = s.fallback ? "grid" : "none";
  $("#stage").classList.toggle("crop", !!s.crop);
  $("#stageLabel").style.display = s.showLabel ? "block" : "none";
  (s.decks || []).forEach((sd, i) => {
    try {
      const d = ensureDeck(i);
      const prevId = d.sync ? d.sync.id : null;
      d.sync = sd.sync;
      if (d.sync && d.sync.id) {
        $("#waitMsg").style.display = "none";
        d.iframe.style.display = "block";
        if (prevId !== d.sync.id) {
          d._seekFreeze = false; d.canvas.style.display = "none";
          // The previous video's frame must not cover this one.
          d._snapImg = ytvjSnapReplace(d._snapImg, null);
          d.engine.load(d.sync.id, ytvjExpected(d.sync, Date.now()));
        }
        if (needsTabCapture()) ensureSnapStream(); // fallback freeze source until a bridge frame arrives
        if (d.sync.ccOn !== d.ccOn) { d.ccOn = d.sync.ccOn; d.engine.applyCc(); }
        applyFx(d);
        d.engine.syncNow();
      } else if (prevId) {
        d.player.stopVideo();
        d.iframe.style.display = "none";
        d.canvas.style.display = "none";
        d._snapImg = ytvjSnapReplace(d._snapImg, null);
      }
    } catch (e) { /* one deck's error must never black out the whole output */ }
  });
  if (typeof s.activeDeck === "number") activeDeck = s.activeDeck;
  if (!needsTabCapture()) stopSnapStream();
  applyMix(s.mix || { ch: decks.map((_, j) => (j === activeDeck ? 1 : 0)), assign: decks.map(() => "T"), xf: 0.5 });
}

bc.onmessage = e => {
  const m = e.data || {};
  if (m.t === "hello") { bc.postMessage({ t: "ready" }); return; }
  if (m.t === "gesture") { if (needsTabCapture()) ensureSnapStream(); return; }
  if (m.t === "state") applyState(m);
  if (m.t === "reloadAll") decks.forEach(d => { if (d.sync && d.sync.id) d.engine.reload(); });
  if (m.t === "reloadDeck" && decks[m.deck]) decks[m.deck].engine.reload();
};

// Report player state (for the console's output status dot) and duration.
setInterval(() => {
  decks.forEach(d => {
    if (d.sync && d.sync.id) bc.postMessage({ t: "pos", deck: d.i, playerState: d.player.playerState, duration: d.player.duration });
  });
}, 500);

$("#fsBtn").onclick = () => {
  // Window-level fullscreen: no minimize/close buttons, no window frame.
  chrome.windows.getCurrent(w => {
    chrome.windows.update(w.id, { state: w.state === "fullscreen" ? "maximized" : "fullscreen" });
  });
};
$("#stage").addEventListener("dblclick", () => $("#fsBtn").click());
// Any click in this window is a user gesture: re-apply audio so Chrome's
// autoplay-with-sound policy lets the output sound through.
document.addEventListener("pointerdown", () => decks.forEach(d => { if (d.sync && d.sync.id) d.engine.syncNow(); }));

bc.postMessage({ t: "ready" });
