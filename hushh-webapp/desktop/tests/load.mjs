// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Imports a part of the app the way the app is built, with everything it imports. A part that uses
 * Electron gets the stand-in from `fake-electron.mjs`.
 */
export async function load(file) {
  const folder = await mkdtemp(path.join(tmpdir(), "one-test-"));
  const outfile = path.join(folder, "part.mjs");
  await build({
    entryPoints: [path.resolve(import.meta.dirname, "../src/main", file)],
    bundle: true,
    platform: "node",
    format: "esm",
    alias: { electron: path.resolve(import.meta.dirname, "fake-electron.mjs") },
    define: { ONE_SITE: '"https://one.example"' },
    outfile,
    logLevel: "warning",
  });
  const part = await import(pathToFileURL(outfile).href);
  await rm(folder, { recursive: true });
  return part;
}
