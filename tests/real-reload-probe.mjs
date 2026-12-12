// Real-YouTube probe (network): LOAD video A, then video B into the same
// deck, and report the duration the console stores for B against the
// element's own duration, over time. Diagnostic only.
//   EXT=<dir> A=<id> B=<id> node real-reload-probe.mjs
import { chromium } from "playwright";
import path from "path";
import { fileURLToPath } from "url";
const here = path.dirname(fileURLToPath(import.meta.url));
const extPath = path.resolve(process.env.EXT || path.join(here, "../extension"));
const A = process.env.A || "ZRtdQ81jPUQ", B = process.env.B || "dQw4w9WgXcQ";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ctx = await chromium.launchPersistentContext("", { channel: "chromium", viewport: { width: 1920, height: 1080 },
  args: [`--load-extension=${extPath}`, `--disable-extensions-except=${extPath}`, "--autoplay-policy=no-user-gesture-required"] });
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 15000 });
const page = await ctx.newPage();
await page.goto(`chrome-extension://${new URL(sw.url()).host}/console.html`);
await page.waitForSelector(".deck");
const load = async id => { await page.fill('.deck input[type="text"]', id); await page.click(".deck .loadbtn"); };
const inner = async () => { try { const f = page.frames().find(fr => fr.url().includes("/embed/")); return f ? await f.evaluate(() => { const v = document.querySelector("video"); return v ? +(v.duration || 0).toFixed(2) : null; }) : null; } catch (e) { return null; } };
const snap = async (label) => { const s = await page.evaluate(() => ({ id: decks[0].id, syncDur: decks[0].sync.duration, plDur: decks[0].player.duration, time: decks[0].timeEl.textContent })); console.log(label, JSON.stringify(Object.assign(s, { el: await inner() }))); };
await load(A);
for (let k = 0; k < 4; k++) { await sleep(1500); await snap("A"); }
await load(B);
for (let k = 0; k < 10; k++) { await sleep(700); await snap("B"); }
await ctx.close();
