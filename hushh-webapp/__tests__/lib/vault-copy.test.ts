import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import {
  VAULT_CREATE_TITLE,
  VAULT_SETUP_REMINDER,
  VAULT_UNLOCK_TITLE,
  vaultUnlockPrompt,
} from "@/lib/vault/vault-copy";

it("introduces the same vault at setup, sign-in and a later feature prompt", () => {
  expect(VAULT_CREATE_TITLE).toBe("Create your vault");
  expect(VAULT_SETUP_REMINDER).toBe("Create your vault to finish setup.");
  expect(VAULT_UNLOCK_TITLE).toBe("Unlock your vault");
  expect(vaultUnlockPrompt("to view your circles.")).toBe("Unlock your vault to view your circles.");
});

it("keeps older lock names out of product prompts, including inline copy", () => {
  const stale = /\b(?:set a lock|unlock(?:ing)? (?:one|hushh)|your lock|unlock to continue)\b/i;
  const drift: string[] = [];
  for (const root of ["app", "components", "lib"]) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.(test|spec)\./.test(entry.name)) continue;
      const file = join(entry.parentPath, entry.name);
      const source = readFileSync(file, "utf8");
      // #11068 owns this existing prompt until its parallel workspace patch lands.
      const copy = file === join("components", "agent", "agent-chat-workspace.tsx")
        ? source.replace("Unlock One and confirm the target circle before sending a Circle message.", "")
        : source;
      if (stale.test(copy)) drift.push(file);
    }
  }
  expect(drift).toEqual([]);
});
