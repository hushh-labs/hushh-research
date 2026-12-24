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
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vault-methods-ux-"));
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
      alias: [{ find: "@", replacement: root }],
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env": JSON.stringify({}),
    },
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/vault-methods-ux.tsx"),
        name: "VaultMethodsFixture",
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
    filename: "vault-methods-ux.css",
    code: Buffer.from(css),
    minify: true,
  }).code.toString();
});

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Vault Methods iOS this-device-first layout at ${width}px, ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));

      await page.route("http://localhost/one/profile/vault**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="bg-background text-foreground"><div id="root"></div></body></html>`,
        }),
      );

      await page.goto("http://localhost/one/profile/vault?platform=ios");
      await mountBrowserFixtureModule(page, script);
      await awaitProductFont(page);

      // Zero raw OS <select> elements and zero horizontal overflow
      expect(await page.evaluate(() => document.querySelectorAll("select").length)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);

      // Other devices starts collapsed (no Android keys polluting iOS default view)
      await expect(page.getByTestId("vault-other-devices-list")).toHaveCount(0);
      await expect(page.getByText("Android passkey")).toHaveCount(0);

      // Open Default unlock MorphyCombobox and assert concentric geometry + strict iOS filtering
      const combobox = page.getByRole("combobox", { name: "Default unlock" });
      const triggerHeight = await combobox.evaluate((el) => el.getBoundingClientRect().height);
      await combobox.click();
      const listbox = page.getByRole("listbox");
      await expect(listbox).toBeVisible();
      await expect(listbox.getByText("Face ID")).toBeVisible();
      await expect(listbox.getByText("iOS passkey")).toBeVisible();
      await expect(listbox.getByText("Password")).toBeVisible();
      await expect(listbox.getByText("Android passkey")).toHaveCount(0);

      if (width === 390) {
        const options = listbox.getByRole("option");
        await expect(options).toHaveCount(3);
        expect(triggerHeight, "Default unlock touch target").toBeGreaterThanOrEqual(44);
        // The popover scales in. Measure the settled hit targets.
        await expect.poll(() => options.evaluateAll(nodes =>
          Math.min(...nodes.map(node => node.getBoundingClientRect().height)),
        )).toBeGreaterThanOrEqual(44);
      }

      const concentric = await listbox.evaluate((el) => {
        const pop = el.closest('[data-slot="morphy-combobox-content"]') ?? el;
        const popRect = pop.getBoundingClientRect();
        const option = el.querySelector('[role="option"]');
        const optRect = option?.getBoundingClientRect();
        return {
          hasOption: Boolean(optRect),
          insetLeft: optRect ? optRect.left - popRect.left : -1,
          insetRight: optRect ? popRect.right - optRect.right : -1,
          insideViewport: popRect.left >= 0 && popRect.right <= window.innerWidth,
        };
      });
      expect(concentric.hasOption).toBe(true);
      expect(concentric.insetLeft).toBeGreaterThanOrEqual(4);
      expect(concentric.insetRight).toBeGreaterThanOrEqual(4);
      expect(concentric.insideViewport).toBe(true);

      const proofDir = process.env.UX_CRAFT_PROOF_DIR;
      if (proofDir) {
        fs.mkdirSync(proofDir, { recursive: true });
        await page.screenshot({
          path: path.join(proofDir, `vault-ios-combobox-${width}-${theme}.png`),
          fullPage: true,
        });
      }
      await page.screenshot({
        path: testInfo.outputPath(`vault-ios-combobox-${width}-${theme}.png`),
        fullPage: true,
      });

      // Close combobox, expand Other devices, and verify revoke-only detail panel
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /Other devices \(2\)/i }).click();
      const otherList = page.getByTestId("vault-other-devices-list");
      await expect(otherList).toBeVisible();
      await expect(otherList.getByText("Android passkey")).toBeVisible();

      if (proofDir) {
        await page.screenshot({
          path: path.join(proofDir, `vault-ios-other-expanded-${width}-${theme}.png`),
          fullPage: true,
        });
      }

      await otherList.getByRole("button", { name: /Android passkey/i }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByText("Enrolled on another device")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Use as default" })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "Remove passkey" })).toBeVisible();

      expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
      expect(errors).toEqual([]);
    });
  }
}
