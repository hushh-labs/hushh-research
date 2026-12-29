// Renders the first frame of every presence clip as lossless transparent RGBA
// PNG posters: a small one for the header (poster/compact) and a large one for
// the profile sheet (poster), so neither downloads more than it shows.
//
// A poster is what a video layer shows until the clip has a frame (and the only
// artwork under reduced motion), so it has to be the clip's own artwork with
// its flat white background already keyed to true alpha transparency. That way
// iOS WKWebView, Safari, Chromium, and Firefox all render a floating mascot
// with zero white square on both Light and Dark themes.
//
// The small resting poster is also written into the bundle (RESTING_STILL_FILE),
// because it is what chat opens on: it has to be in the first painted frame,
// and a file that is still being requested cannot be.
//
// Run this after replacing any file in public/one-presence/video:
//   node scripts/design/build-one-presence-posters.mjs
//   swift scripts/design/build-one-presence-alpha-ios.swift
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { webkit } from "playwright-core";
import sharp from "sharp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public/one-presence");
const poses = {
  connected: "idle", connecting: "connecting", thinking: "thinking", working: "working",
  answering: "answering", waiting: "waiting", milestone: "milestone",
};
const SIZES = { compact: 256, profile: 720 };
const RESTING_STILL_FILE = path.resolve(root, "../../lib/motion/one-presence-resting-still.ts");

// Same-origin serving keeps the canvas untainted, so the frame can be read back.
const server = http.createServer(async (request, response) => {
  try {
    const name = path.basename(new URL(request.url, "http://x").pathname);
    if (name === "") return void response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body></body>");
    const bytes = await fs.readFile(path.join(root, "video", name));
    response.writeHead(200, { "content-type": "video/mp4", "content-length": bytes.length }).end(bytes);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await webkit.launch();
try {
  const page = await browser.newPage();
  await page.goto(`${origin}/`);
  await fs.mkdir(path.join(root, "poster"), { recursive: true });
  await fs.mkdir(path.join(root, "poster", "compact"), { recursive: true });
  for (const [pose, clip] of Object.entries(poses)) {
    const frames = await page.evaluate(async ({ url, sizes }) => {
      const video = document.createElement("video");
      video.muted = true; video.playsInline = true; video.preload = "auto"; video.src = url;
      video.style.cssText = "position:fixed;left:0;top:0;width:64px;height:64px";
      document.body.appendChild(video);
      await new Promise((resolve, reject) => { video.onloadeddata = resolve; video.onerror = () => reject(new Error(url)); });
      video.currentTime = 0;
      await Promise.race([new Promise(resolve => { video.onseeked = resolve; }), new Promise(resolve => setTimeout(resolve, 1500))]);
      await new Promise(resolve => setTimeout(resolve, 120));
      const out = {};
      for (const [name, size] of Object.entries(sizes)) {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.fillStyle = "#fff"; context.fillRect(0, 0, size, size);
        context.imageSmoothingQuality = "high";
        context.drawImage(video, 0, 0, size, size);
        // Key flat white background into true RGBA transparency using the exact
        // same curve as OnePresenceAvatar (opaque <= 0.965, clear >= 0.992),
        // unblending white fringe on silhouette edge pixels for Dark mode.
        const imageData = context.getImageData(0, 0, size, size);
        const px = imageData.data;
        for (let i = 0; i < px.length; i += 4) {
          const r = px[i] / 255;
          const g = px[i + 1] / 255;
          const b = px[i + 2] / 255;
          const darkest = Math.min(r, g, b);
          const a = Math.max(0, Math.min(1, -37.04 * darkest + 36.74));
          if (a <= 0.02) {
            px[i] = 0; px[i + 1] = 0; px[i + 2] = 0; px[i + 3] = 0;
          } else if (a < 0.995) {
            const invA = 1 / a;
            px[i] = Math.round(Math.max(0, Math.min(1, (r - (1 - a)) * invA)) * 255);
            px[i + 1] = Math.round(Math.max(0, Math.min(1, (g - (1 - a)) * invA)) * 255);
            px[i + 2] = Math.round(Math.max(0, Math.min(1, (b - (1 - a)) * invA)) * 255);
            px[i + 3] = Math.round(a * 255);
          } else {
            px[i + 3] = 255;
          }
        }
        context.putImageData(imageData, 0, 0);
        out[name] = canvas.toDataURL("image/png").split(",")[1];
      }
      video.remove();
      return out;
    }, { url: `${origin}/${clip}.mp4`, sizes: SIZES });
    for (const [name, data] of Object.entries(frames)) {
      const bytes = Buffer.from(data, "base64");
      const file = path.join(root, "poster", name === "compact" ? "compact" : "", `${pose}.png`);
      await fs.writeFile(file, bytes);
      console.log(`${path.relative(root, file)}  ${bytes.length} bytes`);
    }
  }
  const still = await sharp(path.join(root, "poster/compact/connected.png")).webp({ quality: 90, effort: 6 }).toBuffer();
  await fs.writeFile(RESTING_STILL_FILE, `// Generated by scripts/design/build-one-presence-posters.mjs. Do not edit.
/** The resting pose, 256px, carried by the bundle so it never waits for a request. */
export const ONE_PRESENCE_RESTING_STILL =
  "data:image/webp;base64,${still.toString("base64")}";
`);
  console.log(`${path.basename(RESTING_STILL_FILE)}  ${still.length} bytes`);
} finally {
  await browser.close();
  server.close();
}
