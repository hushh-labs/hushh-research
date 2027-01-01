import { expect, test, type Page } from "./helpers/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

/**
 * The slow-reply notice, measured in a real browser: one toast, top-anchored
 * below the top bar, never over the composer (a phone with the
 * keyboard up included), equal side insets, a 16 pt glyph aligned with
 * the shared 44 pt close control, and the complete message in two lines at
 * most. At phone and desktop widths, light and dark, then
 * again with the text widened (CI's Linux fonts set about 1.5px wider).
 * Set SLOW_NOTICE_SHOT_DIR to also capture one screenshot per state at 393.
 */
let script: string;
let css: string;

const STATES = ["slow", "waking", "connecting", "busy", "unavailable"] as const;
const HALF_PX = 0.5;
const SAFE_TOP = 59;
const SAFE_BOTTOM = 34;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-chat-slow-notice-"));
  await build({
    configFile: false,
    logLevel: "error",
    oxc: { jsx: { runtime: "automatic" } },
    plugins: [{
      name: "fixture-css-candidates",
      transform(source, id) {
        if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id))
          for (const candidate of scanner.scanFiles([{ content: source, extension: "tsx" }])) candidates.add(candidate);
      },
    }],
    resolve: { alias: [{ find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root }] },
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
    build: {
      outDir, emptyOutDir: false,
      lib: { entry: path.join(root, "e2e/fixtures/agent-chat-slow-notice.tsx"), name: "Fixture", formats: ["iife"], fileName: () => "fixture.js" },
    },
  });
  script = fs.readFileSync(path.join(outDir, "fixture.js"), "utf8");
  const { compile } = await import("tailwindcss");
  const compiler = await compile(
    fs.readFileSync(path.join(root, "app/globals.css"), "utf8").replace(/^@source\s+[^;]+;\s*$/gm, ""),
    {
      base: path.join(root, "app"),
      loadStylesheet: async (id, base) => {
        const file = id === "tailwindcss" ? path.join(root, "node_modules/tailwindcss/index.css")
          : id === "tw-animate-css" ? path.join(root, "node_modules/tw-animate-css/dist/tw-animate.css")
            : path.resolve(base, id);
        return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
      },
    },
  );
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle();
});

async function open(page: Page, width: number, height: number, dark: boolean) {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: dark ? "dark" : "light" });
  await page.route("http://localhost/agent-chat-slow-notice", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html class="${dark ? "dark" : ""}" style="--app-safe-area-top:${SAFE_TOP}px;--app-safe-area-bottom:${SAFE_BOTTOM}px"><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${css}</style></head><body><div id="root"></div></body></html>`,
  }));
  await page.goto("http://localhost/agent-chat-slow-notice");
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
  await page.getByTestId("fixture-composer").waitFor();
}

async function showState(page: Page, state: (typeof STATES)[number]) {
  await page.evaluate((next) => window.slowNotice.show(next), state);
  const toast = page.getByTestId("agent-chat-slow-notice");
  await expect(toast).toHaveCount(1);
  await expect(toast.locator("[data-slow-notice-glyph]")).toHaveAttribute("data-slow-notice-glyph", state);
  // Settled: sonner measures, then places; wait for a stable box.
  await expect(async () => {
    const a = await toast.boundingBox();
    await page.waitForTimeout(50);
    const b = await toast.boundingBox();
    expect(a).toEqual(b);
  }).toPass();
}

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
type Geometry = {
  viewport: { width: number; height: number };
  scrollWidth: number;
  toastCount: number;
  toast: Box;
  composer: Box;
  icon: Box;
  close: Box;
  closeGlyph: Box;
  title: Box & { lines: number; clipped: boolean };
  liveRegion: string | null;
  safeTop: number;
};

async function measure(page: Page): Promise<Geometry> {
  return page.evaluate(() => {
    const box = (node: Element): { left: number; right: number; top: number; bottom: number; width: number; height: number } => {
      const r = node.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const text = (node: HTMLElement) => {
      const lineHeight = parseFloat(getComputedStyle(node).lineHeight);
      return {
        ...box(node),
        lines: Math.round(node.scrollHeight / lineHeight),
        clipped: node.scrollHeight > node.clientHeight + 1,
      };
    };
    const toast = document.querySelector("[data-testid='agent-chat-slow-notice']")!;
    const marker = document.createElement("div");
    marker.style.cssText = "position:fixed;top:var(--top-inset,0px)";
    document.body.append(marker);
    const safeTop = marker.getBoundingClientRect().top;
    marker.remove();
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      toastCount: document.querySelectorAll("[data-sonner-toast]").length,
      toast: box(toast),
      composer: box(document.querySelector("[data-testid='fixture-composer']")!),
      icon: box(toast.querySelector("[data-icon] svg")!),
      close: box(toast.querySelector("[data-close-button]")!),
      closeGlyph: box(toast.querySelector("[data-close-button] svg")!),
      title: text(toast.querySelector("[data-title]") as HTMLElement),
      liveRegion: document.querySelector("section[aria-live]")?.getAttribute("aria-live") ?? null,
      safeTop,
    };
  });
}

const centre = (b: Box) => b.top + b.height / 2;
const middle = (b: Box) => b.left + b.width / 2;

function assertGrid(g: Geometry, label: string) {
  expect.soft(g.toastCount, `${label}: one toast`).toBe(1);
  expect.soft(g.liveRegion, `${label}: announced politely`).toBe("polite");
  expect.soft(g.scrollWidth, `${label}: horizontal scroll`).toBeLessThanOrEqual(g.viewport.width + 1);

  // Placement: true top-center (safe-area + 8px mobile matching native iOS,
  // safe-area + 12px desktop), equal side insets, and well clear of the
  // composer (the keyboard-up viewport included).
  const expectedTopGap = g.viewport.width <= 600 ? 8 : 12;
  expect.soft(g.toast.top - g.safeTop, `${label}: safe-area gap`).toBeCloseTo(expectedTopGap, 0);
  expect.soft(Math.abs(g.toast.left - (g.viewport.width - g.toast.right)), `${label}: side insets`).toBeLessThanOrEqual(HALF_PX);
  if (g.viewport.width < 600) expect.soft(g.toast.left, `${label}: 16 pt gutter`).toBeCloseTo(16, 0);
  expect.soft(g.composer.top - g.toast.bottom, `${label}: clear of the composer`).toBeGreaterThanOrEqual(8);

  // The shared Sonner row has a 1px border, 13px leading padding, 8px
  // gaps and 5px trailing padding. The text flexes between the two controls.
  expect.soft(middle(g.icon) - g.toast.left, `${label}: glyph centre inset`).toBeCloseTo(22, 0);
  expect.soft(g.toast.right - middle(g.closeGlyph), `${label}: close centre inset`).toBeCloseTo(28, 0);
  expect.soft([g.icon.width, g.icon.height], `${label}: 16 pt glyph`).toEqual([16, 16]);
  expect.soft([g.close.width, g.close.height], `${label}: 44 pt close target`).toEqual([44, 44]);
  expect.soft(g.title.left - g.toast.left, `${label}: title left reserve`).toBeCloseTo(38, 0);
  expect.soft(g.toast.right - g.title.right, `${label}: title right reserve`).toBeCloseTo(58, 0);

  // The target sets the row height even when the title wraps to two lines.
  expect.soft(g.toast.height, `${label}: row height`).toBeCloseTo(56, 0);
  const padding = (56 - 20 * g.title.lines) / 2;
  expect.soft(g.title.top - g.toast.top, `${label}: top padding`).toBeCloseTo(padding, 0);
  expect.soft(g.toast.bottom - g.title.bottom, `${label}: bottom padding`).toBeCloseTo(padding, 0);
  const textCentre = centre(g.title);
  for (const [name, part] of [["glyph", g.icon], ["close", g.close]] as const) {
    expect.soft(Math.abs(centre(part) - textCentre), `${label}: ${name} centred`).toBeLessThanOrEqual(HALF_PX);
  }
  expect.soft(Math.round(g.toast.height) % 4, `${label}: 4 pt height`).toBe(0);

  // The complete message fits in at most two lines.
  expect.soft(g.title.lines, `${label}: title lines`).toBeLessThanOrEqual(2);
  expect.soft(g.title.clipped, `${label}: title clipped`).toBe(false);
}

const VIEWPORTS = [
  { width: 393, height: 852 },
  // An iPhone with the keyboard up: the composer rises, the notice stays top.
  { width: 393, height: 480 },
  { width: 1440, height: 900 },
] as const;

for (const dark of [false, true])
  for (const viewport of VIEWPORTS)
    test(`slow notice sits on the grid at ${viewport.width}x${viewport.height} ${dark ? "dark" : "light"}`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await open(page, viewport.width, viewport.height, dark);
      for (const state of STATES) {
        await showState(page, state);
        const label = `${viewport.width}x${viewport.height} ${dark ? "dark" : "light"} ${state}`;
        assertGrid(await measure(page), label);

        const shotDir = process.env.SLOW_NOTICE_SHOT_DIR;
        if (shotDir && viewport.width === 393 && viewport.height === 852) {
          fs.mkdirSync(shotDir, { recursive: true });
          await page.screenshot({
            path: path.join(shotDir, `slow-notice-${state}-393-${dark ? "dark" : "light"}.png`),
            animations: "disabled",
          });
        }
      }
      // Widened text (CI's Linux faces set wider): every state still fits whole.
      await page.addStyleTag({
        content: "[data-testid='agent-chat-slow-notice'] [data-title]{letter-spacing:0.3px}",
      });
      for (const state of STATES) {
        await showState(page, state);
        assertGrid(await measure(page), `${viewport.width}x${viewport.height} ${dark ? "dark" : "light"} ${state} widened`);
      }
      expect(errors).toEqual([]);
    });

test("one notice updates in place, closes by hand, and a dismissal holds for the turn", async ({ page }) => {
  await open(page, 393, 852, false);
  const toast = page.getByTestId("agent-chat-slow-notice");
  const turn = (script: string) => page.evaluate(script);

  await turn("window.slowNotice.controller.begin(); window.slowNotice.controller.signal({ kind: 'backend_strain', strain: 'unavailable' })");
  await expect(toast).toContainText("One is briefly unavailable");
  await turn("window.slowNotice.controller.signal({ kind: 'backend_strain', strain: 'busy' })");
  await expect(toast).toContainText("One is busy right now. Try again shortly.");
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(1);

  // Reduced motion: no transition, so nothing slides or bounces.
  const transition = await toast.evaluate((node) => getComputedStyle(node).transitionDuration);
  expect(transition.split(",").every((value) => parseFloat(value) === 0)).toBe(true);

  await toast.getByRole("button", { name: "Close toast" }).click();
  await expect(toast).toHaveCount(0);
  expect(await turn("window.slowNotice.dismissals")).toBe(1);
  expect(await turn("window.slowNotice.controller.visibleState")).toBeNull();

  // The same news again in this turn stays dismissed.
  await turn("window.slowNotice.controller.signal({ kind: 'backend_strain', strain: 'busy' })");
  await page.waitForTimeout(300);
  await expect(toast).toHaveCount(0);

  // A new turn's first reply leaves nothing behind; a quiet clear, no second toast.
  await turn("window.slowNotice.controller.finish('failed'); window.slowNotice.controller.begin(); window.slowNotice.controller.signal({ kind: 'activity' }); window.slowNotice.controller.finish('answered')");
  await page.waitForTimeout(300);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
});

for (const dark of [false, true])
  for (const width of [390, 1280])
    test(`Sonner close control at ${width} ${dark ? "dark" : "light"}`, async ({ page }) => {
      await open(page, width, width === 390 ? 844 : 800, dark);
      const toast = page.locator("[data-sonner-toast]");
      const close = toast.getByRole("button", { name: "Close toast" });
      for (const variant of ["default", "success", "info", "warning", "error", "action"] as const) {
        await page.evaluate((type) => window.slowNotice.showToast(type), variant);
        await expect(toast).toHaveAttribute("data-mounted", "true");
        await expect(close).toBeVisible();
        await expect(page.locator("[data-sonner-toaster]")).toHaveAttribute("data-sonner-theme", dark ? "dark" : "light");
        if (variant === "success" || variant === "error") {
          await expect(toast).toHaveAttribute("data-type", variant);
        }
        const metrics = await toast.evaluate((row) => {
          const button = row.querySelector("[data-close-button]")!;
          const svg = button.querySelector("svg")!;
          const frame = row.getBoundingClientRect();
          const target = button.getBoundingClientRect();
          const marker = document.createElement("div");
          marker.style.cssText = "position:fixed;top:var(--top-inset,0px)";
          document.body.append(marker);
          const safeTop = marker.getBoundingClientRect().top;
          marker.remove();
          const dock = document.querySelector("[data-testid=fixture-composer-shell]")!.getBoundingClientRect();
          const glyph = svg.getBoundingClientRect();
          const x = target.left + target.width / 2;
          const y = target.top + target.height / 2;
          const adjacent = row.querySelector("[data-action]") ?? row.querySelector("[data-content]")!;
          // Resolve CSS colors including OKLCH through the browser's sRGB canvas.
          const ctx = document.createElement("canvas").getContext("2d")!;
          const luminance = (color: string) => {
            ctx.fillStyle = color;
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, (value) => {
              const c = value / 255;
              return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
          };
          luminance(getComputedStyle(row).backgroundColor);
          const bg = luminance(getComputedStyle(button).backgroundColor);
          const fg = luminance(getComputedStyle(svg).stroke);
          return {
            topGap: frame.top - safeTop,
            bottomGap: dock.top - frame.bottom,
            overflow: Math.max(0, -frame.left, frame.right - innerWidth, frame.top - target.top,
              target.bottom - frame.bottom, frame.left - target.left, target.right - frame.right),
            contrast: (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05),
            target: [target.width, target.height],
            glyph: [glyph.width, glyph.height],
            radii: [row, button].map((node) => parseFloat(getComputedStyle(node).borderTopRightRadius)),
            insets: [target.top - frame.top, frame.right - target.right, frame.bottom - target.bottom],
            offsets: [glyph.left + glyph.width / 2 - x, glyph.top + glyph.height / 2 - y],
            gap: target.left - adjacent.getBoundingClientRect().right,
            hittable: ([[0, 0], [-21, 0], [21, 0], [0, -21], [0, 21]] as const).every(([dx, dy]) =>
              button.contains(document.elementFromPoint(x + dx, y + dy))),
          };
        });
        const shotDir = process.env.SONNER_SHOT_DIR;
        if (shotDir) {
          fs.mkdirSync(shotDir, { recursive: true });
          const name = path.join(shotDir, `${width}-${dark ? "dark" : "light"}-${variant}`);
          fs.writeFileSync(`${name}.json`, JSON.stringify(metrics, null, 2));
          if (variant === "action") await page.screenshot({ path: `${name}.png` });
        }
        const expectedTopGap = width <= 600 ? 8 : 12;
        expect.soft(metrics.topGap, variant).toBeCloseTo(expectedTopGap, 0);
        expect(metrics.bottomGap, variant).toBeGreaterThanOrEqual(8);
        expect(metrics.overflow, variant).toBe(0);
        expect(metrics.target, variant).toEqual([44, 44]);
        expect(metrics.glyph, variant).toEqual([16, 16]);
        expect(metrics.radii, variant).toEqual([20, 14]);
        for (const inset of metrics.insets) expect(inset, variant).toBeCloseTo(6, 0);
        for (const offset of metrics.offsets) expect(Math.abs(offset), variant).toBeLessThanOrEqual(HALF_PX);
        expect(metrics.gap, variant).toBeCloseTo(8, 0);
        expect(metrics.contrast, variant).toBeGreaterThanOrEqual(3);
        expect(metrics.hittable, variant).toBe(true);
        await close.click();
        await expect(toast).toHaveCount(0);
      }
      expect(await page.evaluate(() => window.slowNotice.undoCount)).toBe(0);
      await page.evaluate(() => window.slowNotice.showToast("action"));
      await toast.getByRole("button", { name: "Undo" }).click();
      await expect(toast).toHaveCount(0);
      expect(await page.evaluate(() => window.slowNotice.undoCount)).toBe(1);

      // Headerless routes must not reserve a phantom top bar. A bottom
      // override must instead follow the measured, safe-area-inclusive dock.
      await page.evaluate(() => {
        document.querySelector("[data-app-top-bar]")!.remove();
        const dock = document.querySelector("[data-testid=fixture-composer-shell]")!;
        document.documentElement.style.setProperty("--app-bottom-shell-height", `${dock.getBoundingClientRect().height}px`);
        window.slowNotice.showToast("default");
      });
      await expect(toast).toHaveAttribute("data-mounted", "true");
      const safeTop = await page.evaluate(() => {
        const marker = document.createElement("div");
        marker.style.cssText = "position:fixed;top:var(--top-inset,0px)";
        document.body.append(marker);
        const top = marker.getBoundingClientRect().top;
        marker.remove();
        return top;
      });
      expect((await toast.boundingBox())!.y - safeTop).toBeCloseTo(width <= 600 ? 8 : 12, 0);
      await close.click();
      await expect(toast).toHaveCount(0);
      await page.evaluate(() => window.slowNotice.showToast("bottom"));
      await expect(toast).toHaveAttribute("data-mounted", "true");
      const dock = (await page.getByTestId("fixture-composer-shell").boundingBox())!;
      const bottom = (await toast.boundingBox())!;
      expect(dock.y - bottom.y - bottom.height).toBeCloseTo(12, 0);
    });
