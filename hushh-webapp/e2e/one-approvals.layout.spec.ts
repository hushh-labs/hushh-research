import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

for (const width of [390, 1280]) {
  for (const dark of [false, true]) {
    test(`One approvals keep usable decisions at ${width}px ${dark ? "dark" : "light"}`, async ({ page }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.setViewportSize({ width, height: 900 });
      const url = "http://localhost/one-approvals";
      await page.route(url, route => route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html class="${dark ? "dark" : ""}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
      }));
      await page.goto(url);
      await awaitProductFont(page);
      await page.route("http://localhost/**/*.js", route => {
        const body = scripts.get(new URL(route.request().url()).pathname.slice(1));
        return body ? route.fulfill({ contentType: "text/javascript", body }) : route.abort();
      });
      await page.addScriptTag({ type: "module", url: new URL(script, url).href });
      await expect.poll(() => errors.length || page.locator('[role="tab"]').count()).toBeGreaterThan(0);
      expect(errors).toEqual([]);
      const tabs = page.getByRole("tab");
      await expect(tabs).toHaveCount(3);
      const rename = page.getByRole("button", { name: "Rename", exact: true });
      await expect(rename).toBeVisible();
      if (width === 390) {
        const header = tabs.or(rename).or(page.getByRole("button", { name: "Close One profile" }));
        await expect(header).toHaveCount(5);
        await expect.poll(() => header.evaluateAll(nodes => nodes.every(node => {
          const box = node.getBoundingClientRect();
          return box.width >= 44 && box.height >= 44;
        }))).toBe(true);
      }
      await page.getByRole("tab", { name: "Approvals" }).click();
      const group = page.getByTestId("one-approvals-group");
      await expect(group.getByText("This request couldn’t be displayed.")).toBeVisible();
      const review = group.getByRole("button", { name: "Review shared information" });
      const decision = group.getByRole("button", { name: /^Connection request from/ });
      await expect(group.getByRole("link", { name: "Review" })).toHaveCount(0);
      await review.click();
      await decision.click();
      await expect(review).toHaveAttribute("aria-expanded", "true");
      await expect(decision).toHaveAttribute("aria-expanded", "true");
      await expect(group.getByRole("link", { name: "Review" })).toBeVisible();
      await expect(group.locator("select")).toHaveCount(0);
      await expect(group).not.toContainText("private provider error");
      const controls = group.locator("a,button");
      await expect(controls).toHaveCount(7);
      await expect.poll(() => controls.evaluateAll(nodes => nodes.every(node => {
        const box = node.getBoundingClientRect();
        return box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= innerWidth &&
          node.scrollWidth <= node.clientWidth + 1;
      }))).toBe(true);
      expect(await group.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath("approvals.png"), animations: "disabled" });
      await group.getByRole("button", { name: "Retry" }).click();
      await expect(group.getByText("Some requests couldn’t be refreshed.")).toHaveCount(0);
      await group.getByRole("button", { name: /Decline .*tap again/ }).click();
      await group.getByRole("button", { name: "Confirm Decline" }).click();
      await expect(group.getByRole("alert")).toContainText("couldn’t confirm the result");
      await expect(group.getByRole("link", { name: "Review" })).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
}

// Use the same session and device boundaries as the Tasks panel in this sheet.
const scripts = new Map<string, string>();
let script: string;
let css: string;
test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const entry = path.join(root, "e2e/fixtures/one-approvals.tsx");
  const boundary = path.join(root, "e2e/fixtures/todo-agent-feed-boundaries.tsx");
  const result = await build({
    configFile: false, publicDir: false, logLevel: "error",
    oxc: { jsx: { runtime: "automatic" } },
    resolve: { alias: [
      { find: "@/lib/feed/use-feed-actionables", replacement: entry },
      ...["next/navigation", "next/link", "@/hooks/use-auth", "@/lib/capacitor/native-drawers",
        "@/lib/vault/vault-context", "@/lib/agent/use-one-display-name", "@/components/profile/live-mirror-preview",
        "@/components/app-ui/native-feature-page", "@/lib/services/auth-service", "@/lib/firebase/config",
      ].map(find => ({ find, replacement: boundary })),
      { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
    ] },
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
    plugins: [{
      name: "approvals-fixture",
      enforce: "pre",
      load(id) {
        // Relative imports bypass Vite aliases. Keep both paths on the same test session.
        if (id.endsWith("/lib/firebase/config.ts") || id.endsWith("/lib/services/auth-service.ts")) {
          return `export * from ${JSON.stringify(boundary)};`;
        }
        if (id.endsWith("/browser-tab-manager.tsx")) return "export function BrowserTabManager() { return null; }";
        if (id.endsWith("/stream-progress-panel.tsx")) return "export const humanizeToolBadge = name => name;";
        if (id.endsWith("/one-todo-preview.tsx")) return "export function OneTodoPreview() { return null; }";
        return null;
      },
      transform(source, id) {
        if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id)) {
          for (const token of scanner.scanFiles([{ content: source, extension: "tsx" }])) candidates.add(token);
        }
      },
    }],
    build: { write: false, rolldownOptions: { output: { entryFileNames: "entry.js", chunkFileNames: "[hash].js" } }, lib: { entry, name: "Fixture", formats: ["es"] } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!bundle || !("output" in bundle)) throw new Error("Approvals fixture did not build");
  let modules = "";
  for (const file of bundle.output) {
    if (file.type === "chunk") {
      scripts.set(file.fileName, file.code);
      if (file.isEntry) script = file.fileName;
    }
    if (file.type === "asset" && file.fileName.endsWith(".css")) modules += file.source;
  }
  const { compile } = await import("tailwindcss");
  const compiler = await compile(
    fs.readFileSync(path.join(root, "app/globals.css"), "utf8").replace(/^@source\s+[^;]+;\s*$/gm, ""),
    {
      base: path.join(root, "app"),
      loadStylesheet: async (id, base) => {
        const file = id === "tailwindcss" ? path.join(root, "node_modules/tailwindcss/index.css")
          : id === "tw-animate-css" ? path.join(root, "node_modules/tw-animate-css/dist/tw-animate.css") : path.resolve(base, id);
        return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
      },
    },
  );
  const { optimize } = await import("@tailwindcss/node");
  css = stripAppFontFaces(optimize(compiler.build([...candidates]) + modules, { minify: true }).code) + productFontStyle();
});
