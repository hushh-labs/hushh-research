import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

/**
 * The explicit memory-save receipt card at the pixel grid (founder bar,
 * 2026-09-29): 16 px symmetric insets, spacing on the 4 and 8 pt tokens, four
 * equal count tiles with tabular numerals, and category counts in fixed-width
 * columns whose digits line up row to row. Light and dark, phone and desktop.
 * Set MEMORY_SAVE_CARD_SHOT_DIR to capture one screenshot per theme and width.
 */
const modules = new Map<string, string>();
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const result = await build({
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
      { find: "@/lib/firebase/config", replacement: path.join(root, "e2e/fixtures/requester-consent-card-boundaries.tsx") },
      { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
    ] },
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
    build: {
      write: false,
      lib: { entry: path.join(root, "e2e/fixtures/memory-save-card.tsx"), formats: ["es"], fileName: () => "fixture.js" },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  for (const output of outputs) {
    if (!("output" in output)) continue;
    for (const chunk of output.output) {
      if (chunk.type === "chunk") modules.set(chunk.fileName, chunk.code);
    }
  }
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
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle();
});

async function open(page: Page, theme: "light" | "dark", state = "full") {
  // Settled frames only: the disclosure caret turns on open.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("http://localhost/memory-save-card**", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
  }));
  await page.goto(`http://localhost/memory-save-card?state=${state}`);
  // Serve the card and its lazy imports locally without copying public assets.
  for (const [name, body] of modules) {
    await page.route(`http://localhost/${name}`, (route) => route.fulfill({ contentType: "text/javascript", body }));
  }
  await page.addScriptTag({ type: "module", url: "http://localhost/fixture.js" });
  await awaitProductFont(page);
  await expect(page.getByTestId("memory-save-card")).toBeVisible();
}

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error("element has no box");
  return bounds;
}

const onGrid = (value: number, unit: number) => Math.abs(value / unit - Math.round(value / unit)) < 0.02;

for (const theme of ["light", "dark"] as const)
  for (const [width, height] of [[393, 852], [1440, 900]] as const)
    test(`memory save card sits on the 4/8 grid at ${width}px, ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await open(page, theme);
      const card = page.getByTestId("memory-save-card");
      await expect(card.getByRole("status")).toHaveText("Partly saved to Memory");

      // Symmetric 16 px insets on all four sides.
      const padding = await card.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft].map(parseFloat);
      });
      expect(padding).toEqual([16, 16, 16, 16]);
      const cardBox = await box(card);
      const borderWidth = await card.evaluate((element) => parseFloat(getComputedStyle(element).borderLeftWidth));
      const counts = page.getByTestId("memory-save-counts");
      const countsBox = await box(counts);
      const leftInset = countsBox.x - (cardBox.x + borderWidth);
      const rightInset = cardBox.x + cardBox.width - borderWidth - (countsBox.x + countsBox.width);
      expect(Math.abs(leftInset - rightInset)).toBeLessThan(0.5);
      expect(leftInset).toBeCloseTo(16, 0);

      // Vertical rhythm: every gap between sections is 12 px (the 4 pt scale).
      const sections = card.locator(":scope > *");
      const sectionBoxes = [];
      for (let index = 0; index < (await sections.count()); index += 1) sectionBoxes.push(await box(sections.nth(index)));
      for (let index = 1; index < sectionBoxes.length; index += 1) {
        const gap = sectionBoxes[index]!.y - (sectionBoxes[index - 1]!.y + sectionBoxes[index - 1]!.height);
        expect(gap, `gap before section ${index}`).toBeCloseTo(12, 0);
      }

      // Four equal tiles, 8 px apart, 64 px tall, numerals tabular and centred.
      const tiles = page.getByTestId("memory-save-count");
      await expect(tiles).toHaveCount(4);
      const tileBoxes = await Promise.all([0, 1, 2, 3].map((index) => box(tiles.nth(index))));
      for (const tile of tileBoxes) {
        expect(Math.abs(tile.width - tileBoxes[0]!.width)).toBeLessThan(0.5);
        expect(tile.height).toBeCloseTo(64, 0);
        expect(onGrid(tile.height, 8)).toBe(true);
      }
      for (let index = 1; index < 4; index += 1) {
        const gap = tileBoxes[index]!.x - (tileBoxes[index - 1]!.x + tileBoxes[index - 1]!.width);
        expect(gap).toBeCloseTo(8, 0);
      }
      for (const numeric of await tiles.locator("dd").all()) {
        expect(await numeric.evaluate((element) => getComputedStyle(element).fontVariantNumeric)).toContain("tabular-nums");
      }

      // Category counts: fixed 56 px columns whose right edges align row to row.
      await card.getByText("Show what changed").click();
      const rows = page.getByTestId("memory-save-domain-row");
      await expect(rows).toHaveCount(5);
      const columns: number[][] = [[], [], []];
      for (const row of await rows.all()) {
        const cells = row.getByTestId("memory-save-domain-count");
        for (let column = 0; column < 3; column += 1) {
          const cell = cells.nth(column);
          const cellBox = await box(cell);
          expect(cellBox.width).toBeCloseTo(56, 0);
          expect(cellBox.height).toBeCloseTo(32, 0);
          expect(await cell.evaluate((element) => getComputedStyle(element).fontVariantNumeric)).toContain("tabular-nums");
          columns[column]!.push(cellBox.x + cellBox.width);
        }
      }
      for (const edges of columns) expect(Math.max(...edges) - Math.min(...edges)).toBeLessThan(0.5);

      // The synthetic candidates have no verifiable payload. Saving must stay blocked.
      await expect(card.getByRole("button", { name: "Save these 2 too" })).toBeDisabled();
      // Controls meet the 44 px target and nothing scrolls sideways.
      for (const control of [card.getByRole("button", { name: "Save these 2 too" }), card.getByRole("link", { name: "View Memory" }),
        card.getByText("Show what changed")]) {
        expect((await box(control)).height).toBeGreaterThanOrEqual(44);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
      // Brand and punctuation: never a sparkle glyph or an em dash on the card.
      const text = (await card.textContent()) ?? "";
      expect(text).not.toMatch(/[—–]/);
      expect(await card.locator("[data-icon*='sparkle' i], [class*='sparkle' i]").count()).toBe(0);
      expect(errors).toEqual([]);

      const metrics = { width, theme, padding, leftInset, rightInset, tileWidth: tileBoxes[0]!.width,
        tileHeight: tileBoxes[0]!.height, sectionGaps: sectionBoxes.slice(1).map((section, index) =>
          Math.round((section.y - (sectionBoxes[index]!.y + sectionBoxes[index]!.height)) * 100) / 100),
        columnEdgeSpread: columns.map((edges) => Math.round((Math.max(...edges) - Math.min(...edges)) * 100) / 100) };
      testInfo.annotations.push({ type: "geometry", description: JSON.stringify(metrics) });
      const shotDir = process.env.MEMORY_SAVE_CARD_SHOT_DIR;
      if (shotDir) {
        fs.mkdirSync(shotDir, { recursive: true });
        fs.writeFileSync(path.join(shotDir, `geometry-${width}-${theme}.json`), JSON.stringify(metrics, null, 2));
        await page.setViewportSize({ width, height: 1800 });
        await card.screenshot({ path: path.join(shotDir, `memory-save-card-${width}-${theme}.png`) });
      }
    });

test("a save that changed nothing says so and shows no zero-count noise", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await open(page, "light", "unchanged");
  const card = page.getByTestId("memory-save-card");
  await expect(card.getByRole("status")).toHaveText("Already in Memory");
  await expect(card).toContainText("51 details were already in Memory.");
  await expect(card.getByTestId("memory-save-needs-owner")).toHaveCount(0);
  await expect(card.getByTestId("memory-save-details")).toHaveCount(0);
});

/**
 * The line-by-line coverage view of a resumable save (lib/pkm/pkm-save-job.ts):
 * every line says where it was saved, why it was not, or "Not yet saved" with
 * Retry. Glyphs and text sit in two columns that line up row to row, rows sit
 * on the 4 pt grid with equal insets, and the same holds with every line's
 * text widened, because CI's Linux fonts set text wider than a Mac.
 */
async function measureCoverage(page: Page) {
  const list = page.getByTestId("memory-save-coverage-lines");
  const listBox = await box(list);
  const rows = list.getByTestId("memory-save-coverage-line");
  const measured = [];
  for (const row of await rows.all()) {
    const rowBox = await box(row);
    const glyph = await box(row.locator("svg").first());
    const text = await box(row.locator(":scope > span").nth(1));
    const padding = await row.evaluate((element) => {
      const style = getComputedStyle(element);
      return [parseFloat(style.paddingTop), parseFloat(style.paddingBottom)];
    });
    measured.push({ rowBox, glyph, text, padding });
  }
  return { listBox, rows: measured };
}

function assertCoverageGeometry(geometry: Awaited<ReturnType<typeof measureCoverage>>, label: string) {
  const { listBox, rows } = geometry;
  expect(rows.length, label).toBe(12);
  for (const [index, row] of rows.entries()) {
    const where = `${label} row ${index + 1}`;
    // Equal insets: 12 px from the list's inner edges on both sides, 8 px above and below.
    const left = row.rowBox.x - listBox.x;
    const right = listBox.x + listBox.width - (row.rowBox.x + row.rowBox.width);
    expect(Math.abs(left - right), where).toBeLessThan(0.5);
    expect(left, where).toBeCloseTo(12, 0);
    expect(row.padding, where).toEqual([8, 8]);
    // Row heights on the 4 pt grid; 20 px glyph, 8 px to its text.
    expect(onGrid(row.rowBox.height, 4), `${where} height ${row.rowBox.height}`).toBe(true);
    expect(row.glyph.width, where).toBeCloseTo(20, 0);
    expect(row.text.x - (row.glyph.x + row.glyph.width), where).toBeCloseTo(8, 0);
    expect(row.text.x + row.text.width, where).toBeLessThanOrEqual(row.rowBox.x + row.rowBox.width + 0.5);
  }
  for (const column of [(row: (typeof rows)[number]) => row.glyph.x, (row: (typeof rows)[number]) => row.text.x]) {
    const edges = rows.map(column);
    expect(Math.max(...edges) - Math.min(...edges), `${label} column`).toBeLessThan(0.5);
  }
  // Consecutive rows abut: no stray gap or overlap between them.
  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1]!.rowBox;
    expect(Math.abs(rows[index]!.rowBox.y - (previous.y + previous.height)), `${label} seam ${index}`).toBeLessThan(0.5);
  }
}

for (const theme of ["light", "dark"] as const)
  for (const [width, height] of [[393, 852], [1440, 900]] as const)
    test(`memory save coverage lines sit on the grid at ${width}px, ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await open(page, theme, "coverage");
      const card = page.getByTestId("memory-save-card");

      // The gap is stated with a Retry before anything is expanded.
      const gaps = card.getByTestId("memory-save-gaps");
      await expect(gaps).toContainText("2 lines are not yet saved.");
      expect(await gaps.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft].map(parseFloat);
      })).toEqual([12, 12, 12, 12]);
      const retry = card.getByRole("button", { name: "Retry 2 lines" });
      expect((await box(retry)).height).toBeGreaterThanOrEqual(44);
      // Flat Morphy press: the ripple host is mounted inside the control, and nothing scales.
      await expect(retry.locator(".morphy-ripple-host")).toHaveCount(1);
      expect(await retry.evaluate((element) => getComputedStyle(element).transform)).toBe("none");

      // Section rhythm still holds with the two new sections.
      const sections = card.locator(":scope > *");
      const sectionBoxes = [];
      for (let index = 0; index < (await sections.count()); index += 1) sectionBoxes.push(await box(sections.nth(index)));
      for (let index = 1; index < sectionBoxes.length; index += 1) {
        const gap = sectionBoxes[index]!.y - (sectionBoxes[index - 1]!.y + sectionBoxes[index - 1]!.height);
        expect(gap, `gap before section ${index}`).toBeCloseTo(12, 0);
      }

      await card.getByText("Show line by line").click();
      await expect(card.getByTestId("memory-save-coverage-summary")).toHaveText("9 of 12 lines accounted for");
      const details = card.getByTestId("memory-save-coverage-detail");
      await expect(details.nth(2)).toHaveText("Saved in Work context > Stack > Item 1");
      await expect(details.nth(5)).toHaveText("Already in Memory");
      await expect(details.nth(7)).toHaveText("Waiting for your OK");
      await expect(details.nth(8)).toHaveText("Not yet saved");
      await expect(details.nth(11)).toHaveText("A disclaimer, not a detail");
      expect((await box(card.getByText("Show line by line"))).height).toBeGreaterThanOrEqual(44);

      const geometry = await measureCoverage(page);
      assertCoverageGeometry(geometry, `${width}px ${theme}`);
      const shotDir = process.env.MEMORY_SAVE_CARD_SHOT_DIR;
      if (shotDir) {
        fs.mkdirSync(shotDir, { recursive: true });
        await page.setViewportSize({ width, height: 2000 });
        await card.screenshot({ path: path.join(shotDir, `memory-save-coverage-${width}-${theme}.png`) });
        await page.setViewportSize({ width, height });
      }

      // Widened text: CI renders text wider than a Mac; the geometry must hold.
      await page.addStyleTag({ content: "[data-testid='memory-save-coverage-line'] span{letter-spacing:0.3px}" });
      const widened = await measureCoverage(page);
      assertCoverageGeometry(widened, `${width}px ${theme} widened`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);

      const text = (await card.textContent()) ?? "";
      expect(text).not.toMatch(/[—–]/);
      expect(await card.locator("[data-icon*='sparkle' i], [class*='sparkle' i]").count()).toBe(0);
      expect(errors).toEqual([]);
      testInfo.annotations.push({ type: "geometry", description: JSON.stringify({
        width, theme, rowHeights: geometry.rows.map((row) => row.rowBox.height),
        widenedRowHeights: widened.rows.map((row) => row.rowBox.height),
      }) });
    });
