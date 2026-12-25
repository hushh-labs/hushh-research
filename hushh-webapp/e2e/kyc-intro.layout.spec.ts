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
let pocketBytes: Buffer;
let documentReviewBytes: Buffer;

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
  pocketBytes = fs.readFileSync(
    path.join(root, "public/one-kyc/kyc-intro-pocket.webp"),
  );
  documentReviewBytes = fs.readFileSync(
    path.join(root, "public/one-kyc/kyc-intro-document-review.webp"),
  );
});

async function waitForImages(page: import("@playwright/test").Page) {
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
}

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
        body: pocketBytes,
      });
    }
    if (url.endsWith("/one-kyc/kyc-intro-document-review.webp")) {
      return route.fulfill({
        status: 200,
        contentType: "image/webp",
        body: documentReviewBytes,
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
  await waitForImages(page);
  return errors;
}

for (const [width, height] of [
  [390, 844],
  [1280, 800],
] as const) {
  for (const dark of [false, true]) {
    test(`KYC intro pages 1 and 2 layout and interactions at ${width}px in ${dark ? "dark" : "light"}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height });
      const errors = await mount(page, dark);

      const screenEl = page.getByTestId("kyc-intro-screen");
      const skip = page.getByRole("button", { name: "Skip", exact: true });
      const heading = page.getByRole("heading", { level: 2 });
      const art = screenEl.locator("img");

      // Step 1 (Page 1)
      await expect(page.getByTestId("global-top-bar")).toBeVisible();
      await expect(screenEl).toHaveAttribute("data-step", "0");
      await expect(skip).toBeVisible();
      await expect(heading).toContainText("Stripe verifies your identity.");
      await expect(heading).toContainText("One shows your status.");
      await expect(page.getByRole("img", { name: "Step 1 of 2" })).toBeVisible();
      const showMeHow = page.getByRole("button", { name: "Show me how", exact: true });
      await expect(showMeHow).toBeVisible();

      const [skipBox1, ctaBox1, headingBox1, artBox1] = await Promise.all([
        skip.boundingBox(),
        showMeHow.boundingBox(),
        heading.boundingBox(),
        art.boundingBox(),
      ]);
      expect(skipBox1!.width).toBeGreaterThanOrEqual(44);
      expect(skipBox1!.height).toBeGreaterThanOrEqual(44);
      expect(ctaBox1!.height).toBeGreaterThanOrEqual(52);
      expect(ctaBox1!.x).toBeGreaterThanOrEqual(0);
      expect(ctaBox1!.x + ctaBox1!.width).toBeLessThanOrEqual(width);
      expect(artBox1!.width).toBeGreaterThanOrEqual(160);
      expect(headingBox1!.height).toBeLessThanOrEqual(85);

      await page.screenshot({
        path: testInfo.outputPath(
          `kyc-intro-p1-${width}-${dark ? "dark" : "light"}.png`,
        ),
      });

      // Advance to Step 2 (Page 2)
      await showMeHow.click();
      await expect(screenEl).toHaveAttribute("data-step", "1");
      await waitForImages(page);

      const shellBack = page.getByTestId("shell-back-button");
      const back = page.getByRole("button", { name: "Previous screen", exact: true });
      const nextCta = page.getByRole("button", { name: "See what you’ll need", exact: true });
      await expect(back).toHaveText("Back");
      await expect(skip).toBeVisible();
      await expect(heading).toContainText("Review what you’ll need,");
      await expect(heading).toContainText("then finish verification on Stripe.");
      await expect(page.getByRole("img", { name: "Step 2 of 2" })).toBeVisible();
      await expect(nextCta).toBeVisible();

      const [backBox2, skipBox2, ctaBox2, headingBox2, artBox2] = await Promise.all([
        back.boundingBox(),
        skip.boundingBox(),
        nextCta.boundingBox(),
        heading.boundingBox(),
        art.boundingBox(),
      ]);
      expect(backBox2!.width).toBeGreaterThanOrEqual(44);
      expect(backBox2!.height).toBeGreaterThanOrEqual(44);
      expect(skipBox2!.width).toBeGreaterThanOrEqual(44);
      expect(skipBox2!.height).toBeGreaterThanOrEqual(44);
      expect(ctaBox2!.height).toBeGreaterThanOrEqual(52);
      expect(ctaBox2!.x).toBeGreaterThanOrEqual(0);
      expect(ctaBox2!.x + ctaBox2!.width).toBeLessThanOrEqual(width);
      expect(artBox2!.width).toBeGreaterThanOrEqual(160);
      expect(headingBox2!.height).toBeLessThanOrEqual(85);
      expect(artBox2!.y + artBox2!.height).toBeLessThanOrEqual(headingBox2!.y + 2);
      expect(headingBox2!.y + headingBox2!.height).toBeLessThanOrEqual(ctaBox2!.y);

      const overflowX = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(overflowX).toBe(false);

      await page.screenshot({
        path: testInfo.outputPath(
          `kyc-intro-p2-${width}-${dark ? "dark" : "light"}.png`,
        ),
      });

      // Shared shell Back unwinds Step 2 -> Step 1 identically to local Back
      await shellBack.click();
      await expect(screenEl).toHaveAttribute("data-step", "0");

      // Local Back also unwinds Step 2 -> Step 1, then CTA advances to checklist
      await showMeHow.click();
      await expect(screenEl).toHaveAttribute("data-step", "1");
      await back.click();
      await expect(screenEl).toHaveAttribute("data-step", "0");
      await showMeHow.click();
      await expect(screenEl).toHaveAttribute("data-step", "1");
      await nextCta.click();
      await expect(page.getByTestId("kyc-next-stage")).toHaveText("continued");
      expect(errors).toEqual([]);
    });
  }
}
