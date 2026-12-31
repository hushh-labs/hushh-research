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
  const ports = path.join(root, "e2e/fixtures/memory-files-home-ports.ts");
  const secrets = path.join(root, "e2e/fixtures/memory-files-home-secrets.ts");
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-files-home-"));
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
      { find: /^@\/lib\/vault\/vault-context$/, replacement: ports },
      { find: /^@\/lib\/pkm\/use-memory-format$/, replacement: ports },
      { find: /^@\/lib\/pkm\/use-memory-pages$/, replacement: ports },
      { find: /^@\/hooks\/use-auth$/, replacement: ports },
      { find: /^@\/lib\/agent\/chat-memory-owner$/, replacement: ports },
      { find: /^@\/lib\/pkm\/secrets-vault-service$/, replacement: secrets },
      { find: /^@\/lib\/services\/wallet-service$/, replacement: secrets },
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
      lib: { entry: path.join(root, "e2e/fixtures/memory-files-home.tsx"), name: "Fixture", formats: ["es"], fileName: () => "fixture.js" },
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
  css = transform({ filename: "memory-files-home.css", code: Buffer.from(css), minify: true }).code.toString();
});

async function expectInsideViewport(page: Page, locator: Locator) {
  const width = page.viewportSize()!.width;
  // Retried, because a side panel slides in before it settles.
  await expect(async () => {
    const box = (await locator.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
  }).toPass({ timeout: 3000 });
}

async function measureReceipt(page: Page, note: Locator, tabs: Locator) {
  const bar = page.getByTestId("fixture-top-bar");
  const rect = (locator: Locator) => locator.evaluate((node) => {
    const { top, right, bottom, left } = node.getBoundingClientRect();
    return { top, right, bottom, left };
  });
  const [toast, title, avatar, strip] = await Promise.all([
    rect(note), rect(bar.getByText("Memory", { exact: true })), rect(bar.locator('[aria-hidden="true"]')), rect(tabs),
  ]);
  const overlapPx = (box: typeof toast) => Math.max(0, Math.min(toast.bottom, box.bottom) - Math.max(toast.top, box.top));
  expect(toast.bottom).toBeLessThanOrEqual(page.viewportSize()!.height);
  expect(toast.top).toBeGreaterThan(strip.bottom);
  const intersection = { title: overlapPx(title), avatar: overlapPx(avatar), tabs: overlapPx(strip) };
  expect(intersection).toEqual({ title: 0, avatar: 0, tabs: 0 });
  return { toast, title, avatar, tabs: strip, verticalIntersectionPx: intersection };
}

async function expectNoSidewaysScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
}

// iPhone, iPad and desktop widths.
for (const [device, width, height] of [["iphone", 390, 844], ["ipad", 820, 1180], ["desktop", 1280, 800], ["macbook", 1440, 900]] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`Memory Files home works on ${device} (${width}px), ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("http://localhost/one/pkm**", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="bg-background text-foreground"><div id="root"></div></body></html>` }));
      await page.goto("http://localhost/one/pkm");
      await mountBrowserFixtureModule(page, script);
      await awaitProductFont(page);

      // Start on blank space near the bottom, outside any list row.
      const pager = page.locator('[data-swipe-views-root="true"]').first();
      await expect.poll(async () => {
        const box = await pager.boundingBox({ timeout: 2000 });
        return box ? box.y + box.height : 0;
      }).toBeGreaterThanOrEqual(height - 64);
      const bounds = (await pager.boundingBox())!;
      if (device === "iphone") {
        expect(bounds.x).toBeCloseTo(0, 0);
        expect(bounds.width).toBeCloseTo(width, 0);
      }
      const y = Math.min(height - 16, bounds.y + bounds.height - 12);
      await page.mouse.move(bounds.x + bounds.width - 6, y);
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width * 0.15, y, { steps: 10 });
      await page.mouse.up();
      await expect(page.getByTestId("memory-vault-tab")).toBeVisible();
      await page.getByRole("tab", { name: "Files" }).click();
      await expect(page.getByTestId("memory-vault-tab")).toHaveCount(0);

      // Files is the default tab, beside Vault & Secrets, across the content width.
      const files = page.getByRole("tab", { name: "Files" });
      const vault = page.getByRole("tab", { name: "Vault & Secrets" });
      await expect(files).toHaveAttribute("aria-selected", "true");
      // The canonical 36px segmented strip, the same as every other tab strip.
      const strip = page.getByTestId("top-bar-route-extension").getByRole("tablist", { name: "Memory sections" });
      expect((await strip.boundingBox())!.height).toBeGreaterThanOrEqual(35.5);
      for (const tab of [files, vault]) await expectInsideViewport(page, tab);
      // The first screen is the owner's real memory: core files, then only the
      // folders that hold a page. No placeholder folder may come back.
      const rows = page.getByTestId("memory-files-list").getByRole("button");
      expect(await rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")))).toEqual([
        "Open memory.md", "Open identity.md", "Open soul.md", "Open style.md", "Open folder career", "Open folder preferences",
      ]);
      for (const row of await rows.all()) {
        expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await expectInsideViewport(page, row);
      }
      await expect(page.getByText(/One adds files|Nothing here yet/)).toHaveCount(0);
      const memoryFile = page.getByRole("button", { name: "Open memory.md" });
      await expect(memoryFile).toContainText(/Markdown · [\d.]+ (B|KB) · Updated/);
      await expectNoSidewaysScroll(page);
      await page.screenshot({ path: testInfo.outputPath(`1-files-${device}-${theme}.png`), fullPage: true });

      // Edit Files: opens memory editing in the main Chat, one tap from the files it edits.
      const update = page.getByRole("button", { name: "Edit Files" });
      await expectInsideViewport(page, update);
      const updateBox = (await update.boundingBox())!;
      expect(updateBox.y + updateBox.height).toBeLessThanOrEqual((await rows.first().boundingBox())!.y);

      // Every folder shown opens onto a file.
      await page.getByRole("button", { name: "Open folder career" }).click();
      await expect(page.getByRole("button", { name: "Open career.md" })).toBeVisible();
      // Back and the folder path meet the 44px touch target.
      expect((await page.getByTestId("memory-files-back").boundingBox())!.height).toBeGreaterThanOrEqual(44);
      for (const crumb of await page.getByRole("navigation", { name: "Folder path" }).getByRole("button").all()) {
        expect((await crumb.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await page.getByRole("button", { name: "Files", exact: true }).click();
      await expect(memoryFile).toBeVisible();

      // A long name stays on one line.
      await page.getByRole("button", { name: "Open folder preferences" }).click();
      await page.screenshot({ path: testInfo.outputPath(`2-memory-folder-${device}-${theme}.png`), fullPage: true });
      const longRow = page.getByRole("button", { name: /^Open a-very-long-synthetic-page-name/ });
      await expectInsideViewport(page, longRow);
      expect((await longRow.boundingBox())!.height).toBeLessThan(110);
      await expectNoSidewaysScroll(page);
      await longRow.click();
      await expect(page.locator("body")).toHaveAttribute("data-last-push", /\/one\/files\?folder=personal-wiki&doc=a-very-long/);
      await page.getByTestId("memory-files-back").click();
      await expect(memoryFile).toBeVisible();

      // Asking first is off until the owner turns it on, and the switch is easy to hit.
      const asking = page.getByRole("switch", { name: "Ask before saving memory" });
      await expect(asking).toHaveAttribute("aria-checked", "false");
      expect((await page.getByTestId("memory-saving-settings").boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await expectInsideViewport(page, asking);
      await expect(page.locator("select")).toHaveCount(0);

      // The question and the saved note stay within the single-block two-line ceiling, with both choices on screen.
      const notes = page.locator("[data-sonner-toast]");
      await page.evaluate(() => (window as unknown as { showSaveQuestion: () => void }).showSaveQuestion());
      await expect(notes.getByText("Save to memory? Likes masala chai with no sugar (+2 more)")).toBeVisible();
      await expect(notes.locator("[data-description]")).toHaveCount(0);
      expect(await notes.locator("[data-title]").evaluate((node) =>
        node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight + 1)).toBe(true);
      for (const name of ["Save", "Don't save"]) await expectInsideViewport(page, notes.getByRole("button", { name, exact: true }));
      await measureReceipt(page, notes, strip);
      await page.screenshot({ path: testInfo.outputPath(`3-question-${device}-${theme}.png`) });
      await notes.getByRole("button", { name: "Don't save" }).click();
      await expect(page.locator("body")).toHaveAttribute("data-last-answer", "false");
      await expect(notes).toHaveCount(0);
      await page.evaluate(() => (window as unknown as { showSavedNote: () => void }).showSavedNote());
      await expectInsideViewport(page, notes.getByRole("button", { name: "Undo" }));
      await expect(notes.getByText("Saved to Wiki")).toBeVisible();
      await expect(notes.locator("[data-description]")).toHaveCount(0);
      expect(await notes.locator("[data-title]").evaluate((node) =>
        node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight + 1)).toBe(true);
      const measurement = await measureReceipt(page, notes, strip);
      fs.writeFileSync(testInfo.outputPath(`3-saved-${device}-${theme}.json`), JSON.stringify(measurement, null, 2));
      await page.screenshot({ path: testInfo.outputPath(`3-saved-${device}-${theme}.png`) });

      const sharing = strip.getByRole("tab", { name: "Sharing" });
      await expectInsideViewport(page, sharing);
      await sharing.click();
      await expect(page.getByTestId("synthetic-sharing")).toBeVisible();
      await expect(files).toHaveAttribute("aria-selected", "false");
      await expect(page.getByTestId("memory-files-tab")).toHaveCount(0);
      await expectNoSidewaysScroll(page);
      await page.screenshot({ path: testInfo.outputPath(`4-sharing-${device}-${theme}.png`), fullPage: true });

      // Vault & Secrets hosts the real Vault list under this one tab strip.
      await page.goto("http://localhost/one/pkm");
      await mountBrowserFixtureModule(page, script);
      await page.getByRole("tab", { name: "Vault & Secrets" }).click();
      const vaultList = page.getByTestId("unified-pkm-vault");
      for (const text of ["example.test", "Synthetic card", "Synthetic API key"]) {
        const row = vaultList.getByText(text, { exact: true });
        await expect(row).toHaveCount(1);
        await expect(row).toBeVisible();
      }
      await expect(page.getByTestId("memory-files-tab")).toHaveCount(0);
      await expect(page.locator('[role="tablist"], [role="radiogroup"]')).toHaveCount(1);
      await expect(page.getByRole("tab")).toHaveCount(3);
      await expect(vaultList.getByText(/•••• 0000 ·/)).toBeVisible();
      const filters = vaultList.getByRole("group", { name: "Filter Vault" });
      await expect(filters.getByRole("button")).toHaveCount(4);
      // Phones and touch screens get 44px targets. Wider mouse screens keep the small 32px controls.
      const touchSized = device === "iphone" || await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
      const targetHeight = touchSized ? 44 : 32;
      for (const control of [...await filters.getByRole("button").all(), vaultList.getByRole("button", { name: "More website login options" })])
        expect((await control.boundingBox())!.height).toBe(targetHeight);
      const search = page.getByTestId("vault-search-input");
      const [stripBox, searchBox, addBox, filterBox, listBox] = await Promise.all([
        strip.boundingBox(), search.boundingBox(), page.getByTestId("vault-add-secret-button").boundingBox(),
        filters.boundingBox(), vaultList.getByTestId("vault-tab-panel-all").boundingBox(),
      ]);
      expect(searchBox!.y).toBeGreaterThanOrEqual(stripBox!.y + stripBox!.height);
      expect(Math.abs(searchBox!.y - addBox!.y)).toBeLessThanOrEqual(2);
      expect(filterBox!.y).toBeGreaterThanOrEqual(Math.max(searchBox!.y + searchBox!.height, addBox!.y + addBox!.height));
      expect(listBox!.y).toBeGreaterThanOrEqual(filterBox!.y + filterBox!.height);
      // The strip and the search row share the same left and right edges.
      expect(Math.abs(searchBox!.x - stripBox!.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(addBox!.x + addBox!.width - stripBox!.x - stripBox!.width)).toBeLessThanOrEqual(2);
      for (const button of await vaultList.getByRole("button").all()) await expectInsideViewport(page, button);
      await expectNoSidewaysScroll(page);
      await page.screenshot({ path: testInfo.outputPath(`5-vault-${device}-${theme}.png`), fullPage: true });

      await filters.getByRole("button", { name: "Keys & IDs" }).click();
      await expect(vaultList.getByText("Synthetic card")).toHaveCount(0);
      await page.getByTestId("vault-add-secret-button").click();
      await expect(page.getByRole("menuitem")).toHaveCount(4);
      if (touchSized) await expect.poll(async () => Math.min(...await page.getByRole("menuitem")
        .evaluateAll((items) => items.map((item) => (item as HTMLElement).offsetHeight)))).toBeGreaterThanOrEqual(44);
      const picker = page.waitForEvent("filechooser");
      await page.getByTestId("website-login-import-csv").click();
      await (await picker).setFiles([]);
      await expect(filters.getByRole("button", { name: "Logins" })).toHaveAttribute("aria-pressed", "true");
      await filters.getByRole("button", { name: "Cards" }).click();
      await page.getByTestId("vault-add-secret-button").click();
      await page.getByRole("menuitem", { name: "Add website login" }).click();
      await expect(page.getByLabel("Login name")).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
}

for (const [device, width, height] of [["iphone", 390, 844], ["desktop", 1280, 800]] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`Memory pages: upload and older notes on ${device} (${width}px), ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("http://localhost/one/pkm**", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><html class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="bg-background text-foreground"><div id="root"></div></body></html>` }));
      await page.goto("http://localhost/one/pkm?pages");
      await mountBrowserFixtureModule(page, script);
      await awaitProductFont(page);

      // One row: search and one menu that holds every action.
      const options = page.getByRole("button", { name: "Personal wiki options" });
      // A phone shows the menu as a bottom sheet of buttons.
      const option = (name: string) => width < 768
        ? page.getByRole("dialog").getByRole("button", { name, exact: true })
        : page.getByRole("menuitem", { name, exact: true });
      const choose = async (name: string) => {
        await options.click();
        await option(name).click();
      };
      await expectInsideViewport(page, options);
      await expectInsideViewport(page, page.getByRole("searchbox", { name: "Search your memory" }));
      await options.click();
      for (const name of ["Update with One", "Upload", "History", "Download"])
        await expectInsideViewport(page, option(name));
      await page.screenshot({ path: testInfo.outputPath(`6a-menu-${device}-${theme}.png`) });
      await page.keyboard.press("Escape");
      await expect(option("Upload")).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`6-pages-${device}-${theme}.png`) });

      // A core file nobody has written opens with starter text, not bare headings.
      const soul = page.getByTestId("wiki-core-doc-soul.md");
      await expect(soul).toContainText("Starter");
      // One quiet line under the name, on a phone too.
      expect(Math.round((await soul.boundingBox())!.height)).toBe(60);
      await soul.click();
      const starter = page.getByRole("dialog");
      await expect(starter.getByRole("heading", { name: "Purpose" })).toBeVisible();
      await expect(starter.getByText("Stay on their side.", { exact: false })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`6b-starter-${device}-${theme}.png`) });
      await starter.getByRole("button", { name: "Close document" }).click();
      await expect(starter).toBeHidden();

      // One writes the file up as a page. The file itself never appears.
      const chooser = page.waitForEvent("filechooser");
      await choose("Upload");
      await (await chooser).setFiles({ name: "garden notes.txt", mimeType: "text/plain",
        buffer: Buffer.from("raw notes: tomatoes after mar 15, balcony") });
      await expect(page.getByText("One is writing up your file")).toBeVisible();
      await options.click();
      await expect(option("Upload")).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(option("Upload")).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`7-uploading-${device}-${theme}.png`) });
      await expect(page.getByTestId("memory-notice")).toContainText("One wrote up garden notes.txt in garden-plan.md.");
      const written = page.getByTestId("memory-page-garden-plan");
      await expectInsideViewport(page, written);
      await expect(page.getByText("raw notes")).toHaveCount(0);
      await expectNoSidewaysScroll(page);
      await page.screenshot({ path: testInfo.outputPath(`8-uploaded-${device}-${theme}.png`), fullPage: true });
      await written.click();
      const sheet = page.getByTestId("files-markdown-document-sheet");
      await expect(sheet).toContainText("From garden notes.txt");
      await expect(sheet).toContainText("Tomatoes go in after March 15");
      await expect(sheet).not.toContainText("[[");
      await expectInsideViewport(page, sheet.getByRole("navigation", { name: "Related pages" }).getByRole("button"));
      await page.screenshot({ path: testInfo.outputPath(`9-written-page-${device}-${theme}.png`) });
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);

      // Older notes are listed in full before anything is added.
      await choose("History");
      const find = page.getByRole("button", { name: "Find older notes" });
      await expectInsideViewport(page, find);
      await page.screenshot({ path: testInfo.outputPath(`10-history-${device}-${theme}.png`) });
      await find.click();
      const dialog = page.getByRole("alertdialog", { name: "Add 3 older notes?" });
      for (const fact of ["Has two cats, Miso and Pepper", "Learned to sail in Goa", "Allergic to walnuts"])
        await expect(dialog.getByText(fact)).toBeVisible();
      for (const name of ["Cancel", "Add to memory"]) await expectInsideViewport(page, dialog.getByRole("button", { name }));
      await page.screenshot({ path: testInfo.outputPath(`11-older-notes-${device}-${theme}.png`) });
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }
}
