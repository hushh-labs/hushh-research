import { mountBrowserFixtureModule, readBrowserFixtureModule, type BrowserFixtureModule } from "./fixtures/browser-fixture-module";
import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

let script: BrowserFixtureModule;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "morphy-one-a2ui-"));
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
    resolve: { alias: [{ find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root }] },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env": "{}",
    },
    build: {
      outDir,
      emptyOutDir: false,
      copyPublicDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/morphy-one-a2ui.tsx"),
        name: "Fixture",
        formats: ["es"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = readBrowserFixtureModule(outDir);
  const moduleCss = fs
    .readdirSync(outDir)
    .filter((file) => file.endsWith(".css"))
    .map((file) => fs.readFileSync(path.join(outDir, file), "utf8"))
    .join("\n");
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
        return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
      },
    },
  );
  const { transform } = await import("lightningcss");
  css = transform({
    filename: "morphy-one-a2ui.css",
    code: Buffer.from(
      stripAppFontFaces(compiler.build([...candidates])) + productFontStyle() + moduleCss,
    ),
    minify: true,
  }).code.toString();
});

async function openSpecimen(page: Page, theme: "light" | "dark", accent: "blue" | "gold") {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const accentAttr = accent === "gold" ? ' data-accent="gold"' : "";
  await page.route("http://localhost/morphy-one-a2ui**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"${accentAttr}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
    }),
  );
  await page.goto("http://localhost/morphy-one-a2ui");
  await mountBrowserFixtureModule(page, script);
  await awaitProductFont(page);
  await expect(page.getByTestId("morphy-one-a2ui-matrix")).toBeVisible();
}

for (const theme of ["light", "dark"] as const) {
  for (const accent of ["blue", "gold"] as const) {
    for (const [width, height] of [
      [360, 844],
      [1280, 900],
    ] as const) {
      test(`Morphy-One A2UI catalog has zero overflow across ${width}px ${theme} ${accent}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height });
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await openSpecimen(page, theme, accent);

        // Verify all 3 Golden Journeys fit cleanly without horizontal overflow
        for (const journeyTestId of [
          "a2ui-journey-ria_statement",
          "a2ui-journey-computer_use",
          "a2ui-journey-daily_owner",
        ]) {
          await page.getByTestId(journeyTestId).click();
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth > window.innerWidth + 1,
          );
          expect(overflow, `${journeyTestId} overflow at ${width}px ${theme} ${accent}`).toBe(
            false,
          );
        }

        // Verify Computer Use bridge blocks secretRef writes live in Chromium
        await page.getByTestId("a2ui-journey-computer_use").click();
        await page.getByTestId("a2ui-bridge-act-btn").click();
        await expect(page.getByTestId("a2ui-bridge-result")).toContainText("blocked_secret");

        expect(errors).toEqual([]);
      });
    }
  }
}
