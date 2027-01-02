// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { load } from "./load.mjs";

const { ModelList } = await load("models/model-list.ts");
const { LocalModels } = await load("models/local-models.ts");
const { canonicalManifestBytes } = await load("../../../lib/desktop/model-manifest.ts");

const DAY = 24 * 60 * 60 * 1000;
const pinned = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const pem = ({ publicKey }) => publicKey.export({ type: "spki", format: "pem" });
const keys = { one: pem(pinned) };
const hashOf = (text) => createHash("sha256").update(text).digest("hex");
const file = (text) => ({
  bytes: text.length,
  sha256: hashOf(text),
  primaryUrl: `https://models.hussh.si/${text}`,
  mirrorUrls: [],
});
const model = (id, changes = {}) => ({
  ...file(id), id, displayName: id, license: "MIT", engine: "llama_server",
  minRamBytes: 1, chatTemplate: "embedded", quantization: "Q4", harness: { suiteVersion: "none" },
  ...changes,
});

/** A list that ends in `days`. */
function list(manifestVersion, models, { days = 90, key = pinned } = {}) {
  const payload = {
    schemaVersion: 1, manifestVersion, rollbackFloorVersion: 1,
    issuedAtMs: Date.now() - 100 * DAY, expiresAtMs: Date.now() + days * DAY, models,
  };
  const signatureB64 = sign(null, canonicalManifestBytes(payload), key.privateKey).toString("base64");
  return { keyId: "one", signatureB64, payload };
}

let dataDir, answer, asked, restoreErrors;
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "one-model-list-"));
  asked = [];
  answer = () => new Response(null, { status: 404 });
  const { error } = console;
  console.error = () => {};
  restoreErrors = () => (console.error = error);
});
afterEach(async () => {
  restoreErrors();
  await rm(dataDir, { recursive: true, force: true });
});

const publish = (envelope) => (answer = () => Response.json({ envelope }));
const request = async (address, options) => {
  asked.push({ address, options });
  return answer(address, options);
};
const open = (bundled) => new ModelList({ dataDir, request, bundled, keys });
const names = ({ catalog }) => catalog.map(({ id }) => id);
const install = (text) => writeFile(path.join(dataDir, `${hashOf(text)}.gguf`), text);
const saved = (name) => path.join(dataDir, name);

function openModels(bundled) {
  const source = open(bundled);
  const told = [];
  const models = new LocalModels({
    dataDir, ...source.offer(), renew: () => source.renew(),
    readGraphics: async () => null, freeMemory: () => 100,
    request: async (address) => {
      asked.push({ address });
      return answer(address);
    },
    onStatus: (status) => told.push(status.models.map(({ id, state }) => `${id} ${state}`)),
  });
  return { models, told };
}

test("a list with time left asks for nothing, and one that ends soon asks once a day", async () => {
  publish(list(2, [model("new")]));
  assert.equal(await open(list(1, [model("old")], { days: 31 })).renew(), null);
  assert.deepEqual(asked, []);

  answer = () => new Response(null, { status: 404 });
  const soon = open(list(1, [model("old")], { days: 29 }));
  await Promise.all([soon.renew(), soon.renew()]);
  await soon.renew();
  assert.equal(asked.length, 1);
  const [{ address, options }] = asked;
  assert.equal(address, "https://one.example/desktop/model-list.json");
  const { signal, ...rest } = options;
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(rest, { credentials: "omit", redirect: "error", cache: "no-store" });
});

test("a newer list replaces the one in hand, also after a restart without the internet", async () => {
  const bundled = list(1, [model("old")], { days: -1 });
  publish(list(3, [model("new")]));
  const first = open(bundled);
  assert.deepEqual(names(await first.renew()), ["new"]);
  answer = () => Promise.reject(new Error("offline"));
  const next = open(bundled);
  assert.deepEqual(names(next.offer()), ["new"]);
  assert.ok(next.offer().expiresAtMs > Date.now());
  assert.ok(!(await readdir(dataDir)).some((name) => name.endsWith(".new")));
});

test("a list in a newer app wins over the saved one", async () => {
  publish(list(2, [model("saved")]));
  await open(list(1, [model("old")], { days: 5 })).renew();
  assert.deepEqual(names(open(list(3, [model("app")])).offer()), ["app"]);
});

const changed = list(5, [model("new")]);
changed.payload.models[0].minRamBytes++;
const REFUSED = {
  "an older version": () => Response.json({ envelope: list(1, [model("new")]) }),
  "changed bytes": () => Response.json({ envelope: changed }),
  "an unknown key": () => Response.json({ envelope: { ...list(5, [model("new")]), keyId: "two" } }),
  "a stranger's signature": () => Response.json({ envelope: list(5, [model("new")], { key: stranger }) }),
  "an ended list": () => Response.json({ envelope: list(5, [model("new")], { days: -1 }) }),
  "a download from another site": () =>
    Response.json({ envelope: list(5, [model("new", { primaryUrl: "https://example.com/model" })]) }),
  "something else": () => new Response("<html>"),
  "nothing at all": () => Response.json(null),
  "a server error": () => new Response("{}", { status: 500 }),
  "no list yet": () => new Response(null, { status: 404 }),
  "no connection": () => Promise.reject(new TypeError("fetch failed")),
};
for (const [name, respond] of Object.entries(REFUSED))
  test(`the list in hand stays after ${name}`, async () => {
    const bundled = list(2, [model("old")], { days: 5 });
    const source = open(bundled);
    const before = await readFile(saved("lists.json"), "utf8");
    answer = respond;
    assert.equal(await source.renew(), null);
    assert.equal(asked.length, 1);
    assert.deepEqual(names(source.offer()), ["old"]);
    assert.equal(await readFile(saved("lists.json"), "utf8"), before);
    assert.deepEqual(names(open(bundled).offer()), ["old"]);
  });

test("an oversized answer is cut off while it arrives", async () => {
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(stream) {
      sent += 65_536;
      stream.enqueue(new Uint8Array(65_536));
    },
    cancel: () => void (cancelled = true),
  });
  answer = () => new Response(body);
  const source = open(list(1, [model("old")], { days: 5 }));
  assert.equal(await source.renew(), null);
  assert.ok(cancelled);
  assert.ok(sent < 2 * 1024 ** 2);
});

test("an older list stays refused when the saved one is lost or damaged", async () => {
  const bundled = list(1, [model("old")], { days: 5 });
  publish(list(7, [model("new")]));
  await open(bundled).renew();
  for (const damage of [() => rm(saved("lists.json")), () => writeFile(saved("lists.json"), "[{]")]) {
    await damage();
    const source = open(bundled);
    // The app's own list is older than what was seen, so it offers no download either.
    assert.equal(source.offer().expiresAtMs, 0);
    publish(list(6, [model("middle")]));
    assert.equal(await source.renew(), null);
  }
  publish(list(7, [model("new")]));
  assert.deepEqual(names(await open(bundled).renew()), ["new"]);

  await writeFile(saved("list-version.json"), "?");
  publish(list(6, [model("middle")], { days: 5 }));
  assert.deepEqual(names(open(bundled).offer()), ["new"]);
});

test("an installed model stays when a list drops or changes it, until it is removed", async () => {
  await install("dropped");
  await install("same-old");
  const old = [model("dropped"), model("same", file("same-old")), model("half")];
  const bundled = list(1, old, { days: 5 });
  await writeFile(saved(`${hashOf("half")}.gguf.part`), "ha");
  publish(list(2, [model("same", file("same-new")), model("new")]));
  const expected = ["dropped ready", "new not_downloaded", "same ready"];

  const { models, told } = openModels(bundled);
  await models.select("dropped");
  await models.renew();
  await models.status();
  assert.deepEqual(told.at(-1).toSorted(), expected);
  assert.equal((await models.status()).selectedId, "dropped");
  assert.ok(!existsSync(saved(`${hashOf("half")}.gguf.part`)));

  // Also after an update of the app, whose own list never had them.
  const later = openModels(list(3, [model("same", file("same-new")), model("new")])).models;
  const show = async () => (await later.status()).models.map(({ id, state }) => `${id} ${state}`).toSorted();
  assert.deepEqual(await show(), expected);
  assert.equal((await later.status()).selectedId, "dropped");
  await later.remove("dropped");
  await later.remove("same");
  assert.deepEqual(await show(), ["new not_downloaded", "same not_downloaded"]);
});

test("a download waits for a list that hasn't ended, and one under way keeps its own", async () => {
  const bundled = list(1, [model("old")], { days: -1 });
  answer = (address) =>
    address.endsWith(".json")
      ? Response.json({ envelope: list(2, [model("new")], { days: 5 }) })
      : new Response("new", { headers: { "content-length": "3" } });
  const { models } = openModels(bundled);
  await models.download("new");
  while ((await models.status()).models[0].state !== "ready") await new Promise(setImmediate);
  assert.deepEqual(asked.map(({ address }) => address), [
    "https://one.example/desktop/model-list.json",
    "https://models.hussh.si/new",
  ]);

  let finish;
  const late = new Promise((resolve) => (finish = resolve));
  const again = openModels(list(2, [model("new"), model("slow")], { days: 5 })).models;
  answer = (address) =>
    address.endsWith(".json") ? Response.json({ envelope: list(3, [model("new")]) }) : late;
  await again.download("slow");
  const renewed = again.renew();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok((await again.status()).models.some(({ id, state }) => id === "slow" && state === "downloading"));
  finish(new Response("slow"));
  await renewed;
  assert.ok((await again.status()).models.some(({ id, state }) => id === "slow" && state === "ready"));
});

test("the release owner's script signs only with a pinned key from outside the repository", async () => {
  const script = path.resolve(import.meta.dirname, "../scripts/sign-model-list.mjs");
  const run = (...args) => promisify(execFile)(process.execPath, [script, ...args]);
  const out = saved("model-list.json");
  const [pins, key, other, signature] = ["pins.json", "key.pem", "other.pem", "list.sig"].map(saved);
  const secret = ({ privateKey }) => privateKey.export({ type: "pkcs8", format: "pem" });
  await writeFile(pins, JSON.stringify(keys));
  await writeFile(key, secret(pinned));
  await writeFile(other, secret(stranger));
  const expires = new Date(Date.now() + 60 * DAY).toISOString().slice(0, 10);
  const details = ["--keys", pins, "--out", out, "--version", "4", "--expires", expires];
  const usable = async () => {
    const { envelope } = JSON.parse(await readFile(out, "utf8"));
    assert.equal(envelope.payload.manifestVersion, 4);
    answer = () => Response.json({ envelope });
    const folder = await mkdtemp(path.join(dataDir, "app-"));
    const source = new ModelList({ dataDir: folder, request, bundled: list(1, [model("old")], { days: 5 }), keys });
    assert.ok(names(await source.renew()).length > 1);
  };

  await assert.rejects(run(...details, "--key", other), /pinned keys/);
  await assert.rejects(run(...details, "--key", script), /outside the repository/);
  await assert.rejects(run("--out", out, "--version", "4", "--expires", "2020-01-01"), /future date/);
  assert.ok(!existsSync(out));
  await run(...details, "--key", key);
  await usable();
  await rm(out);

  await run("--out", out, "--version", "4", "--expires", expires);
  const payload = await readFile(`${out}.payload`);
  await writeFile(signature, sign(null, payload, stranger.privateKey));
  await assert.rejects(run("--keys", pins, "--out", out, "--signature", signature), /pinned keys/);
  await writeFile(signature, sign(null, payload, pinned.privateKey));
  await run("--keys", pins, "--out", out, "--signature", signature);
  await usable();
});
