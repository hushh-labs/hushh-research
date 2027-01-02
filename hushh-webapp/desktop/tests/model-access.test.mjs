// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

// Guards the desktop boundary between a signed offer, an installed model and an opted-in server.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { load } from "./load.mjs";

const { verifyCatalog } = await load("models/catalog.ts");
const { canonicalManifestBytes, MAX_MODEL_BYTES } = await load("../../../lib/desktop/model-manifest.ts");
const { LocalModels } = await load("models/local-models.ts");
const { downloadModel } = await load("models/download.ts");
const { OwnServer, serverSelection } = await load("models/own-server.ts");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keys = { spare: publicKey.export({ type: "spki", format: "pem" }) };
const file = {
  bytes: 3,
  sha256: createHash("sha256").update("abc").digest("hex"),
  primaryUrl: "https://models.hussh.si/example",
  mirrorUrls: [],
};

function signed(changes = {}) {
  const payload = {
    schemaVersion: 1, manifestVersion: 2, rollbackFloorVersion: 1,
    issuedAtMs: 1, expiresAtMs: 100,
    models: [{
      ...file, id: "tiny", displayName: "Tiny", license: "MIT", engine: "llama_server",
      minRamBytes: 1, chatTemplate: "embedded", quantization: "Q4", harness: { suiteVersion: "none" },
      ...changes,
    }],
  };
  return {
    payload, keyId: "spare",
    signatureB64: sign(null, canonicalManifestBytes(payload), privateKey).toString("base64"),
  };
}

async function folder(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "one-model-access-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

test("a pinned spare works, but a replacement key, changed bytes or oversized shards fail", () => {
  const envelope = signed();
  assert.equal(verifyCatalog(envelope, keys, 50).catalog[0].id, "tiny");
  assert.throws(() => verifyCatalog({ ...envelope, trustedKeyPem: keys.spare }, {}, 50), /key/);
  envelope.payload.models[0].bytes++;
  assert.throws(() => verifyCatalog(envelope, keys, 101), /signature/);
  const extraFiles = [{ ...file, bytes: MAX_MODEL_BYTES }];
  assert.throws(() => verifyCatalog(signed({ extraFiles }), keys, 50), /limits/);
});

test("expired lists preserve installed models without offering or fetching another", async (t) => {
  const dataDir = await folder(t);
  let requests = 0;
  const options = {
    ...verifyCatalog(signed(), keys, 101),
    dataDir, freeMemory: () => 100, readGraphics: async () => null,
    request: async () => { requests++; }, onStatus: () => {},
  };
  const empty = new LocalModels(options);
  await empty.download("tiny");
  assert.deepEqual((await empty.status()).models, []);
  assert.equal(requests, 0);
  await writeFile(path.join(dataDir, file.sha256 + ".gguf"), "abc");
  const saved = await new LocalModels(options).status();
  assert.equal(saved.selectedId, "tiny");
  assert.equal(saved.models[0].state, "ready");
  assert.equal(saved.stale, true);
});

test("neither an oversized header nor a chunked overrun leaves a partial file", async (t) => {
  const dir = await folder(t);
  for (const headers of [{ "content-length": "4" }, {}]) {
    await assert.rejects(downloadModel({
      model: file, part: path.join(dir, "part"), file: path.join(dir, "final"),
      signal: new AbortController().signal,
      request: async () => new Response("abcd", { headers }),
      onProgress: () => {}, onChecking: () => assert.fail("unexpected hash"),
    }), { code: "damaged_file" });
    assert.deepEqual(await readdir(dir), []);
  }
});

test("server selection accepts only a port and a specific model name", async () => {
  for (const port of ["https://example.org", "127.0.0.1:9000", 80, 65536, 3000.1])
    assert.throws(() => serverSelection(port, "model"));
  assert.throws(() => serverSelection(9000, "model\n"));
  const server = new OwnServer(serverSelection(9000, "model"));
  assert.equal((await server.listModels())[0].id, "model");
  await assert.rejects(server.streamChat({ model: "other", messages: [] }).next(), { code: "no_model" });
});

test("a person's own server gets the memory One's model held", async (t) => {
  const models = new LocalModels({
    ...verifyCatalog(signed(), keys, 50), dataDir: await folder(t),
    freeMemory: () => 100, readGraphics: async () => null, onStatus: () => {},
  });
  const calls = [];
  models.setServer = async (server) => void calls.push(server?.id ?? "none");
  models.releaseEngine = async () => void calls.push("released");
  await models.useServer({ port: 9000, id: "mine" });
  await models.useServer(null);
  assert.deepEqual(calls, ["mine", "released", "none"]);
});
