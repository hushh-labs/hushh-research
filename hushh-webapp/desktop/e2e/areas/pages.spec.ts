// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { area, expect, test } from "../harness/test";

area("no", () => {
  test("every page in the sidebar opens, and the vault stays open", async ({ one, page, metric }) => {
    const pages = page.getByRole("navigation", { name: "Pages" });
    const titles = { Dashboard: /^(Dashboard|Agents)/, Connect: /^Connect/, Feed: /^Feed/ };
    for (const [name, title] of Object.entries(titles)) {
      const started = Date.now();
      await pages.getByRole("button", { name }).click();
      await page.getByRole("heading", { name: title }).first().waitFor();
      metric("Switch pages", Date.now() - started, "ms");
    }
    expect(await one.call("vault", "status")).toBe("unlocked");
    await pages.getByRole("button", { name: "One", exact: true }).click();
    await expect(one.composer).toBeVisible();
  });

  test("a narrow window has everything behind the menu button", async ({ one, page }) => {
    await page.setViewportSize({ width: 390, height: 780 });
    try {
      await one.button("Menu").click();
      const menu = page.getByRole("dialog", { name: "Menu" });
      await menu.getByTestId("local-sidebar-profile-trigger").click();
      await expect(menu.getByRole("menuitem", { name: "Tasks" })).toBeVisible();
      await menu.getByRole("button", { name: "New chat" }).click();
      await expect(menu).toBeHidden();
      await expect(one.composer).toBeInViewport();
      const tooWide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      expect(tooWide).toBe(false);
    } finally {
      const session = await page.context().newCDPSession(page);
      await session.send("Emulation.clearDeviceMetricsOverride");
    }
  });
});
