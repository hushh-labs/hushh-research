import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

/**
 * The secure login cards (save a login from Chat, send one to a person, open
 * one sent to you) on an iPhone, an iPad and a MacBook, light and dark, every
 * state. Each card stays inside the screen and its own surface, every control
 * is a 44 px target, phone inputs never trigger iOS focus zoom, long names
 * wrap instead of pushing the layout sideways, and a hidden password is never
 * on the page as text. Set VAULT_LOGIN_CARDS_SHOT_DIR to keep screenshots.
 */
let script: string;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vault-login-cards-"));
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
      lib: { entry: path.join(root, "e2e/fixtures/vault-login-cards.tsx"), name: "Fixture", formats: ["iife"], fileName: () => "fixture.js" },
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

type Card = "save" | "share" | "open";
const CARD_TEST_ID: Record<Card, string> = {
  save: "vault-login-save-card",
  share: "vault-login-share-card",
  open: "shared-login-card",
};
const FAKE_PASSWORD = ["c0rrect", "-horse-", "battery"].join("");

const DEVICES = [
  { name: "iphone", width: 393, height: 852, phone: true },
  { name: "ipad", width: 820, height: 1180, phone: false },
  { name: "macbook", width: 1440, height: 900, phone: false },
] as const;

async function open(page: Page, theme: "light" | "dark", card: Card) {
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
  await page.route("http://localhost/vault-login-cards**", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
  }));
  await page.goto(`http://localhost/vault-login-cards?card=${card}`);
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
  const cards = page.getByTestId(CARD_TEST_ID[card]);
  await expect(cards.first()).toBeVisible();
  return cards;
}

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error("element has no box");
  return bounds;
}

async function assertCard(page: Page, surface: Locator, label: string, phone: boolean) {
  const viewport = page.viewportSize()!;
  const outer = await box(surface);
  // Inside the screen with the page's 16 px gutter, and never wider than the reading column.
  expect(outer.x, `${label}: left gutter`).toBeGreaterThanOrEqual(15.5);
  expect(outer.x + outer.width, `${label}: right gutter`).toBeLessThanOrEqual(viewport.width - 15.5);
  expect(outer.width, `${label}: reading width`).toBeLessThanOrEqual(544.5);
  const padding = await surface.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft].map(parseFloat);
  });
  expect(padding, `${label}: 16 px insets`).toEqual([16, 16, 16, 16]);

  // Nothing inside escapes the surface sideways (long names and emails wrap or truncate inside).
  const escapes = await surface.evaluate((element) => {
    const frame = element.getBoundingClientRect();
    const out: string[] = [];
    for (const child of element.querySelectorAll<HTMLElement>("*")) {
      const rect = child.getBoundingClientRect();
      if (!rect.width || !rect.height || getComputedStyle(child).visibility === "hidden") continue;
      if (child.closest(".morphy-ripple-host") && child !== child.closest(".morphy-ripple-host")) continue;
      if (rect.left < frame.left - 0.5 || rect.right > frame.right + 0.5)
        out.push(`${child.tagName.toLowerCase()}.${(child.className || "").toString().slice(0, 40)} ${Math.round(rect.left)}-${Math.round(rect.right)} vs ${Math.round(frame.left)}-${Math.round(frame.right)}`);
    }
    return out;
  });
  expect(escapes, `${label}: nothing escapes the card`).toEqual([]);

  // Every control is a 44 px target.
  for (const control of await surface.locator("button, input, select, [role='radio'], a[href]").all()) {
    if (!(await control.isVisible())) continue;
    const bounds = await box(control);
    const name = (await control.getAttribute("aria-label")) ?? (await control.textContent())?.trim().slice(0, 30) ?? "";
    expect(bounds.height, `${label}: 44 px control "${name}"`).toBeGreaterThanOrEqual(43.5);
    if (await control.evaluate((node) => node.tagName === "BUTTON" && !node.textContent?.trim())) {
      expect(bounds.width, `${label}: 44 px icon button "${name}"`).toBeGreaterThanOrEqual(43.5);
      expect(name, `${label}: icon button has a name`).not.toBe("");
    }
  }

  // iPhone: focusing a field never zooms the page (16 px floor).
  if (phone) {
    for (const input of await surface.locator("input:not([type='radio']):not([type='checkbox']), select").all()) {
      if (!(await input.isVisible())) continue;
      const size = await input.evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
      expect(size, `${label}: input font floor`).toBeGreaterThanOrEqual(16);
    }
  }
}

for (const device of DEVICES)
  for (const theme of ["light", "dark"] as const)
    test(`login cards fit ${device.name} (${device.width}px), ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: device.width, height: device.height });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const shotDir = process.env.VAULT_LOGIN_CARDS_SHOT_DIR;
      for (const card of ["save", "share", "open"] as const) {
        const cards = await open(page, theme, card);
        const states = page.getByTestId("fixture-state");
        const count = await states.count();
        expect(count).toBeGreaterThan(3);
        for (let index = 0; index < count; index += 1) {
          const state = states.nth(index);
          const kind = await state.getAttribute("data-state");
          await assertCard(page, state.getByTestId(CARD_TEST_ID[card]), `${device.name} ${theme} ${card}:${kind}#${index}`, device.phone);
        }
        expect(await cards.count()).toBe(count);

        // A hidden password is a masked field or absent, never page text.
        const text = (await page.locator("main").textContent()) ?? "";
        const shownOnce = card === "open" ? 1 : 0;
        expect(text.split(FAKE_PASSWORD).length - 1, `${card}: password text only where shown`).toBeLessThanOrEqual(shownOnce);
        expect(text, `${card}: no em dash`).not.toMatch(/[—–]/);
        expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), `${card}: no sideways scroll`).toBe(false);

        if (shotDir) {
          fs.mkdirSync(shotDir, { recursive: true });
          // WebKit paints only what is on screen: grow the window for the picture, then put it back.
          const tall = Math.ceil((await box(page.locator("main"))).height) + 32;
          await page.setViewportSize({ width: device.width, height: Math.max(device.height, tall) });
          await page.locator("main").screenshot({
            path: path.join(shotDir, `${card}-${device.name}-${theme}-${testInfo.project.name}.png`),
            animations: "disabled",
          });
          await page.setViewportSize({ width: device.width, height: device.height });
        }
      }
      expect(errors).toEqual([]);
    });
