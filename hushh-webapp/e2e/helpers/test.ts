// SPDX-FileCopyrightText: 2026 Hussh
// SPDX-License-Identifier: Apache-2.0
import { test as base } from "@playwright/test";

import { PAGE_MARKS_SCRIPT } from "../../lib/ui/page-marks";

export * from "@playwright/test";

/** Fixtures that load the app's styles also need the page marks its <head> writes. */
export const test = base.extend({
  context: async ({ context }, provide) => {
    await context.addInitScript(PAGE_MARKS_SCRIPT);
    await provide(context);
  },
});
