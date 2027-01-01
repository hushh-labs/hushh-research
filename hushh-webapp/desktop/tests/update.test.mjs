// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { load } from "./load.mjs";

const { checkRelease, installer, saveInstaller, verifyRelease } = await load("release/update.ts");
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ type: "spki", format: "pem" });
const current = "26.12.9";
const update = {
  minimum: current,
  version: "26.12.10",
  bytes: 3,
  sha256: createHash("sha256").update("abc").digest("hex"),
  expires: Date.now() + 60000,
};

function signed(fields = {}) {
  const release = { ...update, ...fields };
  const file = installer(release.version, process.platform, process.arch);
  const payload = JSON.stringify({ file, ...release });
  const signature = sign(null, Buffer.from(payload), privateKey).toString("base64");
  return JSON.stringify({ payload, signature });
}

async function folder(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "one-update-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("a valid signature cannot roll back an installed, required or previously offered version", async (t) => {
  const floor = path.join(await folder(t), "floor");
  const check = (fields) => checkRelease(signed(fields), key, current, floor);
  assert.equal(await check({ version: current }), null);
  await assert.rejects(check({ version: "26.12.8", minimum: "26.12.1" }), /minimum/);
  await assert.rejects(check({ minimum: "27.1.1" }), /minimum/);
  assert.equal((await check()).version, update.version);
  await assert.rejects(check({ version: current }), /minimum/);
});

test("only a fresh signed installer for this system is accepted", () => {
  const check = (feed) => verifyRelease(feed, key, current, current, process.platform, process.arch);
  assert.throws(() => check(signed().replace("26.12.10", "27.1.1")), /signature/);
  for (const fields of [{ file: "../bad" }, { expires: 0 }, { bytes: 2 ** 32 }, { minimum: "1" }])
    assert.throws(() => check(signed(fields)));
  assert.equal(installer(current, "linux", "x64"), "one-26.12.9-linux-amd64.deb");
});

test("unchecked and incomplete bytes never reach an installer path", async (t) => {
  const dir = await folder(t);
  const file = path.join(dir, "installer");
  for (const body of ["ab", "abd", "abcd"]) {
    await assert.rejects(saveInstaller(new Response(body), update, file));
    assert.deepEqual(await readdir(dir), []);
  }
  await saveInstaller(new Response("abc"), update, file);
  assert.equal(await readFile(file, "utf8"), "abc");
});
