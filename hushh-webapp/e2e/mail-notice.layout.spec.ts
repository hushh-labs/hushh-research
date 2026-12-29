// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { expect, test } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { mailTab } from "./fixtures/mail-places";
import { awaitProductFont } from "./fixtures/product-font";

/** Mail sits close to its tabs without reserving space for a notification prompt. */

let script: string;
let css: string;
let disposeFixture: (() => void) | undefined;

test.beforeAll(async () => {
  const fixture = await buildMailWorkspaceFixture();
  script = fixture.script;
  css = fixture.css;
  disposeFixture = fixture.dispose;
});

test.afterAll(() => disposeFixture?.());

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`Mail has no notification prompt or reserved gap at ${width}px ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("http://localhost/fixture.js", (route) => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
    await page.route("http://localhost/mail-notice", (route) => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="${theme}" data-workspace="overview"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-notice");
    await expect(mailTab(page, "Inbox")).toBeAttached();
    await awaitProductFont(page);
    const notice = page.getByTestId("feed-push-prompt");
    await expect(notice).toHaveCount(0);

    const measure = () => page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
      const shell = box(".app-page-shell")!;
      const spacer = box('[data-app-shell-top-spacer="true"]')!;
      return { shell: shell.top, spacer: spacer.bottom, scrolls: document.documentElement.scrollWidth > innerWidth };
    });
    const shown = await measure();
    expect(shown.shell).toBeLessThan(shown.spacer);
    expect(shown.scrolls).toBe(false);
    await info.attach("geometry", { body: JSON.stringify(shown), contentType: "application/json" });
    await page.screenshot({ path: info.outputPath(`mail-notice-${width}-${theme}.png`), animations: "disabled" });

    expect(errors).toEqual([]);
  });
}
