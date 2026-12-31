// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test, { after, afterEach, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { load } from "./load.mjs";

const GIB = 1024 ** 3;
const bytes = randomBytes(3_000_000);
const sha256 = createHash("sha256").update(bytes).digest("hex");

let LocalModels, readSelection, fitOf, parseGraphics, readCatalog;
let server, address, answer, asked, dataDir;

before(async () => {
  ({ LocalModels } = await load("models/local-models.ts"));
  ({ readSelection } = await load("models/selection.ts"));
  ({ fitOf, parseGraphics } = await load("models/computer.ts"));
  ({ readCatalog } = await load("models/catalog.ts"));
  server = createServer((request, response) => {
    asked.push(request.headers.range);
    answer(request, response);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  address = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

beforeEach(async () => {
  asked = [];
  answer = sendFrom(bytes);
  dataDir = await mkdtemp(path.join(tmpdir(), "one-models-"));
});
afterEach(() => rm(dataDir, { recursive: true, force: true }));

const sendFrom =
  (content, upTo = content.length) =>
  (request, response) => {
    const from = Number(/bytes=(\d+)-/.exec(request.headers.range)[1]);
    response.writeHead(206, { "content-length": content.length - from });
    response.write(content.subarray(from, upTo), () => {
      if (upTo < content.length) response.destroy();
      else response.end();
    });
  };

function open(changes = {}) {
  const entry = {
    id: "small",
    displayName: "Small",
    license: "Apache-2.0",
    bytes: bytes.length,
    sha256,
    minRamBytes: 1,
    primaryUrl: `${address}/primary`,
    mirrorUrls: [],
    ...changes,
  };
  const seen = [];
  const models = new LocalModels({
    dataDir,
    catalog: [entry],
    graphics: Promise.resolve(null),
    fetch,
    onStatus: (status) => seen.push(status.models[0].state),
  });
  const finished = async () => {
    for (;;) {
      const status = await models.status();
      const [model] = status.models;
      if (model.state === "ready" || model.error) return { ...model, selectedId: status.selectedId };
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { models, finished, seen };
}

test("a model is downloaded, checked and selected", async () => {
  const { models, finished, seen } = open();
  await models.download("small");
  const model = await finished();
  assert.equal(model.state, "ready");
  assert.equal(model.selectedId, "small");
  assert.ok(seen.includes("checking"));
  assert.deepEqual(await readFile(path.join(dataDir, `${sha256}.gguf`)), bytes);
  assert.deepEqual(readSelection(dataDir), { id: "small", sha256, bytes: bytes.length });

  await models.remove("small");
  assert.deepEqual(await readdir(dataDir), []);
});

test("a broken connection continues where it stopped, from the mirror", async () => {
  answer = (request, response) =>
    request.url === "/primary"
      ? response.writeHead(500).end()
      : asked.length < 3
        ? sendFrom(bytes, 1_000_000)(request, response)
        : sendFrom(bytes)(request, response);
  const { models, finished } = open({ mirrorUrls: [`${address}/mirror`] });
  await models.download("small");
  assert.equal((await finished()).state, "ready");
  assert.ok(asked.some((range) => range !== "bytes=0-"));
});

test("a stopped download keeps what it has", async () => {
  answer = (_request, response) => {
    response.writeHead(206);
    response.write(bytes.subarray(0, 500_000));
  };
  const { models, finished } = open();
  await models.download("small");
  while ((await models.status()).models[0].receivedBytes < 500_000)
    await new Promise((resolve) => setTimeout(resolve, 10));
  await models.cancelDownload();
  const [stopped] = (await models.status()).models;
  assert.deepEqual([stopped.state, stopped.error], ["not_downloaded", undefined]);
  assert.ok(stopped.receivedBytes > 0);

  answer = sendFrom(bytes);
  await models.download("small");
  assert.equal((await finished()).state, "ready");
  assert.equal(asked.at(-1), `bytes=${stopped.receivedBytes}-`);
});

test("a file that isn't the signed one is thrown away", async () => {
  answer = sendFrom(Buffer.alloc(bytes.length));
  const { models, finished } = open();
  await models.download("small");
  const model = await finished();
  assert.deepEqual([model.error, model.receivedBytes, model.selectedId], ["damaged_file", 0, null]);
  assert.deepEqual(await readdir(dataDir), []);
});

test("a page can't name a model that isn't on the list", async () => {
  const { models } = open();
  await assert.rejects(models.download("../../secret"));
  await assert.rejects(models.remove({}));
  await assert.rejects(models.select("small"), /downloaded/);
  assert.deepEqual(asked, []);
});

test("a model fits by graphics memory first, then by the computer's memory", () => {
  const needs = { minRamBytes: 20 * GIB, minVramBytes: 10 * GIB };
  const fit = (memory, graphics, free = 100) =>
    fitOf(needs, 7 * GIB, {
      memoryBytes: memory * GIB,
      freeDiskBytes: free * GIB,
      graphics: graphics ? { name: "Card", memoryBytes: graphics * GIB } : null,
    });
  assert.equal(fit(16, 12), "fits");
  assert.equal(fit(32, 8), "slow");
  assert.equal(fit(32, 0), "slow");
  assert.equal(fit(16, 8), "too_large");
  assert.equal(fit(32, 12, 7), "no_disk_space");
});

test("the graphics card with the most memory counts", () => {
  const devices = `Available devices:
  Vulkan0: Intel(R) UHD Graphics 730 (8000 MiB, 7000 MiB free)
  Vulkan1: NVIDIA GeForce RTX 5070 (12227 MiB, 11000 MiB free)
`;
  assert.deepEqual(parseGraphics(devices), {
    name: "NVIDIA GeForce RTX 5070",
    memoryBytes: 12227 * 1024 ** 2,
  });
  assert.equal(parseGraphics("Available devices:\n  (none)\n"), null);
});

test("only models that passed the tests are offered, and only from the signed list", async () => {
  const file = path.resolve(import.meta.dirname, "../models/signed-test-list.json");
  const { envelope, trustedKeyPem } = JSON.parse(await readFile(file, "utf8"));
  const offered = readCatalog(envelope, trustedKeyPem).map(({ id }) => id);
  const passed = ({ harness }) => harness.certified && harness.semanticScorePct >= 90;
  assert.deepEqual(offered, envelope.payload.models.filter(passed).map(({ id }) => id));

  envelope.payload.models[0].sha256 = sha256;
  assert.throws(() => readCatalog(envelope, trustedKeyPem), /signature/);
});
