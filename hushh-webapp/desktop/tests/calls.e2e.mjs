// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Rings the real app from a stand-in for One's server. Run `npm run desktop:build` first. */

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

before(async () => {
  profile = await mkdtemp(path.join(tmpdir(), "one-calls-"));
  app = await _electron.launch({
    executablePath: electron,
    args: [path.resolve(import.meta.dirname, ".."), `--user-data-dir=${profile}`, "--use-mock-keychain"],
  });
  page = await app.firstWindow();
  await page.getByRole("heading").first().waitFor();
  await app.evaluate(({ net }) => {
    globalThis.waiting = [];
    globalThis.reads = [];
    net.fetch = async (address, { body, headers }) => {
      const { received } = JSON.parse(body);
      globalThis.reads.push({ address, credential: headers.authorization });
      globalThis.waiting = globalThis.waiting.filter(({ id }) => !received.includes(id));
      return Response.json({ items: globalThis.waiting });
    };
  });
  await page.evaluate(async () => {
    const { notifications } = window.__HUSHH_DESKTOP__;
    window.heard = [];
    notifications.onCall((call) => void window.heard.push(call));
    window.token = (await notifications.prepare({ userId: "ada", deviceId: "device" })).token;
    await notifications.start({ userId: "ada" });
  });
});

after(async () => {
  await app?.close();
  await rm(profile, { recursive: true, force: true });
});

/** Puts a notification in the inbox and wakes the app, as after sleep. */
let last = 0;
const arrive = (type, call) =>
  app.evaluate(
    ({ powerMonitor }, item) => {
      globalThis.waiting.push(item);
      powerMonitor.emit("resume");
    },
    { id: ++last, title: "Bob", seconds_left: 30, data: { type, call_id: call, user_id: "ada" } },
  );
const lastHeard = () => page.evaluate(() => window.heard.at(-1));

test("the app reads the inbox with its own credential, which the page never gets", async () => {
  const [read] = await app.evaluate(() => globalThis.reads);
  assert.match(read.address, /\/api\/notifications\/desktop\/inbox$/);
  assert.match(read.credential, /^Desktop [\w-]{43}$/);
  assert.ok(!(await page.evaluate(() => window.token)).includes(read.credential.slice(8)));
});

test("a call rings in its own window, and the page hears the choice", async () => {
  for (const [choice, button] of [["decline", "Decline"], ["answer", "Answer"]]) {
    const opening = app.waitForEvent("window");
    await arrive("incoming_call", choice);
    const ring = await opening;
    await ring.getByRole("heading", { name: "Bob" }).waitFor();
    const closed = ring.waitForEvent("close");
    await ring.getByRole("button", { name: button }).click();
    await closed;
    await page.waitForFunction((type) => window.heard.at(-1)?.type === type, choice);
    assert.deepEqual(await lastHeard(), { type: choice, callId: choice });
  }
});

test("the ringing stops once the call is over", async () => {
  const opening = app.waitForEvent("window");
  await arrive("incoming_call", "late");
  const ring = await opening;
  const closed = ring.waitForEvent("close");
  await arrive("call_ended", "late");
  await closed;
});
