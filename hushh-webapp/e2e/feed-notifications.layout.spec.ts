import { mountBrowserFixtureModule, readBrowserFixtureModule, type BrowserFixtureModule } from "./fixtures/browser-fixture-module";
import { expect, test, type Page } from "./helpers/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

let script: BrowserFixtureModule;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const ports = path.join(root, "e2e/fixtures/feed-for-you-ports.ts");
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-notifications-"));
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
      lib: { entry: path.join(root, "e2e/fixtures/feed-notifications.tsx"), name: "Fixture", formats: ["es"], fileName: () => "fixture.js" },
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
  css = transform({ filename: "feed-notifications.css", code: Buffer.from(css), minify: true }).code.toString();
});

async function open(page: Page, theme: "light" | "dark") {
  await page.route("http://localhost/one/feed**", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="bg-background text-foreground"><div id="root"></div></body></html>` }));
  await page.goto("http://localhost/one/feed");
  await mountBrowserFixtureModule(page, script);
  await awaitProductFont(page);
}

for (const [device, width, height] of [["small-phone", 320, 640], ["iphone", 393, 852], ["android", 412, 915], ["ipad", 820, 1180], ["ipad-landscape", 1180, 820], ["macbook", 1440, 900]] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`Feed Notifications reads well on ${device} (${width}px), ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}-${device}-${theme}.png`) });
      await open(page, theme);

      // Requests come first, then the days.
      const needsYou = page.getByRole("region", { name: "Needs you" });
      const today = page.getByRole("region", { name: "Today" });
      expect((await needsYou.boundingBox())!.y).toBeLessThan((await today.boundingBox())!.y);
      await expect(today.getByText("You shared everything in your memory")).toBeVisible();

      // Four identical updates are one row that opens to each of them.
      const yesterday = page.getByRole("region", { name: "Yesterday" });
      await expect(yesterday.getByText("Asha Verma stopped sharing their location with you")).toHaveCount(1);
      await expect(yesterday.getByText("4 times")).toBeVisible();
      await shot("1-list");

      // Every row's text starts on one line, and nothing leaves the row.
      const layout = await page.locator("[data-feed-history-row], [data-testid^='feed-actionable-']:has([data-slot='feed-inline-copy'])").evaluateAll((rows) => rows.map((row) => {
        const box = row.getBoundingClientRect();
        const copy = row.querySelector("[data-slot='feed-inline-copy']")!.getBoundingClientRect();
        const time = row.querySelector("[data-slot='feed-event-time']")?.getBoundingClientRect();
        return { height: box.height, copyLeft: Math.round(copy.left - box.left), copyWidth: copy.width,
          timeClear: !time || time.left >= copy.right - 1, inside: box.left >= 0 && box.right <= window.innerWidth + 0.5 && (!time || time.right <= box.right) };
      }));
      expect(new Set(layout.map((row) => row.copyLeft)).size).toBe(1);
      for (const row of layout) {
        expect(row.height).toBeGreaterThanOrEqual(64);
        expect(row.copyWidth).toBeGreaterThan(100);
        expect(row.timeClear).toBe(true);
        expect(row.inside).toBe(true);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);

      const repeat = yesterday.getByRole("button", { name: /4 times/ });
      await repeat.click();
      await expect(repeat).toHaveAttribute("aria-expanded", "true");
      const times = yesterday.getByRole("group").getByRole("button", { name: /^Open Asha Verma stopped/ });
      await expect(times).toHaveCount(4);
      for (const time of await times.all()) expect((await time.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await shot("2-open");
      await times.nth(2).click();
      await expect(page.locator("body")).toHaveAttribute("data-opened", "95");
      await repeat.click();
      await expect(times).toHaveCount(0);
      await page.locator("[data-feed-history-row]").last().scrollIntoViewIfNeeded();
      await shot("3-older");
      expect(errors).toEqual([]);
    });
  }
}
