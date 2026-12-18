// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hushh
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateDeadCode } from "./verify-dead-code.mjs";

function makeTempFixture(files, allowlistFiles = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-dead-code-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  const allowlistPath = path.join(dir, "allowlist.json");
  fs.writeFileSync(allowlistPath, JSON.stringify({ files: allowlistFiles }), "utf8");
  return { dir, allowlistPath };
}

test("rejects a newly added unreferenced component", () => {
  const { dir, allowlistPath } = makeTempFixture({
    "app/page.tsx": `import { LiveCard } from "@/components/live-card"; export default () => <LiveCard />;`,
    "components/live-card.tsx": `export function LiveCard() { return null; }`,
    "components/orphan-widget.tsx": `export function OrphanWidget() { return null; }`,
  });
  try {
    const res = evaluateDeadCode({ webRoot: dir, allowlistPath, extraDirs: [] });
    assert.deepEqual(res.newDeadFiles, ["components/orphan-widget.tsx"]);
    assert.deepEqual(res.staleAllowlist, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("flags stale allowlist entries once a dead file is removed or wired", () => {
  const { dir, allowlistPath } = makeTempFixture(
    {
      "app/page.tsx": `import { WiredHelper } from "@/lib/wired-helper"; export default WiredHelper;`,
      "lib/wired-helper.ts": `export const WiredHelper = () => null;`,
    },
    ["lib/wired-helper.ts", "components/already-deleted.tsx"]
  );
  try {
    const res = evaluateDeadCode({ webRoot: dir, allowlistPath, extraDirs: [] });
    assert.deepEqual(res.newDeadFiles, []);
    assert.deepEqual(res.staleAllowlist, ["components/already-deleted.tsx", "lib/wired-helper.ts"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file named only in another allowlist is still dead", () => {
  const { dir, allowlistPath } = makeTempFixture({
    "components/orphan-widget.tsx": `export function OrphanWidget() { return null; }`,
    "scripts/design/motion-token-allowlist.json": `{"rule":{"components/orphan-widget.tsx":1}}`,
  });
  try {
    const res = evaluateDeadCode({ webRoot: dir, allowlistPath, extraDirs: [] });
    assert.deepEqual(res.newDeadFiles, ["components/orphan-widget.tsx"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
