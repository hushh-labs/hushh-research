// @vitest-environment node
import { expect, it } from "vitest";
import { builtinEnvironments } from "vitest/environments";

import { writeEncryptedOwnerUiRecord } from "@/lib/storage/encrypted-owner-ui-cache";

it("finishes a waiting save quietly after the page is torn down", async () => {
  const page = await builtinEnvironments.jsdom.setup(globalThis, {});
  let idle = () => {};
  window.requestIdleCallback = (run) => {
    idle = () => run({ didTimeout: false, timeRemaining: () => 0 });
    return 1;
  };
  let built = false;
  const save = writeEncryptedOwnerUiRecord({
    ownerId: "owner",
    vaultKey: "ab".repeat(32),
    namespace: "teardown",
    buildValue: () => {
      built = true;
      return null;
    },
  });
  await page.teardown(globalThis);
  expect(typeof window).toBe("undefined");
  expect(idle).not.toThrow();
  await save;
  expect(built).toBe(true);
});
