// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/**
 * Puts the pinned llama-server in engine/<system>-<arch>/, for this computer or for the one named:
 * `node scripts/get-engine.mjs win-x64`. The folder names are electron-builder's own.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const BUILD = "b13842";
const ARCHIVES = {
  "linux-x64": [
    "ubuntu-vulkan-x64.tar.gz",
    "0a772665022f125b53fbbdbeec3c20e70b6cc033e94c3af75eddfba43e530495",
  ],
  "linux-arm64": [
    "ubuntu-vulkan-arm64.tar.gz",
    "d5fa0fab6bbf511ab3c233a456200ca18fa736006c6826b461a723db6a75f5a6",
  ],
  "win-x64": [
    "win-vulkan-x64.zip",
    "b1c734dc22d56592f142b4632a7d6d7e8ad6f9c597006472ff2661998d2c9d17",
  ],
  "win-arm64": [
    "win-vulkan-arm64.zip",
    "eac09ee67e77befb54c15f2eea665eb0945783475618dc9eba6f31f2b0336c4f",
  ],
  "mac-arm64": [
    "macos-arm64.tar.gz",
    "521315441466304bd7af15533003b6f95eb5e0ef6e204c7c5f1b9327a756b3bd",
  ],
};
/** The server and its libraries. The archive also holds tools that One doesn't need. */
const NEEDED =
  /^(LICENSE.*|llama-server(\.exe)?|(lib)?(llama-server-impl|llama-common|llama|mtmd|omp|ggml(-(base|blas|metal|rpc|vulkan|cpu(-\w+)?))?)[\d.]*\.(dll|dylib|so[\d.]*))$/;

const SYSTEMS = { darwin: "mac", win32: "win", linux: "linux" };
const target = process.argv[2] ?? `${SYSTEMS[process.platform]}-${process.arch}`;
if (target === "mac-x64") {
  console.log("There is no model engine for Macs with an Intel chip. One says so to the person.");
  process.exit();
}
if (!ARCHIVES[target]) throw new Error(`No model engine for ${target}.`);
const [name, sha256] = ARCHIVES[target];

const engines = path.resolve(import.meta.dirname, "../engine");
const folder = path.join(engines, target);
const stamp = path.join(folder, `.${BUILD}`);
if (!existsSync(stamp)) {
  const archive = `llama-${BUILD}-bin-${name}`;
  const response = await fetch(
    `https://github.com/ggml-org/llama.cpp/releases/download/${BUILD}/${archive}`,
  );
  if (!response.ok) throw new Error(`${archive}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`${archive} isn't the pinned file.`);
  }

  mkdirSync(engines, { recursive: true });
  const work = mkdtempSync(path.join(engines, ".new-"));
  const file = path.join(work, archive);
  const files = path.join(work, "files");
  mkdirSync(files);
  writeFileSync(file, bytes);
  if (name.endsWith(".zip") && process.platform === "linux") {
    execFileSync("unzip", ["-q", file, "-d", files]);
  } else {
    const strip = name.endsWith(".zip") ? [] : ["--strip-components=1"];
    // Git's own tar for Windows can't read a zip file.
    const tar = process.platform === "win32" ? "C:\\Windows\\System32\\tar.exe" : "tar";
    execFileSync(tar, ["-xf", file, "-C", files, ...strip]);
  }
  for (const entry of readdirSync(files)) {
    if (!NEEDED.test(entry)) rmSync(path.join(files, entry), { recursive: true });
  }
  writeFileSync(path.join(files, `.${BUILD}`), "");
  rmSync(folder, { recursive: true, force: true });
  renameSync(files, folder);
  rmSync(work, { recursive: true });
}
console.log(`engine/${target}: llama.cpp ${BUILD}`);
