import { expect, test } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

// The Overview banner never changes size, also for longer words. The other tabs have one plain line.
let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => { fixture = await buildMailWorkspaceFixture(false, { entry: "e2e/fixtures/mail-hero.tsx", module: true }); });
test.afterAll(() => fixture?.dispose());

for (const width of [320, 360, 390, 768, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`the Mail banner is one size at ${width}px (${theme})`, async ({ page }, info) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.setViewportSize({ width, height: 1400 });
      await page.route("http://localhost/fixture.js", (route) => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script }));
      await page.route("http://localhost/hero", (route) => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="${theme}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixture.css}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`,
      }));
      await page.goto("http://localhost/hero");
      await awaitProductFont(page);
      const heroes = page.locator("[data-mail-hero]");
      await expect(heroes).toHaveCount(4);
      const measured = await heroes.evaluateAll((elements) => elements.map((element) => {
        const hero = element.getBoundingClientRect();
        const art = element.querySelector(":scope > svg")!.getBoundingClientRect();
        const parts = [...element.querySelectorAll("h2, button, p")].map((part) => part.getBoundingClientRect());
        return {
          size: [hero.width, hero.height, art.width, art.height].map((value) => Math.round(value * 10) / 10).join(" "),
          inside: parts.every((part) => part.top >= hero.top - 0.5 && part.bottom <= hero.bottom + 0.5 && part.right <= hero.right + 0.5),
          apart: parts.every((part, index) => parts.slice(index + 1).every((other) =>
            part.right <= other.left + 0.5 || other.right <= part.left + 0.5 || part.bottom <= other.top + 0.5 || other.bottom <= part.top + 0.5
            || (part.left >= other.left - 0.5 && part.right <= other.right + 0.5) || (other.left >= part.left - 0.5 && other.right <= part.right + 0.5 && other.top >= part.top - 0.5 && other.bottom <= part.bottom + 0.5))),
        };
      }));
      const lines = await page.locator("[data-mail-line]").evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
      expect(lines, "one line each").toHaveLength(3);
      if (width >= 390) expect(lines).toEqual([44, 44, 44]);
      await page.screenshot({ path: info.outputPath(`mail-hero-${width}-${theme}.png`), fullPage: true });
      expect([...new Set(measured.map((hero) => hero.size))], "one size for all words").toHaveLength(1);
      expect(measured.filter((hero) => !hero.inside), "nothing leaves the banner").toEqual([]);
      expect(measured.filter((hero) => !hero.apart), "nothing overlaps").toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      expect(errors).toEqual([]);
    });
  }
}
