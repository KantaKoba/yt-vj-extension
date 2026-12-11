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
