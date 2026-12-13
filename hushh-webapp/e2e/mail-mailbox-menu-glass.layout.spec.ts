import { expect, type Page, test } from "@playwright/test";

import { awaitProductFont } from "./fixtures/product-font";
import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";

test.use({ timezoneId: "Asia/Kolkata", locale: "en-IN" });

let script: string;
let css: string;
let disposeFixture: (() => void) | undefined;

test.beforeAll(async () => {
  const fixture = await buildMailWorkspaceFixture(false, { entry: "e2e/fixtures/mail-mailbox-menu.tsx" });
  script = fixture.script;
  css = fixture.css;
  disposeFixture = fixture.dispose;
});

test.afterAll(() => disposeFixture?.());

/** Any computed CSS colour (oklch, color(), rgb) as red, green, blue and alpha, read through a canvas. */
async function rgba(page: Page, value: string): Promise<[number, number, number, number]> {
  return page.evaluate((color) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
    return [red, green, blue, alpha / 255] as [number, number, number, number];
  }, value);
}

for (const theme of ["light", "dark"] as const) {
  for (const width of [393, 1024]) {
    test(`The mailbox menu is clear glass and keeps its words readable on hover, ${theme} at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width >= 768 ? 1000 : 852 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.route("http://localhost/fixture.js", (route) => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
      await page.route("http://localhost/mail-workspace", (route) => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="${theme}" ><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
      }));
      await page.goto("http://localhost/mail-workspace");
      await expect(page.getByTestId("mail-account-chip")).toBeVisible();
      await awaitProductFont(page);

      await page.getByTestId("mail-account-chip").click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();

      // Glass: the page behind shows through a heavy blur, and the veil itself is translucent.
      const surface = await menu.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          blur: style.backdropFilter || (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || "",
          background: style.backgroundColor,
          image: style.backgroundImage,
        };
      });
      expect(surface.blur).toContain("blur(");
      // The veil is a gradient of clear white over a faint tint: neither layer is opaque.
      const layers = surface.image.match(/(?:rgba?|color)\([^)]*\)/g) ?? [];
      expect(layers.length).toBeGreaterThan(0);
      for (const layer of layers) expect((await rgba(page, layer))[3]).toBeLessThan(0.8);
      expect((await rgba(page, surface.background))[3]).toBeLessThan(0.6);

      // Hover: the row lights up as a lighter pill and its words keep their colour. They never go white
      // on the light veil (the base menu item turns its words to the accent foreground on focus).
      const rows = menu.getByRole("menuitemradio");
      // A row that is not the chosen one: the chosen row has its own blue state.
      const target = rows.nth(1);
      const idle = await target.evaluate((element) => getComputedStyle(element).color);
      await target.hover();
      await expect(target).toHaveAttribute("data-highlighted", "");
      // The pill fades in over 120 ms: wait for it to be there, then measure.
      await expect.poll(async () => {
        const background = await target.evaluate((element) => getComputedStyle(element).backgroundColor);
        return (await rgba(page, background))[3];
      }).toBeGreaterThan(theme === "light" ? 0.25 : 0.08);
      const lit = await target.evaluate((element) => {
        const style = getComputedStyle(element);
        const word = element.querySelector<HTMLElement>("[class*=accountEmail]");
        return { color: style.color, word: word ? getComputedStyle(word).color : style.color, background: style.backgroundColor };
      });
      expect(lit.color).toBe(idle);
      expect(lit.word).toBe(idle);
      if (theme === "light") {
        const [red, green, blue] = await rgba(page, lit.word);
        // Dark words on a light menu: nothing close to white.
        expect(Math.max(red, green, blue)).toBeLessThan(120);
      }
      // The highlighted row is a translucent pill, not a solid grey slab.
      expect((await rgba(page, lit.background))[3]).toBeLessThan(0.7);

      await page.screenshot({ path: testInfo.outputPath(`mailbox-menu-${theme}-${width}.png`) });
    });
  }
}
