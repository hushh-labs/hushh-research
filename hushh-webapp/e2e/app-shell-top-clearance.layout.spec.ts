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
import { ONE_TURN_PHASE_LABELS } from "../components/agent/one-thinking-indicator";
import { one, read } from "./fixtures/agent-surface-extraction";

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
        <div data-heavy-heading-probe style="margin-top:8px;height:360px;width:100%;background:#ff00aa;"></div>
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

/** One screenshot, then the probe hue (red minus green) of every CSS pixel row in [y0, y1] at x. */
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
      const hues: number[] = [];
      for (let y = from; y <= to; y += 1) {
        const [red, green] = ctx.getImageData(Math.round(px * scaleX), Math.round(y * scaleY), 1, 1).data;
        hues.push(red! - green!);
      }
      return hues;
    },
    { base64: pngBase64, px: x, from: Math.round(y0), to: Math.round(y1) },
  );
}

/**
 * The top dissolve must read as a gradient, not a line. Sampled on the #ff00aa
 * probe from the screen edge to just past the dissolve's end:
 *   - the content only gets clearer (never a darker or paler band),
 *   - the 10% to 90% rise spans the expected portion of the feather,
 *   - it lands softly: the last 4px before fully clear carry at most 12% of
 *     the change.
 */
function expectSmoothTail(hues: number[], label: string, minimumRisePx = 48) {
  const detail = `${label} (${hues.join(",")})`;
  const steps = hues.slice(1).map((value, i) => value - hues[i]!);
  expect(Math.min(...steps), `${detail}: fades back again`).toBeGreaterThanOrEqual(-4);
  const low = Math.min(...hues);
  const high = Math.max(...hues);
  const total = high - low;
  expect(total, `${detail}: no dissolve`).toBeGreaterThan(150);
  const at10 = hues.findIndex((value) => value >= low + total * 0.1);
  const at90 = hues.findIndex((value) => value >= low + total * 0.9);
  expect(at90 - at10, `${detail}: 10-90% rise is a hard edge`).toBeGreaterThanOrEqual(minimumRisePx);
  const clear = hues.findIndex((value) => value >= high - 1);
  expect(clear, `${detail}: never reaches clear content`).toBeGreaterThanOrEqual(4);
  expect(hues[clear]! - hues[clear - 4]!, `${detail}: lands on a line`).toBeLessThanOrEqual(total * 0.12);
}

/** How much of the #ff00aa probe still shows: 255 is clear, 0 is the neutral page color. */
function hue(rgb: readonly number[]): number {
  return rgb[0]! - rgb[1]!;
}

/** Feather of the shared top dissolve: 85% of the chrome height, 52 to 72px. */
function topVeilFeather(chromeBottom: number): number {
  return Math.min(72, Math.max(52, chromeBottom * 0.85));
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

        // 1. At the screen edge the content has melted almost into the page color,
        //    yet a trace of its hue remains: a dissolve, never an opaque curtain.
        const topEdgeRgb = await sampleScreenshotPixel(page, profile.width / 2, 6);
        const label = `${shellLabel} ${profile.name}`;
        expect(hue(topEdgeRgb), `${label}: opaque curtain at y=6 (${topEdgeRgb})`).toBeGreaterThan(6);
        expect(hue(topEdgeRgb), `${label}: content not dissolved at y=6 (${topEdgeRgb})`).toBeLessThan(48);

        // 2. There is no flat plateau: content is already clearer halfway down the
        //    chrome, and clearer again at its bottom.
        const midDissolveRgb = await sampleScreenshotPixel(
          page,
          profile.width / 2,
          Math.round(geometry.solidHeight * 0.5),
        );
        const chromeBottomRgb = await sampleScreenshotPixel(
          page,
          profile.width / 2,
          Math.round(geometry.solidHeight - 2),
        );
        expect(hue(midDissolveRgb), `${label}: flat plateau`).toBeGreaterThan(hue(topEdgeRgb) + 10);
        expect(hue(chromeBottomRgb), `${label}: flat plateau`).toBeGreaterThan(hue(midDissolveRgb) + 10);

        // 3. From the screen edge to the dissolve's end the content clears
        //    smoothly: no visible line at any row.
        expectSmoothTail(
          await sampleScreenshotColumn(page, profile.width / 2, 6, dimEnd + 2),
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

  for (const profile of [
    ...PROFILES,
    { name: "web narrow dark", htmlClass: "dark", topInsetPx: 0, width: 390 },
    { name: "web wide light", htmlClass: "", topInsetPx: 0, width: 1280 },
  ]) {
    test(`Agent One Chat veil follows the identity pill through expansion (${profile.name})`, async ({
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

      const header = await page.$(".agent-chat-header");
      await page.evaluate(publishOneHeaderPillGeometry, header as unknown as HTMLElement);
      await page.evaluate(() => {
        const section = document.querySelector<HTMLElement>('[data-one-chat-split-section="true"]')!;
        const viewport = document.querySelector<HTMLElement>('[data-one-transcript-viewport="true"]')!;
        const probe = document.querySelector<HTMLElement>("[data-chat-probe]")!;
        viewport.scrollTop = Math.max(0, probe.getBoundingClientRect().top);
        section.style.setProperty("--infinity-shell-top-edge", "1");
      });
      // The veil fades in over 180ms; sample only once it has settled.
      await expect
        .poll(() =>
          page.evaluate(
            () => getComputedStyle(document.querySelector<HTMLElement>(".agent-chat-header")!, "::before").opacity,
          ),
        )
        .toBe("1");

      const expectedBarHeight = profile.width >= 640 ? 63 : 56;
      const expectedSafeTop = profile.htmlClass.includes("native-ios")
        ? Math.max(64, profile.topInsetPx)
        : profile.topInsetPx;
      const sampleX = Math.round(profile.width * 0.12);
      let previous = 0;
      for (const progress of [1, 0.5, 0]) {
        const geometry = await page.evaluate((compact) => {
          const header = document.querySelector<HTMLElement>(".agent-chat-header")!;
          const identity = header.querySelector<HTMLElement>('[data-agent-chat-header-region="identity"]')!;
          const pill = identity.querySelector<HTMLElement>("[data-agent-chat-identity-pill]")!;
          for (const node of [header, identity]) node.style.setProperty("--one-header-compact", String(compact));
          return {
            pillTop: header.style.getPropertyValue("--one-header-pill-top"),
            pillBottom: pill.getBoundingClientRect().bottom,
            dimEnd: header.getBoundingClientRect().top + parseFloat(getComputedStyle(header, "::before").height),
          };
        }, progress);
        expect(geometry.pillTop).toMatch(/^\d+px$/);
        const chromeBottom = Math.max(expectedBarHeight + expectedSafeTop, geometry.pillBottom);
        expect(geometry.dimEnd).toBeCloseTo(chromeBottom + topVeilFeather(chromeBottom), 0);
        expect(geometry.dimEnd).toBeGreaterThan(previous);
        previous = geometry.dimEnd;

        // The same dissolve as the app bar: a trace of the content at the screen
        // edge, clearer behind the pill, and no solid block ending at its bottom.
        const label = `chat ${profile.name} at ${progress}`;
        const hues = await sampleScreenshotColumn(page, sampleX, 6, geometry.dimEnd + 2);
        const mid = hues[Math.round(chromeBottom * 0.5) - 6]!;
        expect(hues[0]!, `${label}: opaque curtain`).toBeGreaterThan(6);
        expect(hues[0]!, `${label}: content not dissolved`).toBeLessThan(48);
        expect(mid, `${label}: flat plateau`).toBeGreaterThan(hues[0]! + 10);
        expect(hues[Math.round(chromeBottom) - 8]!, `${label}: flat plateau`).toBeGreaterThan(mid + 10);
        expectSmoothTail(hues, label);
      }
      const belowDimRgb = await sampleScreenshotPixel(page, sampleX, previous + 4);
      expect(belowDimRgb[0]).toBeGreaterThan(245);
      expect(belowDimRgb[1]).toBeLessThan(15);
      expect(belowDimRgb[2]).toBeGreaterThan(160);
    });
  }
});

test.describe("chat header pill width", () => {
  // The statuses of an ordinary reply. Working ones carry the 12px spinner.
  const STATUSES = [
    { text: "Ready", working: false },
    { text: ONE_TURN_PHASE_LABELS.waking, working: true },
    { text: ONE_TURN_PHASE_LABELS.thinking, working: true },
    { text: "Writing…", working: true },
    { text: "Finishing…", working: false },
    { text: "Done", working: false },
  ];
  // Read from ChatAgentSubtitle, so a layout change there is measured here.
  const BUBBLE = "components/agent/workspace/agent-bubble.tsx";
  const subtitle = read(BUBBLE).split("export function ChatAgentSubtitle")[1]!.split("\n}\n")[0]!;
  const shipped = (pattern: RegExp, what: string) => one(subtitle, pattern, what, BUBBLE)[1]!;
  const STATUS = shipped(/data-testid="agent-chat-header-status" className="([^"]+)"/, "status line class");
  const LINE = shipped(/<span className=\{`([^$`]+) \$\{visible/, "status row class");
  const MARK = shipped(/display\.working \? <span className="([^"]+)">/, "status mark class");
  const WORDS = shipped(/<span className="([^"]+)">\{display\.text\}/, "status words class");

  for (const layout of ["portrait", "compact"] as const) {
    for (const width of [390, 1280]) {
      test(`holds one width and centers the visible status through a reply (${layout}, ${width}px)`, async ({ page }) => {
        const headers = STATUSES.map(
          ({ text, working }) => `<div class="agent-chat-header relative flex items-center justify-between gap-3 px-4" data-agent-header-layout="${layout}"${layout === "portrait" ? ' data-one-centered-header="true"' : ""}>
              <div data-agent-chat-header-region="identity" class="flex min-w-0 flex-1 items-center gap-3 overflow-x-clip">
                <div data-agent-chat-brand-tile class="h-11 w-11 shrink-0">
                  ${working ? '<span data-one-presence-artwork="working" class="block size-full"></span>' : ""}
                </div>
                <div data-agent-chat-identity-pill="true" class="min-w-0">
                  <div class="truncate text-base font-semibold leading-5">One</div>
                  <p class="${STATUS}"><span class="${LINE}">${working ? `<span class="${MARK}"><svg class="size-3 shrink-0"></svg></span>` : ""}<span data-words class="${WORDS}">${text}</span></span></p>
                </div>
              </div>
            </div>`,
        ).join("");
        const css = await buildStylesheet(headers.split(/[\s"]+/));
        await page.setViewportSize({ width, height: 844 });
        await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>${css}</style><style>${productFontStyle()}</style></head><body>${headers}</body></html>`);
        await awaitProductFont(page);
        const pills = await page.locator("[data-agent-chat-identity-pill]").evaluateAll((all) => all.map((pill) => {
          const box = pill.getBoundingClientRect();
          const words = pill.querySelector("[data-words]")!.getBoundingClientRect();
          const mark = pill.querySelector("svg")?.getBoundingClientRect();
          const portrait = pill.previousElementSibling!.getBoundingClientRect();
          const artwork = pill.previousElementSibling!.firstElementChild?.getBoundingClientRect();
          const center = box.left + box.width / 2;
          return {
            width: box.width,
            statusOffset: Math.abs(((mark?.left ?? words.left) + words.right) / 2 - center),
            portraitOffset: Math.abs(portrait.left + portrait.width / 2 - center),
            // Alpha-weighted center of the compact working poster.
            artworkOffset: artwork ? Math.abs(artwork.left + artwork.width * (139 / 256) - center) : 0,
          };
        }));
        expect(pills).toHaveLength(STATUSES.length);
        const widths = pills.map((pill) => pill.width);
        expect(Math.max(...widths) - Math.min(...widths), widths.join(", ")).toBeLessThan(0.5);
        for (const pill of pills) {
          expect(pill.statusOffset).toBeLessThan(1);
          if (layout === "portrait") {
            expect(pill.portraitOffset).toBeLessThan(1);
            expect(pill.artworkOffset).toBeLessThan(1);
          }
        }
      });
    }
  }
});
