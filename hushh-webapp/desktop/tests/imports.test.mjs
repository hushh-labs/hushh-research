// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const desktop = path.resolve(import.meta.dirname, "..");

test("a change in any file the app imports runs these tests on GitHub", async () => {
  const workflow = await readFile(path.join(desktop, "../../.github/workflows/desktop.yml"), "utf8");
  const watched = [...workflow.matchAll(/^ {6}- "([^"]+)"$/gm)].map((match) => match[1]);
  const { metafile } = await build({
    entryPoints: ["src/main/index.ts", "src/main/agent/process.ts", "src/preload/one.ts", "src/preload/ring.ts"],
    absWorkingDir: desktop,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    write: false,
    outdir: "unused",
    metafile: true,
  });
  const files = Object.keys(metafile.inputs).map((file) => path.posix.join("hushh-webapp/desktop", file));
  assert.ok(files.length > 50);
  const missed = files.filter((file) => !watched.some((glob) => path.posix.matchesGlob(file, glob)));
  assert.deepEqual(missed, []);
});
