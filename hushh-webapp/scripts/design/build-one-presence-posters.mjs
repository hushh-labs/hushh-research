// Renders the first frame of every presence clip as lossless PNG posters: a small
// one for the header (poster/compact) and a large one for the profile sheet
// (poster), so neither downloads more than it shows.
//
// A poster is what a video layer shows until the clip has a frame, so it has to
// be the clip's own artwork. It is lossless on purpose: the page keys the clip's
// white background out, and JPEG ringing around the silhouette would survive the
// keying as faint specks. Run this after replacing any file in
// public/one-presence/video:  node scripts/design/build-one-presence-posters.mjs
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { webkit } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public/one-presence");
const poses = {
  connected: "idle", connecting: "connecting", thinking: "thinking", working: "working",
  answering: "answering", waiting: "waiting", milestone: "milestone",
};
const SIZES = { compact: 256, profile: 720 };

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
        const context = canvas.getContext("2d");
        context.fillStyle = "#fff"; context.fillRect(0, 0, size, size);
        context.imageSmoothingQuality = "high";
        context.drawImage(video, 0, 0, size, size);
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
} finally {
  await browser.close();
  server.close();
}
