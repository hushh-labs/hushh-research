import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { awaitProductFont, productFontStyle } from "./fixtures/product-font";
import {
  DURATION_WHEEL_COLUMNS_CLASS,
  DURATION_WHEEL_ITEM_HEIGHT_PX,
} from "../components/one-location/redesign/duration-wheel-picker";
import {
  INLINE_LINK_COPY_BAR_CLASSNAME,
  INLINE_LINK_COPY_BUTTON_CLASSNAME,
} from "../components/one-location/redesign/location-cta-layout";
import {
  LIVE_SHARE_ACTION_CLASSNAME,
  LIVE_SHARE_CARD_CLASSNAME,
  LIVE_SHARE_CLOCK_CLASSNAME,
  LIVE_SHARE_CLOCK_ROW_CLASSNAME,
  LIVE_SHARE_FOOTER_CLASSNAME,
  LIVE_SHARE_FOOTER_ROW_CLASSNAME,
  LIVE_SHARE_HEADER_CLASSNAME,
  LIVE_SHARE_PRIMARY_ACTION_CLASSNAME,
  LIVE_SHARE_SECONDARY_ACTION_CLASSNAME,
  LIVE_SHARE_TITLE_CLASSNAME,
} from "../components/one-location/redesign/live-share-card-layout";

/**
 * Wave 1 Jhumma QA audit layout contracts, measured in real Chromium across
 * mobile and desktop viewports in both light and dark themes.
 *
 * Run with:
 *   CI=1 npx playwright test e2e/one-location-wave1-audit.layout.spec.ts --project=chromium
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

  const extra =
    "min-w-0 w-full max-w-[880px] mx-auto px-4 py-4 space-y-4 overflow-x-clip " +
    "rounded-[24px] rounded-[20px] rounded-[12px] p-4 px-4 pb-3 pb-3.5 pt-2.5 " +
    "flex flex-col items-center items-start gap-1.5 gap-2 gap-3 gap-5 " +
    "relative z-10 w-16 shrink-0 overflow-hidden text-sm text-xs font-medium font-semibold " +
    "pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 border-y border-t " +
    "min-w-0 flex-1 truncate py-2 text-[13px] text-[14px] inline-flex min-h-11 justify-center " +
    "ml-auto rounded-full h-2 w-2";

  const classes = [
    DURATION_WHEEL_COLUMNS_CLASS,
    INLINE_LINK_COPY_BAR_CLASSNAME,
    INLINE_LINK_COPY_BUTTON_CLASSNAME,
    LIVE_SHARE_CARD_CLASSNAME,
    LIVE_SHARE_HEADER_CLASSNAME,
    LIVE_SHARE_ACTION_CLASSNAME,
    LIVE_SHARE_TITLE_CLASSNAME,
    LIVE_SHARE_CLOCK_ROW_CLASSNAME,
    LIVE_SHARE_CLOCK_CLASSNAME,
    LIVE_SHARE_FOOTER_CLASSNAME,
    LIVE_SHARE_FOOTER_ROW_CLASSNAME,
    LIVE_SHARE_PRIMARY_ACTION_CLASSNAME,
    LIVE_SHARE_SECONDARY_ACTION_CLASSNAME,
    extra,
  ]
    .join(" ")
    .split(/\s+/)
    .filter(Boolean);

  const css = compiler.build(classes);
  const wheelHeight = DURATION_WHEEL_ITEM_HEIGHT_PX * 3;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wave1-audit-layout-"));
  fs.writeFileSync(path.join(dir, "fixture.css"), css);
  fs.writeFileSync(
    path.join(dir, "fixture.html"),
    `<!doctype html><html class="${dark ? "dark" : ""}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>One Location Wave 1 Audit Layout</title>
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
  --app-separator: ${dark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.12)"};
  --app-neutral-fill: ${dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.055)"};
}
body { margin: 0; background: var(--app-bg); color: var(--app-label); font-family: "Plus Jakarta Sans", Arial, sans-serif; }
</style>
<link rel="stylesheet" href="fixture.css">
</head><body>
<main class="min-w-0 w-full max-w-[880px] mx-auto px-4 py-4 space-y-4 overflow-x-clip">
  <section data-testid="wheel-card" class="rounded-[20px] p-4" style="background:var(--app-primary-surface)">
    <div class="mx-auto flex w-full flex-col items-center gap-1.5">
      <div data-testid="duration-wheel-columns" class="${DURATION_WHEEL_COLUMNS_CLASS}" style="height:${wheelHeight}px">
        <div aria-hidden="true" class="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 rounded-[12px] border-y" style="height:${DURATION_WHEEL_ITEM_HEIGHT_PX}px;border-color:var(--app-separator);background:var(--app-neutral-fill)"></div>
        <div class="relative z-10 flex items-center gap-1.5">
          <div role="spinbutton" aria-label="Hours" data-testid="wheel-hours" class="w-16 shrink-0 overflow-hidden flex items-center justify-center" style="height:${wheelHeight}px">1</div>
          <span class="text-sm font-medium">hours</span>
        </div>
        <div class="relative z-10 flex items-center gap-1.5">
          <div role="spinbutton" aria-label="Minutes" data-testid="wheel-minutes" class="w-16 shrink-0 overflow-hidden flex items-center justify-center" style="height:${wheelHeight}px">30</div>
          <span class="text-sm font-medium">min</span>
        </div>
      </div>
      <p class="text-xs">Up to 24 hours</p>
    </div>
  </section>

  <section data-testid="links-card" class="min-w-0 w-full rounded-[20px] overflow-x-clip" style="background:var(--app-primary-surface)">
    <div class="px-4 py-3">
      <p class="text-sm font-semibold">Active link</p>
      <p class="text-xs" style="color:var(--app-secondary-label)">Expires Dec 28, 7:53 PM IST · Anyone with this link can see your live location until it ends.</p>
    </div>
    <div class="px-4 pb-3">
      <div data-testid="inline-copy-bar" class="${INLINE_LINK_COPY_BAR_CLASSNAME}">
        <a data-testid="inline-url" href="https://uat.one.hussh.ai/one/location/view/jhumma.ABC" class="min-w-0 flex-1 truncate py-2 text-[13px] font-medium" style="color:var(--app-accent)">uat.one.hussh.ai/one/location/view/jhumma..</a>
        <button data-testid="inline-copy-btn" type="button" class="${INLINE_LINK_COPY_BUTTON_CLASSNAME}">Copy link</button>
      </div>
    </div>
    <div class="border-t px-4 pb-3.5 pt-2.5 flex items-center gap-5" style="border-color:var(--app-separator)">
      <button data-testid="links-share-btn" type="button" class="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 text-[14px] font-medium" style="color:var(--app-accent)">Share</button>
      <button data-testid="links-revoke-btn" type="button" class="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 text-[14px] font-medium ml-auto" style="color:var(--app-destructive)">Revoke link</button>
    </div>
  </section>

  <section data-testid="live-card" class="rounded-[24px] ${LIVE_SHARE_CARD_CLASSNAME}" style="background:var(--app-primary-surface)">
    <div class="${LIVE_SHARE_HEADER_CLASSNAME}">
      <span data-testid="live-badge" class="inline-flex min-w-0 items-center gap-2 text-[13px] font-semibold uppercase"><span class="h-2 w-2 shrink-0 rounded-full" style="background:var(--app-accent)"></span>Sharing now</span>
      <button data-testid="live-manage" type="button" class="${LIVE_SHARE_ACTION_CLASSNAME} inline-flex items-center justify-center" style="color:var(--app-accent)">Manage</button>
    </div>
    <p class="${LIVE_SHARE_TITLE_CLASSNAME}">Sharing with 3 people</p>
    <p data-testid="live-names" class="mt-0.5 text-xs" style="color:var(--app-secondary-label)">Ankit Kumar, Kushal Trivedi +1</p>
    <p class="${LIVE_SHARE_CLOCK_ROW_CLASSNAME}">
      <span class="${LIVE_SHARE_CLOCK_CLASSNAME}">58:42</span>
      <span>left</span>
      <span>·</span>
      <span class="${LIVE_SHARE_FOOTER_CLASSNAME}">Ends 7:53 PM IST · Exact spot</span>
    </p>
    <div class="${LIVE_SHARE_FOOTER_ROW_CLASSNAME}">
      <button data-testid="live-more" type="button" class="${LIVE_SHARE_PRIMARY_ACTION_CLASSNAME} inline-flex items-center justify-center" style="background:var(--app-accent);color:var(--app-accent-fg)">Share with more</button>
      <button data-testid="live-stop-all" type="button" class="${LIVE_SHARE_ACTION_CLASSNAME} inline-flex items-center justify-center" style="color:var(--app-destructive)">Stop all</button>
    </div>
  </section>
</main>
</body></html>`,
  );

  return pathToFileURL(path.join(dir, "fixture.html")).href;
}

test.describe("One Location Wave 1 Jhumma Audit Layout Contracts", () => {
  for (const dark of THEMES) {
    for (const width of WIDTHS) {
      test(`holds side-by-side wheel, inline link copy, and multi-share Stop all at ${width}px (${dark ? "dark" : "light"})`, async ({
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

        // 1. Custom wheel: Hours and Minutes sit side-by-side on the same horizontal row.
        const hours = await page.getByTestId("wheel-hours").boundingBox();
        const minutes = await page.getByTestId("wheel-minutes").boundingBox();
        expect(hours).toBeTruthy();
        expect(minutes).toBeTruthy();
        expect(Math.abs(hours!.y - minutes!.y)).toBeLessThanOrEqual(2);
        expect(minutes!.x).toBeGreaterThan(hours!.x + hours!.width);
        expect(minutes!.x + minutes!.width).toBeLessThanOrEqual(width + 1);

        // 2. Inline link copy bar: Copy button sits inline beside URL with >=44px target & zero clipping.
        const cardBox = await page.getByTestId("links-card").boundingBox();
        const urlBox = await page.getByTestId("inline-url").boundingBox();
        const copyBox = await page.getByTestId("inline-copy-btn").boundingBox();
        const shareBox = await page.getByTestId("links-share-btn").boundingBox();
        const revokeBox = await page
          .getByTestId("links-revoke-btn")
          .boundingBox();
        expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(width + 1);
        expect(copyBox!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
        expect(copyBox!.x).toBeGreaterThanOrEqual(urlBox!.x + urlBox!.width - 2);
        expect(Math.abs(copyBox!.y - urlBox!.y)).toBeLessThanOrEqual(12);
        expect(copyBox!.x + copyBox!.width).toBeLessThanOrEqual(
          cardBox!.x + cardBox!.width + 1,
        );
        expect(shareBox!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
        expect(revokeBox!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
        expect(revokeBox!.x).toBeGreaterThan(shareBox!.x + shareBox!.width);

        // 3. Multi-share card: Manage in header and Share with more + Stop all in footer all hold >=44px with zero collision.
        const liveBadge = await page.getByTestId("live-badge").boundingBox();
        const manageBtn = await page.getByTestId("live-manage").boundingBox();
        const moreBtn = await page.getByTestId("live-more").boundingBox();
        const stopAll = await page.getByTestId("live-stop-all").boundingBox();
        expect(manageBtn!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
        expect(manageBtn!.x).toBeGreaterThan(liveBadge!.x + liveBadge!.width);
        expect(manageBtn!.x + manageBtn!.width).toBeLessThanOrEqual(width + 1);
        expect(moreBtn!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
        expect(stopAll!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
        expect(stopAll!.x + stopAll!.width).toBeLessThanOrEqual(width + 1);
      });
    }
  }
});
