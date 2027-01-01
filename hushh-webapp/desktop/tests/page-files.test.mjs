// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { pageFile } from "../src/main/page-files.ts";
import { isSafeToOpenOutside } from "../src/main/security-policy.mjs";

const root = path.resolve("/app/pages");
const at = (address) => pageFile(root, `hussh-app://one.local${address}`);

test("addresses open the matching file of the static export", () => {
  assert.equal(at("/"), path.join(root, "index.html"));
  assert.equal(at("/one/kai/?tab=1#top"), path.join(root, "one/kai/index.html"));
  assert.equal(at("/one/kai"), path.join(root, "one/kai/index.html"));
  assert.equal(at("/_next/static/a%20b.js"), path.join(root, "_next/static/a b.js"));
});

test("no address reaches a file outside the export", () => {
  for (const address of [
    "/..%2f..%2fsecret.txt",
    "/..%5c..%5csecret.txt",
    "/a%00.html",
    "/%E0%A4%A",
  ]) {
    assert.equal(at(address), null, address);
  }
});

test("only web and mail addresses open outside the app", () => {
  assert.ok(isSafeToOpenOutside("https://hussh.ai"));
  assert.ok(isSafeToOpenOutside("mailto:support@hussh.ai"));
  for (const address of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://a:b@hussh.ai",
    "smb://x",
    "",
  ]) {
    assert.equal(isSafeToOpenOutside(address), false, address);
  }
});
