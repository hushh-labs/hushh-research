import { mountBrowserFixtureModule, readBrowserFixtureModule, type BrowserFixtureModule } from "./fixtures/browser-fixture-module";
import { expect, test, type Locator, type Page } from "./helpers/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

let script: BrowserFixtureModule;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const ports = path.join(root, "e2e/fixtures/feed-for-you-ports.ts");
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-for-you-"));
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
      lib: { entry: path.join(root, "e2e/fixtures/feed-for-you.tsx"), name: "Fixture", formats: ["es"], fileName: () => "fixture.js" },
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
  css = transform({ filename: "feed-for-you.css", code: Buffer.from(css), minify: true }).code.toString();
});

async function expectInsideViewport(page: Page, locator: Locator) {
  const width = page.viewportSize()!.width;
  await expect(async () => {
    const box = (await locator.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
  }).toPass({ timeout: 3000 });
}

async function expectNoSidewaysScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
}

/** Every button and link a finger can press is at least 44px tall. */
async function expectTouchTargets(scope: Locator) {
  for (const control of await scope.locator("button:visible, a:visible").all()) {
    const box = (await control.boundingBox())!;
    expect(box.height, await control.getAttribute("aria-label") ?? await control.innerText()).toBeGreaterThanOrEqual(44);
  }
}

async function open(page: Page, theme: "light" | "dark", query: string) {
  await page.route("http://localhost/one/feed**", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="bg-background text-foreground"><div id="root"></div></body></html>` }));
  await page.goto(`http://localhost/one/feed?${query}`);
  await mountBrowserFixtureModule(page, script);
  await awaitProductFont(page);
}

test("a swipe below the last card opens Notifications, and back", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "light", "state=caught-up");
  const drag = async (from: number, to: number) => {
    await page.mouse.move(from, 800);
    await page.mouse.down();
    await page.mouse.move(to, 800, { steps: 10 });
    await page.mouse.up();
  };
  await drag(330, 60);
  await expect(page.getByRole("tab", { name: "Notifications (2)" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("synthetic-notifications")).toBeInViewport();
  await drag(60, 330);
  await expect(page.getByRole("tab", { name: "For you" })).toHaveAttribute("aria-selected", "true");
});

for (const [device, width, height] of [["iphone", 390, 844], ["ipad", 820, 1180], ["desktop", 1280, 800], ["macbook", 1440, 900]] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`Feed For you works on ${device} (${width}px), ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}-${device}-${theme}.png`), fullPage: true });

      // Today's meetings, under the two tabs in the top bar.
      await open(page, theme, "state=cards");
      const strip = page.getByRole("tablist", { name: "Feed sections" });
      const forYou = strip.getByRole("tab", { name: "For you" });
      const notifications = strip.getByRole("tab", { name: "Notifications (2)" });
      await expect(forYou).toHaveAttribute("aria-selected", "true");
      expect((await strip.boundingBox())!.height).toBeGreaterThanOrEqual(35.5);
      for (const tab of [forYou, notifications]) await expectInsideViewport(page, tab);
      const search = page.getByRole("textbox", { name: "Search Feed" });
      await expect(search).toHaveCount(0);
      const prompt = page.getByTestId("feed-for-you-prompt");
      await expect(prompt.getByRole("textbox", { name: "What should your feed focus on?" })).toBeVisible();
      expect((await prompt.boundingBox())!.y).toBeGreaterThanOrEqual((await strip.boundingBox())!.y + (await strip.boundingBox())!.height);
      const cards = page.getByTestId("feed-for-you-card");
      await expect(cards).toHaveCount(3);
      const stripBox = (await strip.boundingBox())!;
      for (const card of await cards.all()) {
        await expectInsideViewport(page, card);
        const box = (await card.boundingBox())!;
        // Cards line up with the tab strip on every width.
        expect(Math.abs(box.x - stripBox.x)).toBeLessThanOrEqual(2);
        expect(Math.abs(box.x + box.width - stripBox.x - stripBox.width)).toBeLessThanOrEqual(2);
        // The actions sit on one line, under the title.
        const actions = await card.getByRole("button", { name: /Prepare with One|Open Calendar/ }).or(card.getByRole("link")).all();
        const tops = new Set(await Promise.all(actions.map(async (action) => Math.round((await action.boundingBox())!.y))));
        expect(tops.size).toBe(1);
      }
      // A long title wraps inside its card instead of spilling out.
      const longTitle = cards.first().getByRole("heading");
      expect(await longTitle.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      await expect(cards.first().getByRole("link", { name: "Join call" })).toBeVisible();
      await expectTouchTargets(page.getByTestId("feed-for-you"));
      await expectNoSidewaysScroll(page);
      await shot("1-cards");

      // Sending a focus asks One, and hiding a card removes it for today.
      await prompt.getByRole("textbox").fill("More startup news, less crypto");
      await prompt.getByRole("textbox").press("Enter");
      await expect(page.locator("body")).toHaveAttribute("data-last-ask", /For my Feed: More startup news, less crypto/);
      await cards.nth(1).getByRole("button", { name: "Hide 1:1 with Ankit for today" }).click();
      await expect(cards).toHaveCount(2);

      // Notifications keeps its own content in the same place.
      await notifications.click();
      await expect(notifications).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("synthetic-notifications")).toBeVisible();
      await expect(page.getByTestId("feed-for-you")).not.toBeInViewport();
      // Its search shares the top bar beneath the tabs instead of replacing them.
      await expectInsideViewport(page, search);
      for (const tab of [forYou, notifications]) await expectInsideViewport(page, tab);
      expect((await search.boundingBox())!.y).toBeGreaterThan((await strip.boundingBox())!.y);
      await expectNoSidewaysScroll(page);
      await shot("2-notifications");
      await forYou.click();
      await expect(search).toHaveCount(0);
      await expect(strip).toBeVisible();

      // Empty memory starts with a conversation, then a prompt and starter topics.
      await open(page, theme, "state=empty");
      const hero = page.getByTestId("feed-for-you-empty-memory");
      await expect(hero.getByRole("heading", { name: "Your feed starts with a conversation" })).toBeVisible();
      await expectInsideViewport(page, hero.getByRole("button", { name: "Talk to One" }));
      const topics = page.getByRole("group", { name: "Starter topics" }).getByRole("button");
      await expect(topics).toHaveCount(8);
      for (const topic of await topics.all()) await expectInsideViewport(page, topic);
      await topics.filter({ hasText: "Startups" }).click();
      await topics.filter({ hasText: "Travel" }).click();
      const sendTopics = page.getByRole("button", { name: "Send 2 topics to One" });
      await expectInsideViewport(page, sendTopics);
      await expect(page.getByTestId("feed-for-you-caught-up")).toHaveCount(0);
      await expectTouchTargets(page.getByTestId("feed-for-you"));
      await expectNoSidewaysScroll(page);
      await shot("3-empty-memory");
      await sendTopics.click();
      await expect(page.locator("body")).toHaveAttribute("data-last-ask", /Startups, Travel/);

      // Nothing new today: caught up, with Calendar offered when it is not connected.
      await open(page, theme, "state=caught-up");
      await expect(page.getByTestId("feed-for-you-caught-up").getByRole("heading", { name: "You’re all caught up" })).toBeVisible();
      await expectInsideViewport(page, page.getByRole("button", { name: "Ask One for ideas" }));
      const connect = page.getByTestId("feed-for-you-connect-calendar");
      await expectInsideViewport(page, connect.getByRole("button", { name: "Connect" }));
      await expectTouchTargets(page.getByTestId("feed-for-you"));
      await expectNoSidewaysScroll(page);
      await shot("4-caught-up");

      // Still loading: placeholders, never a premature "caught up".
      await open(page, theme, "state=loading");
      await expect(page.getByRole("status", { name: "Loading suggestions" })).toBeVisible();
      await expect(page.getByTestId("feed-for-you-caught-up")).toHaveCount(0);
      await expectNoSidewaysScroll(page);
      await shot("5-loading");

      // A free day with the next days, Gmail and the sandbox's earlier picks.
      await open(page, theme, "state=picks");
      await expect(page.getByText("Quarterly planning with the founders", { exact: false }).first()).toBeVisible();
      await expect(page.getByText("Apple adds passkey sharing", { exact: false }).first()).toBeVisible();
      await expectNoSidewaysScroll(page);
      await expectTouchTargets(page.locator("main"));
      await shot("6-picks");
      await page.getByText("Apple adds passkey sharing", { exact: false }).first().scrollIntoViewIfNeeded();
      await shot("7-picks-earlier");

      expect(errors).toEqual([]);
    });
  }
}
