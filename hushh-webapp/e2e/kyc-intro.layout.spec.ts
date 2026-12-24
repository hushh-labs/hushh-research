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
let pocketDataUri: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "kyc-intro-"));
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
        entry: path.join(root, "e2e/fixtures/kyc-intro.tsx"),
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
  const pocketBytes = fs.readFileSync(
    path.join(root, "public/one-kyc/kyc-intro-pocket.webp"),
  );
  pocketDataUri = `data:image/webp;base64,${pocketBytes.toString("base64")}`;
});

async function mount(page: import("@playwright/test").Page, dark: boolean) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  await page.route("http://kyc-fixture.local/**", (route) => {
    const url = route.request().url();
    if (url.endsWith("/one-kyc/kyc-intro-pocket.webp")) {
      return route.fulfill({
        status: 200,
        contentType: "image/webp",
        body: Buffer.from(pocketDataUri.split(",")[1] ?? "", "base64"),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="${dark ? "dark" : ""}"><head><style>${productFontStyle()}${css}</style></head><body class="bg-background text-foreground"><div id="root"></div></body></html>`,
    });
  });
  await page.goto("http://kyc-fixture.local/", { waitUntil: "domcontentloaded" });
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
  await expect(page.getByTestId("kyc-intro-screen")).toBeVisible();
  await page.evaluate(async () => {
    await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})));
    const imgs = Array.from(document.querySelectorAll("img"));
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? img.decode().catch(() => {})
          : new Promise((resolve) => {
              img.addEventListener("load", resolve, { once: true });
              img.addEventListener("error", resolve, { once: true });
            }),
      ),
    );
  });
  return errors;
}

for (const [width, height] of [
  [390, 844],
  [1280, 800],
] as const) {
  for (const dark of [false, true]) {
    test(`KYC initial intro screen layout and interactions at ${width}px in ${dark ? "dark" : "light"}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height });
      const errors = await mount(page, dark);

      const screenEl = page.getByTestId("kyc-intro-screen");
      const skip = page.getByRole("button", { name: "Skip", exact: true });
      const cta = page.getByRole("button", { name: "Show me how", exact: true });
      const heading = page.getByRole("heading", { level: 2 });
      const dots = page.getByRole("img", { name: "Step 1 of 2" });
      const art = screenEl.locator("img");

      await expect(skip).toBeVisible();
      await expect(cta).toBeVisible();
      await expect(heading).toContainText("You don’t have to stay online.");
      await expect(heading).toContainText("One submits and tracks your KYC.");
      await expect(dots).toBeVisible();
      await expect(art).toBeVisible();

      const [skipBox, ctaBox, headingBox, artBox] = await Promise.all([
        skip.boundingBox(),
        cta.boundingBox(),
        heading.boundingBox(),
        art.boundingBox(),
      ]);

      expect(skipBox).not.toBeNull();
      expect(ctaBox).not.toBeNull();
      expect(headingBox).not.toBeNull();
      expect(artBox).not.toBeNull();

      // Minimum accessible touch targets & zero horizontal clipping
      expect(skipBox!.width).toBeGreaterThanOrEqual(44);
      expect(skipBox!.height).toBeGreaterThanOrEqual(44);
      expect(ctaBox!.height).toBeGreaterThanOrEqual(52);
      expect(ctaBox!.x).toBeGreaterThanOrEqual(0);
      expect(ctaBox!.x + ctaBox!.width).toBeLessThanOrEqual(width);
      expect(artBox!.width).toBeGreaterThanOrEqual(160);
      expect(headingBox!.height).toBeLessThanOrEqual(85);
      expect(artBox!.y + artBox!.height).toBeLessThanOrEqual(headingBox!.y + 2);
      expect(headingBox!.y + headingBox!.height).toBeLessThanOrEqual(ctaBox!.y);

      const overflowX = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(overflowX).toBe(false);

      await page.screenshot({
        path: testInfo.outputPath(
          `kyc-intro-${width}-${dark ? "dark" : "light"}.png`,
        ),
      });

      // Verify interactive CTA works cleanly
      await cta.click();
      await expect(page.getByTestId("kyc-next-stage")).toHaveText("continued");
      expect(errors).toEqual([]);
    });
  }
}
