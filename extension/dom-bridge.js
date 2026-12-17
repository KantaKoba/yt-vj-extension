// DOM bridge: runs inside YouTube embed frames (content script).
// The parent extension page sends syncData; this script runs the
// correction loop at rAF rate directly on the <video> element:
// synchronous position reads, continuous playbackRate bending, and
// immediate seeks. This removes the IFrame postMessage round-trip and
// the 150ms parent tick from the skip-reflection path.
// Clean-room implementation of the direct-DOM control idea.
(() => {
  if (!/youtube(-nocookie)?\.com$/.test(location.hostname)) return;
  if (!location.pathname.startsWith("/embed/")) return;
  let video = null;
  let sync = null;
  let lastSeekAt = 0;
  let lastSeekTarget = null;
  let lastReport = 0;
  let seekingSince = 0;
  // Correction plan for the parent: "bend" while closing a visible gap
  // by playbackRate, so a freeze cover raised on the skip is released
  // at once instead of hiding the glide until it converges.
  let plan = null;
  // Seek bookkeeping shared with the parent: seekSeq counts seeks
  // issued here, landedSeq is the last one whose target frame was
  // actually presented (requestVideoFrameCallback), so the parent can
  // drop the freeze cover on the first real frame.
  let seekSeq = 0, landedSeq = 0;
  // Lead-compensated seek, unbuffered targets only: the fetch takes
  // fetchEwma ms while the shared clock moves on, so aim ahead by a
  // conservative share of it and land on a frame that is already
  // current (no catch-up bend, no chained re-seek on slow links).
  // The landing is corrected by an immediate in-buffer micro seek:
  // an overshoot instead of a 0.25x backward bend, and the undershoot
  // the conservative share leaves (~0.2-0.3s) instead of a long bend.
  const LEAD_SHARE = 0.7, LEAD_MAX_MS = 600, OVERSHOOT_TOL = 0.05, UNDERSHOOT_TOL = 0.1;
  let fetchEwma = null, leadSeq = 0;
  function seekVideo(target, origin) {
    const seq = ++seekSeq;
    video.currentTime = target;
    lastSeekAt = Date.now();
    lastSeekTarget = origin;
    if (video.requestVideoFrameCallback) {
      const t0 = T();
      const onFrame = (now, md) => {
        if (seq !== seekSeq) return; // superseded by a newer seek
        if (Math.abs(md.mediaTime - target) > 0.5) { if (T() - t0 < 6000) video.requestVideoFrameCallback(onFrame); return; }
        landedSeq = seq;
        lastReport = 0; // report the landing this frame
      };
      video.requestVideoFrameCallback(onFrame);
    }
    return seq;
  }
  // Seek latency trace (measurement only). Timestamps are absolute
  // epoch ms (timeOrigin + now) so the parent can line them up with
  // its own press/landing/cover events across documents.
  const T = () => performance.timeOrigin + performance.now();
  let syncRecvAt = 0, syncRecvState = null, trace = null, lastSnapCost = null;
  function bufferedAt(t) {
    const b = video.buffered;
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) && t <= b.end(i) - 0.1) return b.end(i) - t;
    return -1;
  }
  function traceStart(target) {
    const tr = { recv: syncRecvAt, recvState: syncRecvState, decide: T(), target, from: video.currentTime, rs: video.readyState, ahead: bufferedAt(target) };
    if (trace && !trace.sent) sendTrace(true);
    trace = tr;
    return tr;
  }
  function traceSet(tr) {
    tr.set = T();
    if (lastSnapCost && lastSnapCost.at >= tr.decide) { tr.snapDraw = lastSnapCost.draw; tr.snapEnc = lastSnapCost.enc; tr.snapKB = lastSnapCost.kb; }
    // First presented frame after the seek (what the viewer sees).
    // Frames still showing the old position are skipped by mediaTime.
    if (video.requestVideoFrameCallback) {
      const onFrame = (now, md) => {
        if (trace !== tr || tr.frame) return;
        if (Math.abs(md.mediaTime - tr.target) > 0.5 && T() - tr.set < 5000) { video.requestVideoFrameCallback(onFrame); return; }
        tr.frame = performance.timeOrigin + now;
        tr.framePresented = performance.timeOrigin + md.presentationTime;
        tr.frameMedia = md.mediaTime;
        traceMaybeSend(tr);
      };
      video.requestVideoFrameCallback(onFrame);
    }
    setTimeout(() => { if (trace === tr && !tr.sent) sendTrace(true); }, 6000);
  }
  function traceMaybeSend(tr) {
    if (tr.seeked && (tr.frame || !video.requestVideoFrameCallback) && tr.landReport) sendTrace();
  }
  function sendTrace(timeout) {
    const tr = trace;
    if (!tr || tr.sent) return;
    tr.sent = true; if (timeout) tr.timeout = true;
    window.parent.postMessage({ ytvjDom: 1, type: "trace", trace: tr }, "*");
  }

  function report(extra) {
    if (!video) return;
    window.parent.postMessage(Object.assign({
      ytvjDom: 1, type: "state",
      pos: video.currentTime, paused: video.paused,
      readyState: video.readyState, duration: video.duration || 0,
      seeking: !!video.seeking, rate: video.playbackRate,
      muted: !!video.muted, volume: video.volume, ended: !!video.ended, plan, seekSeq, landedSeq,
      ahead: bufferedAt(video.currentTime),   // s buffered ahead (-1: none)
      // An ad plays in the same <video>: its duration and its ending are
      // not the video's, and the console must ignore them.
      ad: adShowing()
    }, extra || {}), "*");
  }
  // Frame snapshot for the parent's freeze cover. Captured here, in
  // the embed frame, BEFORE a seek/pause lands, so the parent can hold
  // the exact frame from the moment of the press instead of YouTube's
  // black buffering frame. MSE-fed video draws to canvas without
  // tainting it; failures are reported once in the state (snapErr).
  // Fast path: createImageBitmap copies the current frame when called,
  // so the seek can be issued right after; the bitmap is transferred
  // to the parent (no JPEG encode here, no decode there). The JPEG
  // data URL path remains as fallback.
  const snapCanvas = document.createElement("canvas");
  let lastSnapAt = 0, snapBitmapOk = typeof createImageBitmap === "function";
  function sendSnap() {
    if (!video || !video.videoWidth) return;
    const w = Math.min(1280, video.videoWidth);
    const h = Math.max(2, Math.round(w * video.videoHeight / video.videoWidth));
    lastSnapAt = Date.now();
    if (snapBitmapOk) {
      const t0 = T();
      let p;
      try { p = createImageBitmap(video, { resizeWidth: w, resizeHeight: h }); } catch (e) { p = Promise.reject(e); }
      lastSnapCost = { at: t0, draw: T() - t0, enc: 0, kb: 0 };
      p.then(bm => {
        window.parent.postMessage({ ytvjDom: 1, type: "snap", bitmap: bm, at: T() }, "*", [bm]);
      }).catch(e => {
        snapBitmapOk = false;
        report({ snapErr: "bitmap: " + String(e && e.message || e) });
      });
      return;
    }
    try {
      const t0 = T();
      snapCanvas.width = w; snapCanvas.height = h;
      snapCanvas.getContext("2d").drawImage(video, 0, 0, w, h);
      const t1 = T();
      const data = snapCanvas.toDataURL("image/jpeg", 0.85);
      const t2 = T();
      window.parent.postMessage({ ytvjDom: 1, type: "snap", data, at: t2 }, "*");
      lastSnapCost = { at: t0, draw: t1 - t0, enc: t2 - t1, kb: Math.round(data.length / 1024) };
    } catch (e) { if (!sendSnap._errReported) { sendSnap._errReported = true; report({ snapErr: String(e && e.message || e) }); } }
  }
  // PROGRAM preview frames for the console: while the parent asks
  // (preview flag on sync messages), stream small frames it composites
  // locally. This replaces tab/screen capture for the preview, so no
  // picker and no "sharing" bar ever appears on the output window.
  // pvW: frame width the console asks for (its preview canvas width).
  let previewOn = false, lastPvAt = 0, pvBusy = false, pvW = 480;
  function maybePvFrame() {
    if (!previewOn || pvBusy || !video || !video.videoWidth || video.readyState < 2) return;
    const now = Date.now();
    if (now - lastPvAt < 50) return; // ~20fps: the console draws each on arrival
    lastPvAt = now;
    const w = Math.min(pvW, video.videoWidth);
    const h = Math.max(2, Math.round(w * video.videoHeight / video.videoWidth));
    if (snapBitmapOk) {
      pvBusy = true;
      const cap = Date.now();
      let p;
      try { p = createImageBitmap(video, { resizeWidth: w, resizeHeight: h }); } catch (e) { p = Promise.reject(e); }
      p.then(bm => {
        pvBusy = false;
        window.parent.postMessage({ ytvjDom: 1, type: "pvframe", bitmap: bm, cap }, "*", [bm]);
      }).catch(() => { pvBusy = false; snapBitmapOk = false; });
      return;
    }
    try {
      snapCanvas.width = w; snapCanvas.height = h;
      snapCanvas.getContext("2d").drawImage(video, 0, 0, w, h);
      window.parent.postMessage({ ytvjDom: 1, type: "pvframe", data: snapCanvas.toDataURL("image/jpeg", 0.6) }, "*");
    } catch (e) { /* preview is best-effort */ }
  }
  function hello() {
    window.parent.postMessage({ ytvjDom: 1, type: "hello" }, "*");
    report();
  }
  function findVideo() {
    const v = document.querySelector("video");
    if (v && v !== video) {
      video = v;
      // A new source (the player loading another video): take the first
      // clean frame of it at once instead of up to 2s later.
      video.addEventListener("loadstart", () => { lastSnapAt = 0; });
      video.addEventListener("seeking", () => { if (trace && !trace.seekingEv) trace.seekingEv = T(); report(); });
      video.addEventListener("seeked", () => {
        if (trace && !trace.seeked) {
          trace.seeked = T(); trace.seekedRs = video.readyState;
          // Learn the unbuffered fetch time from the trace: it spans
          // the whole user seek (including any stuck-seek retry),
          // unlike seq-matched learning, which the retry supersedes
          // exactly on slow fetches. Learning must not wait for trace
          // completion: slow landings miss the landReport condition
          // and the trace ends by timeout.
          if (trace.ahead < 0 && trace.set) {
            const ms = trace.seeked - trace.set;
            fetchEwma = fetchEwma == null ? ms : fetchEwma * 0.7 + ms * 0.3;
          }
        }
        report();
      });
      hello();
    }
  }
  findVideo();
  const finder = setInterval(() => { findVideo(); if (video) clearInterval(finder); }, 200);

  window.addEventListener("message", e => {
    const d = e.data;
    if (!d || d.ytvjDom !== 1) return;
    if (d.cmd === "ping") hello();
    if (d.cmd === "sync") {
      // Player state when a changed sync (e.g. a skip) arrived, not on
      // the periodic resends (trace: why a seek waited).
      // Another video on this deck: the parent dropped the old frame, so
      // send a fresh one soon. Wait 0.5s so the old video's last frame
      // (still on screen until the player switches) is not the one sent.
      if (sync && d.sync.id !== sync.id) lastSnapAt = Date.now() - 1500;
      const changed = !sync || d.sync.baseTime !== sync.baseTime || d.sync.currentTime !== sync.currentTime || d.sync.paused !== sync.paused;
      if (video && changed) syncRecvState = { rs: video.readyState, seeking: !!video.seeking };
      sync = d.sync; syncRecvAt = T();
      if ("preview" in d) { previewOn = !!d.preview; if (d.preview > 0) pvW = Math.min(1280, d.preview); }
      // Act on a changed sync (a skip, pause, play) now instead of on the
      // next animation frame, which is up to a frame (~8ms mean) later.
      if (changed) step();
    }
  });

  const SEEK_MIN_BUFFERED = 0.5;
  function expected(now) {
    if (!sync || !sync.id) return 0;
    if (sync.paused) return sync.currentTime || 0;
    let t = (sync.currentTime || 0) + (now - (sync.baseTime || now)) / 1000 * (sync.rate || 1);
    if (sync.duration > 0) t = Math.min(t, sync.duration);
    return Math.max(0, t);
  }

  // YouTube marks ads with "ad-showing" on the player element; checking
  // that element's class list avoids a document-wide query per frame.
  function adShowing() {
    const pl = video.closest(".html5-video-player");
    return pl ? pl.classList.contains("ad-showing") : !!document.querySelector(".ad-showing");
  }
  // Chrome stops rAF in a cross-origin iframe that is scrolled out of
  // view. The console's monitor players sit below the PROGRAM row, so
  // with a short window they are often offscreen: rAF alone would stop
  // the preview frames and the sync correction of the audio-owning
  // player. A timer takes over whenever rAF has been silent for 100ms
  // (timers keep running offscreen); on screen it never fires a step.
  let lastLoopAt = 0;
  function loop() {
    requestAnimationFrame(loop);
    lastLoopAt = Date.now();
    step();
  }
  setInterval(() => { if (Date.now() - lastLoopAt > 100) step(); }, 50);
  function step() {
    if (!video || !sync || !sync.id) return;
    maybePvFrame();
    if (adShowing()) return; // never fight an ad
    const now = Date.now();
    const exp = expected(now);
    if (sync.paused) {
      if (!video.paused) { sendSnap(); video.pause(); }
      // Loose threshold while paused: seeking for a few frames of
      // drift only adds buffering that the resume then waits on.
      if (Math.abs(video.currentTime - exp) > 0.25 && now - lastSeekAt > 300 && video.readyState >= 2) {
        sendSnap();
        video.currentTime = exp;
        lastSeekAt = now;
      }
    } else {
      // An ended video with the clock still at the end waits for the
      // console to restart the clock: play() here would restart it
      // locally and hide the end from the console.
      const atEnd = video.ended && sync.duration > 0 && exp >= sync.duration - 0.25;
      if (video.paused && video.readyState >= 2 && !atEnd) { const p = video.play(); if (p) p.catch(() => {}); }
      // Seek discipline (learned from the original youtube-vj): never
      // seek into an in-flight seek. Re-seeking while YouTube is still
      // fetching segments restarts the fetch and feels like a full
      // reload. Only a seek stuck for 2.5s with no data gets retried.
      if (video.seeking) {
        if (!seekingSince) seekingSince = now;
        else if (now - seekingSince > 2500 && video.readyState < 2) {
          seekVideo(exp, exp); seekingSince = now;
        }
      } else seekingSince = 0;
      // Loop has had no UI since Phase 4 (loopEnd is always 0): inert.
      if (sync.loopEnd > 0 && video.currentTime >= sync.loopEnd && now - lastSeekAt > 300 && !video.seeking) {
        sendSnap();
        seekVideo(sync.loopStart || 0, sync.loopStart || 0);
      } else if (!video.seeking) {
        const diff = exp - video.currentTime;
        // Lead seek just landed off the clock: micro seek onto it now
        // (the span is buffered) rather than bending there.
        if (leadSeq && leadSeq === seekSeq && video.readyState >= 2) {
          leadSeq = 0;
          if ((diff < -OVERSHOOT_TOL || diff > UNDERSHOOT_TOL) && bufferedAt(exp) >= 0) {
            if (trace) trace.micro = T();
            sendSnap();
            seekVideo(exp, exp);
            report();
            return;
          }
        }
        // Original youtube-vj thresholds: seek at >=1.0s diff, strong
        // rate bend below that (adjustment up to +-1.0, eased curve).
        // Exception: when the target is already buffered, a seek lands
        // in tens of ms while a bend needs ~1.5s for a 1s skip (the
        // backward bend floors at 0.25x), so seek from SEEK_MIN_BUFFERED.
        const adiff = Math.abs(diff);
        if (adiff >= 1.0 || (adiff >= SEEK_MIN_BUFFERED && bufferedAt(exp) >= 0)) {
          plan = "seek";
          const sameTarget = lastSeekTarget != null && Math.abs(exp - lastSeekTarget) < 0.05 && now - lastSeekAt < 2000;
          if (!sameTarget && now - lastSeekAt > 300 && video.readyState >= 2) {
            let target = exp, lead = 0;
            if (fetchEwma != null && bufferedAt(exp) < 0) {
              lead = Math.min(LEAD_MAX_MS, fetchEwma * LEAD_SHARE) / 1000 * (sync.rate || 1);
              target = exp + lead;
              if (sync.duration > 0) target = Math.min(target, sync.duration - 0.1);
            }
            const tr = traceStart(target);
            tr.lead = lead;
            sendSnap(); // hold the press-moment frame over the seek
            const seq = seekVideo(target, exp);
            leadSeq = lead > 0 ? seq : 0;
            traceSet(tr);
            report();
          }
        } else {
          const p = adiff >= 0.4 ? "bend" : null;
          if (p !== plan) { plan = p; lastReport = 0; } // report the new plan this frame
          const adj = adiff <= 0.015 ? 0 : Math.sign(diff) * Math.pow(Math.min(adiff / 0.5, 1), 0.7);
          const target = Math.max(0.25, Math.min(2, (sync.rate || 1) * (1 + adj)));
          if (Math.abs(video.playbackRate - target) > 0.005) video.playbackRate = target;
        }
      }
    }
    // Rolling snapshot while playing cleanly, so the parent always
    // has a fresh frame to hold even before the seek snap arrives.
    if (!sync.paused && !video.seeking && video.readyState >= 3 && now - lastSnapAt > 2000) sendSnap();
    // While a seek is in flight, report every frame so the parent
    // can release the freeze cover the moment the landing frame is
    // present, instead of up to 100ms later.
    if (video.seeking || now - lastReport > 100) {
      lastReport = now;
      if (trace && !trace.landReport && trace.set && !video.seeking && video.readyState >= 2 && Math.abs(video.currentTime - expected(now)) < 0.4) {
        trace.landReport = T(); trace.landPos = video.currentTime;
        report({ traceLand: 1 });
        traceMaybeSend(trace);
      } else report();
    }
  }
  requestAnimationFrame(loop);
})();
