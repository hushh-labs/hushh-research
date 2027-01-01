// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { NsisUpdater } from "electron-updater";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";

import { load } from "./load.mjs";

const { checkRelease, installer, saveInstaller, signedProvider, unchanged, verifyRelease } = await load("release/update.ts");
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ type: "spki", format: "pem" });
const current = "26.12.9";
const sha512 = (content) => createHash("sha512").update(content).digest("base64");
const update = {
  minimum: current,
  version: "26.12.10",
  bytes: 3,
  sha512: sha512("abc"),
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
  assert.equal((await check({ version: current })).version, current);
  await assert.rejects(check({ version: "26.12.8", minimum: "26.12.1" }), /minimum/);
  await assert.rejects(check({ minimum: "27.1.1" }), /minimum/);
  assert.equal((await check()).version, update.version);
  await assert.rejects(check({ version: current }), /minimum/);
});

test("a damaged floor recovers, and never below the installed version", async (t) => {
  const floor = path.join(await folder(t), "floor");
  const check = (fields) => checkRelease(signed(fields), key, current, floor);
  await check({ version: "26.12.11" });
  await writeFile(floor, "\0\0");
  await assert.rejects(check(), /minimum/, "the other copy still knows the highest version");
  for (const copy of [floor, `${floor}-copy`]) {
    await rm(copy, { force: true });
    await mkdir(path.join(copy, "folder"), { recursive: true });
  }
  await assert.rejects(check({ version: "26.12.8", minimum: "26.12.1" }), /minimum/);
  assert.equal((await check()).version, update.version);
  assert.equal(await readFile(floor, "utf8"), update.version);
});

test("only a fresh signed installer for this system is accepted", () => {
  const check = (feed) => verifyRelease(feed, key, current, current, process.platform, process.arch);
  assert.throws(() => check(signed().replace("26.12.10", "27.1.1")), /signature/);
  for (const fields of [{ file: "../bad" }, { expires: 0 }, { bytes: 2 ** 32 }, { sha512: "abc" }, { minimum: "1" }])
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

test("a waiting installer runs only while it is unchanged and its feed is valid", async (t) => {
  const file = path.join(await folder(t), "installer");
  assert.equal(unchanged(file, update), false);
  await writeFile(file, "abc");
  assert.equal(unchanged(file, update), true);
  assert.equal(unchanged(file, { ...update, expires: Date.now() - 1 }), false);
  await writeFile(file, "abd");
  assert.equal(unchanged(file, update), false);
});

/** electron-updater itself, on any system, with a release server on this computer. */
async function release(t, files) {
  const requests = [];
  const server = createServer((call, answer) => {
    requests.push(call);
    const content = files[call.url.slice(1)];
    if (!content) return answer.writeHead(404).end();
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(call.headers.range ?? "") ?? [];
    if (!from) return answer.end(content);
    const part = content.subarray(Number(from), Number(to) + 1);
    answer.writeHead(206, { "content-range": `bytes ${from}-${to}/${content.length}` }).end(part);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const dir = await folder(t);
  const site = `http://127.0.0.1:${server.address().port}/`;
  const updater = new NsisUpdater(null, {
    version: current,
    name: "one",
    isPackaged: true,
    appUpdateConfigPath: path.join(dir, "app-update.yml"),
    userDataPath: dir,
    baseCachePath: dir,
    whenReady: async () => {},
    onQuit() {},
  });
  await writeFile(path.join(dir, "app-update.yml"), "updaterCacheDirName: cache\n");
  updater.httpExecutor = new (class extends ElectronHttpExecutor {
    createRequest(options, callback) {
      return request(options, callback);
    }
  })();
  Object.assign(updater, { logger: null, autoDownload: false, autoInstallOnAppQuit: false });
  const read = async () =>
    checkRelease(await (await fetch(`${site}feed.json`)).text(), key, current, path.join(dir, "floor"));
  updater.setFeedURL({ provider: "custom", updateProvider: signedProvider(site, read) });
  return { updater, requests, dir };
}

const name = installer(update.version, process.platform, process.arch);
const feedFor = (content, fields) =>
  Buffer.from(signed({ bytes: content.length, sha512: sha512(content), ...fields }));

test("electron-updater takes the file the signed feed describes, and sends no identifier", async (t) => {
  const content = randomBytes(5000);
  const { updater, requests } = await release(t, { "feed.json": feedFor(content), [name]: content });
  assert.equal((await updater.checkForUpdates()).isUpdateAvailable, true);
  const [file] = await updater.downloadUpdate();
  assert.deepEqual(await readFile(file), content);
  assert.equal(unchanged(file, { ...update, bytes: content.length, sha512: sha512(content) }), true);
  const sent = requests.flatMap(({ rawHeaders }) => rawHeaders.map((header) => header.toLowerCase()));
  assert.equal(sent.some((header) => /staging|cookie|authorization/.test(header)), false);
  assert.equal(requests.some(({ url }) => url.includes(".yml")), false);
});

test("electron-updater refuses a changed file, a wrong signature and an old version", async (t) => {
  const content = randomBytes(5000);
  const changed = Buffer.from(content);
  changed[10] ^= 1;
  const files = { "feed.json": feedFor(content), [name]: changed };
  const { updater, dir } = await release(t, files);
  await updater.checkForUpdates();
  await assert.rejects(updater.downloadUpdate(), { code: "ERR_CHECKSUM_MISMATCH" });
  assert.deepEqual(await readdir(path.join(dir, "cache/pending")), []);
  files["feed.json"] = Buffer.from(signed().replace("26.12.10", "27.1.1"));
  await assert.rejects(updater.checkForUpdates(), /signature/);
  files["feed.json"] = Buffer.from(signed({ version: current }));
  await assert.rejects(updater.checkForUpdates(), /minimum/);
});

test("only changed parts are fetched, and a wrong block map can't change the result", async (t) => {
  const SIZE = 10_000;
  const old = randomBytes(SIZE * 20);
  const content = Buffer.from(old);
  randomBytes(SIZE).copy(content, SIZE * 5);
  const map = (file) => {
    const blocks = Array.from({ length: 20 }, (_, at) => file.subarray(at * SIZE, (at + 1) * SIZE));
    const checksums = blocks.map((block) => createHash("sha256").update(block).digest("base64"));
    return gzipSync(JSON.stringify({
      version: "2",
      files: [{ name: "file", offset: 0, checksums, sizes: blocks.map(({ length }) => length) }],
    }));
  };
  const oldMap = `${name.replace(update.version, current)}.blockmap`;
  for (const newMap of [map(content), map(old)]) {
    const files = { "feed.json": feedFor(content), [name]: content, [oldMap]: map(old), [`${name}.blockmap`]: newMap };
    const { updater, requests, dir } = await release(t, files);
    await mkdir(path.join(dir, "cache"));
    await writeFile(path.join(dir, "cache/installer.exe"), old);
    await updater.checkForUpdates();
    const [file] = await updater.downloadUpdate();
    assert.deepEqual(await readFile(file), content);
    const whole = requests.filter(({ url, headers }) => url === `/${name}` && !headers.range);
    assert.equal(whole.length, newMap.equals(map(content)) ? 0 : 1);
  }
});
