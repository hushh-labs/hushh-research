// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** The whole app, also outside the page. Left out with --online, because then other tests may ask. */

import { askedFor } from "../harness/app";
import { area, expect, test } from "../harness/test";

area("no", () => {
  test("the app asked the internet for nothing", { tag: "@offline" }, async ({ one }) => {
    await expect(one.composer).toBeVisible();
    expect(askedFor()).toEqual([]);
  });
});
