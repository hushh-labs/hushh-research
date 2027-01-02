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
  const ports = path.join(root, "e2e/fixtures/public-knowledge-ports.ts");
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "public-knowledge-"));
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
        { find: /^next\/navigation$/, replacement: ports },
        ...["@/hooks/use-auth", "@/lib/services/auth-service", "@/lib/services/api-service", "@/lib/services/developer-portal-service"]
          .map(find => ({ find, replacement: ports })),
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
        lib: { entry: path.join(root, "e2e/fixtures/public-knowledge.tsx"), name: "Fixture", formats: ["es"], fileName: () => "fixture.js" },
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
    css = transform({ filename: "public-knowledge.css", code: Buffer.from(css), minify: true }).code.toString();
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

async function load(page: Page, route: string) {
  await page.goto("http://public.test" + route);
  await page.addStyleTag({ content: css });
  await mountBrowserFixtureModule(page, script);
  await page.locator("#root > *").first().waitFor({ state: "attached", timeout: 4000 });
  await awaitProductFont(page);
}
for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(theme + " " + width, async ({ page }, info) => {
      const errors: string[] = [];
      page.on("pageerror", error => { errors.push(error.message); });
      page.on("console", event => { if (event.type() === "error") errors.push(event.text()); });
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin === "http://public.test" && route.request().resourceType() === "document") {
          return route.fulfill({ contentType: "text/html", body:
            '<!doctype html><html class="' + theme + '"><head><meta charset="utf-8"></head><body><div id="root" data-app-scroll-root="true" style="height:100dvh;overflow:auto"></div></body></html>' });
        }
        if (url.origin === "http://public.test" && /^\/intro\/[\w.-]+$/.test(url.pathname)) {
          return route.fulfill({ path: path.join(process.cwd(), "public", url.pathname) });
        }
        errors.push(url.pathname);
        return route.abort();
      });
      const headers: { x: number; y: number }[] = [];
      for (const name of ["blog", "developers", "research", "welcome", "protocol", "post"]) {
        const route = name === "welcome" ? "/" : name === "protocol" ? "/research/protocol"
          : name === "post" ? "/blog/financial-health-at-the-speed-of-consent" : "/welcome?tab=" + name;
        await load(page, route);
        const panel = page.getByRole("tabpanel").first();
        if (name === "welcome") {
          const intro = page.locator("[data-agent-one-intro]");
          const flags = intro.locator("canvas");
          // Even without a CSS clock the flags must be painted once after the sprite loads.
          await expect.poll(() => flags.evaluate(canvas => {
            const layer = canvas as HTMLCanvasElement;
            const pixels = layer.getContext("2d")!.getImageData(0, 0, layer.width, layer.height);
            return new Uint32Array(pixels.data.buffer).some(pixel => pixel !== 0);
          })).toBe(true);
          await expect.poll(() => flags.evaluate(canvas => canvas.getAnimations().length)).toBe(0);
          await expect(intro.getByRole("link", { name: "Create your One", exact: true })).toBeInViewport();
        }
        if (route.startsWith("/welcome?")) {
          const header = panel.locator(".app-page-header-region header").first();
          await header.waitFor({ timeout: 4000 });
          const box = await header.evaluate(element => {
            // Resolve CSS color spaces and alpha through the browser's own sRGB conversion.
            const ctx = document.createElement("canvas").getContext("2d")!;
            function paint(color: string) {
              ctx.fillStyle = color;
              ctx.fillRect(0, 0, 1, 1);
              const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, channel => {
                const n = channel / 255;
                return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
              });
              return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05;
            }
            const background = paint(getComputedStyle(element).backgroundColor);
            const ink = paint(getComputedStyle(element.querySelector("p")!).color);
            const rect = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            const icon = getComputedStyle(element.firstElementChild!);
            return { x: rect.left, y: rect.top, w: rect.width, r: parseFloat(style.borderRadius),
              pad: parseFloat(style.paddingLeft), inner: parseFloat(icon.borderRadius),
              contrast: Math.max(background / ink, ink / background) };
          });
          headers.push(box);
          expect.soft(box.contrast).toBeGreaterThanOrEqual(4.5);
          expect.soft(box.r).toBeGreaterThan(0);
          expect.soft(box.pad).toBeGreaterThan(0);
          if (name === "developers") {
            const editor = panel.locator('[data-slot="developer-code-editor"]').first();
            const delta = await editor.evaluate(element => {
              const parent = getComputedStyle(element.parentElement!);
              const inner = parseFloat(getComputedStyle(element).borderRadius);
              return inner - Math.max(6, parseFloat(parent.borderRadius) - parseFloat(parent.paddingLeft));
            });
            expect.soft(delta).toBe(0);
          } else {
            const row = panel.locator("a").filter({ has: page.locator("time") }).first();
            await expect(row.locator("time")).toBeVisible();
            // An outer minimum height can leave a strip that does not open the article.
            const deadSpace = await row.evaluate(el =>
              el.parentElement!.getBoundingClientRect().height - el.getBoundingClientRect().height,
            );
            expect.soft(deadSpace).toBe(0);
            if (width === 390) {
              const leading = await row.evaluate(el => {
                const title = el.querySelector('[data-slot="settings-row-title"]')!;
                return title.getBoundingClientRect().left - el.querySelector("time")!.getBoundingClientRect().left;
              });
              expect.soft(Math.abs(leading)).toBeLessThanOrEqual(2);
            }
          }
          console.log("PROOF", theme, width, name, JSON.stringify(box));
          expect.soft(Math.abs(box.x * 2 + box.w - width)).toBeLessThanOrEqual(2);
          expect.soft(box.inner).toBe(Math.max(6, box.r - box.pad));
        }
        await page.screenshot({ path: info.outputPath(name + ".png") });
        expect.soft(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.getElementById("root")!.scrollWidth) - innerWidth), name).toBe(0);
        expect.soft(await page.locator("select:visible").count()).toBe(0);
        if (name === "protocol") {
          const next = page.getByRole("button", { name: /^Next /i });
          await expect(next).toBeVisible();
          await page.locator("#root").evaluate(root => { root.scrollTop = root.scrollHeight; });
          if (width === 390) {
            const contents = page.getByRole("button", { name: "Contents", exact: true });
            await expect.poll(async () => {
              const pager = await next.boundingBox();
              const fab = await contents.boundingBox();
              return pager && fab ? fab.y - pager.y - pager.height : -1;
            }).toBeGreaterThanOrEqual(6);
          }
          await page.screenshot({ path: info.outputPath("pager.png") });
          await next.click({ timeout: 3000 });
          const previous = page.getByRole("button", { name: /^Previous /i });
          await expect(previous).toBeVisible();
          await expect.poll(() => page.locator("#root").evaluate(root => root.scrollTop)).toBe(0);
          await previous.click({ timeout: 3000 });
          await expect(previous).toHaveCount(0);
        }
      }
      for (const box of headers) {
        expect(Math.abs(box.y - headers[0]!.y)).toBeLessThanOrEqual(2);
        expect(Math.abs(box.x - headers[0]!.x)).toBeLessThanOrEqual(2);
      }
      expect(errors).toEqual([]);
    });
  }
}
