import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  awaitProductFont,
  productFontStyle,
  stripAppFontFaces,
} from "./fixtures/product-font";

let script: string;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "kyc-workspace-"));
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
        { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" },
        { find: "@", replacement: root },
      ],
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env": "{}",
    },
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/kyc-workspace.tsx"),
        name: "Fixture",
        formats: ["iife"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = fs.readFileSync(path.join(outDir, "fixture.js"), "utf8");
  const moduleCss = fs
    .readdirSync(outDir)
    .filter((file) => file.endsWith(".css"))
    .map((file) => fs.readFileSync(path.join(outDir, file), "utf8"))
    .join("\n");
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
  css = `${stripAppFontFaces(compiler.build([...candidates]))}\n${moduleCss}`;
});

async function mount(page: import("@playwright/test").Page, dark: boolean) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  await page.setContent(
    `<!doctype html><html class="${dark ? "dark" : ""}"><head><style>${productFontStyle()}${css}</style></head><body class="bg-background text-foreground"><div id="root"></div></body></html>`,
    { waitUntil: "domcontentloaded" },
  );
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
  await expect(page.getByTestId("kyc-workspace-view")).toBeVisible();
  return errors;
}

for (const [width, height] of [
  [390, 844],
  [1280, 800],
] as const) {
  for (const dark of [false, true]) {
    test(`KYC Documents & Monitoring workspace layout at ${width}px in ${dark ? "dark" : "light"}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height });
      const errors = await mount(page, dark);

      const dropzone = page.getByTestId("kyc-photo-id-dropzone");
      const combo = page.getByTestId("kyc-photo-id-type");
      await expect(dropzone).toBeVisible();
      await expect(combo).toBeVisible();
      await expect(page.locator("select")).toHaveCount(0);

      const [dropBox, comboBox] = await Promise.all([
        dropzone.boundingBox(),
        combo.boundingBox(),
      ]);
      expect(dropBox!.width).toBeGreaterThanOrEqual(300);
      expect(dropBox!.x).toBeGreaterThanOrEqual(0);
      expect(dropBox!.x + dropBox!.width).toBeLessThanOrEqual(width);
      expect(comboBox!.height).toBeGreaterThanOrEqual(44);

      const overflowX = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(overflowX).toBe(false);

      await page.screenshot({
        path: testInfo.outputPath(
          `kyc-workspace-docs-${width}-${dark ? "dark" : "light"}.png`,
        ),
      });

      // Open searchable Morphy combobox and select US passport
      await combo.click();
      await page.getByRole("option", { name: "US passport" }).click();
      await expect(combo).toContainText("US passport");

      // Switch to Monitoring tab
      await page.getByRole("tab", { name: "Monitoring" }).click();
      await expect(page.getByTestId("kyc-monitoring-panel")).toBeVisible();

      await page.screenshot({
        path: testInfo.outputPath(
          `kyc-workspace-monitoring-${width}-${dark ? "dark" : "light"}.png`,
        ),
      });

      expect(errors).toEqual([]);
    });
  }
}
