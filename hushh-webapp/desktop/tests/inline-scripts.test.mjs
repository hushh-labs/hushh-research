// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { inlineScriptHashes } from "../src/main/inline-scripts.ts";
import { buildDesktopCsp } from "../src/main/security-policy.mjs";

test("only the inline scripts of the served page are allowed", () => {
  const html = `<script>go()</script><script src="/a.js"></script><script id="x">stop()</script><script>go()</script>`;
  const hash = (script) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
  const scriptHashes = inlineScriptHashes(html);
  assert.deepEqual(scriptHashes, [hash("go()"), hash("stop()")]);

  const queued = '(self.__next_s=self.__next_s||[]).push([0,{"children":"a\\u003cb","id":"x"}])';
  assert.deepEqual(inlineScriptHashes(`<script>${queued}</script>`), [hash(queued), hash("a<b")]);

  const withFile = '(self.__next_s=self.__next_s||[]).push([0,{"src":"/a.js"}])';
  assert.deepEqual(inlineScriptHashes(`<script>${withFile}</script>`), [hash(withFile)]);

  const csp = buildDesktopCsp({ scriptHashes });
  const scripts = csp.split("; ").find((rule) => rule.startsWith("script-src "));
  assert.ok(scripts.endsWith(` ${scriptHashes.join(" ")}`));
  assert.doesNotMatch(scripts, /unsafe/);
  assert.throws(() => buildDesktopCsp({ scriptHashes: ["'unsafe-inline'"] }));
});
