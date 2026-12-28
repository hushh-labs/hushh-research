import { mountBrowserFixtureModule, readBrowserFixtureModule, type BrowserFixtureModule } from "./fixtures/browser-fixture-module";
import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  awaitProductFont,
  productFontStyle,
  stripAppFontFaces,
} from "./fixtures/product-font";

/**
 * One's answers, read on a phone: the real `AgentMarkdown` renderer, the real
 * chat bubble classes and the app stylesheet, fed realistic replies (see
 * `e2e/fixtures/agent-markdown.tsx`).
 *
 * JSDOM has no layout, so the defects this guards are invisible there: a long
 * URL or code line that widens the whole page, a wide table that pushes the
 * transcript sideways instead of scrolling in its own box, link targets too
 * small to tap, and link colour that sinks into the grey bubble.
 *
 * Run: CI=1 npx playwright test e2e/agent-markdown.layout.spec.ts --project=chromium --project=webkit
 *
 * Renders for design review (not asserted): set CHAT_FORMATTING_RENDERS_DIR and
 * run with `--grep renders`.
 */

let css: string;
let script: BrowserFixtureModule;
let outDir: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-markdown-"));
  await build({
    configFile: false,
    logLevel: "error",
    plugins: [
      {
        name: "fixture-css-candidates",
        transform(source, id) {
          if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id))
            for (const candidate of scanner.scanFiles([{ content: source, extension: "tsx" }]))
              candidates.add(candidate);
        },
      },
    ],
    oxc: { jsx: { runtime: "automatic", development: false } },
    resolve: {
      alias: [
        ...[
          /^@\/lib\/firebase(?:\/(?:auth-context|config))?$/,
          /^@\/lib\/services\/auth-service$/,
          /^@\/lib\/services\/api-service$/,
          /^@\/lib\/hermes\/use-puppy-link$/,
          /^@\/lib\/services\/puppy-one-service$/,
          /^@\/components\/agent\/puppy-model-picker$/,
          /^@\/components\/agent\/(?:puppy-resource-monitor|private-puppy-inference-panel)$/,
        ].map(find => ({ find, replacement: path.join(root, "e2e/fixtures/agent-markdown-boundaries.ts") })),
        {
          find: /^@\/components\/agent\/agent-structured-experience$/,
          replacement: path.join(root, "e2e/fixtures/agent-markdown-boundaries.ts"),
        },
        {
          find: /^next\/navigation$/,
          replacement: path.join(root, "e2e/fixtures/agent-markdown-boundaries.ts"),
        },
        { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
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
        entry: path.join(root, "e2e/fixtures/agent-markdown.tsx"),
        name: "Fixture",
        formats: ["es"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = readBrowserFixtureModule(outDir);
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
        return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
      },
    },
  );
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle();
});
test.afterAll(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

type Theme = "light" | "dark";

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`Puppy matches opening chat typography and spacing at ${width}px in ${theme}`, async ({ page }, info) => {
    const { errors, remoteRequests } = await mount(page, width, { theme, puppy: true });
    const puppy = page.getByTestId("puppy-chat");
    const opening = page.getByTestId("opening-chat");
    const typeMetrics = (element: Element) => {
      const style = getComputedStyle(element);
      return { family: style.fontFamily, size: style.fontSize, line: style.lineHeight,
        weight: style.fontWeight, tracking: style.letterSpacing };
    };
    const openingCopy = await opening.locator("p").first().evaluate(typeMetrics);
    expect(openingCopy.family).toContain("Google Sans Flex");
    expect(openingCopy.size).toBe(width < 640 ? "16px" : "17px");
    expect(openingCopy.line).toBe("28px");
    expect(await puppy.getByText("A local model on your trusted machine.", { exact: false }).evaluate(typeMetrics)).toEqual(openingCopy);
    // Setup is a numbered list of steps in the opening copy's type, set a little tighter.
    const step = puppy.getByText("Linking alone does not give One access to your model.", { exact: false });
    await expect(step).toBeVisible();
    expect({ ...(await step.evaluate(typeMetrics)), line: openingCopy.line }).toEqual(openingCopy);
    const readingWidth = await puppy.locator("[data-agent-surface=puppy] > div").evaluate(element => element.getBoundingClientRect().width);
    expect(readingWidth).toBe(await opening.locator(":scope > div").evaluate(element => element.getBoundingClientRect().width));
    expect(readingWidth).toBeLessThanOrEqual(768);
    await expect(puppy.getByRole("textbox", { name: "Message Puppy One" })).toBeDisabled();
    await page.getByRole("button", { name: "Connect synthetic Puppy" }).click();
    const composer = puppy.getByRole("textbox", { name: "Message Puppy One" });
    await expect(composer).toBeEnabled();
    expect(await composer.evaluate(typeMetrics)).toEqual(await opening.getByRole("textbox").evaluate(typeMetrics));
    // The shared composer is 0.9375rem on desktop, 16px on phones to prevent focus zoom.
    expect((await composer.evaluate(typeMetrics)).size).toBe(width < 640 ? "16px" : "15px");
    await composer.fill("Compare the chat spacing.");
    await composer.press("Enter");
    await expect(puppy.getByRole("button", { name: "Copy answer" })).toBeVisible();
    const user = puppy.getByText("Compare the chat spacing.", { exact: true });
    const assistant = puppy.locator(".agent-markdown").locator("..");
    expect(await user.evaluate(typeMetrics)).toEqual(await page.getByTestId("opening-user").evaluate(typeMetrics));
    expect(await assistant.evaluate(typeMetrics)).toEqual(await page.getByTestId("opening-assistant").evaluate(typeMetrics));
    const insets = (element: Element) => {
      const style = getComputedStyle(element);
      return [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft];
    };
    expect(await user.evaluate(insets)).toEqual(await page.getByTestId("opening-user").evaluate(insets));
    expect(await assistant.evaluate(insets)).toEqual(await page.getByTestId("opening-assistant").evaluate(insets));
    const assistantFill = await assistant.evaluate(element => getComputedStyle(element).backgroundColor);
    expect(assistantFill).toBe(await page.getByTestId("opening-assistant").evaluate(element => getComputedStyle(element).backgroundColor));
    // Both assistants use the shared, unboxed document canvas.
    expect(assistantFill).toBe("rgba(0, 0, 0, 0)");
    await expect(assistant).toHaveCSS("background-image", "none");
    await expect(assistant).toHaveCSS("box-shadow", "none");
    expect(await user.locator("..").locator("..").evaluate(element => getComputedStyle(element).rowGap)).toBe("20px");
    const paragraphs = (element: Element) => Array.from(element.querySelectorAll("p,li"), child => {
      const style = getComputedStyle(child);
      return [style.fontSize, style.lineHeight, style.marginTop, style.marginBottom];
    });
    expect(await assistant.evaluate(paragraphs)).toEqual(await page.getByTestId("opening-assistant").evaluate(paragraphs));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(errors).toEqual([]);
    expect(remoteRequests).toEqual([]);
    await puppy.screenshot({ path: info.outputPath("puppy-chat-type.png"), animations: "disabled" });
  });
}

async function mount(
  page: Page,
  width: number,
  { theme = "light", accent = "blue", soul = false, activity = false, puppy = false, showcase = false, secondary = false }: { theme?: Theme; accent?: "blue" | "gold"; soul?: boolean; activity?: boolean; puppy?: boolean; showcase?: boolean; secondary?: boolean } = {},
) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width, height: 900 });
  await page.route("http://localhost/agent-markdown*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html class="${theme}" data-accent="${accent}"><head><title>Agent answer formatting contract</title><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${css}</style><style>html,body{height:auto}</style></head><body><div id="root"></div></body></html>`,
    }),
  );
  // A tracker image must never be fetched just because an answer mentioned it.
  const remoteRequests: string[] = [];
  page.on("request", (request) => {
    if (!request.url().startsWith("http://localhost/")) remoteRequests.push(request.url());
  });
  await page.goto(`http://localhost/agent-markdown${soul ? "?document=soul" : activity ? "?document=activity" : puppy ? "?document=puppy" : showcase ? "?document=showcase" : secondary ? "?document=secondary" : ""}`);
  await mountBrowserFixtureModule(page, script);
  await awaitProductFont(page);
  await expect(page.getByTestId("transcript"), JSON.stringify(errors)).toBeVisible();
  return { errors, remoteRequests };
}

for (const width of [375, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Soul.md is readable without shell-heading overrides or overflow at ${width}px in ${theme}`, async ({ page }) => {
      const { errors, remoteRequests } = await mount(page, width, { theme, soul: true });
      await expect(page.getByRole("heading", { name: "Soul.md" })).toBeVisible();
      const metrics = await page.locator(".soul-memory-document").evaluate(document => {
        const style = getComputedStyle(document);
        const heading = getComputedStyle(document.querySelector("h2")!);
        const title = getComputedStyle(document.querySelector("h1")!);
        const bullet = getComputedStyle(document.querySelector("li")!);
        return { width: document.getBoundingClientRect().width, font: style.fontFamily,
          bodySize: parseFloat(style.fontSize), lineHeight: parseFloat(style.lineHeight),
          headingWeight: heading.fontWeight, titleWeight: title.fontWeight,
          headingSize: parseFloat(heading.fontSize), headingInk: heading.color,
          bodyInk: style.color, bulletGap: parseFloat(bullet.marginBottom),
          scrollWidth: window.document.documentElement.scrollWidth };
      });
      expect(metrics.font).toContain("Google Sans Flex");
      expect(metrics.bodySize).toBe(14);
      expect(metrics.lineHeight).toBe(22);
      expect(metrics.headingSize).toBe(metrics.bodySize);
      expect(metrics.headingWeight).toBe("600");
      expect(metrics.titleWeight).toBe("600");
      expect(metrics.headingInk).toBe(metrics.bodyInk);
      expect(metrics.bulletGap).toBeGreaterThanOrEqual(8);
      expect(metrics.width).toBeLessThan(800);
      expect(metrics.scrollWidth).toBeLessThanOrEqual(width);
      expect(errors).toEqual([]);
      expect(remoteRequests).toEqual([]);
      if (process.env.SOUL_FORMATTING_RENDERS_DIR) {
        fs.mkdirSync(process.env.SOUL_FORMATTING_RENDERS_DIR, { recursive: true });
        await page.screenshot({ path: path.join(process.env.SOUL_FORMATTING_RENDERS_DIR, `soul-${width}-${theme}.png`), fullPage: true });
      }
    });
  }
}

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const)
  test(`Activity stays plain through live and completed turns at ${width}px in ${theme}`, async ({ page }, info) => {
    const { errors } = await mount(page, width, { theme, activity: true });
    const region = page.getByRole("region", { name: "One activity" });
    const activity = () => region.getByRole("button", { name: /^Activity\b/ });
    const section = () => activity().locator("..");
    await expect(section()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(section()).toHaveCSS("background-image", "none");
    await expect(section()).toHaveCSS("box-shadow", "none");
    await expect(region).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(activity()).toHaveCSS("position", "relative");
    const rippleHost = activity().locator(":scope > .morphy-ripple-host");
    await expect(rippleHost).toHaveCount(1);
    await expect(rippleHost).toHaveCSS("overflow", "hidden");
    const controlBox = (await activity().boundingBox())!;
    const rippleBox = (await rippleHost.boundingBox())!;
    for (const dimension of ["x", "y", "width", "height"] as const) {
      expect(rippleBox[dimension]).toBeCloseTo(controlBox[dimension], 1);
    }
    expect((await activity().boundingBox())!.height + 0.001).toBeGreaterThanOrEqual(28);
    await expect(activity()).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Tab");
    await activity().focus();
    await page.keyboard.press("Enter");
    await expect(activity()).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Enter");
    await expect(activity()).toHaveAttribute("aria-expanded", "false");
    await activity().click();
    await expect(region.getByRole("list", { name: "Activity events" })).toBeVisible();
    await expect(region.getByText("Calendar checked.")).toBeVisible();
    await activity().click();
    await expect(activity()).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "Start stream", exact: true }).click();
    // Single running tool uses compact single-line focus rather than echoing an expanded list.
    await expect(activity()).toHaveAttribute("aria-expanded", "false");
    await expect(activity().getByText("Reading calendar events.")).toBeVisible();
    await expect(section()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await page.getByRole("button", { name: "Finish stream", exact: true }).click();
    await expect(activity()).toHaveAttribute("aria-expanded", "false");
    await expect(section()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(region.getByText("Your calendar is ready.")).toBeVisible();
    // The shared import section keeps its existing surface default.
    expect(await page.getByRole("button", { name: "Import progress" }).locator("..").evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
    await region.screenshot({ path: info.outputPath("activity-plain.png"), animations: "disabled" });
    expect(errors).toEqual([]);
  });

type Geometry = {
  viewport: number;
  pageScrollWidth: number;
  scrollBoxes: Array<{ kind: string; right: number; scrollWidth: number; clientWidth: number }>;
  brokenAddresses: string[];
  hiddenCells: string[];
  smallLinks: Array<{ text: string; height: number }>;
  linkCount: number;
};

async function measure(page: Page): Promise<Geometry> {
  return page.evaluate(() => {
    const scrollBoxes = [
      ...document.querySelectorAll<HTMLElement>("[data-agent-code-scroll],[data-agent-table-scroll]"),
    ].map((box) => ({
      kind: box.hasAttribute("data-agent-code-scroll") ? "code" : "table",
      right: box.getBoundingClientRect().right,
      scrollWidth: box.scrollWidth,
      clientWidth: box.clientWidth,
    }));
    // An address may wrap at its "@", or after a dot or a hyphen, never inside a word.
    const brokenAddresses = [...document.querySelectorAll<HTMLElement>("[data-agent-table-scroll] a[href^='mailto:']")]
      .filter((link) => [...link.childNodes].some((node) => {
        const text = node.textContent ?? "";
        const top = (index: number) => {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          return Math.round(range.getBoundingClientRect().top);
        };
        return node.nodeType === Node.TEXT_NODE &&
          [...text].some((_, index) => index > 0 && !".-".includes(text[index - 1]!) && top(index) !== top(index - 1));
      }))
      .map((link) => link.textContent ?? "");
    const hiddenCells = [...document.querySelectorAll<HTMLElement>("[data-agent-table-scroll] td")]
      .filter((cell) => {
        const box = cell.closest("[data-agent-table-scroll]")!.getBoundingClientRect();
        const rects = [cell, ...cell.querySelectorAll("*")].map((item) => item.getBoundingClientRect());
        return rects.some((rect) => rect.width === 0 && rect.height === 0 ? false : rect.left < box.left - 0.5 || rect.right > box.right + 0.5);
      })
      .map((cell) => cell.textContent ?? "");
    const links = [...document.querySelectorAll<HTMLAnchorElement>("[data-testid=transcript] a[href]")];
    const smallLinks = links
      .map((link) => ({
        text: (link.textContent ?? "").trim().slice(0, 40),
        height: Math.min(...[...link.getClientRects()].map((rect) => rect.height)),
      }))
      .filter((link) => link.height < 24);
    return {
      viewport: window.innerWidth,
      pageScrollWidth: document.documentElement.scrollWidth,
      scrollBoxes,
      brokenAddresses,
      hiddenCells,
      smallLinks,
      linkCount: links.length,
    };
  });
}

function assertGeometry(geometry: Geometry, label: string) {
  expect(geometry.pageScrollWidth, `${label}: the page itself never scrolls sideways`).toBeLessThanOrEqual(
    geometry.viewport,
  );
  const code = geometry.scrollBoxes.filter((box) => box.kind === "code");
  const tables = geometry.scrollBoxes.filter((box) => box.kind === "table");
  expect(code.length, `${label}: every fenced block, the open one included`).toBe(3);
  expect(tables.length, `${label}: every table, the half-written one included`).toBe(4);
  for (const table of tables) {
    expect(table.scrollWidth, `${label}: no table scrolls sideways`).toBeLessThanOrEqual(table.clientWidth);
  }
  expect(geometry.brokenAddresses, `${label}: no address is cut mid-word`).toEqual([]);
  expect(geometry.hiddenCells, `${label}: every column can be seen`).toEqual([]);
  for (const box of geometry.scrollBoxes) {
    expect(box.right, `${label}: a ${box.kind} box stays inside the viewport`).toBeLessThanOrEqual(
      geometry.viewport,
    );
  }
  // The long curl line overflows its own box, which then scrolls: proof the
  // overflow is contained rather than absent because something was clipped.
  expect(code[0].scrollWidth, `${label}: the long code line scrolls inside its block`).toBeGreaterThan(
    code[0].clientWidth,
  );
  expect(geometry.linkCount, `${label}: the answers carry their links`).toBeGreaterThan(8);
  expect(geometry.smallLinks, `${label}: every link target is at least 24px tall`).toEqual([]);
}

for (const width of [320, 390, 393, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`answers fit a ${width}px screen in ${theme} without widening the page`, async ({ page }) => {
      const { errors, remoteRequests } = await mount(page, width, { theme });
      const geometry = await measure(page);
      assertGeometry(geometry, `${width}px ${theme}`);
      if (width === 320) {
        // CI's Linux fonts set about 1.5px wider than a Mac. Widen on purpose.
        await page.addStyleTag({ content: ".agent-markdown *{letter-spacing:0.03em}" });
        assertGeometry(await measure(page), `${width}px ${theme} widened`);
      }
      expect(remoteRequests, "no answer content is fetched from the network").toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}

for (const theme of ["light", "dark"] as const) {
  test("Location and Marketplace contain rich replies at 390px in " + theme, async ({ page }) => {
    const { errors, remoteRequests } = await mount(page, 390, { theme, secondary: true });
    for (const name of ["location-chat-log", "marketplace-chat-log"]) {
      const chat = page.getByTestId(name);
      // A long code line scrolls in its own box. A table fits its box instead.
      for (const [selector, scrolls] of [["[data-agent-table-scroll]", false], ["[data-agent-code-scroll]", true]] as const) {
        const box = chat.locator(selector).first();
        await expect(box).toBeVisible();
        expect(await box.evaluate((el) => el.scrollWidth > el.clientWidth), name + selector).toBe(scrolls);
      }
      expect(await chat.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
        await chat.evaluate((el) => el.clientWidth),
      );
      await expect(chat.locator('a[href^="javascript:"], img[src*="tracker.example.com"]')).toHaveCount(0);
    }
    expect((await measure(page)).pageScrollWidth).toBeLessThanOrEqual(390);
    expect(remoteRequests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("unsafe links stay inert and images never load", async ({ page }) => {
  await mount(page, 393);
  const edges = page.getByTestId("message-edges");
  await expect(edges.getByText("this", { exact: true })).toBeVisible();
  await expect(edges.locator("a", { hasText: /^this$/ })).toHaveCount(0);
  await expect(page.locator("a[href^='javascript' i], a[href^='data:' i]")).toHaveCount(0);
  await expect(page.locator("[data-testid=transcript] img")).toHaveCount(0);
});

test("code is set in a true monospace, block and inline", async ({ page }) => {
  await mount(page, 393);
  // preflight hands every <code> the app's mono token, which is the product
  // sans; equal advances for "iiii" and "MMMM" prove the stack actually won.
  const widths = await page.evaluate(() =>
    ["[data-agent-code-scroll] code", ".agent-markdown p code"].map((selector) => {
      const code = document.querySelector<HTMLElement>(selector)!;
      const probe = document.createElement("span");
      code.appendChild(probe);
      probe.textContent = "iiii";
      const narrow = probe.getBoundingClientRect().width;
      probe.textContent = "MMMM";
      const wide = probe.getBoundingClientRect().width;
      probe.remove();
      return { selector, narrow, wide };
    }),
  );
  for (const { selector, narrow, wide } of widths) {
    expect(Math.abs(narrow - wide), `${selector} is monospaced`).toBeLessThan(0.5);
  }
});

test("footnote citations link to the source list of their own answer", async ({ page }) => {
  await mount(page, 393);
  const flights = page.getByTestId("message-flights");
  const sources = flights.getByRole("list", { name: "Sources" });
  await expect(sources.getByRole("link", { name: "TAP Air Portugal fares" })).toBeVisible();
  const citation = flights.getByRole("link", { name: "Source 1" });
  const target = await citation.getAttribute("href");
  expect(target).toMatch(/^#/);
  // The id is unique to this answer, so a second answer's [1] cannot jump here.
  await expect(page.locator(`[id="${target!.slice(1)}"]`)).toHaveCount(1);
  await expect(flights.locator(`[id="${target!.slice(1)}"]`)).toHaveCount(1);
});

/** Composite a CSS colour onto the actual opaque surface behind the bubble. */
async function contrastOfLinkOnBubble(page: Page): Promise<number> {
  return page.evaluate(() => {
    const link = document.querySelector<HTMLElement>("[data-testid=message-contact] a[href^='http']")!;
    const bubble = link.closest<HTMLElement>(".agent-markdown")!.parentElement!;
    const surface = bubble.closest<HTMLElement>("[data-one-chat-surface]") ?? document.body;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d")!;
    const rgb = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = document.documentElement.classList.contains("dark") ? "#000" : "#fff";
      context.fillRect(0, 0, 1, 1);
      context.fillStyle = getComputedStyle(surface).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      context.fillStyle = getComputedStyle(bubble).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    };
    const luminance = ([r, g, b]: number[]) => {
      const channel = (value: number) => {
        const c = value / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const fg = luminance(rgb(getComputedStyle(link).color));
    const bg = luminance(rgb("transparent"));
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  });
}

for (const accent of ["blue", "gold"] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`link colour reads at 4.5:1 on the ${theme} bubble with the ${accent} accent`, async ({ page }) => {
      await mount(page, 393, { theme, accent });
      expect(await contrastOfLinkOnBubble(page)).toBeGreaterThanOrEqual(4.5);
    });
  }
}

type GridReport = {
  offGrid: string[];
  asymmetric: string[];
  offRhythm: string[];
  icons: Array<{ where: string; dx: number; dy: number }>;
  chipBaselines: Array<{ chip: string; delta: number }>;
  citationCentres: Array<{ citation: string; delta: number }>;
  chipLineHeights: number[];
  insets: Record<string, [number, number]>;
};

/**
 * The pixel grid, measured: every padding, margin and gap in an answer is a
 * multiple of 4, every inset is the same on the left and the right, every
 * line box is on the 4px rhythm, every copy glyph is centred in its button,
 * and an inline chip shares its sentence's baseline.
 */
async function measureGrid(page: Page): Promise<GridReport> {
  return page.evaluate(() => {
    const px = (value: string) => Number.parseFloat(value) || 0;
    const onGrid = (value: number) => Math.abs(value / 4 - Math.round(value / 4)) < 0.01;
    const describe = (el: Element) =>
      `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? `.${el.className.split(/\s+/).slice(0, 2).join(".")}` : ""}`;
    const report: GridReport = {
      offGrid: [],
      asymmetric: [],
      offRhythm: [],
      icons: [],
      chipBaselines: [],
      citationCentres: [],
      chipLineHeights: [],
      insets: {},
    };
    const bubbles = [...document.querySelectorAll<HTMLElement>(".agent-markdown")].map((md) => md.parentElement!);
    const userBubbles = [...document.querySelectorAll<HTMLElement>("[data-message-role=user] span")].map(
      (span) => span.parentElement!,
    );
    const elements = [
      ...bubbles,
      ...userBubbles,
      ...bubbles.flatMap((bubble) => [...bubble.querySelectorAll<HTMLElement>(".agent-markdown *")]),
    ].filter((el) => !el.closest(".sr-only, md-ripple") && !(el instanceof SVGElement));

    for (const el of elements) {
      const style = getComputedStyle(el);
      const spacing = {
        "padding-top": px(style.paddingTop),
        "padding-right": px(style.paddingRight),
        "padding-bottom": px(style.paddingBottom),
        "padding-left": px(style.paddingLeft),
        "margin-top": px(style.marginTop),
        "margin-right": px(style.marginRight),
        "margin-bottom": px(style.marginBottom),
        "margin-left": px(style.marginLeft),
        ...(/(flex|grid)/.test(style.display) ? { "row-gap": px(style.rowGap), "column-gap": px(style.columnGap) } : {}),
      };
      for (const [property, value] of Object.entries(spacing)) {
        if (!onGrid(value)) report.offGrid.push(`${describe(el)} ${property}=${value}`);
      }
      // Symmetry is a property of surfaces (a fill or an all-round ring). A
      // list's marker gutter and a quote's rule are indentation, not insets.
      const surface =
        (style.backgroundColor !== "rgba(0, 0, 0, 0)" && style.backgroundColor !== "transparent") ||
        /0px 0px 0px 1px/.test(style.boxShadow) ||
        el.matches("[data-agent-code-block] > div, [data-agent-code-scroll], th, td");
      if (surface && Math.abs(spacing["padding-left"] - spacing["padding-right"]) > 0.5) {
        report.asymmetric.push(`${describe(el)} ${spacing["padding-left"]}/${spacing["padding-right"]}`);
      }
      const block = style.display === "block" || style.display === "list-item" || style.display === "table-cell";
      if (block && el.textContent?.trim() && !onGrid(px(style.lineHeight))) {
        report.offRhythm.push(`${describe(el)} line-height=${style.lineHeight}`);
      }
    }
    for (const pill of document.querySelectorAll<HTMLElement>(".agent-md-source")) {
      const before = getComputedStyle(pill, "::before");
      if (Math.abs(px(before.paddingLeft) - px(before.paddingRight)) > 0.5) report.asymmetric.push("source pill");
      if (!onGrid(px(before.marginTop))) report.offGrid.push(`source pill margin-top=${before.marginTop}`);
    }
    const inset = (selector: string) => {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) return;
      const style = getComputedStyle(el);
      report.insets[selector] = [px(style.paddingLeft), px(style.paddingRight)];
    };
    inset("[data-message-role=assistant] .agent-markdown");
    report.insets["assistant bubble"] = (() => {
      const style = getComputedStyle(bubbles[0]);
      return [px(style.paddingLeft), px(style.paddingRight)] as [number, number];
    })();
    inset("[data-agent-code-scroll]");
    inset("[data-agent-code-block] > div");
    inset("[data-agent-link-chip]");
    inset(".agent-md-table td");
    delete report.insets["[data-message-role=assistant] .agent-markdown"];

    // Copy glyphs sit dead centre in their buttons; the code header's glyph
    // shares the language label's vertical centre.
    for (const button of document.querySelectorAll<HTMLElement>("[data-agent-copy-code],[data-agent-copy-link]")) {
      const box = button.getBoundingClientRect();
      const icon = button.querySelector("svg")!.getBoundingClientRect();
      report.icons.push({
        where: button.hasAttribute("data-agent-copy-code") ? "code copy" : "link copy",
        dx: +(icon.left + icon.width / 2 - (box.left + box.width / 2)).toFixed(2),
        dy: +(icon.top + icon.height / 2 - (box.top + box.height / 2)).toFixed(2),
      });
    }
    for (const label of document.querySelectorAll<HTMLElement>("[data-agent-code-language]")) {
      const header = label.parentElement!.getBoundingClientRect();
      const icon = label.parentElement!.querySelector("svg")!.getBoundingClientRect();
      const text = label.getBoundingClientRect();
      report.icons.push({
        where: "code header label vs glyph",
        dx: 0,
        dy: +(icon.top + icon.height / 2 - (text.top + text.height / 2)).toFixed(2),
      });
      report.icons.push({
        where: "code header glyph vs header",
        dx: 0,
        dy: +(icon.top + icon.height / 2 - (header.top + header.height / 2)).toFixed(2),
      });
    }

    // The exact baseline: a zero-size inline-block's top edge sits on it.
    const X_HEIGHT = 0.536; // Plus Jakarta Sans 400: OS/2 sxHeight / unitsPerEm
    const textRect = (node: Text, start: number) => {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + 1);
      return range.getBoundingClientRect();
    };
    const baselineOf = (node: Text, start: number) => {
      const probe = document.createElement("span");
      probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
      const range = document.createRange();
      range.setStart(node, start + 1);
      range.collapse(true);
      range.insertNode(probe);
      const baseline = probe.getBoundingClientRect().top;
      const parent = probe.parentNode!;
      probe.remove();
      parent.normalize();
      return baseline;
    };
    for (const chip of document.querySelectorAll<HTMLElement>("[data-agent-link-chip]")) {
      const label = chip.querySelector("a .truncate")!.firstChild as Text;
      const after = chip.nextSibling;
      if (!(after instanceof Text) || !after.data.trim()) continue;
      const first = after.data.search(/\S/);
      if (Math.abs(textRect(after, first).top - textRect(label, 0).top) > 12) continue; // wrapped to the next line
      const chipName = label.data;
      const afterBaseline = baselineOf(after, first);
      const labelBaseline = baselineOf(chip.querySelector("a .truncate")!.firstChild as Text, 0);
      report.chipBaselines.push({ chip: chipName, delta: +(labelBaseline - afterBaseline).toFixed(2) });
      report.chipLineHeights.push(chip.parentElement!.getBoundingClientRect().height);
    }
    for (const citation of document.querySelectorAll<HTMLElement>(".agent-md-citation")) {
      const before = citation.previousSibling;
      if (!(before instanceof Text) || !before.data.trim()) continue;
      const size = px(getComputedStyle(citation.parentElement!).fontSize);
      const baseline = baselineOf(before, before.data.length - 1);
      const xMiddle = baseline - (X_HEIGHT * size) / 2;
      const pill = citation.firstElementChild!.getBoundingClientRect();
      if (pill.top > baseline) continue; // wrapped to the next line
      report.citationCentres.push({
        citation: citation.textContent ?? "",
        delta: +(pill.top + pill.height / 2 - xMiddle).toFixed(2),
      });
    }
    return report;
  });
}

for (const width of [320, 393, 1440]) {
  test(`answers sit on the 4pt grid with symmetric insets at ${width}px`, async ({ page }) => {
    await mount(page, width);
    const report = await measureGrid(page);
    console.log(`grid ${width}px ${JSON.stringify(report)}`);
    expect(report.offGrid, "every padding, margin and gap is a multiple of 4").toEqual([]);
    expect(report.asymmetric, "left and right insets match within 0.5px").toEqual([]);
    expect(report.offRhythm, "every line box sits on the 4px rhythm").toEqual([]);
    for (const icon of report.icons) {
      expect(Math.abs(icon.dx), `${icon.where} centred horizontally`).toBeLessThanOrEqual(0.5);
      expect(Math.abs(icon.dy), `${icon.where} centred vertically`).toBeLessThanOrEqual(0.5);
    }
    expect(report.chipBaselines.length, "at least one chip shares a line with its sentence").toBeGreaterThan(0);
    for (const chip of report.chipBaselines) {
      expect(Math.abs(chip.delta), `${chip.chip} sits on the sentence baseline`).toBeLessThanOrEqual(0.5);
    }
    // A chip never stretches its line: the paragraph stays a whole number of 24px lines.
    for (const height of report.chipLineHeights) {
      expect(height % 24, `a paragraph holding a chip keeps the 24px rhythm (${height}px)`).toBeCloseTo(0, 1);
    }
    expect(report.citationCentres.length, "at least one citation shares a line with its sentence").toBeGreaterThan(0);
    for (const citation of report.citationCentres) {
      expect(Math.abs(citation.delta), `citation ${citation.citation} centred on the x-height`).toBeLessThanOrEqual(1);
    }
  });
}

const SHOWCASE_RENDERS_DIR = process.env.SHOWCASE_RENDERS_DIR;

for (const [label, width, theme] of [
  ["desktop", 1280, "light"],
  ["desktop", 1280, "dark"],
  ["mobile", 390, "light"],
  ["mobile", 390, "dark"],
] as const) {
  test(`rich markdown showcase renders all GFM and extended blocks cleanly on ${label} (${width}px) in ${theme}`, async ({
    page,
    browserName,
  }) => {
    const { errors, remoteRequests } = await mount(page, width, { theme, showcase: true });
    const full = page.getByTestId("message-showcase-full");
    const streamingInline = page.getByTestId("message-showcase-streaming-inline");
    const streaming = page.getByTestId("message-showcase-streaming");

    // Wait for lazy KaTeX MathML and Mermaid SVG to render locally.
    await expect(full.locator('[data-agent-math-rendered="block"] math')).toBeVisible({ timeout: 10000 });
    await expect(full.locator('[data-agent-mermaid-canvas] svg')).toBeVisible({ timeout: 10000 });

    // The first six levels introduce a title, prose, lists and a scrollable table.
    const headings = await full.evaluate((el) =>
      [1, 2, 3, 4, 5, 6].map((level) => {
        const node = el.querySelector<HTMLElement>(`[data-md-heading-level="${level}"]`)!;
        const style = getComputedStyle(node);
        const box = node.getBoundingClientRect();
        const next = node.nextElementSibling!.getBoundingClientRect();
        return {
          size: parseFloat(style.fontSize),
          leading: parseFloat(style.lineHeight),
          top: parseFloat(style.marginTop),
          rule: parseFloat(style.borderBottomWidth),
          gap: next.top - box.bottom,
          height: box.height,
        };
      }),
    );
    expect(headings.map((h) => h.size)).toEqual([18, 16, 15, 14, 13, 12]);
    expect(headings.map((h) => h.leading)).toEqual([24, 24, 24, 20, 20, 16]);
    expect(headings.map((h) => h.top)).toEqual([0, 24, 16, 16, 12, 12]);
    expect(headings.map((h) => h.rule)).toEqual([1, 1, 0, 0, 0, 0]);
    expect(headings.map((h) => h.gap)).toEqual([24, 12, 12, 12, 12, 12]);
    expect(headings[1]!.height).toBe(29); // One 24px line, 4px padding and a hairline.
    expect(headings[2]!.height).toBe(24);
    await expect(full.locator("[data-md-heading-accent]")).toHaveCount(0);

    const wrappedHeading = full.getByRole("heading", { name: /Multi-Account Rebalancing Strategy/ });
    const wrapped = await wrappedHeading.evaluate((heading) => ({
      height: heading.getBoundingClientRect().height,
      overflow: heading.scrollWidth - heading.clientWidth,
    }));
    expect(wrapped.overflow).toBeLessThanOrEqual(0);
    if (width === 390) expect(wrapped.height).toBeGreaterThanOrEqual(53);

    await expect(full.getByRole("checkbox", { checked: true })).toHaveCount(2);
    await expect(full.getByRole("checkbox", { checked: false })).toHaveCount(1);
    await expect(full.locator("blockquote").first()).toHaveCSS("border-left-width", "3px");
    await expect(full.getByRole("separator")).toHaveCSS("height", "1px");

    // Explicit GFM table column alignment (`:---`, `:---:`, `---:`, `---:`). On a
    // phone each row is a list of named values, which share one starting edge.
    const cellAlignments = await full.locator("tbody tr").first().locator("td").evaluateAll((cells) =>
      cells.map((cell) => getComputedStyle(cell).textAlign),
    );
    expect(cellAlignments).toEqual(width === 390 ? Array(4).fill("start") : ["left", "center", "right", "right"]);

    // Callouts, collapsibles, syntax tokens, inline/display math, currency safety, soft line break.
    await expect(full.locator('[data-agent-callout="note"]')).toBeVisible();
    await expect(full.locator('[data-agent-callout="tip"]')).toBeVisible();
    await expect(full.locator('[data-agent-callout="warning"]')).toBeVisible();
    await expect(full.locator("details[data-agent-details]")).toHaveCount(2);
    await expect(full.locator("p br")).toHaveCount(1);
    await expect(full.locator("del")).toHaveText("legacy sweeps");
    expect(await full.locator(".agent-md-tok-keyword").count()).toBeGreaterThan(2);
    expect(await full.locator('[data-agent-math-rendered="inline"] math').count()).toBe(3);
    await expect(full).toContainText("$842.60");
    await expect(full).toContainText("$796.10");

    // Collapsible toggles open smoothly.
    const firstDetails = full.locator("details[data-agent-details]").first();
    await expect(firstDetails).not.toHaveAttribute("open", "");
    await firstDetails.locator("summary").click();
    await expect(firstDetails).toHaveAttribute("open", "");
    await expect(firstDetails).toContainText("sha256:9f84a2c1");

    // Streaming partial inline formatting closes nested bold + inline code cleanly without raw markers.
    await expect(streamingInline.locator("strong")).toBeVisible();
    await expect(streamingInline.locator("code")).toHaveText("inline_code");
    await expect(streamingInline).not.toContainText("**");

    // Streaming partial turn keeps open Mermaid in calm placeholder (no broken SVG) & balances table.
    await expect(streaming.locator('[data-agent-mermaid-state="streaming"]')).toBeVisible();
    await expect(streaming.locator("[data-agent-mermaid-placeholder]")).toBeVisible();
    await expect(streaming.locator("[data-agent-table-scroll]")).toBeVisible();

    // Zero horizontal overflow, zero page errors, zero remote requests.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(errors).toEqual([]);
    expect(remoteRequests).toEqual([]);

    if (SHOWCASE_RENDERS_DIR && browserName === "chromium") {
      fs.mkdirSync(SHOWCASE_RENDERS_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(SHOWCASE_RENDERS_DIR, `showcase-${label}-${theme}.png`),
        fullPage: true,
        animations: "disabled",
      });
    }
  });
}

const RENDERS_DIR = process.env.CHAT_FORMATTING_RENDERS_DIR;
const RENDERS_LABEL = process.env.CHAT_FORMATTING_RENDERS_LABEL ?? "after";

for (const [width, theme] of [
  [320, "light"],
  [393, "light"],
  [393, "dark"],
  [1440, "light"],
  [1440, "dark"],
] as const) {
  test(`renders ${width} ${theme}`, async ({ page, browserName }) => {
    test.skip(!RENDERS_DIR || browserName !== "chromium", "design-review renders only");
    await mount(page, width, { theme });
    fs.mkdirSync(RENDERS_DIR!, { recursive: true });
    await page.screenshot({
      path: path.join(RENDERS_DIR!, `${RENDERS_LABEL}-${width}-${theme}.png`),
      fullPage: true,
    });
  });
}
