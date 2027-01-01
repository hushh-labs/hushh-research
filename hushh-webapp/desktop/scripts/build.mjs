// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { build } from "esbuild";
import { copyFile } from "node:fs/promises";

import { oneSite } from "./site.mjs";

const shared = {
  bundle: true,
  platform: "node",
  target: "node24",
  external: ["electron", "koffi"],
  outdir: "out",
  define: { ONE_SITE: JSON.stringify(oneSite()) },
  logLevel: "warning",
};

await Promise.all([
  build({
    ...shared,
    entryPoints: {
      main: "src/main/index.ts",
      agent: "src/main/agent/process.ts",
      model: "src/main/models/model-process.ts",
    },
    format: "esm",
    outExtension: { ".js": ".mjs" },
  }),
  // A sandboxed preload can only be CommonJS.
  build({
    ...shared,
    entryPoints: { preload: "src/preload/one.ts", ring: "src/preload/ring.ts" },
    format: "cjs",
    outExtension: { ".js": ".cjs" },
  }),
]);
await copyFile("src/main/notifications/ring.html", "out/ring.html");
