// Generates mock-media-mse.webm for mock-embed-mse.html: 30s of
// VP9+Opus recorded with MediaRecorder (monotonic block timecodes, as
// MSE requires; mock-media.webm is rejected by the MSE demuxer). The
// frame shows the media time in large digits plus a moving bar.
//   node make-mse-media.mjs        (takes ~31s, real-time recording)
import { chromium } from "playwright";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SECONDS = 30;
const browser = await chromium.launch({ channel: "chromium", args: ["--autoplay-policy=no-user-gesture-required"] });
const page = await browser.newPage();
await page.setContent("<body></body>");
const b64 = await page.evaluate(async seconds => {
  const c = document.createElement("canvas"); c.width = 640; c.height = 360;
  const g = c.getContext("2d");
  const ac = new AudioContext();
  const osc = ac.createOscillator(); osc.frequency.value = 220;
  const gain = ac.createGain(); gain.gain.value = 0.05;
  const dest = ac.createMediaStreamDestination();
  osc.connect(gain).connect(dest); osc.start();
  const stream = new MediaStream([...c.captureStream(30).getVideoTracks(), ...dest.stream.getAudioTracks()]);
  const rec = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp9,opus", videoBitsPerSecond: 400000 });
  const chunks = [];
  rec.ondataavailable = e => chunks.push(e.data);
  const t0 = performance.now();
  const draw = () => {
    const t = (performance.now() - t0) / 1000;
    g.fillStyle = "#102030"; g.fillRect(0, 0, 640, 360);
    g.fillStyle = "#c8ff00"; g.fillRect((t * 120) % 640, 300, 40, 40);
    g.fillStyle = "#fff"; g.font = "bold 120px monospace"; g.fillText(t.toFixed(1), 60, 200);
  };
  const iv = setInterval(draw, 1000 / 30);
  draw(); rec.start(1000);
  await new Promise(r => setTimeout(r, seconds * 1000 + 300));
  rec.stop(); clearInterval(iv);
  await new Promise(r => rec.onstop = r);
  const buf = new Uint8Array(await new Blob(chunks).arrayBuffer());
  let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}, SECONDS);
const out = path.join(here, "mock-media-mse.webm");
fs.writeFileSync(out, Buffer.from(b64, "base64"));
console.log("wrote", out, fs.statSync(out).size, "bytes");
await browser.close();
