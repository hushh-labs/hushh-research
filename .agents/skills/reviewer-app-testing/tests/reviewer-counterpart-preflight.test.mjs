import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { loadReviewerCounterpart, prepareReviewerRehearsal } from "../scripts/reviewer-rehearsal-preflight.mjs";
import * as identityModule from "../../../../hushh-webapp/scripts/testing/reviewer-test-identity.mjs";

const UID = "REVIEWER_COUNTERPART_UID";
const PASS = "REVIEWER_COUNTERPART_VAULT_PASSPHRASE";
const load = (extra = {}) => loadReviewerCounterpart({
  identityModule, envFiles: [], primaryUid: "synthetic-owner", ...extra,
});
beforeEach(() => { delete process.env[UID]; delete process.env[PASS]; });

test("two-account runs refuse shared cloud values", async () => {
  await assert.rejects(
    prepareReviewerRehearsal({ appOrigin: "http://localhost:3000", counterpart: true, secretProject: "synthetic-project" }),
    /your own local accounts/,
  );
});

test("accepts a complete local pair and refuses half of one", () => {
  process.env[UID] = "synthetic-requester";
  assert.throws(() => load(), /both UID and passphrase/);
  process.env[PASS] = "synthetic-passphrase";
  assert.equal(load().reviewerUid, "synthetic-requester");
});

test("refuses the same account twice and a missing account", () => {
  assert.throws(() => load(), /missing reviewer counterpart/);
  process.env[UID] = "synthetic-owner";
  process.env[PASS] = "synthetic-passphrase";
  assert.throws(() => load(), /must be different/);
});
