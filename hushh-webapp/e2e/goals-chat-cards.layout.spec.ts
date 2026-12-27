import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readBrowserFixtureModule, serveBrowserFixtureModule, type BrowserFixtureModule } from "./fixtures/browser-fixture-module";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

/**
 * The goal cards in chat, measured as painted: every small line of text reads at 4.5:1 or better on
 * the surface behind it, in both accents and both themes, and nothing runs past a phone's edge.
 * Set GOALS_CARDS_SHOT_DIR to keep one screenshot per case.
 */
let script: BrowserFixtureModule;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const { compile } = await import("tailwindcss");
  const { transform } = await import("lightningcss");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "goals-chat-cards-"));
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
      NEXT_PUBLIC_FIREBASE_API_KEY: "synthetic-fixture-key",
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "synthetic.example.test",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "synthetic-fixture",
      NEXT_PUBLIC_FIREBASE_APP_ID: "synthetic-fixture-app",
    }) },
    build: {
      outDir, emptyOutDir: false, copyPublicDir: false,
      lib: { entry: path.join(root, "e2e/fixtures/goals-chat-cards.tsx"), name: "Fixture", formats: ["es"], fileName: () => "fixture.js" },
    },
  });
  script = readBrowserFixtureModule(outDir);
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
  css = transform({
    filename: "goals-chat-cards.css", minify: true,
    code: Buffer.from(stripAppFontFaces(compiler.build([...candidates])) + productFontStyle()),
  }).code.toString();
});

async function open(page: Page, theme: "light" | "dark", accent: "blue" | "gold", width: number) {
  await page.setViewportSize({ width, height: 2000 });
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
  await page.route("http://localhost/goals-chat-cards", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}" data-accent="${accent}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
  }));
  await page.goto("http://localhost/goals-chat-cards");
  await page.addScriptTag({ type: "module", url: await serveBrowserFixtureModule(page, "http://localhost", script) });
  await awaitProductFont(page);
  await expect(page.getByText("33%")).toBeVisible();
  await expect(page.getByText("Next", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Run a 5K/ })).toBeVisible();
}

/** Each run of text outside a solid button, with the colours the browser really paints. */
function readContrast(page: Page) {
  return page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const pen = canvas.getContext("2d", { willReadFrequently: true })!;
    const paint = (layers: string[]) => {
      pen.clearRect(0, 0, 1, 1);
      for (const layer of layers) { pen.fillStyle = layer; pen.fillRect(0, 0, 1, 1); }
      return [...pen.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const light = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const rows: { text: string; ratio: number }[] = [];
    for (const card of document.querySelectorAll("section")) {
      const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const text = walker.currentNode.textContent!.trim();
        const element = walker.currentNode.parentElement!;
        if (!text || !element.getClientRects().length) continue;
        if (["Save goal", "Mark goal complete"].includes(text)) continue; // The app's shared solid button.
        const layers: string[] = [];
        for (let node: Element | null = element; node; node = node.parentElement) layers.unshift(getComputedStyle(node).backgroundColor);
        const behind = light(paint(["#fff", ...layers]));
        const ink = light(paint(["#fff", ...layers, getComputedStyle(element).color]));
        rows.push({ text, ratio: Math.round(((Math.max(ink, behind) + 0.05) / (Math.min(ink, behind) + 0.05)) * 100) / 100 });
      }
    }
    return rows;
  });
}

for (const accent of ["blue", "gold"] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`goal cards stay readable in ${accent} ${theme}`, async ({ page }) => {
      await open(page, theme, accent, 390);
      const rows = await readContrast(page);
      expect(rows.length).toBeGreaterThan(30);
      if (process.env.GOALS_CARDS_SHOT_DIR) {
        await page.screenshot({ path: path.join(process.env.GOALS_CARDS_SHOT_DIR, `${accent}-${theme}.png`), fullPage: true });
        fs.writeFileSync(path.join(process.env.GOALS_CARDS_SHOT_DIR, `${accent}-${theme}.json`), JSON.stringify(rows, null, 1));
      }
      expect(rows.filter((row) => row.ratio < 4.5)).toEqual([]);
    });
  }
}

for (const width of [320, 390, 1280]) {
  test(`goal cards fit at ${width}px`, async ({ page }) => {
    await open(page, "light", "blue", width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    const cut = await page.locator("section").evaluateAll((cards) => cards.flatMap((card) => {
      const edge = card.getBoundingClientRect();
      return [...card.querySelectorAll("*")].filter((node) => {
        const box = node.getBoundingClientRect();
        return node.textContent && box.width > 0 && (box.right > edge.right + 0.5 || box.left < edge.left - 0.5);
      }).map((node) => node.textContent);
    }));
    expect(cut).toEqual([]);
  });
}
