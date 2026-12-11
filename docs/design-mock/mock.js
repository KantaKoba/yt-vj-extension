// Phase 4 Step B design MOCK (not shipped): decorates the live console
// DOM (brackets, micro labels, big numbers). Run before any LOAD, since
// moving a monitor iframe in the DOM would reload it.
(() => {
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const brackets = (host) => { for (const c of ["tl", "tr", "bl", "br"]) host.appendChild(el("span", "brk " + c)); for (const c of ["t", "b", "l", "r"]) host.appendChild(el("span", "tick " + c)); };
  const pad = n => String(n).padStart(2, "0");

  // Header: AxelBox mark + title + micro label.
  const logo = document.querySelector("header .logo");
  const block = el("div", "logoBlock");
  logo.replaceWith(block);
  block.appendChild(logo);
  block.appendChild(el("div", "micro", "YT-VJ <b>//</b> BPM SYNC CONSOLE"));
  block.before(el("div", "axLogo", "YTVJ"));

  // PROGRAM: title strip above, brackets outside the frame, foot labels.
  const pv = document.querySelector("#previewBox");
  const stage = document.querySelector("#previewStage");
  const head = el("div", "pvHead", `<div class="pvTitle">PROGRAM<i>.</i></div><div class="micro">OUT <b>▸</b> OBS &nbsp;/&nbsp; 16:9 &nbsp;/&nbsp; <span class="pvLayers">D1+D2</span></div>`);
  pv.prepend(head);
  const wrap = el("div", "brkWrap");
  stage.replaceWith(wrap);
  wrap.appendChild(stage);
  brackets(wrap);
  pv.appendChild(el("div", "pvFoot", `<span class="micro">+ PREVIEW 480×270</span><span class="micro">LATENCY <b>LOW</b> +</span>`));

  // Mixer: stack header; per layer a big number, chip and micro name.
  const mixer = document.querySelector("#mixer");
  mixer.prepend(el("div", "mixHead", `<span class="micro">LAYER STACK <b>▲</b> TOP</span><span class="micro">OPACITY / BLEND / KEY / BYP / SOLO</span>`));
  document.querySelectorAll(".mch").forEach(row => {
    const i = +row.dataset.layer;
    const name = row.querySelector(".mchName");
    name.style.setProperty("--c", getComputedStyle(name).color);
    row.style.setProperty("--c", getComputedStyle(name).color);
    name.innerHTML = `<span class="lchip"></span><span class="lnum">${pad(i + 1)}</span><span class="lname">DECK</span>`;
  });
  mixer.appendChild(el("div", "micro", "+ BOTTOM ▼ D01 &nbsp;&nbsp; BYP = HATCH &nbsp;&nbsp; SOLO = ONLY"));
  setInterval(() => document.querySelectorAll(".mch").forEach(r => r.classList.toggle("bypassed", !!mix.bypass[+r.dataset.layer])), 100);

  // Section label.
  const sec = document.querySelector(".sec-label");
  sec.innerHTML = `<span class="micro">DECKS <b>//</b> 4CH &nbsp;·&nbsp; MONITOR = CONSOLE / OUTPUT = SEPARATE WINDOW</span>`;

  // Decks: big number + DECK micro label; monitors get small brackets.
  decks.forEach((d, i) => {
    const h3 = d.el.querySelector("h3");
    const first = h3.firstChild;
    if (first && first.nodeType === 3) first.remove();
    h3.prepend(el("span", "dlbl", `<span class="micro">DECK</span><span class="micro">CH.${pad(i + 1)} · ${["A", "B", "C", "D"][i]}</span>`));
    h3.prepend(el("span", "dnum", pad(i + 1)));
    const mon = d.el.querySelector(".monitor");
    const w = el("div", "monWrap brkWrap");
    mon.replaceWith(w);
    w.appendChild(mon);
    brackets(w);
  });
})();

// ---- round 2: diagonal background layer + passive information layer ----
(() => {
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const pad = n => String(n).padStart(2, "0");
  const BLEND_JA = { normal: "NORMAL", screen: "SCREEN", multiply: "MULTIPLY", difference: "DIFF", overlay: "OVERLAY", lighten: "LIGHTEN", darken: "DARKEN", "chroma-green": "CHROMA G", "chroma-blue": "CHROMA B" };

  // Diagonals: long hairlines, one wide faint band, hatch blocks and plus
  // marks, all behind the panels (which stay ~92% opaque) and in margins.
  const plus = (x, y) => `<path class="pl" d="M${x - 5} ${y}h10M${x} ${y - 5}v10"/>`;
  const layer = el("div", "diagLayer", `<svg viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMid slice">
    <defs><pattern id="mkHatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="2" height="8" class="hfill"/></pattern></defs>
    <polygon class="band" points="1430,0 1600,0 1920,320 1920,490"/>
    <line class="ln" x1="1120" y1="0" x2="1920" y2="800"/>
    <line class="ln2" x1="1260" y1="0" x2="1920" y2="660"/>
    <line class="ln2" x1="0" y1="610" x2="470" y2="140"/>
    <line class="acc" x1="1500" y1="575" x2="1905" y2="170"/>
    <line class="ln2" x1="760" y1="1080" x2="1260" y2="580"/>
    <rect x="1490" y="590" width="200" height="14" fill="url(#mkHatch)"/>
    <polygon points="930,590 1010,590 1250,350 1170,350" fill="url(#mkHatch)"/>
    <line class="ln" x1="780" y1="590" x2="1020" y2="350"/>
    <line class="ln2" x1="1050" y1="590" x2="1290" y2="350"/>
    <line class="acc" x1="1280" y1="590" x2="1470" y2="400"/>
    <rect x="790" y="372" width="96" height="8" fill="url(#mkHatch)"/>
    ${plus(756, 84)}${plus(1464, 84)}${plus(756, 566)}${plus(1464, 566)}${plus(1904, 566)}${plus(16, 566)}
    <g>${Array.from({ length: 5 }, (_, r) => Array.from({ length: 8 }, (_, c) => `<circle class="dot" cx="${1770 + c * 16}" cy="${612 + r * 0}" r="0"/>`).join("")).join("")}</g>
  </svg>`);
  layer.classList.add("info-dg");
  document.body.prepend(layer);

  // Status strip under the header: the signal chain (as in ORDER -> CHAOS)
  // and wall clock / session time.
  const strip = el("div", "statusStrip info", `
    <span class="micro">SIGNAL <b>▸</b> YOUTUBE EMBED <b>→</b> DOM BRIDGE <b>→</b> CONSOLE <b>→</b> OUTPUT <b>→</b> OBS</span>
    <span class="hatchStrip hatch acc"></span><span class="sep"></span>
    <span class="micro" data-i="layers">LAYERS D1+D2</span>
    <span class="micro" data-i="clock">--:--:--</span>
    <span class="micro" data-i="session">SESSION 00:00:00</span>
    <span class="secIdx">/00</span>`);
  document.querySelector("header").after(strip);

  // System panel in the empty space right of the mixer: ghost TARGET BPM,
  // a label/value read-out table, barcode and dot grid (SAPIEN EROS /
  // HYPERION / OFF-GRID essence).
  const sys = el("aside", "sysPanel info", `
    <div class="ghostNum" data-i="ghost">174</div>
    <div class="sysHead"><span class="micro">SYSTEM <b>//</b> STATUS</span><span class="secIdx">/02</span></div>
    <dl class="sysTable">
      <dt>Target BPM</dt><dd data-i="bpm">174.0</dd>
      <dt>Output window</dt><dd data-i="out" class="ok">ONLINE</dd>
      <dt>Program preview</dt><dd data-i="pv">15 FPS</dd>
      <dt>LipSync bridge</dt><dd data-i="ls" class="off">OFF</dd>
      <dt>Active layers</dt><dd data-i="act">D1 + D2</dd>
      <dt>Key target</dt><dd data-i="key">DECK 02</dd>
      <dt>Blackout</dt><dd data-i="bo" class="off">OFF</dd>
      <dt>Build</dt><dd data-i="ver">v0.0.0</dd>
    </dl>
    <div><span class="micro">LAYER MIX</span><div class="meter" data-i="mixmeter" style="margin-top:4px">${"<i></i>".repeat(40)}</div></div>
    <div class="sysFoot"><div><div class="barcode"></div><div class="micro" style="margin-top:3px" data-i="code">YTVJ-0000</div></div><div class="dotGrid"></div></div>`);
  document.querySelector("#programRow").appendChild(sys);
  document.querySelector(".mixHead .micro").insertAdjacentHTML("beforeend", ' <span class="secIdx">&nbsp;/01</span>');
  document.querySelector(".sec-label").insertAdjacentHTML("beforeend", '<span class="secIdx">/03</span>');

  // Decks: ghost number, index, vertical label and a read-out row under
  // the monitor (layer level, blend, output player state, BPM ratio).
  decks.forEach((d, i) => {
    d.el.prepend(el("div", "deckGhost info", pad(i + 1)));
    d.el.appendChild(el("div", "deckIdx info", `/0${i + 1} — CH.${"ABCD"[i]}`));
    d.el.appendChild(el("div", "vlabel info", `DECK-${pad(i + 1)} // LAYER ${i + 1} OF 4`));
    const row = el("div", "deckInfo info", `
      <span class="lvl"><span class="micro">LAYER</span><span class="meter">${"<i></i>".repeat(10)}</span><span class="micro" data-v="lvl">0%</span></span>
      <span class="micro" data-v="blend">NORMAL</span>
      <span class="micro" data-v="out">OUT ○</span>
      <span class="micro" data-v="ratio">140 → 174</span>`);
    d.el.querySelector(".monWrap").after(row);
    d._mkInfo = row;
  });

  let pvN = 0, pvLast = null, pvFps = 0, pvT = Date.now();
  const t0 = Date.now();
  // Preview frame rate: count bridge frames for deck 1 every animation frame.
  (function pvCount() { if (decks[0]._pvAt !== pvLast) { pvN++; pvLast = decks[0]._pvAt; } requestAnimationFrame(pvCount); })();
  const fmt = s => [Math.floor(s / 3600), Math.floor(s / 60) % 60, Math.floor(s % 60)].map(pad).join(":");
  const q = k => document.querySelector(`[data-i="${k}"]`);
  const setDd = (k, text, ok) => { const e = q(k); e.textContent = text; e.classList.toggle("ok", ok === true); e.classList.toggle("off", ok === false); };
  setInterval(() => {
    const now = Date.now();
    const eff = decks.map((_, i) => ytvjEffOpacity(mix, i));
    const vis = decks.map((d, i) => eff[i] > 0.02 && d.sync.id ? "D" + (i + 1) : null).filter(Boolean);
    if (now - pvT >= 1000) { pvFps = pvN; pvN = 0; pvT = now; }
    q("clock").textContent = new Date().toTimeString().slice(0, 8);
    q("session").textContent = "SESSION " + fmt((now - t0) / 1000);
    q("layers").textContent = "LAYERS " + (vis.join("+") || "—");
    q("ghost").textContent = Math.round(targetBpm);
    setDd("bpm", targetBpm.toFixed(1));
    setDd("out", decks.some(d => d._outAt && now - d._outAt < 2000) ? "ONLINE" : "NO SIGNAL", decks.some(d => d._outAt && now - d._outAt < 2000));
    setDd("pv", previewOn ? `${pvFps} FPS` : "OFF", previewOn);
    setDd("ls", document.querySelector("#lsDot").classList.contains("on") ? "LINKED" : "OFF", document.querySelector("#lsDot").classList.contains("on"));
    setDd("act", vis.join(" + ") || "—");
    setDd("key", "DECK " + pad(activeDeck + 1));
    setDd("bo", blackout ? "ON" : "OFF", blackout ? true : false);
    const ver = chrome.runtime.getManifest().version;
    setDd("ver", "v" + ver);
    q("code").textContent = "YTVJ-" + ver.replace(/\./g, "").padStart(4, "0") + " / " + new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const total = eff.reduce((a, b) => a + b, 0) / decks.length;
    [...q("mixmeter").children].forEach((m, k) => { m.classList.toggle("on", k < Math.round(total * 40)); m.classList.toggle("acc", k < Math.round(eff[0] * 10)); });
    decks.forEach((d, i) => {
      const r = d._mkInfo; if (!r) return;
      const lv = Math.round(eff[i] * 100);
      r.querySelector('[data-v="lvl"]').textContent = (mix.bypass[i] ? "BYP " : "") + lv + "%";
      [...r.querySelectorAll(".meter i")].forEach((m, k) => { m.classList.toggle("on", k < Math.round(eff[i] * 10)); m.classList.toggle("acc", eff[i] > 0.02); });
      r.querySelector('[data-v="blend"]').textContent = BLEND_JA[d.fx.blend] || d.fx.blend.toUpperCase();
      const ok = d._outAt && now - d._outAt < 2000 && d.outState === 1;
      r.querySelector('[data-v="out"]').textContent = d.sync.id ? (ok ? "OUT ● SYNC" : "OUT ○ IDLE") : "OUT —";
      r.querySelector('[data-v="ratio"]').textContent = `${d.sourceBpm} → ${targetBpm}`;
    });
  }, 250);
})();
