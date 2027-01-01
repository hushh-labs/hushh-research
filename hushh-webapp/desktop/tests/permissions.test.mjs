// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { load } from "./load.mjs";

const { Consent } = await load("consent.ts");
const { waitForAnswer } = await load("location/mac-location.ts");

test("One asks once, remembers yes and no, and asks again only when told to", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "one-permissions-"));
  t.after(() => rm(folder, { recursive: true }));
  const file = path.join(folder, "permissions.json");
  let reply = false;
  let asked = 0;
  const open = () => new Consent(file, async () => (asked++, reply));

  const first = open();
  assert.equal(first.answer("geolocation"), undefined);
  const together = [first.allows("geolocation"), first.allows("geolocation")];
  assert.deepEqual(await Promise.all(together), [false, false]);
  assert.equal(asked, 1);

  const restarted = open();
  assert.equal(await restarted.allows("geolocation"), false);
  assert.equal(asked, 1);
  reply = true;
  assert.equal(await restarted.askAgain("geolocation"), true);
  assert.equal(open().answer("geolocation"), true);
});

test("the Mac is asked for the location only when it hasn't answered", async () => {
  const mac = (status, next) => {
    const system = {
      asked: 0,
      status: () => status,
      request: () => (system.asked++, (status = next)),
    };
    return system;
  };
  const undecided = mac(0, 3);
  assert.equal(await waitForAnswer(undecided, 1), true);
  assert.equal(undecided.asked, 1);
  const refused = mac(2);
  assert.equal(await waitForAnswer(refused, 1), false);
  assert.equal(refused.asked, 0);
  assert.equal(await waitForAnswer(mac(0, 0), 1, 5), false);
});
