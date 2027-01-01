// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests a model before One may offer it: `node scripts/test-model.mjs model.gguf [part of a name]`.
 * With its vision file beside it, as model-vision.gguf, it also has to look at a picture. It needs 90 of 100. Put the result in its `harness` entry in models/list.json.
 */

import { existsSync, linkSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { load } from "../tests/load.mjs";

const SYSTEMS = { darwin: "mac", win32: "win", linux: "linux" };
const model = path.resolve(process.argv[2]);
const engineDir = path.resolve(import.meta.dirname, `../engine/${SYSTEMS[process.platform]}-${process.arch}`);
const { testModel } = await load("../../scripts/test-model.ts");

const dataDir = mkdtempSync(path.join(path.dirname(model), ".test-"));
const sha256 = "0".repeat(64);
linkSync(model, path.join(dataDir, `${sha256}.gguf`));
const selected = { id: path.basename(model, ".gguf"), sha256, bytes: statSync(model).size };
const vision = model.replace(/\.gguf$/, "-vision.gguf");
if (existsSync(vision)) {
  selected.vision = "1".repeat(64);
  linkSync(vision, path.join(dataDir, `${selected.vision}.gguf`));
}
writeFileSync(path.join(dataDir, "selected.json"), JSON.stringify(selected));
try {
  console.log(JSON.stringify(await testModel({ dataDir, engineDir }, process.argv[3]), null, 2));
} finally {
  rmSync(dataDir, { recursive: true });
}
