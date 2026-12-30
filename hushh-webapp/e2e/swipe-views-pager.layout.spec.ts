import { expect, test, type Page } from "./helpers/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

/**
 * The shared pager with real Embla in a real browser: a first mouse drag on a
 * centred wide page, and the first swipe after a notice above the pager closes.
 */
let script: string;
let css: string;
let outDir: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), "swipe-views-pager-"));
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
    resolve: { alias: [{ find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root }] },
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
    build: {
      outDir, emptyOutDir: false,
      lib: { entry: path.join(root, "e2e/fixtures/swipe-views-pager.tsx"), name: "Fixture", formats: ["iife"], fileName: () => "fixture.js" },
    },
  });
  script = fs.readFileSync(path.join(outDir, "fixture.js"), "utf8");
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
  const { optimize } = await import("@tailwindcss/node");
  const modules = fs.readdirSync(outDir).filter((name) => name.endsWith(".css"))
    .map((name) => fs.readFileSync(path.join(outDir, name), "utf8")).join("\n");
  css = stripAppFontFaces(optimize(compiler.build([...candidates]) + modules, { minify: true }).code) + productFontStyle();
});

test.afterAll(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });


async function open(page: Page, query: string, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.route("http://localhost/swipe-views-pager**", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
  }));
  await page.goto("http://localhost/swipe-views-pager" + query);
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
  await expect(page.getByTestId("pane-first")).toBeVisible();
}

const pager = (page: Page) => page.locator('[data-swipe-views-root="true"]');
const reports = (page: Page) => page.evaluate(() => window.__pager.map(({ kind, value }) => `${kind}:${value}`));

/** Drags left across half the pager at a fixed height on the screen. */
async function dragLeft(page: Page, y: number) {
  const box = (await pager(page).boundingBox())!;
  const from = box.x + box.width * 0.8;
  await page.mouse.move(from, y);
  await page.mouse.down();
  for (let step = 1; step <= 10; step += 1) await page.mouse.move(from - (box.width * 0.5 * step) / 10, y);
  await page.mouse.up();
}

for (const select of ["optimistic", "route"] as const) {
  test(`the first mouse drag on a centred wide page changes the tab once (${select})`, async ({ page }) => {
    await open(page, `?select=${select}`, 1280, 800);
    const box = (await pager(page).boundingBox())!;
    expect(box).toMatchObject({ x: 232, width: 816 });

    await dragLeft(page, 400);
    await expect.poll(() => reports(page)).toEqual(["change:second", "commit:second"]);
    await expect.poll(async () => (await page.getByTestId("pane-second").boundingBox())!.x).toBe(box.x);

    await dragLeft(page, 400);
    await expect.poll(() => reports(page))
      .toEqual(["change:second", "commit:second", "change:third", "commit:third"]);
    await expect.poll(async () => (await page.getByTestId("pane-third").boundingBox())!.x).toBe(box.x);
  });
}

test("panes with a gap between them still come to rest on the pager's edge", async ({ page }) => {
  await open(page, "?gap=24&select=optimistic", 1280, 800);
  const { x } = (await pager(page).boundingBox())!;
  for (const [index, value] of ["second", "third"].entries()) {
    await dragLeft(page, 400);
    await expect.poll(async () => (await reports(page)).length).toBe((index + 1) * 2);
    await expect.poll(async () => (await page.getByTestId(`pane-${value}`).boundingBox())!.x).toBe(x);
  }
  expect(await reports(page)).toEqual(["change:second", "commit:second", "change:third", "commit:third"]);
});

for (const [width, height] of [[1280, 800], [390, 844]] as const) {
  for (const place of ["inside", "outside"] as const) {
    test(`a swipe at the bottom works after a notice ${place} the page closes, ${width}px`, async ({ page }) => {
      await open(page, `?notice=${place}&column=full&select=optimistic`, width, height);
      const fillsTo = async () => { const box = (await pager(page).boundingBox())!; return box.y + box.height; };
      await expect.poll(fillsTo).toBe(height);

      await page.getByRole("button", { name: "Close notice" }).click();
      await expect.poll(fillsTo).toBe(height);
      await dragLeft(page, height - 40);
      await expect.poll(() => reports(page)).toEqual(["change:second", "commit:second"]);
    });
  }
}

test("a notice that opens and closes again leaves the pager filling the page", async ({ page }) => {
  await open(page, "?notice=inside&column=full", 1280, 800);
  const box = async () => { const { y, height } = (await pager(page).boundingBox())!; return { y, height }; };
  await expect.poll(box).toEqual({ y: 160, height: 640 });
  for (let round = 0; round < 2; round += 1) {
    await page.getByRole("button", { name: "Close notice" }).click();
    await expect.poll(box).toEqual({ y: 0, height: 800 });
    await page.evaluate(() => window.dispatchEvent(new Event("fixture:open-notice")));
    await expect.poll(box).toEqual({ y: 160, height: 640 });
  }
});

/** Every screen with tabs along its top bar uses this layout. */
for (const width of [320, 390, 1280]) {
  test(`a tab screen swipes from edge to edge and to the bottom, with both gutters between pages, ${width}px`, async ({ page }) => {
    const height = 844;
    await open(page, "?inset=page&select=optimistic", width, height);
    const pane = async (name: string) => (await page.getByTestId(`pane-${name}`).boundingBox())!;
    const column = Math.max(0, (width - 816) / 2);
    const gutter = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--page-inline-gutter-standard")));
    const edge = async () => { const box = (await pager(page).boundingBox())!; return [box.x, box.x + box.width, box.y + box.height]; };
    await expect.poll(edge).toEqual([column, width - column, height]);
    expect((await pane("first")).x).toBe(column + gutter);
    expect(await page.locator("main").evaluate((root) => root.scrollHeight - root.clientHeight)).toBe(0);

    // The space the page keeps for the bars is empty, and it swipes too.
    await page.mouse.move(width / 2, height - 60);
    await page.mouse.down();
    for (let step = 1; step <= 5; step += 1) await page.mouse.move(width / 2 - 20 * step, height - 60);
    const [first, second] = [await pane("first"), await pane("second")];
    expect(first.x).toBeLessThan(column + gutter);
    expect(second.x - (first.x + first.width)).toBeCloseTo(2 * gutter, 0);
    for (let step = 1; step <= 5; step += 1) await page.mouse.move(width / 2 - 100 - (width / 2 - 104) * step / 5, height - 60);
    await page.mouse.up();
    await expect.poll(() => reports(page)).toEqual(["change:second", "commit:second"]);
    await expect.poll(async () => (await pane("second")).x).toBe(column + gutter);
  });
}

test("a pressed tab answers before its page is drawn", async ({ page }) => {
  await open(page, "?inset=page&slow=300", 390, 844);
  const tab = page.getByRole("tab", { name: "Second" });
  const box = (await tab.boundingBox())!;
  await page.evaluate(() => {
    const at = () => document.querySelector('[data-testid="pane-second"]')!.getBoundingClientRect().x;
    const chosen = () => document.querySelectorAll('[role="tab"]')[1]!.getAttribute("aria-selected") === "true";
    const rest = at();
    window.addEventListener("pointerdown", () => {
      const start = performance.now();
      const seen = { chosen: 0, moved: 0, longest: 0 };
      let last = start;
      const frame = () => {
        const now = performance.now();
        seen.longest = Math.max(seen.longest, now - last);
        last = now;
        if (!seen.chosen && chosen()) seen.chosen = now - start;
        if (!seen.moved && Math.abs(at() - rest) > 1) seen.moved = now - start;
        if (now - start < 1500) requestAnimationFrame(frame);
        else (window as unknown as { __press: typeof seen }).__press = seen;
      };
      requestAnimationFrame(frame);
    }, { capture: true, once: true });
  });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  const press = await (await page.waitForFunction(() => (window as unknown as { __press?: { chosen: number; moved: number; longest: number } }).__press)).jsonValue();
  test.info().annotations.push({ type: "press", description: JSON.stringify(press) });
  // The page takes 300 ms. The press never waits for it, and no frame of the slide does.
  expect(press!.longest).toBeLessThan(100);
  expect(press!.chosen).toBeGreaterThan(0);
  expect(press!.chosen).toBeLessThan(100);
  expect(press!.moved).toBeGreaterThan(0);
  expect(press!.moved).toBeLessThan(100);
});
