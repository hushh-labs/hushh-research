#!/usr/bin/env node
/**
 * Runs after Capacitor copies the web export into a native project. Every
 * mascot clip ships in three formats and a phone plays only one of them, so the
 * other two are removed from the copy. The web export itself is not touched.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const COPIES = {
  ios: { folder: "ios/App/App/public", keep: ".mov" },
  android: { folder: "android/app/src/main/assets/public", keep: ".webp" },
};

const copy = COPIES[process.env.CAPACITOR_PLATFORM_NAME ?? ""];
if (copy) {
  const clips = path.join(appRoot, copy.folder, "one-presence/video/alpha");
  const names = fs.readdirSync(clips);
  const stems = new Set(names.map((name) => path.parse(name).name));
  const missing = [...stems].filter((stem) => !names.includes(stem + copy.keep));
  if (!stems.size || missing.length) {
    console.error(`Mascot clips missing as ${copy.keep}: ${missing.join(", ") || "all"}`);
    process.exit(1);
  }
  for (const name of names) {
    if (path.extname(name) !== copy.keep) fs.rmSync(path.join(clips, name));
  }
}
