// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Quits the app and opens it again. The only area that opens it a second time. */

import { closeApp, connect, openApp } from "../harness/app";
import { newWord, One, PASSWORD } from "../harness/one";
import { reportStart } from "../harness/start";
import { area, expect, test } from "../harness/test";

area("no", () => {
  test("everything is still there after quitting, and locked", async ({ one, metric }) => {
    const words = `Kept ${newWord()}`;
    const [, , , style] = await one.call("agent", "listFiles");
    await one.call("agent", "saveFile", "style.md", words, style.version);

    const quitting = Date.now();
    await closeApp();
    metric("Quit", Date.now() - quitting, "ms");
    await openApp();
    const { browser, page } = await connect();
    const password = page.getByLabel("Password", { exact: true });
    await password.waitFor();
    await reportStart(page, metric, "Later start");

    const again = new One(page);
    await expect(again.call("agent", "listFiles")).rejects.toThrow("VAULT_LOCKED");
    await password.fill(PASSWORD);
    await password.press("Enter");
    await expect(again.composer).toBeVisible();
    expect((await again.call("agent", "listFiles"))[3].text).toBe(words);
    await browser.close();
  });
});
