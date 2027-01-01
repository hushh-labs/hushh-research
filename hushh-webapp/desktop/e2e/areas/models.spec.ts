// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { area, expect, test } from "../harness/test";

area("no", () => {
  test("the model button shows what fits this computer, and goes back to the chat", async ({ one, page, metric }) => {
    const { selectedId } = await one.call("models", "getStatus");
    const started = Date.now();
    await page.getByTestId("local-composer-model-switcher").click();
    await page.getByRole("heading", { name: "Choose a model" }).waitFor();
    metric("Open the models", Date.now() - started, "ms");
    await expect(page.getByText("Gemma 4 E4B")).toBeVisible();
    await one.button(/^(Keep using|Use) this model/).click();
    await expect(one.composer).toBeVisible();
    if (selectedId) expect((await one.call("models", "getStatus")).selectedId).toBe(selectedId);
  });

  test("a model that isn't in One's list is refused", async ({ one }) => {
    await expect(one.call("models", "select", "not-a-model")).rejects.toThrow();
    await expect(one.call("models", "download", "https://example.com/model.gguf")).rejects.toThrow();
  });
});
