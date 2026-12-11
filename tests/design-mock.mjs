// Phase 4 Step B design mock shots (no product change). Loads the console
// with mock decks, injects docs/design-mock/{mock.css,mock.js}, and saves
//   docs/design-mock/current.png   the console as it is today
//   docs/design-mock/mock-main.png the proposed design (default variants)
//   docs/design-mock/variants.png  the open questions side by side
// Y1 fonts are read from extension/fonts (local only, not in git).
//   node design-mock.mjs
//   IMPL=implemented.png node design-mock.mjs   (the built console only)
//   EXT=<dir> to shoot another extension folder (e.g. one without Y1 fonts)
import { chromium } from "playwright";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const extPath = path.resolve(process.env.EXT || path.join(here, "../extension"));
const outDir = path.resolve(here, "../docs/design-mock");
const css = fs.readFileSync(path.join(outDir, "mock.css"), "utf8");
const js = fs.readFileSync(path.join(outDir, "mock.js"), "utf8");
const mockHtml = fs.readFileSync(path.join(here, "mock-embed.html"), "utf8");
const media = fs.readFileSync(path.join(here, "mock-media.webm"));
const sleep = ms => new Promise(r => setTimeout(r, ms));
for (const f of ["Y1CosmicIndustry.otf", "Y1LoveSquare.otf", "Y1AxelBox.otf"])
  if (!fs.existsSync(path.join(extPath, "fonts", f))) console.log("WARN missing font (fallback shown):", f);

const ctx = await chromium.launchPersistentContext("", {
  channel: "chromium", viewport: { width: +(process.env.W || 1920), height: +(process.env.H || 1080) },
  args: [`--load-extension=${extPath}`, `--disable-extensions-except=${extPath}`, "--autoplay-policy=no-user-gesture-required"]
});
await ctx.route("**://www.youtube-nocookie.com/embed/**", r => r.fulfill({ contentType: "text/html", body: mockHtml }));
await ctx.route("**://www.youtube-nocookie.com/mock-media.webm", route => {
  const m = /bytes=(\d+)-(\d*)/.exec(route.request().headers()["range"] || "");
  const start = m ? +m[1] : 0, end = m && m[2] ? +m[2] : media.length - 1;
  return route.fulfill({ status: 206, contentType: "video/webm", headers: { "Content-Range": `bytes ${start}-${end}/${media.length}`, "Accept-Ranges": "bytes" }, body: media.subarray(start, end + 1) });
});
await ctx.route("**://www.youtube.com/oembed**", r => r.fulfill({ contentType: "application/json", body: '{"title":"【MV】Mock Artist - サンプル楽曲タイトル (Official Video)"}' }));
const version = JSON.parse(fs.readFileSync(path.join(extPath, "manifest.json"), "utf8")).version;
await ctx.route("**://raw.githubusercontent.com/**", r => r.fulfill({ contentType: "text/plain", body: version }));
await ctx.route("**://i.ytimg.com/**", r => r.fulfill({ status: 404, body: "" }));
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 15000 });
const url = `chrome-extension://${new URL(sw.url()).host}/console.html`;

async function stage(page, withMock) {
  await page.goto(url);
  await page.waitForSelector(".mch");
  if (withMock) { await page.addStyleTag({ content: css }); await page.evaluate(js); }
  const inputs = page.locator('.deck input[type="text"]'), loads = page.locator(".deck .loadbtn");
  for (let i = 0; i < 4; i++) { await inputs.nth(i).fill("dQw4w9WgXcQ"); await loads.nth(i).click(); }
  await page.waitForFunction(() => decks.every(d => d.player.domState && d.player.domState.readyState >= 3), null, { timeout: 30000 });
  await page.evaluate(() => {
    const set = (i, v) => { const s = document.querySelector(`[data-mch="${i}"]`); s.value = v; s.dispatchEvent(new Event("input")); };
    set(1, 60); set(2, 40); document.querySelector('[data-bypass="2"]').click();
    decks.forEach((d, i) => { d.sourceBpm = [128, 140, 174, 120][i]; d.srcInput.value = d.sourceBpm; });
    seekTo(1, 12.3); seekTo(2, 31); seekTo(3, 44);
  });
  await page.mouse.move(0, 0);
  await sleep(2500);
}

const page = await ctx.newPage();
await stage(page, false);
// IMPL=<file>: shoot the console as built (after Phase 4 Step B) and stop.
if (process.env.IMPL) {
  await page.screenshot({ path: path.join(outDir, process.env.IMPL) });
  console.log("saved:", path.join(outDir, process.env.IMPL));
  await ctx.close();
  process.exit(0);
}
await page.screenshot({ path: path.join(outDir, "current.png") });
await stage(page, true);
const setVariant = async (cls) => { await page.evaluate(c => { document.documentElement.className = c; window.scrollTo(0, 0); }, cls); await sleep(350); };
await setVariant("dg-white info-on dc-chip grid-2 ln-cosmic tb-cosmic br-corner bt-plain");
await page.screenshot({ path: path.join(outDir, "mock-main.png") });

// Variant crops.
const box = sel => page.evaluate(s => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; }, sel);
const grow = (b, p) => ({ x: Math.max(0, b.x - p), y: Math.max(0, b.y - p), width: b.width + 2 * p, height: b.height + 2 * p });
const shot = async (c) => {
  const x = Math.max(0, c.x), y = Math.max(0, c.y);
  const clip = { x, y, width: Math.min(1920, c.x + c.width) - x, height: c.y + c.height - y };
  return (await page.screenshot({ clip, fullPage: true })).toString("base64");
};
const groups = [];
const base = { dg: "dg-white", info: "info-on", dc: "dc-chip", grid: "grid-2", ln: "ln-cosmic", tb: "tb-cosmic", br: "br-corner", bt: "bt-plain" };
const cls = o => Object.values({ ...base, ...o }).join(" ");
async function group(title, note, key, opts, clipFn, width = 880) {
  const items = [];
  for (const [v, label] of opts) { await setVariant(cls({ [key]: v })); items.push({ label, img: await shot(await clipFn()) }); }
  groups.push({ title, note, items, width });
}
const full = async () => ({ x: 0, y: 0, width: 1920, height: 1080 });
await group("0a. 背景の斜めデザイン（第2版で追加）", "細い斜線・淡い斜めの帯・ハッチ・＋マーク。パネルの下に敷き、映像には重ねない", "dg",
  [["dg-white", "A 白（推奨）＋緑の斜線"], ["dg-green", "B 緑"], ["dg-off", "C 無し（第1版）"]], async () => ({ x: 740, y: 70, width: 1180, height: 560 }), 600);
await group("0b. 情報レイヤー（第2版で追加）", "SYSTEM 表、信号経路の帯、デッキごとの LAYER/合成/出力/BPM 比、大きな透かし番号、縦ラベル、バーコード", "info",
  [["info-on", "A あり（推奨）"], ["info-off", "B 無し（第1版）"]], full, 900);
const deckHead = async () => { const a = await box(".deck:nth-child(1)"), b = await box(".deck:nth-child(2)"); return { x: a.x - 6, y: a.y - 6, width: b.x + b.width - a.x + 12, height: 120 }; };
await group("1. デッキ色の扱い", "デッキ色をどこまで使うか（ON AIR 枠＝緑、KEY＝シアン外枠は共通）", "dc",
  [["dc-chip", "A 小チップのみ（推奨）"], ["dc-line", "B 上辺の細線を全幅"], ["dc-text", "C 番号をデッキ色"]], deckHead);
await group("2. グリッド背景の濃さ", "背景の罫線（24px 細／120px 太）。映像の見やすさと両立する濃さ", "grid",
  [["grid-2", "中（推奨）"], ["grid-1", "薄"], ["grid-3", "濃"]], async () => { const m = await box("#mixer"); return { x: m.x + m.width - 300, y: m.y - 10, width: 600, height: 440 }; }, 600);
await group("3. AxelBox の使用範囲（レイヤー番号・デッキ番号）", "AxelBox はロゴ（左上）に使用。番号にも使うと、数字として読みにくい。番号は CosmicIndustry を推奨", "ln",
  [["ln-cosmic", "A CosmicIndustry（推奨）"], ["ln-axel", "B AxelBox（ブリーフ4章の案）"], ["ln-love", "C LoveSquare"]], async () => { const m = await box("#mixer"); return { x: m.x - 4, y: m.y - 4, width: 300, height: m.height + 8 }; }, 300);
await group("3a. ロゴと TARGET BPM", "ロゴ＝AxelBox（YTVJ）。LoveSquare は PROGRAM の見出し（単語）に使う。TARGET BPM の数字はどちらか", "tb",
  [["tb-cosmic", "A CosmicIndustry（推奨：本番中に読む数字なので可読性優先）"], ["tb-love", "B LoveSquare（ブリーフ3章の案。1 が横棒になり 174 が読みにくい）"]], async () => ({ x: 0, y: 0, width: 760, height: 64 }), 760);
await group("3b. 拍インジケーター", "四角そのままか、AxelBox の字形か", "bt",
  [["bt-plain", "A 通常の四角（推奨）"], ["bt-axel", "B AxelBox 字形"]], async () => { const b = await box(".deck:nth-child(1) .beatInd"); return { x: b.x - 160, y: b.y - 14, width: 420, height: b.height + 28 }; }, 420);
await group("4. プレビュー周りのブラケット", "枠の外側に置く（映像には重ねない）", "br",
  [["br-corner", "A 四隅ブラケット（推奨）"], ["br-cross", "B 小ブラケット＋辺の中央 tick"], ["br-frame", "C ブラケット無し・緑の細枠"]], async () => grow(await box("#previewBox"), 12), 560);

const sheet = await ctx.newPage();
await sheet.setViewportSize({ width: 1920, height: 1080 });
await sheet.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;padding:28px 32px;background:#0a0a0c;color:#ecece6;font-family:"Noto Sans CJK JP",sans-serif}
h1{font-size:22px;margin:0 0 6px}p.lead{color:#8b8b95;margin:0 0 18px;font-size:14px}
section{margin:0 0 26px;border-top:1px solid #26262d;padding-top:12px}
h2{font-size:17px;margin:0 0 2px}p.note{color:#8b8b95;font-size:13px;margin:0 0 10px}
.row{display:flex;gap:18px;flex-wrap:wrap;align-items:flex-start}
figure{margin:0}figure img{max-width:100%;display:block;border:1px solid #26262d}
figcaption{font-size:13px;margin-top:6px;color:#c8ff00}
</style></head><body><h1>Phase 4 Step B モック — 判断ポイント比較</h1>
<p class="lead">各行の左端がモック本体（mock-main.png）で使っている案。他の条件は本体と同じ。</p>
${groups.map(g => `<section><h2>${g.title}</h2><p class="note">${g.note}</p><div class="row">${g.items.map(it => `<figure style="width:${g.width}px"><img style="width:100%" src="data:image/png;base64,${it.img}"><figcaption>${it.label}</figcaption></figure>`).join("")}</div></section>`).join("")}
</body></html>`);
await sleep(300);
await sheet.screenshot({ path: path.join(outDir, "variants.png"), fullPage: true });
console.log("saved:", ["current.png", "mock-main.png", "variants.png"].map(f => path.join(outDir, f)).join(" "));
await ctx.close();
