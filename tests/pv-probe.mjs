// Preview responsiveness probe: 4 mock decks all visible, then measures
// for WINDOW ms the console's frame rate (rAF), how often the PROGRAM
// preview is drawn, and the delay from a bridge frame arriving to the
// preview draw that shows it. Optional CSS injection isolates styles.
//   EXT=<dir> [CSS="<css>"] [W=1920 H=1080] [PVW=640] node pv-probe.mjs
// delayMs: bridge capture -> preview draw when the bridge stamps frames
// (cap), else console receipt -> draw.
import { chromium } from "playwright";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const here = path.dirname(fileURLToPath(import.meta.url));
const extPath = path.resolve(process.env.EXT || path.join(here, "../extension"));
const WINDOW = +(process.env.WINDOW || 6000);
const mockHtml = fs.readFileSync(path.join(here, "mock-embed.html"), "utf8");
const media = fs.readFileSync(path.join(here, "mock-media.webm"));
const ctx = await chromium.launchPersistentContext("", { channel: "chromium", viewport: { width: +(process.env.W || 1920), height: +(process.env.H || 1080) },
  args: [`--load-extension=${extPath}`, `--disable-extensions-except=${extPath}`, "--autoplay-policy=no-user-gesture-required"] });
await ctx.route("**://www.youtube-nocookie.com/embed/**", r => r.fulfill({ contentType: "text/html", body: mockHtml }));
await ctx.route("**://www.youtube-nocookie.com/mock-media.webm", route => {
  const m = /bytes=(\d+)-(\d*)/.exec(route.request().headers()["range"] || "");
  const start = m ? +m[1] : 0, end = m && m[2] ? +m[2] : media.length - 1;
  return route.fulfill({ status: 206, contentType: "video/webm", headers: { "Content-Range": `bytes ${start}-${end}/${media.length}`, "Accept-Ranges": "bytes" }, body: media.subarray(start, end + 1) });
});
await ctx.route("**://www.youtube.com/oembed**", r => r.fulfill({ contentType: "application/json", body: '{"title":"Mock"}' }));
await ctx.route("**://raw.githubusercontent.com/**", r => r.fulfill({ body: "0.0.0" }));
await ctx.route("**://i.ytimg.com/**", r => r.fulfill({ status: 404, body: "" }));
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 15000 });
const page = await ctx.newPage();
await page.goto(`chrome-extension://${new URL(sw.url()).host}/console.html`);
await page.waitForSelector(".deck");
if (process.env.CSS) await page.addStyleTag({ content: process.env.CSS });
const inputs = page.locator('.deck input[type="text"]'), loads = page.locator(".deck .loadbtn");
for (let i = 0; i < 4; i++) { await inputs.nth(i).fill("dQw4w9WgXcQ"); await loads.nth(i).click(); }
await page.waitForFunction(() => decks.every(d => d.player.domState && d.player.domState.readyState >= 3), null, { timeout: 30000 });
await page.evaluate(() => [1, 0.5, 0.5, 0.5].forEach((v, i) => { const s = document.querySelector(`[data-mch="${i}"]`); s.value = Math.round(v * 100); s.dispatchEvent(new Event("input")); }));
await page.evaluate(() => { document.activeElement && document.activeElement.blur(); window.scrollTo(0, +(new URLSearchParams("").get("y") || 0)); });
if (process.env.SCROLL) await page.evaluate(y => window.scrollTo(0, y), +process.env.SCROLL);
await page.mouse.move(0, 0);
if (process.env.PVW) await page.evaluate(w => setPreviewWidth(w), +process.env.PVW);
await new Promise(r => setTimeout(r, 3000));
const cdp = await ctx.newCDPSession(page);
await cdp.send("Performance.enable");
const perf = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
const pm0 = await perf();
// Bridge side: the first monitor embed runs in its own process (OOPIF).
let fcdp = null, fm0 = null;
try {
  const mf = page.frames().find(f => f.url().includes("youtube-nocookie.com/embed"));
  fcdp = await ctx.newCDPSession(mf); await fcdp.send("Performance.enable");
  fm0 = Object.fromEntries((await fcdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
} catch (e) { fcdp = null; }
const r = await page.evaluate(async (win) => {
  let raf = 0, draws = 0; const delays = [];
  const rx0 = decks.map(d => d._pvN || 0), at0 = decks.map(d => d._pvAt);
  let recv = decks.map(() => 0); const iv = setInterval(() => decks.forEach((d, i) => { if (d._pvAt !== at0[i]) { recv[i]++; at0[i] = d._pvAt; } }), 5);
  const orig = drawProgramPreview;
  drawProgramPreview = function () { draws++; const now = Date.now(); decks.forEach(d => { if (d._pvAt && d._pvAt !== d._probeSeen) { delays.push(now - (d._pvCap || d._pvAt)); d._probeSeen = d._pvAt; } }); return orig.apply(this, arguments); };
  let run = true; (function f() { raf++; if (run) requestAnimationFrame(f); })();
  const longT = []; const po = new PerformanceObserver(l => l.getEntries().forEach(e => longT.push(e.duration))); po.observe({ type: "longtask", buffered: false });
  await new Promise(res => setTimeout(res, win));
  run = false; po.disconnect(); drawProgramPreview = orig; clearInterval(iv);
  const vis = decks.map(d => { const r = d.el.querySelector(".monitor").getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight ? "in" : "off"; });
  delays.sort((a, b) => a - b);
  const q = p => delays.length ? delays[Math.floor(delays.length * p)] : null;
  return { recvFps: recv.map(n => +(n / win * 1000).toFixed(1)), monitors: vis.join(","), rafFps: +(raf / win * 1000).toFixed(1), pvDrawsPerSec: +(draws / win * 1000).toFixed(1), framesShown: delays.length, delayMs: { p50: q(.5), p90: q(.9), max: delays[delays.length - 1] }, longTasks: longT.length, longTaskMs: Math.round(longT.reduce((a, b) => a + b, 0)) };
}, WINDOW);
const pm1 = await perf();
r.consoleTaskMsPerSec = +(((pm1.TaskDuration - pm0.TaskDuration) * 1000) / ((pm1.Timestamp - pm0.Timestamp))).toFixed(1);
if (fcdp) { const fm1 = Object.fromEntries((await fcdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value])); r.bridgeTaskMsPerSec = +(((fm1.TaskDuration - fm0.TaskDuration) * 1000) / (fm1.Timestamp - fm0.Timestamp)).toFixed(1); }
r.pvW = await page.evaluate(() => document.querySelector("#pvCanvas").width);
// Are offscreen monitors really advancing and in sync? Sample the
// preview frame's centre pixel and the monitor drift over 2s.
const live = await page.evaluate(async () => {
  const px = () => decks.map(d => { const im = d._pvImg; if (!im) return null; const c = new OffscreenCanvas(8, 8), g = c.getContext("2d"); g.drawImage(im, 0, 0, 8, 8); return [...g.getImageData(3, 3, 1, 1).data].slice(0, 3).join("."); });
  const a = px(); await new Promise(r => setTimeout(r, 1500)); const b = px();
  const drift = decks.map(d => { const ds = d.player.domState; return ds ? Math.round((ds.pos - ytvjExpected(d.sync, Date.now())) * 1000) : null; });
  return { framesChange: a.map((x, i) => x !== b[i]), driftMs: drift };
});
console.log(JSON.stringify({ ext: path.basename(path.dirname(extPath)) + "/" + path.basename(extPath), css: process.env.CSS ? process.env.CSS.slice(0, 60) : null, ...r, live }));
await ctx.close();
