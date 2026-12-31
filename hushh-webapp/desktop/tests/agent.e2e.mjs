// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** The vault and the agent in the real app, through the calls One's pages make. */

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import electron from "electron";
import { _electron } from "playwright";

let app;
let page;
let profile;

const agentPid = () =>
  app.evaluate(({ app }) => app.getAppMetrics().find(({ name }) => name === "One agent")?.pid);
const call = (part, name, ...args) =>
  page.evaluate(([part, name, args]) => window.__HUSHH_DESKTOP__[part][name](...args), [
    part,
    name,
    args,
  ]);

before(async () => {
  profile = await mkdtemp(path.join(tmpdir(), "one-agent-"));
  app = await _electron.launch({
    executablePath: electron,
    args: [path.resolve(import.meta.dirname, ".."), `--user-data-dir=${profile}`],
  });
  page = await app.firstWindow();
  await page.getByRole("heading").first().waitFor();
});
after(async () => {
  await app?.close();
  await rm(profile, { recursive: true, force: true });
});

test("the vault is made, and a wrong password doesn't open it", async () => {
  assert.equal(await call("vault", "status"), "none");
  assert.match((await call("vault", "create", "correct horse")).recoveryKey, /^HRK-/);
  await call("vault", "lock");
  assert.equal(await call("vault", "status"), "locked");
  assert.equal(await call("vault", "unlock", "wrong horse"), false);
  await assert.rejects(call("agent", "listChats"), /VAULT_LOCKED/);
  assert.equal(await call("vault", "unlock", "correct horse"), true);
});

test("a personal file is still there after locking, and locking ends the process", async () => {
  await call("agent", "saveFile", "identity.md", "Ada, in Oslo", 0);
  const before = await agentPid();
  await call("vault", "lock");
  assert.equal(await agentPid(), undefined);
  assert.equal(await call("vault", "unlock", "correct horse"), true);
  assert.notEqual(await agentPid(), before);
  assert.equal((await call("agent", "listFiles"))[1].text, "Ada, in Oslo");
});

test("sleep, a reload and a crash of the agent all lock the vault", async () => {
  const locked = async () => {
    assert.equal(await call("vault", "status"), "locked");
    await call("vault", "unlock", "correct horse");
  };
  await app.evaluate(({ powerMonitor }) => void powerMonitor.emit("suspend"));
  await locked();
  await page.reload();
  await locked();
  process.kill(await agentPid(), "SIGKILL");
  await page.waitForTimeout(200);
  await locked();
  assert.equal((await call("agent", "listFiles"))[1].text, "Ada, in Oslo");
});
