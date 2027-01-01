// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";
import { readFileSync } from "node:fs";
import { release, updateKey } from "./release.mjs";
import { build } from "esbuild";

import { oneSite } from "./site.mjs";

const key = updateKey();
const plugins = [];
if (release) {
  const catalog = path.resolve(process.env.ONE_SIGNED_MODEL_LIST);
  const { envelope } = JSON.parse(readFileSync(catalog, "utf8"));
  const trustedKeyPem = readFileSync(process.env.ONE_MODEL_PUBLIC_KEY, "utf8");
  if (!trustedKeyPem.startsWith("-----BEGIN PUBLIC KEY-----")) throw new Error("Expected a public model key.");
  const { verifySignedModelManifest } = await import("../../lib/desktop/model-manifest.ts");
  if (!envelope.keyId || envelope.keyId === "test") throw new Error("Test catalog in a release.");
  verifySignedModelManifest(envelope, {
    pinnedPublicKeyPem: trustedKeyPem,
    nowMs: Date.now(),
    minAcceptedVersion: 1,
  });
  plugins.push({
    name: "release-models",
    setup(builder) {
      builder.onResolve({ filter: /signed-test-list[.]json$/ }, () => ({ path: catalog, namespace: "release" }));
      builder.onLoad({ filter: /.*/, namespace: "release" }, () => ({
        contents: JSON.stringify({ envelope, trustedKeyPem }),
        loader: "json",
      }));
    },
  });
}

const shared = {
  plugins,
  bundle: true,
  platform: "node",
  target: "node24",
  external: ["electron"],
  outdir: "out",
  define: { UPDATE_KEY: JSON.stringify(key), ONE_SITE: JSON.stringify(oneSite()) },
  logLevel: "warning",
};

await Promise.all([
  build({
    ...shared,
    entryPoints: { main: "src/main/index.ts", agent: "src/main/agent/process.ts" },
    format: "esm",
    outExtension: { ".js": ".mjs" },
  }),
  // A sandboxed preload can only be CommonJS.
  build({
    ...shared,
    entryPoints: { preload: "src/preload/one.ts" },
    format: "cjs",
    outExtension: { ".js": ".cjs" },
  }),
]);
