// Automated verification for the YT-VJ BPM Sync extension.
// Loads the unpacked extension into Playwright's Chromium, serves a mock
// YouTube embed player (deterministic simulated clock), and exercises the
// console + output flows end to end. Run: node ext-test.mjs
import { chromium } from "playwright";
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const extPath = path.resolve(process.env.EXT || path.join(here, "../extension"));
const mockHtml = fs.readFileSync(path.join(here, "mock-embed.html"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(extPath, "manifest.json"), "utf8"));

let pass = 0, fail = 0;
function check(name, ok, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  (" + extra + ")" : ""}`);
  ok ? pass++ : fail++;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Update server for the auto-reload test: serves a fake newer version
// until the test flips it back to the real one.
let serveVersion = manifest.version;
const updServer = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" });
  res.end(serveVersion);
});
await new Promise(r => updServer.listen(18765, "127.0.0.1", r));

const ctx = await chromium.launchPersistentContext("", {
  channel: "chromium",
  args: [
    `--load-extension=${extPath}`,
    `--disable-extensions-except=${extPath}`,
    "--autoplay-policy=no-user-gesture-required"
  ]
});

await ctx.route("**://www.youtube-nocookie.com/embed/**", route =>
  route.fulfill({ contentType: "text/html", body: mockHtml }));
const media = fs.readFileSync(path.join(here, "mock-media.webm"));
await ctx.route("**://www.youtube-nocookie.com/mock-media.webm", route => {
  const range = route.request().headers()["range"];
  if (range) {
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    const start = parseInt(m[1]), end = m[2] ? parseInt(m[2]) : media.length - 1;
    return route.fulfill({ status: 206, contentType: "video/webm", headers: { "Content-Range": `bytes ${start}-${end}/${media.length}`, "Accept-Ranges": "bytes" }, body: media.subarray(start, end + 1) });
  }
  return route.fulfill({ contentType: "video/webm", headers: { "Accept-Ranges": "bytes" }, body: media });
});
// History thumbnails: never reach the network from tests.
await ctx.route("**://i.ytimg.com/**", route => route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64") }));
// Search window: youtube.com pages (not oembed / embed) are served by a
// mock with thumbnail links and a watch page, so the send bar can be
// exercised offline.
const thumbPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const mockYtPage = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>YouTube (mock)</title></head><body style="margin:0;background:#fff">${body}</body></html>`;
await ctx.route(url => url.hostname === "www.youtube.com" && !url.pathname.startsWith("/oembed") && !url.pathname.startsWith("/embed"), route => {
  const u = new URL(route.request().url());
  const body = u.pathname === "/watch"
    ? `<h1 id="watch-title">watch ${u.searchParams.get("v")}</h1>`
    : `<div style="padding:120px 20px">${["aaaaaaaaaaa", "ccccccccccc"].map((v, k) => `<a id="thumb${k}" href="/watch?v=${v}" style="display:inline-block;margin:10px"><img src="${thumbPng}" width="320" height="180"></a>`).join("")}<a id="textlink" href="/watch?v=ddddddddddd">text link</a></div>`;
  return route.fulfill({ contentType: "text/html", body: mockYtPage(body) });
});
await ctx.route("**://www.youtube.com/oembed**", route =>
  route.fulfill({ contentType: "application/json", body: JSON.stringify({ title: "Mock MV" }) }));

// LipSync bridge mock (ws://127.0.0.1:8765): records what the console
// sends and lets the test push clock / ref / level / devices messages.
const bridgeIn = [];
let bridgeRoute = null;
await ctx.routeWebSocket("ws://127.0.0.1:8765/", ws => {
  bridgeRoute = ws;
  ws.onMessage(msg => {
    let m; try { m = JSON.parse(msg); } catch (e) { return; }
    bridgeIn.push(m);
    if (m.type === "devices") ws.send(JSON.stringify({ type: "devices", list: [{ id: 3, name: "マイク (Realtek Audio)", default: true }, { id: 5, name: "Line In (USB Audio)", default: false }], current: 3, error: null }));
    if (m.type === "hello") ws.send(JSON.stringify({ type: "bridge-info", version: "0.4", native: true, frozen: true, registered: true }));
  });
});
const bridgeSend = o => { if (bridgeRoute) bridgeRoute.send(JSON.stringify(o)); };
const lsClock = o => bridgeSend(Object.assign({ type: "clock", rate: 1, playing: true, conf: 0.8, state: "track", hold: false }, o));

let sw = ctx.serviceWorkers()[0];
if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15000 });
const extId = new URL(sw.url()).host;
console.log("extension id:", extId, "| version:", manifest.version);

const page = await ctx.newPage();
page.on("pageerror", e => console.log("  [pageerror]", String(e).slice(0, 160)));
await page.goto(`chrome-extension://${extId}/console.html`);
await page.waitForSelector(".deck", { timeout: 10000 });

check("TAKE bar removed", await page.evaluate(() => !document.querySelector("#takeBar")));
check("reload button present", await page.evaluate(() => !!document.querySelector("#reloadExtBtn")));
// Update badge: repo version.txt says 9.9.9 -> header shows update notice
await ctx.route("**://raw.githubusercontent.com/**/version.txt", route =>
  route.fulfill({ contentType: "text/plain", body: "9.9.9" }));
await page.reload();
await page.waitForSelector(".deck", { timeout: 10000 });
let badge = "";
for (let i = 0; i < 20; i++) {
  badge = await page.evaluate(() => document.querySelector("#updStatus").textContent);
  if (badge.includes("9.9.9")) break;
  await sleep(300);
}
check("update badge shows newer version", badge.includes("9.9.9"), badge);
const blendCount = await page.evaluate(() => document.querySelectorAll("[data-blend]").length);
check("blend selects in mixer", blendCount >= 1, `${blendCount} selects`);

// LOAD a mock video into deck 1
await page.fill('.deck input[type="text"]', "dQw4w9WgXcQ");
await page.click(".deck .loadbtn");
await page.waitForFunction(() => decks[0].player.playerState === 1, null, { timeout: 15000 });
check("deck loads and plays (mock)", true);
const outPageEarly = ctx.pages().find(p => p.url().includes("output.html"));
await outPageEarly.waitForFunction(() => typeof decks !== "undefined" && decks[0] && decks[0].sync && decks[0].sync.id, null, { timeout: 15000 });
await page.waitForFunction(() => decks[0].player.domBridge === true, null, { timeout: 15000 });
check("DOM bridge connected", true);

const frame = page.frames().find(f => f.url().includes("youtube-nocookie.com/embed"));
check("embed frame found", !!frame);
const mockCt = () => frame.evaluate(() => document.querySelector("video").currentTime);

// +1s skip: mock clock jumps and monitor freeze canvas shows during seek.
// Buffered seeks now land in tens of ms, faster than a 50ms poll from the
// test process, so watch the canvas style in-page instead.
const before = await mockCt();
const rowsBefore = await page.evaluate(() => (window.__ytvjSeekTraces || []).length);
await page.evaluate(() => {
  window.__sawFreeze = false;
  const c = decks[0].monCanvas;
  window.__freezeObs = new MutationObserver(recs => { for (const r of recs) if ((r.oldValue || "").includes("none")) window.__sawFreeze = true; if (c.style.display === "block") window.__sawFreeze = true; });
  window.__freezeObs.observe(c, { attributes: true, attributeFilter: ["style"], attributeOldValue: true });
});
await page.click('.deck [data-n="1000"]');
let sawFreeze = false;
for (let i = 0; i < 60 && !sawFreeze; i++) {
  // The cover can raise and release inside one engine tick when the
  // seek lands before the tick runs; the seek trace's cover stamp is
  // the reliable evidence then.
  sawFreeze = await page.evaluate(() => window.__sawFreeze === true
    || decks[0].monCanvas.style.display === "block"
    || (decks[0]._seekTrace && decks[0]._seekTrace.cover != null)
    || (window.__ytvjSeekTraces || []).some(r => r.cover != null));
  if (!sawFreeze) await sleep(100);
}
await page.evaluate(() => window.__freezeObs && window.__freezeObs.disconnect());
check("monitor freeze-frame shown during seek", sawFreeze);
// Landing: position tracks the shared clock's expected position.
let landed = false;
for (let i = 0; i < 60 && !landed; i++) {
  landed = await page.evaluate(() => {
    const ds = decks[0].player.domState;
    return ds && !ds.seeking && Math.abs(ds.pos - ytvjExpected(decks[0].sync, Date.now())) < 0.4;
  });
  if (!landed) await sleep(100);
}
const after = await mockCt();
// Click dispatch latency varies, so judge the jump from the bridge
// trace (target - from) rather than wall-clock position delta.
let traceDist = null;
for (let i = 0; i < 150; i++) {
  traceDist = await page.evaluate((n) => {
    // Only rows finished after this press; a later correction seek can
    // finish after the +1s row and must not be mistaken for it. Keep
    // waiting for the in-range row: under load the +1s row can finish
    // seconds after a correction row. The in-progress trace carries
    // the same bridge record earlier than the finished row.
    const rows = (window.__ytvjSeekTraces || []).slice(n);
    const r = rows.find(r => r.dist != null && r.dist > 0.4 && r.dist < 1.6);
    if (r) return r.dist;
    const b = decks[0]._seekTrace && decks[0]._seekTrace.bridge;
    if (b && b.target != null && b.from != null) { const d = b.target - b.from; if (d > 0.4 && d < 1.6) return d; }
    return null;
  }, rowsBefore);
  if (traceDist != null) break;
  await sleep(100);
}
check("+1s skip landed", landed && traceDist != null && traceDist > 0.4 && traceDist < 1.6, `delta=${(after - before).toFixed(2)}s dist=${traceDist}`);
let freezeHidden = false;
for (let i = 0; i < 20; i++) {
  if (await page.evaluate(() => decks[0].monCanvas.style.display !== "block")) { freezeHidden = true; break; }
  await sleep(100);
}
check("monitor freeze-frame hidden after landing", freezeHidden);

// Pause / play through the unified toggle button
check("toggle shows pause icon while playing", await page.evaluate(() => decks[0].toggleBtn.textContent === "⏸"));
await page.click('.deck [data-act="toggle"]');
await sleep(400);
check("pause reaches player", await frame.evaluate(() => document.querySelector("video").paused === true));
check("toggle shows play icon while paused", await page.evaluate(() => decks[0].toggleBtn.textContent === "▶"));
await page.click('.deck [data-act="toggle"]');
await sleep(400);
check("play reaches player", await frame.evaluate(() => document.querySelector("video").paused === false));
// Audio owner is the console monitor player now: sound must come back
// after pause -> play there, and the output player stays muted.
const audioState = await frame.evaluate(() => {
  const v = document.querySelector("video");
  return { muted: v.muted, volume: v.volume, apiMuted: window.__mock.muted, apiVolume: window.__mock.volume };
});
check("audio restored after pause->play (monitor)", audioState.muted === false && audioState.volume > 0.5, JSON.stringify(audioState));
const outFrameEarly = outPageEarly.frames().find(f => f.url().includes("youtube-nocookie.com/embed"));
check("output player stays muted", await outFrameEarly.evaluate(() => document.querySelector("video").muted === true));
// Self-heal: simulate YouTube's muted-autoplay fallback re-muting the
// monitor player; the engine must force the audio state back.
await frame.evaluate(() => { document.querySelector("video").muted = true; });
let healed = false;
for (let i = 0; i < 30; i++) {
  if (await frame.evaluate(() => document.querySelector("video").muted === false)) { healed = true; break; }
  await sleep(100);
}
check("audio self-heal after external mute", healed);
// Seek landing forces audio: mute during a +5s seek, sound must return
await page.click('.deck [data-n="5000"]');
await frame.evaluate(() => { document.querySelector("video").muted = true; });
let seekHealed = false;
for (let i = 0; i < 40; i++) {
  if (await frame.evaluate(() => document.querySelector("video").muted === false)) { seekHealed = true; break; }
  await sleep(100);
}
check("audio forced after seek landing", seekHealed);
// The status line refreshes every 500ms; poll so a just-healed mute
// is not judged from the previous refresh.
let latencyShown = false;
for (let i = 0; i < 15 && !latencyShown; i++) {
  latencyShown = await page.evaluate(() => decks[0].statusEl.textContent.includes("着地:") && decks[0].statusEl.textContent.includes("muted:no"));
  if (!latencyShown) await sleep(100);
}
check("seek latency shown", latencyShown);
check("version badge shown", await page.evaluate(() => document.querySelector("#verBadge").textContent.startsWith("現在 v6.")));
check("beat display removed", await page.evaluate(() => !document.querySelector(".beatdots") && !document.querySelector("#headBeat")));
// Bridge frame snapshot arrives (press-moment freeze source)
let snapOk = false;
for (let i = 0; i < 40; i++) {
  if (await page.evaluate(() => !!(decks[0]._snapImg && (decks[0]._snapImg.naturalWidth || decks[0]._snapImg.width) > 0))) { snapOk = true; break; }
  await sleep(150);
}
check("bridge snapshot received", snapOk, await page.evaluate(() => JSON.stringify({ dsKeys: decks[0].player.domState ? Object.keys(decks[0].player.domState) : null, snapData: decks[0].player.snapData ? decks[0].player.snapData.length : null })) + " probe:" + JSON.stringify(await frame.evaluate(() => {
  const v = document.querySelector("video");
  const c = document.createElement("canvas"); c.width = 320; c.height = 180;
  try { c.getContext("2d").drawImage(v, 0, 0, 320, 180); return { vw: v.videoWidth, rs: v.readyState, len: c.toDataURL("image/jpeg", 0.7).length }; }
  catch (e) { return { vw: v.videoWidth, rs: v.readyState, err: String(e) }; }
})));
// Phase 2.5 removals: no tab capture (it cannot target extension
// pages) and no youtube.com watch-page script (content.js).
check("no tabCapture permission or capture path", !manifest.permissions.includes("tabCapture") &&
  await page.evaluate(() => typeof monSnapStream === "undefined" && typeof ensureMonSnapStream === "undefined") &&
  await outPageEarly.evaluate(() => typeof snapStream === "undefined" && typeof ensureSnapStream === "undefined"));
check("no watch-page content script", !manifest.content_scripts.some(c => c.js.includes("content.js")) && !fs.existsSync(path.join(extPath, "content.js")));
// End of video restarts from the beginning. Replaced after the user's
// "Deck 3 does not loop" report: the old check only watched the player,
// which also passed when the player restarted itself while the shared
// clock stayed at the end. Now the clock must restart and the monitor
// must follow it and stay with it.
const endRestart = (i) => page.evaluate(async (i) => {
  const d = decks[i];
  seekTo(i, d.sync.duration - 0.7);
  const t0 = Date.now();
  let at = null;
  while (Date.now() - t0 < 4000) {
    await new Promise(r => setTimeout(r, 30));
    if (at == null && ytvjExpected(d.sync, Date.now()) < 2) at = Date.now();
    if (at != null && Date.now() - at > 1000) break;
  }
  const ds = d.player.domState, exp = ytvjExpected(d.sync, Date.now());
  return { restartedMs: at && at - t0, clock: +exp.toFixed(2), monitor: ds ? +ds.pos.toFixed(2) : null, playing: ds ? !ds.paused : null };
}, i);
await page.waitForFunction(() => decks[0].sync.duration > 0, null, { timeout: 10000 });
// The failure was a race, so one pass proves little: three in a row.
const endOk = r => r.restartedMs != null && r.clock < 3 && r.monitor != null && Math.abs(r.monitor - r.clock) < 0.5 && r.playing;
const er1 = [];
for (let k = 0; k < 3; k++) er1.push(await endRestart(0));
check("video restarts at end (clock and player, 3 in a row)", er1.every(endOk), JSON.stringify(er1));

// v6.11 report: a skip past ~80% went back to 0:00. The deck may only
// restart when the video really is at its end. Reproduced with reports
// injected from the embed (as the bridge would send them):
// The bridge reports ~10 times a second, so a fake report is repeated
// every 20ms for `ms` to be the one the console acts on.
const fakeState = (extra, ms = 700) => frame.evaluate(([x, ms]) => new Promise(res => {
  const v = document.querySelector("video");
  const send = () => window.parent.postMessage(Object.assign({ ytvjDom: 1, type: "state", pos: v.currentTime, paused: false, readyState: 4, duration: v.duration, seeking: false, rate: 1, muted: false, volume: 1, ended: false, ad: false }, x), "*");
  const iv = setInterval(send, 20); send();
  setTimeout(() => { clearInterval(iv); res(); }, ms);
}), [extra, ms]);
// (a) an "ended" report mid-video (a short element duration, an ad end)
await page.evaluate(() => seekTo(0, 20)); await sleep(800);
await fakeState({ ended: true }); await sleep(300);
let expNow = await page.evaluate(() => ytvjExpected(decks[0].sync, Date.now()));
check("a stray 'ended' mid-video does not send the deck to 0:00", expNow > 19, `exp=${expNow.toFixed(2)}`);
// (b) a wrong short duration (e.g. an ad's) and a skip past it
await page.evaluate(() => { decks[0].sync.duration = 30; seekTo(0, 45); }); await sleep(1200);
const durFix = await page.evaluate(() => ({ exp: ytvjExpected(decks[0].sync, Date.now()), dur: decks[0].sync.duration }));
check("a short stored duration is corrected, the skip is kept", durFix.exp > 44.5 && durFix.exp < 48 && durFix.dur > 55, JSON.stringify(durFix));
// (c) an ad's duration never becomes the video's
const adRun = fakeState({ ad: true, duration: 15 }, 900);
await sleep(500);
const pdur = await page.evaluate(() => ({ player: decks[0].player.duration, sync: decks[0].sync.duration }));
await adRun;
check("an ad's duration is ignored", pdur.player > 55 && pdur.sync > 55, JSON.stringify(pdur));
await sleep(300);

// Seek bar click to ~50% (wait for duration first: a click before the
// duration lands seeks to 0)
await page.waitForFunction(() => decks[0].sync.duration > 0, null, { timeout: 10000 });
// Phase 4 made the preview taller, which pushed the bar below the
// 1280x720 test viewport; scroll it in before clicking.
await page.evaluate(() => decks[0].progEl.scrollIntoView({ block: "center" }));
await sleep(250); // let the scroll settle before reading coordinates
const box = await page.evaluate(() => {
  const r = decks[0].progEl.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
});
await page.mouse.click(box.x, box.y);
let ct50 = 0;
for (let i = 0; i < 60; i++) { ct50 = await mockCt(); if (ct50 > 25 && ct50 < 35) break; await sleep(100); }
check("seek bar click seeks to ~50%", ct50 > 25 && ct50 < 35, `ct=${ct50.toFixed(1)}`);

// Seeks must never reload the player. Real YouTube's API reports -1
// after the bridge seeks the element (mirrored by the mock); the old
// watchdog read that as "stuck" and reloaded the player on every seek
// made more than 8s after LOAD (user report: videos would not load /
// could not be played to the end).
await page.evaluate(() => { const p = decks[0].player, r = p.reload.bind(p); window.__reloads = 0; p.reload = (...a) => { window.__reloads++; return r(...a); }; });
for (const t of [20, 40, 50]) { await page.evaluate(t => seekTo(0, t), t); await sleep(700); }
await sleep(1500);
const rl = await page.evaluate(() => window.__reloads);
const apiSt = await frame.evaluate(() => window.__mock.playerState);
check("seeks do not reload the player (API reports -1 after a DOM seek)", rl === 0 && apiSt === -1, `reloads=${rl} apiState=${apiSt}`);
check("console reads the live state from the bridge", await page.evaluate(() => typeof ytvjLiveState === "function" && ytvjLiveState(decks[0].player) === 1 && decks[0].outState === 1), await page.evaluate(() => JSON.stringify({ live: typeof ytvjLiveState === "function" ? ytvjLiveState(decks[0].player) : null, out: decks[0].outState })));

// Blend mode via mixer select
await page.selectOption('[data-blend="0"]', "difference");
await sleep(200);
check("blend mode applied", await page.evaluate(() => decks[0].fx.blend === "difference"));
await page.selectOption('[data-blend="0"]', "chroma-green");
await sleep(200);
// (replaced 2026-12-18: was "chroma filter on monitor". The deck's
// monitor now shows the deck alone; the key and the blend apply in the
// PROGRAM preview and the output.)
check("monitor shows the deck alone: no chroma key, no blend mode", await page.evaluate(() =>
  !decks[0].iframe.style.filter.includes("ytvjChroma0") && decks[0].iframe.style.mixBlendMode === "normal"),
  await page.evaluate(() => decks[0].iframe.style.filter + " / " + decks[0].iframe.style.mixBlendMode));
await page.selectOption('[data-blend="0"]', "multiply");
await sleep(200);
check("monitor: a multiply deck is not blended with the deck panel (it went black)", await page.evaluate(() =>
  decks[0].fx.blend === "multiply" && getComputedStyle(decks[0].iframe).mixBlendMode === "normal"));

// Output window: auto-opened at console init; slot plays, seek freeze shows
const outPage = ctx.pages().find(p => p.url().includes("output.html"));
check("output window auto-opened", !!outPage);
await outPage.waitForFunction(() => typeof decks !== "undefined" && decks[0] && decks[0].sync && decks[0].sync.id, null, { timeout: 15000 });
check("output window receives state", true);
await outPage.waitForFunction(() => decks[0].player.domBridge === true, null, { timeout: 15000 });
check("output DOM bridge connected", true);
await page.click('.deck [data-n="5000"]');
let sawOutFreeze = false;
for (let i = 0; i < 24; i++) {
  const disp = await outPage.evaluate(() => decks[0].canvas.style.display);
  if (disp === "block") { sawOutFreeze = true; break; }
  await sleep(50);
}
check("output freeze-frame shown during seek", sawOutFreeze);
await sleep(800);
check("output freeze-frame hidden after landing",
  await outPage.evaluate(() => decks[0].canvas.style.display !== "block"));
await outPage.screenshot({ path: path.join(here, "output.png") });
await page.screenshot({ path: path.join(here, "console.png") });

// ---- Phase 3.5: layer mixer ----
// Faders and buttons are driven through the UI so refreshMix runs.
const setLayers = (ch, bypass = [], solo = -1) => page.evaluate(([ch, bypass, solo]) => {
  ch.forEach((v, i) => { const s = document.querySelector(`[data-mch="${i}"]`); if (s) { s.value = Math.round(v * 100); s.dispatchEvent(new Event("input")); } });
  decks.forEach((_, i) => {
    const b = document.querySelector(`[data-bypass="${i}"]`);
    if (b && b.classList.contains("active") !== !!bypass[i]) b.click();
  });
  const cur = typeof mix.solo === "number" ? mix.solo : -1;
  if (cur !== solo) { const b = document.querySelector(`[data-solo="${solo >= 0 ? solo : cur}"]`); if (b) b.click(); }
}, [ch, bypass, solo]);
const effs = () => page.evaluate(() => decks.map((_, i) => ytvjEffOpacity(mix, i)));
check("no crossfader or A/B/T assign", await page.evaluate(() => !document.querySelector("#xfader") && !document.querySelector("[data-assign]")));
check("mixer rows stack D4 to D1", await page.evaluate(() => [...document.querySelectorAll("#mixerChannels .mch")].map(r => r.querySelector("[data-mch]").dataset.mch).join("") === "3210"));
check("bypass and solo buttons per layer", await page.evaluate(() => decks.every((_, i) => document.querySelector(`[data-bypass="${i}"]`) && document.querySelector(`[data-solo="${i}"]`))));
await setLayers([1, 1, 0, 0]);
let e = await effs();
check("D1 and D2 both 100% (no crossfader dip)", e[0] === 1 && e[1] === 1, e.join(","));
await setLayers([1, 1, 0, 0], [false, true]);
e = await effs();
// Phase 4 replaced the "0%" text check: the % box became a number
// input holding the fader value, dimmed while bypass/solo override it.
check("bypass hides D2, fader value kept", e[1] === 0 && e[0] === 1 && await page.evaluate(() => { const n = document.querySelector('[data-mchval="1"]'); return mix.ch[1] === 1 && n.value === "100" && n.classList.contains("overridden"); }), e.join(","));
await setLayers([1, 1, 0, 0], [false, false]);
check("bypass off restores D2", (await effs())[1] === 1);
await setLayers([1, 1, 0, 0], [], 0);
e = await effs();
check("solo D1 hides D2", e[0] === 1 && e[1] === 0, e.join(","));
await page.evaluate(() => document.querySelector('[data-solo="1"]')?.click());
e = await effs();
check("solo switches to D2", e[0] === 0 && e[1] === 1 && await page.evaluate(() => document.querySelectorAll("#mixerChannels [data-solo].active").length === 1), e.join(","));
await page.evaluate(() => document.querySelector('[data-solo="1"]')?.click());
check("solo pressed again clears", await page.evaluate(() => mix.solo === -1) && (await effs()).slice(0, 2).join() === "1,1");
// Occlusion on the preview pixels: solid red on D1, solid blue on D2.
// The frames are set and drawn in one synchronous step so no bridge
// frame can replace them in between.
const pvCenter = async (d2) => {
  await setLayers([1, d2, 0, 0]);
  return page.evaluate(async () => {
    const solid = async (c) => { const o = new OffscreenCanvas(64, 36), g = o.getContext("2d"); g.fillStyle = c; g.fillRect(0, 0, 64, 36); return createImageBitmap(o); };
    const red = await solid("#ff0000"), blue = await solid("#0000ff");
    const saved = decks.slice(0, 2).map(d => ({ id: d.sync.id, fx: d.fx, frozen: d._monFrozen }));
    decks.slice(0, 2).forEach(d => { d.sync.id = d.sync.id || "pixeltest"; d.fx = { hue: 0, sat: 100, invert: false, mono: false, mirror: false, zoom: 1, blend: "normal", chromaK: 50 }; d._monFrozen = false; });
    decks[0]._pvImg = red; decks[1]._pvImg = blue;
    drawProgramPreview();
    const cv = document.querySelector("#pvCanvas");
    const px = [...cv.getContext("2d").getImageData(cv.width >> 1, cv.height >> 1, 1, 1).data];
    decks.slice(0, 2).forEach((d, k) => { d.sync.id = saved[k].id; d.fx = saved[k].fx; d._monFrozen = saved[k].frozen; });
    decks[1]._pvImg = null;
    return px;
  });
};
let px = await pvCenter(1);
check("preview: D2 at 100% fully covers D1", px[2] > 240 && px[0] < 15, px.join(","));
px = await pvCenter(0.5);
check("preview: D2 at 50% mixes red and blue", Math.abs(px[0] - 128) < 30 && Math.abs(px[2] - 128) < 30 && px[1] < 15, px.join(","));
// The output's player letterboxes a 4:3 video with opaque black, and the
// bars take part in the layer's blend; the preview must do the same
// (it drew only the picture, so the layer below showed in the bars).
{
  await setLayers([1, 1, 0, 0]);
  const bars = await page.evaluate(async () => {
    const solid = async (c, w, h) => { const o = new OffscreenCanvas(w, h), g = o.getContext("2d"); g.fillStyle = c; g.fillRect(0, 0, w, h); return createImageBitmap(o); };
    const red = await solid("#ff0000", 64, 36), white = await solid("#ffffff", 48, 36);
    const saved = decks.slice(0, 2).map(d => ({ id: d.sync.id, fx: d.fx, frozen: d._monFrozen }));
    const plainFx = b => ({ hue: 0, sat: 100, invert: false, mono: false, mirror: false, zoom: 1, blend: b, chromaK: 50 });
    const out = {};
    for (const b of ["normal", "lighten"]) {
      decks.slice(0, 2).forEach((d, k) => { d.sync.id = d.sync.id || "pixeltest"; d.fx = plainFx(k ? b : "normal"); d._monFrozen = false; });
      decks[0]._pvImg = red; decks[1]._pvImg = white;
      drawProgramPreview();
      const cv = document.querySelector("#pvCanvas"), g = cv.getContext("2d");
      out[b] = { edge: [...g.getImageData(3, cv.height >> 1, 1, 1).data].slice(0, 3), mid: [...g.getImageData(cv.width >> 1, cv.height >> 1, 1, 1).data].slice(0, 3) };
    }
    decks.slice(0, 2).forEach((d, k) => { d.sync.id = saved[k].id; d.fx = saved[k].fx; d._monFrozen = saved[k].frozen; });
    decks[1]._pvImg = null;
    return out;
  });
  check("preview: a letterboxed layer's black bars cover the layer below (normal) and blend (lighten), as in the output",
    bars.normal.edge.every(v => v < 15) && bars.normal.mid.every(v => v > 240) && bars.lighten.edge[0] > 240 && bars.lighten.edge[1] < 15, JSON.stringify(bars));
}
// KEY target follows the largest visible contribution.
await setLayers([1, 0.6, 0, 0]);
check("KEY target D2 at 60%", await page.evaluate(() => activeDeck === 1 && decks[1].el.classList.contains("kbd-target")));
await setLayers([1, 0.3, 0, 0]);
check("KEY target D1 at 30%", await page.evaluate(() => activeDeck === 0 && decks[0].el.classList.contains("kbd-target")));
// Output: slot opacity follows the effective opacity.
const outOp = async (want) => {
  let got = null;
  for (let i = 0; i < 20; i++) {
    got = await outPage.evaluate(() => decks.slice(0, 2).map(d => d.slot.style.opacity + "/" + d.slot.style.visibility).join(" "));
    if (got === want) break;
    await sleep(100);
  }
  return got;
};
await setLayers([1, 0.6, 0, 0]);
let op = await outOp("1/visible 0.6/visible");
check("output slots follow layer opacity", op === "1/visible 0.6/visible", op);
await setLayers([1, 0.6, 0, 0], [false, true]);
op = await outOp("1/visible 0/hidden");
check("output hides a bypassed layer", op === "1/visible 0/hidden", op);

// The output's freeze frame (the bridge's raw video frame) gets the
// deck's FX like the player, and is letterboxed like it.
{
  await page.evaluate(() => { decks[0].fx = { ...decks[0].fx, hue: 90 }; applyFx(0); });
  let fz = null;
  for (let k = 0; k < 20 && !(fz && fz.filter.includes("hue-rotate(90deg)")); k++) {
    await sleep(100);
    fz = await outPage.evaluate(() => ({ filter: decks[0].canvas.style.filter, fit: getComputedStyle(decks[0].canvas).objectFit }));
  }
  check("output: the freeze frame gets the deck's FX and is letterboxed", fz.filter.includes("hue-rotate(90deg)") && fz.fit === "contain", JSON.stringify(fz));
  await page.evaluate(() => { decks[0].fx = { ...decks[0].fx, hue: 0 }; applyFx(0); });
}
// YouTube's own marks (loading ring, play/pause bezel, big play button)
// are hidden inside the embed by the extension's content CSS.
{
  const outFrame = outPage.frames().find(f => f.url().includes("youtube-nocookie.com/embed"));
  const hid = await outFrame.evaluate(() => ["ytp-spinner", "ytp-bezel", "ytp-large-play-button", "ytp-pause-overlay"].map(c => {
    const e = document.createElement("div"); e.className = c; document.body.appendChild(e);
    const v = getComputedStyle(e).display; e.remove(); return v;
  }));
  check("embed: YouTube's spinner, bezel, big play button and pause overlay are hidden", hid.every(v => v === "none"), hid.join(","));
  // Whatever YouTube names its marks: everything the player lays over the
  // video is hidden, the video and the captions stay.
  const lay = await outFrame.evaluate(() => {
    const p = document.createElement("div"); p.className = "html5-video-player";
    p.innerHTML = '<div class="html5-video-container"><video class="html5-main-video"></video></div><div class="ytp-caption-window-container"></div><div class="ytp-some-new-seek-mark-2026"></div><div class="ytp-cued-thumbnail-overlay"></div>';
    document.body.appendChild(p);
    const d = s => getComputedStyle(p.querySelector(s)).display;
    const r = { video: d(".html5-video-container"), cc: d(".ytp-caption-window-container"), mark: d(".ytp-some-new-seek-mark-2026"), thumb: d(".ytp-cued-thumbnail-overlay") };
    p.remove(); return r;
  });
  check("embed: any overlay the player puts over the video is hidden (the video and captions are not)",
    lay.video !== "none" && lay.cc !== "none" && lay.mark === "none" && lay.thumb === "none", JSON.stringify(lay));
}

// Pipeline speed-up (pipeline-speedup-proposal-2026-12-18): the embed URL
// carries fs=0 / disablekb=1 and not the dead modestbranding; both pages
// preconnect to the embed host; 詳細 → 計測 shows each deck's drift
// (output and monitor), the buffer ahead and both windows' rAF p95.
{
  const src = await outPage.evaluate(() => (document.querySelector(".slot iframe") || {}).src || "");
  const pre = await Promise.all([page, outPage].map(p => p.evaluate(() => !!document.querySelector('link[rel=preconnect][href="https://www.youtube-nocookie.com"]'))));
  check("embed: fs=0 and disablekb=1, no modestbranding; both pages preconnect",
    /[?&]fs=0/.test(src) && /[?&]disablekb=1/.test(src) && !/modestbranding/.test(src) && pre.every(Boolean), src.slice(0, 200) + " " + pre);
  const has = await page.evaluate(() => !!document.querySelector("#measBtn"));
  let meas = null;
  if (has) {
    await page.evaluate(() => document.querySelector("#measBtn").click());
    await sleep(3000);
    meas = await page.evaluate(() => ({ deck: (document.querySelector(".deck .meas:not([hidden])") || {}).textContent || "", sys: document.querySelector("#measSys").textContent }));
    await page.evaluate(() => document.querySelector("#measBtn").click());
    await sleep(700);
    meas.off = await page.evaluate(() => document.querySelector("#measSys").textContent === "" && !document.querySelector(".deck .meas:not([hidden])"));
    meas.outLoop = await outPage.evaluate(() => rafMeter.on);
  }
  check("measurement: each deck's drift (output and monitor) and buffer ahead, in ms / s",
    !!meas && /ずれ 出力 [+-]\d+ms（最大 \d+）・監視 [+-]\d+ms/.test(meas.deck)
    && [...meas.deck.matchAll(/最大 (\d+)/g)].every(x => +x[1] < 1000) && /先読み 出力 (\d+\.\d|なし)/.test(meas.deck), JSON.stringify(meas));
  check("measurement: rAF p95 of the output and the console; off again stops the output's loop",
    !!meas && /rAF p95 出力 [\d.]+ms（最大 \d+）・コンソール [\d.]+ms/.test(meas.sys) && meas.off && meas.outLoop === false, JSON.stringify(meas));
}
await setLayers([1, 0.6, 0, 0], [false, false], 1);
op = await outOp("0/hidden 0.6/visible");
check("output shows the solo layer only", op === "0/hidden 0.6/visible", op);
await setLayers([1, 0, 0, 0], [false, false], -1);
// One key at a time: Z then X would cancel out on the old crossfader.
check("Z/X keys do nothing", await page.evaluate(() => ["z", "x"].every(k => { const before = JSON.stringify(mix); document.dispatchEvent(new KeyboardEvent("keydown", { key: k })); return JSON.stringify(mix) === before; })));

// ---- Phase 4 Step A: UI function changes ----
const trimSet = v => page.evaluate(v => { const s = decks[0].el.querySelector("[data-trim]"); s.value = v; s.dispatchEvent(new Event("input")); return { v: s.value, trim: decks[0].trim, rate: decks[0].sync.rate }; }, v);
check("trim range 50-150%", await page.evaluate(() => { const s = decks[0].el.querySelector("[data-trim]"); return s.min === "50" && s.max === "150"; }));
let tr = await trimSet(120);
check("trim 120% reaches the effective rate", tr.trim === 120 && Math.abs(tr.rate - 1.2) < 1e-6, JSON.stringify(tr));
tr = await trimSet(98);
check("trim 98 snaps to 100", tr.v === "100" && tr.trim === 100, JSON.stringify(tr));
const faderSet = v => page.evaluate(v => { const s = document.querySelector('[data-mch="1"]'); s.value = v; s.dispatchEvent(new Event("input")); return s.value + "/" + mix.ch[1]; }, v);
check("layer fader 48 snaps to 50", await faderSet(48) === "50/0.5");
check("layer fader 97 snaps to 100", await faderSet(97) === "100/1");
check("layer fader 60 stays 60", await faderSet(60) === "60/0.6");
await faderSet(0);
check("detent ticks on layer faders and trim", await page.evaluate(() => {
  const ok = el => el.list && [...el.list.options].length > 0;
  return [...document.querySelectorAll("[data-mch]")].every(ok) && ok(decks[0].el.querySelector("[data-trim]"));
}));
check("transport order with play/pause in the middle", await page.evaluate(() =>
  [...decks[0].toggleBtn.parentElement.querySelectorAll("button")].map(b => b.dataset.act === "toggle" ? "toggle" : b.textContent).join(",")) === "-5s,-1s,-0.1s,toggle,+0.1s,+1s,+5s");
check("bar-head and Loop buttons removed", await page.evaluate(() => !document.querySelector('[data-act="bar"]') && !document.querySelector("[data-loop]")));
check("key help has no G / L rows", await page.evaluate(() => [...document.querySelectorAll("#keyHelp td:first-child")].every(td => !["G", "L"].includes(td.textContent.trim()))));
// % typed into the layer box applies on Enter.
// (Guarded so the old version, where this is a plain text, FAILs
// instead of aborting the run.)
if (await page.evaluate(() => document.querySelector('[data-mchval="1"]').tagName === "INPUT")) {
  await page.fill('[data-mchval="1"]', "30");
  await page.press('[data-mchval="1"]', "Enter");
}
check("typed 30% sets fader and effective opacity", await page.evaluate(() => mix.ch[1] === 0.3 && document.querySelector('[data-mch="1"]').value === "30" && ytvjEffOpacity(mix, 1) === 0.3));
await faderSet(0);
// Beat squares: 120 BPM, phaseRef 0, paused at 1.0s = beat 3.
await page.evaluate(() => { const d = decks[0]; d.sourceBpm = 120; d.phaseRef = 0; if (!d.sync.paused) playPause(0, false); seekTo(0, 1.0); });
await sleep(150);
const litBeats = () => page.evaluate(() => [...decks[0].el.querySelectorAll(".beatInd i")].map(x => x.classList.contains("on") ? 1 : 0).join(""));
let lit = await litBeats();
check("beat indicator: 3rd square at 1.0s / 120 BPM", lit === "0010", lit);
// G / L do nothing now (old G jumped to the bar head, L set a loop).
const posBefore = await page.evaluate(() => decks[0].sync.currentTime);
await page.keyboard.press("g"); await page.keyboard.press("l");
await sleep(150);
check("G / L keys do nothing", await page.evaluate(p => decks[0].sync.currentTime === p && !decks[0].sync.loop, posBefore));
await page.evaluate(() => document.querySelector('[data-act="beatreset"]')?.click());
await sleep(150);
lit = await litBeats();
check("beat reset makes now beat 1 (no seek)", lit === "1000" && await page.evaluate(p => Math.abs(decks[0].phaseRef - 1.0) < 1e-6 && decks[0].sync.currentTime === p, posBefore), lit);
check("beat reset saved per video", await page.evaluate(async () => Math.abs(((await chrome.storage.local.get("v_" + decks[0].id))["v_" + decks[0].id]?.phaseRef ?? 0) - 1.0) < 1e-6));
await page.evaluate(() => { decks[0].phaseRef = 0; playPause(0, true); });
// The squares are written only when the beat changes: at 120 BPM over
// 2s that is ~4 changes (2 class writes each), not one per frame.
const beatWrites = await page.evaluate(async () => {
  const box = decks[0].el.querySelector(".beatInd");
  if (!box) return null;
  let n = 0;
  const mo = new MutationObserver(m => { n += m.length; });
  mo.observe(box, { attributes: true, subtree: true });
  await new Promise(r => setTimeout(r, 2000));
  mo.disconnect();
  return n;
});
check("beat squares write the DOM only on beat change", beatWrites != null && beatWrites >= 4 && beatWrites <= 12, String(beatWrites));

// ---- Phase 4 Step B: design ----
// Every font role falls back to Orbitron when the hand-placed Y1 fonts
// are absent, and the Y1 files never enter git (licence).
check("font roles fall back to Orbitron", await page.evaluate(() => {
  const cs = getComputedStyle(document.documentElement);
  return ["--font-display", "--font-num", "--font-big", "--font-glyph"].every(v => cs.getPropertyValue(v).includes("Orbitron"));
}));
{
  const { execSync } = await import("child_process");
  const repo = path.resolve(here, "..");
  let tracked = "", ignored = false;
  try { tracked = execSync("git ls-files extension/fonts", { cwd: repo }).toString(); ignored = execSync("git check-ignore extension/fonts/Y1Test.otf", { cwd: repo }).toString().trim() !== ""; } catch (e) { /* not a git checkout */ }
  check("Y1 fonts are not tracked and are ignored", !/Y1/.test(tracked) && ignored);
}
// Read-outs follow the real state.
await setLayers([1, 0.6, 0, 0]);
await sleep(700);
const ro = await page.evaluate(() => ({
  key: document.querySelector("#sysKey")?.textContent, layers: document.querySelector("#stLayers")?.textContent,
  // (2026-12-14: the deck info row was removed in the UI tidy-up; the
  // layer level is read from the mixer's value field instead)
  lvl: (document.querySelector('[data-mchval="1"]')?.value ?? "") + "%", bpm: document.querySelector("#sysBpm")?.textContent,
  ver: document.querySelector("#sysVer")?.textContent, out: document.querySelector("#sysOut")?.textContent
}));
check("read-outs follow the mixer and state", ro.key === "DECK 02" && ro.lvl === "60%" && ro.bpm === (await page.evaluate(() => typeof djBpm !== "undefined" ? (djBpm ? Number(djBpm).toFixed(1) : "—") : Number(targetBpm).toFixed(1))) && ro.ver === "v" + manifest.version && ro.out === "ONLINE", JSON.stringify(ro));
await setLayers([1, 0.6, 0, 0], [false, true]);
check("bypassed layer row is hatched", await page.evaluate(() => !!document.querySelector('.mch[data-layer="1"]')?.classList.contains("bypassed") && !document.querySelector('.mch[data-layer="0"]').classList.contains("bypassed")));
await setLayers([1, 0, 0, 0], [false, false]);
// Nothing decorative sits on a picture: brackets lie outside the frame,
// the old on-picture PROGRAM label is gone, the diagonal layer is behind
// everything and takes no input.
check("decoration stays off the pictures", await page.evaluate(() => {
  const outside = (b, f) => b.right <= f.left + 3 || b.left >= f.right - 3 || b.bottom <= f.top + 3 || b.top >= f.bottom - 3;
  const ok = (host, frameSel) => { if (!host || !host.querySelector(frameSel)) return false; const f = host.querySelector(frameSel).getBoundingClientRect(); const brks = [...host.querySelectorAll(".brk")]; return brks.length === 4 && brks.every(b => { const r = b.getBoundingClientRect(); return outside({ left: r.left + 2, right: r.right - 2, top: r.top + 2, bottom: r.bottom - 2 }, f) || (r.left < f.left || r.right > f.right || r.top < f.top || r.bottom > f.bottom); }); };
  const dl = document.querySelector(".diagLayer");
  return ok(document.querySelector("#previewBox .brkWrap"), "#previewStage") && ok(decks[0].el.querySelector(".monWrap"), ".monitor") &&
    !document.querySelector("#previewLabel") && !!dl && getComputedStyle(dl).zIndex === "-1" && getComputedStyle(dl).pointerEvents === "none";
}));
// Read-outs write the DOM only when a value changes: in a steady state,
// only the clock, session time and frame-rate fields may change. (Wait
// one 500ms tick first so the mixer reset above has been written.)
await sleep(800);
const roWrites = await page.evaluate(async () => {
  const roots = [document.querySelector(".sysPanel"), document.querySelector(".statusStrip")].filter(Boolean);
  if (roots.length < 2) return null;
  const moving = new Set(["stClock", "stSession", "pvFps", "sysPv"]);
  let other = 0;
  const mo = new MutationObserver(ms => ms.forEach(m => { const t = m.target.nodeType === 3 ? m.target.parentElement : m.target; if (!moving.has(t.id)) { other++; (window.__roW = window.__roW || []).push((t.id || t.className || t.tagName) + ":" + (m.attributeName || m.type) + ":" + (t.dataset && t.dataset.v || "")); } }));
  roots.forEach(r => mo.observe(r, { subtree: true, childList: true, characterData: true, attributes: true }));
  await new Promise(r => setTimeout(r, 2000));
  mo.disconnect();
  return other;
});
check("read-outs write only on change", roWrites === 0, String(roWrites) + " " + JSON.stringify(await page.evaluate(() => (window.__roW || []).slice(0, 12))));

// ---- Phase 4 Step B fixes (user report on v6.9.0) ----
// 1) Monitors scrolled out of view: Chrome stops rAF in that iframe, so
// the bridge must keep stepping on its timer. Preview frames keep coming
// and the monitor player stays on the shared clock.
await page.setViewportSize({ width: 1280, height: 360 });
await page.evaluate(() => { document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0); });
await sleep(1500);
const off = await page.evaluate(async () => {
  const r = decks[0].el.querySelector(".monitor").getBoundingClientRect();
  const offscreen = r.top >= innerHeight;
  const n0 = decks[0]._pvN || 0;
  await new Promise(res => setTimeout(res, 1500));
  const ds = decks[0].player.domState;
  return { offscreen, fps: ((decks[0]._pvN || 0) - n0) / 1.5, driftMs: ds ? Math.round((ds.pos - ytvjExpected(decks[0].sync, Date.now())) * 1000) : null };
});
check("preview frames keep coming with the monitor offscreen", off.offscreen && off.fps >= 8, JSON.stringify(off));
check("offscreen monitor stays on the shared clock", off.offscreen && off.driftMs != null && Math.abs(off.driftMs) < 300, JSON.stringify(off));
// 2) PROGRAM block: SYSTEM never drops under the preview; at a medium
// width it sits under the mixer in the right-hand column.
await page.setViewportSize({ width: 1530, height: 860 });
await sleep(300);
check("SYSTEM stays in the right column (1530px)", await page.evaluate(() => {
  const pv = document.querySelector("#previewBox").getBoundingClientRect(), sys = document.querySelector(".sysPanel")?.getBoundingClientRect(), mx = document.querySelector("#mixer").getBoundingClientRect();
  return !!sys && sys.left >= pv.right - 1 && sys.top >= mx.bottom - 1;
}));
await page.setViewportSize({ width: 1280, height: 720 });
// 3) Numbers are not set in CosmicIndustry (5/S, 4/Y, 1/I look alike).
check("numbers use a font with distinct 5/S and 4/Y", await page.evaluate(() => {
  const ff = el => getComputedStyle(el).fontFamily;
  const els = [document.querySelector("#djBpm") || document.querySelector("#targetBpm"), decks[0].srcInput, decks[0].el.querySelector('[data-n="5000"]'), decks[0].rateEl, document.querySelector('[data-mchval="0"]')];
  return els.every(e => e && /Orbitron/.test(ff(e).split(",")[0]));
}));

// ---- Phase 4 Step B tuning ----
// Transport fits one line at a 4-across deck width.
await page.setViewportSize({ width: 1530, height: 860 });
await sleep(400);
check("transport row on one line (4 decks across)", await page.evaluate(() => {
  const bs = [...decks[0].toggleBtn.parentElement.querySelectorAll("button")];
  // Same line = same vertical centre (the play button is taller).
  const mids = bs.map(b => { const r = b.getBoundingClientRect(); return r.top + r.height / 2; });
  return bs.length === 7 && Math.max(...mids) - Math.min(...mids) < 2 && getComputedStyle(document.querySelector("#decks")).gridTemplateColumns.split(" ").length === 4;
}), await page.evaluate(() => JSON.stringify({ cols: getComputedStyle(document.querySelector("#decks")).gridTemplateColumns, tops: [...decks[0].toggleBtn.parentElement.querySelectorAll("button")].map(b => Math.round(b.getBoundingClientRect().top) + ":" + Math.round(b.getBoundingClientRect().width)) })));
// Preview resolution follows the on-screen size, 480..800 in steps of 32,
// and the bridge sends frames at that width (or the video's own width).
const pvRes = await page.evaluate(async () => {
  const cv = document.querySelector("#pvCanvas");
  const want = Math.max(480, Math.min(800, Math.round(document.querySelector("#previewStage").getBoundingClientRect().width * devicePixelRatio / 32) * 32));
  await new Promise(r => setTimeout(r, 800));
  return { w: cv.width, h: cv.height, want, frameW: decks[0]._pvImg ? decks[0]._pvImg.width : null, label: document.querySelector("#pvRes")?.textContent };
});
const vidW = await frame.evaluate(() => document.querySelector("video").videoWidth);
check("preview resolution fits the display (480-800)", pvRes.w === pvRes.want && pvRes.w > 480 && pvRes.h === Math.round(pvRes.w * 9 / 16) && pvRes.label === `${pvRes.w}×${pvRes.h}`, JSON.stringify(pvRes));
check("bridge frames at the preview width", pvRes.frameW === Math.min(pvRes.w, vidW), `frame=${pvRes.frameW} video=${vidW}`);
// Background depth: grid at half, diagonals at a quarter of the scroll,
// and both still cover the window at the bottom of the page.
const par = await page.evaluate(async () => {
  window.scrollTo(0, 300);
  await new Promise(r => setTimeout(r, 200));
  const ty = el => { const m = getComputedStyle(el).transform.match(/matrix\(([^)]+)\)/); return m ? +m[1].split(",")[5] : 0; };
  const g = document.querySelector(".bgGrid"), dl = document.querySelector(".diagLayer");
  const at300 = g && dl ? [ty(g), ty(dl)] : null;
  window.scrollTo(0, document.documentElement.scrollHeight);
  await new Promise(r => setTimeout(r, 200));
  const covers = g && dl ? g.getBoundingClientRect().bottom >= innerHeight - 1 && dl.getBoundingClientRect().bottom >= innerHeight - 1 : false;
  window.scrollTo(0, 0);
  return { at300, covers };
});
check("background drifts slower than the page", !!par.at300 && par.at300[0] === -150 && par.at300[1] === -75 && par.covers, JSON.stringify(par));
// (replaced 2026-12-14: "TARGET BPM explains itself" -> the DJ BPM read-out
// explains where it comes from; TARGET BPM was removed)
check("DJ BPM explains itself (no TARGET BPM input)", await page.evaluate(() => !document.querySelector("#targetBpm") && !document.querySelector("#tapBtn")
  && (document.querySelector(".target-box")?.title || "").includes("LipSync") && (document.querySelector(".target-box")?.title || "").includes("SYNC")));
await page.setViewportSize({ width: 1280, height: 720 });

// ---- Phase 5: LipSync (docs/phase5-lipsync-spec.md 9) ----
for (let i = 0; i < 60 && !bridgeIn.some(m => m.type === "prefetch"); i++) await sleep(100);
const d0id = await page.evaluate(() => decks[0].id);
check("bridge: devices asked and loaded deck prefetched", bridgeIn.some(m => m.type === "devices") && bridgeIn.some(m => m.type === "prefetch" && m.id === d0id), JSON.stringify(bridgeIn.slice(0, 6)));
await sleep(200);
check("input devices listed in 詳細", await page.evaluate(() => [...document.querySelectorAll("#lsDevice option")].map(o => o.textContent).join("|").includes("Line In")));
await page.evaluate(() => { const s = document.querySelector("#lsDevice"); if (s) { s.value = "5"; s.dispatchEvent(new Event("change")); } });
await sleep(200);
check("choosing an input tells the bridge", bridgeIn.some(m => m.type === "device" && m.id === 5));
bridgeSend({ type: "level", db: -52, quiet: true, silent: false });
await sleep(200);
check("quiet input is flagged", await page.evaluate(() => { const t = document.querySelector("#lsLevelText"); return !!t && t.textContent === "音が小さい" && t.classList.contains("warn"); }));
// Auto-start: the console introduces itself (extension id) so the bridge
// can register for Native Messaging, and shows the bridge's state.
check("console sends hello with its extension id", bridgeIn.some(m => m.type === "hello" && m.ext === extId));
check("bridge state shown in 詳細", await page.evaluate(() => (document.querySelector("#lsBridgeStatus")?.textContent || "").includes("v0.4（自動起動）")));
// Not installed: Chrome finds no native host -> tell the user what to do.
// (The bridge connection is set aside meanwhile: with a bridge already
// connected the message is rightly not shown.)
await page.evaluate(() => { window.__keepWs = lsWs; lsWs = null; if (typeof lsTryNative === "function") lsTryNative(); });
let nativeTxt = "";
for (let i = 0; i < 20; i++) { nativeTxt = await page.evaluate(() => document.querySelector("#lsBridgeStatus")?.textContent || ""); if (nativeTxt.includes("未導入")) break; await sleep(100); }
await page.evaluate(() => { if (lsWs && lsWs !== window.__keepWs) try { lsWs.close(); } catch (e) {} lsWs = window.__keepWs; });
check("missing bridge: tells to run update.bat", nativeTxt.includes("未導入") && nativeTxt.includes("update.bat"), nativeTxt);
// LIPSYNC on deck 1: the bridge is told which video to follow.
bridgeIn.length = 0;
await page.evaluate(() => decks[0].lsBtn.click());
await sleep(300);
check("LIPSYNC ON sends the video and a relock", bridgeIn.some(m => m.type === "video" && m.id === d0id) && bridgeIn.some(m => m.type === "relock"));
bridgeSend({ type: "ref", id: d0id, state: "error", code: "age", msg: "Sign in to confirm your age" });
await sleep(1200);
check("reference error shown on the deck", await page.evaluate(() => decks[0].lsStateEl.textContent.includes("年齢制限")));
bridgeSend({ type: "ref", id: d0id, state: "ready" });
await sleep(3300); // the 500ms target hold has passed
const lsState = () => page.evaluate(() => ({ exp: ytvjExpected(decks[0].sync, Date.now()), rate: decks[0].sync.rate, base: effRate(decks[0]) }));
// Big offset: two agreeing clocks move the deck.
let st = await lsState();
lsClock({ pos: st.exp + 5 }); await sleep(60); lsClock({ pos: st.exp + 5.06 }); await sleep(300);
let st2 = await lsState();
// Moved by the 5s offset plus the time that passed (well under 0.8s).
const jumped = st2.exp - st.exp - 5;
check("position jump beyond 0.6s (confirmed twice)", jumped > 0 && jumped < 0.8, JSON.stringify({ before: st.exp, after: st2.exp }));
// One clock alone does not move the deck.
st = await lsState();
lsClock({ pos: st.exp + 9 }); await sleep(300);
st2 = await lsState();
check("a single far clock is not enough to jump", st2.exp - st.exp < 1, JSON.stringify({ d: st2.exp - st.exp }));
lsClock({ pos: st2.exp }); await sleep(100);
// Video ahead by 0.2s: rate trimmed to the -8% limit of the human's base.
st = await lsState();
lsClock({ pos: st.exp - 0.2 }); await sleep(250);
st2 = await lsState();
check("assist trims the rate within -8% of the base", Math.abs(st2.rate / st2.base - 0.92) < 0.005, JSON.stringify(st2));
// Ahead by 0.05s: a proportional trim (-0.6 x 0.038 = -2.3%).
st = await lsState();
lsClock({ pos: st.exp - 0.05 }); await sleep(250);
st2 = await lsState();
check("small error: proportional trim", st2.rate / st2.base < 0.995 && st2.rate / st2.base > 0.96, JSON.stringify(st2));
// Low confidence: hands off, back to the human's rate.
st = await lsState();
lsClock({ pos: st.exp - 0.3, conf: 0.2 }); await sleep(250);
st2 = await lsState();
check("low confidence leaves the deck at the base rate", Math.abs(st2.rate - st2.base) < 1e-6 && Math.abs(st2.exp - st.exp) < 0.5, JSON.stringify(st2));
// BPM assist display: the DJ runs 1.2% faster than the set rate.
for (let k = 0; k < 60; k++) { const s3 = await lsState(); lsClock({ pos: s3.exp, rate: s3.base * 1.012 }); await sleep(15); }
await sleep(1100);
const assistTxt = await page.evaluate(() => decks[0].lsAssistEl?.textContent);
check("BPM assist shows how much faster the DJ is", /DJ \+1\.[0-2]%/.test(assistTxt), assistTxt);
check("SYSTEM shows TRACK D01", await page.evaluate(() => document.querySelector("#sysLs").textContent === "TRACK D01"));
// Offset keys: X +0.1, Shift+Z -0.02, saved per video.
await page.evaluate(() => { decks[0].lsOffset = 0; document.activeElement && document.activeElement.blur(); });
await page.keyboard.press("x"); await page.keyboard.press("Shift+z");
await sleep(200);
check("Z/X set the per-video offset", await page.evaluate(async id => { const p = (await chrome.storage.local.get("v_" + id))["v_" + id]; return Math.abs(decks[0].lsOffset - 0.08) < 1e-9 && p && Math.abs(p.lsOffset - 0.08) < 1e-9 && decks[0].lsOfsEl?.textContent === "OFS +0.08s"; }, d0id));
// TAP OFS: "the video is right now" -> offset = video - heard.
st = await lsState();
lsClock({ pos: st.exp - 0.3 }); await sleep(30);
await page.evaluate(() => decks[0].el.querySelector('[data-act="lstap"]')?.click());
const ofs = await page.evaluate(() => decks[0].lsOffset);
check("TAP OFS takes the current difference as the offset", Math.abs(ofs - 0.3) < 0.06, String(ofs));
// Manual operation: relock sent and the clock ignored for a while.
bridgeIn.length = 0;
await page.evaluate(() => nudge(0, 1000));
st = await lsState();
lsClock({ pos: st.exp + 8 }); await sleep(60); lsClock({ pos: st.exp + 8 }); await sleep(300);
st2 = await lsState();
check("manual operation: relock and hold", bridgeIn.some(m => m.type === "relock") && Math.abs(st2.exp - st.exp) < 1.5, JSON.stringify({ d: st2.exp - st.exp }));
// OFF: back to the base rate.
await sleep(3200);
st = await lsState();
lsClock({ pos: st.exp + (await page.evaluate(() => decks[0].lsOffset)) - 0.2 }); await sleep(250);
await page.evaluate(() => decks[0].lsBtn.click());
await sleep(200);
st2 = await lsState();
check("LIPSYNC OFF restores the human's rate", Math.abs(st2.rate - st2.base) < 1e-6 && await page.evaluate(() => !decks[0].lipsync), JSON.stringify(st2));
await page.evaluate(() => { decks[0].lsOffset = 0; });

// ---- Phase 5.5: pool and song detection (docs/pool-brief.md) ----
// (Tolerant clicks/fills: on an old build these elements do not exist
// and the checks must FAIL rather than abort the run.)
const tclick = sel => page.evaluate(s => document.querySelector(s)?.click(), sel);
const tfill = (sel, v) => page.evaluate(([s, v]) => { const e = document.querySelector(s); if (e) e.value = v; }, [sel, v]);
bridgeIn.length = 0;
await tclick("#poolBtn");
await sleep(200);
check("pool drawer asks the bridge for the list", bridgeIn.some(m => m.type === "pool-list") && await page.evaluate(() => document.querySelector("#poolDrawer").classList.contains("open") && document.querySelector("#poolDrawer").classList.contains("online")));
bridgeSend({ type: "pool", items: [{ id: "aaaaaaaaaaa", title: "Song A", state: "ready" }, { id: "bbbbbbbbbbb", title: "Song B", state: "loading" }, { id: "eeeeeeeeeee", title: "Song E", state: "error", code: "age" }], done: 2, total: 3, ready: 1 });
await sleep(200);
check("pool list shows titles, states and progress", await page.evaluate(() => {
  const items = [...document.querySelectorAll("#poolList .pool-item")];
  return items.length === 3 && items[0].querySelector(".t").textContent === "Song A" && items[0].querySelector(".st").classList.contains("ready")
    && items[2].querySelector(".st").textContent.includes("年齢制限") && document.querySelector("#poolCount").textContent === "1/3"
    && document.querySelector("#poolProgress").textContent.includes("2/3");
}));
// bridge 0.6.8: fingerprints. Progress counts them; a song without them
// says so (or that it is being fetched again); ↻ re-analyses one song,
// a long press on 全曲を再解析 every song.
{
  bridgeSend({ type: "pool", items: [{ id: "aaaaaaaaaaa", title: "Song A", state: "ready", fp: true }, { id: "bbbbbbbbbbb", title: "Song B", state: "ready", fp: false },
    { id: "ccccccccccc", title: "Song C", state: "ready", fp: false, fpBusy: true }, { id: "ddddddddddd", title: "Song D", state: "ready", fp: true, redo: true }], done: 4, total: 4, ready: 4, fp: 2 });
  await sleep(200);
  bridgeIn.length = 0;
  const fpv = await page.evaluate(async () => {
    const st = id => document.querySelector(`#poolList .pool-item[data-id="${id}"] .st`)?.textContent;
    const tag = id => { const t = document.querySelector(`#poolList .pool-item[data-id="${id}"] .fpTag`); return t && !t.hidden ? t.textContent : ""; };
    const r = { prog: document.querySelector("#poolProgress").textContent, a: st("aaaaaaaaaaa"), b: st("bbbbbbbbbbb"), c: st("ccccccccccc"), d: st("ddddddddddd"),
      ta: tag("aaaaaaaaaaa"), tb: tag("bbbbbbbbbbb") };
    // 指紋なしだけ: only the songs without fingerprints
    const nf = document.querySelector("#poolNoFp");
    if (nf) {
      nf.click();
      r.onlyNoFp = [...document.querySelectorAll("#poolList .pool-item")].filter(d => !d.hidden).map(d => d.dataset.id);
      nf.click();
    }
    document.querySelector('#poolList .pool-item[data-id="bbbbbbbbbbb"] [data-re]')?.click();
    const all = document.querySelector("#poolReanalyzeAll");
    if (all) { all.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); await new Promise(z => setTimeout(z, 900)); all.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); }
    return r;
  });
  await sleep(200);
  const one = bridgeIn.some(m => m.type === "pool-reanalyze" && m.id === "bbbbbbbbbbb"), all = bridgeIn.some(m => m.type === "pool-reanalyze" && m.all === true);
  check("pool: fingerprints counted, and a song without them (or being re-analysed) says so", fpv.prog.includes("指紋 2/4") && fpv.a === "解析済み"
    && fpv.c.includes("指紋を作成中") && fpv.d.includes("再解析待ち"), JSON.stringify(fpv));
  check("pool: each song shows 指紋 / 指紋なし, and 指紋なしだけ lists only those without", fpv.ta === "指紋" && fpv.tb === "指紋なし"
    && JSON.stringify(fpv.onlyNoFp) === JSON.stringify(["bbbbbbbbbbb", "ccccccccccc"]), JSON.stringify(fpv));
  check("pool: ↻ re-analyses one song, a long press on 全曲を再解析 every song", one && all, JSON.stringify(bridgeIn.filter(m => m.type === "pool-reanalyze")));
}
// bridge 0.6.10: how identification runs on this PC (scan time, how
// often, songs by fingerprints / band energy); a heavy scan is flagged.
{
  bridgeSend({ type: "detect-stats", ms: 120, p95: 180, period: 500, fp: 2400, band: 123 });
  await sleep(150);
  const s1 = await page.evaluate(() => { const e = document.querySelector("#detectStats"); return e ? { t: e.textContent, warn: e.classList.contains("warnText") } : null; });
  bridgeSend({ type: "detect-stats", ms: 900, p95: 1300, period: 1080, fp: 100, band: 2423 });
  await sleep(150);
  const s2 = await page.evaluate(() => { const e = document.querySelector("#detectStats"); return e ? { t: e.textContent, warn: e.classList.contains("warnText") } : null; });
  check("pool: identification's cost on this PC is shown (scan ms, interval, songs by fingerprints / band energy), heavy flagged",
    !!s1 && s1.t.includes("120ms") && s1.t.includes("0.5秒ごと") && s1.t.includes("指紋で照合 2400曲") && !s1.warn && !!s2 && s2.warn && s2.t.includes("重い"), JSON.stringify({ s1, s2 }));
}
// Pool search (song / artist words or the id, any letter width), and the
// drawer's head (with ×) stays in view while a long list scrolls.
{
  const many = Array.from({ length: 60 }, (_, k) => ({ id: "p" + String(k).padStart(10, "0"), title: k === 41 ? "ＹＯＡＳＯＢＩ「アイドル」 Official" : `Song ${k} / Artist`, state: "ready" }));
  bridgeSend({ type: "pool", items: many, done: 60, total: 60, ready: 60 });
  await sleep(200);
  const srch = await page.evaluate(async () => {
    const box = document.querySelector("#poolSearch");
    if (!box) return null;
    const shown = () => [...document.querySelectorAll("#poolList .pool-item")].filter(d => !d.hidden).map(d => d.querySelector(".t").textContent);
    box.value = "yoasobi アイドル"; box.dispatchEvent(new Event("input"));
    const a = shown(), hits = document.querySelector("#poolHits").textContent;
    box.value = "p0000000007"; box.dispatchEvent(new Event("input"));
    const b = shown();
    box.value = ""; box.dispatchEvent(new Event("input"));
    const c = shown().length;
    const dr = document.querySelector("#poolDrawer");
    dr.scrollTop = dr.scrollHeight;
    await new Promise(r => setTimeout(r, 100));
    const x = document.querySelector("#poolClose").getBoundingClientRect();
    const visible = x.top >= 0 && x.bottom <= innerHeight && document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2) === document.querySelector("#poolClose");
    dr.scrollTop = 0;
    return { a, hits, b, c, scrolled: dr.scrollHeight > dr.clientHeight, visible };
  });
  check("pool search: words of the title (any letter width) or the id", !!srch && srch.a.length === 1 && srch.a[0].includes("アイドル") && srch.hits.startsWith("1件")
    && srch.b.length === 1 && srch.c === 60, JSON.stringify(srch));
  check("pool drawer: × stays in view (and clickable) when the list is scrolled down", !!srch && srch.scrolled && srch.visible, JSON.stringify(srch));
  bridgeSend({ type: "pool", items: [{ id: "aaaaaaaaaaa", title: "Song A", state: "ready" }, { id: "bbbbbbbbbbb", title: "Song B", state: "loading" }, { id: "eeeeeeeeeee", title: "Song E", state: "error", code: "age" }], done: 2, total: 3, ready: 1 });
  await sleep(200);
}
await tfill("#poolUrl", "https://www.youtube.com/playlist?list=PLmockPlaylist");
await tclick("#poolAddBtn");
await tfill("#poolUrl", "https://youtu.be/fffffffffff");
await page.evaluate(() => document.querySelector("#poolUrl")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })));
await sleep(200);
check("playlist URL and single video URL go to the bridge", bridgeIn.some(m => m.type === "pool-add-playlist" && m.url.includes("PLmockPlaylist")) && bridgeIn.some(m => m.type === "pool-add" && m.items && m.items[0].id === "fffffffffff"));
await tclick('#poolList .pool-item[data-id="bbbbbbbbbbb"] [data-rm]');
await tclick("#poolRetry");
await page.evaluate(() => { if (history[0]) history[0].pinned = true; });
await tclick("#poolAddPins");
await sleep(200);
check("remove, retry and pinned history reach the bridge", bridgeIn.some(m => m.type === "pool-remove" && m.id === "bbbbbbbbbbb") && bridgeIn.some(m => m.type === "pool-retry") && bridgeIn.some(m => m.type === "pool-add" && m.items.some(x => x.id === d0id)));
await page.evaluate(() => { if (history[0]) { history[0].pinned = false; saveHistory(); } });
check("pool export lists the ids", await page.evaluate(() => { if (typeof poolExportJson !== "function") return false; const j = JSON.parse(poolExportJson()); return j.kind === "pool" && j.items.map(x => x.id).join() === "aaaaaaaaaaa,bbbbbbbbbbb,eeeeeeeeeee"; }));
// The pool is managed as a JSON file of ids (user decision): lenient
// reading of the usual shapes, duplicates dropped, junk skipped.
const parsed = await page.evaluate(() => {
  if (typeof parsePoolFile !== "function") return null;
  const f = o => parsePoolFile(JSON.stringify(o)).map(x => x.id + (x.title ? ":" + x.title : "")).join(",");
  return {
    ids: f(["aaaaaaaaaaa", "bbbbbbbbbbb", "aaaaaaaaaaa", "short"]),
    urls: f(["https://www.youtube.com/watch?v=ccccccccccc&t=3", "https://youtu.be/ddddddddddd"]),
    objs: f({ items: [{ id: "eeeeeeeeeee", title: "E" }, { videoId: "fffffffffff", name: "F" }, { url: "https://www.youtube.com/shorts/ggggggggggg" }] }),
    other: f({ pool: ["hhhhhhhhhhh"] }), any: f({ anything: [{ id: "iiiiiiiiiii" }] })
  };
});
check("pool JSON: ids, URLs, objects and wrappers are read", !!parsed && parsed.ids === "aaaaaaaaaaa,bbbbbbbbbbb" && parsed.urls === "ccccccccccc,ddddddddddd"
  && parsed.objs === "eeeeeeeeeee:E,fffffffffff:F,ggggggggggg" && parsed.other === "hhhhhhhhhhh" && parsed.any === "iiiiiiiiiii", JSON.stringify(parsed));
bridgeIn.length = 0;
const poolJson = { name: "poolfile.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(["aaaaaaaaaaa", "jjjjjjjjjjj"])) };
if (await page.evaluate(() => !!document.querySelector("#poolSync"))) {
  await page.evaluate(() => { poolFileMode = "set"; });
  await page.setInputFiles("#poolFile", poolJson);
  await sleep(300);
  await page.evaluate(() => { poolFileMode = "add"; });
  await page.setInputFiles("#poolFile", poolJson);
  await sleep(300);
}
check("'match the file' sends pool-set, 'add' sends pool-add", bridgeIn.some(m => m.type === "pool-set" && m.items.map(x => x.id).join() === "aaaaaaaaaaa,jjjjjjjjjjj") && bridgeIn.some(m => m.type === "pool-add" && m.items.length === 2));
// JSON pasted into the URL field, or a JSON file dropped on the panel:
// added (never replaces the pool).
bridgeIn.length = 0;
await tfill("#poolUrl", JSON.stringify({ items: [{ id: "lllllllllll", title: "L" }, { id: "mmmmmmmmmmm", title: "M" }] }));
await tclick("#poolAddBtn");
await page.evaluate(() => {
  const dt = new DataTransfer();
  dt.items.add(new File([JSON.stringify(["nnnnnnnnnnn", "https://youtu.be/ooooooooooo"])], "drop.json", { type: "application/json" }));
  document.querySelector("#poolDrawer").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
});
await sleep(300);
const adds = bridgeIn.filter(m => m.type === "pool-add").map(m => m.items.map(x => x.id).join());
check("pool: pasted JSON and a dropped JSON file are added", adds.includes("lllllllllll,mmmmmmmmmmm") && adds.includes("nnnnnnnnnnn,ooooooooooo")
  && !bridgeIn.some(m => m.type === "pool-set"), JSON.stringify(adds));
bridgeSend({ type: "pool", items: [{ id: "aaaaaaaaaaa", title: "Song A", state: "ready" }, { id: "kkkkkkkkkkk", title: "Song K", state: "pending", code: "rate" }], done: 1, total: 2, ready: 1, paused: 540 });
await sleep(200);
check("YouTube rate limit shown as a pause that resumes", await page.evaluate(() => (document.querySelector("#poolProgress")?.textContent || "").includes("あと9分") && [...document.querySelectorAll("#poolList .st")].some(e => e.textContent.includes("自動で再試行"))));
bridgeSend({ type: "pool-error", code: "unavailable", msg: "x" });
await sleep(150);
check("playlist error shown", await page.evaluate(() => document.querySelector("#poolMsg")?.textContent.includes("取得できない")));
await tclick("#detectBtn");
await sleep(150);
const askedOn = bridgeIn.some(m => m.type === "detect" && m.on === true);
bridgeSend({ type: "detect-state", on: true });
await sleep(150);
check("auto-detect toggle", askedOn && await page.evaluate(() => document.querySelector("#detectBtn")?.textContent === "自動検出 ON"));
await tclick("#poolClose");
// Shazam (docs/shazam-study.md): SHAZAM next to 検索 asks the bridge,
// shows listening progress, then the MV candidates with thumbnails and
// → D1-D4 per candidate. Nothing loads by itself; the picked deck loads
// at the heard position (kept through the video's first play) and takes
// LipSync. On-air decks are marked. Automatic answers wait in the bar
// under the preview. The per-deck SHAZAM rows are gone.
{
  const hasShz = await page.evaluate(() => !!document.querySelector("#shazamBtn"));
  const keep = await page.evaluate(() => ({ ids: decks.map(d => d.id), ls: lsTarget }));
  const air = await page.evaluate(() => decks.map((d, i) => typeof ytvjEffOpacity === "function" && ytvjEffOpacity(mix, i) > 0.02));
  const off = air.indexOf(false), on = air.indexOf(true);
  let okAsk = false, okList = false, okLoad = false, okAir = false, okUnconf = false, okAuto = false, okMiss = false, okRate = false, okMore = false, okPick = false, okStar = false, detail = "";
  if (hasShz) {
    bridgeIn.length = 0;
    const idsBefore = await page.evaluate(() => decks.map(d => d.id));
    await tclick("#shazamBtn");
    await sleep(150);
    const req = bridgeIn.find(m => m.type === "shazam");
    okAsk = !!req && req.deck === null && await page.evaluate(() => document.querySelector("#shazamPanel")?.hidden === false);
    if (req) bridgeSend({ type: "shazam-progress", deck: null, req: req.req, sec: 7 });
    await sleep(150);
    const prog = await page.evaluate(() => document.querySelector("#shzStatus").textContent);
    if (req) bridgeSend({ type: "shazam", deck: null, req: req.req, found: true, confirmed: true, title: "Song S", artist: "Band", title_en: "Song S EN", pos: 42.0, rate: 1.0,
      candidates: [{ id: "shzcand0001", title: "Band「Song S」MV", channel: "Band", duration: 200 }, { id: "shzcand0002", title: "Band「Song S」LIVE", channel: "Band", duration: 260 }] });
    await sleep(300);
    const list = await page.evaluate(() => ({ rows: document.querySelectorAll("#shzList .shz-item").length, thumbs: [...document.querySelectorAll("#shzList .thumb")].map(i => i.src.includes("i.ytimg.com/vi/shzcand000")).every(Boolean),
      btns: document.querySelectorAll("#shzList .shz-item:first-child .shzDecks button").length, song: document.querySelector("#shzSong").textContent, ids: decks.map(d => d.id) }));
    okList = prog.includes("7秒") && list.rows === 2 && list.thumbs && list.btns === 4 && list.song.includes("Song S") && JSON.stringify(list.ids) === JSON.stringify(idsBefore);
    detail += `prog=${prog} list=${JSON.stringify(list)}; `;
    if (off >= 0) {
      await page.evaluate(n => document.querySelectorAll("#shzList .shz-item")[0].querySelectorAll(".shzDecks button")[n].click(), off);
      let st = null;
      for (let k = 0; k < 60; k++) { st = await page.evaluate(n => ({ id: decks[n].id, ls: lsTarget, dur: decks[n].sync.duration, pos: ytvjExpected(decks[n].sync, Date.now()) }), off); if (st.id === "shzcand0001" && st.dur > 0) break; await sleep(100); }
      await sleep(1100);
      const live = await page.evaluate(n => document.querySelectorAll("#shzList .shz-item")[0].querySelectorAll(".shzDecks button")[n].classList.contains("live"), off);
      okLoad = st.id === "shzcand0001" && st.ls === off && st.pos > 41 && st.pos < 47 && live;
      okPick = bridgeIn.some(m => m.type === "shazam-pick" && m.id === "shzcand0001" && m.song_title === "Song S" && m.song_artist === "Band" && m.deck === off && m.source === "shazam");
      detail += `load ${JSON.stringify(st)} live=${live}; `;
    }
    if (on >= 0) okAir = await page.evaluate(n => document.querySelectorAll("#shzList .shz-item")[0].querySelectorAll(".shzDecks button")[n].classList.contains("airdeck") && document.querySelectorAll("#shzList .shz-item")[0].querySelectorAll(".shzDecks button")[n].offsetWidth > 0, on);
    bridgeIn.length = 0;
    await tclick("#shzAgain");
    await sleep(150);
    const r2 = bridgeIn.find(m => m.type === "shazam");
    if (r2) bridgeSend({ type: "shazam", deck: null, req: r2.req, found: true, confirmed: false, title: "Maybe", artist: "X", pos: 3, rate: 1, candidates: [{ id: "shzcand0005", title: "X「Maybe」", channel: "X" }] });
    await sleep(250);
    okUnconf = await page.evaluate(() => document.querySelector("#shzStatus").textContent.includes("未確認") && document.querySelectorAll("#shzList .shz-item").length === 1);
    // a video picked before (the bridge marks it): ★ on its card
    await page.evaluate(() => shazamList({ title: "P", artist: "Q", confirmed: true, candidates: [{ id: "shzcand0008", title: "x", channel: "c", picked: 2 }, { id: "shzcand0009", title: "y", channel: "c" }] }));
    okStar = await page.evaluate(() => { const c = document.querySelectorAll("#shzList .shz-item"); return c[0].classList.contains("picked") && c[0].textContent.includes("★") && !c[1].classList.contains("picked"); });
    // first list at once ("more" follows), then the longer list (update)
    bridgeIn.length = 0;
    await tclick("#shzAgain");
    await sleep(150);
    const r5 = bridgeIn.find(m => m.type === "shazam");
    if (r5) bridgeSend({ type: "shazam", deck: null, req: r5.req, found: true, confirmed: true, more: true, title: "Anime Song", artist: "A", pos: 3, rate: 1, candidates: [{ id: "shzcand0006", title: "A「Anime Song」MV", channel: "A" }] });
    await sleep(200);
    const step1 = await page.evaluate(() => ({ n: document.querySelectorAll("#shzList .shz-item").length, st: document.querySelector("#shzStatus").textContent }));
    if (r5) bridgeSend({ type: "shazam", deck: null, req: r5.req, update: true, found: true, confirmed: true, more: false, title: "Anime Song", artist: "A", pos: 4, rate: 1,
      candidates: [{ id: "shzcand0007", title: "TVアニメ「X」ノンクレジットOP", channel: "公式" }, { id: "shzcand0006", title: "A「Anime Song」MV", channel: "A" }] });
    await sleep(200);
    const step2 = await page.evaluate(() => ({ n: document.querySelectorAll("#shzList .shz-item").length, first: document.querySelector("#shzList .shz-item")?.dataset.id, st: document.querySelector("#shzStatus").textContent }));
    okMore = step1.n === 1 && step1.st.includes("アニメ名でも探しています") && step2.n === 2 && step2.first === "shzcand0007" && !step2.st.includes("探しています");
    detail += `more ${JSON.stringify(step1)} ${JSON.stringify(step2)}; `;
    bridgeSend({ type: "shazam", deck: null, auto: true, found: true, title: "Auto Song", artist: "A", pos: 5, rate: 1, candidates: [{ id: "shzcand0004", title: "A「Auto Song」", channel: "A" }] });
    await sleep(200);
    const bar = await page.evaluate(() => ({ shown: document.querySelector("#shazamPanel")?.hidden === false, kind: document.querySelector("#shzKind")?.textContent, n: document.querySelectorAll("#shzList .shz-item").length }));
    await page.evaluate(() => document.querySelectorAll("#shzList .shz-item")[0]?.querySelectorAll(".shzDecks button")[2]?.click());
    let id2 = null;
    for (let k = 0; k < 30; k++) { id2 = await page.evaluate(() => decks[2].id); if (id2 === "shzcand0004") break; await sleep(100); }
    okAuto = bar.shown && bar.kind === "自動" && bar.n === 1 && id2 === "shzcand0004";
    detail += `auto ${JSON.stringify(bar)} ${id2}; `;
    bridgeIn.length = 0;
    await tclick("#shzAgain");
    await sleep(150);
    const r3 = bridgeIn.find(m => m.type === "shazam");
    if (r3) bridgeSend({ type: "shazam", deck: null, req: r3.req, found: false, error: "nomatch" });
    await sleep(200);
    okMiss = await page.evaluate(() => document.querySelector("#shzStatus").textContent.includes("見つからない") && !document.querySelector("#shzAgain").disabled);
    // Shazam's rate limit: say how long to wait (not "network")
    bridgeIn.length = 0;
    await tclick("#shzAgain");
    await sleep(150);
    const r4 = bridgeIn.find(m => m.type === "shazam");
    if (r4) bridgeSend({ type: "shazam", deck: null, req: r4.req, found: false, error: "rate", retry: 42 });
    await sleep(200);
    okRate = await page.evaluate(() => { const t = document.querySelector("#shzStatus").textContent; return t.includes("回数制限") && t.includes("42秒"); });
    await tclick("#shazamAutoBtn");
    await sleep(150);
    okMiss = okMiss && bridgeIn.some(m => m.type === "shazam-auto" && m.on === false);
    await tclick("#shazamAutoBtn");
    await tclick("#shzClose");
  }
  // Put the decks back for the tests that follow.
  await page.evaluate(async k => {
    for (let i = 0; i < decks.length; i++) {
      if (decks[i].id !== k.ids[i] && k.ids[i]) await loadDeck(i, "https://www.youtube.com/watch?v=" + k.ids[i]);
    }
    if (lsTarget !== k.ls) { if (lsTarget >= 0) lsRestoreBase(decks[lsTarget]); lsSetTarget(k.ls); }
  }, keep);
  await sleep(800);
  // The panel is docked beside the preview: it does not cover the decks.
  const cover = await page.evaluate(() => { if (typeof shazamOpen !== "function" || !document.querySelector("#shazamPanel")) return false; shazamOpen(true); const p = document.querySelector("#shazamPanel").getBoundingClientRect(); const d4 = decks[3].el.getBoundingClientRect(); const r = p.bottom <= d4.top || p.top >= d4.bottom || p.right <= d4.left || p.left >= d4.right; shazamOpen(false); return r; });
  check("Shazam: the panel does not cover the decks", cover);
  // FIND group: search, Shazam, history, pool together
  check("FIND group holds 検索 / SHAZAM / 履歴 / プール", await page.evaluate(() => [...document.querySelectorAll(".findGroup button")].map(b => b.id).join() === "searchBtn,shazamBtn,historyBtn,poolBtn"));
  // History → pool
  bridgeIn.length = 0;
  await page.evaluate(() => { renderHistory(); const b = document.querySelector("#historyList [data-pool]"); if (b) b.click(); }).catch(() => {});
  await sleep(150);
  const histId = await page.evaluate(() => history[0] && history[0].id);
  check("history: ＋POOL adds the video to the pool", !!histId && bridgeIn.some(m => m.type === "pool-add" && m.items[0].id === histId), histId);
  check("Shazam: one button next to 検索 opens the panel and asks the bridge; per-deck rows gone",
    okAsk && await page.evaluate(() => !document.querySelector('[data-act="shazam"]') && document.querySelector("#shazamBtn").previousElementSibling?.id === "searchBtn"), detail);
  check("Shazam: progress, then candidates with thumbnails and D1-D4; nothing loads by itself", okList);
  check("Shazam: a picked deck loads the MV at the heard position and takes LipSync", okLoad);
  check("Shazam: on-air decks are marked in the candidate list", okAir || on < 0);
  check("Shazam: an unconfirmed answer is listed and labelled", okUnconf);
  check("Shazam: an automatic answer fills the idle panel; D3 loads it", okAuto);
  check("Shazam: no match is said; auto toggle reaches the bridge", okMiss);
  check("Shazam: its rate limit says how long to wait", okRate);
  check("Shazam: the first videos at once, the longer list (anime's name) replaces them", okMore);
  check("Shazam: a loaded candidate is reported (kept in shazam-picks.csv)", okPick);
  check("Shazam: videos picked before are marked ★", okStar);
}

// DJ BPM (TARGET BPM removed): the bridge measures each MV's BPM and first
// beat ('ready'); a deck uses it unless the VJ set it by hand. The DJ BPM
// is the LipSync deck's BPM x the rate LipSync follows; SYNC decks (generic
// VJ clips) play at it.
{
  const has = await page.evaluate(() => typeof djBpm !== "undefined" && typeof applyMeasuredTempo === "function");
  let r = null;
  if (has) {
    const keepIds = await page.evaluate(() => ({ ids: decks.map(d => d.id), ls: lsTarget }));
    await page.evaluate(async () => {
      await loadDeck(2, "https://www.youtube.com/watch?v=tempo000001");
      await loadDeck(3, "https://www.youtube.com/watch?v=tempo000002");
      decks[3].sourceBpm = 140; decks[3].bpmManual = true;
    });
    bridgeSend({ type: "ref", id: "tempo000001", state: "ready", bpm: 120, beat0: 0.25, bpm_conf: 0.6 });
    await sleep(200);
    const auto = await page.evaluate(() => ({ bpm: decks[2].sourceBpm, ph: decks[2].phaseRef, cls: decks[2].srcInput.classList.contains("auto") }));
    await page.evaluate(() => { if (lsTarget >= 0 && lsTarget !== 2) lsRestoreBase(decks[lsTarget]); lsSetTarget(2); });
    for (let k = 0; k < 8; k++) { lsClock({ pos: 30 + k * 0.3, rate: 1.05 }); await sleep(300); }
    await sleep(1200);
    const dj = await page.evaluate(() => djBpm);
    await page.evaluate(() => toggleSync(3));
    await sleep(200);
    const rate3 = await page.evaluate(() => effRate(decks[3]));
    bridgeSend({ type: "ref", id: "tempo000002", state: "ready", bpm: 99, beat0: 0.1 });
    await sleep(200);
    const manual = await page.evaluate(() => decks[3].sourceBpm);
    const shown = await page.evaluate(() => document.querySelector("#djBpm").textContent);
    r = { auto, dj, rate3, manual, shown };
    await page.evaluate(async k => {
      if (decks[3].syncOn) toggleSync(3);
      for (let i = 0; i < decks.length; i++) if (decks[i].id !== k.ids[i]) { if (k.ids[i]) await loadDeck(i, "https://www.youtube.com/watch?v=" + k.ids[i]); else ejectDeck(i); }
      if (lsTarget !== k.ls) { if (lsTarget >= 0) lsRestoreBase(decks[lsTarget]); lsSetTarget(k.ls); }
    }, keepIds);
    await sleep(600);
  }
  check("tempo: a video's BPM and first beat come from the bridge", !!r && r.auto.bpm === 120 && r.auto.ph === 0.25 && r.auto.cls, JSON.stringify(r));
  check("DJ BPM = LipSync deck's BPM x LipSync's rate (shown in the header)", !!r && Math.abs(r.dj - 126) < 0.05 && r.shown === "126.0", JSON.stringify(r));
  check("SYNC deck plays at the DJ BPM (126 / 140)", !!r && Math.abs(r.rate3 - 0.9) < 0.002, JSON.stringify(r));
  check("a BPM set by hand is not overwritten by the measurement", !!r && r.manual === 140, JSON.stringify(r));
}

// Next to an enlarged (selected) deck the others are narrow: their skip
// buttons shrink with them and stay readable (the fixed 14px labels were
// cut off), on a 1366-wide laptop screen.
{
  await page.setViewportSize({ width: 1366, height: 768 });
  await sleep(500);
  const fit = await page.evaluate(async () => {
    selectDeck(0);
    await new Promise(r => setTimeout(r, 600));
    const res = [1, 2, 3].map(i => {
      const bs = [...decks[i].toggleBtn.parentElement.querySelectorAll("button")];
      const row = decks[i].toggleBtn.parentElement.getBoundingClientRect(), deck = decks[i].el.getBoundingClientRect();
      return { cut: bs.filter(b => b.scrollWidth > b.clientWidth + 1).map(b => b.textContent), out: row.right > deck.right + 1, fs: getComputedStyle(bs[0]).fontSize, w: Math.round(deck.width) };
    });
    selectDeck(0);
    return res;
  });
  check("narrow decks next to an enlarged one: the skip buttons fit, readable (11px or more), not cut", fit.every(r => !r.cut.length && !r.out && parseFloat(r.fs) >= 11), JSON.stringify(fit));
  await page.setViewportSize({ width: 1280, height: 720 });
}

// Phone link (docs/phone-link.md): the switch in 詳細 and the URL to give
// the phone; a song from the phone opens the SHAZAM panel ("スマホ").
{
  const has = await page.evaluate(() => !!document.querySelector("#phoneBtn"));
  let ok1 = false, ok2 = false, info = null, noReply = "", named = "", urlBox = null;
  const fwSeen = {};
  if (has) {
    bridgeIn.length = 0;
    await page.evaluate(() => document.querySelector("#phoneBtn").click());
    await sleep(150);
    const asked = bridgeIn.some(m => m.type === "phone" && m.on === true);
    // a bridge that does not answer (older than 0.6.0): the button says so
    await sleep(3300);
    noReply = await page.evaluate(() => document.querySelector("#phoneErr").textContent);
    bridgeSend({ type: "phone-info", on: true, urls: ["http://192.168.1.20:28780/phone?k=abc123"], key: "abc123", port: 28780 });
    await sleep(150);
    info = await page.evaluate(() => ({ btn: document.querySelector("#phoneBtn").textContent, url: document.querySelector("#phoneUrl").textContent, shown: !document.querySelector("#phoneUrl").hidden }));
    ok1 = asked && info.btn === "スマホ連携 ON" && info.shown && info.url.includes("192.168.1.20:28780/phone?k=abc123");
    await page.evaluate(() => shazamOpen(false));
    // bridge 0.6.4: the fixed name comes first and is labelled for the macro
    bridgeSend({ type: "phone-info", on: true, name: "ytvj-abc123.local", key: "abc123", port: 28780, name_seen: 42, name_answered: 0,
      urls: ["http://ytvj-abc123.local:28780/phone?k=abc123", "http://192.168.1.20:28780/phone?k=abc123"] });
    await sleep(150);
    named = await page.evaluate(() => document.querySelector("#phoneUrl").textContent);
    urlBox = await page.evaluate(() => {
      document.querySelector("#advMenu").open = true;
      const u = document.querySelector("#phoneUrl"), lines = u.textContent.split("\n").length;
      const lh = parseFloat(getComputedStyle(u).lineHeight);
      const r = { lines, h: Math.round(u.getBoundingClientRect().height), lh, panelW: Math.round(document.querySelector("#advMenu .advPanel").getBoundingClientRect().width) };
      document.querySelector("#advMenu").open = false;
      return r;
    });
    // bridge 0.6.5: a public network (Windows Firewall): one button lets
    // the phone link in there, and takes it back
    const fwInfo = { type: "phone-info", on: true, name: "ytvj-abc123.local", key: "abc123", port: 28780, urls: ["http://ytvj-abc123.local:28780/phone?k=abc123"] };
    bridgeSend({ ...fwInfo, fw: { public: true, allowed: false, networks: ["eduroam (Public)"] } });
    await sleep(150);
    bridgeIn.length = 0;
    fwSeen.before = await page.evaluate(() => ({ shown: !document.querySelector("#phoneFwBtn").hidden, text: document.querySelector("#phoneFw").textContent }));
    await page.evaluate(() => document.querySelector("#phoneFwBtn").click());
    await sleep(150);
    fwSeen.asked = bridgeIn.some(m => m.type === "phone-firewall" && m.allow === true);
    bridgeSend({ ...fwInfo, fw: { public: true, allowed: true, networks: ["eduroam (Public)"] }, fw_msg: "パブリックの回線でも受け付けるようにした" });
    await sleep(150);
    bridgeIn.length = 0;
    fwSeen.after = await page.evaluate(() => document.querySelector("#phoneFwBtn").textContent);
    await page.evaluate(() => document.querySelector("#phoneFwBtn").click());
    await sleep(150);
    fwSeen.back = bridgeIn.some(m => m.type === "phone-firewall" && m.allow === false);
    bridgeSend({ type: "shazam", deck: null, req: "phone", source: "phone", found: true, confirmed: true, title: "Phone Song", artist: "P", pos: null, rate: 1,
      candidates: [{ id: "phonecand01", title: "P「Phone Song」MV", channel: "P" }] });
    await sleep(200);
    ok2 = await page.evaluate(() => !document.querySelector("#shazamPanel").hidden && document.querySelector("#shzKind").textContent === "スマホ"
      && document.querySelectorAll("#shzList .shz-item").length === 1);
    bridgeSend({ type: "phone-info", on: false, urls: [], key: "abc123", port: 28780 });
    await page.evaluate(() => shazamOpen(false));
  }
  check("phone link: the switch asks the bridge and shows the URL for the phone", ok1, JSON.stringify(info));
  check("phone link: the fixed-name URL is shown first, for the macro, with the IP below", named.indexOf("回線が変わっても同じ") >= 0
    && named.indexOf("ytvj-abc123.local:28780/phone?k=abc123") < named.indexOf("192.168.1.20"), named);
  check("phone link: the URLs sit on one line each in a wide panel (not a tall column)",
    !!urlBox && urlBox.h <= urlBox.lines * urlBox.lh + 24 && urlBox.panelW > 420, JSON.stringify(urlBox));
  check("phone link: how many name questions reached the bridge and were answered is shown", /届いた 42.*答えた 0/.test(named), named);
  check("phone link: on a public network, a button lets only the phone link in (and takes it back)",
    fwSeen.before?.shown && fwSeen.before.text.includes("パブリック") && fwSeen.asked && fwSeen.after === "パブリックでの許可を外す" && fwSeen.back, JSON.stringify(fwSeen));
  check("phone link: a song from the phone opens the panel (スマホ)", ok2);
  check("phone link: no answer from the bridge is said (update needed)", noReply.includes("返事がない") && noReply.includes("0.6.0"), noReply);
}

// A detected song: candidate bar; "→ D2" loads it at the heard position
// and starts LipSync there.
bridgeIn.length = 0;
bridgeSend({ type: "detect", id: "ccccccccccc", title: "Song C", pos: 42.0, rate: 1, score: 0.52 });
await sleep(200);
check("detected song offered under the preview", await page.evaluate(() => { const b = document.querySelector("#detectBar"); return !!b && !b.hidden && b.querySelector(".detTitle").textContent === "Song C" && b.querySelectorAll(".detBtns button").length === 4; }));
// bridge 0.6.6: a song heard once is offered at once as 候補 (with the
// load buttons), and marked 確定 when confirmed
{
  bridgeSend({ type: "detect", id: "ddddddddddd", title: "Song D", pos: 10.0, rate: 1, score: 0.3, cand: true });
  await sleep(150);
  const c1 = await page.evaluate(() => { const b = document.querySelector("#detectBar"); return { kind: b.querySelector(".detKind")?.textContent, cand: b.classList.contains("cand"), title: b.querySelector(".detTitle").textContent, btns: b.querySelectorAll(".detBtns button").length }; });
  bridgeSend({ type: "detect", id: "ddddddddddd", title: "Song D", pos: 10.5, rate: 1, score: 0.3, cand: true, fp: true });
  await sleep(150);
  c1.fpKind = await page.evaluate(() => document.querySelector("#detectBar .detKind")?.textContent);
  bridgeSend({ type: "detect", id: "ddddddddddd", title: "Song D", pos: 11.0, rate: 1, score: 0.4 });
  await sleep(150);
  const c2 = await page.evaluate(() => { const b = document.querySelector("#detectBar"); return { kind: b.querySelector(".detKind")?.textContent, cand: b.classList.contains("cand") }; });
  check("a candidate (heard once) is offered at once as 候補 with the load buttons, then 確定", c1.kind.startsWith("候補") && c1.cand && c1.title === "Song D" && c1.btns === 4 && c2.kind.startsWith("確定") && !c2.cand, JSON.stringify({ c1, c2 }));
  check("detection says when it came from the song's fingerprints (候補・指紋)", c1.fpKind === "候補・指紋", JSON.stringify(c1));
  bridgeSend({ type: "detect", id: "ccccccccccc", title: "Song C", pos: 42.0, rate: 1, score: 0.52 });
  await sleep(150);
}
const tDet = Date.now();
await tclick('#detectBar [data-det="1"]');
let ld = null;
for (let i = 0; i < 30; i++) { ld = await page.evaluate(() => ({ id: decks[1].id, target: lsTarget, exp: ytvjExpected(decks[1].sync, Date.now()) })); if (ld.id === "ccccccccccc") break; await sleep(100); }
const elapsedDet = (Date.now() - tDet) / 1000;
check("loading a detected song starts at the heard position with LipSync on", ld.id === "ccccccccccc" && ld.target === 1 && ld.exp > 42 && ld.exp < 42 + elapsedDet + 1.2 && bridgeIn.some(m => m.type === "video" && m.id === "ccccccccccc"), JSON.stringify({ ld, elapsedDet }));
await sleep(1200);
check("candidate bar marks the following deck", await page.evaluate(() => document.querySelector('#detectBar [data-det="1"]')?.textContent === "D2 追従中"));
bridgeSend({ type: "detect", id: null });
await sleep(150);
check("candidate bar hides when nothing is detected", await page.evaluate(() => !!document.querySelector("#detectBar") && document.querySelector("#detectBar").hidden));
await page.evaluate(() => { if (lsTarget === 1) toggleLipsync(1); ejectDeck(1); });

// ---- Phase 2.5 ----
// FALLBACK removed; deck label only on the preview, never the output.
check("FALLBACK removed", await page.evaluate(() => !document.querySelector("#fallbackBtn")) && await outPage.evaluate(() => !document.querySelector("#stageFallback")));
check("output has no deck label", await outPage.evaluate(() => !document.querySelector("#stageLabel")));
await page.click("#labelBtn");
check("label button shows its state", await page.evaluate(() => !document.querySelector("#labelBtn").classList.contains("active") && showLabel === false));
await page.click("#labelBtn");
// Collapsibles: FX + captions, diagnostics/recovery, header details.
check("FX and captions folded", await page.evaluate(() => {
  const el = decks[0].el;
  return ["[data-hue]", "[data-sat]", "[data-zoom]", '[data-fx="invert"]', '[data-act="cc"]'].every(s => el.querySelector(s).closest("details"));
}));
check("diagnostics folded", await page.evaluate(() => !!decks[0].statusEl.closest("details") && !!decks[0].el.querySelector('[data-act="reloadmon"]').closest("details")));
check("LIPSYNC calibration and UI crop in details", await page.evaluate(() => !!document.querySelector("#lsCalib").closest("#advMenu") && !!document.querySelector("#cropBtn").closest("#advMenu")));
// Key help matches the code.
// Phase 3.5 replaced this check (Z/X left with the crossfader); Phase 5
// replaced it again: Z/X now set the LipSync offset, so the help must
// list them for that and must not mention a crossfader.
check("key help: arrows, Z/X for the LipSync offset, no crossfader", await page.evaluate(() => { const t = document.querySelector("#keyHelp").textContent; return t.includes("±1秒") && t.includes("Z / X") && t.includes("ずらし量") && !t.includes("クロスフェーダー"); }));
// Keyboard target mark follows 1-4.
check("keyboard target marked", await page.evaluate(() => decks[0].el.classList.contains("kbd-target")));
await page.keyboard.press("2");
check("keyboard target follows 1-4", await page.evaluate(() => decks[1].el.classList.contains("kbd-target") && !decks[0].el.classList.contains("kbd-target")));
await page.keyboard.press("1"); await page.keyboard.press("1");
// Per-video BPM memory: a typed BPM is saved and restored on LOAD.
await page.fill(".deck input[type=number]", "150");
await sleep(200);
check("source BPM saved per video", await page.evaluate(async () => (await chrome.storage.local.get("v_dQw4w9WgXcQ")).v_dQw4w9WgXcQ.sourceBpm === 150));
// Another video on deck 1: its first bridge frame arrives at once (not
// up to 2s later), and the BPM of the first video comes back on reload.
const loadAt = Date.now();
await page.fill('.deck input[type="text"]', "aaaaaaaaaaa");
await page.click(".deck .loadbtn");
await page.waitForFunction(() => decks[0].id === "aaaaaaaaaaa" && !decks[0]._snapImg, null, { timeout: 5000 }).catch(() => {});
let freshSnapMs = null;
for (let i = 0; i < 40; i++) { if (await page.evaluate(() => !!decks[0]._snapImg && decks[0].id === "aaaaaaaaaaa")) { freshSnapMs = Date.now() - loadAt; break; } await sleep(50); }
check("fresh snapshot soon after loading another video", freshSnapMs != null && freshSnapMs < 1600, `${freshSnapMs}ms`);
await page.fill(".deck input[type=number]", "120");
await page.fill('.deck input[type="text"]', "dQw4w9WgXcQ");
await page.click(".deck .loadbtn");
await page.waitForFunction(() => decks[0].id === "dQw4w9WgXcQ", null, { timeout: 5000 });
await sleep(300);
check("source BPM restored on LOAD", await page.evaluate(() => decks[0].sourceBpm === 150 && decks[0].srcInput.value === "150"));
// History: thumbnails, pin to top, clear keeps pins.
await page.click("#historyBtn");
check("history shows thumbnails", await page.evaluate(() => [...document.querySelectorAll("#historyList .thumb")].some(im => im.src.includes("i.ytimg.com/vi/dQw4w9WgXcQ/"))));
await page.evaluate(() => { const items = [...document.querySelectorAll("#historyList .hist-item")]; items[items.length - 1].querySelector("[data-pin]").click(); });
const pinnedId = await page.evaluate(() => history[0].pinned ? history[0].id : null);
check("pinned entry moves to top", !!pinnedId);
await page.click("#histClear");
check("clear keeps pinned entries", await page.evaluate(async id => history.length === 1 && history[0].id === id && (await chrome.storage.local.get("ytjHistory")).ytjHistory.length === 1, pinnedId));
await page.click("#histClose");
// Long-press guard: a click does not eject; holding does.
const ejectBtn = page.locator('.deck [data-act="eject"]').first();
await ejectBtn.click();
await sleep(300);
check("eject ignores a short click", await page.evaluate(() => decks[0].id === "dQw4w9WgXcQ"));
// Preview anomaly mark: with the output window gone, a visible deck is
// flagged (the preview is rebuilt from the console monitors).
await outPage.close();
let mark = null;
for (let i = 0; i < 30; i++) { mark = await page.evaluate(() => decks[0]._pvMark); if (mark) break; await sleep(200); }
check("preview flags a missing output player", mark === "出力停止", String(mark));
await ejectBtn.hover();
await page.mouse.down();
await sleep(800);
await page.mouse.up();
await sleep(200);
check("eject fires on long press", await page.evaluate(() => decks[0].id === null));

// ---- Phase 4.5: search window (docs/search-window-spec.md) ----
const searchWins = () => sw.evaluate(async () => (await chrome.windows.getAll({ populate: true })).filter(w => w.tabs.some(t => (t.url || t.pendingUrl || "").startsWith("https://www.youtube.com/"))).map(w => ({ id: w.id, type: w.type, tab: w.tabs[0].id, muted: !!(w.tabs[0].mutedInfo && w.tabs[0].mutedInfo.muted) })));
let searchPage = null;
if (await page.evaluate(() => !!document.querySelector("#searchBtn"))) {
  // The window opens blank, is muted, then navigates to YouTube.
  await page.click("#searchBtn");
  for (let i = 0; i < 50 && !searchPage; i++) {
    searchPage = ctx.pages().find(p => p.url().startsWith("https://www.youtube.com/")) || null;
    if (!searchPage) await sleep(200);
  }
}
await sleep(1500);
let sws = await searchWins();
check("search opens one muted popup with YouTube", !!searchPage && sws.length === 1 && sws[0].type === "popup" && sws[0].muted, JSON.stringify(sws));
await page.bringToFront();
await page.click("#searchBtn").catch(() => {});
await sleep(800);
check("search again reuses the same window", (await searchWins()).length === 1);
// Send bar on a thumbnail (hover) -> deck 2.
let hovOk = false, d2 = null;
if (searchPage) {
  await searchPage.waitForSelector("#ytvj-search-bridge", { state: "attached", timeout: 8000 }).catch(() => {});
  await searchPage.hover("#thumb0");
  await sleep(300);
  hovOk = await searchPage.locator('#ytvj-search-bridge .hov button[data-deck="1"]').isVisible().catch(() => false);
  if (hovOk) await searchPage.click('#ytvj-search-bridge .hov button[data-deck="1"]');
  for (let i = 0; i < 30; i++) { d2 = await page.evaluate(() => decks[1].id); if (d2 === "aaaaaaaaaaa") break; await sleep(100); }
}
check("thumbnail send bar loads deck 2", hovOk && d2 === "aaaaaaaaaaa", `bar=${hovOk} deck2=${d2}`);
check("send bar shows the result", !!searchPage && (await searchPage.locator("#ytvj-search-bridge .hov .msg").textContent().catch(() => "")).includes("D2"));
// + POOL from the search window reaches the bridge (via the console).
bridgeIn.length = 0;
if (searchPage) {
  await searchPage.hover("#thumb1");
  await sleep(300);
  await searchPage.click('#ytvj-search-bridge .hov button[data-pool]').catch(() => {});
  await sleep(400);
}
check("+POOL in the search window adds to the pool", bridgeIn.some(m => m.type === "pool-add" && m.items && m.items[0].id === "ccccccccccc") && !!searchPage && (await searchPage.locator("#ytvj-search-bridge .hov .msg").textContent().catch(() => "")).includes("POOL"));
// Watch page: the dock offers the current video -> deck 3.
let d3 = null;
if (searchPage) {
  await searchPage.goto("https://www.youtube.com/watch?v=bbbbbbbbbbb");
  await searchPage.waitForSelector('#ytvj-search-bridge .cur button[data-deck="2"]', { state: "visible", timeout: 8000 }).catch(() => {});
  await searchPage.click('#ytvj-search-bridge .cur button[data-deck="2"]').catch(() => {});
  for (let i = 0; i < 30; i++) { d3 = await page.evaluate(() => decks[2].id); if (d3 === "bbbbbbbbbbb") break; await sleep(100); }
}
check("watch page dock loads deck 3", d3 === "bbbbbbbbbbb", String(d3));
// Speaker button unmutes this tab only, and back.
let muteFlip = null;
if (searchPage) {
  await searchPage.click("#ytvj-search-bridge .mute").catch(() => {});
  await sleep(400);
  const a = (await searchWins())[0];
  await searchPage.click("#ytvj-search-bridge .mute").catch(() => {});
  await sleep(400);
  const b = (await searchWins())[0];
  muteFlip = a && b ? [a.muted, b.muted] : null;
}
check("speaker button toggles the search tab sound", !!muteFlip && muteFlip[0] === false && muteFlip[1] === true, JSON.stringify(muteFlip));
// An ordinary YouTube tab gets nothing injected.
{
  const plain = await ctx.newPage();
  await plain.goto("https://www.youtube.com/");
  await sleep(1500);
  check("ordinary YouTube tabs are untouched", await plain.evaluate(() => !document.querySelector("#ytvj-search-bridge")));
  await plain.close();
}
// Drop a YouTube link on deck 4; other text is ignored.
await page.bringToFront();
const dropOn = (i, type, text) => page.evaluate(([i, type, text]) => {
  const dt = new DataTransfer(); dt.setData(type, text);
  const el = decks[i].el;
  el.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
  el.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
}, [i, type, text]);
await dropOn(3, "text/uri-list", "https://www.youtube.com/watch?v=ccccccccccc&list=xyz");
let d4 = null;
for (let i = 0; i < 30; i++) { d4 = await page.evaluate(() => decks[3].id); if (d4 === "ccccccccccc") break; await sleep(100); }
check("dropping a YouTube link loads the deck", d4 === "ccccccccccc", String(d4));
await dropOn(3, "text/plain", "hello world");
await sleep(300);
check("dropping other text is ignored", await page.evaluate(() => decks[3].id === "ccccccccccc"));
// The / key opens it again after it was closed.
if (sws[0]) await sw.evaluate(id => chrome.windows.remove(id), sws[0].id).catch(() => {});
await sleep(600);
await page.bringToFront();
await page.evaluate(() => document.activeElement && document.activeElement.blur());
await page.keyboard.press("/");
await sleep(1500);
check("/ key opens the search window", (await searchWins()).length === 1);
check("key help lists /", await page.evaluate(() => [...document.querySelectorAll("#keyHelp td:first-child")].some(td => td.textContent.trim() === "/")));
for (const w of await searchWins()) await sw.evaluate(id => chrome.windows.remove(id), w.id).catch(() => {});
await page.bringToFront();

// Deck 3 loops too (the reported case): decks 2-4 were loaded above.
await page.waitForFunction(() => decks[2].sync.id && decks[2].sync.duration > 0 && decks[2].player.domState, null, { timeout: 15000 }).catch(() => {});
const er3 = await endRestart(2);
check("deck 3 restarts at end (clock and player)", endOk(er3), JSON.stringify(er3));

// Single-instance: opening a second console must close the first
{
  const extId2 = new URL(page.url()).hostname;
  const page2 = await ctx.newPage();
  await page2.goto(`chrome-extension://${extId2}/console.html`);
  await sleep(1500);
  const consoles = ctx.pages().filter(p => p.url().includes("console.html") && !p.isClosed());
  check("duplicate console tab closed", consoles.length === 1, `count=${consoles.length}`);
}

// Bridge on a fallback port (another program holds 8765 on the user's
// PC): when the connection drops, the console asks the ports for /ytvj
// and reconnects where the bridge answers.
{
  const altIn = [];
  const altHttp = http.createServer((req, res) => {
    if (req.url.startsWith("/ytvj")) { res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" }); res.end("ytvj-lipsync 0.4.2\n"); }
    else { res.writeHead(404); res.end(); }
  });
  const altOk = await new Promise(r => { altHttp.once("error", () => r(false)); altHttp.listen(28765, "127.0.0.1", () => r(true)); });
  await ctx.routeWebSocket("ws://127.0.0.1:28765/", ws => {
    ws.onMessage(msg => { try { altIn.push(JSON.parse(msg)); } catch (e) {} });
  });
  if (bridgeRoute) bridgeRoute.close();
  let found = false;
  for (let i = 0; i < 30 && altOk; i++) { if (altIn.some(m => m.type === "hello")) { found = true; break; } await sleep(500); }
  check("console finds the bridge on a fallback port (/ytvj)", found, altOk ? `${altIn.length} msgs` : "port 28765 busy on this machine");
  altHttp.close();
}

// Auto-update: serve a newer version -> console detects it and reloads
// the extension. Note: chrome.runtime.reload() drops extensions loaded
// via --load-extension in test builds (branded Chrome reloads unpacked
// extensions normally), so here we assert the reload trigger itself,
// and verify the reopen logic separately across a browser restart.
serveVersion = "9.9.9";
let reloadTriggered = false;
for (let i = 0; i < 40; i++) {
  if (page.isClosed()) { reloadTriggered = true; break; }
  await sleep(500);
}
serveVersion = manifest.version;
check("auto-update detects version and reloads", reloadTriggered);
await ctx.close();

// Reopen logic: with the reopen flag set, a service-worker restart
// (browser relaunch on the same profile) must reopen the console.
import os from "os";
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "ytvj-profile-"));
const launchOpts = {
  channel: "chromium",
  args: [`--load-extension=${extPath}`, `--disable-extensions-except=${extPath}`]
};
const ctx2 = await chromium.launchPersistentContext(profileDir, launchOpts);
let sw2 = ctx2.serviceWorkers()[0] || await ctx2.waitForEvent("serviceworker", { timeout: 15000 });
await sw2.evaluate(async () => { await chrome.storage.local.set({ reopenConsole: true }); });
await ctx2.close();
const ctx3 = await chromium.launchPersistentContext(profileDir, launchOpts);
let reopened = null;
for (let i = 0; i < 30; i++) {
  reopened = ctx3.pages().find(p => p.url().includes("console.html"));
  if (reopened) break;
  await sleep(500);
}
check("console reopens after SW restart with flag", !!reopened);
await ctx3.close();

console.log(`\n${pass} passed, ${fail} failed`);
updServer.close();
process.exit(fail ? 1 : 0);
