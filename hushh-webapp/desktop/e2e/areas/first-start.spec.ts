// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** A new person: the first screens, the vault and its recovery key. Only the first run in a profile. */

import { openedApp } from "../harness/app";
import { One, PASSWORD } from "../harness/one";
import { area, expect, test } from "../harness/test";
import { reportStart } from "../harness/start";

area("no", () => {
  test("a new person gets from the welcome to the chat", async ({ page, metric }, { repeatEachIndex }) => {
    test.skip(repeatEachIndex > 0, "This profile isn't new any more.");
    const one = new One(page);
    const start = page.getByRole("link", { name: /Create your One/i }).or(page.getByRole("button", { name: /Create your One/i })).first();
    await start.waitFor();
    await reportStart(page, metric, "First start");

    await start.click();
    await one.button(/^Start Local/).click();
    await page.getByLabel("New password").fill("short");
    await page.getByLabel("Repeat the password").fill("short");
    await one.button("Create vault").click();
    await expect(page.getByText("Use at least 8 characters.")).toBeVisible();
    await page.getByLabel("New password").fill(PASSWORD);
    await page.getByLabel("Repeat the password").fill("something else");
    await one.button("Create vault").click();
    await expect(page.getByText("Passwords do not match.")).toBeVisible();
    await page.getByLabel("Repeat the password").fill(PASSWORD);
    await one.button("Create vault").click();

    await expect(page.locator("[data-vault-recovery-code]")).toHaveText(/HRK-/);
    await one.button("Copy Key").click();
    await one.button("I've Saved My Recovery Key").click();
    await expect(one.composer).toBeVisible();
    metric("From nothing to the chat", Date.now() - openedApp().openedAt, "ms");
  });
});
