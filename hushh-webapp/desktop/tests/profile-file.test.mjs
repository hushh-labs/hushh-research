// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ProfileFile } from "../src/main/profile/profile-file.ts";

test("the local profile is made once, kept, and never replaced when damaged", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "one-profile-"));
  t.after(() => rm(folder, { recursive: true }));
  const file = path.join(folder, "local-profile.json");
  const profile = new ProfileFile(folder);

  assert.equal(await profile.id(), null);
  const [first, second] = await Promise.all([profile.start(), profile.start()]);
  assert.equal(first, second);
  assert.match(first, /^loc_/);
  assert.equal(await new ProfileFile(folder).start(), first);
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);

  for (const damaged of ["", "{}", '{"id":"../other"}']) {
    await writeFile(file, damaged);
    await assert.rejects(profile.id());
    await assert.rejects(profile.start());
    assert.equal(await readFile(file, "utf8"), damaged);
  }
});
