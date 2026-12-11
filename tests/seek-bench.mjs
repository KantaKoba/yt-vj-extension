// Seek latency bench: loads the extension against the mock embed and
// performs skips, collecting window.__ytvjSeekTraces from the console.
// Network is shaped per Range response: LAT ms delay and CHUNK bytes
// cap, so seeks beyond the buffered range pay a fetch like YouTube's.
//   LAT=150 CHUNK=65536 N=6 node seek-bench.mjs
// REAL=1 skips the mock and plays a real YouTube video (VIDEO=<id>);
// EXT=<dir> benches another extension build (e.g. a baseline).
//   REAL=1 VIDEO=dQw4w9WgXcQ N=4 node seek-bench.mjs
// THROTTLE=<latencyMs>,<kbps> shapes the embed frame's network after
// load (Chrome network emulation), so far seeks pay a slow fetch.
// PLAN=+1s,bar,... picks the skip sequence repeated N times.
// UNTHROTTLE_AFTER=<k> lifts the throttle after k skips (the bridge's
// fetch estimate is then too high, exercising the overshoot path).
//   REAL=1 THROTTLE=300,3000 PLAN=bar,+5s N=6 node seek-bench.mjs
import { chromium } from "playwright";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const extPath = path.resolve(process.env.EXT || path.join(here, "../extension"));
const REAL = !!process.env.REAL, VIDEO = process.env.VIDEO || "dQw4w9WgXcQ";
const mockHtml = fs.readFileSync(path.join(here, "mock-embed.html"), "utf8");
const media = fs.readFileSync(path.join(here, "mock-media.webm"));
const LAT = +(process.env.LAT || 0), CHUNK = +(process.env.CHUNK || 0), N = +(process.env.N || 5);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ctx = await chromium.launchPersistentContext("", {
  channel: "chromium",
  args: [`--load-extension=${extPath}`, `--disable-extensions-except=${extPath}`, "--autoplay-policy=no-user-gesture-required"]
});
if (!REAL) await ctx.route("**://www.youtube-nocookie.com/embed/**", route => route.fulfill({ contentType: "text/html", body: mockHtml }));
if (!REAL) await ctx.route("**://www.youtube-nocookie.com/mock-media.webm", async route => {
  const range = route.request().headers()["range"];
  const m = range && /bytes=(\d+)-(\d*)/.exec(range);
  const start = m ? parseInt(m[1]) : 0;
  let end = m && m[2] ? parseInt(m[2]) : media.length - 1;
  if (CHUNK) end = Math.min(end, start + CHUNK - 1);
  if (LAT) await sleep(LAT);
  return route.fulfill({ status: 206, contentType: "video/webm",
    headers: { "Content-Range": `bytes ${start}-${end}/${media.length}`, "Accept-Ranges": "bytes" },
    body: media.subarray(start, end + 1) });
});
if (!REAL) await ctx.route("**://www.youtube.com/oembed**", route => route.fulfill({ contentType: "application/json", body: '{"title":"Mock MV"}' }));
await ctx.route("**://raw.githubusercontent.com/**", route => route.fulfill({ contentType: "text/plain", body: "0.0.0" }));
await ctx.addInitScript(() => {
  if (typeof chrome !== "undefined" && chrome.tabCapture) {
    chrome.tabCapture.getMediaStreamId = async () => "fake-stream-id";
    const c = document.createElement("canvas"); c.width = 1280; c.height = 720;
    navigator.mediaDevices.getUserMedia = async () => c.captureStream(30);
  }
});

let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 15000 });
const extId = new URL(sw.url()).host;
const page = await ctx.newPage();
await page.goto(`chrome-extension://${extId}/console.html`);
await page.waitForSelector(".deck");
await page.fill('.deck input[type="text"]', VIDEO);
await page.click(".deck .loadbtn");
try {
  await page.waitForFunction(() => decks[0].player.domBridge === true && decks[0].player.domState && !decks[0].player.domState.paused && decks[0].player.domState.readyState >= 3, null, { timeout: 30000 });
} catch (e) {
  const shot = path.join(process.env.OUT_DIR || here, "bench-load-fail.png");
  await page.screenshot({ path: shot });
  console.log("load failed; status:", await page.evaluate(() => decks[0].statusEl.textContent), "screenshot:", shot);
  await ctx.close(); process.exit(1);
}
await sleep(REAL ? 8000 : 3000);

const frame = page.frames().find(f => f.url().includes("youtube-nocookie.com/embed"));
const cdps = [];
if (process.env.THROTTLE) {
  const [latency, kbps] = process.env.THROTTLE.split(",").map(Number);
  const cond = { offline: false, latency, downloadThroughput: kbps * 1024 / 8, uploadThroughput: kbps * 1024 / 8 };
  for (const target of [page, frame]) {
    try { const cdp = await ctx.newCDPSession(target); await cdp.send("Network.enable"); await cdp.send("Network.emulateNetworkConditions", cond); cdps.push(cdp); }
    catch (e) { console.log("throttle failed for", target === page ? "page" : "frame", String(e).slice(0, 80)); }
  }
  console.log("throttle", JSON.stringify(cond));
}
const buffered = () => frame.evaluate(() => { const v = document.querySelector("video"), b = v.buffered, r = []; for (let i = 0; i < b.length; i++) r.push([+b.start(i).toFixed(1), +b.end(i).toFixed(1)]); return { ct: +v.currentTime.toFixed(1), r }; });
console.log(REAL ? `REAL video=${VIDEO} ext=${extPath} buffered:` : `LAT=${LAT}ms CHUNK=${CHUNK || "full"} buffered:`, JSON.stringify(await buffered()));

async function waitDone(n) {
  for (let i = 0; i < 100; i++) { if (await page.evaluate(k => window.__ytvjSeekTraces.length >= k, n)) return true; await sleep(100); }
  return false;
}
const plan = [];
const steps = { "+1s": 1000, "+5s": 5000, "-1s": -1000, "-5s": -5000, "bar": null };
const labels = (process.env.PLAN || "+1s,+5s,-1s,-5s,bar").split(",");
for (let k = 0; k < N; k++) for (const l of labels) plan.push([l, steps[l]]);
let step = 0;
for (const [label, n] of plan) {
  if (process.env.UNTHROTTLE_AFTER && step++ === +process.env.UNTHROTTLE_AFTER) {
    for (const cdp of cdps) await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    console.log("throttle lifted");
  }
  const count = await page.evaluate(() => window.__ytvjSeekTraces.length);
  if (n != null) await page.click(`.deck [data-n="${n}"]`);
  else {
    // Seek bar: jump to a random far position (likely unbuffered).
    const bar = page.locator(".deck .progress").first();
    await bar.scrollIntoViewIfNeeded();
    const box = await bar.boundingBox();
    await page.mouse.click(box.x + box.width * (0.1 + Math.random() * 0.8), box.y + box.height / 2);
  }
  if (await waitDone(count + 1)) await page.evaluate(l => { const t = window.__ytvjSeekTraces; t[t.length - 1].label = l; }, label);
  else console.log("no trace for", label, await page.evaluate(() => JSON.stringify({ dur: posOf(decks[0]).duration, pos: posOf(decks[0]).pos, status: decks[0].statusEl.textContent })), await frame.evaluate(() => JSON.stringify({ ad: !!document.querySelector(".ad-showing"), err: (document.querySelector(".ytp-error") || {}).textContent || null })).catch(e => "frame:" + String(e).slice(0, 60)));
  await sleep(1500);
}
const rows = await page.evaluate(() => window.__ytvjSeekTraces);
const cols = ["label", "mode", "via", "lead", "micro", "recvRs", "recvSeeking", "conv", "buffered", "aheadS", "dist", "cover", "recv", "decide", "snapDraw", "snapEnc", "snapKB", "set", "seekingEv", "seeked", "frame", "frameErr", "landReport", "land", "unfreeze", "snapShown", "incomplete"];
console.log(cols.join("\t"));
for (const r of rows) console.log(cols.map(c => r[c] ?? "-").join("\t"));
const out = path.join(process.env.OUT_DIR || here, REAL ? `bench-real-${VIDEO}.json` : `bench-LAT${LAT}-CHUNK${CHUNK || "full"}.json`);
fs.writeFileSync(out, JSON.stringify(rows, null, 1));
console.log("saved", out);
await ctx.close();
