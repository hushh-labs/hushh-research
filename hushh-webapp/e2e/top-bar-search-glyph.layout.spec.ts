import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

// Relative, not "@/": the e2e tsconfig deliberately carries no path aliases.
import { INPUT_CLASSNAME } from "../components/ui/input";
import { cn } from "../lib/utils";

/**
 * The frosted fill on top bar fields makes each one its own paint layer, which
 * drew over the search glyph placed before it (iOS Simulator, 2026-12-20).
 * Measured as painted colour, because the glyph's box and styles stay correct.
 *
 * Run with: npm run test:layout-contracts
 */
async function buildStylesheet(candidates: string[]): Promise<string> {
  const root = process.cwd();
  const { compile } = (await import(path.join(root, "node_modules/tailwindcss/dist/lib.mjs"))) as {
    compile: (css: string, opts: unknown) => Promise<{ build: (c: string[]) => string }>;
  };
  const packages: Record<string, string> = {
    tailwindcss: "node_modules/tailwindcss/index.css",
    "tw-animate-css": "node_modules/tw-animate-css/dist/tw-animate.css",
  };
  const globals = fs
    .readFileSync(path.join(root, "app/globals.css"), "utf8")
    .replace(/^@source\s+[^;]+;\s*$/gm, "");
  const compiler = await compile(globals, {
    base: path.join(root, "app"),
    onDependency: () => {},
    loadStylesheet: async (id: string, base: string) => {
      const file = packages[id] ? path.join(root, packages[id]) : path.resolve(base, id);
      return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
    },
  });
  return compiler.build(candidates);
}

test("top bar search fields paint their glyph above the frosted fill", async ({ page }) => {
  const field = "relative min-w-0";
  const direct = "pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2";
  const wrapped = "pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5";
  const input = cn(INPUT_CLASSNAME, "h-9 rounded-full pl-9 pr-3");
  const glyph = (className: string) =>
    `<svg data-glyph class="${className}" viewBox="0 0 16 16"><rect width="16" height="16" fill="rgb(255,0,0)"/></svg>`;
  const css = await buildStylesheet(
    [field, direct, wrapped, input, "size-4"].flatMap((value) => value.split(/\s+/)),
  );
  await page.setViewportSize({ width: 390, height: 300 });
  await page.setContent(`<!doctype html><style>${css}</style>
    <div data-top-bar-extension-content="true">
      <div class="${field}">${glyph(direct)}<input class="${input}"></div>
      <div class="${field}"><span class="${wrapped}">${glyph("size-4")}</span><input class="${input}"></div>
    </div>`);

  const glyphs = page.locator("[data-glyph]");
  await expect(glyphs).toHaveCount(2);
  for (const theme of ["light", "dark"]) {
    await page.evaluate(
      (dark) => document.documentElement.classList.toggle("dark", dark),
      theme === "dark",
    );
    for (const item of await glyphs.all()) {
      const box = (await item.boundingBox())!;
      const shot = await page.screenshot({
        clip: { x: box.x + 6, y: box.y + 6, width: 4, height: 4 },
      });
      const colour = await page.evaluate(async (source) => {
        const image = new Image();
        image.src = source;
        await image.decode();
        const context = document.createElement("canvas").getContext("2d")!;
        context.drawImage(image, 0, 0);
        return [...context.getImageData(1, 1, 1, 1).data.slice(0, 3)];
      }, `data:image/png;base64,${shot.toString("base64")}`);
      expect(colour[0], `${theme}: red`).toBeGreaterThan(240);
      expect(colour[1], `${theme}: green`).toBeLessThan(60);
    }
  }
});
