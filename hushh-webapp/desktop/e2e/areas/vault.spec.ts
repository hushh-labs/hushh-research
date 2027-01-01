// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { PASSWORD } from "../harness/one";
import { area, expect, test } from "../harness/test";

area("no", () => {
  test("locking hides everything, and only the password opens it again", async ({ one, page, metric }) => {
    await one.call("agent", "saveFile", "identity.md", "Ada, in Oslo", await versionOf(one, "identity.md"));
    const locking = Date.now();
    await one.button("Lock").click();
    const password = page.getByLabel("Password", { exact: true });
    await password.waitFor();
    metric("Lock", Date.now() - locking, "ms");
    await expect(one.composer).toBeHidden();
    await expect(one.call("agent", "listFiles")).rejects.toThrow("VAULT_LOCKED");

    await password.fill("not the password");
    await one.button("Unlock").click();
    await expect(page.getByText("That password doesn't open this vault.")).toBeVisible();

    await password.fill(PASSWORD);
    const unlocking = Date.now();
    await one.button("Unlock").click();
    await one.composer.waitFor();
    metric("Unlock", Date.now() - unlocking, "ms");
    expect(await textOf(one, "identity.md")).toBe("Ada, in Oslo");
  });

  test("a wrong recovery key opens nothing", async ({ one, page }) => {
    await one.button("Lock").click();
    await one.button("I forgot my password").click();
    await page.getByLabel("Recovery key").fill("HRK-0000-0000-0000-0000");
    await page.getByLabel("New password").fill("another password");
    await page.getByLabel("Repeat the password").fill("another password");
    await one.button("Set new password").click();
    await expect(page.getByText("That recovery key doesn't fit this vault.")).toBeVisible();
    await one.button("Use my password").click();
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await one.button("Unlock").click();
    await expect(one.composer).toBeVisible();
  });
});

type Chat = import("../harness/one").One;
const fileOf = async (one: Chat, name: string) =>
  (await one.call("agent", "listFiles")).find((file) => file.name === name)!;
const versionOf = async (one: Chat, name: string) => (await fileOf(one, name)).version;
const textOf = async (one: Chat, name: string) => (await fileOf(one, name)).text;
