// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hushh
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateDeadCode } from "./verify-dead-code.mjs";

const ORPHAN = { "components/orphan-widget.tsx": "export function OrphanWidget() { return null; }" };

for (const { name, files, allowlist = [], newDeadFiles = [], staleAllowlist = [] } of [
  {
    name: "rejects a newly added unreferenced component",
    files: {
      ...ORPHAN,
      "app/page.tsx": `import { LiveCard } from "@/components/live-card"; export default LiveCard;`,
      "components/live-card.tsx": "export function LiveCard() { return null; }",
    },
    newDeadFiles: ["components/orphan-widget.tsx"],
  },
  {
    name: "flags stale allowlist entries once a dead file is removed or wired",
    files: {
      "app/page.tsx": `import { WiredHelper } from "@/lib/wired-helper"; export default WiredHelper;`,
      "lib/wired-helper.ts": "export const WiredHelper = () => null;",
    },
    allowlist: ["lib/wired-helper.ts", "components/already-deleted.tsx"],
    staleAllowlist: ["components/already-deleted.tsx", "lib/wired-helper.ts"],
  },
  {
    name: "a file named only in another allowlist is still dead",
    files: {
      ...ORPHAN,
      "scripts/design/motion-token-allowlist.json": `{"rule":{"components/orphan-widget.tsx":1}}`,
    },
    newDeadFiles: ["components/orphan-widget.tsx"],
  },
]) {
  test(name, (t) => {
    const webRoot = fs.mkdtempSync(path.join(os.tmpdir(), "verify-dead-code-"));
    t.after(() => fs.rmSync(webRoot, { recursive: true }));
    const allowlistPath = path.join(webRoot, "allowlist.json");
    const written = { ...files, "allowlist.json": JSON.stringify({ files: allowlist }) };
    for (const [file, content] of Object.entries(written)) {
      fs.mkdirSync(path.dirname(path.join(webRoot, file)), { recursive: true });
      fs.writeFileSync(path.join(webRoot, file), content);
    }
    assert.deepEqual(evaluateDeadCode({ webRoot, allowlistPath, extraDirs: [] }), {
      newDeadFiles,
      staleAllowlist,
    });
  });
}
