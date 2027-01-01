// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";

import type { One } from "../harness/one";
import { ANSWERS, area, expect, test } from "../harness/test";

async function openTasks(one: One, page: Page) {
  await one.button("Tasks").click();
  return page.getByRole("dialog", { name: "Tasks" });
}

area("no", () => {
  test.beforeEach(async ({ one }) => {
    const { tasks } = await one.call("agent", "listPlans");
    for (const { id } of tasks) await one.call("agent", "removePlan", id);
  });

  test("a task from the chat is on the list, and can be ticked and removed", ANSWERS, async ({ one, page, metric }) => {
    await one.ask("Add a task to buy stamps.");
    const started = Date.now();
    const sheet = await openTasks(one, page);
    const task = sheet.getByRole("checkbox", { name: /buy stamps/i });
    await task.waitFor();
    metric("Open the tasks", Date.now() - started, "ms");
    await expect(task).not.toBeChecked();
    await task.click();
    await expect(sheet.getByText("Done")).toBeVisible();
    await expect(task).toBeChecked();
    await sheet.getByRole("button", { name: /^Remove .*buy stamps/i }).click();
    await one.button("Remove").click();
    await expect(sheet.getByText("Nothing here yet.")).toBeVisible();
    await page.keyboard.press("Escape");
  });

  test("Undo on the card takes the task back", ANSWERS, async ({ one }) => {
    await one.ask("Add a task to buy stamps.");
    expect((await one.call("agent", "listPlans")).tasks).toHaveLength(1);
    await one.lastReply.getByRole("button", { name: "Undo" }).click();
    await expect.poll(async () => (await one.call("agent", "listPlans")).tasks.length).toBe(0);
  });
});
