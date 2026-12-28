import { mountBrowserFixtureModule, readBrowserFixtureModule, type BrowserFixtureModule } from "./fixtures/browser-fixture-module";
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
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vault-delegation-"));
  try {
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
        { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
      ] },
      define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": JSON.stringify({
        NEXT_PUBLIC_APP_ENV: "dev", NEXT_PUBLIC_VAULT_DELEGATION_ENABLED: "true",
      }) },
      build: {
        outDir, emptyOutDir: false,
        lib: { entry: path.join(root, "e2e/fixtures/vault-delegation.tsx"), name: "Fixture", formats: ["es"], fileName: () => "fixture.js" },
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
    css = transform({ filename: "vault-delegation.css", code: Buffer.from(css), minify: true }).code.toString();
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

for (const theme of ["light", "dark"] as const) {
  for (const width of [390, 1280]) {
    test(`${theme}-${width}`, async ({ page }, info) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => {
        if (message.type() === "error") errors.push(message.text());
      });
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.setContent(`<!doctype html><html class="${theme}"><body><div id="root" style="height:100dvh;overflow:auto"></div></body></html>`);
      await page.addStyleTag({ content: css });
      await mountBrowserFixtureModule(page, script);
      await expect(page.getByTestId("vault-delegation-request"), errors.join("\n")).toBeVisible();
      await awaitProductFont(page);
      await expect(page.locator("select")).toHaveCount(0);
      await expect(page.getByRole("timer")).toHaveCount(2);
      await expect(page.getByTestId("vault-delegation-owner-panel")).toBeVisible();

      const cards = await page.locator("main section").evaluateAll(sections => {
        const ctx = document.createElement("canvas").getContext("2d")!;
        function luminance(...layers: string[]) {
          ctx.clearRect(0, 0, 1, 1);
          for (const color of layers) {
            ctx.fillStyle = color;
            ctx.fillRect(0, 0, 1, 1);
          }
          const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
            const c = byte / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
        }
        return sections.map(section => {
          const style = getComputedStyle(section);
          const surface = style.backgroundColor;
          const bounds = section.getBoundingClientRect();
          const buttons = [...section.querySelectorAll("button")];
          const panels = [...section.querySelectorAll("[data-delegation-panel]")];
          const ratios = [section, ...panels, ...buttons].map(el => {
            const { backgroundColor, color } = getComputedStyle(el);
            const a = luminance(surface, backgroundColor);
            const b = luminance(surface, backgroundColor, color);
            return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          });
          return {
            visible: bounds.left >= 0 && bounds.right <= innerWidth && section.scrollWidth <= section.clientWidth,
            expected: Math.max(6, parseFloat(style.borderTopLeftRadius) - parseFloat(style.paddingLeft)),
            radii: panels.map(p => parseFloat(getComputedStyle(p).borderTopLeftRadius)),
            taps: buttons.every(button => {
              const rect = button.getBoundingClientRect();
              return rect.height >= 44 && rect.width >= 44 && rect.left >= bounds.left && rect.right <= bounds.right;
            }),
            contrast: Math.min(...ratios),
            surface: luminance(surface),
          };
        });
      });
      expect(cards).toHaveLength(3);
      for (const card of cards) {
        expect(card.visible && card.taps).toBe(true);
        expect(card.expected).toBeGreaterThanOrEqual(6);
        expect(card.radii.length).toBeGreaterThan(0);
        for (const radius of card.radii) expect(radius).toBe(card.expected);
        expect(card.contrast).toBeGreaterThanOrEqual(4.5);
        expect(card.surface < 0.5).toBe(theme === "dark");
      }
      // The product shell locks body scrolling. Exercise the same local scroll host.
      const lastRow = page.getByText("Authorizations: 1");
      await lastRow.scrollIntoViewIfNeeded();
      await expect(lastRow).toBeInViewport({ ratio: 1 });
      const height = await page.locator("main").evaluate(el => el.scrollHeight);
      await page.setViewportSize({ width, height });
      await page.screenshot({ path: info.outputPath("cards.png") });
      await page.setViewportSize({ width, height: 900 });
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const emergency = button("Revoke all access");
      await emergency.scrollIntoViewIfNeeded();
      await emergency.hover();
      await page.mouse.down();
      expect(await emergency.evaluate(el => getComputedStyle(el).transitionDuration)).toBe("0s");
      await page.mouse.up();
      await expect(page.getByRole("alert")).toContainText("No previous approval");
      await page.getByTestId("vault-delegation-owner-panel").screenshot({ path: info.outputPath("confirm.png") });
      await expect(button("Confirm revoke all")).toBeVisible();
      expect(await page.locator("#root").evaluate(el => el.scrollWidth)).toBeLessThanOrEqual(width);
      await button("Cancel").click();
      await expect(button("Revoke")).toHaveCount(2);
      await button("Custom").click();
      await expect(page.locator("input")).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
}
