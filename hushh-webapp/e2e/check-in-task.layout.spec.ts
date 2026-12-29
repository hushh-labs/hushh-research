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
  test(`Check-in extends only by the time explicitly selected at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.setContent(`<html><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await awaitProductFont(page);
    await mountBrowserFixtureModule(page, script);
    const panel = page.getByTestId("one-location-nearby-check-in-sheet");
    const active = panel.getByRole("heading", { name: "You’re checked in", exact: true });
    await expect(active).toBeVisible();
    const choose = panel.getByRole("button", { name: /^Add time/ });
    const picker = page.getByRole("dialog", { name: "Add time", exact: true });
    const body = page.locator("body");
    await choose.click();
    await expect(picker).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(active).toBeVisible();
    await expect(body).not.toHaveAttribute("data-extended");
    await choose.click();
    const minutes = width === 393 ? 60 : 30;
    await picker.getByRole("button", {
      name: minutes === 60 ? "Add 1 hour" : "Add 30 min", exact: true,
    }).click();
    await expect(body).toHaveAttribute("data-extended", String(minutes));
    await expect(picker).toBeHidden();
    await expect(active).toBeVisible();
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
