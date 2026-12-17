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

// Freeze frame: on seek and pause, the slot shows the bridge's
// press-moment frame (ImageBitmap) on a canvas, so YouTube's buffering
// frame and center play button never reach the screen. There is no
// capture fallback: tabCapture cannot target extension pages.
function drawSnapToCanvas(d) {
  if (!d._snapImg) return false;
  ytvjDrawSnap(d.canvas, d._snapImg);
  d.canvas.style.display = "block";
  return true;
}

function makeSlot(i) {
  const slot = document.createElement("div");
  slot.className = "slot" + (i === 0 ? " on" : "");
  slot.innerHTML = `<iframe allow="autoplay; encrypted-media" referrerpolicy="strict-origin-when-cross-origin" style="display:none"></iframe><canvas class="freezeFrame" style="display:none"></canvas>`;
  $("#slots").appendChild(slot);
  const d = { i, sync: null, ccOn: false, meter: ytvjDriftMeter() };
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
    onPauseStart: () => { d._seekFreeze = false; drawSnapToCanvas(d); },
    onPlayStart: () => { d._seekFreeze = false; d.canvas.style.display = "none"; },
    // Seek freeze: cover YouTube's seek buffering (black frame + spinner)
    // with the press-moment frame from the bridge, shown synchronously
    // so the darkened buffering frame never reaches the screen.
    onSeekStart: () => {
      if (d.sync && d.sync.paused) return;
      d._seekFreeze = true;
      drawSnapToCanvas(d);
      clearTimeout(d._seekFreezeTimer);
      // Safety release only; normal release is seek landing.
      d._seekFreezeTimer = setTimeout(() => { if (d._seekFreeze && !(d.sync && d.sync.paused)) { d._seekFreeze = false; d.canvas.style.display = "none"; } }, 6000);
    },
    onSeekEnd: () => {
      if (d._seekFreeze && !(d.sync && d.sync.paused)) { d._seekFreeze = false; d.canvas.style.display = "none"; }
    },
    onDomState: ds => d.meter.sample(ds, d.sync)
  });
  decks[i] = d;
  return d;
}
function ensureDeck(i) { while (decks.length <= i) makeSlot(decks.length); return decks[i]; }
function applyFx(d) {
  if (!d.sync) return;
  const fx = d.sync.fx;
  // Every state message lands here for every deck; write only what
  // changed so unchanged decks cause no style work on the stage.
  const key = JSON.stringify(fx);
  if (key === d._fxKey) return;
  d._fxKey = key;
  d.iframe.style.filter = ytvjFxFilterFull(fx, d.i);
  d.iframe.style.transform = ytvjFxTransform(fx);
  // The freeze frame is the bridge's raw video frame: it gets the same
  // FX as the player (the blend is on the slot, around both)
  d.canvas.style.filter = d.iframe.style.filter;
  d.canvas.style.transform = d.iframe.style.transform;
  d.slot.style.mixBlendMode = ytvjBlendMode(fx);
  ytvjUpdateChromaFilter(fx, d.i);
}
function applyMix(mixState) {
  decks.forEach((d, j) => {
    const eff = ytvjEffOpacity(mixState, j);
    d.slot.style.opacity = eff;
    d.slot.style.visibility = eff < 0.01 ? "hidden" : "visible";
    d.slot.style.zIndex = j + 1;
  });
}

function applyState(s) {
  $("#stageBlackout").style.opacity = s.blackout ? "1" : "0";
  $("#stage").classList.toggle("crop", !!s.crop);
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
  applyMix(s.mix || { ch: decks.map((_, j) => (j === activeDeck ? 1 : 0)), bypass: decks.map(() => false), solo: -1 });
}

bc.onmessage = e => {
  const m = e.data || {};
  if (m.t === "hello") { bc.postMessage({ t: "ready" }); return; }
  if (m.t === "state") applyState(m);
  if (m.t === "reloadAll") decks.forEach(d => { if (d.sync && d.sync.id) d.engine.reload(); });
  if (m.t === "reloadDeck" && decks[m.deck]) decks[m.deck].engine.reload();
  if (m.t === "measure") rafMeter.set(!!m.on);
};
const rafMeter = ytvjRafMeter();

// Report player state (for the console's output status dot) and duration.
setInterval(() => {
  decks.forEach(d => {
    if (d.sync && d.sync.id) bc.postMessage({ t: "pos", deck: d.i, playerState: ytvjLiveState(d.player), duration: d.player.duration,
      meas: rafMeter.on ? d.meter.read() : undefined });
  });
  if (rafMeter.on) bc.postMessage({ t: "perf", raf: rafMeter.read() });
}, 500);

$("#fsBtn").onclick = () => {
  // Window-level fullscreen: no minimize/close buttons, no window frame.
  chrome.windows.getCurrent(w => {
    chrome.windows.update(w.id, { state: w.state === "fullscreen" ? "maximized" : "fullscreen" });
  });
};
$("#stage").addEventListener("dblclick", () => $("#fsBtn").click());
// The button must not appear in the OBS capture: hide it while the
// window is full screen. That is window-level full screen (not the
// Fullscreen API), so CSS :fullscreen does not apply; ask the window.
function updateFsBtn() {
  chrome.windows.getCurrent(w => { $("#fsBtn").style.display = w && w.state === "fullscreen" ? "none" : ""; });
}
window.addEventListener("resize", updateFsBtn);
updateFsBtn();
// Any click in this window is a user gesture: re-apply audio so Chrome's
// autoplay-with-sound policy lets the output sound through.
document.addEventListener("pointerdown", () => decks.forEach(d => { if (d.sync && d.sync.id) d.engine.syncNow(); }));

bc.postMessage({ t: "ready" });
