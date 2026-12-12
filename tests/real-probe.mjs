// Real-YouTube probe (network): loads a real video into deck 1 and
// reports what the console and the bridge see over time: player state,
// duration (sync vs player), positions, ad flag, and the result of a
// seek-bar click near the end. Diagnostic only.
//   EXT=<dir> VIDEO=<id> node real-probe.mjs
import { chromium } from "playwright";
import path from "path";
import { fileURLToPath } from "url";
const here = path.dirname(fileURLToPath(import.meta.url));
const extPath = path.resolve(process.env.EXT || path.join(here, "../extension"));
const VIDEO = process.env.VIDEO || "dQw4w9WgXcQ";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ctx = await chromium.launchPersistentContext("", { channel: "chromium", viewport: { width: 1920, height: 1080 },
  args: [`--load-extension=${extPath}`, `--disable-extensions-except=${extPath}`, "--autoplay-policy=no-user-gesture-required"] });
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 15000 });
const page = await ctx.newPage();
page.on("pageerror", e => console.log("[pageerror]", String(e).slice(0, 200)));
await page.goto(`chrome-extension://${new URL(sw.url()).host}/console.html`);
await page.waitForSelector(".deck");
// Count full player reloads (the engine's recovery path).
await page.evaluate(() => { const p = decks[0].player, r = p.reload.bind(p); window.__reloads = []; p.reload = (...a) => { window.__reloads.push(+(performance.now() / 1000).toFixed(1)); return r(...a); }; });
await page.fill('.deck input[type="text"]', VIDEO);
await page.click(".deck .loadbtn");
// Inside the embed: ad flag and the element's own duration.
const inner = async () => {
  try {
    const f = page.frames().find(fr => fr.url().includes("/embed/"));
    return f ? await f.evaluate(() => { const v = document.querySelector("video"); const pl = document.querySelector(".html5-video-player"); return { ad: !!(pl && pl.classList.contains("ad-showing")), vdur: v ? +(v.duration || 0).toFixed(2) : null }; }) : null;
  } catch (e) { return null; }
};
const snapBase = () => page.evaluate(() => {
  const d = decks[0], ds = d.player.domState || {};
  return { t: +(performance.now() / 1000).toFixed(1), st: d.player.playerState, bridge: !!d.player.domBridge, syncDur: d.sync.duration, plDur: +(d.player.duration || 0).toFixed(2), dsDur: ds.duration, dsPos: ds.pos != null ? +ds.pos.toFixed(2) : null, exp: +ytvjExpected(d.sync, Date.now()).toFixed(2), rs: ds.readyState, paused: ds.paused, ended: ds.ended, status: d.statusEl.textContent.slice(0, 40), time: d.timeEl.textContent, reloads: window.__reloads.join(",") };
});
const snap = async () => Object.assign(await snapBase(), { inner: await inner() });
for (let k = 0; k < 8; k++) { console.log(JSON.stringify(await snap())); await sleep(1500); }
// Seek bar near the end (95%).
const FRAC = +(process.env.FRAC || 0.92);
const box = await page.evaluate(f => { decks[0].progEl.scrollIntoView({ block: "center" }); const r = decks[0].progEl.getBoundingClientRect(); return { x: r.left + r.width * f, y: r.top + r.height / 2 }; }, FRAC);
await sleep(300);
await page.mouse.click(box.x, box.y);
console.log(`-- clicked ${FRAC * 100}%`);
for (let k = 0; k < +(process.env.AFTER || 24); k++) { console.log(JSON.stringify(await snap())); await sleep(1000); }
await ctx.close();
