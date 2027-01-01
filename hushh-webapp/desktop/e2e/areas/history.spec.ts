// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";

import { newWord } from "../harness/one";
import type { One } from "../harness/one";
import { ANSWERS, area, expect, test } from "../harness/test";

const list = (page: Page) => page.getByRole("list", { name: /conversation/i });

/** A chat with a word nothing else has, so repeated runs don't find each other's. */
async function chatAbout(one: One, animal: string) {
  const word = `${animal}${newWord()}`;
  await one.newChat();
  await one.ask(`Tell me about ${word}`);
  return { word, title: `Tell me about ${word}` };
}

area("no", () => {
  test("search finds a chat by its words and opens it", ANSWERS, async ({ one, page, metric }) => {
    const { word } = await chatAbout(one, "heron");
    await one.newChat();
    const search = page.getByRole("searchbox", { name: "Search chats" });
    const started = Date.now();
    await search.fill(word);
    const found = page.getByLabel("Chat search results").getByRole("button", { name: new RegExp(word) });
    await found.first().waitFor();
    metric("Search result", Date.now() - started, "ms");
    await found.first().click();
    await expect(page.locator("[data-message-role=user]")).toContainText(word);
    await search.fill("");
  });

  test("a chat opens from the list", ANSWERS, async ({ one, page, metric }) => {
    const { word, title } = await chatAbout(one, "otter");
    await one.newChat();
    const started = Date.now();
    await list(page).getByText(title).click();
    await expect(page.locator("[data-message-role=user]")).toContainText(word);
    metric("Open a chat", Date.now() - started, "ms");
  });

  test("a chat can be renamed and deleted", ANSWERS, async ({ one, page }) => {
    const { word, title } = await chatAbout(one, "badger");
    await one.button(`Open actions for ${title}`).click();
    await page.getByRole("menuitem", { name: "Rename" }).click();
    await page.getByRole("textbox", { name: "Rename chat" }).fill(`Renamed ${word}`);
    await one.button("Save chat name").click();
    await expect(list(page).getByText(`Renamed ${word}`)).toBeVisible();

    await one.button(`Open actions for Renamed ${word}`).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await expect(list(page).getByText(`Renamed ${word}`)).toBeHidden();
    const chats = await one.call("agent", "listChats");
    expect(chats.filter((chat) => chat.title.includes(word))).toEqual([]);
  });
});
