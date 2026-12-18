// YT-VJ BPM Sync Console v3: per-deck monitors here, OBS output in a
// separate window (output.html) synced over BroadcastChannel.
// Preview shim: lets console.html run in a plain browser (no extension APIs).
if (typeof chrome === "undefined" || !chrome.storage) {
  window.chrome = {
    storage: { local: {
      get: (keys, cb) => { const out = {}; (Array.isArray(keys) ? keys : [keys]).forEach(k => { try { out[k] = JSON.parse(localStorage.getItem(k)); } catch (e) {} }); cb(out); },
      set: obj => Object.entries(obj).forEach(([k, v]) => localStorage.setItem(k, JSON.stringify(v)))
    } },
    tabs: { query: async () => [], create: async o => window.open(o.url, "_blank"), sendMessage: async () => null },
    windows: { create: async o => window.open(o.url, "_blank"), update: async () => {} },
    runtime: { getURL: p => p }
  };
}
const COLORS = ["#c8ff00", "#00e5ff", "#ff7a00", "#ff2a4d"];
const decks = [];
let activeDeck = 0, history = [];
// DJ BPM: the LipSync deck's BPM x the rate LipSync follows (null until
// LipSync tracks a video whose BPM is known). SYNC decks play at it.
let djBpm = null, djBpmFrom = -1;
const mix = { ch: [1, 0, 0, 0], bypass: [false, false, false, false], solo: -1 };
let previewOn = true;
// KEY target: the layer that contributes most to the picture once the
// layers above have covered it; a tie goes to the upper layer. With
// nothing visible it stays on D1.
function maxEffDeck() {
  const c = ytvjLayerContrib(mix, decks.length);
  let best = 0, bv = 0;
  for (let i = c.length - 1; i >= 0; i--) if (c[i] > bv) { bv = c[i]; best = i; }
  return best;
}
const pad2 = n => String(n).padStart(2, "0");
// showLabel: the deck label is drawn on the PROGRAM preview only, never
// on the output (it would show in the OBS capture).
let showLabel = true, blackout = false, crop = true;
const bc = new BroadcastChannel("ytvj");
const $ = s => document.querySelector(s);

function sendState() {
  bc.postMessage({
    t: "state", targetBpm: djBpm, activeDeck, blackout, crop, mix,
    decks: decks.map(d => ({
      sync: d.sync, sourceBpm: d.sourceBpm, phaseRef: d.phaseRef
    }))
  });
}
let stateTimer = null;
function sendStateSoon() { clearTimeout(stateTimer); stateTimer = setTimeout(sendState, 60); }
// Heartbeat: re-send the (unchanged) syncData periodically so a reopened
// output window self-heals. Values are never rebased from player reports.
setInterval(() => sendState(), 5000);
bc.onmessage = e => {
  const m = e.data || {};
  if (m.t === "ready") { sendState(); if (measOn) bc.postMessage({ t: "measure", on: true }); }
  if (m.t === "perf") outRaf = m.raf;
  if (m.t === "pos" && decks[m.deck]) {
    const d = decks[m.deck];
    d.outState = m.playerState; d._outAt = Date.now();
    if (m.meas !== undefined) d._outMeas = m.meas;
    // Fallback only: the console's own monitor is the source of the
    // duration (see setDuration); the output fills it if still unknown.
    if (m.duration > 0 && d.sync && !d.sync.duration) setDuration(d, m.duration);
    const dot = d.el.querySelector(".outDot");
    if (dot) {
      const paused = d.sync && d.sync.paused;
      dot.className = "outDot " + (paused ? "buf" : m.playerState === 1 ? "ok" : m.playerState === 3 ? "buf" : "ng");
      dot.title = "出力状態: " + (paused ? "一時停止" : ({ "-1": "未開始", 0: "終了", 1: "再生中", 2: "停止", 3: "バッファリング", 5: "待機" }[m.playerState] || m.playerState));
    }
  }
};

// Long-press guard for disruptive buttons (reloads, eject): fires only
// after HOLD_MS of continuous press, so a stray click mid-set does
// nothing. A bar fills while holding; no dialog interrupts the show.
const HOLD_MS = 600;
function holdToFire(btn, fn) {
  let t = null;
  const cancel = () => { clearTimeout(t); t = null; btn.classList.remove("holding"); };
  btn.addEventListener("pointerdown", () => {
    cancel();
    btn.classList.add("holding");
    t = setTimeout(() => { cancel(); fn(); }, HOLD_MS);
  });
  ["pointerup", "pointerleave", "pointercancel"].forEach(ev => btn.addEventListener(ev, cancel));
}
// Per-video memory (A4): source BPM and bar-head phase are saved when
// measured and restored on LOAD, so a reused MV needs no re-tapping.
function saveDeckPrefs(d) {
  if (!d.id) return;
  chrome.storage.local.set({ ["v_" + d.id]: { sourceBpm: d.sourceBpm, phaseRef: d.phaseRef, cues: d.cues, lsOffset: d.lsOffset || 0, bpmManual: !!d.bpmManual, phaseManual: !!d.phaseManual } });
}
function makeDeck(i) {
  const d = {
    i, id: null, url: "", title: "", sourceBpm: 140, cues: {},
    volume: 100, muted: false, ccOn: false, syncOn: false, phaseRef: 0, outState: -1, trim: 100, taps: [],
    sync: { id: null, currentTime: 0, baseTime: Date.now(), rate: 1, paused: false, duration: 0, volume: 100, muted: false, ccOn: false, fx: { hue: 0, sat: 100, invert: false, mono: false, mirror: false, zoom: 1, blend: "normal", chromaK: 50 }, loop: null, loopStart: 0, loopEnd: 0 },
    fx: { hue: 0, sat: 100, invert: false, mono: false, mirror: false, zoom: 1, blend: "normal", chromaK: 50 }
  };
  decks[i] = d;
  const el = document.createElement("div");
  el.className = "deck"; el.style.setProperty("--c", COLORS[i]);
  el.innerHTML = `
    <div class="deckIdx" aria-hidden="true">/${pad2(i + 1)} — CH.${"ABCD"[i]}</div>
    <h3><span class="dnum">${pad2(i + 1)}</span><span class="dlbl"><span class="micro">DECK</span><span class="micro">CH.${pad2(i + 1)} · ${"ABCD"[i]}</span></span> <span class="onair">ON AIR</span> <span class="kbdMark" title="キー操作（Space・←→など）の対象">KEY</span> <span class="outDot ng" title="出力状態"></span></h3>
    <div class="monWrap brkWrap"><div class="monitor"><iframe allow="autoplay; encrypted-media" referrerpolicy="strict-origin-when-cross-origin" style="display:none"></iframe><canvas class="monFreeze" style="display:none"></canvas><div class="monshield"></div></div>
      <span class="brk tl"></span><span class="brk tr"></span><span class="brk bl"></span><span class="brk br"></span></div>
    <div class="title">未ロード</div>
    <div class="row"><input type="text" placeholder="YouTube URL / ID"><button class="loadbtn">LOAD</button><button data-act="eject" class="hold" title="長押しでデッキから映像を取り出す">⏏ 取出</button></div>
    <div class="row">BPM <input type="number" step="0.1" value="140">
      <button data-act="tapbpm" title="拍に合わせて連打するとBPMを測る">TAP BPM</button>
      Rate <span class="rate">-</span>
      <button data-act="sync" title="DJ BPM に速度を合わせ、LipSync のデッキの拍に揃える（汎用の VJ 映像用）">SYNC</button>
      <button data-act="tapsync" title="拍の頭で押すと、そこを小節頭として位相を合わせる">TAP SYNC</button>
      <span class="beatInd" title="今の拍（左端が1拍目）"><i class="b1"></i><i></i><i></i><i></i></span>
      <button data-act="beatreset" title="押した瞬間を1拍目にする（シーク・速度変更はしない）">拍リセット</button></div>
    <div class="row"><button data-act="lipsync" title="DJ出音にMVを自動追従させる（LipSyncブリッジが必要）">LIPSYNC OFF</button>
      <span class="lsState">-</span><span class="lsConf"><i></i></span>
      <span class="lsAssist" title="DJ が今の速度設定よりどれだけ速い／遅いか（BPM を揃え直す目安）"></span>
      <span class="lsOfs" title="この動画のずらし量（Z / X、Shift で細かく）">OFS +0.00s</span>
      <button data-act="lstap" title="今の映像が合っている瞬間に押すと、ずらし量をそこに合わせる">TAP OFS</button></div>
    <div class="row">速度微調整 <input type="range" min="50" max="150" value="100" data-trim list="ticks100"><span class="trimVal">100%</span>
      <button data-act="trimreset" title="微調整を100%に戻す">リセット</button></div>
    <div class="row transport"><button data-n="-5000">-5s</button><button data-n="-1000">-1s</button><button data-n="-100">-0.1s</button>
      <button data-act="toggle" title="再生／停止">▶</button>
      <button data-n="100">+0.1s</button><button data-n="1000">+1s</button><button data-n="5000">+5s</button></div>
    <div class="row"><div class="progress"><div class="progress-fill"></div></div><span class="time">0:00 / 0:00</span></div>
    <div class="row">音量 <input type="range" data-vol min="0" max="100" value="100" list="ticks0-50-100"><button data-act="mute">ミュート</button></div>
    <details class="more"><summary>FX・字幕</summary>
      <div class="row">FX 色相 <input type="range" data-hue min="0" max="360" value="0" list="ticksHue"> 彩度 <input type="range" data-sat min="0" max="200" value="100" list="ticks100"></div>
      <div class="row"><button data-fx="invert">反転</button><button data-fx="mono">モノクロ</button><button data-fx="mirror">ミラー</button>
        ズーム <input type="range" data-zoom min="100" max="200" value="100" list="ticks100"><button data-fx="reset">FXリセット</button></div>
      <div class="row"><button data-act="cc">字幕 OFF</button></div>
    </details>
    <details class="more"><summary>診断・復旧</summary>
      <div class="row"><button data-act="reloadmon" class="hold" title="長押しでモニターのプレイヤーを読み込み直す">プレイヤー再読込</button></div>
      <div class="row status" style="color:#9c9;font-size:12px"></div>
    </details>
    <div class="row meas" hidden></div>`;
  $("#decks").appendChild(el);
  d.el = el; d.titleEl = el.querySelector(".title"); d.urlInput = el.querySelector("input[type=text]");
  d.srcInput = el.querySelector("input[type=number]"); d.rateEl = el.querySelector(".rate"); d.statusEl = el.querySelector(".status"); d.measEl = el.querySelector(".meas"); d.meter = ytvjDriftMeter();
  d.iframe = el.querySelector(".monitor iframe");
  d.player = ytvjCreatePlayer(d.iframe, st => { if (d.engine) d.engine.onStateChange(st); });
  d.engine = ytvjCreateEngine({
    player: d.player, getSync: () => d.sync, freeze: false, healAudio: true,
    // Audio owner: the console monitor player. The console document
    // has user activation (LOAD clicks), so unMute/play-with-sound is
    // reliable here. The output player stays muted; both players are
    // corrected by the same DOM bridge, keeping audio/video offset
    // within a frame or two.
    applyAudio: sd => {
      if (!sd) return;
      const gain = (!sd.paused && !sd.muted) ? sd.volume : 0;
      d.player.setVolume(gain);
      if (gain > 0) d.player.unMute(); else d.player.mute();
    },
    applyCc: sd => { const c = (f, a) => d.player.cmd(f, a); if (sd && sd.ccOn) ytvjCaptionsOn(c); else ytvjCaptionsOffRepeat(c); },
    // Fresh load: restart the shared clock at 0 when the monitor first
    // plays, so load latency does not eat the video's opening seconds.
    // The clock starts when the video really plays: from 0, or, for a load
    // at a heard position (pool / Shazam), from where the music is now.
    onFirstPlay: () => {
      if (!d._freshLoad) return;
      d._freshLoad = false;
      const f = d._freshStart;
      rebase(d, { currentTime: f && f.pos > 0 ? f.pos + effRate(d) * (Date.now() - f.at) / 1000 : 0 });
      sendState();
    },
    // Trace: first report at the target (seek landing or bend convergence).
    onDomState: ds => {
      d.meter.sample(ds, d.sync);
      const tr = seekTraceFor(d);
      if (tr && !tr.conv && !ds.seeking && Math.abs(ds.pos - ytvjExpected(d.sync, Date.now())) < 0.05) { tr.conv = ytvjNow(); seekTraceMaybeDone(d); }
    },
    onSeekStart: () => { const tr = seekTraceFor(d); if (tr && !tr.cover) tr.cover = ytvjNow(); monSeekFreeze(i); },
    onSeekEnd: (sd, latencyMs, via) => {
      const tr = d._seekTrace; if (tr && !tr.land) { tr.land = ytvjNow(); tr.via = via; }
      monSeekUnfreeze(i);
      if (tr && !tr.unfreeze) { tr.unfreeze = ytvjNow(); seekTraceMaybeDone(d); }
      if (latencyMs) d._lastSeekMs = latencyMs;
    },
    // Bridge frame snapshot (press-moment frame): keep the latest;
    // if a seek freeze is showing, redraw it with this exact frame.
    onSnap: (data, at) => {
      const tr = d._seekTrace, recv = ytvjNow();
      ytvjSnapSource(data, img => {
        d._snapImg = ytvjSnapReplace(d._snapImg, img);
        if (d._monFrozen) {
          drawSnapToMon(d);
          if (tr && tr.press && at >= tr.press && !tr.snapShown) { tr.snapSent = at; tr.snapRecv = recv; tr.snapShown = ytvjNow(); }
        }
      });
    },
    // PROGRAM preview frame from the bridge (small, ~12fps): keep the
    // latest; the composite loop draws it with mixer state applied.
    onPvFrame: (data, cap) => {
      ytvjSnapSource(data, img => { d._pvImg = ytvjSnapReplace(d._pvImg, img); d._pvAt = Date.now(); d._pvCap = cap || d._pvAt; d._pvN = (d._pvN || 0) + 1; schedulePvDraw(); });
    },
    // Player reports its video ended: restart from the beginning. A
    // fallback (restartAtEnd normally acts first), and only when the
    // clock itself is near its end: an "ended" from a short or wrong
    // element duration mid-video must not throw the deck to 0:00.
    onEnded: () => {
      const exp = ytvjExpected(d.sync, Date.now()), dur = d.sync.duration || 0;
      if (exp > 1 && (!dur || exp >= dur - 2)) restartDeck(d, "ended", exp);
    }
  });
  d.player.onTrace = btr => { const tr = d._seekTrace; if (tr && !tr.bridge) { tr.bridge = btr; seekTraceMaybeDone(d); } };
  d.progEl = el.querySelector(".progress"); d.progFill = el.querySelector(".progress-fill"); d.timeEl = el.querySelector(".time");

  el.querySelector(".loadbtn").onclick = () => loadDeck(i, d.urlInput.value);
  d.urlInput.addEventListener("keydown", e => { if (e.key === "Enter") loadDeck(i, d.urlInput.value); });
  d.srcInput.addEventListener("input", () => { d.sourceBpm = parseFloat(d.srcInput.value) || d.sourceBpm; d.bpmManual = true; d.srcInput.classList.remove("auto"); applyDeck(i); saveDeckPrefs(d); });
  el.querySelector('[data-act="tapbpm"]').onclick = () => tapBpm(i);
  el.querySelector("[data-trim]").oninput = (e) => { d.trim = detent(e.target, [100], 3); el.querySelector(".trimVal").textContent = d.trim + "%"; applyDeck(i); sendStateSoon(); };
  el.querySelector('[data-act="trimreset"]').onclick = () => { d.trim = 100; el.querySelector("[data-trim]").value = 100; el.querySelector(".trimVal").textContent = "100%"; applyDeck(i); sendStateSoon(); };
  // Skip buttons fire on pointerdown (not click) so the seek starts
  // at press, saving the press-release interval.
  el.querySelectorAll("[data-n]").forEach(b => b.onpointerdown = () => nudge(i, parseInt(b.dataset.n)));
  el.querySelector('[data-act="sync"]').onclick = () => toggleSync(i);
  el.querySelector('[data-act="tapsync"]').onclick = () => tapSync(i);
  d.lsBtn = el.querySelector('[data-act="lipsync"]');
  d.lsStateEl = el.querySelector(".lsState");
  d.lsConfFill = el.querySelector(".lsConf i");
  d.lsBtn.onclick = () => toggleLipsync(i);
  d.lsAssistEl = el.querySelector(".lsAssist");
  d.lsOfsEl = el.querySelector(".lsOfs");
  el.querySelector('[data-act="lstap"]').onclick = () => lsTapOffset(i);
  el.querySelector("h3").onclick = () => selectDeck(i);
  el.querySelector("h3").title = "クリックで拡大／もう一度で戻す";
  el.querySelector(".title").onclick = () => selectDeck(i);
  d.toggleBtn = el.querySelector('[data-act="toggle"]');
  d.toggleBtn.onpointerdown = () => playPause(i, d.sync.paused);
  holdToFire(el.querySelector('[data-act="eject"]'), () => ejectDeck(i));
  wireDeckDrop(d, i);
  el.querySelector('[data-act="beatreset"]').onclick = () => beatReset(i);
  d.beatEls = [...el.querySelectorAll(".beatInd i")];
  holdToFire(el.querySelector('[data-act="reloadmon"]'), () => { d.engine.reload(); bc.postMessage({ t: "reloadDeck", deck: i }); });
  d.progEl.onpointerdown = e => {
    const dur = posOf(d).duration; if (!dur) return;
    const r = d.progEl.getBoundingClientRect();
    seekTo(i, dur * Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
  };
  el.querySelector("[data-vol]").addEventListener("input", e => setVolume(i, detent(e.target, [0, 50, 100], 3)));
  el.querySelector('[data-act="mute"]').onclick = () => toggleMute(i);
  el.querySelector('[data-act="cc"]').onclick = () => toggleCc(i);
  el.querySelector("[data-hue]").addEventListener("input", e => { d.fx.hue = detent(e.target, [0, 360], 6) % 360; e.target.value = d.fx.hue; applyFx(i); });
  el.querySelector("[data-sat]").addEventListener("input", e => { d.fx.sat = detent(e.target, [100], 4); applyFx(i); });
  el.querySelector("[data-zoom]").addEventListener("input", e => { d.fx.zoom = detent(e.target, [100], 3) / 100; applyFx(i); });
  d.monCanvas = el.querySelector(".monFreeze");
  el.querySelectorAll("[data-fx]").forEach(b => b.onclick = () => {
    const k = b.dataset.fx;
    if (k === "reset") { d.fx = { hue: 0, sat: 100, invert: false, mono: false, mirror: false, zoom: 1, blend: "normal", chromaK: 50 };
      syncMixerUI();
      el.querySelector("[data-hue]").value = 0; el.querySelector("[data-sat]").value = 100; el.querySelector("[data-zoom]").value = 100;
      el.querySelectorAll("[data-fx]").forEach(x => x.classList.remove("active"));
    } else { d.fx[k] = !d.fx[k]; b.classList.toggle("active", d.fx[k]); }
    applyFx(i);
  });
  return d;
}

// Rebase the shared syncData to a new position/rate and push it out.
// Every operation funnels through here; players correct toward the
// extrapolated position (small diffs glide by rate bending, large seek).
function rebase(d, patch) {
  const now = Date.now();
  d.sync.currentTime = ytvjExpected(d.sync, now);
  d.sync.baseTime = now;
  Object.assign(d.sync, patch || {});
  d.engine.syncNow();
  sendStateSoon();
}
function idealRate(d) { return d.sourceBpm > 0 && djBpm ? djBpm / d.sourceBpm : 1; }
function effRate(d) { return (d.syncOn ? idealRate(d) : 1) * (d.trim || 100) / 100; }
// Master beat clock for SYNC phase alignment (target BPM domain).
let masterStart = null;
// With LipSync following a deck whose beat is known, the master beat is
// that deck's beat (the DJ's beat): SYNC decks line up with the music.
function masterBeatsNow() {
  const ls = djBpmFrom >= 0 ? decks[djBpmFrom] : null;
  if (ls && ls.sync.id && ls.sourceBpm > 0) return (posOf(ls).pos - ls.phaseRef) * ls.sourceBpm / 60;
  if (masterStart == null || !djBpm) return 0;
  return (performance.now() - masterStart) / 1000 * djBpm / 60;
}
function alignMasterToDeck(d) {
  if (!djBpm) return;
  const deckBeats = (posOf(d).pos - d.phaseRef) * d.sourceBpm / 60;
  masterStart = performance.now() - deckBeats * 60 / djBpm * 1000;
}
// Follow the DJ: recompute once a second from the LipSync deck; SYNC
// decks change rate only when the BPM moved by more than 0.1.
function updateDjBpm() {
  const d = lsTarget >= 0 ? decks[lsTarget] : null;
  let v = null;
  if (d && d.sync.id && d.sourceBpm > 0 && lsLast && lsLast.state === "track") v = Math.round(d.sourceBpm * (lsLast.rate || 1) * 10) / 10;
  if (v == null) {
    setTxt($("#djSrc"), djBpm ? "（保持）" : "LipSync 追従で決まる");
    return;
  }
  djBpmFrom = lsTarget;
  setTxt($("#djSrc"), `D${lsTarget + 1} から`);
  if (djBpm == null || Math.abs(v - djBpm) > 0.1) {
    djBpm = v;
    decks.forEach((x, i) => { if (x.syncOn) applyDeck(i); });
    sendStateSoon();
  }
}
setInterval(updateDjBpm, 1000);
// The MV's tempo, measured by the bridge from its analysis: used unless
// the VJ set the BPM (TAP BPM / typed) or the bar head (TAP SYNC).
function applyMeasuredTempo(m) {
  decks.forEach((d, i) => {
    if (d.id !== m.id || !(m.bpm > 0)) return;
    if (!d.bpmManual) { d.sourceBpm = m.bpm; d.srcInput.value = m.bpm; d.srcInput.title = "自動で測った BPM（TAP BPM か入力で上書き）"; d.srcInput.classList.add("auto"); }
    if (!d.phaseManual && m.beat0 != null) d.phaseRef = m.beat0;
    applyDeck(i);
  });
}
function toggleSync(i) {
  const d = decks[i];
  d.syncOn = !d.syncOn;
  d.el.querySelector('[data-act="sync"]').classList.toggle("active", d.syncOn);
  if (d.syncOn) {
    // Phase-align this deck's bar head to the master clock, once, now.
    if (masterStart == null) alignMasterToDeck(d);
    else if (d.sourceBpm > 0) {
      const deckBeats = (posOf(d).pos - d.phaseRef) * d.sourceBpm / 60;
      let shift = ((masterBeatsNow() % 4) - (deckBeats % 4)) % 4;
      if (shift > 2) shift -= 4; if (shift < -2) shift += 4;
      let target = posOf(d).pos + shift * 60 / d.sourceBpm;
      if (target < 0) target += 4 * 60 / d.sourceBpm;
      seekTo(i, target);
    }
  }
  applyDeck(i);
  sendStateSoon();
}
function tapBpm(i) {
  // Measure this deck's BPM by tapping on the beat (last 8 taps averaged).
  const d = decks[i];
  const now = performance.now();
  if (d.taps.length && now - d.taps[d.taps.length - 1] > 2000) d.taps = [];
  d.taps.push(now);
  if (d.taps.length > 9) d.taps.shift();
  const b = d.el.querySelector('[data-act="tapbpm"]');
  if (d.taps.length >= 2) {
    const intervals = [];
    for (let k = 1; k < d.taps.length; k++) intervals.push(d.taps[k] - d.taps[k - 1]);
    const avg = intervals.reduce((a, x) => a + x, 0) / intervals.length;
    const bpm = Math.round(60000 / avg * 10) / 10;
    if (bpm >= 40 && bpm <= 300) {
      d.sourceBpm = bpm;
      d.bpmManual = true;
      d.srcInput.classList.remove("auto");
      d.srcInput.value = bpm;
      b.textContent = "TAP " + bpm;
      applyDeck(i);
      saveDeckPrefs(d);
      sendStateSoon();
    }
  } else b.textContent = "TAP…";
  clearTimeout(d._tapReset);
  d._tapReset = setTimeout(() => { b.textContent = "TAP BPM"; d.taps = []; }, 2500);
}
function tapSync(i) {
  // Manual phase sync: the tap moment becomes this deck's bar head.
  const d = decks[i];
  d.phaseRef = posOf(d).pos;
  d.phaseManual = true;
  saveDeckPrefs(d);
  if (d.syncOn) alignMasterToDeck(d);
  const b = d.el.querySelector('[data-act="tapsync"]');
  b.classList.add("active"); setTimeout(() => b.classList.remove("active"), 200);
  sendStateSoon();
}
// Beat reset (TAP SYNC aid): the press moment becomes beat 1 of this
// deck's grid. No seek and no rate change; the beat squares restart.
function beatReset(i) {
  const d = decks[i];
  d.phaseRef = posOf(d).pos;
  saveDeckPrefs(d);
  const b = d.el.querySelector('[data-act="beatreset"]');
  b.classList.add("active"); setTimeout(() => b.classList.remove("active"), 200);
  sendStateSoon();
}
// Slider detents: within radius of a common value the slider drops onto
// it; outside, it moves freely. Writes the snapped value back so the
// thumb follows. Returns the value to use.
function detent(el, points, radius) {
  const v = +el.value;
  for (const p of points) if (Math.abs(v - p) <= radius) { if (v !== p) el.value = p; return p; }
  return v;
}
function posOf(d) {
  // The extrapolated syncData position is the single reference for every
  // display and operation; player reports never feed back into it.
  return { pos: ytvjExpected(d.sync, Date.now()), duration: d.sync.duration || d.player.duration || 0, playing: !d.sync.paused };
}
function applyDeck(i) {
  const d = decks[i];
  d.rateEl.textContent = effRate(d).toFixed(4) + "x";
  rebase(d, { rate: effRate(d) });
}
function applyFx(i) {
  const d = decks[i];
  d.sync.fx = d.fx;
  // The deck's monitor shows the deck alone: its FX, but no blend mode or
  // chroma key (those combine it with the layers below, which only the
  // PROGRAM preview and the output have; on the deck's dark panel a
  // multiply or darken turned the monitor black).
  const own = ytvjFxFilter(d.fx), tf = ytvjFxTransform(d.fx);
  d.iframe.style.filter = own;
  d.iframe.style.transform = tf;
  d.iframe.style.mixBlendMode = "normal";
  if (d.monCanvas) { d.monCanvas.style.filter = own; d.monCanvas.style.transform = tf; }
  ytvjUpdateChromaFilter(d.fx, i);
  sendStateSoon();
}
function applyAudio(i) {
  // Audio comes from the console monitor player (user-activated
  // document, reliable unMute). Volume/mute travel via syncData; the
  // engine applies them to the monitor player each tick.
  const d = decks[i];
  d.sync.volume = d.volume;
  d.sync.muted = d.muted;
  d.engine.syncNow();
}
let audioTimer = null;
function scheduleAudio() {
  if (audioTimer) return;
  audioTimer = setTimeout(() => { audioTimer = null; decks.forEach((d, i) => applyAudio(i)); }, 80);
}
function setVolume(i, v) {
  const d = decks[i]; d.volume = v;
  applyAudio(i);
  sendStateSoon();
}
function toggleMute(i) {
  const d = decks[i]; d.muted = !d.muted;
  applyAudio(i);
  d.el.querySelector('[data-act="mute"]').classList.toggle("active", d.muted);
  sendStateSoon();
}
function toggleCc(i) {
  const d = decks[i]; d.ccOn = !d.ccOn;
  const b = d.el.querySelector('[data-act="cc"]');
  b.textContent = d.ccOn ? "字幕 ON" : "字幕 OFF";
  b.classList.toggle("active", d.ccOn);
  d.sync.ccOn = d.ccOn;
  d.engine.applyCc();
  sendStateSoon();
}
async function fetchTitle(url) {
  try {
    const r = await fetch("https://www.youtube.com/oembed?url=" + encodeURIComponent(url) + "&format=json");
    if (r.ok) return (await r.json()).title || "";
  } catch (e) {}
  return "";
}
// v6 load: resident embed player per deck (no youtube.com tab, so no
// watch-page ads). The console monitor and the output player both sync
// to the shared syncData; the output player carries the audio.
async function loadDeck(i, raw, startAt) {
  const d = decks[i];
  const id = ytvjVid(raw);
  if (!id || id.length < 6) { d.statusEl.textContent = "URLを入れてね"; return; }
  d.id = id; d.url = "https://www.youtube.com/watch?v=" + id;
  d.statusEl.textContent = "読み込み中…";
  const saved = await chrome.storage.local.get("v_" + id);
  const pref = saved["v_" + id];
  // A new video starts with its own bar-head phase (0 until tapped).
  d.phaseRef = pref && pref.phaseRef || 0;
  d.cues = pref && pref.cues || {};
  d.lsOffset = pref && pref.lsOffset || 0;
  if (pref) { d.sourceBpm = pref.sourceBpm || d.sourceBpm; d.srcInput.value = d.sourceBpm; }
  // Set by hand earlier: keep it; otherwise the bridge's measurement
  // (sent with 'ready') fills it in.
  d.bpmManual = !!(pref && pref.bpmManual);
  d.phaseManual = !!(pref && pref.phaseManual);
  d.srcInput.classList.remove("auto");
  const known = lsRefs[id];
  if (known && known.bpm > 0) {
    if (!d.bpmManual) { d.sourceBpm = known.bpm; d.srcInput.value = known.bpm; d.srcInput.classList.add("auto"); }
    if (!d.phaseManual && known.beat0 != null) d.phaseRef = known.beat0;
  }
  d.sync = { id, currentTime: Math.max(0, startAt || 0), baseTime: Date.now(), rate: effRate(d), paused: false, duration: 0, volume: d.volume, muted: d.muted, ccOn: d.ccOn, fx: d.fx, loop: null, loopStart: 0, loopEnd: 0 };
  d._freshLoad = true;
  d._freshStart = { pos: Math.max(0, startAt || 0), at: Date.now() };
  // The previous video's frame must not cover this one's first seek.
  d._snapImg = ytvjSnapReplace(d._snapImg, null);
  d.iframe.style.display = "block";
  d.engine.load(id, Math.max(0, startAt || 0));
  applyFx(i);
  applyPreviewState();
  d.title = await fetchTitle(d.url);
  d.titleEl.textContent = d.title || d.url;
  pushHistory(d);
  d.rateEl.textContent = effRate(d).toFixed(4) + "x";
  sendState();
  d.statusEl.textContent = "ロード完了";
  lsSend({ type: "prefetch", id });
  if (i === lsTarget) { lsSend({ type: "video", id }); lsSend({ type: "relock" }); }
  lsShowState();
}
// History (A9): pinned entries stay on top and are never trimmed by the
// 100-entry cap or by "clear"; each entry shows the video's thumbnail
// (YouTube's public thumbnail URL, displayed only).
function saveHistory() {
  const pinned = history.filter(h => h.pinned), rest = history.filter(h => !h.pinned);
  history = pinned.concat(rest.slice(0, Math.max(0, 100 - pinned.length)));
  chrome.storage.local.set({ ytjHistory: history });
  renderHistory();
}
function pushHistory(d) {
  const prev = history.find(h => h.id === d.id);
  history = history.filter(h => h.id !== d.id);
  history.unshift({ id: d.id, url: d.url, title: d.title || d.url, sourceBpm: d.sourceBpm, ts: Date.now(), pinned: !!(prev && prev.pinned) });
  saveHistory();
}
function renderHistory() {
  const box = $("#historyList"); box.innerHTML = "";
  if (!history.length) { box.innerHTML = "<p style='color:#b9b9c6'>まだ履歴がないよ。LOADするとここに溜まる。</p>"; return; }
  history.forEach(h => {
    const div = document.createElement("div"); div.className = "hist-item" + (h.pinned ? " pinned" : "");
    div.innerHTML = `<img class="thumb" loading="lazy" alt=""><div class="meta"><div class="t"></div><div class="u"></div>
      <div>${[0,1,2,3].map(i=>`<button data-deck="${i}">D${i+1}へ</button>`).join(" ")} <button data-pin="1" title="ピン留めすると上に固定され、全削除でも消えない">${h.pinned ? "ピン解除" : "ピン"}</button> <button data-pool="1" title="プール（曲の特定用）に追加">＋POOL</button> <button data-del="1">削除</button></div></div>`;
    div.querySelector(".thumb").src = "https://i.ytimg.com/vi/" + encodeURIComponent(h.id) + "/mqdefault.jpg";
    div.querySelector(".t").textContent = h.title;
    div.querySelector(".u").textContent = h.url;
    div.querySelector("[data-pin]").onclick = () => { h.pinned = !h.pinned; history = history.filter(x => x.pinned).concat(history.filter(x => !x.pinned)); saveHistory(); };
    div.querySelectorAll("[data-deck]").forEach(b => b.onclick = () => {
      const i = parseInt(b.dataset.deck);
      while (decks.length <= i) addDeck();
      decks[i].urlInput.value = h.url; decks[i].sourceBpm = h.sourceBpm || decks[i].sourceBpm; decks[i].srcInput.value = decks[i].sourceBpm;
      loadDeck(i, h.url);
    });
    div.querySelector("[data-pool]").onclick = e => {
      if (!lsWs) { e.target.textContent = "ブリッジ未接続"; return; }
      poolAdd([{ id: h.id, title: h.title || "" }]);
      e.target.textContent = "✓ POOL";
      e.target.disabled = true;
    };
    div.querySelector("[data-del]").onclick = () => { history = history.filter(x => x.id !== h.id); saveHistory(); };
    box.appendChild(div);
  });
}
let selectedDeck = -1;
function selectDeck(i) {
  selectedDeck = (selectedDeck === i) ? -1 : i;
  applyDeckLayout();
}
function applyDeckLayout() {
  const grid = $("#decks");
  decks.forEach((d, j) => d.el.classList.toggle("selected-deck", j === selectedDeck));
  if (selectedDeck < 0 || !window.matchMedia("(min-width:1251px)").matches) { grid.style.gridTemplateColumns = ""; return; }
  grid.style.gridTemplateColumns = decks.map((_, j) => (j === selectedDeck ? "1.9fr" : "1fr")).join(" ");
}
window.addEventListener("resize", applyDeckLayout);
// Keyboard target (A10): Space, arrows, S/F/V... act on activeDeck,
// which follows the most visible deck or the last 1-4 key. Mark it.
function markKbdTarget() { decks.forEach((d, j) => d.el.classList.toggle("kbd-target", j === activeDeck)); }
function refreshMix() {
  activeDeck = maxEffDeck();
  markKbdTarget();
  applyPreviewState();
  decks.forEach((d, i) => {
    const eff = ytvjEffOpacity(mix, i);
    d.el.classList.toggle("onair-deck", eff > 0.02);
    // The number box holds the fader value (what typing sets); when
    // bypass/solo override it, it dims and its tooltip gives the real %.
    const val = document.querySelector(`[data-mchval="${i}"]`);
    if (val) {
      const fv = String(Math.round(mix.ch[i] * 100));
      if (val.value !== fv && document.activeElement !== val) val.value = fv;
      val.classList.toggle("overridden", Math.abs(eff - mix.ch[i]) > 0.001);
      val.title = `透明度（数値を入れて Enter）／実効 ${Math.round(eff * 100)}%`;
    }
  });
  scheduleAudio();
  sendStateSoon();
}
function syncMixerUI() {
  decks.forEach((d, i) => {
    const s = document.querySelector(`[data-mch="${i}"]`);
    if (s) s.value = Math.round(mix.ch[i] * 100);
    const bp = document.querySelector(`[data-bypass="${i}"]`);
    if (bp) { bp.classList.toggle("active", !!mix.bypass[i]); bp.closest(".mch").classList.toggle("bypassed", !!mix.bypass[i]); }
    const so = document.querySelector(`[data-solo="${i}"]`);
    if (so) so.classList.toggle("active", mix.solo === i);
    const bs = document.querySelector(`[data-blend="${i}"]`);
    if (bs) bs.value = d.fx.blend;
    const cs = document.querySelector(`[data-chroma="${i}"]`);
    if (cs) cs.value = d.fx.chromaK;
  });
}
const BLEND_OPTIONS = [
  ["normal", "通常"], ["screen", "スクリーン"], ["multiply", "乗算"],
  ["difference", "差分"], ["overlay", "オーバーレイ"], ["lighten", "明るく比較"],
  ["darken", "暗く比較"], ["chroma-green", "クロマ緑"], ["chroma-blue", "クロマ青"]
];
function buildMixer() {
  const wrap = $("#mixerChannels");
  // Rows read as a stack: the top layer (highest deck) first.
  wrap.innerHTML = decks.map((d, i) => `
    <div class="mch" data-layer="${i}" style="--c:${COLORS[i]}">
      <div class="mchName"><span class="lchip"></span><span class="lnum">${pad2(i + 1)}</span><span class="lname">DECK</span></div>
      <input type="range" min="0" max="100" value="${Math.round(mix.ch[i] * 100)}" data-mch="${i}" title="透明度" list="ticks0-50-100">
      <label class="mchVal"><input type="number" min="0" max="100" step="1" value="${Math.round(mix.ch[i] * 100)}" data-mchval="${i}" title="透明度（数値を入れて Enter）">%</label>
      <select class="blendSel" data-blend="${i}" title="合成モード">${BLEND_OPTIONS.map(([v, l]) => `<option value="${v}"${d.fx.blend === v ? " selected" : ""}>${l}</option>`).join("")}</select>
      <input type="range" class="chromaRange" data-chroma="${i}" min="0" max="100" value="${d.fx.chromaK}" title="クロマキーの強さ" list="ticks50">
      <button data-bypass="${i}" title="このレイヤーを出さない（フェーダー値は保持）">BYP</button>
      <button data-solo="${i}" title="このレイヤーだけを出す（もう一度押すと解除）">SOLO</button>
    </div>`).reverse().join("");
  wrap.querySelectorAll("[data-mch]").forEach((s) => {
    s.oninput = () => { mix.ch[+s.dataset.mch] = detent(s, [0, 50, 100], 3) / 100; refreshMix(); };
  });
  // Typed % applies on Enter or blur ("change"); a bad entry reverts.
  wrap.querySelectorAll("[data-mchval]").forEach((n) => {
    n.onchange = () => {
      const j = +n.dataset.mchval, v = Math.round(+n.value);
      if (n.value !== "" && Number.isFinite(v)) mix.ch[j] = Math.max(0, Math.min(100, v)) / 100;
      syncMixerUI(); refreshMix();
    };
    n.onkeydown = (e) => { if (e.key === "Enter") n.blur(); };
  });
  wrap.querySelectorAll("[data-blend]").forEach((s) => {
    s.onchange = () => { decks[+s.dataset.blend].fx.blend = s.value; applyFx(+s.dataset.blend); };
  });
  wrap.querySelectorAll("[data-chroma]").forEach((s) => {
    s.oninput = () => { decks[+s.dataset.chroma].fx.chromaK = detent(s, [50], 4); applyFx(+s.dataset.chroma); };
  });
  wrap.querySelectorAll("[data-bypass]").forEach((b) => {
    b.onclick = () => { const j = +b.dataset.bypass; mix.bypass[j] = !mix.bypass[j]; syncMixerUI(); refreshMix(); };
  });
  wrap.querySelectorAll("[data-solo]").forEach((b) => {
    b.onclick = () => { const j = +b.dataset.solo; mix.solo = mix.solo === j ? -1 : j; syncMixerUI(); refreshMix(); };
  });
  syncMixerUI();
}
function addDeck() {
  if (decks.length >= 4) return;
  makeDeck(decks.length);
  buildMixer();
  refreshMix();
  sendStateSoon();
}
function playPause(i, play) {
  // Pause is a syncData flag: the console monitor pauses for real and the
  // output player freeze-pauses on the same flag, so both stop together.
  const d = decks[i];
  lsManual(i);
  rebase(d, { paused: !play });
  sendState();
}
function seekTo(i, t) {
  const d = decks[i];
  seekTraceBegin(d);
  lsManual(i);
  rebase(d, { currentTime: Math.max(0, t) });
  sendState();
}
function nudge(i, ms) { seekTo(i, posOf(decks[i]).pos + ms / 1000); }
function ejectDeck(i) {
  const d = decks[i];
  d.id = null;
  d.sync = { id: null, currentTime: 0, baseTime: Date.now(), rate: 1, paused: false, duration: 0, volume: d.volume, muted: d.muted, ccOn: d.ccOn, fx: d.fx, loop: null, loopStart: 0, loopEnd: 0 };
  d.player.stopVideo();
  d.iframe.style.display = "none";
  d.titleEl.textContent = "";
  d.urlInput.value = "";
  d.progFill.style.transform = "scaleX(0)"; d._progW = "scaleX(0)";
  d.timeEl.textContent = "0:00 / 0:00"; d._timeText = "0:00 / 0:00";
  d.cues = { 1: null, 2: null, 3: null, 4: null };
  d._snapImg = ytvjSnapReplace(d._snapImg, null);
  applyPreviewState();
  sendState();
}
// Loop was removed in Phase 4 (no UI, no keys). syncData still carries
// loop: null, loopStart: 0, loopEnd: 0, so the engine/bridge wrap
// checks stay inert.
// Duration discovery: fill syncData.duration from the monitor player so
// extrapolation clamps and the progress bar is right in both windows.
setInterval(() => {
  decks.forEach(d => {
    // The monitor element's duration (never an ad's) is the truth: it
    // also corrects a value taken earlier (an ad, or a provisional one),
    // instead of keeping the first value for good.
    if (d.sync.id && d.player.duration > 1 && Math.abs(d.player.duration - (d.sync.duration || 0)) > 0.5) setDuration(d, d.player.duration);
    // Live diagnostics: player state as the bridge sees it. Lets the
    // user report exact values (muted? volume? buffering?) after a
    // skip instead of describing symptoms from memory.
    if (d.sync.id && d.player.domState) {
      const ds = d.player.domState;
      d.statusEl.textContent = `rs${ds.readyState} ${ds.seeking ? "seek中" : ds.paused ? "停止" : "再生"}${ds.ad ? " 広告中" : ""} muted:${ds.muted ? "YES" : "no"} vol:${Number(ds.volume).toFixed(2)} 着地:${d._lastSeekMs || "-"}ms 長さ:${(d.sync.duration || 0).toFixed(1)}${d._lastRestart ? " 頭戻し:" + d._lastRestart : ""}${d._seekTraceLine ? " | " + d._seekTraceLine : ""}`;
    }
  });
}, 500);

// Beat / progress display: rAF-aligned direct DOM updates (the approach
// youtube-vj uses for its seek bar), so motion stays frame-smooth.
// Writes happen only when a value changes (the time text once a second,
// the bar in 0.05% steps), so most frames touch no DOM; the bar moves
// by transform, so its updates cause no layout in the page hosting the
// monitor players.
// End of video -> back to the start. The console owns the clock, so it
// decides from the clock, not from a player's "ended" report: the bridge
// used to call play() on the ended video, restarting it locally before
// the report went out, and the clock then stayed at the end while the
// players ran from 0 (seen as "Deck 3 does not loop").
// The clock alone is not enough: a wrong (short) duration would send the
// deck to 0:00 mid-video (user report on v6.11: a skip past ~80% went
// back to the start). So the monitor must agree it is at the end (or be
// silent for 3s, in case it is stuck).
function restartAtEnd(d) {
  const s = d.sync;
  if (!s.id || s.paused || !(s.duration > 1)) { d._atEndSince = 0; return; }
  const exp = ytvjExpected(s, Date.now());
  if (exp < s.duration - 0.03) { d._atEndSince = 0; return; }
  const ds = d.player.domBridge && d.player.domState;
  // The element knows the video is longer: the stored duration was
  // wrong. Fix it and keep playing instead of restarting.
  if (ds && !ds.ad && ds.duration > s.duration + 0.5) { setDuration(d, ds.duration); d._atEndSince = 0; return; }
  if (!d._atEndSince) d._atEndSince = Date.now();
  const monitorAtEnd = !ds || ds.ad ? true : ds.ended || ds.pos >= s.duration - 1.0;
  if (monitorAtEnd || Date.now() - d._atEndSince > 3000) restartDeck(d, monitorAtEnd ? "end" : "end-timeout", exp);
}
function restartDeck(d, why, exp) {
  const ds = d.player.domState;
  // Kept for the 診断 line: why the deck went back to 0:00.
  d._lastRestart = `${why} ${exp.toFixed(1)}/${(d.sync.duration || 0).toFixed(1)} el:${ds ? Number(ds.pos).toFixed(1) + "/" + Number(ds.duration).toFixed(1) + (ds.ad ? " ad" : "") : "-"}`;
  d._atEndSince = 0;
  rebase(d, { currentTime: 0 });
  sendState();
}
function setDuration(d, dur) { d.sync.duration = dur; sendStateSoon(); }
setInterval(() => decks.forEach(restartAtEnd), 250);
(function beatLoop() {
  decks.forEach(d => {
    restartAtEnd(d);
    const p = posOf(d);
    // Unified play/pause toggle reflects the deck's current state.
    if (d.toggleBtn) {
      const label = d.sync.paused ? "▶" : "⏸";
      if (d.toggleBtn.textContent !== label) { d.toggleBtn.textContent = label; d.toggleBtn.classList.toggle("active", !d.sync.paused); }
    }
    if (p.duration > 0) {
      // scaleX, not width: a transform change needs no layout pass.
      const w = "scaleX(" + Math.round(Math.min(1, p.pos / p.duration) * 2000) / 2000 + ")";
      if (w !== d._progW) { d._progW = w; d.progFill.style.transform = w; }
    }
    const t = ytvjFmt(p.pos) + " / " + ytvjFmt(p.duration);
    if (t !== d._timeText) { d._timeText = t; d.timeEl.textContent = t; }
    // Beat squares: touch the DOM only when the beat changes.
    if (d.beatEls) {
      const beat = d.sync.id && d.sourceBpm > 0 ? ((Math.floor((p.pos - d.phaseRef) * d.sourceBpm / 60) % 4) + 4) % 4 : -1;
      if (beat !== d._beat) {
        if (d._beat >= 0) d.beatEls[d._beat].classList.remove("on");
        if (beat >= 0) d.beatEls[beat].classList.add("on");
        d._beat = beat;
      }
    }
  });
  requestAnimationFrame(beatLoop);
})();

// ---- Monitor seek freeze-frame ----
// The bridge's press-moment frame (ImageBitmap) covers the monitor at
// once, so seek buffering (black frame) never shows on the Deck. There
// is no capture fallback: tabCapture cannot target extension pages.
function drawSnapToMon(d) {
  if (!d._snapImg || !d.monCanvas) return false;
  ytvjDrawSnap(d.monCanvas, d._snapImg);
  d.monCanvas.style.display = "block";
  return true;
}
function monSeekFreeze(i) {
  const d = decks[i];
  if (!d || !d.monCanvas || d.sync.paused) return;
  drawSnapToMon(d);
  d._monFrozen = true;
  clearTimeout(d._monFreezeTimer);
  // Safety release only; normal release is seek landing (onSeekEnd).
  d._monFreezeTimer = setTimeout(() => monSeekUnfreeze(i), 6000);
}
function monSeekUnfreeze(i) {
  const d = decks[i];
  if (!d || !d.monCanvas) return;
  d._monFrozen = false;
  d.monCanvas.style.display = "none";
}

// ---- LipSync (audio-matching sync via local bridge) ----
// docs/phase5-lipsync-spec.md 9. The bridge (lipsync-bridge/, on this PC)
// hears the DJ through an input device, matches it against the MV's own
// audio and streams a 30Hz clock: the MV time being heard now. Roles:
// the human sets the BPM (TAP BPM / SYNC / trim = the base rate); the
// clock only fixes the position (seek beyond 0.6s, confirmed twice) and
// assists the tempo by trimming the rate within +-8% of the base (P
// control with a 12ms dead zone). Low confidence never touches the deck.
const LS_JUMP_S = 0.6, LS_DEAD_S = 0.012, LS_KP = 0.6, LS_MAX_CORR = 0.08, LS_MIN_CONF = 0.4;
let lsWs = null, lsTarget = -1, lsHoldUntil = 0, lsLastClockAt = 0;
let lsCalibMs = 0, lsJumpCount = 0, lsLastRateAt = 0, lsAssisting = false, lsDjPct = null;
let lsLast = null;          // newest clock {pos, rate, at, state}
const lsRefs = {};          // video id -> {state, code, msg}
function lsArmed() { return lsTarget >= 0; }
function lsSend(o) { if (lsWs && lsWs.readyState === 1) lsWs.send(JSON.stringify(o)); }
function lsSetDot(s) { const el = document.querySelector("#lsDot"); if (el) el.className = "lsDot " + s; }
// Always try to reach the bridge (quietly, every 5s): references are
// prefetched for every LOADed deck before LIPSYNC is switched on.
// The bridge listens on the first free of these ports (another program
// on the PC may hold 8765). Chrome's launch tells the port; otherwise the
// console asks each port for /ytvj, which only the bridge answers.
// Bridges before 0.4.2 cannot be asked (they answer 426, as any
// WebSocket server does): 8765 is tried last unless another program
// clearly answered there.
const LS_PORTS = [8765, 28765, 38765];
let lsPort = null, lsFinding = false;
async function lsFindPort() {
  let other8765 = false;
  for (const p of LS_PORTS) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/ytvj`, { cache: "no-store", signal: AbortSignal.timeout(1000) });
      if (r.ok && (await r.text()).startsWith("ytvj-lipsync")) return p;
      if (p === 8765 && r.status !== 426) other8765 = true;
    } catch (e) { /* nothing there */ }
  }
  return other8765 ? null : 8765;
}
async function lsConnect() {
  if (lsWs || lsFinding) return;
  lsFinding = true;
  const found = lsPort ? null : await lsFindPort();
  lsFinding = false;
  // Chrome's launch may have told the port while the ports were asked.
  const port = lsPort || found;
  if (lsWs || !port) return;
  try { lsWs = new WebSocket(`ws://127.0.0.1:${port}`); lsWs._port = port; } catch (e) { lsWs = null; return; }
  lsWs.onopen = () => {
    lsSetDot("on");
    $("#poolDrawer").classList.add("online");
    // Introduce ourselves: the bridge registers this extension so that
    // opening the console starts it next time (Native Messaging).
    lsSend({ type: "hello", ext: chrome.runtime.id });
    lsBridgeShow("接続中");
    lsSend({ type: "devices" });
    decks.forEach(d => { if (d.id) lsSend({ type: "prefetch", id: d.id }); });
    const d = decks[lsTarget];
    if (d && d.id) { lsSend({ type: "video", id: d.id }); lsSend({ type: "relock" }); }
  };
  lsWs.addEventListener("open", () => { lsWs._opened = true; });
  lsWs.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.type === "clock") lsOnClock(m);
    else if (m.type === "ref") { lsRefs[m.id] = { state: m.state, code: m.code, msg: m.msg, bpm: m.bpm, beat0: m.beat0 }; lsShowState(); if (m.state === "ready" && m.bpm) applyMeasuredTempo(m); }
    else if (m.type === "level") lsShowLevel(m);
    else if (m.type === "devices") lsShowDevices(m);
    else if (m.type === "pool") poolShow(m);
    else if (m.type === "pool-error") {
      // Unclassified failures show yt-dlp's own words (for a report).
      const known = m.code && m.code !== "other" && LS_REF_ERR[m.code];
      setTxt($("#poolMsg"), "再生リスト: " + (known || ("取得失敗" + (m.msg ? `（${m.msg.split("\n").pop().slice(-160)}）` : ""))));
    }
    else if (m.type === "detect") detectShow(m);
    else if (m.type === "bridge-info") lsBridgeVer = m.version, lsBridgeShow(`接続中 v${m.version}${m.native ? "（自動起動）" : ""}`);
    else if (m.type === "shazam") shazamShow(m);
    else if (m.type === "shazam-progress") { if (m.req === shazamReq && shazamBusy) shzSay(`聞き取り中… ${m.sec}秒`); }
    else if (m.type === "shazam-state") { shazamAuto = !!m.on; shazamAutoBtnShow(); }
    else if (m.type === "phone-info") phoneShow(m);
    else if (m.type === "detect-stats") detectStatsShow(m);
    else if (m.type === "detect-state") { detectOn = !!m.on; detectBtnShow(); if (!detectOn) detectShow({ id: null }); }
  };
  lsWs.onclose = () => {
    const was = lsWs;
    lsWs = null; lsSetDot("off");
    // Forget the port only when a bridge was really there and went away
    // (a failed try must not drop the port Chrome's launch told).
    if (was && was._opened) lsPort = null;
    lsShowState(); $("#poolDrawer").classList.remove("online"); detectShow({ id: null });
    if (lsNativeState !== "missing") lsBridgeShow(`未接続（ポート${was && was._port}）`);
    // A bridge that went away (closed, crashed) is started again.
    if (was && was._opened) setTimeout(lsTryNative, 1500);
  };
  lsWs.onerror = () => { try { lsWs.close(); } catch (e) {} };
}
setInterval(lsConnect, 5000);
lsConnect();
// Auto-start (Native Messaging): if no bridge answers, ask Chrome to
// start the registered one. The open port keeps it alive while this
// console is open; it leaves by itself a minute after the console goes.
// "Not found" means it was never installed/registered: say so.
let lsNative = null, lsNativeState = "";
function lsBridgeShow(t) { setTxt($("#lsBridgeStatus"), t); }
function lsTryNative() {
  if ((lsWs && lsWs.readyState === 1) || lsNative || !chrome.runtime.connectNative) return;
  try { lsNative = chrome.runtime.connectNative("com.ytvj.lipsync"); }
  catch (e) { lsNative = null; lsNativeState = "missing"; lsBridgeShow("未導入（update.bat を実行）"); return; }
  lsNativeState = "starting";
  lsBridgeShow("起動中…");
  lsNative.onMessage.addListener(m => {
    if (m && (m.type === "started" || m.type === "already")) {
      lsNativeState = "running";
      if (m.port) lsPort = m.port;
      lsBridgeShow(`起動した（ポート${m.port || "?"}）→ 接続中…`);
      setTimeout(lsConnect, 200);
    }
    // Every port is held by other programs (or reserved by Windows).
    else if (m && m.type === "port-blocked") { lsNativeState = "missing"; lsBridgeShow(`ポート${(m.ports || [m.port]).join("/")}が他のプログラムに使われていて起動できない`); }
  });
  lsNative.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError && chrome.runtime.lastError.message || "";
    lsNative = null;
    // The reason and this console's id, on hover (for a problem report).
    $("#lsBridgeStatus").title = err ? `${err} / ID ${chrome.runtime.id}` : "";
    if (lsNativeState === "missing") return;   // reason already shown
    if (/not found|forbidden/i.test(err)) { lsNativeState = "missing"; if (!lsWs) lsBridgeShow("未導入（update.bat を実行）"); }
    else lsNativeState = "";
  });
}
setTimeout(() => { if (!lsWs || lsWs.readyState !== 1) lsTryNative(); }, 1500);
const LS_REF_ERR = { decode: "音声を読めない（デコード失敗）", mix: "YouTube の「ミックス」は使えない（普通の再生リストにしてね）", empty: "動画が見つからない（非公開の再生リストなど）", age: "年齢制限で取得できない", unavailable: "動画を取得できない", ytdlp: "yt-dlp を更新して", runtime: "Deno（JS実行環境）が必要", rate: "YouTube の制限（自動で再試行）", other: "取得失敗" };
// Deck line: what the LIPSYNC deck is doing, in words.
function lsShowState() {
  decks.forEach((d, i) => {
    if (!d.lsStateEl) return;
    let t = "-";
    if (i === lsTarget) {
      const r = d.id && lsRefs[d.id];
      if (!lsWs) t = "ブリッジ未接続";
      else if (lsLastClockAt && Date.now() - lsLastClockAt > 1500) t = "ブリッジ喪失";
      else if (!r || r.state === "loading") t = "MV音声を解析中…";
      else if (r.state === "error") t = "参照: " + (LS_REF_ERR[r.code] || LS_REF_ERR.other);
      else if (!lsLast || lsLast.state === "wait") t = "照合待ち";
      else if (lsLast.state === "track") t = lsLast.playing ? "追従中" : "DJ停止中";
      else t = "音声を照合中…";
    }
    setTxt(d.lsStateEl, t);
    if (d.lsAssistEl) setTxt(d.lsAssistEl, i === lsTarget && lsDjPct != null && lsLast && lsLast.state === "track" ? `DJ ${lsDjPct >= 0 ? "+" : ""}${lsDjPct.toFixed(1)}%` : "");
    if (d.lsOfsEl) setTxt(d.lsOfsEl, `OFS ${(d.lsOffset || 0) >= 0 ? "+" : ""}${(d.lsOffset || 0).toFixed(2)}s`);
  });
}
function lsSetTarget(i) {
  decks.forEach((x, j) => {
    x.lipsync = j === i;
    if (x.lsBtn) { x.lsBtn.textContent = x.lipsync ? "LIPSYNC ON" : "LIPSYNC OFF"; x.lsBtn.classList.toggle("active", x.lipsync); }
    if (!x.lipsync && x.lsConfFill) x.lsConfFill.style.width = "0%";
  });
  lsTarget = i;
  lsHoldUntil = Date.now() + 500; // ignore stale clocks from the old target
  lsJumpCount = 0; lsLast = null; lsDjPct = null;
  const d = decks[i];
  if (d && d.id) { lsSend({ type: "video", id: d.id }); lsSend({ type: "relock" }); }
  lsShowState();
}
// Back to the human's rate when LipSync stops assisting.
function lsRestoreBase(d) {
  if (lsAssisting && d && d.sync.id) { rebase(d, { rate: effRate(d) }); sendStateSoon(); }
  lsAssisting = false;
}
function toggleLipsync(i) {
  if (lsTarget === i) {
    lsRestoreBase(decks[i]);
    lsSetTarget(-1);
    return;
  }
  if (lsTarget >= 0) lsRestoreBase(decks[lsTarget]);
  lsSetTarget(i);
  lsConnect();
}
function lsManual(i) {
  // Manual transport ops win briefly; ask the bridge to re-search.
  if (i === lsTarget) { lsHoldUntil = Date.now() + 3000; lsJumpCount = 0; lsSend({ type: "relock" }); }
}
function lsOnClock(m) {
  const now = Date.now();
  lsLastClockAt = now;
  lsLast = { pos: m.pos, rate: m.rate, at: now, state: m.state, playing: m.playing };
  const d = decks[lsTarget];
  if (!d || !d.id) return;
  d.lsConfFill.style.width = Math.round(Math.min(1, m.conf || 0) * 100) + "%";
  const base = effRate(d);
  if (m.state === "track" && m.rate > 0) {
    const pct = (m.rate / base - 1) * 100;
    lsDjPct = lsDjPct == null ? pct : lsDjPct + (pct - lsDjPct) * 0.1;
  }
  if (now < lsHoldUntil || m.hold || m.state !== "track" || (m.conf || 0) < LS_MIN_CONF) {
    lsJumpCount = 0;
    lsRestoreBase(d);
    return;
  }
  const target = m.pos + lsCalibMs / 1000 + (d.lsOffset || 0);
  if (!m.playing) {
    if (!d.sync.paused) { rebase(d, { paused: true }); sendState(); }
    return;
  }
  const err = ytvjExpected(d.sync, now) - target; // >0: the video is ahead
  if (Math.abs(err) > LS_JUMP_S) {
    // Two consecutive clocks must agree on a big jump, so one noisy
    // correlation peak cannot yank the deck.
    if (++lsJumpCount < 2) return;
    lsJumpCount = 0;
    rebase(d, { currentTime: Math.max(0, target), rate: base, paused: false });
    lsAssisting = false;
    sendState();
    return;
  }
  lsJumpCount = 0;
  const e = Math.abs(err) <= LS_DEAD_S ? 0 : err - Math.sign(err) * LS_DEAD_S;
  const corr = Math.max(-LS_MAX_CORR, Math.min(LS_MAX_CORR, -LS_KP * e));
  const rate = base * (1 + corr);
  const patch = {};
  if (d.sync.paused) patch.paused = false;
  if (Math.abs(rate - d.sync.rate) > 0.0015 && now - lsLastRateAt >= 100) { patch.rate = rate; lsLastRateAt = now; }
  if (Object.keys(patch).length) { rebase(d, patch); sendStateSoon(); lsAssisting = corr !== 0; }
}
// Offset per video: Z/X (+-0.1s, Shift +-0.02s) or TAP OFS ("the video is
// right now"). Saved with the video's BPM and bar head.
function lsNudgeOffset(delta) {
  const d = decks[lsTarget];
  if (!d || !d.id) return;
  d.lsOffset = Math.round(((d.lsOffset || 0) + delta) * 1000) / 1000;
  saveDeckPrefs(d);
  lsShowState();
}
function lsTapOffset(i) {
  const d = decks[i];
  if (i !== lsTarget || !d.id || !lsLast || lsLast.state !== "track" || Date.now() - lsLast.at > 1000) return false;
  const now = Date.now();
  const heard = lsLast.pos + lsLast.rate * (now - lsLast.at) / 1000;
  d.lsOffset = Math.round((ytvjExpected(d.sync, now) - heard - lsCalibMs / 1000) * 1000) / 1000;
  saveDeckPrefs(d);
  lsShowState();
  return true;
}
// Input device and level (the 詳細 menu).
function lsShowDevices(m) {
  const sel = $("#lsDevice");
  if (!sel) return;
  sel.innerHTML = `<option value="">既定の入力</option>` + (m.list || []).map(x => `<option value="${x.id}">${String(x.name).replace(/[<&>"]/g, "")}${x.default ? "（既定）" : ""}</option>`).join("");
  sel.value = m.current == null ? "" : String(m.current);
  setTxt($("#lsDevErr"), m.error ? "入力: " + m.error : "");
}
function lsShowLevel(m) {
  const fill = $("#lsLevel i");
  if (fill) fill.style.transform = `scaleX(${Math.max(0, Math.min(1, (m.db + 60) / 60))})`;
  setTxt($("#lsLevelText"), m.silent ? "無音" : m.quiet ? "音が小さい" : `${Math.round(m.db)} dB`);
  const t = $("#lsLevelText"); if (t) t.classList.toggle("warn", !!(m.silent || m.quiet));
}
// ---- Pool and song detection (docs/pool-brief.md) ----
// The bridge keeps the pool (a curated set of MVs, analysed ahead) and,
// with detection on, names the pool song the microphone hears. The
// console shows it as a candidate; the VJ presses a deck to load it,
// which starts the deck at the heard position with LipSync on.
let detectOn = false, lsDetect = null, poolItems = [];
const POOL_STATE = { ready: "解析済み", loading: "解析中…", pending: "待機", error: "失敗" };
function poolShow(m) {
  poolItems = m.items || [];
  setTxt($("#poolCount"), `${m.ready || 0}/${m.total || 0}`);
  // bridge 0.6.8+: fingerprints (fast identification); songs analysed
  // before are fetched again for them in the background
  const fpNote = m.fp != null && m.ready ? ` · 指紋 ${m.fp}/${m.ready}${m.fp < m.ready ? "（作成中）" : ""}` : "";
  setTxt($("#poolProgress"), (m.total ? `解析 ${m.done}/${m.total}（使える曲 ${m.ready}）${fpNote}` : "まだ空です")
    + (m.paused > 0 ? ` · YouTube の制限で一時停止中（あと${Math.ceil(m.paused / 60)}分、自動で再開）` : ""));
  const box = $("#poolList");
  box.innerHTML = "";
  poolItems.forEach(it => {
    const div = document.createElement("div");
    div.className = "pool-item";
    div.dataset.id = it.id;
    div.innerHTML = `<img class="thumb" loading="lazy" alt=""><div class="meta"><div class="t"></div><div class="st"></div></div><span class="fpTag"></span><button data-re title="この曲を YouTube から解析し直す（指紋も作り直す）">↻</button><button data-rm title="プールから外す">×</button>`;
    div.querySelector(".thumb").src = "https://i.ytimg.com/vi/" + encodeURIComponent(it.id) + "/mqdefault.jpg";
    div.querySelector(".t").textContent = it.title || it.id;
    const st = div.querySelector(".st");
    st.textContent = (POOL_STATE[it.state] || it.state) + (it.code && (it.state === "error" || it.code === "rate") ? "：" + (LS_REF_ERR[it.code] || it.code) : "")
      + (it.state !== "ready" ? "" : it.redo ? (it.fpBusy ? "（再解析中…）" : "（再解析待ち）") : it.fp === false && it.fpBusy ? "（指紋を作成中…）" : "");
    st.classList.add(it.state);
    // fingerprints at a glance (bridge 0.6.8+): 指紋 = found fast and
    // surely; なし = by band energy only (slower, no candidates)
    const tag = div.querySelector(".fpTag");
    if (it.state === "ready" && it.fp != null) {
      tag.textContent = it.fp ? "指紋" : "指紋なし";
      tag.classList.add(it.fp ? "on" : "off");
      tag.title = it.fp ? "指紋あり: 約1〜2秒で、取り違えなく見つかる" : "指紋なし: 見つけるのが遅く（約5秒）、取り逃すこともある。自動で作り直し待ち（↻ で先に作れる）";
    } else tag.hidden = true;
    if (it.msg) st.title = it.msg;   // the exact reason, on hover
    div.querySelector("[data-rm]").onclick = () => lsSend({ type: "pool-remove", id: it.id });
    div.querySelector("[data-re]").onclick = () => lsSend({ type: "pool-reanalyze", id: it.id });
    box.appendChild(div);
  });
  poolFilter();
}
// Search the pool: words in the title (song / artist) or the video id;
// every word must match, letter width and case do not matter.
function poolNorm(s) { return String(s || "").normalize("NFKC").toLowerCase(); }
function poolFilter() {
  const words = poolNorm($("#poolSearch").value).split(/\s+/).filter(Boolean);
  const noFp = $("#poolNoFp").classList.contains("active");
  let n = 0;
  $("#poolList").querySelectorAll(".pool-item").forEach(div => {
    const it = poolItems.find(x => x.id === div.dataset.id) || {};
    const hay = poolNorm((it.title || "") + " " + it.id);
    const show = words.every(w => hay.includes(w)) && (!noFp || (it.state === "ready" && it.fp === false));
    div.hidden = !show;
    if (show) n++;
  });
  setTxt($("#poolHits"), words.length || noFp ? `${n}件 / ${poolItems.length}曲` : "");
}
$("#poolNoFp").onclick = () => { $("#poolNoFp").classList.toggle("active"); poolFilter(); };
$("#poolSearch").addEventListener("input", poolFilter);
// How identification runs on this PC (bridge 0.6.10+): the scan's time
// sets how often it runs, so how soon a song is found.
function detectStatsShow(m) {
  const slow = m.period > 800;
  setTxt($("#detectStats"), `照合 1回 ${m.ms}ms（p95 ${m.p95}ms）・${(m.period / 1000).toFixed(1)}秒ごと`
    + ` ・指紋で照合 ${m.fp}曲 / 帯域で照合 ${m.band}曲` + (slow ? "（照合が重い: 指紋のない曲が多いほど重くなる）" : ""));
  $("#detectStats").classList.toggle("warnText", slow);
}
function poolAdd(items) { if (items.length) lsSend({ type: "pool-add", items }); }
function detectBtnShow() {
  const b = $("#detectBtn");
  b.textContent = detectOn ? "自動検出 ON" : "自動検出 OFF";
  b.classList.toggle("active", detectOn);
}
function detectShow(m) {
  const bar = $("#detectBar");
  if (!m.id) { lsDetect = null; bar.hidden = true; return; }
  const first = !lsDetect || lsDetect.id !== m.id;
  lsDetect = { id: m.id, title: m.title, pos: m.pos, rate: m.rate || 1, at: Date.now() };
  bar.hidden = false;
  // bridge 0.6.6+: a song heard in one scan is offered at once as 候補
  // (about 2.5s after it comes in); 確定 a second later, when a second
  // scan found it where it should be by then
  bar.classList.toggle("cand", !!m.cand);
  setTxt(bar.querySelector(".detKind"), (m.cand ? "候補" : "確定") + (m.fp ? "・指紋" : m.fp === false ? "・指紋なし" : ""));
  setTxt(bar.querySelector(".detTitle"), m.title || m.id);
  setTxt(bar.querySelector(".detPos"), ytvjFmt(m.pos) + (m.score != null ? ` · ${Math.round(m.score * 100)}` : ""));
  if (first) detectButtons();
}
// One button per deck: "load here" or, for a deck that already has the
// song, "follow it here" (LipSync target). On-air decks are dimmed.
function detectButtons() {
  const box = $("#detectBar .detBtns");
  if (!lsDetect) return;
  // Rebuild only when something it shows changed (checked every second).
  const sig = lsDetect.id + "|" + lsTarget + "|" + decks.map((d, i) => (d.id === lsDetect.id ? 1 : 0) + (ytvjEffOpacity(mix, i) > 0.02 ? 2 : 0)).join("");
  if (sig === box._sig) return;
  box._sig = sig;
  box.innerHTML = "";
  decks.forEach((d, i) => {
    const has = d.id === lsDetect.id;
    const b = document.createElement("button");
    b.dataset.det = i;
    b.textContent = has ? (lsTarget === i ? `D${i + 1} 追従中` : `D${i + 1} で追従`) : `→ D${i + 1}`;
    b.title = has ? "このデッキで LipSync を始める" : "このデッキに読み込んで、聞こえている位置から LipSync を始める";
    b.classList.toggle("live", has);
    b.classList.toggle("airdeck", ytvjEffOpacity(mix, i) > 0.02);   // not "onair": that class is the hidden ON AIR badge
    b.onclick = () => loadFromDetect(i);
    box.appendChild(b);
  });
}
async function loadFromDetect(i) {
  const det = lsDetect;
  const d = decks[i];
  if (!det || !d) return;
  let loading = null;
  if (d.id !== det.id) {
    const heard = det.pos + det.rate * (Date.now() - det.at) / 1000 + lsCalibMs / 1000;
    d.urlInput.value = "https://www.youtube.com/watch?v=" + det.id;
    loading = loadDeck(i, d.urlInput.value, heard + det.rate * 0.3);
  }
  // LipSync on at once (the bridge seeds tracking from the detection);
  // the load (title lookup etc.) finishes in the background.
  if (lsTarget !== i) { if (lsTarget >= 0) lsRestoreBase(decks[lsTarget]); lsSetTarget(i); }
  if (loading) await loading;
  detectButtons();
}
// ---- Shazam (docs/shazam-study.md) ----
// SHAZAM (in the FIND group) listens from the press: the bridge asks
// Shazam (or answers from the pool) and lists MV candidates as cards
// with thumbnails and → D1-D4, in a panel docked beside the preview (the
// decks stay usable). Nothing loads by itself. A deck that loads from
// Shazam takes LipSync (like the pool's → Dn); the deck that had it
// returns to the human rate. On-air decks are marked so a cut on stage
// is a choice. Automatic answers fill the same panel when it is idle.
let shazamReq = 0, shazamBusy = false, shazamAuto = true, shazamCur = null;
function shazamOpen(open) { $("#shazamPanel").hidden = !open; }
function shazamAsk() {
  shazamOpen(true);
  if (!lsWs) { shzSay("ブリッジ未接続", true); return; }
  if (shazamBusy) return;
  shazamReq++;
  shazamBusy = true;
  $("#shazamBtn").classList.add("busy");
  $("#shzAgain").disabled = true;
  shazamCur = null;
  $("#shzList").innerHTML = "";
  setTxt($("#shzSong"), "");
  setTxt($("#shzKind"), "");
  shzSay("聞き取り中…（音を流し続けてね）");
  lsSend({ type: "shazam", deck: null, req: shazamReq });
  clearTimeout(shazamAsk._t);
  shazamAsk._t = setTimeout(() => { if (shazamBusy) { shazamDone(); shzSay("応答なし", true); } }, 70000);
}
function shazamDone() {
  shazamBusy = false;
  $("#shazamBtn").classList.remove("busy");
  $("#shzAgain").disabled = false;
}
function shzSay(t, err) {
  const el = $("#shzStatus");
  setTxt(el, t);
  el.classList.toggle("warnText", !!err);
}
const SHZ_ERR = { silent: "音が小さい", short: "音がまだ足りない", nomatch: "見つからない（Shazam に無い曲かも）", network: "Shazam に届かない（ネット）", noaudio: "マイクの音が届いていない（LIPSYNC入力を確認）" };
function shazamShow(m) {
  m.at = Date.now();
  // the longer list for the answer on show (found by the anime's name)
  if (m.update) {
    if (shazamCur && shazamCur.title === m.title && shazamCur.req === m.req) shazamList(m);
    return;
  }
  if (m.auto) {
    // automatic: shown when the panel is not busy with a press
    if (shazamBusy || !m.found || !(m.candidates || []).length) return;
    shazamOpen(true);
    shazamList(m);
    return;
  }
  if (m.source === "phone") {
    // from the phone's Shazam app: shown at once (the VJ asked for it)
    shazamOpen(true);
    shazamList(m);
    return;
  }
  if (m.req !== shazamReq) return;
  clearTimeout(shazamAsk._t);
  shazamDone();
  if (!m.found) {
    const t = m.error === "rate" ? `Shazam の回数制限（約1分に3回まで）: あと${Math.max(1, m.retry || 0)}秒で使える` : SHZ_ERR[m.error] || "失敗";
    shzSay("Shazam: " + t, true);
    $("#shzStatus").title = m.msg || "";
    return;
  }
  shazamList(m);
}
// The answer and its candidates: cards with thumbnail, title, channel,
// length and → D1-D4.
function shazamList(m) {
  shazamCur = m;
  const name = (m.source === "pool" ? "プール: " : "") + (m.artist ? `${m.title} / ${m.artist}` : m.title);
  setTxt($("#shzKind"), m.source === "phone" ? "スマホ" : m.auto ? "自動" : "");
  setTxt($("#shzSong"), name + (m.title_en && m.title_en !== m.title ? `（${m.title_en}）` : ""));
  $("#shzSong").title = $("#shzSong").textContent;
  const more = m.more ? " · アニメ名でも探しています…" : "";
  shzSay((m.confirmed === false ? "未確認（Shazam が1回だけ答えた。カバー版のこともある）" : (m.candidates || []).length ? "読み込むデッキを選んでね" : m.more ? "探しています…" : "動画が見つからない") + more, m.confirmed === false);
  const box = $("#shzList");
  box.innerHTML = "";
  (m.candidates || []).forEach(c => {
    const card = document.createElement("div");
    card.className = "shz-item";
    card.dataset.id = c.id;
    card.innerHTML = `<img class="thumb" loading="lazy" alt=""><div class="t"></div><div class="ch micro"></div><div class="shzDecks"></div>`;
    card.querySelector(".thumb").src = "https://i.ytimg.com/vi/" + encodeURIComponent(c.id) + "/mqdefault.jpg";
    setTxt(card.querySelector(".t"), c.title);
    card.querySelector(".t").title = c.title;
    setTxt(card.querySelector(".ch"), (c.picked ? "★ 前に選んだ · " : "") + (c.channel || "") + (c.duration ? ` · ${ytvjFmt(c.duration)}` : ""));
    card.classList.toggle("picked", !!c.picked);
    const btns = card.querySelector(".shzDecks");
    decks.forEach((d, i) => {
      const b = document.createElement("button");
      b.textContent = `D${i + 1}`;
      b.dataset.deck = i;
      b.onclick = () => shazamLoad(i, c.id, m);
      btns.appendChild(b);
    });
    box.appendChild(card);
  });
  shazamMarkDecks();
}
// Deck buttons: on-air decks marked, the deck holding the video marked.
function shazamMarkDecks() {
  document.querySelectorAll("#shzList .shz-item").forEach(card => {
    card.querySelectorAll(".shzDecks button").forEach(b => {
      const i = +b.dataset.deck;
      b.classList.toggle("airdeck", ytvjEffOpacity(mix, i) > 0.02);   // not "onair": that class is the hidden ON AIR badge
      b.classList.toggle("live", decks[i].id === card.dataset.id);
      b.title = ytvjEffOpacity(mix, i) > 0.02 ? "放送中のデッキ（押すと切り替わる）" : "このデッキに読み込んで LipSync を始める";
    });
  });
}
// Load a candidate into deck i at the heard position (Shazam's position
// is in the original recording; LipSync corrects the MV's own offset).
async function shazamLoad(i, id, m) {
  const d = decks[i];
  if (!d || !m || !id) return;
  const start = m.pos != null ? Math.max(0, m.pos + (m.rate || 1) * (Date.now() - m.at) / 1000 + lsCalibMs / 1000 + 0.3) : 0;
  d.urlInput.value = "https://www.youtube.com/watch?v=" + id;
  const loading = loadDeck(i, d.urlInput.value, start);
  if (lsTarget !== i) { if (lsTarget >= 0) lsRestoreBase(decks[lsTarget]); lsSetTarget(i); }
  // what was picked for which song is kept for good (shazam-picks.csv);
  // it comes first the next time the song is found
  const c = (m.candidates || []).find(x => x.id === id);
  lsSend({ type: "shazam-pick", song_title: m.title, song_artist: m.artist || "", id, title: c ? c.title : "", deck: i,
    source: m.source === "phone" ? "phone" : m.source === "pool" ? "pool" : m.auto ? "auto" : "shazam" });
  if (c) c.picked = (c.picked || 0) + 1;
  await loading;
  shazamMarkDecks();
}
// Phone link (docs/phone-link.md): the phone's Shazam app sends songs.
let phoneOn = false, lsBridgeVer = "", phoneFw = null;
function phoneShow(m) {
  phoneAsked = 0;
  phoneOn = !!m.on;
  const b = $("#phoneBtn");
  b.textContent = phoneOn ? "スマホ連携 ON" : "スマホ連携 OFF";
  b.classList.toggle("active", phoneOn);
  const u = $("#phoneUrl");
  // bridge 0.6.4+: urls[0] uses the fixed name (same on any network);
  // the IP addresses are kept for a phone that cannot look the name up
  const urls = m.urls || [];
  u.textContent = !phoneOn ? "" : m.name && urls.length
    ? `マクロに入れる URL（回線が変わっても同じ）:\n${urls[0]}` + (urls.length > 1 ? `\n名前で届かないとき（IP。回線で変わる）:\n${urls.slice(1).join("\n")}` : "")
    : (urls.join("\n") || `この PC の IP アドレス:${m.port}/phone?k=${m.key}`);
  // where a failing link breaks (docs/phone-link.md, 届かないとき)
  if (phoneOn && m.name) u.textContent += `\n名前の問い合わせ: LAN から届いた ${m.name_seen || 0}・答えた ${m.name_answered || 0}`;
  if (phoneOn && m.name_error) u.textContent += `\n名前で答えられない: ${m.name_error}`;
  // bridge 0.6.5+: Windows Firewall on a public network (a university,
  // a venue): a rule for the phone link only, instead of making the whole
  // network private
  const fw = phoneOn ? m.fw : null, fb = $("#phoneFwBtn");
  phoneFw = fw;
  fb.hidden = !(fw && (fw.public || fw.allowed));
  fb.disabled = false;
  fb.textContent = fw && fw.allowed ? "パブリックでの許可を外す" : "この回線（パブリック）でも受け付ける";
  setTxt($("#phoneFw"), !fw ? "" : (m.fw_msg ? m.fw_msg + "。" : "")
    + (fw.allowed ? "パブリックの回線でも、同じネットワークのスマホから受け付けている"
      : fw.public ? "この回線は Windows でパブリック扱い。スマホからは届かない（上のボタンで、スマホ連携だけ許可できる）" : ""));
  u.hidden = !phoneOn;
  setTxt($("#phoneErr"), m.error ? "受け付けられない: " + m.error : "");
}
// The button always says what happened: not connected, or no answer
// (a bridge older than 0.6.0 does not know the phone link).
$("#phoneFwBtn").onclick = () => {
  if (!lsWs || lsWs.readyState !== 1 || !phoneFw) return;
  $("#phoneFwBtn").disabled = true;
  setTxt($("#phoneFw"), "Windows の管理者の確認を待っています（「はい」を押す）…");
  lsSend({ type: "phone-firewall", allow: !phoneFw.allowed });
};
let phoneAsked = 0;
$("#phoneBtn").onclick = () => {
  if (!lsWs || lsWs.readyState !== 1) { setTxt($("#phoneErr"), "ブリッジ未接続（LIPSYNC補助を確認）"); return; }
  setTxt($("#phoneErr"), phoneOn ? "OFF にしています…" : "ON にしています…");
  lsSend({ type: "phone", on: !phoneOn });
  const asked = phoneAsked = Date.now();
  setTimeout(() => {
    if (phoneAsked === asked) setTxt($("#phoneErr"), `ブリッジから返事がない（v0.6.0 以上が必要。今は v${lsBridgeVer || "?"}。update.bat を実行）`);
  }, 3000);
};
function shazamAutoBtnShow() {
  const b = $("#shazamAutoBtn");
  if (!b) return;
  b.textContent = shazamAuto ? "Shazam 自動 ON" : "Shazam 自動 OFF";
  b.classList.toggle("active", shazamAuto);
}
$("#shazamAutoBtn").onclick = () => lsSend({ type: "shazam-auto", on: !shazamAuto });
$("#shazamBtn").onclick = shazamAsk;
$("#shzAgain").onclick = shazamAsk;
$("#shzClose").onclick = () => shazamOpen(false);
$("#poolBtn").onclick = () => { $("#poolDrawer").classList.toggle("open"); lsSend({ type: "pool-list" }); };
$("#poolClose").onclick = () => $("#poolDrawer").classList.remove("open");
$("#poolAddBtn").onclick = () => {
  const url = $("#poolUrl").value.trim();
  if (!url) return;
  setTxt($("#poolMsg"), lsWs ? "" : "ブリッジ未接続");
  // JSON pasted into the field (same forms as the pool file): add all.
  if (/^[\[{]/.test(url)) {
    let items = null;
    try { items = parsePoolFile(url); } catch (e) { setTxt($("#poolMsg"), "JSON として読めない"); return; }
    if (!items.length) setTxt($("#poolMsg"), "動画 ID が見つからない JSON");
    else if (lsWs) { poolAdd(items); setTxt($("#poolMsg"), `${items.length}曲を追加`); }
    $("#poolUrl").value = "";
    return;
  }
  if (/[?&]list=/.test(url) || /\/playlist/.test(url)) lsSend({ type: "pool-add-playlist", url });
  else { const id = ytIdFromText(url) || (YT_ID.test(url) ? url : null); if (id) poolAdd([{ id, title: "" }]); else setTxt($("#poolMsg"), "YouTube の URL を入れてね"); }
  $("#poolUrl").value = "";
};
$("#poolUrl").addEventListener("keydown", e => { if (e.key === "Enter") $("#poolAddBtn").click(); });
$("#detectBtn").onclick = () => lsSend({ type: "detect", on: !detectOn });
$("#poolRetry").onclick = () => lsSend({ type: "pool-retry" });
holdToFire($("#poolReanalyzeAll"), () => { lsSend({ type: "pool-reanalyze", all: true }); setTxt($("#poolMsg"), "全曲を順に解析し直します（終わるまで、各曲は今の解析のまま使えます）"); });
$("#poolAddPins").onclick = () => poolAdd(history.filter(h => h.pinned).map(h => ({ id: h.id, title: h.title || "" })));
function poolExportJson() { return JSON.stringify({ app: "yt-vj", kind: "pool", items: poolItems.map(it => ({ id: it.id, title: it.title || "" })) }, null, 1); }
$("#poolExport").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([poolExportJson()], { type: "application/json" }));
  a.download = "ytvj-pool.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
// The pool is managed as a JSON file of video ids. Read it leniently: an
// array of ids or URLs, an array of objects ({id|videoId|url, title|name}),
// or either wrapped in an object (items / pool / videos / ids / list).
// Duplicates are dropped; anything without an 11-char id is skipped.
function parsePoolFile(text) {
  const data = JSON.parse(text);
  let arr = Array.isArray(data) ? data : null;
  if (!arr && data && typeof data === "object") {
    for (const k of ["items", "pool", "videos", "ids", "list", "entries"]) if (Array.isArray(data[k])) { arr = data[k]; break; }
    if (!arr) arr = Object.values(data).find(Array.isArray) || [];
  }
  const out = [], seen = new Set();
  for (const x of arr || []) {
    let id = null, title = "";
    if (typeof x === "string") id = YT_ID.test(x.trim()) ? x.trim() : ytIdFromText(x.trim());
    else if (x && typeof x === "object") {
      const raw = String(x.id || x.videoId || x.video_id || x.url || x.link || "").trim();
      id = YT_ID.test(raw) ? raw : ytIdFromText(raw);
      title = String(x.title || x.name || x.song || "");
    }
    if (id && !seen.has(id)) { seen.add(id); out.push({ id, title }); }
  }
  return out;
}
let poolFileMode = "add";
$("#poolImport").onclick = () => { poolFileMode = "add"; $("#poolFile").click(); };
$("#poolSync").onclick = () => { poolFileMode = "set"; $("#poolFile").click(); };
async function poolReadFile(f, mode) {
  try {
    const items = parsePoolFile(await f.text());
    if (!items.length) setTxt($("#poolMsg"), "動画 ID が見つからないファイル");
    else if (!lsWs) setTxt($("#poolMsg"), "ブリッジ未接続");
    else {
      lsSend({ type: mode === "set" ? "pool-set" : "pool-add", items });
      setTxt($("#poolMsg"), mode === "set" ? "" : `${items.length}曲を追加`);
    }
  } catch (err) { setTxt($("#poolMsg"), "読み込めないファイル（JSON ではない）"); }
}
$("#poolFile").onchange = async e => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  await poolReadFile(f, poolFileMode);
  e.target.value = "";
};
// A JSON file dropped on the pool panel is added (never replaces).
$("#poolDrawer").addEventListener("dragover", e => { if ([...(e.dataTransfer?.types || [])].includes("Files")) e.preventDefault(); });
$("#poolDrawer").addEventListener("drop", e => {
  const f = e.dataTransfer?.files?.[0];
  if (!f) return;
  e.preventDefault();
  poolReadFile(f, "add");
});
$("#lsDevice").addEventListener("change", e => lsSend({ type: "device", id: e.target.value === "" ? null : +e.target.value }));
setInterval(() => {
  if (!lsWs) return;
  const lost = lsArmed() && lsLastClockAt && Date.now() - lsLastClockAt > 1500;
  lsSetDot(lost ? "lost" : "on");
  lsShowState();
  if (lsDetect) detectButtons();
  if (!$("#shazamPanel").hidden) shazamMarkDecks();
}, 1000);
chrome.storage.local.get("lsCalibMs").then(s => {
  lsCalibMs = s.lsCalibMs || 0;
  const sl = document.querySelector("#lsCalib");
  if (sl) { sl.value = lsCalibMs; document.querySelector("#lsCalibVal").textContent = lsCalibMs + "ms"; }
});
document.querySelector("#lsCalib").addEventListener("input", e => {
  lsCalibMs = detent(e.target, [0], 15);
  document.querySelector("#lsCalibVal").textContent = lsCalibMs + "ms";
  chrome.storage.local.set({ lsCalibMs });
});

// ---- Extension update automation ----
// update.bat extracts a new zip over the extension folder and serves the
// new version on http://127.0.0.1:18765/version for ~90s. The console
// polls it; on a version change it reloads the extension and the
// background worker reopens the console. The header button does the
// same reload manually.
let updReloading = false;
async function reloadExtension() {
  if (updReloading) return;
  updReloading = true;
  await chrome.storage.local.set({ reopenConsole: true });
  chrome.runtime.reload();
}
holdToFire(document.querySelector("#reloadExtBtn"), reloadExtension);
// Update badge: poll the release repo's version.txt; when a newer
// version exists, tell the user to run update.bat (which fetches it).
const UPD_VERSION_URL = "https://raw.githubusercontent.com/KantaKoba/yt-vj-extension/main/version.txt";
async function checkUpdateBadge() {
  try {
    const r = await fetch(UPD_VERSION_URL, { cache: "no-store" });
    if (!r.ok) return;
    const v = (await r.text()).trim();
    if (v && v !== chrome.runtime.getManifest().version && !updReloading) {
      document.querySelector("#updStatus").textContent = `更新あり v${v}（update.batで更新）`;
    }
  } catch (e) { /* offline: no badge */ }
}
checkUpdateBadge();
setInterval(checkUpdateBadge, 60000);
setInterval(async () => {
  if (updReloading) return;
  // update.bat serves on 18765, or on 28766 when another program holds
  // 18765. Only a plain version string counts (not another program).
  for (const port of [18765, 28766]) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/version`, { cache: "no-store", signal: AbortSignal.timeout(1500) });
      if (!r.ok) continue;
      const v = (await r.text()).trim();
      if (!/^\d+\.\d+\.\d+$/.test(v)) continue;
      if (v !== chrome.runtime.getManifest().version) {
        document.querySelector("#updStatus").textContent = `更新を検出 v${v} → 再読込中…`;
        reloadExtension();
      }
      return;
    } catch (e) { /* update server not running: normal state */ }
  }
}, 5000);

// Keyboard shortcuts (ignored while typing in inputs).
document.addEventListener("keydown", e => {
  const tag = (e.target.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") { if (e.key === "Escape") e.target.blur(); return; }
  const i = activeDeck;
  if (["1", "2", "3", "4"].includes(e.key)) { const n = parseInt(e.key) - 1; if (decks[n]) { activeDeck = n; markKbdTarget(); selectDeck(n); } }
  else if (e.key === " ") { e.preventDefault(); playPause(i, decks[i].sync.paused); }
  else if (e.key.toLowerCase() === "s") toggleSync(i);
  else if (e.key.toLowerCase() === "f") tapSync(i);
  else if (e.key.toLowerCase() === "v") tapBpm(i);
  else if (e.key === "ArrowLeft") nudge(i, e.shiftKey ? -100 : e.altKey ? -5000 : -1000);
  else if (e.key === "ArrowRight") nudge(i, e.shiftKey ? 100 : e.altKey ? 5000 : 1000);
  else if (e.key.toLowerCase() === "b") $("#blackoutBtn").click();
  else if (e.key.toLowerCase() === "m") toggleMute(i);
  else if (e.key.toLowerCase() === "h") $("#historyDrawer").classList.toggle("open");
  else if (e.key === "/") { e.preventDefault(); openSearchWindow(); }
  else if (e.key.toLowerCase() === "z") lsNudgeOffset(e.shiftKey ? -0.02 : -0.1);
  else if (e.key.toLowerCase() === "x") lsNudgeOffset(e.shiftKey ? 0.02 : 0.1);
  else if (e.key === "?") $("#keyHelp").classList.toggle("open");
});

// Header controls
$("#blackoutBtn").onclick = () => { blackout = !blackout; $("#blackoutBtn").classList.toggle("active", blackout); sendStateSoon(); };
$("#labelBtn").onclick = () => { showLabel = !showLabel; $("#labelBtn").classList.toggle("active", showLabel); };
$("#cropBtn").onclick = () => { crop = !crop; $("#cropBtn").classList.toggle("active", crop); $("#previewStage").classList.toggle("crop", crop); sendStateSoon(); };
holdToFire($("#reloadOutBtn"), () => { bc.postMessage({ t: "reloadAll" }); sendState(); });
// PROGRAM preview: the DOM bridges stream small frames and the console
// composites them with the mixer state (opacity, blend, chroma, FX).
// No tab/screen capture is involved, so no picker and no "sharing"
// bar can appear on the output window. (tabCapture cannot target the
// output tab: getMediaStreamId only accepts tabs granted activeTab,
// and the output tab is opened by the extension itself, so the old
// capture path silently fell back to the getDisplayMedia picker.)
const PV_BLEND = { normal: "source-over", screen: "screen", multiply: "multiply", difference: "difference", overlay: "overlay", lighten: "lighten", darken: "darken" };
function pvDrawDeck(ctx, d, i, W, H) {
  const eff = ytvjEffOpacity(mix, i);
  if (eff < 0.01 || !d.sync.id) return false;
  const src = d._monFrozen ? d._snapImg : (d._pvImg || d._snapImg);
  if (!src) return false;
  const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height;
  if (!sw || !sh) return false;
  const fx = d.fx;
  const key = JSON.stringify(fx);
  if (key !== d._pvFxKey) { d._pvFxKey = key; ytvjUpdateChromaFilter(fx, i); }
  // The deck as the output's player shows it: the whole frame fitted
  // (the player letterboxes; UI crop only moves its title bar and
  // controls out of view), zoom/mirror, on the player's opaque black.
  // The black bars take part in the blend as they do in the output (a
  // multiply blacks out what is below them), so the layer is drawn
  // whole first and then blended.
  const L = d._pvLayer || (d._pvLayer = document.createElement("canvas"));
  if (L.width !== W || L.height !== H) { L.width = W; L.height = H; }
  const lc = L.getContext("2d");
  lc.setTransform(1, 0, 0, 1, 0, 0);
  lc.fillStyle = "#000";
  lc.fillRect(0, 0, W, H);
  const scale = Math.min(W / sw, H / sh) * (fx.zoom || 1);
  lc.translate(W / 2, H / 2);
  lc.scale(scale * (fx.mirror ? -1 : 1), scale);
  lc.drawImage(src, -sw / 2, -sh / 2);
  ctx.save();
  ctx.globalAlpha = eff;
  ctx.globalCompositeOperation = PV_BLEND[fx.blend] || "source-over";
  // An identity FX still costs a filter pass per draw; skip it.
  const plain = !fx.hue && (fx.sat == null || fx.sat === 100) && !fx.invert && !fx.mono && !(fx.blend || "").startsWith("chroma");
  try { ctx.filter = plain ? "none" : ytvjFxFilterFull(fx, i); } catch (e) { ctx.filter = "none"; }
  ctx.drawImage(L, 0, 0);
  ctx.restore();
  return true;
}
function drawProgramPreview() {
  if (!previewOn) return;
  const cv = $("#pvCanvas");
  if (!cv) return;
  const ctx = cv.getContext("2d");
  const W = cv.width, H = cv.height;
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.filter = "none";
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
  let drew = false;
  decks.forEach((d, i) => { if (pvDrawDeck(ctx, d, i, W, H)) drew = true; });
  if (blackout) { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H); }
  pvDrawMarks(ctx, W, H);
  if (showLabel) {
    const visible = decks.map((d, i) => ytvjEffOpacity(mix, i) > 0.02 && d.sync.id ? "D" + (i + 1) : null).filter(Boolean);
    // Sized against a 480-wide canvas so it reads the same at any
    // preview resolution.
    const k = W / 480;
    ctx.save();
    ctx.scale(k, k);
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fillRect(6, 6, 92, 18);
    ctx.fillStyle = "#cfc";
    ctx.font = "700 11px monospace";
    ctx.textAlign = "left";
    ctx.fillText("[ " + (visible.join("+") || "—") + " ]", 10, 19);
    ctx.restore();
  }
  const wait = $("#pvWait");
  if (wait) wait.style.display = drew ? "none" : "";
}
// Draw as soon as a bridge frame arrives (next animation frame) rather
// than on a fixed 100ms tick, which added up to 100ms of display lag.
// The slow tick only refreshes the anomaly marks.
let pvDrawQueued = false;
function schedulePvDraw() {
  if (pvDrawQueued || !previewOn) return;
  pvDrawQueued = true;
  requestAnimationFrame(() => { pvDrawQueued = false; drawProgramPreview(); });
}
setInterval(schedulePvDraw, 250);
// Anomaly marks (A8): the preview is rebuilt from the console monitors,
// so a failure of the output window's own player would not show. Mark
// a visible deck whose output player is not playing (beyond a normal
// seek's buffering) or not reporting, and one whose frames stopped.
const PV_OUT_GRACE_MS = 1500, PV_STALE_MS = 1000;
function pvDeckMark(d, i, now) {
  if (!d.sync.id || d.sync.paused || ytvjEffOpacity(mix, i) < 0.01) { d._outBadSince = 0; return null; }
  const outOk = d._outAt && now - d._outAt < 2000 && d.outState === 1;
  if (outOk) d._outBadSince = 0;
  else if (!d._outBadSince) d._outBadSince = now;
  if (!outOk && now - d._outBadSince > PV_OUT_GRACE_MS) return "出力停止";
  if (d._pvOn && !d._monFrozen && (!d._pvAt || now - d._pvAt > PV_STALE_MS)) return "映像遅延";
  return null;
}
function pvDrawMarks(ctx, W, H) {
  const now = Date.now(), marks = [];
  decks.forEach((d, i) => { d._pvMark = pvDeckMark(d, i, now); if (d._pvMark) marks.push("D" + (i + 1) + " " + d._pvMark); });
  if (!marks.length) return;
  // Drawn in 480-wide units (see the label) for any canvas size.
  const k = W / 480, w = 480, h = H / k;
  ctx.save();
  ctx.scale(k, k);
  ctx.strokeStyle = "#ff3355"; ctx.lineWidth = 6; ctx.strokeRect(3, 3, w - 6, h - 6);
  ctx.fillStyle = "rgba(255,51,85,0.9)"; ctx.fillRect(0, h - 24, w, 24);
  ctx.fillStyle = "#fff"; ctx.font = "700 13px system-ui, sans-serif"; ctx.textAlign = "left";
  ctx.fillText("⚠ " + marks.join(" / "), 8, h - 7);
  ctx.restore();
}
// Preview resolution: the canvas size and the frame width the bridges
// send. A trade between sharpness and delay; see the Phase 4 Step B
// tuning in the work log for the measurements behind the value.
let PV_W = 480;
function setPreviewWidth(w) {
  PV_W = w;
  const cv = $("#pvCanvas");
  cv.width = w; cv.height = Math.round(w * 9 / 16);
  setTxt($("#pvRes"), `${cv.width}×${cv.height}`);
  decks.forEach(d => { if (d._pvOn && d.engine) d.engine.setPreview(PV_W); });
  schedulePvDraw();
}
// The canvas follows the preview's on-screen size (CSS px x device
// pixel ratio), in steps of 32, between 480 and PV_W_MAX. Measured
// (4 visible decks): the console's draw cost grows with the pixel count
// (480: 46, 640: 59, 800: 75, 960: 82 ms/s, headless) while the bridge
// cost and the capture->draw delay stay flat, so 800 is the knee.
const PV_W_MIN = 480, PV_W_MAX = 800;
function fitPreviewRes() {
  const r = $("#previewStage").getBoundingClientRect();
  if (!r.width) return;
  const w = Math.max(PV_W_MIN, Math.min(PV_W_MAX, Math.round(r.width * (window.devicePixelRatio || 1) / 32) * 32));
  if (w !== PV_W) setPreviewWidth(w);
}
let pvFitTimer = null;
window.addEventListener("resize", () => { clearTimeout(pvFitTimer); pvFitTimer = setTimeout(fitPreviewRes, 200); });
// Frames stream only from decks that are on the preview (A8): an
// invisible deck costs nothing; a deck fading in resumes at once.
function applyPreviewState() {
  decks.forEach((d, i) => {
    const on = previewOn && !!d.sync.id && ytvjEffOpacity(mix, i) >= 0.01;
    if (on !== d._pvOn && d.engine && d.engine.setPreview) { d._pvOn = on; d.engine.setPreview(on ? PV_W : 0); }
    if (!on) d._pvImg = ytvjSnapReplace(d._pvImg, null);
  });
  schedulePvDraw();
}
$("#previewBtn").onclick = () => {
  previewOn = !previewOn;
  // preview off: its space goes to the layer stack (larger faders)
  document.body.classList.toggle("pvOff", !previewOn);
  $("#previewBtn").textContent = previewOn ? "プレビュー ON" : "プレビュー OFF";
  $("#previewBtn").classList.toggle("active", previewOn);
  $("#previewBox").style.display = previewOn ? "" : "none";
  // OFF stops the bridge frame stream; ON resumes it automatically
  // (no capture step, nothing to re-approve).
  applyPreviewState();
};
$("#historyBtn").onclick = () => $("#historyDrawer").classList.toggle("open");

// ---- Search window (docs/search-window-spec.md) ----
// YouTube opens in its own popup beside the console (the console stays
// as it is, e.g. fullscreen); the background worker keeps it single,
// muted, and injects the D1-D4 send bar into it.
async function openSearchWindow() {
  let bounds = null;
  try { const w = await chrome.windows.getCurrent(); bounds = { left: w.left, top: w.top, width: w.width, height: w.height }; } catch (e) {}
  chrome.runtime.sendMessage({ t: "ytvjOpenSearch", bounds }).catch(() => {});
}
$("#searchBtn").onclick = openSearchWindow;
const YT_ID = /^[\w-]{11}$/;
function loadFromSearch(i, id) {
  const d = decks[i];
  if (!d || !YT_ID.test(id)) return false;
  d.urlInput.value = "https://www.youtube.com/watch?v=" + id;
  loadDeck(i, d.urlInput.value);
  return true;
}
chrome.runtime.onMessage.addListener((m, sender, sendResponse) => {
  if (m && m.t === "ytvjSearchLoad") { sendResponse({ ok: loadFromSearch(+m.deck, String(m.id || "")) }); }
  // + POOL from the search window: needs the bridge (it keeps the pool).
  if (m && m.t === "ytvjSearchPool") {
    const id = String(m.id || "");
    if (!YT_ID.test(id) || !lsWs) { sendResponse({ ok: false, err: lsWs ? "bad id" : "bridge" }); return false; }
    poolAdd([{ id, title: "" }]);
    sendResponse({ ok: true });
  }
  return false;
});
// Drag a YouTube link or thumbnail onto a deck. Only text that yields a
// YouTube video id is taken; anything else is left alone.
function ytIdFromText(t) {
  const m = String(t || "").match(/^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{11})/);
  return m ? m[1] : null;
}
function dropText(dt) { return (dt.getData("text/uri-list") || "").split(/\r?\n/).find(l => l && !l.startsWith("#")) || dt.getData("text/plain"); }
function wireDeckDrop(d, i) {
  d.el.addEventListener("dragover", e => {
    const types = [...(e.dataTransfer && e.dataTransfer.types || [])];
    if (!types.includes("text/uri-list") && !types.includes("text/plain")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    d.el.classList.add("drop-target");
  });
  d.el.addEventListener("dragleave", e => { if (!d.el.contains(e.relatedTarget)) d.el.classList.remove("drop-target"); });
  d.el.addEventListener("drop", e => {
    d.el.classList.remove("drop-target");
    const id = ytIdFromText(dropText(e.dataTransfer));
    if (!id) return;
    e.preventDefault();
    loadFromSearch(i, id);
  });
}

$("#histClose").onclick = () => $("#historyDrawer").classList.remove("open");
$("#histClear").onclick = () => { history = history.filter(h => h.pinned); saveHistory(); };
$("#keyHelpBtn").onclick = () => $("#keyHelp").classList.toggle("open");
$("#keyHelpClose").onclick = () => $("#keyHelp").classList.remove("open");

async function openOutputTab() {
  // Output opens as its own app-style window (OBS capture target).
  const url = chrome.runtime.getURL("output.html");
  const tabs = await chrome.tabs.query({ url }).catch(() => []);
  if (tabs.length && tabs[0].windowId != null) {
    await chrome.windows.update(tabs[0].windowId, { focused: true }).catch(() => {});
    bc.postMessage({ t: "hello" });
    return;
  }
  // Place the output window on the external display when one exists.
  let placed = false;
  try {
    const displays = await chrome.system.display.getInfo();
    const ext = displays.find((d) => !d.isPrimary) || (displays.length > 1 ? displays[1] : null);
    if (ext) {
      const win = await chrome.windows.create({ url, type: "popup", left: ext.bounds.left, top: ext.bounds.top, width: 1280, height: 760 });
      await chrome.windows.update(win.id, { state: "fullscreen" }).catch(() => {});
      placed = true;
    }
  } catch (e) { /* fall through */ }
  if (!placed) {
    const win = await chrome.windows.create({ url, type: "popup", width: 1280, height: 760 }).catch(() => null);
    if (win) await chrome.windows.update(win.id, { state: "fullscreen" }).catch(() => {});
  }
  setTimeout(() => bc.postMessage({ t: "hello" }), 800);
}
$("#openOutputBtn").onclick = openOutputTab;
// Closing the console leaves the output window showing its last state;
// reopening the console re-syncs it via the heartbeat.

// Init: all 4 decks, restore target + history, ensure the output tab exists.
// Single-instance: close any other console tabs (stale windows from
// reloads), so updates never accumulate tabs.
(async () => {
  try {
    const me = await chrome.tabs.getCurrent();
    const tabs = await chrome.tabs.query({ url: chrome.runtime.getURL("console.html") });
    for (const t of tabs) { if (!me || t.id !== me.id) await chrome.tabs.remove(t.id).catch(() => {}); }
  } catch (e) {}
})();
document.querySelector("#verBadge").textContent = "現在 v" + chrome.runtime.getManifest().version;
chrome.storage.local.get(["ytjHistory"], out => {
  history = out.ytjHistory || [];
  makeDeck(0); makeDeck(1); makeDeck(2); makeDeck(3);
  buildMixer();
  $("#previewStage").classList.toggle("crop", crop);
  refreshMix();
  applyPreviewState();
  renderHistory();
  decks.forEach((d, i) => applyDeck(i));
  openOutputTab();
});

// ---- Seek latency trace (measurement) ----
// One record per user seek: console press/cover/landing/unfreeze plus
// the bridge's decide/snap/set/seeked/first-frame stamps, all absolute
// epoch ms. Kept in window.__ytvjSeekTraces and logged per seek so
// buffered vs. unbuffered seeks can be compared on real YouTube.
window.__ytvjSeekTraces = [];
function seekTraceBegin(d) {
  if (d._seekTrace && !d._seekTrace.done) seekTraceFinish(d, true);
  const tr = d._seekTrace = { press: ytvjNow() };
  setTimeout(() => { if (d._seekTrace === tr && !tr.done) seekTraceFinish(d, true); }, 7000);
}
function seekTraceFor(d) { const tr = d._seekTrace; return tr && !tr.done ? tr : null; }
function seekTraceMaybeDone(d) {
  const tr = d._seekTrace;
  if (!tr || tr.done || !tr.conv) return;
  // Seek: wait for the bridge record and cover release. Bend (no cover,
  // no bridge seek): convergence ends the record, but only after a grace
  // period: on a fast buffered seek the convergence report can arrive
  // before the cover stamp and bridge record, and finishing here would
  // mislabel the seek as a bend and lose the cover stamp.
  if (tr.bridge && tr.unfreeze) seekTraceFinish(d);
  else if (!tr.cover && !tr.bridge) setTimeout(() => { if (!tr.done && !tr.cover && !tr.bridge) seekTraceFinish(d); else seekTraceMaybeDone(d); }, 300);
  else if (tr.cover && tr.unfreeze && !tr.bridge) setTimeout(() => { if (!tr.done) seekTraceFinish(d); }, 300);
}
function seekTraceFinish(d, incomplete) {
  const tr = d._seekTrace; tr.done = true;
  const b = tr.bridge || {}, r = v => v ? Math.round(v - tr.press) : null;
  const row = {
    deck: decks.indexOf(d) + 1, incomplete: !!incomplete || !!b.timeout,
    buffered: b.ahead == null ? null : b.ahead >= 0, aheadS: b.ahead != null && b.ahead >= 0 ? +b.ahead.toFixed(2) : null,
    dist: b.target != null ? +(b.target - b.from).toFixed(2) : null,
    cover: r(tr.cover), recv: r(b.recv), decide: r(b.decide),
    snapDraw: b.snapDraw != null ? +b.snapDraw.toFixed(1) : null, snapEnc: b.snapEnc != null ? +b.snapEnc.toFixed(1) : null, snapKB: b.snapKB,
    set: r(b.set), seekingEv: r(b.seekingEv), seeked: r(b.seeked), seekedRs: b.seekedRs,
    frame: r(b.frame), framePresented: r(b.framePresented), frameErr: b.frameMedia != null ? +(b.frameMedia - b.target).toFixed(3) : null,
    landReport: r(b.landReport), land: r(tr.land), unfreeze: r(tr.unfreeze), conv: r(tr.conv), mode: tr.bridge ? "seek" : "bend", via: tr.via || null,
    lead: b.lead ? +b.lead.toFixed(3) : 0, micro: r(b.micro), recvRs: b.recvState ? b.recvState.rs : null, recvSeeking: b.recvState ? b.recvState.seeking : null,
    snapRecv: r(tr.snapRecv), snapShown: r(tr.snapShown)
  };
  window.__ytvjSeekTraces.push(row);
  if (window.__ytvjSeekTraces.length > 200) window.__ytvjSeekTraces.shift();
  d._seekTraceLine = `${row.buffered ? "内" : row.buffered === false ? "外" : "?"} 撮${Math.round((row.snapDraw || 0) + (row.snapEnc || 0))} 取${row.seeked != null && row.set != null ? row.seeked - row.set : "-"} 絵${row.frame != null ? row.frame : "-"} 解${row.unfreeze != null ? row.unfreeze : "-"}`;
  console.log("[ytvj seek]", JSON.stringify(row));
}

// ---- Read-outs (Phase 4 Step B): status strip, SYSTEM panel and the
// per-deck info rows. Passive: every value is read from existing state,
// and the DOM is written only when a value changes (most ticks write
// nothing).
const BLEND_EN = { normal: "NORMAL", screen: "SCREEN", multiply: "MULTIPLY", difference: "DIFF", overlay: "OVERLAY", lighten: "LIGHTEN", darken: "DARKEN", "chroma-green": "CHROMA G", "chroma-blue": "CHROMA B" };
function setTxt(el, t) { if (el && el._t !== t) { el._t = t; el.textContent = t; } }
function setDd(el, t, on) { setTxt(el, t); if (on !== undefined) { el.classList.toggle("ok", on); el.classList.toggle("off", !on); } }
function setMeter(el, n, acc) {
  if (!el || (el._n === n && el._acc === acc)) return;
  el._n = n; el._acc = acc;
  [...el.children].forEach((m, k) => { m.classList.toggle("on", k < n); m.classList.toggle("acc", acc && k < n); });
}
$("#sysMeter").innerHTML = "<i></i>".repeat(40);
const sessionStart = Date.now();
let pvFps = 0, pvFpsAt = Date.now();
function infoTick() {
  const now = Date.now();
  const eff = decks.map((_, i) => ytvjEffOpacity(mix, i));
  const vis = decks.map((d, i) => eff[i] > 0.02 && d.sync.id ? "D" + (i + 1) : null).filter(Boolean);
  // Preview frame rate: bridge frames per second of the busiest deck
  // (each visible deck streams on its own).
  if (now - pvFpsAt >= 1000) {
    pvFps = Math.round(Math.max(0, ...decks.map(d => { const n = (d._pvN || 0) - (d._pvNPrev || 0); d._pvNPrev = d._pvN || 0; return n; })) * 1000 / (now - pvFpsAt));
    pvFpsAt = now;
  }
  const s = Math.floor((now - sessionStart) / 1000);
  setTxt($("#stClock"), new Date(now).toTimeString().slice(0, 8));
  setTxt($("#stSession"), "SESSION " + [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(pad2).join(":"));
  setTxt($("#stLayers"), "LAYERS " + (vis.join("+") || "—"));
  setTxt($("#pvLayers"), vis.join("+") || "—");
  setTxt($("#pvFps"), String(previewOn ? pvFps : 0));
  setDd($("#sysBpm"), djBpm ? Number(djBpm).toFixed(1) : "—");
  setTxt($("#djBpm"), djBpm ? Number(djBpm).toFixed(1) : "—");
  const outOn = decks.some(d => d._outAt && now - d._outAt < 2000);
  setDd($("#sysOut"), outOn ? "ONLINE" : "NO SIGNAL", outOn);
  setDd($("#sysPv"), previewOn ? pvFps + " FPS" : "OFF", previewOn);
  const ls = $("#lsDot").classList.contains("on");
  const lsTrack = ls && lsArmed() && lsLast && lsLast.state === "track" && now - lsLast.at < 1500;
  setDd($("#sysLs"), lsTrack ? "TRACK D" + pad2(lsTarget + 1) : ls ? "LINKED" : "OFF", ls);
  setDd($("#sysAct"), vis.join(" + ") || "—");
  setDd($("#sysKey"), "DECK " + pad2(activeDeck + 1));
  setDd($("#sysBo"), blackout ? "ON" : "OFF", blackout);
  setMeter($("#sysMeter"), Math.round(eff.reduce((a, b) => a + b, 0) / Math.max(1, decks.length) * 40), false);
}
{
  const v = chrome.runtime.getManifest().version;
  setDd($("#sysVer"), "v" + v);
  setTxt($("#headCode"), "YTVJ-" + v.replace(/\./g, "").padStart(4, "0"));
}
setInterval(infoTick, 500);
fitPreviewRes();

// Background depth: the grid and the diagonals are fixed layers moved by
// a fraction of the scroll (grid 0.5, diagonals 0.25), so they drift
// slower than the panels. Transform-only on composited layers; one
// update per animation frame at most. Reduced motion: no drift.
{
  const grid = $(".bgGrid"), diag = $(".diagLayer");
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let queued = false;
  // Each layer must still cover the window at the bottom of the page.
  const size = () => {
    const extra = Math.max(0, document.documentElement.scrollHeight - innerHeight);
    grid.style.height = (innerHeight + extra * 0.5 + 2) + "px";
    diag.style.height = (innerHeight + extra * 0.25 + 2) + "px";
  };
  const move = () => {
    queued = false;
    const y = still ? 0 : window.scrollY;
    grid.style.transform = `translate3d(0,${-Math.round(y * 0.5)}px,0)`;
    diag.style.transform = `translate3d(0,${-Math.round(y * 0.25)}px,0)`;
  };
  window.addEventListener("scroll", () => { if (!queued) { queued = true; requestAnimationFrame(move); } }, { passive: true });
  window.addEventListener("resize", () => { size(); move(); });
  new ResizeObserver(size).observe(document.body);
  size(); move();
}

// Measurement (詳細 → 計測): per deck, how far the output and the console's
// monitor are from where they should be, and how much each has buffered
// ahead; for each window, the frame pacing (rAF p95). Seek landing times
// are in each deck's 診断・復旧 line (内/外 = in / out of the buffer). Off
// by default; the output's rAF loop runs only while this is on.
let measOn = false, outRaf = null, measTimer = 0;
const consoleRaf = ytvjRafMeter();
function measFmt(x) {
  if (!x) return "—";
  return `${x.cur >= 0 ? "+" : ""}${x.cur}ms（最大 ${x.max}）`;
}
function measAhead(a) { return a == null ? "—" : a < 0 ? "なし" : a.toFixed(1) + "s"; }
function measShow() {
  decks.forEach(d => {
    if (!d.measEl) return;
    const on = measOn && d.sync && d.sync.id;
    d.measEl.hidden = !on;
    if (!on) return;
    const o = d._outMeas, c = d.meter.read();
    setTxt(d.measEl, `ずれ 出力 ${measFmt(o)}・監視 ${measFmt(c)}｜先読み 出力 ${measAhead(o && o.ahead)}・監視 ${measAhead(c && c.ahead)}`);
  });
  const r = x => x ? `${x.p95}ms（最大 ${x.max}）` : "—";
  setTxt($("#measSys"), measOn ? `rAF p95 出力 ${r(outRaf)}・コンソール ${r(consoleRaf.read())}` : "");
}
$("#measBtn").onclick = () => {
  measOn = !measOn;
  outRaf = null;
  decks.forEach(d => { d._outMeas = null; });
  consoleRaf.set(measOn);
  bc.postMessage({ t: "measure", on: measOn });
  $("#measBtn").textContent = measOn ? "計測表示 ON" : "計測表示 OFF";
  $("#measBtn").classList.toggle("active", measOn);
  clearInterval(measTimer);
  if (measOn) measTimer = setInterval(measShow, 500);
  measShow();
};
