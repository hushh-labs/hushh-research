// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/**
 * Signs models/list.json. Nothing is written unless a pinned key confirms the signature.
 *
 * Test builds, after every change to the list. The keys are new each time and never written down:
 *   node scripts/sign-model-list.mjs --test
 *
 * For people, offline, with a private key that is kept outside the repository:
 *   node scripts/sign-model-list.mjs --keys pins.json --out model-list.json --version 2 --expires 2027-06-30 --key private.pem
 *
 * Or signed elsewhere. The first call writes model-list.json.payload, the second adds its raw signature:
 *   node scripts/sign-model-list.mjs --out model-list.json --version 2 --expires 2027-06-30
 *   openssl pkeyutl -sign -rawin -inkey private.pem -in model-list.json.payload -out list.sig
 *   node scripts/sign-model-list.mjs --keys pins.json --out model-list.json --signature list.sig
 */

import { createPrivateKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { canonicalManifestBytes, verifySignedModelManifest } from "../../lib/desktop/model-manifest.ts";

const REPOSITORY = path.resolve(import.meta.dirname, "../../..");
const DAY_MS = 24 * 60 * 60 * 1000;
const inModels = (name) => path.resolve(import.meta.dirname, "../models", name);
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

const { values: given } = parseArgs({
  options: {
    test: { type: "boolean" },
    version: { type: "string" },
    expires: { type: "string" },
    keys: { type: "string", default: inModels("public-keys.json") },
    key: { type: "string" },
    signature: { type: "string" },
    out: { type: "string" },
  },
});

if (given.test) signForTests();
else if (!given.out) throw new Error("Name the file to write with --out.");
else if (given.signature) {
  const payload = readJson(`${given.out}.payload`);
  writeJson(given.out, signedList(payload, readFileSync(given.signature), readJson(given.keys)));
} else {
  const payload = newPayload(Number(given.version), Date.parse(given.expires));
  if (given.key) {
    const signature = sign(null, canonicalManifestBytes(payload), privateKey(given.key));
    writeJson(given.out, signedList(payload, signature, readJson(given.keys)));
  } else writeFileSync(`${given.out}.payload`, canonicalManifestBytes(payload));
}

function signForTests() {
  const [used, spare] = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
  const pem = ({ publicKey }) => publicKey.export({ type: "spki", format: "pem" });
  const pins = { test: pem(used), "test-spare": pem(spare) };
  const payload = newPayload(1, Date.now() + 180 * DAY_MS);
  const signature = sign(null, canonicalManifestBytes(payload), used.privateKey);
  const list = signedList(payload, signature, pins);
  writeJson(inModels("public-keys.json"), pins);
  writeJson(inModels("signed-test-list.json"), list);
}

function newPayload(manifestVersion, expiresAtMs) {
  if (!Number.isSafeInteger(manifestVersion) || manifestVersion < 1)
    throw new Error("Give a whole number with --version, higher than the last one published.");
  if (!(expiresAtMs > Date.now())) throw new Error("Give a future date with --expires, such as 2027-06-30.");
  return {
    schemaVersion: 1,
    manifestVersion,
    issuedAtMs: Date.now(),
    expiresAtMs,
    rollbackFloorVersion: manifestVersion,
    models: readJson(inModels("list.json")),
  };
}

function privateKey(file) {
  const place = path.relative(realpathSync(REPOSITORY), realpathSync(file));
  if (!place.startsWith("..") && !path.isAbsolute(place))
    throw new Error("Keep the private key outside the repository.");
  return createPrivateKey(readFileSync(file));
}

/** The list as One reads it, once it passes the check that One makes too. */
function signedList(payload, signature, pins) {
  const bytes = canonicalManifestBytes(payload);
  const keyId = Object.keys(pins).find((id) => verify(null, bytes, pins[id], signature));
  if (!keyId) throw new Error("This list isn't signed with one of the pinned keys.");
  const envelope = { keyId, signatureB64: signature.toString("base64"), payload };
  verifySignedModelManifest(envelope, {
    pinnedPublicKeyPem: pins[keyId],
    nowMs: Date.now(),
    minAcceptedVersion: 1,
  });
  return { envelope };
}
