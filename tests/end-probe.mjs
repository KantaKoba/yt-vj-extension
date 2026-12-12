// End-of-video probe: loads 4 mock decks, puts every deck 1s before the
// end, and samples for 5s whether the console's shared clock restarted
// (expected position back near 0) and where each monitor player is.
//   EXT=<dir> node end-probe.mjs
import { chromium } from "playwright";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const here = path.dirname(fileURLToPath(import.meta.url));
const extPath = path.resolve(process.env.EXT || path.join(here, "../extension"));
const mockHtml = fs.readFileSync(path.join(here, "mock-embed.html"), "utf8");
const media = fs.readFileSync(path.join(here, "mock-media.webm"));
const ctx = await chromium.launchPersistentContext("", { channel: "chromium", viewport: { width: 1920, height: 1080 },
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
const inputs = page.locator('.deck input[type="text"]'), loads = page.locator(".deck .loadbtn");
for (let i = 0; i < 4; i++) { await inputs.nth(i).fill("dQw4w9WgXcQ"); await loads.nth(i).click(); }
await page.waitForFunction(() => decks.every(d => d.player.domState && d.player.domState.readyState >= 3 && d.sync.duration > 0), null, { timeout: 30000 });
const res = [];
for (let round = 0; round < +(process.env.ROUNDS || 3); round++) {
  res.push(await page.evaluate(async () => {
    decks.forEach((d, i) => seekTo(i, d.sync.duration - 1 - i * 0.07));
    const t0 = Date.now(), out = decks.map(() => ({ restartedAt: null, endedSeen: false, maxExp: 0 }));
    while (Date.now() - t0 < 5000) {
      await new Promise(r => setTimeout(r, 20));
      decks.forEach((d, i) => {
        const exp = ytvjExpected(d.sync, Date.now()), o = out[i];
        o.maxExp = Math.max(o.maxExp, exp);
        if (d.player.domState && d.player.domState.ended) o.endedSeen = true;
        if (o.restartedAt == null && o.maxExp > d.sync.duration - 0.5 && exp < 2) o.restartedAt = Date.now() - t0;
      });
    }
    return decks.map((d, i) => ({ deck: i + 1, maxExp: +out[i].maxExp.toFixed(2), dur: d.sync.duration, restartedMs: out[i].restartedAt, endedReported: out[i].endedSeen, clockNow: +ytvjExpected(d.sync, Date.now()).toFixed(2), monitorPos: d.player.domState ? +d.player.domState.pos.toFixed(2) : null }));
  }));
}
console.log(JSON.stringify({ ext: extPath, rounds: res }, null, 1));
await ctx.close();
