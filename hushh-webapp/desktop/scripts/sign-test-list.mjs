// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/**
 * Signs models/list.json for test builds, after every change to it. The key is new each time and
 * is never written down. Real builds need a list signed with Hussh's own key.
 */

import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { load } from "../tests/load.mjs";

const file = (name) => path.resolve(import.meta.dirname, "../models", name);
const { canonicalManifestBytes } = await load("../../../lib/desktop/model-manifest.ts");

const issuedAtMs = Date.now();
const payload = {
  schemaVersion: 1,
  manifestVersion: 1,
  issuedAtMs,
  expiresAtMs: issuedAtMs + 180 * 24 * 60 * 60 * 1000,
  rollbackFloorVersion: 1,
  models: JSON.parse(readFileSync(file("list.json"), "utf8")),
};
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pem = (key) => key.export({ type: "spki", format: "pem" });
const pins = { test: pem(publicKey), "test-spare": pem(generateKeyPairSync("ed25519").publicKey) };
writeFileSync(file("public-keys.json"), JSON.stringify(pins, null, 2) + "\n");
const signed = {
  envelope: {
    keyId: "test",
    signatureB64: sign(null, canonicalManifestBytes(payload), privateKey).toString("base64"),
    payload,
  },
};
writeFileSync(file("signed-test-list.json"), `${JSON.stringify(signed, null, 2)}\n`);
