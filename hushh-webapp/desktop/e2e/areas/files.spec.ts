// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";

import { newWord } from "../harness/one";
import type { One } from "../harness/one";
import { ANSWERS, area, expect, test } from "../harness/test";

async function openFiles(one: One, page: Page, tab: "Files" | "About you") {
  await one.button("Your files").click();
  await page.getByRole("heading", { name: "Files" }).first().waitFor();
  await page.getByRole("tab", { name: tab, exact: true }).click();
}

async function openFile(one: One, page: Page, name: string) {
  await openFiles(one, page, "About you");
  await page.getByRole("tab", { name, exact: true }).click();
  return { text: page.getByRole("textbox", { name }), save: one.button("Save") };
}

area("no", () => {
  test("a personal file is saved and still there afterwards", async ({ one, page, metric }) => {
    const words = `I live in Oslo. ${newWord()}`;
    const { text, save } = await openFile(one, page, "Identity");
    await text.fill(words);
    const started = Date.now();
    await save.click();
    await expect(page.getByText("Saved.")).toBeVisible();
    metric("Save a file", Date.now() - started, "ms");
    await one.newChat();
    const again = await openFile(one, page, "Identity");
    await expect(again.text).toHaveValue(words);
  });

  test("a card number is refused", async ({ one, page }) => {
    const { text, save } = await openFile(one, page, "Memory");
    await text.fill("My card is 4111 1111 1111 1111");
    await save.click();
    await expect(page.getByText("This looks like a password, key or card number.")).toBeVisible();
    const files = await one.call("agent", "listFiles");
    expect(files.map((file) => file.text).join()).not.toContain("4111");
  });

  test("a file goes into a folder, is found by its words, and One answers about it", ANSWERS, async ({ one, page, metric }) => {
    const folder = `Lease ${Date.now()}`;
    await openFiles(one, page, "Files");
    await one.button("Files options").click();
    await page.getByRole("menuitem", { name: "New folder" }).click();
    await page.getByRole("textbox", { name: "Name" }).fill(folder);
    await page.keyboard.press("Enter");
    await one.button(folder).click();

    const started = Date.now();
    await page.getByLabel("Choose files").setInputFiles({
      name: "lease.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("The deposit is due in March. The code word is heron."),
    });
    await expect(one.button("lease.txt")).toBeVisible();
    metric("Add a file", Date.now() - started, "ms");

    const searching = Date.now();
    await page.getByRole("textbox", { name: "Search files" }).fill("heron");
    await expect(page.getByText("The code word is heron.")).toBeVisible();
    metric("Search the files", Date.now() - searching, "ms");

    await one.button("Actions for lease.txt").click();
    await page.getByRole("menuitem", { name: "Ask One" }).click();
    await one.ask("What is the code word in this file?");
    await expect(one.lastReply).toContainText(/heron/i);
  });
});
