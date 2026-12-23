import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

/** Production Mail status card and retained pager: equal typography, padding,
 * connection action and status tone in Overview, Follow-ups and Receipts. */
let script: string;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-kyc-connect-"));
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
      copyPublicDir: false,
      outDir, emptyOutDir: false,
      lib: { entry: path.join(root, "e2e/fixtures/mail-kyc-connect.tsx"), name: "Fixture", formats: ["iife"], fileName: () => "fixture.js" },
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
  const moduleCss = fs.readdirSync(outDir)
    .filter((file) => file.endsWith(".css"))
    .map((file) => fs.readFileSync(path.join(outDir, file), "utf8"))
    .join("\n");
  css = stripAppFontFaces(compiler.build([...candidates])) + moduleCss + productFontStyle();
});

// next-themes (attribute="class") puts `light` or `dark` on <html>; the flat
// Morphy card tokens at phone width are scoped to exactly those classes.
async function open(page: Page, theme: "light" | "dark", revoked = false) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("http://localhost/mail-kyc-connect**", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html class="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
  }));
  await page.goto(`http://localhost/mail-kyc-connect${revoked ? "?revoked" : ""}`);
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
}

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error("element has no box");
  return bounds;
}

async function cardGeometry(card: Locator) {
  return card.evaluate((element) => {
    const heading = element.querySelector("h2")!;
    const button = element.querySelector("button")!;
    const label = element.querySelector("p")!;
    const cardStyle = getComputedStyle(element);
    const headingStyle = getComputedStyle(heading);
    const buttonStyle = getComputedStyle(button);
    const labelStyle = getComputedStyle(label);
    const bounds = element.getBoundingClientRect();
    const buttonBounds = button.getBoundingClientRect();
    return {
      x: bounds.x, width: bounds.width, height: bounds.height,
      padding: [cardStyle.paddingTop, cardStyle.paddingRight, cardStyle.paddingBottom, cardStyle.paddingLeft],
      radius: cardStyle.borderRadius, background: cardStyle.backgroundColor, border: cardStyle.borderColor,
      heading: [headingStyle.fontFamily, headingStyle.fontSize, headingStyle.lineHeight, headingStyle.fontWeight],
      label: [labelStyle.fontSize, labelStyle.lineHeight, labelStyle.fontWeight],
      button: [buttonStyle.fontFamily, buttonStyle.fontSize, buttonStyle.lineHeight, buttonStyle.fontWeight],
      buttonWidth: buttonBounds.width, buttonHeight: buttonBounds.height,
      buttonCenter: Math.abs(buttonBounds.x + buttonBounds.width / 2 - (bounds.x + bounds.width / 2)),
    };
  });
}

for (const theme of ["light", "dark"] as const)
  for (const [width, height] of [[320, 780], [393, 852], [768, 1024], [1440, 900]] as const)
    for (const revoked of [false, true])
      test(`Mail connection card matches all tabs at ${width}px, ${theme}, ${revoked ? "revoked" : "disconnected"}`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height });
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await open(page, theme, revoked);
        await expect(page.getByRole("tab", { name: "Overview", exact: true })).toHaveAttribute("aria-selected", "true");
        const action = revoked ? "Reconnect Gmail" : "Connect Gmail";
        const overview = page.getByRole("tabpanel", { name: "Overview", exact: true });
        // Selected state precedes Embla positioning its retained initial pane.
        expect(await page.evaluate(() => innerWidth)).toBe(width);
        await expect.poll(async () => Math.abs((await box(overview)).x -
          (await box(page.locator("[data-swipe-views-root='true']"))).x),
        ).toBeLessThanOrEqual(0.5);
        const baseline = await cardGeometry(overview.getByTestId("mail-connection-status"));
        expect(baseline.buttonHeight).toBeGreaterThanOrEqual(44);
        expect(baseline.buttonCenter).toBeLessThanOrEqual(0.5);
        expect(Math.abs(baseline.x - (width - baseline.x - baseline.width))).toBeLessThanOrEqual(0.5);
        await expect(overview.getByRole("heading", { name: revoked ? "Reconnect Gmail" : "Gmail not connected", exact: true })).toBeVisible();
        if (revoked) await expect(overview).toContainText("Refresh access to keep receipts syncing.");

        for (const view of ["Follow-ups", "Receipts", "Overview"]) {
          await page.getByRole("tab", { name: view, exact: true }).click();
          const panel = page.getByRole("tabpanel", { name: view, exact: true });
          const card = panel.getByTestId("mail-connection-status");
          await expect(card).toBeVisible();
          const button = page.getByRole("button", { name: action, exact: true });
          await expect(button).toHaveCount(1);
          // Compare rendered geometry and type against the Overview card at the same viewport.
          await expect.poll(() => cardGeometry(card)).toEqual(baseline);
        }
        await page.getByRole("button", { name: action, exact: true }).click();
        await expect(page.getByTestId("kyc-connects")).toHaveText("1");
        await page.addStyleTag({ content: "[data-testid='mail-connection-status']{letter-spacing:0.3px}" });
        expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
        expect(errors).toEqual([]);
        testInfo.annotations.push({ type: "geometry", description: JSON.stringify(baseline) });
        const shotDir = process.env.MAIL_KYC_SHOT_DIR;
        if (shotDir && revoked) {
          fs.mkdirSync(shotDir, { recursive: true });
          await page.screenshot({ path: path.join(shotDir, `mail-kyc-connect-${width}-${theme}.png`), fullPage: false });
        }
      });

test("leaving Overview retains its pane and limits Connect to the active tab", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await open(page, "light");
  await expect(page.getByRole("tabpanel", { name: "Overview" }).getByTestId("mail-connection-status")).toBeVisible();
  await page.getByRole("tab", { name: "Follow-ups" }).click();
  await expect(page.getByRole("tabpanel", { name: "Follow-ups" })).toBeVisible();
  const inactive = page.locator("#top-shell-gmail-workspace-panel-overview");
  await expect(inactive).toHaveAttribute("inert", "");
  await expect(inactive).toHaveAttribute("aria-hidden", "true");
  await expect(page.getByRole("button", { name: "Connect Gmail", exact: true })).toHaveCount(1);
  await expect(page.getByTestId("kyc-connects")).toHaveText("0");
});

test("Mail keeps explicit tab selection during sideways drag and receipt scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await open(page, "light");
  const receipts = page.getByRole("tab", { name: "Receipts", exact: true });
  await receipts.click();
  await expect(receipts).toHaveAttribute("aria-selected", "true");
  const pane = page.getByRole("tabpanel", { name: "Receipts" });
  await expect(pane).toBeVisible();
  const rail = page.getByTestId("receipt-rail");
  await rail.scrollIntoViewIfNeeded();
  const bounds = await box(rail);
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + bounds.width - 30, y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 30, y, { steps: 12 });
  await page.mouse.up();
  await expect(receipts).toHaveAttribute("aria-selected", "true");

  await rail.evaluate((element) => { element.scrollLeft = 200; });
  await expect.poll(() => rail.evaluate((element) => element.scrollLeft)).toBe(200);
  await expect(receipts).toHaveAttribute("aria-selected", "true");

  await receipts.press("Home");
  await expect(page.getByRole("tabpanel", { name: "Overview" })).toBeVisible();
  await expect(page.getByTestId("kyc-connects")).toHaveText("0");
  await expect(page.getByText("Connect Gmail to set up receipts and KYC requests.")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--top-shell-tab-swipe-gmail-workspace-position"))).toBe("");
});
