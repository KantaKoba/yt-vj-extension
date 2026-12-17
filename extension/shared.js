// Shared helpers for YT-VJ console + output windows.
// Sigma-delta rate modulator: YouTube embeds snap playbackRate to fixed
// steps, so average the ideal rate by alternating the two neighbouring
// steps. Rate changes are smooth (no seek, no stutter); seeks are only
// used for large drift.
const YTVJ_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
function ytvjNeighbors(ideal) {
  const r = Math.min(2, Math.max(0.25, ideal));
  let lo = YTVJ_RATES[0], hi = YTVJ_RATES[YTVJ_RATES.length - 1];
  for (const v of YTVJ_RATES) { if (v <= r) lo = v; if (v >= r) { hi = v; break; } }
  return { lo, hi };
}
function ytvjCaptionsOff(cmd) {
  cmd("setOption", ["captions", "track", {}]);
  cmd("unloadModule", ["captions"]);
  cmd("setOption", ["captions", "track", {}]);
}
// Turning captions OFF after they were ON is racy: the captions module may
// finish loading after the OFF command and re-show the track. Repeat the
// OFF sequence over ~2 seconds so the last attempt wins.
function ytvjCaptionsOffRepeat(cmd) {
  ytvjCaptionsOff(cmd);
  [400, 1000, 1800].forEach(ms => setTimeout(() => ytvjCaptionsOff(cmd), ms));
}
function ytvjCaptionsOn(cmd) {
  cmd("loadModule", ["captions"]);
  cmd("setOption", ["captions", "track", { languageCode: "ja" }]);
  cmd("setOption", ["captions", "fontSize", 0]);
}
// Layer mixer (Resolume style): D1 is the bottom layer and D4 the top.
// Each layer's opacity is its own fader; a 100% upper layer hides the
// ones below through normal alpha-over. Bypass hides a layer while its
// fader value is kept; solo shows that layer alone.
function ytvjEffOpacity(mix, i) {
  if (!mix) return 0;
  const v = mix.solo >= 0 ? (i === mix.solo ? mix.ch[i] ?? 0 : 0) : mix.bypass && mix.bypass[i] ? 0 : mix.ch[i] ?? 0;
  return Math.max(0, Math.min(1, v));
}
// What each layer adds to the picture after the layers above cover it:
// eff[i] * prod_{j>i} (1 - eff[j]). Exact for normal blending, an
// approximation for the other modes.
function ytvjLayerContrib(mix, n) {
  const out = new Array(n).fill(0);
  let cover = 1;
  for (let i = n - 1; i >= 0; i--) { const e = ytvjEffOpacity(mix, i); out[i] = e * cover; cover *= 1 - e; }
  return out;
}
function ytvjFxFilter(fx) {
  return `hue-rotate(${fx.hue}deg) saturate(${fx.sat}%)${fx.invert ? " invert(1)" : ""}${fx.mono ? " grayscale(1)" : ""}`;
}
function ytvjFxTransform(fx) { return `scale(${fx.zoom}) scaleX(${fx.mirror ? -1 : 1})`; }
// Blend modes: CSS mix-blend-mode for the classic modes; chroma key via
// an SVG feColorMatrix that derives alpha from color dominance
// (A' = 1 - s*(key - (other1+other2)/2), s from the strength slider).
function ytvjBlendMode(fx) {
  const b = (fx && fx.blend) || "normal";
  return b.startsWith("chroma") ? "normal" : b;
}
function ytvjChromaMatrix(fx) {
  const s = 1 + ((fx && fx.chromaK != null ? fx.chromaK : 50) / 100) * 3;
  const h = (s / 2).toFixed(3), ns = (-s).toFixed(3);
  const alphaRow = fx.blend === "chroma-blue" ? `${h} ${h} ${ns} 0 1` : `${h} ${ns} ${h} 0 1`;
  return `1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  ${alphaRow}`;
}
function ytvjFxFilterFull(fx, deckIdx) {
  const base = ytvjFxFilter(fx);
  return fx && fx.blend && fx.blend.startsWith("chroma") ? `url(#ytvjChroma${deckIdx}) ${base}` : base;
}
function ytvjUpdateChromaFilter(fx, deckIdx) {
  const el = document.querySelector(`#ytvjChroma${deckIdx} feColorMatrix`);
  if (el) el.setAttribute("values", ytvjChromaMatrix(fx));
}
function ytvjFmt(s) { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }
function ytvjVid(url) { const m = String(url).match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([\w-]{11})/); return m ? m[1] : String(url).trim(); }
// Player state as the engine, console and output should read it. With
// the DOM bridge connected it comes from the <video> element itself: the
// IFrame API's reported state is not reliable once the bridge seeks the
// element directly (YouTube's embed then reports -1 "unstarted" and stops
// updating), so it must not drive reloads or status. 1 playing, 2 paused,
// 3 buffering/seeking, 0 ended; the API value when there is no bridge.
function ytvjLiveState(player) {
  const ds = player.domBridge && player.domState;
  if (!ds) return player.playerState;
  if (ds.ended) return 0;
  if (ds.paused) return 2;
  return ds.seeking || ds.readyState < 3 ? 3 : 1;
}
function ytvjEmbedUrl(id, muted) {
  return "https://www.youtube-nocookie.com/embed/" + id +
    "?enablejsapi=1&autoplay=1&controls=0&rel=0&iv_load_policy=3&cc_load_policy=0&fs=0&disablekb=1&ytvj=1" +
    (muted ? "&mute=1" : "") + "&origin=" + encodeURIComponent(location.origin);
}

// ---- v6 sync model (modeled on youtube-vj / KazuProg) -------------------
// The console owns one syncData per deck: {id, currentTime, baseTime, rate,
// paused, duration, volume, muted, ccOn, fx, loop, loopStart, loopEnd}.
// Position is never streamed: every window extrapolates the expected
// position from (currentTime, baseTime, rate) against the wall clock, and
// each resident player corrects toward it. syncData changes only on user
// operations, never from a player's reported position.
function ytvjExpected(sd, now) {
  if (!sd || !sd.id) return 0;
  if (sd.paused) return sd.currentTime || 0;
  let t = (sd.currentTime || 0) + (now - (sd.baseTime || now)) / 1000 * (sd.rate || 1);
  if (sd.duration > 0) t = Math.min(t, sd.duration);
  return Math.max(0, t);
}

// Player wrapper over the raw iframe postMessage API (MV3 extension pages
// cannot load the remote IFrame API script). The iframe stays resident:
// video changes go through loadVideoById, not src swaps.
function ytvjCreatePlayer(iframe, onStateChange) {
  const p = { ct: 0, ctWall: 0, duration: 0, playerState: -1, rate: 1, ready: false, loadedId: null, dom: false, domState: null, domPings: 0 };
  function cmd(func, args = []) {
    if (iframe.contentWindow) iframe.contentWindow.postMessage(JSON.stringify({ event: "command", func, args }), "*");
  }
  function domPost(o) { if (iframe.contentWindow) iframe.contentWindow.postMessage(o, "*"); }
  // DOM bridge (dom-bridge.js content script in the embed frame): when it
  // answers, the correction loop moves in-frame at rAF rate and position
  // reports become exact. Ping until it answers (bounded per load).
  const pingTimer = setInterval(() => {
    if (p.dom || !p.loadedId || p.domPings > 15) return;
    p.domPings++;
    domPost({ ytvjDom: 1, cmd: "ping" });
  }, 1000);
  window.addEventListener("message", e => {
    if (e.source !== iframe.contentWindow) return;
    let data; try { data = typeof e.data === "string" ? JSON.parse(e.data) : e.data; } catch (_) { return; }
    if (data && data.ytvjDom === 1) {
      if (data.type === "hello") p.dom = true;
      if (data.type === "snap") { const snap = data.bitmap || data.data; p.snapData = snap; if (p.onSnap) p.onSnap(snap, data.at); return; }
      if (data.type === "pvframe") { if (p.onPvFrame) p.onPvFrame(data.bitmap || data.data, data.cap); else if (data.bitmap && data.bitmap.close) data.bitmap.close(); return; }
      if (data.type === "trace") { if (p.onTrace) p.onTrace(data.trace); return; }
      if (data.type === "state") {
        p.dom = true;
        p.domState = data;
        p.ct = data.pos; p.ctWall = performance.now();
        if (data.duration > 0 && !data.ad) p.duration = data.duration;
        p.rate = data.rate || p.rate;
        if (p.onDomState) p.onDomState(data);
      }
      return;
    }
    if (!data || data.event !== "infoDelivery" || !data.info) return;
    p.ready = true;
    if (typeof data.info.currentTime === "number") { p.ct = data.info.currentTime; p.ctWall = performance.now(); }
    if (data.info.duration > 0) p.duration = data.info.duration;
    if (typeof data.info.playerState === "number" && data.info.playerState !== p.playerState) {
      p.playerState = data.info.playerState;
      if (onStateChange) onStateChange(p.playerState);
    }
  });
  return {
    cmd,
    get ready() { return p.ready; },
    get loadedId() { return p.loadedId; },
    get duration() { return p.duration; },
    get playerState() { return p.playerState; },
    get domBridge() { return p.dom; },
    get domState() { return p.domState; },
    set onSnap(fn) { p.onSnap = fn; },
    set onPvFrame(fn) { p.onPvFrame = fn; },
    set onTrace(fn) { p.onTrace = fn; },
    set onDomState(fn) { p.onDomState = fn; },
    sendSync(sd, preview) {
      // preview: frame width wanted (0 = off; true means the default).
      domPost({ ytvjDom: 1, cmd: "sync", preview: preview ? (+preview > 1 ? +preview : 480) : 0, sync: { id: sd.id, currentTime: sd.currentTime, baseTime: sd.baseTime, rate: sd.rate, paused: sd.paused, duration: sd.duration, loopStart: sd.loopStart || 0, loopEnd: sd.loopEnd || 0 } });
    },
    getCurrentTime() {
      if (!p.ctWall) return p.ct;
      const playing = p.domState ? !p.domState.paused : p.playerState === 1;
      return p.ct + (performance.now() - p.ctWall) / 1000 * (playing ? p.rate : 0);
    },
    seekTo(t) { cmd("seekTo", [t, true]); p.ct = t; p.ctWall = performance.now(); },
    setPlaybackRate(r) { p.rate = r; cmd("setPlaybackRate", [r]); },
    playVideo() { cmd("playVideo"); },
    pauseVideo() { cmd("pauseVideo"); },
    stopVideo() { cmd("stopVideo"); },
    mute() { cmd("mute"); },
    unMute() { cmd("unMute"); },
    setVolume(v) { cmd("setVolume", [v]); },
    load(id, startSeconds) {
      p.loadedId = id; p.ct = startSeconds || 0; p.ctWall = performance.now(); p.playerState = -1; p.domPings = 0;
      if (p.ready) {
        cmd("mute");
        cmd("loadVideoById", [id, startSeconds || 0]);
      } else {
        iframe.src = ytvjEmbedUrl(id, true) + "&start=" + Math.floor(startSeconds || 0);
        iframe.addEventListener("load", function onLoad() {
          iframe.removeEventListener("load", onLoad);
          if (iframe.contentWindow) iframe.contentWindow.postMessage(JSON.stringify({ event: "listening" }), "*");
        });
      }
    },
    reload(id, startSeconds) {
      p.ready = false; p.loadedId = id; p.ct = startSeconds || 0; p.ctWall = performance.now(); p.playerState = -1; p.dom = false; p.domState = null; p.domPings = 0;
      iframe.src = ytvjEmbedUrl(id, true) + "&start=" + Math.floor(startSeconds || 0);
      iframe.addEventListener("load", function onLoad() {
        iframe.removeEventListener("load", onLoad);
        if (iframe.contentWindow) iframe.contentWindow.postMessage(JSON.stringify({ event: "listening" }), "*");
      });
    }
  };
}

// Sync engine: keeps one resident player glued to the shared syncData.
// - |diff| > 1.0s (or paused): hard seek. Small skips therefore glide.
// - otherwise: bend the rate (curved correction, dead zone 0.01s),
//   sigma-delta modulated across YouTube's discrete rate steps on
//   250ms slices so audio does not crackle from rapid rate flipping.
// - paused: freeze mode (output) seeks to the exact frame and creeps at
//   0.25x with a keeper, so OBS never sees YouTube's center play button;
//   non-freeze mode (console monitor) pauses for real. Both are driven
//   by the same paused flag, so Deck and output stop together.
// Bridge snapshots arrive as a transferred ImageBitmap (fast path) or
// a JPEG data URL (fallback); cb gets a drawable source either way.
function ytvjSnapSource(data, cb) {
  if (typeof data !== "string") { cb(data); return; }
  const img = new Image();
  img.onload = () => cb(img);
  img.src = data;
}
// Replace a held snapshot, releasing the previous bitmap's memory.
function ytvjSnapReplace(old, next) {
  if (old && old !== next && typeof old.close === "function") old.close();
  return next;
}
function ytvjDrawSnap(canvas, src) {
  const w = src.naturalWidth || src.width, h = src.naturalHeight || src.height;
  // Resizing reallocates the backing store; skip it when the size holds.
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  canvas.getContext("2d").drawImage(src, 0, 0);
}

// Absolute epoch ms with sub-ms resolution, comparable across frames.
function ytvjNow() { return performance.timeOrigin + performance.now(); }

// Measurement (docs/claude-spec-v2-log.md, 計測表示): how far a player is
// from where it should be (ms, now and the largest of the last 10 s) and
// how much it has buffered ahead (s). Fed with the dom bridge's reports.
function ytvjDriftMeter() {
  const m = { cur: null, ahead: null, hist: [] };
  m.sample = (ds, sd) => {
    if (!ds || !sd || !sd.id) return;
    if (ds.ahead != null) m.ahead = ds.ahead;
    if (sd.paused || ds.paused || ds.seeking || ds.ad || ds.readyState < 3) return;
    const now = Date.now(), d = (ds.pos - ytvjExpected(sd, now)) * 1000;
    // 1 s or more is a seek about to happen (its landing time is in the
    // seek trace), not drift
    if (Math.abs(d) >= 1000) return;
    m.cur = d;
    m.hist.push([now, Math.abs(d)]);
    while (m.hist[0][0] < now - 10000) m.hist.shift();
  };
  m.max = () => m.hist.reduce((a, h) => Math.max(a, h[1]), 0);
  m.read = () => m.cur == null ? null : { cur: Math.round(m.cur), max: Math.round(m.max()), ahead: m.ahead };
  return m;
}
// Frame pacing of a window (requestAnimationFrame intervals, p95 and the
// largest of the last ~4 s). Runs only while the measurement is shown.
function ytvjRafMeter() {
  const m = { on: false, last: 0, iv: [] };
  const loop = t => {
    if (!m.on) return;
    if (m.last) { m.iv.push(t - m.last); if (m.iv.length > 240) m.iv.shift(); }
    m.last = t;
    requestAnimationFrame(loop);
  };
  m.set = on => { if (on === m.on) return; m.on = on; m.last = 0; m.iv = []; if (on) requestAnimationFrame(loop); };
  m.read = () => {
    if (m.iv.length < 20) return null;
    const s = m.iv.slice().sort((a, b) => a - b);
    return { p95: Math.round(s[Math.floor(s.length * 0.95)] * 10) / 10, max: Math.round(s[s.length - 1]) };
  };
  return m;
}

function ytvjCreateEngine(opts) {
  const player = opts.player, getSync = opts.getSync, freeze = !!opts.freeze;
  const applyAudioRaw = opts.applyAudio || (() => {});
  const applyCc = opts.applyCc || (() => {});
  const onFirstPlay = opts.onFirstPlay || null;
  const onPauseStart = opts.onPauseStart || null;
  const onPlayStart = opts.onPlayStart || null;
  const onSeekStart = opts.onSeekStart || null;
  const onSeekEnd = opts.onSeekEnd || null;
  const onEnded = opts.onEnded || null;
  if (opts.onSnap) player.onSnap = opts.onSnap;
  if (opts.onPvFrame) player.onPvFrame = opts.onPvFrame;
  let previewOn = false;
  // Landing fast path: bridge state reports arrive per-frame during
  // a seek; run the engine immediately so the freeze cover releases
  // on the landing frame, not on the next 150ms tick.
  player.onDomState = ds => { if (seekPending) syncNow(); if (opts.onDomState) opts.onDomState(ds); };
  const pauseDelayMs = opts.pauseDelayMs || 0;
  let endedLatch = false;
  let coverSeq = null, landVia = null;
  let seekPending = false, lastSentSyncKey = null, lastSentSyncAt = 0, prevExp = null, lowReadySince = 0, lastAudioHealAt = 0, seekStartAt = 0, lastAudioForceAt = 0;
  let modAcc = 0, modCur = null, modLast = 0;
  let freezePos = null, transitioning = false, stuckSince = 0, retries = 0, loadAt = 0;
  let wasPaused = false, pauseAt = 0, lastSeekAt = 0, lastSeekTarget = null, lastAudioKey = null, lastPausedPos = null;
  function applyAudio(sd, force) {
    if (!sd) return;
    const key = [sd.paused, sd.muted, sd.volume].join("|");
    if (!force && key === lastAudioKey) return;
    lastAudioKey = key;
    applyAudioRaw(sd);
  }
  function modulatedRate(target, now) {
    if (modCur != null && now - modLast < 150) return modCur;
    modLast = now;
    const { lo, hi } = ytvjNeighbors(target);
    if (lo === hi) { modCur = lo; modAcc = 0; return lo; }
    modAcc += (target - lo) / (hi - lo);
    if (modAcc >= 1) { modAcc -= 1; modCur = hi; } else modCur = lo;
    return modCur;
  }
  function applyRate(r) { if (r !== modCurApplied) { modCurApplied = r; player.setPlaybackRate(r); } }
  let modCurApplied = null;
  function syncNow() {
    const sd = getSync();
    if (!sd || !sd.id) return;
    const now = Date.now();
    const st = player.playerState;
    const exp = ytvjExpected(sd, now);
    // DOM-bridge path: the in-frame rAF loop owns correction (continuous
    // rate, synchronous seeks). This engine only forwards syncData,
    // runs load/pause bookkeeping, and reports seek start/end so the
    // output can cover seek buffering with a freeze frame.
    if (player.domBridge) {
      const key = [sd.id, sd.currentTime, sd.baseTime, sd.rate, sd.paused, sd.loopStart, sd.loopEnd].join("|");
      if (key !== lastSentSyncKey || now - lastSentSyncAt > 1000) {
        lastSentSyncKey = key; lastSentSyncAt = now;
        player.sendSync(sd, previewOn);
      }
      const ds = player.domState;
      // End of video: notify once per ending (console restarts the
      // shared clock at 0; the latch clears when position leaves the
      // end zone).
      if (ds && ds.ended && !ds.ad && !sd.paused && !endedLatch) { endedLatch = true; if (onEnded) onEnded(sd); }
      if (ds && !ds.ended) endedLatch = false;
      if (sd.paused) {
        applyAudio(sd);
        if (!wasPaused) { wasPaused = true; lastPausedPos = sd.currentTime; if (onPauseStart) onPauseStart(sd); }
        else if (lastPausedPos != null && Math.abs(sd.currentTime - lastPausedPos) > 0.05) {
          lastPausedPos = sd.currentTime;
          if (onPauseStart) onPauseStart(sd);
        }
        return;
      }
      if (wasPaused) {
        wasPaused = false;
        if (onPlayStart) onPlayStart(sd);
        // YouTube's muted-autoplay fallback can re-mute the player
        // right after a bridge-driven play(), swallowing a one-shot
        // unMute. Force audio now and again shortly after.
        applyAudio(sd, true);
        setTimeout(() => applyAudio(getSync(), true), 500);
      }
      if (transitioning) {
        const playing = st === 1 || (ds && !ds.paused && ds.readyState >= 3);
        if (!playing) return;
        transitioning = false;
        applyAudio(sd, true);
        applyCc(sd);
        if (onFirstPlay) onFirstPlay(sd);
        return;
      }
      // A skip of >0.5s raises the cover at press (the bridge seeks it
      // when the target is buffered). If the bridge bends instead, the
      // video keeps moving, so the cover drops on its "bend" report.
      const jumped = (prevExp != null && Math.abs(exp - prevExp) > 0.5) || (ds && Math.abs(ds.pos - exp) > 1.0);
      // A user jump re-arms the cover even if an earlier cover (e.g. from
      // load-time seeking) is still pending: without this, the pending
      // cover swallows the press (no freeze frame for the user's seek,
      // release keyed to the old seek). jumped is true only on the
      // syncNow right after the rebase, so re-arming cannot repeat.
      if ((jumped || (ds && ds.seeking)) && (!seekPending || jumped)) {
        seekPending = true; seekStartAt = now;
        // Bridge seeks after this cover started count toward release.
        coverSeq = ds && ds.seekSeq != null ? ds.seekSeq - (ds.seeking ? 1 : 0) : null;
        if (onSeekStart) onSeekStart(sd);
      }
      // Release on whichever comes first: the bridge saw the target
      // frame presented (rVFC; may never fire for a hidden window), the
      // position report is close enough, or the bridge is bending. The
      // 6s safety release in the windows stays as the last resort.
      const frameLanded = ds && coverSeq != null && ds.landedSeq > coverSeq && ds.landedSeq === ds.seekSeq && Math.abs(ds.pos - exp) < 0.5;
      if (seekPending && ds && !ds.seeking && ds.readyState >= 2 && (frameLanded || Math.abs(ds.pos - exp) < 0.4 || ds.plan === "bend")) {
        landVia = frameLanded ? "frame" : ds.plan === "bend" && Math.abs(ds.pos - exp) >= 0.4 ? "bend" : "pos";
        seekPending = false;
        // A seek can leave the player muted (YouTube re-runs its
        // playback start logic after buffering). Force audio on
        // landing so sound returns immediately, not seconds later.
        if (opts.healAudio) applyAudio(sd, true);
        if (onSeekEnd) onSeekEnd(sd, seekStartAt ? now - seekStartAt : 0, landVia);
      }
      // Periodic audio insurance (audio owner only): re-assert the
      // audio state every 2s while playing. setVolume/unMute are
      // idempotent; this covers any mute path we have not seen.
      if (opts.healAudio && now - lastAudioForceAt > 2000) { lastAudioForceAt = now; applyAudio(sd, true); }
      // Audio self-heal: if the player reports muted/zero volume while
      // syncData wants sound (YouTube muted-autoplay fallback), force
      // the audio state again. Throttled to once per second. Only the
      // audio-owning window (console monitor) heals; the output player
      // is intentionally muted.
      if (opts.healAudio && ds && !sd.muted && sd.volume > 0 && (ds.muted || ds.volume === 0) && now - lastAudioHealAt > 1000) {
        lastAudioHealAt = now;
        applyAudio(sd, true);
      }
      // DOM-aware watchdog: a player stuck without data (black frame)
      // gets reloaded instead of staying black. 8s, not 4s: a slow
      // segment fetch after a seek must not look like a reload.
      if (ds && ds.readyState < 2) {
        if (!lowReadySince) lowReadySince = now;
        else if (now - lowReadySince > 8000 && retries < 2) { retries++; lowReadySince = 0; reload(); return; }
      } else lowReadySince = 0;
      prevExp = exp;
      applyAudio(sd);
      return;
    }
    if (sd.paused) {
      applyAudio(sd);
      if (!wasPaused) {
        wasPaused = true;
        pauseAt = now + pauseDelayMs;
        lastPausedPos = sd.currentTime;
        if (onPauseStart) onPauseStart(sd);
      } else if (lastPausedPos != null && Math.abs(sd.currentTime - lastPausedPos) > 0.05) {
        // Seek while paused: jump, play briefly so the output can
        // re-snapshot a clean frame, then pause again at the new spot.
        lastPausedPos = sd.currentTime;
        pauseAt = now + pauseDelayMs;
        player.seekTo(sd.currentTime);
        lastSeekAt = now;
        if (st !== 1 && st !== 3) player.playVideo();
        if (onPauseStart) onPauseStart(sd);
      }
      if (freeze) {
        if (freezePos == null || Math.abs(freezePos - sd.currentTime) > 0.001) { freezePos = sd.currentTime; player.seekTo(freezePos); }
        if (st !== 1 && st !== 3) player.playVideo();
        if (modCurApplied !== 0.25) { modCurApplied = 0.25; player.setPlaybackRate(0.25); }
      } else {
        freezePos = null;
        // pauseDelayMs lets the output window snapshot the last frame
        // before the native pause (and its center button) lands.
        if (now >= pauseAt) {
          if (st === 1 || st === 3) player.pauseVideo();
          if (Math.abs(player.getCurrentTime() - sd.currentTime) > 0.05 && now - lastSeekAt > 1000) { player.seekTo(sd.currentTime); lastSeekAt = now; }
        }
      }
      return;
    }
    if (wasPaused) { wasPaused = false; if (onPlayStart) onPlayStart(sd); }
    freezePos = null;
    if (transitioning) {
      // Fresh load: expected() has been advancing during load latency.
      // Wait for the first PLAYING, then align once. Seeking before that
      // only stacks buffering on buffering (the Deck-2 stutter loop).
      if (st !== 1) {
        // Stuck CUED/PAUSED during load (autoplay block): nudge muted.
        if ((st === 2 || st === 5) && now - loadAt > 1500 && now - stuckSince > 1500) {
          player.mute(); player.playVideo();
          setTimeout(() => applyAudio(getSync(), true), 400);
          stuckSince = now;
        }
        return;
      }
      transitioning = false;
      applyAudio(sd, true);
      applyCc(sd);
      if (onFirstPlay) onFirstPlay(sd);
      player.seekTo(ytvjExpected(getSync(), Date.now()));
      lastSeekAt = now;
      applyRate(modulatedRate(sd.rate || 1, now));
      return;
    }
    if (st === 2 || st === -1 || st === 5) {
      if (!stuckSince) stuckSince = now;
      player.playVideo();
      if (now - stuckSince > 1500) {
        // Likely Chrome's autoplay-with-sound block: start muted, restore.
        player.mute(); player.playVideo();
        setTimeout(() => applyAudio(getSync(), true), 400);
        stuckSince = now;
      }
    } else stuckSince = 0;
    const pt = player.getCurrentTime();
    // Loop has had no UI since Phase 4 (loopEnd is always 0): inert.
    if (sd.loop && sd.loopEnd > 0 && pt >= sd.loopEnd && now - lastSeekAt > 300) { player.seekTo(sd.loopStart || 0); lastSeekAt = now; modAcc = 0; return; }
    const diff = exp - pt;
    // Hard-seek guard: at most one seek per 500ms, and never seek into
    // an already-buffering player unless the drift is large. A fresh
    // user target (>1s from the last seek target) overrides the guard
    // so repeated ±5s presses reflect immediately.
    const freshTarget = lastSeekTarget == null || Math.abs(exp - lastSeekTarget) > 1.0;
    const maySeek = (now - lastSeekAt > 500 || freshTarget) && !(st === 3 && Math.abs(diff) <= 2.5);
    // 1.0s threshold (same as the original youtube-vj): diffs below
    // 1s converge by strong rate bending; at/above 1s, seek once.
    if (seekPending && st === 1 && Math.abs(diff) < 0.15) { seekPending = false; if (onSeekEnd) onSeekEnd(sd); }
    if (Math.abs(diff) >= 1.0 && maySeek) {
      player.seekTo(exp);
      lastSeekAt = now;
      lastSeekTarget = exp;
      modAcc = 0;
      if (!seekPending) { seekPending = true; if (onSeekStart) onSeekStart(sd); }
      applyRate(modulatedRate(sd.rate || 1, now));
    } else if (Math.abs(diff) > 0.04) {
      const curved = Math.pow(Math.min(Math.abs(diff) / 0.5, 1), 0.7);
      const adj = (sd.rate || 1) * (1 + Math.sign(diff) * curved * 1.1);
      applyRate(modulatedRate(Math.max(0.25, Math.min(2, adj)), now));
    } else {
      applyRate(modulatedRate(sd.rate || 1, now));
    }
    applyAudio(sd);
  }
  function load(id, startSeconds) {
    transitioning = true; retries = 0; loadAt = Date.now(); modAcc = 0; modCur = null; modCurApplied = null; freezePos = null;
    wasPaused = false; lastAudioKey = null; lastSeekAt = 0; seekPending = false; lastSentSyncKey = null; prevExp = null;
    player.load(id, startSeconds || 0);
  }
  function reload() {
    const sd = getSync();
    if (!sd || !sd.id) return;
    transitioning = true; loadAt = Date.now(); modAcc = 0; modCur = null; modCurApplied = null; freezePos = null;
    wasPaused = false; lastAudioKey = null; lastSeekAt = 0;
    player.reload(sd.id, ytvjExpected(sd, Date.now()));
  }
  function onStateChange(st) {
    if (st === 0 && onEnded) { const sd = getSync(); if (sd && !sd.paused) onEnded(sd); }
    if (st === 1) {
      retries = 0;
      // The transitioning branch of syncNow re-applies audio/captions
      // (loadVideoById resets them) and aligns once on first PLAYING.
      syncNow();
    }
  }
  setInterval(() => {
    const sd = getSync();
    if (!sd || !sd.id) return;
    // Startup watchdog: a deck that never starts playing within 8s of
    // LOAD gets a reload (twice at most). It ends once playback is seen:
    // before, loadAt was never cleared, so any later seek (a moment of
    // buffering, or the API's stale -1 after a DOM seek) reloaded the
    // player. A stall after startup is the DOM watchdog's job (no data
    // for 8s).
    const st = ytvjLiveState(player);
    if (st === 1) loadAt = 0;
    if (!sd.paused && loadAt && Date.now() - loadAt > 8000 && (st === -1 || st === 3 || st === 2 || st === 5)) {
      if (retries < 2) { retries++; reload(); } else loadAt = 0;
      return;
    }
    syncNow();
  }, 150);
  // Freeze keeper: seek back only when the frame actually crept (>20ms).
  setInterval(() => {
    const sd = getSync();
    if (!freeze || !sd || !sd.id || !sd.paused || freezePos == null) return;
    if (player.getCurrentTime() - freezePos > 0.02) player.seekTo(freezePos);
  }, 50);
  function setPreview(on) {
    previewOn = on;
    lastSentSyncKey = null; // force a resend so the bridge sees the flag now
    syncNow();
  }
  return { syncNow, load, reload, onStateChange, setPreview, applyCc: () => applyCc(getSync()) };
}
