// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";

import { newWord } from "../harness/one";
import type { One } from "../harness/one";
import { area, expect, test } from "../harness/test";

async function openFile(one: One, page: Page, name: string) {
  await one.button("Your files").click();
  const sheet = page.getByRole("dialog", { name: "Your files" });
  await sheet.getByRole("tab", { name }).click();
  return { sheet, text: sheet.getByRole("textbox", { name }), save: sheet.getByRole("button", { name: "Save" }) };
}

area("no", () => {
  test("a personal file is saved and still there afterwards", async ({ one, page, metric }) => {
    const words = `I live in Oslo. ${newWord()}`;
    const { sheet, text, save } = await openFile(one, page, "Identity");
    await text.fill(words);
    const started = Date.now();
    await save.click();
    await expect(sheet.getByText("Saved.")).toBeVisible();
    metric("Save a file", Date.now() - started, "ms");
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    const again = await openFile(one, page, "Identity");
    await expect(again.text).toHaveValue(words);
    await page.keyboard.press("Escape");
  });

  test("a card number is refused", async ({ one, page }) => {
    const { sheet, text, save } = await openFile(one, page, "Memory");
    await text.fill("My card is 4111 1111 1111 1111");
    await save.click();
    await expect(sheet.getByText("This looks like a password, key or card number.")).toBeVisible();
    await page.keyboard.press("Escape");
    const files = await one.call("agent", "listFiles");
    expect(files.map((file) => file.text).join()).not.toContain("4111");
  });
});
