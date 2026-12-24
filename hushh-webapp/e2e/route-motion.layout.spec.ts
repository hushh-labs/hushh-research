import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

/**
 * One motion system, measured in a real browser: Profile drill-ins, modal
 * sheets and drawers move on the generated route springs, a drill-in is already
 * travelling when its click returns, and a bottom tab selects on touch-down.
 * JSDOM runs no transitions, so the unit tests cannot see any of this.
 *
 * Set ROUTE_MOTION_SHOT_DIR to also capture screenshots.
 */

let script: string;
let css: string;

test.use({ hasTouch: true });

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const { compile } = await import("tailwindcss");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "route-motion-"));
  await build({
    configFile: false,
    logLevel: "error",
    oxc: { jsx: { runtime: "automatic" } },
    plugins: [{
      name: "fixture-css-candidates",
      transform(source, id) {
        if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id))
          for (const candidate of scanner.scanFiles([{ content: source, extension: "tsx" }]))
            candidates.add(candidate);
      },
    }],
    resolve: { alias: { "@hushh/morphy": root + "/packages/morphy/src", "@": root } },
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/route-motion.tsx"),
        name: "Fixture",
        formats: ["iife"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = fs.readFileSync(path.join(outDir, "fixture.js"), "utf8");
  const compiler = await compile(
    fs.readFileSync(path.join(root, "app/globals.css"), "utf8").replace(/^@source\s+[^;]+;\s*$/gm, ""),
    {
      base: path.join(root, "app"),
      loadStylesheet: async (id, base) => {
        const packaged: Record<string, string> = {
          tailwindcss: "node_modules/tailwindcss/index.css",
          "tw-animate-css": "node_modules/tw-animate-css/dist/tw-animate.css",
        };
        const file = packaged[id] ? path.join(root, packaged[id]) : path.resolve(base, id);
        return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
      },
    },
  );
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle();
  fs.rmSync(outDir, { recursive: true, force: true });
});

async function open(page: Page, width: number, dark: boolean) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width, height: 844 });
  await page.route("http://localhost/route-motion", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html class="${dark ? "dark" : ""}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
  }));
  await page.goto("http://localhost/route-motion");
  await page.addScriptTag({ content: script });
  await page.getByText("Profile root").waitFor();
  return errors;
}

/** The authored spring, in ms, exactly as the stylesheet resolves it. */
const springMs = (page: Page, name: "push" | "pop" | "modal") => page.evaluate((spring) => {
  const value = getComputedStyle(document.documentElement).getPropertyValue(`--morphy-spring-route-${spring}-duration`).trim();
  return Number.parseFloat(value) * (value.endsWith("ms") ? 1 : 1000);
}, name);

/** The longest running motion on an element, in ms. */
const motionMs = (page: Page, selector: string) => page.evaluate((target) => {
  // A finished entrance still holds its last frame, so ask what is running.
  const running = document.querySelector(target)!.getAnimations().filter(({ playState }) => playState === "running");
  return Math.max(0, ...running.map((animation) => Number(animation.effect!.getComputedTiming().duration)));
}, selector);

async function shot(page: Page, name: string) {
  const dir = process.env.ROUTE_MOTION_SHOT_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

for (const width of [390, 1280]) for (const dark of [false, true]) {
  test(`shares the route springs at ${width}px ${dark ? "dark" : "light"}`, async ({ page }) => {
    const errors = await open(page, width, dark);
    const label = `${width}-${dark ? "dark" : "light"}`;
    const [push, pop, modal] = await Promise.all([springMs(page, "push"), springMs(page, "pop"), springMs(page, "modal")]);

    const toggle = page.getByRole("button", { name: "Toggle detail" });
    const readStack = () => toggle.evaluate((button: HTMLButtonElement) => {
      button.click();
      // A discrete click commits before the task ends, so read it right after.
      return new Promise<{ properties: string[]; duration: number; left: number; width: number }>((resolve) =>
        queueMicrotask(() => {
          const screen = document.querySelector<HTMLElement>('[data-profile-stack-screen="security"]')!;
          const running = screen.getAnimations() as CSSTransition[];
          const stack = screen.closest("[data-profile-stack]")!.getBoundingClientRect();
          resolve({
            properties: running.map((animation) => animation.transitionProperty).sort(),
            duration: Number(running[0]?.effect!.getComputedTiming().duration ?? 0),
            left: screen.getBoundingClientRect().left - stack.left,
            width: stack.width,
          });
        }));
    });
    const opened = await readStack();
    expect(opened.properties).toEqual(["opacity", "transform"]);
    expect(opened.duration).toBeCloseTo(push, 0);
    expect(opened.left).toBeGreaterThan(opened.width * 0.9);
    const detail = page.locator('[data-profile-stack-screen="security"]');
    await expect.poll(() => detail.evaluate((node) => node.getAnimations().length)).toBe(0);
    const [detailBox, stackBox] = [await detail.boundingBox(), await page.locator("[data-profile-stack]").boundingBox()];
    expect(detailBox!.x).toBeCloseTo(stackBox!.x, 0);
    expect(detailBox!.width).toBeCloseTo(stackBox!.width, 0);
    await shot(page, `detail-${label}`);
    const closed = await readStack();
    expect(closed.duration).toBeCloseTo(pop, 0);
    await expect(detail).toHaveCount(0);

    await page.getByRole("button", { name: "Open sheet" }).click();
    const sheet = page.locator('[data-slot="sheet-content"]');
    await sheet.waitFor();
    expect(await sheet.evaluate((node) => Number.parseFloat(getComputedStyle(node).animationDuration) * 1000)).toBeCloseTo(modal, 0);
    expect(await page.locator('[data-slot="sheet-overlay"]').evaluate((node) => Number.parseFloat(getComputedStyle(node).animationDuration) * 1000)).toBeCloseTo(modal, 0);
    await expect.poll(() => motionMs(page, '[data-slot="sheet-content"]')).toBe(0);
    const box = (await sheet.boundingBox())!;
    expect(box.y + box.height).toBeCloseTo(844, 0);
    await shot(page, `sheet-${label}`);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    await page.getByRole("button", { name: "Open drawer" }).click();
    const drawer = page.locator('[data-slot="drawer-content"]');
    await drawer.waitFor();
    // Vaul's own 500 ms sheet is injected later in the cascade; it must lose.
    expect(await drawer.evaluate((node) => Number.parseFloat(getComputedStyle(node).animationDuration) * 1000)).toBeCloseTo(modal, 0);
    await expect.poll(() => motionMs(page, '[data-slot="drawer-content"]')).toBe(0);
    await shot(page, `drawer-${label}`);
    expect(errors).toEqual([]);
  });
}

test("a tab selects while the finger is still down, and a sheet follows a flick away", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Raw touch input needs the Chrome DevTools protocol");
  const errors = await open(page, 390, false);
  const client = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", x = 0, y = 0) =>
    client.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" || type === "touchCancel" ? [] : [{ x, y }] });

  const feed = page.getByRole("radio", { name: "Feed" });
  const target = (await feed.boundingBox())!;
  const centre = [target.x + target.width / 2, target.y + target.height / 2] as const;
  await touch("touchStart", ...centre);
  await expect(feed).toHaveAttribute("aria-checked", "true");
  await touch("touchCancel");
  await expect(page.getByRole("radio", { name: "Chat" })).toHaveAttribute("aria-checked", "true");
  await page.touchscreen.tap(...centre);
  await expect(feed).toHaveAttribute("aria-checked", "true");

  await page.getByRole("button", { name: "Open sheet" }).click();
  const sheet = page.locator('[data-slot="sheet-content"]');
  await sheet.waitFor();
  await expect.poll(() => motionMs(page, '[data-slot="sheet-content"]')).toBe(0);
  const grip = (await page.locator('[data-slot="sheet-drag-handle"]').boundingBox())!;
  const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
  const rest = (await sheet.boundingBox())!.y;

  await touch("touchStart", x, y);
  await touch("touchMove", x, y + 30);
  expect((await sheet.boundingBox())!.y).toBeCloseTo(rest + 30, 0);
  await page.waitForTimeout(150);
  await touch("touchEnd");
  await expect.poll(async () => Math.round((await sheet.boundingBox())!.y)).toBe(Math.round(rest));

  await touch("touchStart", x, y);
  await touch("touchMove", x, y + 60);
  await touch("touchMove", x, y + 160);
  await touch("touchEnd");
  await expect(sheet).toHaveCount(0);
  expect(errors).toEqual([]);
});
