// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";

import { mayLeaveWithoutAccount } from "../src/main/security-policy.mjs";
import { load } from "./load.mjs";

const { acceptReturn, readExpectedReturn, ruleFromSignIn } = await load("account/return-rules.ts");
const GOOGLE =
  "https://accounts.google.com/o/oauth2/v2/auth?state=abc&redirect_uri=" +
  encodeURIComponent("https://one.example/one/profile/google/oauth/return/");

test("a Google sign-in comes back to One's own page, with its own state, once", () => {
  const rule = ruleFromSignIn(GOOGLE);
  assert.deepEqual(rule, { back: "/one/profile/google/oauth/return", match: { state: "abc" } });
  const back = "/one/profile/google/oauth/return?state=abc&code=1";
  assert.equal(acceptReturn(rule, back), back);
  for (const wrong of [
    "/one/profile/google/oauth/return?state=other&code=1",
    "/one/profile/google/oauth/return?state=abc&state=abc",
    "/one/feed?state=abc",
    "https://evil.example/one/profile/google/oauth/return?state=abc",
    "//evil.example/one/profile/google/oauth/return?state=abc",
  ])
    assert.equal(acceptReturn(rule, wrong), null, wrong);
});

test("an address that returns to another site, or has no state, is not waited for", () => {
  assert.equal(ruleFromSignIn(GOOGLE.replace("one.example", "evil.example")), null);
  assert.equal(ruleFromSignIn(GOOGLE.replace("state=abc", "x=1")), null);
  assert.equal(ruleFromSignIn("not an address"), null);
});

test("a page can name a return only for known providers and paths of One", () => {
  const right = { to: "https://checkout.stripe.com/x", back: "/one/feed", match: { id: "1" } };
  assert.ok(readExpectedReturn(right));
  assert.equal(readExpectedReturn({ ...right, to: "https://evil.example/" }), null);
  assert.equal(readExpectedReturn({ ...right, back: "//evil.example" }), null);
  assert.equal(readExpectedReturn({ ...right, match: {} }), null);
});

test("without an account a page reaches only the sign-in service", () => {
  assert.equal(mayLeaveWithoutAccount("https://securetoken.googleapis.com/v1/token"), true);
  assert.equal(mayLeaveWithoutAccount("https://securetoken.googleapis.com.evil.example/"), false);
  assert.equal(mayLeaveWithoutAccount("https://one.hussh.ai/api/x"), false);
});
