import { mountBrowserFixtureModule, readBrowserFixtureModule, type BrowserFixtureModule } from "./fixtures/browser-fixture-module";
import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

/**
 * The contact list a person picks from after a contact sync, measured in a
 * real browser with the real sheet primitive and the real app stylesheet.
 *
 * JSDOM performs no layout, so the defect this guards is invisible to a class
 * assertion: the list under "Search contacts…" collapsed to a sliver. The
 * sheet capped itself at `88dvh - keyboard` while the primitive already lifts
 * it above the keyboard, so the keyboard was subtracted twice, and the search
 * field scrolled away inside the same box as the rows it filters. With the
 * keyboard up on a small phone, the rows got a few pixels.
 *
 * Run with: npm run test:layout-contracts
 */

let css: string;
let script: BrowserFixtureModule;
let fixtureOutputDir: string | undefined;
test.afterAll(() => { if (fixtureOutputDir) fs.rmSync(fixtureOutputDir, { recursive: true, force: true }); });

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "contact-invite-"));
  fixtureOutputDir = outDir;
  await build({
    configFile: false,
    logLevel: "error",
    plugins: [
      {
        name: "contact-invitation-boundaries",
        load(id) {
          if (id === "\0fixture-invitations-service")
            return `export const ContactInvitationsService = { isNative: () => document.documentElement.dataset.platform !== "web", canComposeBatchSms: async () => true, composeBatch: async () => "opened", share: async () => "web-share", copy: async () => "copied" };
            export function invitationBody(share) { return share.text + "\\n" + share.url; }
            export function assertInvitationShare() {}`;
        },
      },
      {
        name: "fixture-css-candidates",
        transform(source, id) {
          if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id)) {
            for (const candidate of scanner.scanFiles([
              { content: source, extension: "tsx" },
            ]))
              candidates.add(candidate);
          }
        },
      },
    ],
    oxc: { jsx: { runtime: "automatic", development: false } },
    resolve: {
      alias: [
        {
          find: "@/lib/services/contact-invitations-service",
          replacement: "\0fixture-invitations-service",
        },
        { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
      ],
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env.NEXT_PUBLIC_FIREBASE_API_KEY":
        JSON.stringify("fixture-api-key"),
      "process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN":
        JSON.stringify("fixture.invalid"),
      "process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID":
        JSON.stringify("fixture-project"),
      "process.env.NEXT_PUBLIC_FIREBASE_APP_ID":
        JSON.stringify("1:123:web:fixture"),
      "process.env": "{}",
    },
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/contact-invitation-sheet.tsx"),
        name: "Fixture",
        formats: ["es"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = readBrowserFixtureModule(outDir, "fixture.js");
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
              ? path.join(
                  root,
                  "node_modules/tw-animate-css/dist/tw-animate.css",
                )
              : path.resolve(base, id);
        return {
          path: file,
          base: path.dirname(file),
          content: fs.readFileSync(file, "utf8"),
        };
      },
    },
  );
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle();
});

async function mount(page: Page, keyboardPx: number, platform = "native") {
  await page.setContent(
    `<html data-platform="${platform}" style="--kb-height:${keyboardPx}px"><head><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>${css}</style></head><body><div id="root"></div></body></html>`,
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await mountBrowserFixtureModule(page, script);
  await expect(
    page.getByRole("dialog", { name: "Invite your contacts" }),
  ).toBeVisible();
  // Measure the settled sheet, not its slide-in frame.
  await page.evaluate(() =>
    Promise.all(
      document.getAnimations().map((animation) => animation.finished),
    ),
  );
  expect(errors).toEqual([]);
}

test("coherent native sheets clear retained chrome and keyboard; flag-off keeps the web frame", async ({ page }) => {
  const { transform } = await import("lightningcss");
  await page.setViewportSize({ width: 402, height: 874 });
  await mount(page, 0);
  // Exercise shipped CSS optimization, not just the authored declarations.
  await page.locator("head style").first().evaluate((node, optimized) => { node.textContent = optimized; },
    transform({ filename: "app.css", code: Buffer.from(css), minify: true }).code.toString());
  const webBottom = (await measure(page)).sheetBottom;
  expect(webBottom).toBeGreaterThan(706);
  await page.evaluate(() => {
    const seat = document.createElement("div");
    seat.dataset.nativeWorkspaceSeat = "true";
    document.body.appendChild(seat);
    document.documentElement.style.setProperty("--app-top-content-offset", "162px");
    document.documentElement.style.setProperty("--bottom-chrome-stack-height", "168px");
  });
  const native = await measure(page);
  expect(native.sheetTop).toBeGreaterThanOrEqual(161.5);
  expect(native.sheetBottom).toBeCloseTo(706, 0);
  expect(native.listHeight).toBeGreaterThan(56);
  await page.evaluate(() => { document.documentElement.style.setProperty("--kb-height", "336px"); });
  const keyboard = await measure(page);
  expect(keyboard.sheetBottom).toBeCloseTo(538, 0);
  expect(keyboard.sheetTop).toBeGreaterThanOrEqual(161.5);
  await page.evaluate(() => {
    document.querySelector("[data-native-workspace-seat]")!.remove();
    document.documentElement.style.setProperty("--kb-height", "0px");
  });
  expect((await measure(page)).sheetBottom).toBeCloseTo(webBottom, 0);
});

function measure(page: Page) {
  return page.evaluate(() => {
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const search = document.querySelector<HTMLElement>(
      'input[aria-label="Search contacts to invite"]',
    )!;
    const list = document.querySelector<HTMLElement>(
      "[data-contact-invite-list]",
    );
    const rows = [...document.querySelectorAll<HTMLElement>("li")];
    const sheet = dialog.getBoundingClientRect();
    const box = (list ?? dialog).getBoundingClientRect();
    const fullyVisibleRows = rows.filter((row) => {
      const rect = row.getBoundingClientRect();
      return (
        rect.top >= Math.max(box.top, 0) - 0.5 &&
        rect.bottom <= Math.min(box.bottom, window.innerHeight) + 0.5
      );
    }).length;
    return {
      sheetTop: sheet.top,
      sheetBottom: sheet.bottom,
      searchTop: search.getBoundingClientRect().top,
      searchBottom: search.getBoundingClientRect().bottom,
      listHeight: list ? list.clientHeight : 0,
      listScrollable: list ? list.scrollHeight > list.clientHeight : false,
      fullyVisibleRows,
    };
  });
}

for (const [width, height] of [[320, 568], [568, 320], [1440, 900]]) {
  test("contact sync results keep a compact header and one invite action at " + width + "px", async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.setContent(
      '<html data-sync-notification="true"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>' +
      css + '</style></head><body><div id="root"></div></body></html>',
    );
    await mountBrowserFixtureModule(page, script);
    const results = page.getByRole("dialog", { name: "Contact sync results" });
    const invite = results.getByRole("button", { name: "Invite contacts" });
    const readCount = results.getByText("Read 76 saved Google contacts.", { exact: true });
    await expect(invite).toBeEnabled();
    await expect(readCount).toBeVisible();
    await expect(results.getByText("27 contacts had no usable phone number.")).toBeVisible();
    await expect(results.getByText("Contact details stay on your device.")).toHaveCount(0);
    await expect(results.getByRole("link")).toHaveCount(0);
    await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
    const titleBox = (await results.getByRole("heading", { name: "Contact sync results" }).boundingBox())!;
    const readBox = (await readCount.boundingBox())!;
    const inviteBox = (await invite.boundingBox())!;
    const sheetBox = (await results.boundingBox())!;
    expect(readBox.y - titleBox.y - titleBox.height).toBeLessThanOrEqual(12);
    expect(inviteBox.height).toBeGreaterThanOrEqual(44);
    expect(inviteBox.y + inviteBox.height).toBeLessThanOrEqual(height);
    expect(Math.abs(inviteBox.x + inviteBox.width / 2 - sheetBox.x - sheetBox.width / 2)).toBeLessThanOrEqual(1);
    expect(sheetBox.x).toBeGreaterThanOrEqual(0);
    expect(sheetBox.x + sheetBox.width).toBeLessThanOrEqual(width + 1);
    await invite.click();
    await expect(page.getByRole("dialog", { name: "Invite your contacts" })).toBeVisible();
  });
}

// Phone widths the app ships to, a keyboard-sized inset, and desktop.
const CASES = [
  { name: "iPhone SE", width: 320, height: 568, keyboard: 0 },
  { name: "iPhone SE, keyboard up", width: 320, height: 568, keyboard: 260 },
  { name: "iPhone 8, keyboard up", width: 375, height: 667, keyboard: 291 },
  { name: "iPhone 15", width: 393, height: 852, keyboard: 0 },
  { name: "iPhone 15, keyboard up", width: 393, height: 852, keyboard: 336 },
  { name: "desktop", width: 1440, height: 900, keyboard: 0 },
] as const;

for (const { width, height } of [CASES[0], CASES[5]]) {
  test(`web invite actions stay visible with only phone contacts at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await mount(page, 0, "web");
    const dialog = page.getByRole("dialog", { name: "Invite your contacts" });
    const description = dialog.getByText(/No contacts with an email address/);
    const share = dialog.getByRole("button", { name: "Share link" });
    const copy = dialog.getByRole("button", { name: "Copy invitation" });
    await expect(description).toBeInViewport();
    await expect(share).toBeInViewport({ ratio: 1 });
    await expect(copy).toBeInViewport({ ratio: 1 });
    const text = (await description.boundingBox())!;
    const action = (await share.boundingBox())!;
    expect(action.y - text.y - text.height).toBeLessThanOrEqual(16);
    expect(action.height).toBeGreaterThanOrEqual(44);
    await copy.click();
    await expect(dialog.getByRole("status")).toHaveText(/Invitation copied/);
  });
}

for (const viewport of CASES) {
  test(`contact list stays readable and scrollable: ${viewport.name}`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    await mount(page, viewport.keyboard);
    await expect(page.getByText("No match found", { exact: true })).toHaveCount(0);
    const noMatchHelper = page.getByText(
      "No match does not necessarily mean they are not on One.",
      { exact: true },
    );
    await expect(noMatchHelper).toBeVisible();
    expect(await noMatchHelper.evaluate((node) => parseFloat(getComputedStyle(node).fontSize))).toBeCloseTo(13, 0);
    const before = await measure(page);
    expect(
      await page
        .locator("[data-contact-invite-list] li")
        .first()
        .getByText(/Contact person/)
        .textContent(),
    ).toBe("Contact person 1");

    // The sheet sits inside the space above the keyboard...
    expect(before.sheetTop).toBeGreaterThanOrEqual(0);
    expect(before.sheetBottom).toBeLessThanOrEqual(
      viewport.height - viewport.keyboard + 0.5,
    );
    // ...and, with the keyboard up, uses it: it reaches the 1rem top gap. The
    // old `88dvh - keyboard` cap subtracted the keyboard twice and left 68-80px
    // of dead space above the sheet on these phones.
    if (viewport.keyboard > 0)
      expect(before.sheetTop).toBeLessThanOrEqual(16.5);

    // The rows are their own scroller, never a sliver: at least one full 56px
    // row of height in the worst case (it was 24px), and whole contacts on
    // screen whenever the keyboard is down.
    expect(before.listScrollable).toBe(true);
    expect(before.listHeight).toBeGreaterThanOrEqual(56);
    if (viewport.keyboard === 0) {
      expect(before.fullyVisibleRows).toBeGreaterThanOrEqual(3);
    }

    // Scrolling the rows leaves the field that filters them in place.
    await page
      .locator("[data-contact-invite-list]")
      .evaluate((list) => list.scrollTo({ top: list.scrollHeight }));
    const after = await measure(page);
    expect(after.searchTop).toBeCloseTo(before.searchTop, 0);
    expect(after.searchBottom).toBeLessThanOrEqual(
      viewport.height - viewport.keyboard,
    );
  });
}

for (const viewport of [CASES[0], CASES[3]]) {
  test(`batch review and result remain usable: ${viewport.name}`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    await mount(page, 0);
    for (let i = 1; i <= 15; i++)
      await page
        .getByRole("checkbox", {
          name: `Select Contact person ${i}`,
          exact: true,
        })
        .click();
    await page.getByRole("button", { name: "Review 15 invitations" }).click();
    await expect(
      page.getByRole("textbox", { name: "Invitation message" }),
    ).toHaveValue(
      "Join me on One so we can connect.\nhttps://one.example/r/fixture",
    );
    const preview = page.getByRole("textbox", { name: "Invitation message" });
    const previewSize = await preview.evaluate((element) => ({
      visible: element.clientHeight,
      content: element.scrollHeight,
    }));
    expect(previewSize.content).toBeLessThanOrEqual(previewSize.visible + 1);
    await expect(page.getByText(/Opens one Messages draft/)).toHaveCount(0);
    const open = page.getByRole("button", {
      name: "Open Messages · 15 contacts",
    });
    await expect(open).toBeVisible();
    const dimensions = await page.getByRole("dialog").evaluate((dialog) => {
      const list = dialog.querySelector<HTMLElement>(
        "[data-contact-invite-list]",
      )!;
      return {
        horizontalOverflow: dialog.scrollWidth - dialog.clientWidth,
        listHeight: list.clientHeight,
        scrollable: list.scrollHeight > list.clientHeight,
      };
    });
    expect(dimensions.horizontalOverflow).toBeLessThanOrEqual(1);
    expect(dimensions.listHeight).toBeGreaterThan(120);
    expect(dimensions.scrollable).toBe(true);
    const box = await open.boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
    await open.click();
    await expect(
      page.getByRole("button", { name: "Done", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("15 selected contacts")).toBeAttached();
  });
}
