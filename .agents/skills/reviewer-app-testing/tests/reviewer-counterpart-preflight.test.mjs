import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { loadReviewerCounterpart } from "../scripts/reviewer-rehearsal-preflight.mjs";
import * as identityModule from "../../../../hushh-webapp/scripts/testing/reviewer-test-identity.mjs";

const UID = "REVIEWER_COUNTERPART_UID";
const PASS = "REVIEWER_COUNTERPART_VAULT_PASSPHRASE";
const load = (extra = {}) => loadReviewerCounterpart({
  identityModule, envFiles: [], primaryUid: "synthetic-owner", ...extra,
});
beforeEach(() => { delete process.env[UID]; delete process.env[PASS]; });

test("reads the second account from the selected project", () => {
  const asked = [];
  const result = load({ secretProject: "synthetic-project", readSecret: (project, name) => {
    asked.push(`${project}/${name}`);
    return name === UID ? "synthetic-requester" : "synthetic-passphrase";
  } });
  assert.equal(result.reviewerUid, "synthetic-requester");
  assert.deepEqual(asked, [`synthetic-project/${UID}`, `synthetic-project/${PASS}`]);
});

test("never mixes half of one account with another source", () => {
  process.env[UID] = "synthetic-requester";
  assert.throws(() => load({ secretProject: "synthetic-project", readSecret: () => assert.fail("read a secret") }), /both UID and passphrase/);
});

test("refuses the same account twice and a missing account", () => {
  assert.throws(() => load(), /missing reviewer counterpart/);
  process.env[UID] = "synthetic-owner";
  process.env[PASS] = "synthetic-passphrase";
  assert.throws(() => load(), /must be different/);
});
