// Main-thread cost bench: loads 4 mock decks, then samples Chrome's
// Performance metrics for the console and output pages over WINDOW ms
// (layouts, style recalcs, script and task time), plus whether the
// tab-capture fallback streams are running. Then times SKIPS +1s skips
// (press -> bridge decision -> currentTime set) from the seek trace.
//   EXT=<extension dir> node perf-bench.mjs
import { chromium } from "playwright";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const extPath = path.resolve(process.env.EXT || path.join(here, "../extension"));
const WINDOW = +(process.env.WINDOW || 10000), SKIPS = +(process.env.SKIPS || 10);
const mockHtml = fs.readFileSync(path.join(here, "mock-embed.html"), "utf8");
const media = fs.readFileSync(path.join(here, "mock-media.webm"));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ctx = await chromium.launchPersistentContext("", {
  channel: "chromium",
  args: [`--load-extension=${extPath}`, `--disable-extensions-except=${extPath}`, "--autoplay-policy=no-user-gesture-required"]
});
await ctx.route("**://www.youtube-nocookie.com/embed/**", route => route.fulfill({ contentType: "text/html", body: mockHtml }));
await ctx.route("**://www.youtube-nocookie.com/mock-media.webm", route => {
  const range = route.request().headers()["range"];
  const m = range && /bytes=(\d+)-(\d*)/.exec(range);
  const start = m ? parseInt(m[1]) : 0, end = m && m[2] ? parseInt(m[2]) : media.length - 1;
  return route.fulfill({ status: 206, contentType: "video/webm", headers: { "Content-Range": `bytes ${start}-${end}/${media.length}`, "Accept-Ranges": "bytes" }, body: media.subarray(start, end + 1) });
});
await ctx.route("**://www.youtube.com/oembed**", route => route.fulfill({ contentType: "application/json", body: '{"title":"Mock"}' }));
await ctx.route("**://raw.githubusercontent.com/**", route => route.fulfill({ contentType: "text/plain", body: "0.0.0" }));
await ctx.addInitScript(() => {
  if (typeof chrome !== "undefined" && chrome.tabCapture) {
    chrome.tabCapture.getMediaStreamId = async () => "fake-stream-id";
    const c = document.createElement("canvas"); c.width = 1280; c.height = 720;
    const g = c.getContext("2d");
    setInterval(() => { g.fillStyle = "#246"; g.fillRect(0, 0, 1280, 720); }, 33);
    navigator.mediaDevices.getUserMedia = async () => c.captureStream(30);
  }
});
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 15000 });
const page = await ctx.newPage();
await page.goto(`chrome-extension://${new URL(sw.url()).host}/console.html`);
await page.waitForSelector(".deck");
const inputs = page.locator('.deck input[type="text"]'), loads = page.locator(".deck .loadbtn");
const n = Math.min(4, await inputs.count());
for (let i = 0; i < n; i++) { await inputs.nth(i).fill("dQw4w9WgXcQ"); await loads.nth(i).click(); }
await page.waitForFunction(k => decks.slice(0, k).every(d => d.player.domState && d.player.domState.readyState >= 3), n, { timeout: 30000 });
const out = ctx.pages().find(p => p.url().includes("output.html"));
await sleep(5000);

async function metrics(p) {
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("Performance.enable");
  const get = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
  return { cdp, get };
}
const pages = { console: page, output: out };
const before = {}, probes = {};
for (const [k, p] of Object.entries(pages)) { if (!p) continue; probes[k] = await metrics(p); before[k] = await probes[k].get(); }
await sleep(WINDOW);
const result = { ext: extPath, decks: n, windowMs: WINDOW };
for (const [k, pr] of Object.entries(probes)) {
  const a = await pr.get(), b = before[k], s = WINDOW / 1000;
  result[k] = {
    layoutsPerSec: +((a.LayoutCount - b.LayoutCount) / s).toFixed(1),
    styleRecalcsPerSec: +((a.RecalcStyleCount - b.RecalcStyleCount) / s).toFixed(1),
    scriptMsPerSec: +(((a.ScriptDuration - b.ScriptDuration) * 1000) / s).toFixed(1),
    taskMsPerSec: +(((a.TaskDuration - b.TaskDuration) * 1000) / s).toFixed(1)
  };
}
result.console.tabCaptureRunning = await page.evaluate(() => typeof monSnapStream !== "undefined" && !!monSnapStream);
if (out) result.output.tabCaptureRunning = await out.evaluate(() => typeof snapStream !== "undefined" && !!snapStream);
// PROGRAM preview: anomaly marks (should be none in normal play) and
// the frame rate the console receives from the visible deck.
result.preview = await page.evaluate(async () => {
  const d = decks[0], t0 = d._pvAt;
  let n = 0, last = d._pvAt;
  const end = Date.now() + 2000;
  while (Date.now() < end) { await new Promise(r => setTimeout(r, 10)); if (d._pvAt !== last) { n++; last = d._pvAt; } }
  return { marks: decks.map(x => x._pvMark || null), deck1FramesPerSec: t0 === undefined ? null : n / 2 };
});

const lat = [];
for (let k = 0; k < SKIPS; k++) {
  const c = await page.evaluate(() => window.__ytvjSeekTraces.length);
  await page.click('.deck [data-n="1000"]');
  for (let i = 0; i < 50; i++) { if (await page.evaluate(x => window.__ytvjSeekTraces.length > x, c)) break; await sleep(100); }
  const r = await page.evaluate(() => { const t = window.__ytvjSeekTraces; return t[t.length - 1]; });
  if (r && r.set != null) lat.push({ recv: r.recv, decide: r.decide, set: r.set, unfreeze: r.unfreeze });
  await sleep(800);
}
const med = a => { const v = a.filter(x => x != null).sort((x, y) => x - y); return v.length ? v[v.length >> 1] : null; };
result.skip = { n: lat.length, recv: med(lat.map(x => x.recv)), decideMinusRecv: med(lat.map(x => x.decide - x.recv)), set: med(lat.map(x => x.set)), unfreeze: med(lat.map(x => x.unfreeze)) };
console.log(JSON.stringify(result, null, 1));
await ctx.close();
