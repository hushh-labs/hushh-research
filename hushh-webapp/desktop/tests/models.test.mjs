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

let LocalModels, readSelection, parseGraphics, suits, rank, readCatalog;
let server, address, answer, asked, dataDir;

before(async () => {
  ({ LocalModels } = await load("models/local-models.ts"));
  ({ readSelection } = await load("models/selection.ts"));
  ({ suits, rank } = await load("models/choose.ts"));
  ({ parseGraphics } = await load("models/computer.ts"));
  ({ verifyCatalog: readCatalog } = await load("models/catalog.ts"));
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

function open(changes = {}, others = []) {
  const entry = {
    id: "small",
    displayName: "Small",
    license: "Apache-2.0",
    bytes: bytes.length,
    sha256,
    minRamBytes: 1,
    primaryUrl: `${address}/primary`,
    mirrorUrls: [],
    harness: {},
    ...changes,
  };
  const seen = [];
  const models = new LocalModels({
    dataDir,
    catalog: [entry, ...others.map((other) => ({ ...entry, ...other }))],
    readGraphics: async () => null,
    freeMemory: () => GIB,
    request: fetch,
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

test("a finished file that nobody selected answers from the next start", async () => {
  const first = open();
  await first.models.download("small");
  await first.finished();
  await rm(path.join(dataDir, "selected.json"));
  assert.equal((await open().models.status()).selectedId, "small");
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

test("a second source goes on from the byte where the first one broke off", async () => {
  const sources = [];
  answer = (request, response) => {
    sources.push(`${request.url} ${request.headers.range}`);
    sendFrom(bytes, request.url === "/primary" ? 1_000_000 : bytes.length)(request, response);
  };
  const { models, finished } = open({ mirrorUrls: [`${address}/mirror`] });
  await models.download("small");
  assert.equal((await finished()).state, "ready");
  const [first, second, ...rest] = sources;
  assert.equal(first, "/primary bytes=0-");
  assert.match(second, /^\/mirror bytes=[1-9]\d*-$/);
  assert.deepEqual(rest, []);
  assert.deepEqual(await readFile(path.join(dataDir, `${sha256}.gguf`)), bytes);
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

/** Everything on the list, as if all of it had passed the tests. */
const ON = {
  "MacBook Air M2, 8 GB": [8, "Apple M2", 5, null],
  "MacBook Air M3, 16 GB": [16, "Apple M3", 11, "gemma-4-e4b-qat good"],
  "MacBook Pro M3 Pro, 18 GB": [18, "Apple M3 Pro", 12, "gemma-4-e4b-qat good"],
  "MacBook Air M4, 24 GB": [24, "Apple M4", 16, "gemma-4-e4b-qat good"],
  "MacBook Pro M4 Pro, 24 GB": [24, "Apple M4 Pro", 16, "gemma-4-12b-qat good"],
  "MacBook Pro M4 Max, 36 GB": [36, "Apple M4 Max", 27, "gemma-4-26b-a4b-qat fast"],
  "MacBook Pro M4 Max, 48 GB": [48, "Apple M4 Max", 36, "qwen4-35b-a3b fast"],
  "PC with an RTX 5070, 32 GB": [32, "NVIDIA GeForce RTX 5070", 11.7, "gemma-4-12b-qat good"],
  "PC with an RTX 4060, 16 GB": [16, "NVIDIA GeForce RTX 4060", 8, "gemma-4-e4b-qat fast"],
  "PC with an RTX 4090, 64 GB": [64, "NVIDIA GeForce RTX 4090", 24, "qwen4-35b-a3b fast"],
  "Laptop with Intel graphics, 16 GB": [16, "Intel(R) Iris(R) Xe Graphics", 8, "gemma-4-e4b-qat slow"],
  "PC without a graphics card, 32 GB": [32, null, 0, "gemma-4-e4b-qat slow"],
  "Old laptop, 8 GB": [8, "Intel(R) UHD Graphics 620", 4, null],
};
const LIST = JSON.parse(await readFile(path.resolve(import.meta.dirname, "../models/list.json"), "utf8"));

function computer(memory, card, cardMemory, changes = {}) {
  const mib = Math.round(cardMemory * 1024);
  const line = `  GPU0: ${card} (${mib} MiB, ${mib} MiB free)`;
  return {
    memoryBytes: memory * GIB,
    freeMemoryBytes: memory * GIB,
    freeDiskBytes: 200 * GIB,
    graphics: card && parseGraphics(line, memory * GIB),
    ...changes,
  };
}

function choose(system, { missing = (entry) => entry.bytes, tested = () => true } = {}) {
  return rank(
    LIST.map((entry) => ({ ...entry, ...suits(entry, missing(entry), system), tested: tested(entry) })),
  );
}

for (const [name, [memory, card, cardMemory, expected]] of Object.entries(ON))
  test(`recommends for: ${name}`, () => {
    const models = choose(computer(memory, card, cardMemory));
    const best = models.filter(({ fit }) => fit === "recommended");
    assert.deepEqual(best.map(({ id, speed }) => `${id} ${speed}`), expected ? [expected] : []);
    if (expected) assert.equal(models[0], best[0]);
    else assert.ok(models.every(({ fit }) => fit === "too_large"));
  });

test("an untested model is never recommended, and those that don't fit come last", () => {
  const isGemma = ({ id }) => id.startsWith("gemma");
  const models = choose(computer(64, "NVIDIA GeForce RTX 4090", 24), { tested: isGemma });
  assert.deepEqual(models.map(({ id, fit }) => [id, fit]), [
    ["gemma-4-26b-a4b-qat", "recommended"],
    ["gemma-4-12b-qat", "fits"],
    ["gemma-4-e4b-qat", "fits"],
    ["qwen4-35b-a3b", "fits"],
    ["muse-glimmer-1.5-30b", "fits"],
  ]);
  const none = choose(computer(64, "NVIDIA GeForce RTX 4090", 24), { tested: () => false });
  assert.equal(none[0].fit, "fits");
  const small = choose(computer(18, "Apple M3 Pro", 12)).map(({ fit }) => fit);
  assert.deepEqual(small, ["recommended", "too_large", "too_large", "too_large", "too_large"]);
});

test("a full disk moves the recommendation to a model that has room", () => {
  const system = computer(32, "NVIDIA GeForce RTX 5070", 11.7, { freeDiskBytes: 6 * GIB });
  assert.equal(choose(system)[0].id, "gemma-4-e4b-qat");
  assert.equal(choose(system, { missing: () => 0 })[0].id, "gemma-4-12b-qat");
});

test("memory held by other apps gives a hint and doesn't change the recommendation", () => {
  const free = { freeMemoryBytes: 3 * GIB };
  const [mac] = choose(computer(18, "Apple M3 Pro", 12, free));
  assert.deepEqual([mac.id, mac.closeApps], ["gemma-4-e4b-qat", true]);
  const [card] = choose(computer(32, "NVIDIA GeForce RTX 5070", 11.7, free));
  assert.deepEqual([card.id, card.closeApps], ["gemma-4-12b-qat", false]);
});

test("a card with its own memory comes before a chip that borrows it", () => {
  const devices = `Available devices:
  Vulkan0: Intel(R) UHD Graphics 730 (16000 MiB, 15000 MiB free)
  Vulkan1: NVIDIA GeForce RTX 5070 (12227 MiB, 11000 MiB free)
`;
  assert.deepEqual(parseGraphics(devices, 32 * GIB), {
    name: "NVIDIA GeForce RTX 5070",
    memoryBytes: 12227 * 1024 ** 2,
    freeMemoryBytes: 11000 * 1024 ** 2,
    shared: false,
  });
  assert.equal(parseGraphics("Available devices:\n  (none)\n", 32 * GIB), null);
  const mac = `Available devices:
  MTL0: Apple M3 Pro (12288 MiB, 11000 MiB free)
  BLAS: Accelerate (0 MiB, 0 MiB free)
`;
  assert.equal(parseGraphics(mac, 18 * GIB).name, "Apple M3 Pro");
});

test("a model in several files is downloaded, selected and removed as one", async () => {
  const more = randomBytes(1_000_000);
  const extra = createHash("sha256").update(more).digest("hex");
  answer = (request, response) =>
    sendFrom(request.url === "/extra" ? more : bytes)(request, response);
  const file = { bytes: more.length, sha256: extra, primaryUrl: `${address}/extra`, mirrorUrls: [] };
  const { models, finished } = open({ extraFiles: [file], reasoningEffort: "low" });
  await models.download("small");
  const model = await finished();
  assert.deepEqual([model.state, model.bytes, model.receivedBytes], ["ready", 4_000_000, 4_000_000]);
  assert.deepEqual(readSelection(dataDir), {
    id: "small",
    sha256,
    bytes: bytes.length,
    extra: [extra],
    reasoningEffort: "low",
  });
  await models.remove("small");
  assert.deepEqual(await readdir(dataDir), []);
});

test("removing a model that is still in memory ends its server, and another one's goes on", async () => {
  const other = "b".repeat(64);
  await writeFile(path.join(dataDir, `${sha256}.gguf`), bytes);
  await writeFile(path.join(dataDir, `${other}.gguf`), bytes);
  const { models } = open({}, [{ id: "other", sha256: other }]);
  let released = 0;
  models.releaseEngine = async () => {
    released += 1;
    models.setEngine({ state: "off", processor: null });
  };
  await models.select("small");
  models.setEngine({ state: "starting", processor: "cpu" });
  models.setEngine({ state: "ready", processor: "cpu" });
  await models.select("other");
  await models.remove("small");
  assert.equal(released, 1);

  await writeFile(path.join(dataDir, `${sha256}.gguf`), bytes);
  models.setEngine({ state: "starting", processor: "cpu" });
  await models.remove("small");
  assert.equal(released, 1);
  assert.equal((await models.status()).selectedId, "other");
  await models.remove("other");
  assert.deepEqual(await readdir(dataDir), []);
});

test("what a model needs to see pictures is a download of its own", async () => {
  const eyes = randomBytes(500_000);
  const vision = createHash("sha256").update(eyes).digest("hex");
  answer = (request, response) =>
    sendFrom(request.url === "/vision" ? eyes : bytes)(request, response);
  const file = { bytes: eyes.length, sha256: vision, primaryUrl: `${address}/vision`, mirrorUrls: [] };
  const { models, finished } = open({ visionFile: file });
  await assert.rejects(models.downloadVision("small"));
  await models.download("small");
  const model = await finished();
  assert.deepEqual([model.bytes, model.vision.state], [bytes.length, "not_downloaded"]);
  assert.equal(readSelection(dataDir).vision, vision);
  await models.downloadVision("small");
  while ((await models.status()).models[0].vision.state !== "ready")
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await readFile(path.join(dataDir, `${vision}.gguf`)), eyes);
  await models.remove("small");
  assert.deepEqual(await readdir(dataDir), []);
});

test("models that failed the tests are left out, and all come from the signed list", async () => {
  const file = path.resolve(import.meta.dirname, "../models/signed-test-list.json");
  const { envelope } = JSON.parse(await readFile(file, "utf8"));
  const offered = readCatalog(envelope).catalog.map(({ id }) => id);
  const passed = ({ harness }) => harness.suiteVersion === "none" || (harness.certified && harness.semanticScorePct >= 90);
  assert.deepEqual(offered, envelope.payload.models.filter(passed).map(({ id }) => id));

  envelope.payload.models[0].sha256 = sha256;
  assert.throws(() => readCatalog(envelope), /signature/);
});
