import { mountBrowserFixtureModule, readBrowserFixtureModule, type BrowserFixtureModule } from "./fixtures/browser-fixture-module";
import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

let script: BrowserFixtureModule;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const ports = path.join(root, "e2e/fixtures/memory-files-home-ports.ts");
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-files-home-"));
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
    resolve: { alias: [
      { find: /^next\/navigation$/, replacement: ports },
      { find: /^@\/lib\/vault\/vault-context$/, replacement: ports },
      { find: /^@\/lib\/pkm\/use-memory-format$/, replacement: ports },
      { find: /^@\/lib\/pkm\/use-memory-pages$/, replacement: ports },
      { find: /^@\/components\/secrets\/secrets-list-group$/, replacement: ports },
      { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
    ] },
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": JSON.stringify({
      NEXT_PUBLIC_FIREBASE_API_KEY: "synthetic-fixture-key",
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "synthetic.example.test",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "synthetic-fixture",
      NEXT_PUBLIC_FIREBASE_APP_ID: "synthetic-fixture-app",
    }) },
    build: {
      outDir, emptyOutDir: false,
      lib: { entry: path.join(root, "e2e/fixtures/memory-files-home.tsx"), name: "Fixture", formats: ["es"], fileName: () => "fixture.js" },
    },
  });
  script = readBrowserFixtureModule(outDir);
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
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle() +
    fs.readdirSync(outDir).filter(name => name.endsWith(".css"))
      .map(name => fs.readFileSync(path.join(outDir, name), "utf8")).join("\n");
  const { transform } = await import("lightningcss");
  css = transform({ filename: "memory-files-home.css", code: Buffer.from(css), minify: true }).code.toString();
});

async function expectInsideViewport(page: Page, locator: Locator) {
  const box = (await locator.boundingBox())!;
  const width = page.viewportSize()!.width;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
}

async function expectNoSidewaysScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
}

// iPhone, iPad and MacBook widths.
for (const [device, width, height] of [["iphone", 390, 844], ["ipad", 820, 1180], ["macbook", 1440, 900]] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`Memory Files home works on ${device} (${width}px), ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("http://localhost/one/pkm**", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="bg-background text-foreground"><div id="root"></div></body></html>` }));
      await page.goto("http://localhost/one/pkm");
      await mountBrowserFixtureModule(page, script);
      await awaitProductFont(page);

      // Files is the default tab, beside Vault & Secrets, across the content width.
      const files = page.getByRole("radio", { name: "Files" });
      const vault = page.getByRole("radio", { name: "Vault & Secrets" });
      await expect(files).toHaveAttribute("aria-checked", "true");
      // The canonical 36px segmented strip, the same as every other tab strip.
      const strip = page.getByRole("radiogroup", { name: "Memory sections" });
      expect((await strip.boundingBox())!.height).toBeGreaterThanOrEqual(35.5);
      for (const tab of [files, vault]) await expectInsideViewport(page, tab);
      const folderRows = page.getByRole("button", { name: /^Open folder / });
      await expect(folderRows).toHaveCount(12);
      for (const row of await folderRows.all()) {
        expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await expectInsideViewport(page, folderRows.first());
      await expectNoSidewaysScroll(page);
      await page.screenshot({ path: testInfo.outputPath(`1-files-${device}-${theme}.png`), fullPage: true });

      // An empty folder keeps its structure and says so.
      await page.getByRole("button", { name: "Open folder people" }).click();
      await page.getByRole("button", { name: "Open folder family" }).click();
      await expect(page.getByText("Nothing here yet")).toBeVisible();
      // Back and the folder path meet the 44px touch target.
      expect((await page.getByTestId("memory-files-back").boundingBox())!.height).toBeGreaterThanOrEqual(44);
      for (const crumb of await page.getByRole("navigation", { name: "Folder path" }).getByRole("button").all()) {
        expect((await crumb.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await page.getByRole("button", { name: "Files", exact: true }).click();
      await expect(folderRows).toHaveCount(12);

      // The memory folder lists the real files; a long name stays on one line.
      await page.getByRole("button", { name: "Open folder memory" }).click();
      const memoryFile = page.getByRole("button", { name: "Open memory.md" });
      await expect(memoryFile).toContainText(/Markdown · [\d.]+ (B|KB) · Updated/);
      await page.screenshot({ path: testInfo.outputPath(`2-memory-folder-${device}-${theme}.png`), fullPage: true });
      await page.getByRole("button", { name: "Open folder preferences" }).click();
      const longRow = page.getByRole("button", { name: /^Open a-very-long-synthetic-page-name/ });
      await expectInsideViewport(page, longRow);
      expect((await longRow.boundingBox())!.height).toBeLessThan(110);
      await expectNoSidewaysScroll(page);
      await longRow.click();
      await expect(page.locator("body")).toHaveAttribute("data-last-push", /\/one\/files\?folder=personal-wiki&doc=a-very-long/);
      await page.getByTestId("memory-files-back").click();
      await page.getByTestId("memory-files-back").click();

      // The options menu sits in the top bar, holds only More, and stays on screen.
      const trigger = page.getByRole("button", { name: "Memory options" });
      await expect(page.getByTestId("fixture-top-bar").getByRole("button", { name: "Memory options" })).toBeVisible();
      // Same 36px size as every other top-bar control.
      expect((await trigger.boundingBox())!.height).toBeGreaterThanOrEqual(36);
      await trigger.click();
      const more = page.getByRole("menuitem", { name: "More" });
      await expect(page.getByRole("menuitem")).toHaveCount(1);
      await expectInsideViewport(page, page.getByRole("menu"));
      await page.screenshot({ path: testInfo.outputPath(`3-menu-${device}-${theme}.png`) });
      await more.click();
      await expect(page.getByTestId("synthetic-more")).toBeVisible();
      await expect(files).toHaveCount(0);
      await expectNoSidewaysScroll(page);
      await page.screenshot({ path: testInfo.outputPath(`4-more-${device}-${theme}.png`), fullPage: true });

      // Vault & Secrets hosts the existing Vault list.
      await page.goto("http://localhost/one/pkm");
      await mountBrowserFixtureModule(page, script);
      await page.getByRole("radio", { name: "Vault & Secrets" }).click();
      await expect(page.getByTestId("synthetic-secrets")).toBeVisible();
      await expect(page.getByTestId("memory-files-tab")).toHaveCount(0);
      await expectNoSidewaysScroll(page);
      await page.screenshot({ path: testInfo.outputPath(`5-vault-${device}-${theme}.png`), fullPage: true });

      expect(errors).toEqual([]);
    });
  }
}
