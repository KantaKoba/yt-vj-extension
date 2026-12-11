// Probe: does the MSE mock reach the stalled state (readyState < 2,
// seeking false), and how long does a +5s skip wait to seek?
// EXT=<extension dir>. Run from tests/: EXT=../extension node mse-stall-probe.mjs
import { chromium } from "playwright";
import fs from "fs";
const extPath = process.env.EXT;
const mse = fs.readFileSync("mock-embed-mse.html", "utf8");
const media = fs.readFileSync("mock-media-mse.webm");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ctx = await chromium.launchPersistentContext("", { channel: "chromium", args: [`--load-extension=${extPath}`, `--disable-extensions-except=${extPath}`, "--autoplay-policy=no-user-gesture-required"] });
await ctx.route("**://www.youtube-nocookie.com/embed/**", r => r.fulfill({ contentType: "text/html", body: mse }));
await ctx.route("**://www.youtube-nocookie.com/mock-media-mse.webm", r => r.fulfill({ contentType: "video/webm", body: media }));
await ctx.route("**://www.youtube.com/oembed**", r => r.fulfill({ contentType: "application/json", body: '{"title":"Mock"}' }));
await ctx.route("**://raw.githubusercontent.com/**", r => r.fulfill({ body: "0.0.0" }));
await ctx.addInitScript(() => {
  if (typeof chrome !== "undefined" && chrome.tabCapture) {
    chrome.tabCapture.getMediaStreamId = async () => "x";
    const c = document.createElement("canvas");
    navigator.mediaDevices.getUserMedia = async () => c.captureStream(30);
  }
});
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker");
const page = await ctx.newPage();
await page.goto(`chrome-extension://${new URL(sw.url()).host}/console.html`);
await page.waitForSelector(".deck");
await page.fill('.deck input[type="text"]', "dQw4w9WgXcQ");
await page.click(".deck .loadbtn");
await page.waitForFunction(() => decks[0].player.domBridge === true && decks[0].player.domState && decks[0].player.domState.readyState >= 3, null, { timeout: 20000 });
const frame = await (await page.$(".deck .monitor iframe")).contentFrame();
const st = () => frame.evaluate(() => { const v = document.querySelector("video"), b = v.buffered; return { ct: +v.currentTime.toFixed(2), rs: v.readyState, sk: v.seeking, end: b.length ? +b.end(b.length - 1).toFixed(2) : 0 }; });
let s;
const tl = [];
for (let i = 0; i < 120; i++) {
  s = await st();
  const exp = await page.evaluate(() => ytvjExpected(decks[0].sync, Date.now()));
  tl.push(`${s.ct}/${exp.toFixed(2)}:rs${s.rs}${s.sk ? "S" : ""}`);
  if (s.rs < 2 && !s.sk && s.ct > 1) break;
  await sleep(50);
}
console.log("timeline:", tl.slice(-40).join(" "));
console.log("stalled state:", JSON.stringify(s));
await page.click('.deck [data-n="5000"]');
const t0 = Date.now();
let seekedAt = null;
for (let i = 0; i < 100; i++) { s = await st(); if (s.sk || s.ct > s.end + 1) { seekedAt = Date.now() - t0; break; } await sleep(30); }
console.log("seek started after press:", seekedAt, "ms", JSON.stringify(s));
await frame.evaluate(() => window.__mse.release());
for (let i = 0; i < 60; i++) { const n = await page.evaluate(() => window.__ytvjSeekTraces.length); if (n) break; await sleep(200); }
console.log("trace:", JSON.stringify(await page.evaluate(() => { const t = window.__ytvjSeekTraces; return t[t.length - 1]; })));
await ctx.close();
