// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createPublicKey } from "node:crypto";
import path from "node:path";
import { readFileSync } from "node:fs";
import { release, updateKey } from "./release.mjs";
import { build } from "esbuild";
import { copyFile } from "node:fs/promises";

import { oneSite } from "./site.mjs";

const key = updateKey();
const plugins = [];
if (release) {
  const catalog = path.resolve(process.env.ONE_SIGNED_MODEL_LIST);
  const { envelope } = JSON.parse(readFileSync(catalog, "utf8"));
  const pins = JSON.parse(readFileSync(process.env.ONE_MODEL_PUBLIC_KEYS, "utf8"));
  if (!pins || Array.isArray(pins) || Object.keys(pins).length !== 2 || !Object.hasOwn(pins, envelope.keyId))
    throw new Error("Provide the active and spare model keys.");
  const publicKeys = Object.entries(pins).map(([id, pem]) => {
    if (!id || /^test/i.test(id) || typeof pem !== "string" || !pem.startsWith("-----BEGIN PUBLIC KEY-----"))
      throw new Error("Expected a production public model key.");
    const modelKey = createPublicKey(pem);
    if (modelKey.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519.");
    return modelKey.export({ type: "spki", format: "pem" });
  });
  if (new Set([...publicKeys, key]).size !== 3) throw new Error("Use independent signing keys.");
  const trustedKeyPem = pins[envelope.keyId];
  const { verifySignedModelManifest } = await import("../../lib/desktop/model-manifest.ts");
  verifySignedModelManifest(envelope, {
    pinnedPublicKeyPem: trustedKeyPem,
    nowMs: Date.now(),
    minAcceptedVersion: 1,
  });
  plugins.push({
    name: "release-models",
    setup(builder) {
      builder.onResolve({ filter: /signed-test-list[.]json$/ }, () => ({ path: catalog, namespace: "release" }));
      builder.onResolve({ filter: /models[\\/]public-keys[.]json$/ }, () => ({ path: "pins", namespace: "release-pins" }));
      builder.onLoad({ filter: /.*/, namespace: "release-pins" }, () => ({
        contents: JSON.stringify(pins), loader: "json",
      }));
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
  external: ["electron", "electron-updater", "koffi"],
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
    entryPoints: { preload: "src/preload/one.ts", ring: "src/preload/ring.ts" },
    format: "cjs",
    outExtension: { ".js": ".cjs" },
  }),
]);
await copyFile("src/main/notifications/ring.html", "out/ring.html");
