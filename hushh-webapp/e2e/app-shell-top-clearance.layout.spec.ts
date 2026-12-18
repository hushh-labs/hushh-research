import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  awaitProductFont,
  productFontStyle,
  stripAppFontFaces,
} from "./fixtures/product-font";

// Relative, not "@/": the e2e tsconfig deliberately carries no path aliases.
import {
  resolveSignedInShellContentOffset,
  resolveTopShellGeometryStyle,
} from "../components/app-ui/signed-in-shell-content-offset";
import { SECTION_TOC_RAIL_CLASSNAME } from "../components/app-ui/section-toc-constants";
import { publishOneHeaderPillGeometry } from "../components/agent/one-header-pill-geometry";

/**
 * Nothing a route paints may sit under the fixed top shell.
 *
 * The shell clears further down the screen than it reserves. The mask is solid
 * to `--top-shell-reserved-height` and keeps a `--top-fade-active` clearance
 * band below it (a painted fade until 2026-09-27, now unpainted);
 * `--top-shell-mask-visible-height` is the sum, and it is the header's
 * clearance edge. Content that starts above that line is under the
 * header, whether or not it clears the reserved band.
 *
 * A fullscreen flow used to start its body at exactly the reserved height, so
 * every setup / claim / onboarding flow began 22px inside the dissolve. That is
 * invisible to a class assertion and invisible to JSDOM, which performs no
 * layout -- it only shows up as pixels, which is why this is a browser test.
 *
 * The offsets come from the real `resolveSignedInShellContentOffset`, and every
 * other token from the real `app/globals.css`, so neither can drift away from
 * what ships without failing here.
 *
 * Scope: routes with no contextual tab row, which is every flow route and the
 * common standard case. A tabbed route resolves a taller reserved height from
 * the same formula.
 *
 * Run with: npm run test:layout-contracts
 */

const WIDTHS = [320, 375, 390, 430, 768, 1024, 1280, 1440] as const;

type Mode = "standard" | "flow";

/** Compile the real stylesheet once per worker. */
async function buildStylesheet(candidates: string[]): Promise<string> {
  // Playwright runs from the webapp root (its config lives there).
  const webappRoot = process.cwd();
  const { compile } = (await import(
    path.join(webappRoot, "node_modules/tailwindcss/dist/lib.mjs")
  )) as {
    compile: (
      css: string,
      opts: unknown,
    ) => Promise<{ build: (c: string[]) => string }>;
  };

  // `@source` widens the scanner across the component tree for the real build.
  // Here the candidate list is explicit, so leaving them in would scan
  // thousands of files for utilities already named below.
  const globals = fs
    .readFileSync(path.join(webappRoot, "app/globals.css"), "utf8")
    .replace(/^@source\s+[^;]+;\s*$/gm, "");

  const compiler = await compile(globals, {
    base: path.join(webappRoot, "app"),
    onDependency: () => {},
    loadStylesheet: async (id: string, base: string) => {
      const file =
        id === "tailwindcss"
          ? path.join(webappRoot, "node_modules/tailwindcss/index.css")
          : id === "tw-animate-css"
            ? path.join(
                webappRoot,
                "node_modules/tw-animate-css/dist/tw-animate.css",
              )
            : path.resolve(base, id);
      return {
        path: file,
        base: path.dirname(file),
        content: fs.readFileSync(file, "utf8"),
      };
    },
  });

  // The app's own @font-face rules cannot load over file:// and, sharing a
  // family name with the working one, stop it satisfying fonts.check.
  return stripAppFontFaces(compiler.build(candidates));
}

function inlineStyle(style: Record<string, unknown>): string {
  return Object.entries(style)
    .map(([name, value]) => `${name}: ${String(value)};`)
    .join(" ");
}

/**
 * The shell as `app/providers.tsx` builds it: a fixed top bar whose mask is
 * `--top-shell-mask-visible-height` tall, and a scroll root that clears it
 * either with the standard spacer or with the fullscreen-flow shell's padding.
 */
function shellMarkup(mode: Mode): string {
  const offset = resolveSignedInShellContentOffset({
    shellVisible: true,
    routeLayoutMode: mode,
    localOffset: "0px",
  });

  const body =
    mode === "flow"
      ? `<main class="fullscreen-flow-shell" data-fullscreen-flow-shell="true">
           <p data-route-body>First line of the flow</p>
         </main>`
      : `<div data-app-shell-top-spacer="true" aria-hidden></div>
         <main class="app-page-shell" data-app-shell-width="standard">
           <p data-route-body>First line of the page</p>
         </main>`;

  // The derived geometry has to be re-declared here exactly as the route shell
  // declares it. Inheriting the `:root` definitions instead resolves the mask
  // against root's 8px fade rather than the shell's 22px, shortening the header
  // by 14px -- enough for a real clearance bug to pass. Flow routes never carry
  // contextual tabs.
  const shellStyle = inlineStyle({
    ...offset.style,
    ...resolveTopShellGeometryStyle({ hasTabs: false }),
  });

  return `<div data-app-shell-root="true" style="${shellStyle}">
      <div data-app-top-bar style="position: fixed; inset-inline: 0; top: 0; z-index: 50;">
        <div
          data-top-mask
          class="ambient-chrome-mask ambient-chrome-mask--top"
          style="height: var(--top-shell-mask-visible-height);"
        ></div>
      </div>
      <div data-app-scroll-root="true">
        ${body}
        <h2 data-section-header id="anchored-section">A jumped-to heading</h2>
        <aside class="${SECTION_TOC_RAIL_CLASSNAME}" data-toc-rail>Sections</aside>
      </div>
    </div>`;
}

const CANDIDATES = [
  "app-page-shell",
  "fullscreen-flow-shell",
  ...SECTION_TOC_RAIL_CLASSNAME.split(/\s+/),
];

/**
 * One shell per document, deliberately. Rendering both in one page put the
 * second one below the first in normal flow, where it cleared a viewport-fixed
 * header by hundreds of pixels and passed no matter what the offsets said.
 */
async function writeFixture(mode: Mode): Promise<string> {
  const css = await buildStylesheet(CANDIDATES);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-shell-top-clearance-"));
  fs.writeFileSync(path.join(dir, "fixture.css"), css);
  fs.writeFileSync(
    path.join(dir, "fixture.html"),
    `<!doctype html><html><head><meta charset="utf-8">
<style>${productFontStyle()}</style>
<link rel="stylesheet" href="fixture.css">
<style>
  /* The document primes the ambient mask on mount in the real app. Without the
     attribute the mask's wash resolves to 0%, which changes nothing this file
     measures (geometry, not colour) but keeps the fixture honest. */
  html { --top-chrome-collapse-px: 0px; }
  body { margin: 0; }
</style></head>
<body data-ambient-chrome-primed="true">${shellMarkup(mode)}</body></html>`,
  );
  return `file://${path.join(dir, "fixture.html")}`;
}

test.describe("app shell top clearance", () => {
  for (const mode of ["standard", "flow"] as const) {
    for (const width of WIDTHS) {
      test(`no ${mode} route content sits under the top shell at ${width}px`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(await writeFixture(mode));
        await awaitProductFont(page);

        const measured = await page.evaluate(() => {
          const mask = document.querySelector("[data-top-mask]")!;
          const body = document.querySelector("[data-route-body]")!;
          return {
            maskBottom: +mask.getBoundingClientRect().bottom.toFixed(2),
            bodyTop: +body.getBoundingClientRect().top.toFixed(2),
          };
        });

        // The bar is fixed to the viewport, so the mask's bottom is the
        // header's last visible pixel, and the scroll root starts at the
        // viewport top exactly as it does in the app.
        expect(
          measured.bodyTop,
          `${mode} route body starts at ${measured.bodyTop}px, under a header that paints to ${measured.maskBottom}px`,
        ).toBeGreaterThanOrEqual(measured.maskBottom);
      });
    }
  }

  test("a fullscreen flow clears the header's fade band, not only its reserved height", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(await writeFixture("flow"));
    await awaitProductFont(page);

    const measured = await page.evaluate(() => {
      const px = (name: string) => {
        const probe = document.createElement("div");
        probe.style.cssText = `position:absolute;visibility:hidden;height:var(${name});`;
        document.querySelector("[data-app-shell-root]")!.appendChild(probe);
        const height = +probe.getBoundingClientRect().height.toFixed(2);
        probe.remove();
        return height;
      };
      const shell = document.querySelector(".fullscreen-flow-shell")!;
      return {
        reserved: px("--top-shell-reserved-height"),
        fade: px("--top-fade-active"),
        visible: px("--top-shell-mask-visible-height"),
        padTop: parseFloat(getComputedStyle(shell).paddingTop),
      };
    });

    // The regression this guards: padTop === reserved, leaving the fade band
    // painted over the first line.
    expect(measured.fade).toBeGreaterThan(0);
    expect(measured.visible).toBe(measured.reserved + measured.fade);
    expect(measured.padTop).toBeGreaterThan(measured.reserved);
    expect(measured.padTop).toBeGreaterThanOrEqual(measured.visible);
  });

  test("a jumped-to heading lands below the header, not inside its fade", async ({
    page,
  }) => {
    // scroll-margin-top decides where the browser parks a hash target. Reserving
    // only the solid part of the mask put every anchored heading 22px under the
    // header on every route that has anchors.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(await writeFixture("standard"));
    await awaitProductFont(page);

    const measured = await page.evaluate(() => {
      const px = (name: string) => {
        const probe = document.createElement("div");
        probe.style.cssText = `position:absolute;visibility:hidden;height:var(${name});`;
        document.querySelector("[data-app-shell-root]")!.appendChild(probe);
        const height = +probe.getBoundingClientRect().height.toFixed(2);
        probe.remove();
        return height;
      };
      const heading = document.querySelector("[data-section-header]")!;
      return {
        visible: px("--top-shell-mask-visible-height"),
        reserved: px("--top-shell-reserved-height"),
        scrollMargin: parseFloat(
          getComputedStyle(heading).scrollMarginTop,
        ),
      };
    });

    expect(measured.scrollMargin).toBeGreaterThan(measured.reserved);
    expect(measured.scrollMargin).toBeGreaterThanOrEqual(measured.visible);
  });

  test("the desktop section rail pins below the header", async ({ page }) => {
    // lg: only -- the rail is display:none below 1024.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(await writeFixture("standard"));
    await awaitProductFont(page);

    const measured = await page.evaluate(() => {
      const px = (name: string) => {
        const probe = document.createElement("div");
        probe.style.cssText = `position:absolute;visibility:hidden;height:var(${name});`;
        document.querySelector("[data-app-shell-root]")!.appendChild(probe);
        const height = +probe.getBoundingClientRect().height.toFixed(2);
        probe.remove();
        return height;
      };
      const rail = document.querySelector("[data-toc-rail]")!;
      const style = getComputedStyle(rail);
      return {
        visible: px("--top-shell-mask-visible-height"),
        reserved: px("--top-shell-reserved-height"),
        display: style.display,
        position: style.position,
        top: parseFloat(style.top),
      };
    });

    // If the rail stopped being a sticky lg: element this test would pass
    // vacuously, so assert the posture it is measuring.
    expect(measured.display).not.toBe("none");
    expect(measured.position).toBe("sticky");
    expect(measured.top).toBeGreaterThan(measured.reserved);
    expect(measured.top).toBeGreaterThanOrEqual(measured.visible);
  });
});

async function writeLocationScrollFixture(params: {
  htmlClass: string;
  topInsetPx: number;
  hasExtensionTabs?: boolean;
}): Promise<string> {
  const css = await buildStylesheet(CANDIDATES);
  const hasTabs = Boolean(params.hasExtensionTabs);
  // Connect's attached extension: pt-1 + 36px tabs + 6px gap + 36px search + pb-2.
  const extensionHeightPx = hasTabs ? 90 : 0;
  const offset = resolveSignedInShellContentOffset({
    shellVisible: true,
    routeLayoutMode: "standard",
    localOffset: "0px",
  });
  const shellStyle = inlineStyle({
    ...offset.style,
    ...resolveTopShellGeometryStyle({ hasTabs: false }),
  });
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "app-shell-location-scroll-overlap-"),
  );
  fs.writeFileSync(path.join(dir, "fixture.css"), css);
  fs.writeFileSync(
    path.join(dir, "fixture.html"),
    `<!doctype html><html class="${params.htmlClass}" data-ambient-chrome-primed="true"${hasTabs ? ' data-top-shell-has-extension="true"' : ""}><head><meta charset="utf-8">
<style>${productFontStyle()}</style>
<link rel="stylesheet" href="fixture.css">
<style>
  html {
    --top-chrome-collapse-px: 0px;
    --top-shell-extension-h: ${extensionHeightPx}px;
    --app-system-safe-area-top: ${params.topInsetPx}px;
    --app-safe-area-top-effective: ${params.topInsetPx}px;
    --top-shell-safe-area: ${params.topInsetPx}px;
    --top-inset: ${params.topInsetPx}px;
  }
  body {
    margin: 0;
    background: var(--app-layout-surface, var(--background));
  }
</style></head>
<body>
  <div data-app-shell-root="true" style="${shellStyle}">
    <div data-app-top-bar style="position:fixed;inset-inline:0;top:0;z-index:50;">
      <div data-testid="app-top-shell-layout" style="position:relative;width:100%;min-height:var(--top-shell-reserved-height);">
        <div style="position:absolute;inset-inline:0;top:0;height:var(--top-shell-mask-visible-height);">
          <div data-top-mask class="ambient-chrome-mask ambient-chrome-mask--top${hasTabs ? " ambient-chrome-mask--top-with-tabs" : ""}" style="height:100%;width:100%;"></div>
        </div>
      </div>
    </div>
    <div data-app-scroll-root="true" style="position:fixed;inset:0;overflow-y:auto;">
      <div data-app-shell-top-spacer="true" aria-hidden></div>
      <main data-location-page class="app-page-shell" data-app-shell-width="reading">
        <div data-eyebrow-probe style="height:12px;width:100%;background:#ff00aa;"></div>
        <div data-heavy-heading-probe style="margin-top:8px;height:260px;width:100%;background:#ff00aa;"></div>
        <div style="height:1600px;"></div>
      </main>
    </div>
  </div>
</body></html>`,
  );
  return `file://${path.join(dir, "fixture.html")}`;
}

async function sampleScreenshotPixel(
  page: import("@playwright/test").Page,
  x: number,
  y: number,
): Promise<[number, number, number]> {
  const pngBase64 = (await page.screenshot({ type: "png" })).toString("base64");
  return page.evaluate(
    async ({ base64, px, py }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${base64}`;
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("Failed to decode screenshot PNG"));
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      const scaleX = img.width / window.innerWidth;
      const scaleY = img.height / window.innerHeight;
      const [r, g, b] = ctx.getImageData(
        Math.round(px * scaleX),
        Math.round(py * scaleY),
        1,
        1,
      ).data;
      return [r, g, b] as [number, number, number];
    },
    { base64: pngBase64, px: x, py: y },
  );
}

/** One screenshot, then the red channel of every CSS pixel row in [y0, y1] at x. */
async function sampleScreenshotColumn(
  page: import("@playwright/test").Page,
  x: number,
  y0: number,
  y1: number,
): Promise<number[]> {
  const pngBase64 = (await page.screenshot({ type: "png" })).toString("base64");
  return page.evaluate(
    async ({ base64, px, from, to }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${base64}`;
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("Failed to decode screenshot PNG"));
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      const scaleX = img.width / window.innerWidth;
      const scaleY = img.height / window.innerHeight;
      const reds: number[] = [];
      for (let y = from; y <= to; y += 1) {
        reds.push(ctx.getImageData(Math.round(px * scaleX), Math.round(y * scaleY), 1, 1).data[0]);
      }
      return reds;
    },
    { base64: pngBase64, px: x, from: Math.round(y0), to: Math.round(y1) },
  );
}

/**
 * The top dim's tail must read as a gradient, not a line. Sampled on the
 * #ff00aa probe from just above the chrome bottom to just past the dim end:
 *   - brightness only rises (never a darker band),
 *   - the 10% to 90% rise is spread over at least 16px (the old flat-then-
 *     cliff tail did it in about 12px),
 *   - it lands softly: the last 4px before fully clear carry at most 12% of
 *     the change (the old tail dropped its final 40% over 7px).
 */
function expectSmoothTail(reds: number[], label: string) {
  const detail = `${label} (${reds.join(",")})`;
  const steps = reds.slice(1).map((red, i) => red - reds[i]);
  expect(Math.min(...steps), `${detail}: tail darkens again`).toBeGreaterThanOrEqual(-2);
  const low = Math.min(...reds);
  const high = Math.max(...reds);
  const total = high - low;
  expect(total, `${detail}: no dim to fade`).toBeGreaterThan(20);
  const at10 = reds.findIndex((red) => red >= low + total * 0.1);
  const at90 = reds.findIndex((red) => red >= low + total * 0.9);
  expect(at90 - at10, `${detail}: 10-90% rise is a hard edge`).toBeGreaterThanOrEqual(16);
  const clear = reds.findIndex((red) => red >= high - 1);
  expect(clear, `${detail}: never reaches clear content`).toBeGreaterThanOrEqual(4);
  // +2 absorbs 8-bit rounding on the faint light-theme dim.
  expect(reds[clear] - reds[clear - 4], `${detail}: lands on a line`).toBeLessThanOrEqual(total * 0.12 + 2);
}

/** Feather of the shared top dim: 35% of the chrome height, 32 to 40px. */
function topVeilFeather(chromeBottom: number): number {
  return Math.min(40, Math.max(32, chromeBottom * 0.35));
}

test.describe("top chrome scroll dissolve across web, iOS, and Android", () => {
  const PROFILES = [
    { name: "web light", htmlClass: "", topInsetPx: 0, width: 390 },
    { name: "web dark", htmlClass: "dark", topInsetPx: 0, width: 1280 },
    { name: "iOS Dynamic Island light", htmlClass: "native-ios", topInsetPx: 59, width: 393 },
    { name: "iOS Dynamic Island dark", htmlClass: "native-ios dark", topInsetPx: 59, width: 393 },
    { name: "Android blur-free light", htmlClass: "native-android", topInsetPx: 36, width: 412 },
    { name: "Android blur-free dark", htmlClass: "native-android dark", topInsetPx: 36, width: 412 },
  ] as const;

  for (const hasExtensionTabs of [false, true] as const) {
    const shellLabel = hasExtensionTabs ? "attached-tab shell" : "plain shell";
    for (const profile of PROFILES) {
      test(`eases the top dim out just past the measured chrome bottom on ${shellLabel} (${profile.name})`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: profile.width, height: 844 });
        await page.goto(
          await writeLocationScrollFixture({
            htmlClass: profile.htmlClass,
            topInsetPx: profile.topInsetPx,
            hasExtensionTabs,
          }),
        );
        await awaitProductFont(page);

        const geometry = await page.evaluate(() => {
          const scrollRoot = document.querySelector<HTMLElement>('[data-app-scroll-root="true"]')!;
          const eyebrow = document.querySelector<HTMLElement>("[data-eyebrow-probe]")!;
          const heading = document.querySelector<HTMLElement>("[data-heavy-heading-probe]")!;
          const mask = document.querySelector<HTMLElement>("[data-top-mask]")!;
          const probe = document.createElement("div");
          probe.style.cssText =
            "position:absolute;visibility:hidden;background:var(--app-layout-surface,var(--background));height:var(--top-shell-mask-solid-height);";
          document.querySelector("[data-app-shell-root]")!.appendChild(probe);
          const solidHeight = probe.getBoundingClientRect().height;
          const canvasBg = getComputedStyle(probe).backgroundColor;
          probe.remove();
          const rgbMatch = canvasBg.match(/\d+/g)?.map(Number) ?? [0, 0, 0];
          return {
            solidHeight,
            maskHeight: mask.getBoundingClientRect().height,
            eyebrowTop: eyebrow.getBoundingClientRect().top,
            headingTop: heading.getBoundingClientRect().top,
            scrollRootMask: getComputedStyle(scrollRoot).maskImage,
            canvasRgb: [rgbMatch[0] ?? 0, rgbMatch[1] ?? 0, rgbMatch[2] ?? 0] as [number, number, number],
          };
        });

        // Scroll root must stay unmasked (render-performance contract).
        expect(geometry.scrollRootMask).toBe("none");
        // Both plain and attached-tab shells reserve the exact 22px trailing fade skirt.
        expect(geometry.maskHeight).toBeCloseTo(geometry.solidHeight + 22, 1);

        // The dim ends just past the measured chrome bottom (bar plus any
        // attached tabs/search), eased over a feather sized from the chrome.
        const dimEnd = await page.evaluate(() => {
          const mask = document.querySelector<HTMLElement>("[data-top-mask]")!;
          return mask.getBoundingClientRect().top + parseFloat(getComputedStyle(mask, "::after").height);
        });
        expect(dimEnd, `${shellLabel} ${profile.name} dim end vs chrome bottom ${geometry.solidHeight}`).toBeCloseTo(
          geometry.solidHeight + topVeilFeather(geometry.solidHeight),
          0,
        );

        // At rest (scrollY = 0), the first row starts cleanly below the 22px skirt
        // and renders at full magenta contrast with zero veil washout.
        const restingEyebrowRgb = await sampleScreenshotPixel(
          page,
          profile.width / 2,
          geometry.eyebrowTop + 6,
        );
        expect(restingEyebrowRgb[0]).toBeGreaterThan(245);
        expect(restingEyebrowRgb[1]).toBeLessThan(15);
        expect(restingEyebrowRgb[2]).toBeGreaterThan(160);

        // Scroll the 140px magenta block so it spans continuously from y=0
        // (through the native status bar / Dynamic Island and upper header)
        // past the bottom of the 22px trailing skirt (`maskHeight`), activating
        // `--infinity-shell-top-edge: 1` as InfinityScrollEdgeController does on scroll.
        await page.evaluate(
          ({ headingTop }) => {
            const scrollRoot = document.querySelector<HTMLElement>('[data-app-scroll-root="true"]')!;
            const mask = document.querySelector<HTMLElement>("[data-top-mask]")!;
            scrollRoot.scrollTop = Math.max(0, headingTop);
            mask.style.setProperty("--infinity-shell-top-edge", "1");
          },
          { headingTop: geometry.headingTop },
        );
        // The veil fades in over 180ms; sample only once it has settled.
        await expect
          .poll(() =>
            page.evaluate(
              () => getComputedStyle(document.querySelector<HTMLElement>("[data-top-mask]")!, "::after").opacity,
            ),
          )
          .toBe("1");

        // 1. Edge-to-edge continuity through the status bar and upper header (`y = 6`):
        //    scrolled content remains visibly present (never blocked by an opaque canvas
        //    curtain) while muted by the matte veil (16% / 38% dim over a 50% / 40% page-color wash),
        //    with zero white emission (`G` channel stays <= 3 on #ff00aa).
        const topEdgeRgb = await sampleScreenshotPixel(
          page,
          profile.width / 2,
          6,
        );
        expect(
          topEdgeRgb[0],
          `${shellLabel} ${profile.name} blocked edge-to-edge content with an opaque curtain at y=6 (got ${topEdgeRgb.join(",")})`,
        ).toBeGreaterThan(profile.htmlClass.includes("dark") ? 70 : 165);
        expect(
          topEdgeRgb[0],
          `${shellLabel} ${profile.name} failed to dim top-edge content at y=6 (got ${topEdgeRgb.join(",")})`,
        ).toBeLessThan(238);
        // Matte: the page-color wash lifts the green channel a little, but the
        // content's hue still reads through (never an opaque canvas).
        expect(
          topEdgeRgb[1],
          `${shellLabel} ${profile.name} washed edge-to-edge content out to the canvas at y=6 (got ${topEdgeRgb.join(",")})`,
        ).toBeLessThan(topEdgeRgb[0] - 60);

        // 2. Progressive monotonic dimming through the midpoint of the top veil:
        //    no darker than `y = 6`, dimmer than raw #ff00aa, and zero white bleed.
        const midDissolveRgb = await sampleScreenshotPixel(
          page,
          profile.width / 2,
          Math.round(geometry.solidHeight * 0.5),
        );
        // The dim holds evenly under the controls (Muse style), then fades out below them.
        expect(midDissolveRgb[0]).toBeGreaterThanOrEqual(topEdgeRgb[0] - 2);
        expect(midDissolveRgb[0]).toBeLessThan(250);
        expect(midDissolveRgb[1]).toBeLessThan(midDissolveRgb[0] - 60);

        // 3. From the chrome bottom to the dim end the content brightens
        //    smoothly: no visible line at any row.
        expectSmoothTail(
          await sampleScreenshotColumn(page, profile.width / 2, geometry.solidHeight - 2, dimEnd + 2),
          `${shellLabel} ${profile.name}`,
        );

        // 4. Just past the dim end, content is 100% un-occluded.
        const belowSkirtRgb = await sampleScreenshotPixel(
          page,
          profile.width / 2,
          dimEnd + 4,
        );
        expect(belowSkirtRgb[0]).toBeGreaterThan(245);
        expect(belowSkirtRgb[1]).toBeLessThan(15);
        expect(belowSkirtRgb[2]).toBeGreaterThan(160);
      });
    }
  }

  for (const profile of PROFILES) {
    test(`Agent One Chat dim ends just below the compacted identity pill (${profile.name})`, async ({
      page,
    }) => {
      const css = await buildStylesheet(CANDIDATES);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "one-chat-top-dissolve-"));
      fs.writeFileSync(path.join(dir, "fixture.css"), css);
      fs.writeFileSync(
        path.join(dir, "fixture.html"),
        `<!doctype html><html class="${profile.htmlClass}"><head><meta charset="utf-8">
<style>${productFontStyle()}</style>
<link rel="stylesheet" href="fixture.css">
<style>
  :root {
    --app-safe-area-top-effective: ${profile.topInsetPx}px;
    --one-chat-canvas: var(--app-layout-surface, var(--background));
  }
  body {
    margin: 0;
    background: var(--one-chat-canvas);
  }
</style></head>
<body>
  <section data-one-chat-split-section="true" data-agent-surface-mode="one" style="position:fixed;inset:0;overflow:hidden;">
    <header class="agent-chat-header" data-one-centered-header="true">
      <div data-agent-chat-header-region="identity">
        <div data-agent-chat-brand-tile></div>
        <div data-agent-chat-identity-pill="true">
          <div style="font-size:16px;line-height:20px;font-weight:600;">One</div>
          <p style="margin:0;font-size:12px;line-height:16px;">Ready</p>
        </div>
      </div>
    </header>
    <div data-one-transcript-viewport="true" style="height:100%;overflow-y:auto;">
      <div role="region">
        <div data-chat-probe style="height:360px;width:100%;background:#ff00aa;"></div>
        <div style="height:1600px;"></div>
      </div>
    </div>
  </section>
</body></html>`,
      );
      await page.setViewportSize({ width: profile.width, height: 844 });
      await page.goto(`file://${path.join(dir, "fixture.html")}`);
      await awaitProductFont(page);

      // Publish the pill's layout box exactly as the app does, then compact the
      // header as a scroll past the travel distance leaves it.
      const header = await page.$(".agent-chat-header");
      await page.evaluate(publishOneHeaderPillGeometry, header as unknown as HTMLElement);
      const geometry = await page.evaluate(() => {
        const headerEl = document.querySelector<HTMLElement>(".agent-chat-header")!;
        const identity = headerEl.querySelector<HTMLElement>('[data-agent-chat-header-region="identity"]')!;
        identity.style.setProperty("--one-header-compact", "1");
        const pill = identity.querySelector<HTMLElement>("[data-agent-chat-identity-pill]")!;
        const chatProbe = document.querySelector<HTMLElement>("[data-chat-probe]")!;
        const before = getComputedStyle(headerEl, "::before");
        return {
          headerHeight: headerEl.getBoundingClientRect().height,
          pillTop: headerEl.style.getPropertyValue("--one-header-pill-top"),
          pillBottom: pill.getBoundingClientRect().bottom,
          dimEnd: headerEl.getBoundingClientRect().top + parseFloat(before.height),
          probeTop: chatProbe.getBoundingClientRect().top,
        };
      });

      const expectedBarHeight = profile.width >= 640 ? 63 : 56;
      const expectedSafeTop = profile.htmlClass.includes("native-ios")
        ? Math.max(64, profile.topInsetPx)
        : profile.topInsetPx;
      expect(geometry.pillTop).toMatch(/^\d+px$/);
      // The chrome is the compacted pill (below the bar row), so the dim ends
      // one feather past it, wherever the portrait's header box ends.
      const chromeBottom = Math.max(expectedBarHeight + expectedSafeTop, geometry.pillBottom);
      expect(geometry.dimEnd).toBeGreaterThan(geometry.pillBottom);
      expect(geometry.dimEnd).toBeCloseTo(chromeBottom + topVeilFeather(chromeBottom), 0);

      await page.evaluate(
        ({ probeTop }) => {
          const splitSection = document.querySelector<HTMLElement>('[data-one-chat-split-section="true"]')!;
          const viewport = document.querySelector<HTMLElement>('[data-one-transcript-viewport="true"]')!;
          viewport.scrollTop = Math.max(0, probeTop);
          splitSection.style.setProperty("--infinity-shell-top-edge", "1");
        },
        { probeTop: geometry.probeTop },
      );
      // The veil fades in over 180ms; sample only once it has settled.
      await expect
        .poll(() =>
          page.evaluate(
            () => getComputedStyle(document.querySelector<HTMLElement>(".agent-chat-header")!, "::before").opacity,
          ),
        )
        .toBe("1");

      // Sample beside the centered pill, over the scrolled probe.
      const sampleX = Math.round(profile.width * 0.12);
      const topEdgeRgb = await sampleScreenshotPixel(page, sampleX, 6);
      // Dark matte (38% dim over a 40% canvas wash) keeps the hue but sits lower.
      expect(topEdgeRgb[0]).toBeGreaterThan(profile.htmlClass.includes("dark") ? 70 : 165);
      expect(topEdgeRgb[0]).toBeLessThan(238);
      expect(topEdgeRgb[1]).toBeLessThan(topEdgeRgb[0] - 60);

      // Full strength holds to the pill's bottom, then eases out with no line.
      const underPillRgb = await sampleScreenshotPixel(page, sampleX, Math.round(chromeBottom - 4));
      expect(underPillRgb[0]).toBeGreaterThanOrEqual(topEdgeRgb[0] - 2);
      expect(underPillRgb[0]).toBeLessThan(250);
      expectSmoothTail(
        await sampleScreenshotColumn(page, sampleX, chromeBottom - 2, geometry.dimEnd + 2),
        `chat ${profile.name}`,
      );

      const belowDimRgb = await sampleScreenshotPixel(page, sampleX, geometry.dimEnd + 4);
      expect(belowDimRgb[0]).toBeGreaterThan(245);
      expect(belowDimRgb[1]).toBeLessThan(15);
      expect(belowDimRgb[2]).toBeGreaterThan(160);
    });
  }
});
