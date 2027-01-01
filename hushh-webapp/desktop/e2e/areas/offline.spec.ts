// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** The whole app, also outside the page. Left out with --online, because then other tests may ask. */

import { askedFor } from "../harness/app";
import { area, expect, test } from "../harness/test";

area("no", () => {
  test("the app asked the internet for nothing", { tag: "@offline" }, async ({ one }) => {
    // Known: Chromium gets its spelling dictionary from Google. The Mac has its own. Remove this line with the fix.
    test.fail(process.platform !== "darwin", "The spelling dictionary comes from redirector.gvt1.com.");
    await expect(one.composer).toBeVisible();
    expect(askedFor()).toEqual([]);
  });
});
