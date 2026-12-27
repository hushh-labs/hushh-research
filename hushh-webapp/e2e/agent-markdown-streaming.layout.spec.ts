import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import {
  mountBrowserFixtureModule,
  readBrowserFixtureModule,
  type BrowserFixtureModule,
} from "./fixtures/browser-fixture-module";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

/**
 * An answer being written, measured in a real browser: the real `AgentMarkdown`
 * in the real chat bubble receives one rich answer a few characters at a time.
 * Text a person is already reading must not move, raw syntax must not flash,
 * and a wide table or code line must scroll in its own box, not the page.
 *
 * Run: CI=1 npx playwright test e2e/agent-markdown-streaming.layout.spec.ts --project=chromium --project=webkit
 */

const FENCE = "```";
const ANSWER = [
  "## Plans compared",
  "",
  "The **Pro plan** is *best* for `three` people, ~~not Basic~~. See [the pricing page](https://example.com/pricing?a=1).",
  "",
  "| Plan | Monthly | Annual | Storage included | Support response time |",
  "|:---|---:|:---:|---|---|",
  "| **Basic** | $9 | $90 | 100 GB of storage | Two business days |",
  "| Pro | $19 | $190 | 2 TB of storage | [Within an hour](https://example.com/sla) |",
  "",
  "> [!WARNING]",
  "> Prices change on **1 January**.",
  "",
  "- [x] Compare prices",
  "- [ ] Pick **Pro** or [Basic](https://example.com/basic) today",
  "  - Ask the team",
  "",
  `${FENCE}bash`,
  "curl -sS https://api.example.com/v1/plans/export --output plans-for-everyone-in-the-team.csv",
  FENCE,
  "",
  ":::details How I compared them",
  "I read both pages.",
  ":::",
  "",
  "> Pick the one you will use.",
  "",
  "That is all.",
].join("\n");

let css: string;
let script: BrowserFixtureModule;
let outDir: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const { compile } = await import("tailwindcss");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const boundaries = path.join(root, "e2e/fixtures/agent-markdown-boundaries.ts");
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-markdown-streaming-"));
  await build({
    configFile: false,
    logLevel: "error",
    plugins: [
      {
        name: "fixture-css-candidates",
        transform(source, id) {
          if (id.includes("node_modules") || !/\.[tj]sx?$/.test(id)) return;
          for (const candidate of scanner.scanFiles([{ content: source, extension: "tsx" }])) {
            candidates.add(candidate);
          }
        },
      },
    ],
    oxc: { jsx: { runtime: "automatic", development: false } },
    resolve: {
      alias: [
        { find: /^@\/components\/agent\/agent-structured-experience$/, replacement: boundaries },
        { find: /^next\/navigation$/, replacement: boundaries },
        { find: "@hushh/morphy", replacement: `${root}/packages/morphy/src` },
        { find: "@", replacement: root },
      ],
    },
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/agent-markdown-streaming.tsx"),
        name: "Fixture",
        formats: ["es"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = readBrowserFixtureModule(outDir);
  const compiler = await compile(
    fs
      .readFileSync(path.join(root, "app/globals.css"), "utf8")
      .replace(/^@source\s+[^;]+;\s*$/gm, ""),
    {
      base: path.join(root, "app"),
      loadStylesheet: async (id, base) => {
        const packaged: Record<string, string> = {
          tailwindcss: "node_modules/tailwindcss/index.css",
          "tw-animate-css": "node_modules/tw-animate-css/dist/tw-animate.css",
        };
        const file = packaged[id] ? path.join(root, packaged[id]) : path.resolve(base, id);
        return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
      },
    },
  );
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle();
});

test.afterAll(() => {
  if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
});

async function mount(page: Page, width: number, theme: "light" | "dark") {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.setViewportSize({ width, height: 900 });
  await page.route("http://localhost/streaming", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html class="${theme}" data-accent="blue"><head><title>Answer being written</title><link rel="icon" href="data:,"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${css}</style><style>html,body{height:auto}</style></head><body><div id="root"></div></body></html>`,
    }),
  );
  await page.goto("http://localhost/streaming");
  await mountBrowserFixtureModule(page, script);
  await awaitProductFont(page);
  await expect(page.getByTestId("answer")).toBeAttached();
  return errors;
}

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`an answer keeps its place while it is written at ${width}px in ${theme}`, async ({ page }, info) => {
      const errors = await mount(page, width, theme);

      const problems = await page.evaluate((answer) => {
        const found: string[] = [];
        const raw = /\*|~~|`|\|\s*:?-|^\s*\||:::|\]\(|\[|#{1,6} /m;
        let settledTops: number[] = [];
        for (let end = 1; end <= answer.length; end += 1) {
          window.showAnswer(answer.slice(0, end), true);
          const root = document.querySelector<HTMLElement>('[data-slot="markdown"]')!;
          const at = JSON.stringify(answer.slice(Math.max(0, end - 24), end));
          const copy = root.cloneNode(true) as HTMLElement;
          copy.querySelectorAll("pre").forEach((code) => code.remove());
          const shown = raw.exec(copy.textContent ?? "");
          if (shown) found.push(`raw ${JSON.stringify(shown[0])} after ${at}`);
          const page = document.documentElement;
          if (page.scrollWidth > page.clientWidth) found.push(`page scrolls sideways after ${at}`);
          // The tops of blocks already on screen: nothing being read may move.
          const tops = [...root.children].map((block) => block.getBoundingClientRect().top);
          settledTops.forEach((top, index) => {
            if (tops[index] === undefined || Math.abs(tops[index] - top) > 0.5) {
              found.push(`block ${index} moved ${top} to ${tops[index]} after ${at}`);
            }
          });
          settledTops = tops;
        }
        return found;
      }, ANSWER);
      expect(problems).toEqual([]);

      const answer = page.getByTestId("answer");
      const height = (await answer.boundingBox())!.height;
      await page.evaluate((text) => window.showAnswer(text, false), ANSWER);
      expect((await answer.boundingBox())!.height, "finishing repaints nothing").toBeCloseTo(height, 0);

      const table = answer.locator("[data-agent-table-scroll]");
      const align = (cell: Element) => getComputedStyle(cell).textAlign;
      const cells = table.locator("tbody tr").first().locator("td");
      expect(await cells.nth(1).evaluate(align)).toBe("right");
      expect(await cells.nth(2).evaluate(align)).toBe("center");
      if (width === 390) {
        const overflow = await table.evaluate((box) =>
          [box, ...box.querySelectorAll("*")].some((el) => {
            const mode = getComputedStyle(el).overflowX;
            return el.scrollWidth > el.clientWidth && (mode === "auto" || mode === "scroll");
          }),
        );
        expect(overflow, "a wide table scrolls in its own box").toBe(true);
      }
      await expect(answer.locator('[data-agent-callout="warning"]')).toBeVisible();
      const task = answer.locator("[data-agent-task-check]").nth(1).locator("..");
      const lines = await task.evaluate((item) => {
        const box = (element: Element) => element.getBoundingClientRect();
        const check = box(item.querySelector("[data-agent-task-check]")!);
        const nested = box(item.querySelector("ul")!);
        const bold = box(item.querySelector("strong")!);
        const link = box(item.querySelector("a")!);
        return {
          sentenceStaysOnOneLine: Math.abs(bold.bottom - link.bottom) < 8,
          nestedPointIsBelow: nested.top >= bold.bottom,
          nestedPointIsIndented: nested.left >= check.right,
          textStartsAfterBox: bold.left > check.right,
        };
      });
      expect(lines).toEqual({
        sentenceStaysOnOneLine: true,
        nestedPointIsBelow: true,
        nestedPointIsIndented: true,
        textStartsAfterBox: true,
      });
      await expect(answer.locator("details summary")).toHaveText("How I compared them");
      expect(errors).toEqual([]);
      await page.screenshot({ path: info.outputPath("finished.png"), fullPage: true });
    });
  }
}

test("Copy waits for the code block to finish without moving it", async ({ page }) => {
  const errors = await mount(page, 390, "light");
  const open = `Run:\n\n${FENCE}bash\nnpm test`;
  await page.evaluate((text) => window.showAnswer(text, true), open);
  const block = page.locator("[data-agent-code-block]");
  const copy = block.getByRole("button", { name: "Copy code" });
  await expect(copy).toBeDisabled();
  await expect(copy).toHaveCSS("opacity", "0");
  const before = await block.boundingBox();
  await page.evaluate((text) => window.showAnswer(text, true), `${open}\n${FENCE}`);
  await expect(copy).toBeEnabled();
  await expect(copy).toHaveCSS("opacity", "1");
  expect(await block.boundingBox()).toEqual(before);
  expect(errors).toEqual([]);
});
