// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";

import { load } from "./load.mjs";

const { isBankReturn, isLinkToken, linkPageAddress, readResult } = await load("bank/link-page.ts");

test("only a Plaid link token opens the bank window", () => {
  assert.ok(isLinkToken("link-sandbox-33792986-2b9c-4b80-b1f2-518caaac6183"));
  for (const other of ["access-sandbox-33792986", "link-sandbox-a b", "", null, 5])
    assert.equal(isLinkToken(other), false);
});

test("the bank window ends only at its own address", () => {
  const result = { publicToken: "public-sandbox-1", metadata: { institution: { name: "A&B #1" } } };
  const end = `hussh-app://bank.local/done#${encodeURIComponent(JSON.stringify(result))}`;
  assert.deepEqual(readResult(end), result);
  assert.equal(readResult(end.replace("hussh-app://bank.local", "https://bank.example")), null);
  assert.equal(readResult("hussh-app://bank.local/done#%7B").error.code, "LINK_FAILED");
});

test("a bank's sign-in comes back to the same Plaid connection", () => {
  const back = "https://one.hussh.ai/one/finance/plaid/oauth/return?oauth_state_id=abc";
  assert.ok(isBankReturn(back));
  assert.equal(isBankReturn("https://one.hussh.ai/one/finance/plaid/oauth/return"), false);
  assert.equal(isBankReturn("https://bank.example/sign-in?oauth_state_id=abc"), false);
  const address = new URL(linkPageAddress("link-sandbox-12345678", back));
  assert.equal(address.searchParams.get("back"), back);
});
