// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { requireSigning, SIGNING } from "../scripts/release.mjs";

test("a release without all its signing settings is refused, and only their names are told", () => {
  const env = { CSC_LINK: "secret", APPLE_API_KEY: "secret" };
  assert.throws(() => requireSigning("darwin", env), (error) => {
    assert.match(error.message, /CSC_KEY_PASSWORD, APPLE_API_KEY_ID, APPLE_API_ISSUER/);
    return !error.message.includes("secret");
  });
  assert.throws(() => requireSigning("win32", {}), /ONE_WINDOWS_PUBLISHER/);
  requireSigning("linux", {});
});

/** The settings electron-builder would get, in a process of their own because they read the environment. */
function settings(env) {
  const script = 'import("./electron-builder.mjs").then(({ default: config }) => console.log(JSON.stringify(config)))';
  const { stdout, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, ONE_RELEASE: "", ...env },
    encoding: "utf8",
  });
  return stdout ? JSON.parse(stdout) : stderr;
}

test("team builds and releases keep apart in every name, and only a release has a feed", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "one-release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = path.join(dir, "key.pem");
  await writeFile(key, generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }));
  const env = { ONE_RELEASE: "1", ONE_UPDATE_PUBLIC_KEY: key, NEXT_PUBLIC_APP_URL: "https://one.hussh.ai" };

  const team = settings({});
  assert.equal(team.publish, null);
  assert.equal(team.forceCodeSigning, undefined);
  if (process.platform !== "linux") assert.match(settings(env), /must be signed/);

  const names = Object.values(SIGNING).flat();
  const release = settings({ ...env, ...Object.fromEntries(names.map((name) => [name, "set"])) });
  for (const name of ["appId", "productName"]) assert.notEqual(release[name], team[name]);
  assert.notEqual(release.linux.executableName, team.linux.executableName);
  assert.equal(release.extraMetadata.name, "hussh-one");
  assert.equal(release.publish.url, "https://one.hussh.ai/desktop/releases/");
  assert.ok(release.mac.target.includes("zip"));
});
