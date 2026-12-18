import { mountBrowserFixtureModule, readBrowserFixtureModule, type BrowserFixtureModule } from "./fixtures/browser-fixture-module";
import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";
const STUBBED = ["next/navigation", "@/lib/one-location/service", "@/lib/one-location/location-grant-memory", "@/lib/one-location/saved-locations", "@/lib/one-location/visit-notes", "@/lib/observability/location-events", "@/lib/agent/local-onboarding-actions"];
let script: BrowserFixtureModule;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-in-task-"));
  const boundaries = path.join(root, "e2e/fixtures/check-in-task-boundaries.tsx");
  await build({
    configFile: false,
    logLevel: "error",
    oxc: { jsx: { runtime: "automatic" } },
    plugins: [
      {
        name: "fixture-css-candidates",
        transform(source, id) {
          if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id))
            for (const candidate of scanner.scanFiles([
              { content: source, extension: "tsx" },
            ]))
              candidates.add(candidate);
        },
      },
    ],
    resolve: {
      alias: [
        ...STUBBED.map((find) => ({ find, replacement: boundaries })),
        { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
      ],
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env.NEXT_PUBLIC_APP_URL": JSON.stringify("https://one.example"),
      "process.env": JSON.stringify({
        NEXT_PUBLIC_FIREBASE_API_KEY: "synthetic-fixture-key",
        NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "synthetic.example.test",
        NEXT_PUBLIC_FIREBASE_PROJECT_ID: "synthetic-fixture",
        NEXT_PUBLIC_FIREBASE_APP_ID: "synthetic-fixture-app",
      }),
    },
    build: {
      copyPublicDir: false,
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/check-in-task.tsx"),
        name: "Fixture",
        formats: ["es"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = readBrowserFixtureModule(outDir, "fixture.js");
  const { compile } = await import("tailwindcss");
  const compiler = await compile(
    fs
      .readFileSync(path.join(root, "app/globals.css"), "utf8")
      .replace(/^@source\s+[^;]+;\s*$/gm, ""),
    {
      base: path.join(root, "app"),
      loadStylesheet: async (id, base) => {
        const file =
          id === "tailwindcss"
            ? path.join(root, "node_modules/tailwindcss/index.css")
            : id === "tw-animate-css"
              ? path.join(root, "node_modules/tw-animate-css/dist/tw-animate.css")
              : path.resolve(base, id);
        return {
          path: file,
          base: path.dirname(file),
          content: fs.readFileSync(file, "utf8"),
        };
      },
    },
  );
  css =
    stripAppFontFaces(compiler.build([...candidates])) +
    productFontStyle() +
    fs
      .readdirSync(outDir)
      .filter((name) => name.endsWith(".css"))
      .map((name) => fs.readFileSync(path.join(outDir, name), "utf8"))
      .join("\n");
  const { transform } = await import("lightningcss");
  css = transform({ filename: "check-in-task.css", code: Buffer.from(css), minify: true }).code.toString();
});


for (const width of [320, 393, 1024]) {
  test(`Check-in tasks use the shared sizing at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.setContent(`<html><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await awaitProductFont(page);
    await mountBrowserFixtureModule(page, script);
    const panel = page.getByTestId("one-location-nearby-check-in-sheet");
    await expect(panel.getByRole("heading", { name: "Check in nearby", exact: true })).toHaveCSS("font-size", "20px");
    await expect(panel.getByRole("heading", { name: "Check in nearby", exact: true })).toHaveCSS("line-height", "28px");
    const close = panel.getByRole("button", { name: "Close", exact: true });
    // Measure both boxes in one frame while the shared sheet may be entering.
    const centerOffset = await panel.evaluate(node => {
      const title = node.querySelector('[data-slot="sheet-title"]')!.getBoundingClientRect();
      const close = node.querySelector('[data-slot="sheet-close"]')!.getBoundingClientRect();
      return Math.abs(title.y + title.height / 2 - close.y - close.height / 2);
    });
    expect(centerOffset).toBeLessThanOrEqual(2);
    await close.hover();
    await expect(close).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    expect(await close.evaluate(node => getComputedStyle(node, "::before").backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
    await expect(panel.getByRole("heading", { name: "You’re checked in", exact: true })).toHaveCSS("font-size", "14px");
    const leaving = panel.getByRole("button", { name: "Leave check-in", exact: true });
    await expect(leaving).toHaveCSS("height", "44px");
    await expect(leaving).toHaveCSS("font-size", "13px");
    await expect(leaving).toHaveCSS("line-height", "20px");
    const venue = panel.getByText("A long test venue name, Building Nine, Riverside Business Centre");
    await expect(venue).toHaveCSS("white-space", "normal");
    const contained = await venue.evaluate(node => {
      const panel = node.closest('[data-testid="one-location-nearby-check-in-sheet"]')!;
      return node.getBoundingClientRect().right <= panel.getBoundingClientRect().right;
    });
    expect(contained).toBe(true);
    await panel.getByRole("button", { name: "Add time", exact: true }).click();
    const more = page.getByRole("button", { name: "30 min more", exact: true });
    const extension = page.getByRole("heading", { name: "Add time", exact: true });
    await expect(extension).toHaveCSS("font-size", "20px");
    await expect(extension).toHaveCSS("line-height", "28px");
    await expect(more).toHaveCSS("height", "44px");
    await expect(more).toHaveCSS("font-size", "13px");
    const timeDialog = page.getByRole("dialog", { name: "Add time" });
    const geometry = await timeDialog.evaluate(node => {
      const close = node.querySelector('button[aria-label="Close"]')!.getBoundingClientRect();
      const options = [...node.querySelectorAll("button")].filter(button => /min more|hour more/.test(button.textContent ?? ""));
      const [left, right] = options.map(button => button.getBoundingClientRect());
      return { above: close.bottom <= Math.min(left.top, right.top), widthDelta: Math.abs(left.width - right.width) };
    });
    expect(geometry.above).toBe(true);
    expect(geometry.widthDelta).toBeLessThanOrEqual(1);
    await more.click();
    await expect(page.locator("body")).toHaveAttribute("data-extended", "true");
    await expect(extension).toBeHidden();
    await expect(panel.getByRole("heading", { name: "You’re checked in", exact: true })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`check-in-task-${width}.png`), animations: "disabled" });
  });
}

for (const scene of ["sheet", "dialog", "drawer"]) {
  test(`Task ${scene} close has one hover surface`, async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setContent(`<html><head><style>${css}</style></head><body data-scene="${scene}"><div id="root"></div></body></html>`);
    await mountBrowserFixtureModule(page, script);
    const close = page.getByRole("button", { name: "Close", exact: true });
    await expect(close).toBeVisible();
    await close.hover();
    await close.click({ trial: true });
    await expect(close).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const disk = await close.evaluate(node => {
      const style = getComputedStyle(node, "::before");
      return { width: style.width, height: style.height, background: style.backgroundColor };
    });
    expect(disk.width).toBe("28px");
    expect(disk.height).toBe("28px");
    expect(disk.background).not.toBe("rgba(0, 0, 0, 0)");
    await page.screenshot({ path: test.info().outputPath(`close-${scene}.png`), animations: "disabled" });
    await close.click();
    await expect(page.getByRole("heading", { name: "Invite code", exact: true })).toBeHidden();
  });
}

for (const width of [393, 1024]) {
  test(`Check-in duration uses a thin blue border at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.setContent(`<html><head><style>${css}</style></head><body data-scene="setup"><div id="root"></div></body></html>`);
    await mountBrowserFixtureModule(page, script);
    const duration = page.getByRole("combobox", { name: "Visible for" });
    await expect(page.getByRole("radio", { name: /Riverside Cafe/ })).toBeVisible();
    await duration.focus();
    await expect(duration).toHaveCSS("border-width", "1px");
    await expect(duration).toHaveCSS("border-color", "rgb(0, 122, 255)");
    expect(await duration.evaluate(node => getComputedStyle(node).boxShadow)).not.toContain("3px");
    await duration.click();
    await page.getByRole("option", { name: "30 min", exact: true }).click();
    await expect(duration).toContainText("30 min");
    const credit = page.getByText("Google Maps", { exact: true });
    expect(await credit.evaluate(node => node.compareDocumentPosition(document.querySelector('[role="radiogroup"]')!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBeTruthy();
    await page.screenshot({ path: test.info().outputPath(`check-in-setup-${width}.png`), animations: "disabled" });
  });
}
