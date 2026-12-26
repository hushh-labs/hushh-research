import {
  mountBrowserFixtureModule,
  readBrowserFixtureModule,
  type BrowserFixtureModule,
} from "./fixtures/browser-fixture-module";
import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

let script: BrowserFixtureModule;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-scroll-disclosure-"));
  await build({
    configFile: false,
    logLevel: "error",
    oxc: { jsx: { runtime: "automatic" } },
    plugins: [
      {
        name: "fixture-css-candidates",
        transform(source, id) {
          if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id)) {
            for (const candidate of scanner.scanFiles([{ content: source, extension: "tsx" }])) {
              candidates.add(candidate);
            }
          }
        },
      },
    ],
    resolve: {
      alias: [
        ...["next/navigation", "next/image", "next/link"].map((find) => ({
          find,
          replacement: path.join(root, "e2e/fixtures/phone-entry-boundaries.tsx"),
        })),
        { find: "@", replacement: root },
      ],
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env": JSON.stringify({
        NEXT_PUBLIC_FIREBASE_API_KEY: "synthetic-fixture-key",
        NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "synthetic.example.test",
        NEXT_PUBLIC_FIREBASE_PROJECT_ID: "synthetic-fixture",
        NEXT_PUBLIC_FIREBASE_APP_ID: "synthetic-fixture-app",
      }),
    },
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/profile-scroll-disclosure.tsx"),
        name: "ProfileScrollFixture",
        formats: ["es"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = readBrowserFixtureModule(outDir);
  const { compile } = await import("tailwindcss");
  const compiler = await compile(
    fs.readFileSync(path.join(root, "app/globals.css"), "utf8").replace(/^@source\s+[^;]+;\s*$/gm, ""),
    {
      base: path.join(root, "app"),
      loadStylesheet: async (id, base) => {
        const file =
          id === "tailwindcss"
            ? path.join(root, "node_modules/tailwindcss/index.css")
            : id === "tw-animate-css"
              ? path.join(root, "node_modules/tw-animate-css/dist/tw-animate.css")
              : path.resolve(base, id);
        return { file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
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
  css = transform({
    filename: "profile-scroll-disclosure.css",
    code: Buffer.from(css),
    minify: true,
  }).code.toString();
});

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Profile & Trusted Devices scroll disclosures at ${width}px, ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));

      await page.route("http://localhost/one/profile/scroll-check**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="bg-background text-foreground"><div id="root"></div></body></html>`,
        }),
      );

      await page.goto("http://localhost/one/profile/scroll-check");
      await mountBrowserFixtureModule(page, script);
      await awaitProductFont(page);
      expect(errors).toEqual([]);

      expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
      await expect(page.getByText("Invite friends")).toHaveCount(0);
      await expect(page.getByText("Old MacBook Air")).toHaveCount(0);
      await expect(page.getByText("Firefox on Linux")).toHaveCount(0);

      const collapsedHeight = await page.evaluate(
        () => document.querySelector("main")!.getBoundingClientRect().height,
      );

      const measurePrimaryRowHeights = () =>
        page.evaluate(() => {
          const group = document.querySelector('[data-testid="settings-group"]');
          if (!group) return [];
          return Array.from(group.querySelectorAll('[data-row-layout="settings"]')).map((row) => ({
            text: (row.textContent || "").trim().slice(0, 40),
            height: Math.round(row.getBoundingClientRect().height),
          }));
        });

      const collapsedRows = await measurePrimaryRowHeights();
      expect(collapsedRows.length).toBeGreaterThanOrEqual(4);
      for (const row of collapsedRows) {
        expect(row.height, `collapsed row "${row.text}" height`).toBeLessThanOrEqual(84);
      }

      const proofDir = process.env.UX_CRAFT_PROOF_DIR;
      if (proofDir) {
        fs.mkdirSync(proofDir, { recursive: true });
        await page.screenshot({
          path: path.join(proofDir, `profile-scroll-collapsed-${width}-${theme}.png`),
          fullPage: true,
        });
      }
      await page.screenshot({
        path: testInfo.outputPath(`profile-scroll-collapsed-${width}-${theme}.png`),
        fullPage: true,
      });

      await page.getByRole("button", { name: /More settings \(6\)/i }).click();
      await page.getByRole("button", { name: /Reset & delete account/i }).click();
      await page.getByRole("button", { name: /Other browser sessions \(2\)/i }).click();
      await page.getByRole("button", { name: /Revoked devices \(1\)/i }).click();

      await expect(page.getByText("Invite friends", { exact: true })).toBeVisible();
      await expect(page.getByText("Delete account", { exact: true })).toBeVisible();
      await expect(page.getByText("Old MacBook Air", { exact: true })).toBeVisible();
      await expect(page.getByText("Firefox on Linux", { exact: true })).toBeVisible();

      const expandedRows = await measurePrimaryRowHeights();
      expect(expandedRows.length).toBeGreaterThanOrEqual(7);
      for (const row of expandedRows) {
        expect(row.height, `expanded row "${row.text}" height`).toBeLessThanOrEqual(84);
      }

      const expandedHeight = await page.evaluate(
        () => document.querySelector("main")!.getBoundingClientRect().height,
      );
      expect(expandedHeight - collapsedHeight).toBeGreaterThanOrEqual(300);
      expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
      expect(errors).toEqual([]);
    });
  }
}
