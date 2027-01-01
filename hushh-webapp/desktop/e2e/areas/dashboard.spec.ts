// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";

import { area, expect, test } from "../harness/test";

const open = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Pages" }).getByRole("button", { name }).click();

area("no", () => {
  test("the sidebar closes, and stays closed on every page", async ({ one, page }) => {
    await one.button("Close sidebar").click();
    await expect(page.getByRole("navigation", { name: "Pages" })).not.toBeInViewport();
    await page.keyboard.press("ControlOrMeta+b");
    await open(page, "Feed");
    await page.keyboard.press("ControlOrMeta+b");
    await expect(one.button("Open sidebar")).toBeVisible();
    await one.button("Open sidebar").click();
    await expect(page.getByRole("navigation", { name: "Pages" })).toBeVisible();
  });

  test("the Dashboard counts what is here and explains the rest", async ({ one, page }) => {
    await open(page, "Dashboard");
    await expect(page.getByRole("link", { name: "Open Memory" })).toContainText(/\d+ ?saved/);
    await page.getByRole("link", { name: "Open Mail" }).click();
    await expect(page.getByRole("heading", { name: "Mail" })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("heading", { name: /^Agents/ })).toBeVisible();
    await page.getByRole("link", { name: "Open Memory" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    expect(await one.call("vault", "status")).toBe("unlocked");
  });
});
