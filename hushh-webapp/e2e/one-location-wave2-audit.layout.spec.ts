import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { awaitProductFont, productFontStyle } from "./fixtures/product-font";

/**
 * Wave 2 Jhumma QA audit layout contracts (Map Manage CTA, Settings precision
 * & duration controls, destructive Delete confirmation, SMS Dial 112) measured
 * in real Chromium across mobile and desktop viewports in Light & Dark themes.
 *
 * Run with:
 *   CI=1 npx playwright test e2e/one-location-wave2-audit.layout.spec.ts --project=chromium
 */

const WIDTHS = [320, 360, 390, 430, 768, 1024, 1440] as const;
const THEMES = [false, true] as const;
const MIN_TOUCH_TARGET = 44;

async function buildFixture(dark: boolean): Promise<string> {
  const webappRoot = process.cwd();
  const { compile } = (await import(
    pathToFileURL(
      path.join(webappRoot, "node_modules/tailwindcss/dist/lib.mjs"),
    ).href
  )) as {
    compile: (
      css: string,
      opts: unknown,
    ) => Promise<{ build: (c: string[]) => string }>;
  };

  const compiler = await compile('@import "tailwindcss";', {
    base: path.join(webappRoot, "node_modules"),
    onDependency: () => {},
    loadStylesheet: async (id: string, base: string) => {
      const file =
        id === "tailwindcss"
          ? path.join(webappRoot, "node_modules/tailwindcss/index.css")
          : path.resolve(base, id);
      return {
        path: file,
        base: path.dirname(file),
        content: fs.readFileSync(file, "utf8"),
      };
    },
  });

  const classes = (
    "min-w-0 w-full max-w-[880px] mx-auto px-4 py-4 space-y-4 overflow-x-clip " +
    "rounded-2xl rounded-[16px] rounded-[12px] rounded-full px-3 py-2 p-4 pr-2 px-3.5 px-4 px-2.5 " +
    "flex inline-flex grid grid-cols-2 sm:grid-cols-4 items-center justify-center justify-between gap-1 gap-1.5 gap-2 gap-3 " +
    "min-h-[52px] min-h-11 h-9 w-9 shrink-0 flex-1 truncate text-left text-center text-xs text-sm text-[13px] font-medium font-semibold " +
    "border transition-colors"
  )
    .split(/\s+/)
    .filter(Boolean);

  const css = compiler.build(classes);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wave2-audit-layout-"));
  fs.writeFileSync(path.join(dir, "fixture.css"), css);
  fs.writeFileSync(
    path.join(dir, "fixture.html"),
    `<!doctype html><html class="${dark ? "dark" : ""}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>One Location Wave 2 Audit Layout</title>
<style>${productFontStyle()}
:root {
  --app-bg: ${dark ? "#111214" : "#f2f2f7"};
  --app-primary-surface: ${dark ? "#1c1c1e" : "#ffffff"};
  --app-secondary-surface: ${dark ? "#2c2c2e" : "#f2f2f7"};
  --app-label: ${dark ? "#f5f5f7" : "#1c1c1e"};
  --app-secondary-label: ${dark ? "#a1a1a6" : "#6e6e73"};
  --app-accent: #0a84ff;
  --app-accent-fg: #ffffff;
  --app-destructive: #ff3b30;
  --app-destructive-fg: #ffffff;
  --app-separator: ${dark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.12)"};
}
body { margin: 0; background: var(--app-bg); color: var(--app-label); font-family: "Plus Jakarta Sans", Arial, sans-serif; }
</style>
<link rel="stylesheet" href="fixture.css">
</head><body>
<main class="min-w-0 w-full max-w-[880px] mx-auto px-4 py-4 space-y-4 overflow-x-clip">
  <section data-testid="map-outgoing-row" class="rounded-2xl" style="background:var(--app-primary-surface)">
    <div class="flex min-h-[52px] items-center gap-1 pr-2">
      <button type="button" data-testid="map-share-summary" class="flex min-h-[52px] min-w-0 flex-1 items-center gap-3 rounded-2xl px-3 py-2 text-left">
        <span class="min-w-0 flex-1">
          <span class="block truncate text-sm font-medium">Location sharing with 3 people</span>
          <span class="block truncate text-xs" style="color:var(--app-secondary-label)">Ankit, Kushal and 1 other</span>
        </span>
      </button>
      <button type="button" data-testid="map-manage-btn" class="inline-flex min-h-11 shrink-0 items-center justify-center rounded-full px-3 text-xs font-semibold" style="color:var(--app-accent)">Manage</button>
    </div>
  </section>

  <section data-testid="settings-controls" class="rounded-[16px] p-4 space-y-4" style="background:var(--app-primary-surface)">
    <div role="group" aria-label="Location precision" class="inline-flex max-w-full rounded-full p-0.5" style="background:var(--app-secondary-surface)">
      <button type="button" data-testid="precision-exact" class="min-h-11 rounded-full px-3.5 text-[13px] font-semibold" style="background:var(--app-primary-surface);color:var(--app-label)">Exact spot</button>
      <button type="button" data-testid="precision-nearby" class="min-h-11 rounded-full px-3.5 text-[13px] font-semibold" style="color:var(--app-secondary-label)">Nearby area (~1 km)</button>
    </div>

    <div class="inline-flex items-center gap-1.5">
      <button type="button" data-testid="pause-1h" class="inline-flex min-h-11 items-center justify-center rounded-full px-3.5 text-[13px] font-semibold" style="background:var(--app-secondary-surface);color:var(--app-label)">1 hour</button>
      <button type="button" data-testid="pause-4h" class="inline-flex min-h-11 items-center justify-center rounded-full px-3.5 text-[13px] font-semibold" style="background:var(--app-secondary-surface);color:var(--app-label)">4 hours</button>
    </div>

    <div role="group" aria-label="Auto-approve duration" class="grid grid-cols-2 gap-2 sm:grid-cols-4">
      <button type="button" data-testid="aa-1h" class="min-h-11 rounded-[12px] border px-2.5 text-[13px] font-semibold" style="border-color:var(--app-separator)">1 hour</button>
      <button type="button" data-testid="aa-4h" class="min-h-11 rounded-[12px] border px-2.5 text-[13px] font-semibold" style="border-color:var(--app-separator)">4 hours</button>
      <button type="button" data-testid="aa-24h" class="min-h-11 rounded-[12px] border px-2.5 text-[13px] font-semibold" style="border-color:var(--app-separator)">24 hours</button>
      <button type="button" data-testid="aa-none" class="min-h-11 rounded-[12px] border px-2.5 text-[13px] font-semibold" style="border-color:var(--app-separator)">No limit</button>
    </div>
  </section>

  <section data-testid="destructive-delete-footer" class="rounded-[16px] p-4 flex items-center justify-between gap-3" style="background:var(--app-primary-surface)">
    <button type="button" data-testid="delete-cancel" class="inline-flex min-h-11 items-center justify-center rounded-full px-4 text-sm font-medium" style="background:var(--app-secondary-surface);color:var(--app-label)">Cancel</button>
    <button type="button" data-testid="delete-confirm" class="inline-flex min-h-11 items-center justify-center rounded-full px-4 text-sm font-semibold" style="background:var(--app-destructive);color:var(--app-destructive-fg)">Delete</button>
  </section>

  <section data-testid="sms-emergency-call" class="rounded-[16px] p-4 text-center" style="background:var(--app-primary-surface)">
    <a href="tel:112" data-testid="dial-112" class="inline-flex min-h-11 items-center justify-center rounded-full px-4 text-sm font-semibold" style="color:var(--app-destructive)">Dial 112</a>
  </section>
</main>
</body></html>`,
  );

  return pathToFileURL(path.join(dir, "fixture.html")).href;
}

test.describe("One Location Wave 2 Jhumma Audit Layout Contracts", () => {
  for (const dark of THEMES) {
    for (const width of WIDTHS) {
      test(`holds Map Manage, Settings precision/pause/auto-approve, Delete, and Dial 112 targets at ${width}px (${dark ? "dark" : "light"})`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(await buildFixture(dark));
        await awaitProductFont(page);

        const docOverflow = await page.evaluate(() => {
          const root = document.documentElement;
          return (
            Math.max(root.scrollWidth, document.body.scrollWidth) -
            root.clientWidth
          );
        });
        expect(docOverflow, `page overflow at ${width}px`).toBeLessThanOrEqual(
          1,
        );

        // 1. Map Manage button never collides with summary and meets >=44px target.
        const mapSummary = await page
          .getByTestId("map-share-summary")
          .boundingBox();
        const mapManage = await page
          .getByTestId("map-manage-btn")
          .boundingBox();
        expect(mapManage!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
        expect(mapManage!.x).toBeGreaterThanOrEqual(
          mapSummary!.x + mapSummary!.width - 1,
        );
        expect(mapManage!.x + mapManage!.width).toBeLessThanOrEqual(width + 1);

        // 2. Settings precision, pause, auto-approve, destructive Delete, and Dial 112 all >= 44px and within bounds.
        for (const id of [
          "precision-exact",
          "precision-nearby",
          "pause-1h",
          "pause-4h",
          "aa-1h",
          "aa-4h",
          "aa-24h",
          "aa-none",
          "delete-cancel",
          "delete-confirm",
          "dial-112",
        ]) {
          const box = await page.getByTestId(id).boundingBox();
          expect(box, `missing ${id}`).toBeTruthy();
          expect(
            box!.height,
            `${id} below 44px at ${width}px`,
          ).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
          expect(
            box!.x + box!.width,
            `${id} clipped right at ${width}px`,
          ).toBeLessThanOrEqual(width + 1);
        }

        // 3. Destructive Delete button renders red (distinct from blue accent).
        const deleteBg = await page
          .getByTestId("delete-confirm")
          .evaluate((node) => getComputedStyle(node).backgroundColor);
        expect(deleteBg).toBe("rgb(255, 59, 48)");
      });
    }
  }
});
