import { expect, test, type Page, type Locator } from "./helpers/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";
import { captureKeyboardGeometry } from "./fixtures/direct-chat-keyboard-geometry";
import { proveMessagesInboxBack, proveMessagesBackLayers } from "./fixtures/messages-navigation-proof";
import { registerMessagesPresentationCases } from "./fixtures/messages-presentation-cases";
import { registerMessagesReactionCases } from "./fixtures/messages-reaction-cases";
import { registerMessagesVoiceCases } from "./fixtures/messages-voice-cases";
import { registerMessagesMotionCases } from "./fixtures/messages-motion-cases";
import emojiCatalogue from "../lib/circle-chat/emoji-reactions.generated.json";

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.title !== "keeps chat navigation and keyboard controls reachable at 768x852") return;
  await captureKeyboardGeometry(page, testInfo);
});

// Production components/styles with synthetic auth/navigation/service ports.
// Device keyboards, signed-in routes and push delivery have separate proofs.
let script: string;
let css: string;
async function touchMessageActions(page: Page) {
  return page.evaluate(() => matchMedia("(max-width: 767px), (hover: none)").matches);
}
async function holdMessage(page: Page, row: Locator) {
  const bubble = row.locator("[data-chat-bubble]");
  // A real hold starts on a stable, uncovered bubble after dialog exit/scroll.
  await bubble.click({ trial: true });
  const box = (await bubble.boundingBox())!;
  await bubble.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, pointerId: 1, button: 0, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 });
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(page.getByRole("menu")).toHaveAttribute("data-state", "open");
  await bubble.dispatchEvent("pointerup", { pointerType: "touch", button: 0 });
}
test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "direct-chat-layout-"));
  let moduleCss = "";
  try {
    await build({ configFile: false, logLevel: "error", oxc: { jsx: { runtime: "automatic", development: false } },
      plugins: [{ name: "fixture-css", transform(source, id) {
        if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id)) for (const candidate of scanner.scanFiles([{ content: source, extension: "tsx" }])) candidates.add(candidate);
      } }], resolve: { alias: [
        { find: "@/hooks/use-auth", replacement: path.join(root, "e2e/fixtures/direct-chat-auth.ts") },
        { find: "@/lib/services/direct-messages-service", replacement: path.join(root, "e2e/fixtures/direct-chat-boundary.ts") },
        { find: "@/lib/services/person-profile-service", replacement: path.join(root, "e2e/fixtures/direct-chat-connections.ts") },
        { find: "@/lib/services/connections-service", replacement: path.join(root, "e2e/fixtures/direct-chat-connections.ts") },
        { find: "@/components/vault/vault-unlock-dialog", replacement: path.join(root, "e2e/fixtures/wallet-workspace-boundaries.tsx") },
        ...["@/lib/one-location/service", "@/lib/vault/vault-context"].map(find => ({ find, replacement: path.join(root, "e2e/fixtures/direct-chat-circles.ts") })),
        { find: "@/lib/services/circle-chat-service", replacement: path.join(root, "e2e/fixtures/circle-chat-boundary.ts") },
        { find: "@/lib/services/api-service", replacement: path.join(root, "e2e/fixtures/circle-chat-http-boundary.ts") },
        { find: "@/lib/cache/cache-sync-service", replacement: path.join(root, "e2e/fixtures/circle-chat-cache-boundary.ts") },
        { find: "@/components/consent/notification-provider", replacement: path.join(root, "e2e/fixtures/circle-chat-notification-boundary.ts") },
        { find: "@/lib/firebase/config", replacement: path.join(root, "e2e/fixtures/direct-chat-auth.ts") },
        { find: "@/lib/services/auth-service", replacement: path.join(root, "e2e/fixtures/direct-chat-auth.ts") },
        { find: "next/navigation", replacement: path.join(root, "e2e/fixtures/direct-chat-navigation.tsx") },
        { find: "next/link", replacement: path.join(root, "e2e/fixtures/direct-chat-navigation.tsx") },
        ...["@/lib/consent/use-consent-pending-summary-count", "@/lib/feed/use-feed-unread-count", "@/lib/one-voice/readiness", "@/components/one-voice/voice-session-provider", "@/components/one-voice/tool-result-card", "@/components/one-location/onboarding/location-onboarding-interaction-surface"].map((find) => ({ find, replacement: path.join(root, "e2e/fixtures/bottom-shell-boundaries.tsx") })),
        { find: /^(\.\/|@\/components\/agent\/)location-command-provider$/, replacement: path.join(root, "e2e/fixtures/bottom-shell-boundaries.tsx") },
        { find: /^(\.\/|@\/components\/one-voice\/)tool-result-card$/, replacement: path.join(root, "e2e/fixtures/bottom-shell-boundaries.tsx") },
        { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
      ] }, define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}",
        __CIRCLE_CHAT_FIXTURE_MEDIA__: JSON.stringify(fs.readFileSync(path.join(root, "public/one-location/onboarding/orbit-office.webp")).toString("base64")) },
      build: { outDir, emptyOutDir: false, lib: { entry: path.join(root, "e2e/fixtures/direct-chat.tsx"), name: "Fixture", formats: ["iife"], fileName: () => "fixture.js" } },
    });
    script = fs.readFileSync(path.join(outDir, "fixture.js"), "utf8");
    for (const file of fs.readdirSync(outDir).filter((file) => file.endsWith(".css"))) moduleCss += fs.readFileSync(path.join(outDir, file), "utf8");
  } finally { fs.rmSync(outDir, { recursive: true, force: true }); }
  const { compile } = await import("tailwindcss");
  const compiler = await compile(fs.readFileSync(path.join(root, "app/globals.css"), "utf8").replace(/^@source\s+[^;]+;\s*$/gm, ""), {
    base: path.join(root, "app"), loadStylesheet: async (id, base) => {
      const file = id === "tailwindcss" ? path.join(root, "node_modules/tailwindcss/index.css") : id === "tw-animate-css" ? path.join(root, "node_modules/tw-animate-css/dist/tw-animate.css") : path.resolve(base, id);
      return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
    },
  });
  const { transform } = await import("lightningcss");
  css = transform({ filename: "direct-chat.css", code: Buffer.from(stripAppFontFaces(compiler.build([...candidates])) + moduleCss + productFontStyle()), minify: true }).code.toString();
});
async function mount(page: Page, dark = false, delayInbox = false, inbox = false, command = "idle", options: { modal?: boolean; preview?: boolean; overflowInbox?: boolean; paginatedInbox?: boolean; emptyInbox?: boolean; origin?: string; systemTheme?: boolean; workspace?: boolean } = {}) {
  if (!options.systemTheme) await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  const origin = options.origin ?? "http://localhost";
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(`${origin}/fixture-person-*.webp`, (route) => route.fulfill({ contentType: "image/webp", body: fs.readFileSync(path.join(process.cwd(), `public/one-location/onboarding/orbit-person-${Number(route.request().url().match(/person-(\d+)/)![1]) + 1}.webp`)) }));
  await page.route(`${origin}/one/messages*`, (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><html data-command="${command}" data-path="/one/messages" data-modal-fixture="${options.modal === true}" class="${dark ? "dark" : ""}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>` }));
  const params = new URLSearchParams({
    ...(!inbox ? { conversation: "maya" } : {}),
    ...(delayInbox ? { delayInbox: "1" } : {}),
    ...(options.preview ? { preview: "1" } : {}),
    ...(options.overflowInbox ? { overflowInbox: "1" } : {}),
    ...(options.paginatedInbox ? { paginatedInbox: "1" } : {}),
    ...(options.emptyInbox ? { emptyInbox: "1" } : {}),
    ...(options.workspace ? { workspace: "1" } : {}),
  });
  await page.goto(`${origin}/one/messages${params.size ? `?${params}` : ""}`);
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
  const input = page.getByRole(inbox ? "searchbox" : "textbox", { name: inbox ? "Search conversations" : "Message Maya Rao" });
  await expect(input).toBeVisible();
  await expect(page.locator('[data-direct-message-page]')).toHaveAttribute("data-theme", await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
  await page.bringToFront();
  await input.focus();
  return errors;
}
const fixture = (page: Page, code: string) => page.evaluate((value) => { Function("fixture", value)((window as any).directChatFixture); }, code);
const transcript = (page: Page) => page.getByTestId("direct-message-list");

async function expectSharedDockFrame(page: Page) {
  const shared = await page.evaluate(() => {
    const root = document.documentElement;
    const shell = document.querySelector("[data-app-bottom-shell]")!;
    const style = getComputedStyle(shell);
    return {
      width: root.clientWidth,
      maxWidth: parseFloat(getComputedStyle(root).getPropertyValue("--app-bottom-shell-max-width")),
      start: parseFloat(style.paddingLeft),
      end: parseFloat(style.paddingRight),
    };
  });
  const dock = (await page.locator("[data-bottom-shell-motion-stack]").boundingBox())!;
  expect(Math.abs(dock.x + dock.width / 2 - (shared.width + shared.start - shared.end) / 2), "Messages footer follows the conversation column").toBeLessThanOrEqual(1);
  expect(Math.abs(dock.width - Math.min(shared.maxWidth, shared.width - shared.start - shared.end)), "Messages uses the shared footer width cap and insets").toBeLessThanOrEqual(1);
  for (const selector of ["[data-bottom-shell-navigation-slot]", "[data-agent-bar-shell]"]) {
    const bar = (await page.locator(selector).boundingBox())!;
    expect(Math.abs(bar.x - dock.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(bar.width - dock.width)).toBeLessThanOrEqual(1);
  }
}

test("Messages keeps the floating mobile dock transparent behind the controls", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 844 });
  const errors = await mount(page);
  await expect(page.locator("[data-messages-dock]")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(page.getByRole("textbox", { name: "Message Maya Rao" })).toBeVisible();
  await expect(page.locator("[data-bottom-shell-navigation-slot]")).toBeVisible();
  expect(errors).toEqual([]);
});

for (const { width, height, dark } of [
  { width: 1920, height: 1080, dark: false },
  { width: 1280, height: 820, dark: true },
  { width: 390, height: 844, dark: false },
  { width: 390, height: 844, dark: true },
]) {
  test(`Messages empty inbox keeps one canvas at ${width}x${height} in ${dark ? "dark" : "light"} mode`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const errors = await mount(page, dark, false, true, "idle", { emptyInbox: true });
    await page.getByRole("searchbox").blur();

    const tabs = page.getByRole("tablist", { name: "Message lanes" });
    const people = tabs.getByRole("tab", { name: "People 0" });
    await expect(people).toHaveAttribute("aria-selected", "true");
    await expect(tabs).toHaveCSS("height", "38px");
    await expect(people).toHaveCSS("font-size", "14px");
    await expect(people).toHaveCSS("font-weight", "600");
    if (!dark) {
      await expect(people).toHaveCSS("color", "rgb(29, 29, 31)");
      await expect(tabs.getByTestId("segmented-tabs-indicator").locator("span")).toHaveCSS("background-color", "rgb(255, 255, 255)");
    }

    const cards = page.locator('[data-direct-message-page] [data-ui-role="grouped-card"]');
    await expect(cards.filter({ hasText: "No chats yet" })).toBeVisible();
    const threadCard = cards.filter({ hasText: "Start a conversation" });
    if (width >= 768) await expect(threadCard).toBeVisible();
    else await expect(threadCard).toBeHidden();
    const primary = page.getByRole("button", { name: "Start a new chat", exact: true });
    await expect(primary).toHaveCount(1);
    await expect(primary).toHaveCSS("height", "50px");
    await expect(primary).toHaveCSS("background-color", dark ? "rgb(0, 122, 255)" : "rgb(0, 113, 227)");
    await expect(page.locator("[data-bottom-shell-navigation-slot]")).toBeVisible();
    await expect(page.locator("[data-messages-dock]")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

    const screenshot = await page.screenshot({ animations: "disabled", scale: "css" });
    const edgePixels = await page.evaluate(async ({ png, width, height }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      // Sample outside the navigation pill's shadow on both sides.
      const points = [[1, height / 2], [width - 2, height / 2], [1, height - 1],
        [width - 2, height - 1]] as const;
      return points.map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data));
    }, { png: screenshot.toString("base64"), width, height });
    const canvasPixel = dark ? [14, 14, 16, 255] : [255, 255, 255, 255];
    expect(edgePixels).toEqual(Array(4).fill(canvasPixel));

    await primary.click();
    await expect(page.getByRole("dialog", { name: "New chat" })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

for (const [width, height] of [[393, 844], [768, 1024], [1024, 768], [1440, 1000], [1920, 1080]]) {
  test(`responsive Messages approval preview at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width: width!, height: height! });
    const errors = await mount(page, false, false, false, "idle", { preview: true });
    await expect(transcript(page).getByText("See you tomorrow 😊", { exact: true })).toBeVisible();
    await page.locator('[data-direct-message-composer-input]').blur();
    await page.mouse.move(0, height!);
    await expectSharedDockFrame(page);
    const navigation = page.locator("[data-bottom-shell-navigation-slot]");
    await expect(navigation.getByRole("radio", { name: "Dashboard", exact: true })).toHaveAttribute("aria-checked", "true");
    await expect(navigation.getByRole("radio", { name: "One", exact: true })).toHaveAttribute("aria-checked", "false");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width!);
    await page.screenshot({ path: test.info().outputPath(`messages-preview-${width}.png`), animations: "disabled" });
    for (const sidebar of width! >= 768 ? [240, 360] : [0]) {
      if (sidebar) await page.evaluate(value => document.documentElement.style.setProperty("--app-messages-sidebar-width", `${value}px`), sidebar);
      await expectSharedDockFrame(page);
      const form = page.locator("form").filter({ has: page.locator("[data-direct-message-composer-input]") });
      for (const draft of ["", "A message ready to send"]) {
        await page.getByRole("textbox", { name: "Message Maya Rao" }).fill(draft);
        const controls = [form.getByRole("button", { name: "Add attachment", exact: true }), form.locator("textarea"),
          form.getByRole("button", { name: "Choose emoji", exact: true }), form.getByRole("button", { name: draft ? "Send message" : "Record voice message", exact: true })];
        const frame = (await form.boundingBox())!;
        let previousEnd = frame.x;
        for (const control of controls) {
          const box = (await control.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(previousEnd);
          expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width + 1);
          expect(box.width).toBeGreaterThan(0);
          if (await control.evaluate(node => node.tagName === "BUTTON")) {
            expect(box.width).toBeGreaterThanOrEqual(44); expect(box.height).toBeGreaterThanOrEqual(44);
          }
          previousEnd = box.x + box.width;
        }
        const navigation = (await page.locator("[data-bottom-shell-navigation-slot]").boundingBox())!;
        expect(frame.y + frame.height).toBeLessThanOrEqual(navigation.y);
      }
    }
    expect(errors).toEqual([]);
  });
}

for (const width of [393, 768, 960, 1920]) {
  test(`Circles shares the complete Messages workspace geometry at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors = await mount(page, false, false, true);
    await page.getByRole("tab", { name: "Circles 3" }).click();
    await page.getByRole("button", { name: /Weekend friends/ }).click();
    const input = page.getByRole("textbox", { name: "Message", exact: true });
    await expect(input).toBeVisible();
    const navigation = page.locator("[data-bottom-shell-navigation-slot]");
    await expect(navigation.getByRole("radio", { name: "Dashboard", exact: true })).toHaveAttribute("aria-checked", "true");
    await expect(navigation.getByRole("radio", { name: "One", exact: true })).toHaveAttribute("aria-checked", "false");
    const pane = page.locator('[data-circle-messages-pane][data-active="true"]');
    const thread = pane.getByRole("region", { name: "Weekend friends messages" });
    const dock = page.locator('[data-bottom-shell-motion-stack]');
    await expectSharedDockFrame(page);
    if (width >= 768) {
      const listBox = (await pane.getByRole("complementary", { name: "Circles" }).boundingBox())!;
      const threadBox = (await thread.boundingBox())!;
      const dockBox = (await dock.boundingBox())!;
      expect(Math.abs(listBox.width - (width < 1024 ? Math.max(width * 0.3, 272) : width * 0.3))).toBeLessThanOrEqual(1);
      const header = pane.getByRole("complementary", { name: "Circles" }).locator("header");
      const heading = (await header.getByRole("heading", { name: "Messages" }).boundingBox())!;
      const actions = (await header.locator('[class*="inboxHeaderActions"]').boundingBox())!;
      expect(heading.x + heading.width + 4).toBeLessThanOrEqual(actions.x);
      expect(Math.abs(heading.y + heading.height / 2 - (actions.y + actions.height / 2))).toBeLessThanOrEqual(2);
      const circleNameMetrics = await pane
        .getByRole("complementary", { name: "Circles" })
        .getByRole("button", { name: /Weekend friends/ })
        .locator("strong > span")
        .first()
        .evaluate((node) => ({
          scrollWidth: node.scrollWidth,
          clientWidth: node.clientWidth,
          textOverflow: getComputedStyle(node).textOverflow,
          parentTextOverflow: getComputedStyle(node.parentElement!).textOverflow,
        }));
      expect(circleNameMetrics.scrollWidth).toBeLessThanOrEqual(circleNameMetrics.clientWidth + 1);
      expect(circleNameMetrics.textOverflow).not.toBe("ellipsis");
      expect(circleNameMetrics.parentTextOverflow).not.toBe("ellipsis");
      const filterBar = pane.getByRole("group", { name: "Filter Circles chats" });
      const allChip = (await filterBar.getByRole("button", { name: "All", exact: true }).boundingBox())!;
      const favChip = (await filterBar.getByRole("button", { name: "Favorites", exact: true }).boundingBox())!;
      expect(Math.abs(allChip.y - favChip.y)).toBeLessThanOrEqual(2);
      expect(listBox.y + listBox.height).toBeLessThanOrEqual(dockBox.y + 1);
      expect(Math.abs(threadBox.x - listBox.x - listBox.width)).toBeLessThanOrEqual(1);
      expect(await page.locator('[data-app-scroll-root]').evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
    }
    await input.fill("A Circle draft above the keyboard");
    await page.evaluate(() => {
      document.documentElement.classList.add("kb-open", "native-keyboard-inset");
      document.documentElement.style.setProperty("--kb-height", "300px");
    });
    await expect.poll(async () => {
      const field = (await input.boundingBox())!;
      return field.y + field.height;
    }).toBeLessThanOrEqual(700);
    await expect.poll(async () => {
      const conversation = (await thread.boundingBox())!;
      return conversation.y + conversation.height - (await page.locator('[data-agent-bar-shell]').boundingBox())!.y;
    }).toBeLessThanOrEqual(1);
    await expectSharedDockFrame(page);
    expect(errors).toEqual([]);
  });
}

for (const lane of ["People", "Circles"] as const) {
  test(`the last ${lane} row stays above the centered dock and keyboard in tablet split mode`, async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1000 });
    const errors = await mount(page, false, false, false, "idle", { overflowInbox: true });
    if (lane === "Circles") {
      await page.getByRole("tab", { name: "Circles 33" }).click();
      await page.getByRole("button", { name: /Weekend friends/ }).click();
    }
    const list = page.getByRole("complementary", { name: lane === "People" ? "Conversations" : "Circles" });
    const lastRow = list.getByRole("button", { name: lane === "People" ? /^Connection 30/ : /Circle 30/ });
    await expect(lastRow).toBeAttached();
    for (const inset of [0, 300]) {
      if (inset) await page.evaluate((height) => {
        document.documentElement.classList.add("kb-open", "native-keyboard-inset");
        document.documentElement.style.setProperty("--kb-height", `${height}px`);
      }, inset);
      await list.locator(lane === "People" ? "nav" : '[class*="rows"]').evaluate(node => { node.scrollTop = node.scrollHeight; });
      const row = (await lastRow.boundingBox())!;
      const dock = (await page.locator('[data-agent-bar-shell]').boundingBox())!;
      expect(row.y).toBeGreaterThanOrEqual((await list.boundingBox())!.y);
      expect(row.y + row.height).toBeLessThanOrEqual(Math.min(1000 - inset, dock.y) + 1);
    }
    expect(errors).toEqual([]);
  });
}

test.describe("inbox keyboard viewport", () => {
  test.use({ hasTouch: true });
  for (const [width, height] of [[320, 720], [393, 844], [844, 390], [768, 500], [768, 1024], [1024, 499], [1024, 500], [1440, 900]] as const) {
    for (const lane of ["People", "Circles"] as const) {
      test(`Messages inbox uses the visible keyboard space for ${lane} at ${width}x${height}`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        const errors = await mount(page, true, false, true, "idle", { overflowInbox: true });
        if (lane === "Circles") await page.getByRole("tab", { name: "Circles 33" }).click();
        const list = page.getByRole("complementary", { name: lane === "People" ? "Conversations" : "Circles" });
        const search = list.getByRole("searchbox");
        await search.focus();
        // Wait for the client-only dock placeholder to release its 52px before
        // comparing the resting layout with the layout after keyboard dismissal.
        await expect(page.locator("[data-bottom-shell-agent-slot]")).toHaveCSS("height", "0px");
        await expect.poll(() => page.evaluate(() =>
          parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--app-bottom-shell-height"))
          - Math.ceil(document.querySelector("[data-app-bottom-shell]")!.getBoundingClientRect().height),
        )).toBe(0);
        const resting = (await list.boundingBox())!;
        const keyboard = height < 500 ? 140 : 280;
        for (const mode of ["native", "mobile-web", "resized-web"] as const) {
          const resized = mode === "resized-web";
          await page.setViewportSize({ width, height: resized ? height - keyboard : height });
          const pan = mode === "mobile-web" ? 24 : 0;
          const visibleBottom = height - keyboard + pan;
          await page.evaluate(({ mode, keyboard, height, pan }) => {
            const root = document.documentElement;
            root.classList.add("kb-open");
            root.classList.toggle("native-keyboard-inset", mode === "native");
            root.classList.toggle("kb-resizes", mode === "resized-web");
            root.style.setProperty("--kb-height", `${mode === "resized-web" ? 0 : keyboard - pan}px`);
            if (mode === "native") {
              root.style.removeProperty("--kb-visible-height"); root.style.removeProperty("--kb-visible-top");
            } else {
              root.style.setProperty("--kb-visible-height", `${height - keyboard}px`);
              root.style.setProperty("--kb-visible-top", `${pan}px`);
            }
            window.dispatchEvent(new Event("resize"));
          }, { mode, keyboard, height, pan });
          await expect(page.locator("[data-bottom-shell-agent-slot]")).toBeHidden();
          await expect.poll(async () => {
            const bounds = (await list.boundingBox())!;
            return visibleBottom - bounds.y - bounds.height;
          }).toBeGreaterThanOrEqual(6);
          await expect.poll(async () => {
            const bounds = (await list.boundingBox())!;
            return visibleBottom - bounds.y - bounds.height;
          }).toBeLessThanOrEqual(10);
          expect(parseFloat(await search.evaluate(node => getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(16);
          const header = list.locator("header");
          expect((await header.boundingBox())!.y + (await header.boundingBox())!.height).toBeLessThanOrEqual((await search.boundingBox())!.y);
          for (const control of await header.getByRole("button").all()) {
            const bounds = (await control.boundingBox())!;
            expect(bounds.y + bounds.height).toBeLessThanOrEqual((await search.boundingBox())!.y);
          }
          const filterGroup = list.getByRole("group", { name: lane === "People" ? "Filter People chats" : "Filter Circles chats" });
          const allChip = (await filterGroup.getByRole("button", { name: "All", exact: true }).boundingBox())!;
          const favChip = (await filterGroup.getByRole("button", { name: "Favorites", exact: true }).boundingBox())!;
          expect(Math.abs(allChip.y - favChip.y)).toBeLessThanOrEqual(2);
          const rows = list.locator(lane === "People" ? "nav" : '[class*="rows"]');
          await rows.evaluate(node => { node.scrollTop = node.scrollHeight; });
          const last = (await list.getByRole("button", { name: lane === "People" ? /^Connection 30/ : /Circle 30/ }).boundingBox())!;
          expect(last.y + last.height).toBeLessThanOrEqual(visibleBottom + 1);
          expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
          if (width === 393 && mode === "mobile-web") {
            await page.screenshot({ path: test.info().outputPath(`messages-${lane.toLowerCase()}-search.png`), clip: { x: 0, y: pan, width, height: height - keyboard }, animations: "disabled" });
          }
        }
        await page.setViewportSize({ width, height });
        await page.evaluate(() => {
          const root = document.documentElement;
          root.classList.remove("kb-open", "native-keyboard-inset", "kb-resizes");
          for (const key of ["--kb-height", "--kb-visible-height", "--kb-visible-top"]) root.style.removeProperty(key);
          window.dispatchEvent(new Event("resize"));
        });
        await expect.poll(async () => (await list.boundingBox())!.height).toBeCloseTo(resting.height, 0);
        expect(errors).toEqual([]);
      });
    }
  }
});

for (const width of [768, 820, 1024]) {
  test(`message search controls fit the split conversation at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1024 });
    const errors = await mount(page);
    await expect(page.getByRole("button", { name: "Conversation options", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Search messages", exact: true }).click();
    const input = page.getByRole("searchbox", { name: "Search messages" });
    await expect(input).toBeVisible();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(input).toBeFocused();
    await page.keyboard.type("friendly");
    await expect(input).toHaveValue("friendly");
    const thread = (await page.locator('[data-direct-message-page] > section').boundingBox())!;
    for (const control of [input, page.getByRole("button", { name: "Close message search" })]) {
      const box = (await control.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(thread.x);
      expect(box.x + box.width).toBeLessThanOrEqual(thread.x + thread.width);
    }
    await page.getByRole("button", { name: "Close message search" }).click();
    await expect(input).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Maya Rao", exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test("native session opens a conversation without a browser Firebase user", async ({ page }) => {
  await mount(page, false, false, true);
  await page.evaluate(() => (window as any).directChatAuthFixture.useNativeSession());
  await page.getByRole("button", { name: /^Arjun Mehta/ }).click();
  await expect(page.getByRole("textbox", { name: "Message Arjun Mehta with a very long display name" })).toBeVisible();
  expect(await page.evaluate(() => (window as any).directChatAuthFixture.tokenRequests)).toEqual(["fixture-owner"]);
  await expect(page.getByText("This conversation could not be opened. Try again.")).toHaveCount(0);
});

for (const failure of ["token unavailable", "route mint failed"] as const) {
  test(`native session can retry after ${failure}`, async ({ page }) => {
    await mount(page, false, false, true);
    await page.evaluate(() => (window as any).directChatAuthFixture.useNativeSession());
    if (failure === "token unavailable") {
      await page.evaluate(() => (window as any).directChatAuthFixture.setTokenAvailable(false));
    } else {
      await fixture(page, "fixture.failNextRouteMint()");
    }
    const row = page.getByRole("button", { name: /^Arjun Mehta/ });
    await row.click();
    await expect(page.getByText("This conversation could not be opened. Try again.")).toBeVisible();
    await expect(page.getByRole("searchbox", { name: "Search conversations" })).toBeVisible();
    expect(await page.evaluate(() => (window as any).directChatFixture.routeRequests.length)).toBe(failure === "token unavailable" ? 0 : 1);
    await page.evaluate(() => (window as any).directChatAuthFixture.setTokenAvailable(true));
    await row.click();
    await expect(page.getByRole("textbox", { name: "Message Arjun Mehta with a very long display name" })).toBeVisible();
  });
}

test("chat theme follows the device, persists a choice, and keeps the shared navbar centered", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.addInitScript(() => { document.documentElement.dataset.accent = "gold"; });
  await mount(page, false, false, true, "idle", { systemTheme: true });
  const chat = page.locator("[data-direct-message-page]");
  const navigation = page.locator("[data-bottom-shell-navigation-slot]");
  await expect(chat).toHaveAttribute("data-theme", "dark");
  await expect(chat).toHaveAttribute("data-chat-open", "false");
  await expect(page.locator("[data-direct-message-composer-input]")).toBeHidden();
  await expect(navigation).toBeVisible();
  await expect(page.getByRole("heading", { name: "Messages" })).toBeVisible();
  const lanes = page.getByRole("tablist", { name: "Message lanes" });
  await expect(lanes.getByRole("tab", { name: "People 2" })).toHaveAttribute("aria-selected", "true");
  await expect(lanes.getByRole("tab", { name: "Circles 3" })).toHaveAttribute("aria-selected", "false");
  const activeNav = navigation.getByRole("radio", { name: "Dashboard", exact: true });
  await expect(activeNav).toHaveAttribute("aria-checked", "true");
  await expect(navigation.getByRole("radio", { name: "One", exact: true })).toHaveAttribute("aria-checked", "false");
  await expect(activeNav).toHaveCSS("color", "rgb(120, 186, 255)");
  const navLabels = await navigation.innerText();
  expect(navLabels).toContain("One");
  expect(navLabels).toContain("Dashboard");
  expect(navLabels).toContain("Connect");
  expect(navLabels).toContain("Feed");
  expect(navLabels).not.toContain("Search");
  await expect(navigation.getByRole("radio")).toHaveCount(4);

  await page.emulateMedia({ colorScheme: "light" });
  await expect(chat).toHaveAttribute("data-theme", "light");
  await expect(activeNav).toHaveCSS("color", "rgb(0, 85, 204)");
  await expect(lanes.getByRole("tab", { name: "People 2" })).toBeVisible();
  await expect(lanes.getByRole("tab", { name: "Circles 3" })).toBeVisible();
  await page.evaluate(() => localStorage.setItem("theme", "light"));
  await page.emulateMedia({ colorScheme: "dark" });
  await page.reload();
  await page.addScriptTag({ content: script });
  await expect(chat).toHaveAttribute("data-theme", "light");

  await page.getByRole("button", { name: /^Arjun Mehta/ }).click();
  await expect(chat).toHaveAttribute("data-chat-open", "true");
  await expect(page.locator("[data-direct-message-composer-input]")).toBeVisible();
  expect(await navigation.innerText()).toBe(navLabels);
  const bounds = (await navigation.boundingBox())!;
  expect(Math.abs(bounds.x + bounds.width / 2 - 393 / 2)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expectSharedDockFrame(page);
  await page.evaluate(() => localStorage.setItem("theme", "dark"));
  await page.reload();
  await page.addScriptTag({ content: script });
  await expect(chat).toHaveAttribute("data-theme", "dark");
  await expectSharedDockFrame(page);
});
for (const [inset, width, height] of [[0, 393, 844], [59, 393, 844], [72, 393, 844], [0, 844, 390]] as const) {
  test(`iOS Messages clears the status bar at ${inset}px in ${width}x${height} without covering the dock`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await mount(page, false, false, true);
    await page.evaluate((value) => {
      document.documentElement.classList.add("native-ios");
      document.documentElement.style.setProperty("--app-native-safe-area-top", `${value}px`);
    }, inset);
    const minimumTop = (height > width ? Math.max(59, inset) : inset) + 8;
    const canvas = page.locator("[data-direct-message-page]");
    await expect.poll(async () => (await page.getByRole("heading", { name: "Messages" }).boundingBox())!.y).toBeGreaterThanOrEqual(minimumTop);
    expect((await canvas.boundingBox())!.y).toBe(minimumTop);
    await page.getByRole("button", { name: /^Arjun Mehta/ }).click();
    const title = page.getByRole("heading", { name: "Arjun Mehta with a very long display name", exact: true });
    await expect(title).toBeVisible();
    expect((await title.boundingBox())!.y).toBeGreaterThanOrEqual(minimumTop);
    const dock = page.locator("[data-bottom-shell-agent-slot] > [data-agent-bar-shell]");
    await expect(dock).toHaveCount(1);
    const assertTranscriptClear = async () => {
      const bounds = (await canvas.boundingBox())!;
      expect(bounds.y).toBe(minimumTop);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual((await dock.boundingBox())!.y + 1);
    };
    await assertTranscriptClear();
    await page.screenshot({ path: test.info().outputPath(`messages-ios-${width}-inset-${inset}.png`), animations: "disabled" });
    await page.locator("[data-direct-message-composer-input]").fill("A draft above the keyboard");
    const keyboardHeight = height < 500 ? 140 : 300;
    await page.evaluate((value) => {
      document.documentElement.classList.add("kb-open", "native-keyboard-inset");
      document.documentElement.style.setProperty("--kb-height", `${value}px`);
      window.dispatchEvent(new Event("resize"));
    }, keyboardHeight);
    await expect.poll(async () => {
      const bounds = (await page.getByRole("button", { name: "Send message" }).boundingBox())!;
      return bounds.y + bounds.height;
    }).toBeLessThanOrEqual(height - keyboardHeight + 1);
    await expect.poll(async () => {
      const bounds = (await dock.boundingBox())!;
      return height - keyboardHeight - bounds.y - bounds.height;
    }).toBeGreaterThanOrEqual(6);
    await expect.poll(async () => {
      const bounds = (await dock.boundingBox())!;
      return height - keyboardHeight - bounds.y - bounds.height;
    }).toBeLessThanOrEqual(10);
    await expect(page.locator("[data-direct-message-composer-input]")).toHaveValue("A draft above the keyboard");
    await assertTranscriptClear();
    if (inset === 0 && width === 393) {
      for (const mode of ["mobile-web", "resized"] as const) {
        await page.setViewportSize({ width, height: mode === "resized" ? height - keyboardHeight : height });
        await page.evaluate(mode => {
          const root = document.documentElement;
          root.classList.toggle("native-keyboard-inset", mode !== "mobile-web");
          root.classList.toggle("kb-resizes", mode === "resized");
          root.style.setProperty("--kb-height", mode === "resized" ? "0px" : "300px");
          if (mode === "mobile-web") root.style.setProperty("--kb-visible-height", "544px");
          else root.style.removeProperty("--kb-visible-height");
          window.dispatchEvent(new Event("resize"));
        }, mode);
        await expect.poll(async () => {
          const bounds = (await dock.boundingBox())!;
          return height - keyboardHeight - bounds.y - bounds.height;
        }).toBeGreaterThanOrEqual(6);
        await expect.poll(async () => {
          const bounds = (await dock.boundingBox())!;
          return height - keyboardHeight - bounds.y - bounds.height;
        }).toBeLessThanOrEqual(10);
        await expect(page.locator("[data-direct-message-composer-input]")).toHaveValue("A draft above the keyboard");
        await assertTranscriptClear();
      }
    }
  });
}

for (const width of [320, 1440]) {
  test(`Messages inbox Back returns to One at ${width}px`, ({ page }) => proveMessagesInboxBack(page, mount, width));
}
for (const width of [393, 1440]) {
  test(`Back closes message search before returning from a People thread at ${width}px`, ({ page }) => proveMessagesBackLayers(page, mount, width));
}

test.describe("engine-level phone message holds", () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const lane of ["People", "Circles"] as const) {
    test(`trusted touch opens ${lane} message actions and Reply survives release`, async ({ page, browserName }) => {
      test.skip(browserName !== "chromium", "CDP trusted-contact diagnostic; existing WebKit message tests remain enabled.");
      await page.setViewportSize({ width: 393, height: 844 });
      const errors = await mount(page, false, false, lane === "Circles", "idle", { workspace: lane === "Circles" });
      if (lane === "Circles") {
        await page.getByRole("tab", { name: "Circles 3" }).click();
        await page.getByRole("button", { name: /Weekend friends/ }).click();
      }
      const text = lane === "People"
        ? page.getByText("Let’s meet tomorrow. I’ll share the details here 😊", { exact: true })
        : page.getByText("Hey everyone! Great to have us all here.", { exact: true });
      await text.scrollIntoViewIfNeeded();
      await text.tap({ trial: true });
      const bubble = text.locator('xpath=ancestor::*[@data-chat-bubble][1]');
      await expect(bubble).toHaveCSS("user-select", "none");
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => {
          (window as unknown as { copiedMessageText: string }).copiedMessageText = value;
        } } });
      });
      await text.evaluate(node => {
        node.addEventListener("pointerdown", event => {
          (node as HTMLElement).dataset.testTrustedTouch = String(event.isTrusted && (event as PointerEvent).pointerType === "touch");
        }, { once: true });
      });
      const bounds = (await text.boundingBox())!;
      const client = await page.context().newCDPSession(page);
      let touching = false;
      try {
        await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + Math.min(10, bounds.height / 2), id: 1 }] });
        touching = true;
        await expect(text).toHaveAttribute("data-test-trusted-touch", "true");
        const menu = page.getByRole("menu");
        await expect(menu).toBeVisible();
        expect(await page.evaluate(() => window.getSelection()?.isCollapsed ?? true)).toBe(true);
        await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        touching = false;
        await expect(menu).toBeVisible();
        const expectedText = await text.textContent();
        await menu.getByRole("menuitem", { name: "Copy text", exact: true }).tap();
        await expect.poll(() => page.evaluate(() => (window as unknown as { copiedMessageText: string }).copiedMessageText)).toBe(expectedText);
        await expect(menu).toHaveCount(0);
        await text.tap({ trial: true });
        const again = (await text.boundingBox())!;
        await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: again.x + again.width / 2, y: again.y + Math.min(10, again.height / 2), id: 1 }] });
        touching = true;
        await expect(menu).toBeVisible();
        await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        touching = false;
        await menu.getByRole("menuitem", { name: "Reply", exact: true }).tap();
        const cancel = page.getByRole("button", { name: "Cancel reply", exact: true });
        await expect(cancel).toBeVisible();
        await cancel.tap();
        await text.tap();
        await expect(menu).toHaveCount(0);
        expect(errors).toEqual([]);
      } finally {
        if (touching) await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }).catch(() => undefined);
        await client.detach().catch(error => { if (!page.isClosed()) throw error; });
      }
    });
  }
});

test.describe("touch emoji sending", () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const width of [320, 336, 337, 393, 449, 464, 465, 768, 1440]) {
    test(`emoji picker keeps categories and grid aligned above the composer at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
      if (width === 320) await page.addInitScript((values) => {
        localStorage.setItem("hushh.direct-messages.recent-emojis", JSON.stringify(values));
      }, emojiCatalogue.categories[0]!.entries.slice(0, 10).map((entry) => entry[0]!));
      const errors = await mount(page, width === 393);
      const composer = page.getByRole("textbox", { name: "Message Maya Rao" });
      await page.getByRole("button", { name: "Choose emoji", exact: true }).tap();
      const picker = page.getByRole("dialog", { name: "Emoji picker", exact: true });
      await expect(picker).toBeVisible();
      if (width === 320) await expect(picker.getByRole("region", { name: "Recently used emoji" }).getByRole("button")).toHaveCount(10);
      await expect.poll(() => picker.evaluate((element) => parseFloat(element.parentElement!.style.getPropertyValue("--radix-popper-anchor-width")))).toBeGreaterThan(0);
      // Opening the picker must not focus Search and raise a phone keyboard
      // before the person's first emoji tap. Search is an explicit choice.
      await expect.soft(picker).toBeFocused();
      await picker.getByRole("tab").first().click({ trial: true });
      const geometry = await picker.evaluate((element) => {
        const tabs = element.querySelector('[role="tablist"]')!;
        const grid = element.querySelector('[role="tabpanel"]')!;
        const rect = (node: Element) => {
          const box = node.getBoundingClientRect();
          return { x: box.x, y: box.y, width: box.width, height: box.height };
        };
        const choices = [...grid.querySelectorAll("button")].slice(0, 9);
        const firstY = choices[0]!.getBoundingClientRect().y;
        const columns = choices.filter((choice) => Math.abs(choice.getBoundingClientRect().y - firstY) < 1);
        return {
          horizontalOverflow: tabs.scrollWidth - tabs.clientWidth,
          tabs: [...tabs.querySelectorAll("button")].map(rect),
          columns: columns.map(rect),
          targets: [...tabs.querySelectorAll("button"), ...choices].map((button) => {
            const box = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
          }),
        };
      });
      expect.soft(geometry.horizontalOverflow).toBeLessThanOrEqual(1);
      expect(geometry.tabs).toHaveLength(9);
      for (const column of geometry.columns) {
        expect.soft(column.width).toBeGreaterThanOrEqual(44);
        expect.soft(column.height).toBeGreaterThanOrEqual(44);
      }
      for (const [index, tab] of geometry.tabs.entries()) {
        expect.soft(tab.width).toBeGreaterThanOrEqual(44);
        expect.soft(tab.height).toBeGreaterThanOrEqual(44);
        const column = geometry.columns[index % geometry.columns.length]!;
        expect.soft(Math.abs(tab.x + tab.width / 2 - column.x - column.width / 2)).toBeLessThanOrEqual(1);
      }
      expect.soft(geometry.targets.every(Boolean), "all categories and initial emoji choices can receive a real tap").toBe(true);
      const box = (await picker.boundingBox())!;
      expect(box.width, "picker width fits desktop or mobile cap").toBeLessThanOrEqual(width <= 464 ? 352 : 456);
      expect(box.height, "picker height fits single-scroll cap").toBeLessThanOrEqual(416);
      if (width === 320) {
        const recent = picker.getByRole("region", { name: "Recently used emoji" }).getByRole("button").last();
        await recent.focus();
        await expect(recent).toBeInViewport();
      }
      const form = (await page.locator("form").filter({ has: composer }).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(form.y);
      await picker.getByRole("searchbox").tap();
      await expect(picker.getByRole("searchbox")).toBeFocused();
      const categories = picker.getByRole("tablist", { name: "Emoji categories" });
      await categories.getByRole("tab").first().focus();
      await expect(categories.getByRole("tab").first()).toBeFocused();
      await page.keyboard.press("End");
      await expect(categories.getByRole("tab", { name: "Flags", exact: true })).toBeFocused();
      await expect(picker.getByRole("tabpanel", { name: "Flags", exact: true })).toBeVisible();
      await page.keyboard.press("Home");
      await expect(categories.getByRole("tab").first()).toHaveAttribute("aria-selected", "true");
      await page.screenshot({ path: test.info().outputPath(`emoji-picker-${width}.png`), animations: "disabled" });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Choose emoji", exact: true })).toBeFocused();
      expect(errors).toEqual([]);
    });
  }
  for (const category of emojiCatalogue.categories) {
    test(`emoji picker inserts the first and last ${category.label} choices exactly once`, async ({ page }) => {
      await page.setViewportSize({ width: 393, height: 844 });
      const errors = await mount(page);
      const composer = page.getByRole("textbox", { name: "Message Maya Rao" });
      const trigger = page.getByRole("button", { name: "Choose emoji", exact: true });
      const first = category.entries[0]![0]!;
      const last = category.entries.at(-1)![0]!;
      await composer.fill("Keep this");
      // Exercise insertion into an existing draft, rather than only appending.
      await composer.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(0, 4));
      await trigger.tap();
      const picker = page.getByRole("dialog", { name: "Emoji picker", exact: true });
      await picker.getByRole("tab", { name: category.label, exact: true }).tap();
      let grid = picker.getByRole("tabpanel", { name: category.label, exact: true });
      await expect(grid.getByRole("button").first()).toHaveAccessibleName(`Use ${first}`);
      await grid.getByRole("button").first().tap();
      await expect(composer).toHaveValue(`${first} this`);
      await expect(composer).toBeFocused();
      await trigger.tap();
      await picker.getByRole("region", { name: "Recently used emoji" }).getByRole("button").first().tap();
      await expect(composer).toHaveValue(`${first}${first} this`);
      await trigger.tap();
      grid = picker.getByRole("tabpanel", { name: category.label, exact: true });
      // Reach the true final entry, including categories longer than one batch.
      const finalChoice = grid.getByRole("button", { name: `Use ${last}`, exact: true });
      for (let batch = 0; batch < Math.ceil(category.entries.length / 128) && !await finalChoice.count(); batch += 1) {
        const previous = await grid.getByRole("button").count();
        await grid.evaluate((element) => { element.scrollTop = element.scrollHeight; });
        await expect.poll(() => grid.getByRole("button").count()).toBeGreaterThan(previous);
      }
      await expect(composer).toHaveValue(`${first}${first} this`);
      await finalChoice.tap();
      await expect(composer).toHaveValue(`${first}${first}${last} this`);
      await expect(composer).toBeFocused();
      await expect(picker).toHaveCount(0);
      expect(await page.evaluate(() => (window as any).directChatFixture.sends)).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
  test("New chat sends the first recent and grid emojis as separate messages", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("hushh.direct-messages.recent-emojis", JSON.stringify(["😊", "👋", "😀"])));
    await page.setViewportSize({ width: 393, height: 844 });
    await mount(page, false, false, true);
    await page.evaluate(() => (window as any).directChatAuthFixture.useNativeSession());
    await page.getByRole("button", { name: "New chat", exact: true }).first().click();
    const picker = page.getByRole("dialog", { name: "New chat" });
    await expect(picker).toHaveAttribute("aria-modal", "true");
    await picker.getByRole("searchbox", { name: "Search connections" }).fill("Leah");
    await picker.getByRole("button", { name: "Message Leah Roy" }).click();
    await expect(picker).toHaveCount(0);
    const composer = page.getByRole("textbox", { name: "Message Leah Roy" });
    await expect(composer).toBeEnabled();
    await expect(page.getByRole("heading", { name: "Leah Roy", exact: true })).toBeVisible();
    await expect(page.getByText("Start the conversation with Leah Roy.", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Conversation", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Choose emoji", exact: true }).locator("svg")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("connected-person-new-chat.png"), animations: "disabled" });
    const selections = [
      { emoji: "😊", source: "recent" }, { emoji: "😊", source: "recent" },
      { emoji: "😀", source: "grid" }, { emoji: "🐱", source: "search" },
    ];
    for (const [index, { emoji, source }] of selections.entries()) {
      await page.getByRole("button", { name: "Choose emoji", exact: true }).tap();
      if (source === "search") await page.getByPlaceholder("Search emoji").fill("cat");
      const choices = page.getByRole("button", { name: `Use ${emoji}`, exact: true });
      if (source === "recent") {
        const firstRecent = page.getByRole("region", { name: "Recently used emoji" }).getByRole("button").first();
        await expect(firstRecent).toHaveAccessibleName(`Use ${emoji}`);
        await firstRecent.tap();
      } else await choices.last().tap();
      await expect(composer).toHaveValue(emoji);
      await expect(page.getByLabel("Emoji picker", { exact: true })).toHaveCount(0);
      await expect(composer).toBeFocused();
      await page.getByRole("button", { name: "Send message", exact: true }).tap();
      await expect(transcript(page).getByText(emoji, { exact: true }).last()).toBeVisible();
      await expect(composer).toBeEmpty();
      await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.sends.length)).toBe(index + 1);
      const sends = await page.evaluate(() => (window as any).directChatFixture.sends);
      expect(sends[index].content).toBe(emoji);
    }
    const trigger = page.getByRole("button", { name: "Choose emoji", exact: true });
    await trigger.tap();
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("Emoji picker", { exact: true })).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(composer).toBeEmpty();
  });
});

test("a selected connected person opens their existing thread instead of an empty draft", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 844 });
  const errors = await mount(page, false, false, true);
  await page.getByRole("button", { name: "New chat", exact: true }).first().click();
  const picker = page.getByRole("dialog", { name: "New chat" });
  await picker.getByRole("searchbox", { name: "Search connections" }).fill("Maya");
  await picker.getByRole("button", { name: "Message Maya Rao", exact: true }).click();

  await expect(page.getByRole("heading", { name: "Maya Rao", exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message Maya Rao", exact: true })).toBeEnabled();
  await expect(page.locator('[data-chat-message="maya-79"]')).toBeVisible();
  await expect(transcript(page).getByText("Let’s meet tomorrow. I’ll share the details here 😊", { exact: true })).toBeVisible();
  await expect(page.getByText(/Start the conversation with/)).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).directChatFixture.routeRequests.at(-1))).toEqual({ personRef: "person-maya" });
  expect(await page.evaluate(() => (window as any).directChatFixture.sends)).toHaveLength(0);
  expect(errors).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("connected-person-existing-chat.png"), animations: "disabled" });
});

test("system Back closes the New chat picker before leaving the inbox", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 844 });
  await mount(page, false, false, true);
  for (const width of [393, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole("button", { name: "New chat", exact: true }).first().click();
    await expect(page.getByRole("dialog", { name: "New chat" })).toBeVisible();
    expect(await page.evaluate(() => (window as any).directChatUnwindBack())).toBe(true);
    await expect(page.getByRole("dialog", { name: "New chat" })).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).directChatUnwindBack())).toBe(false);
  }
});

test("inbox search keyboard keeps a completed command visible and dismissible", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 844 });
  const errors = await mount(page, false, false, true, "result");
  await page.evaluate(() => {
    document.documentElement.classList.add("kb-open", "native-keyboard-inset");
    document.documentElement.style.setProperty("--kb-height", "300px");
  });
  const result = page.getByRole("region", { name: "Location command" });
  await expect(page.locator('[role="region"][aria-label="Location command"]')).toHaveCount(1);
  await expect(result).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeHidden();
  const dismiss = page.getByRole("button", { name: "Dismiss result" });
  await expect.poll(async () => (await dismiss.boundingBox())!.y + (await dismiss.boundingBox())!.height).toBeLessThanOrEqual(544);
  const inbox = page.getByRole("complementary", { name: "Conversations" });
  const dock = page.locator("[data-bottom-shell-agent-slot]");
  await expect.poll(async () => {
    const bounds = (await inbox.boundingBox())!;
    return (await dock.boundingBox())!.y - bounds.y - bounds.height;
  }).toBeGreaterThanOrEqual(0);
  await dismiss.click();
  await expect(result).toHaveCount(0);
  await page.evaluate(() => {
    document.documentElement.classList.remove("kb-open", "native-keyboard-inset");
    document.documentElement.style.removeProperty("--kb-height");
  });
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeHidden();
  await expect(page.locator("[data-bottom-shell-navigation-slot]")).toBeVisible();
  expect(errors).toEqual([]);
});
test("Messages fills the viewport when global shell styles load last", async ({ page }) => {
  await page.setViewportSize({ width: 2560, height: 1440 });
  await mount(page, false, false, true);
  // Production may load the shared shell rule after the route's CSS module.
  await page.addStyleTag({ content: '.app-page-shell[data-app-shell-width="expanded"] { max-width: 96rem; }' });
  const canvas = page.locator('[data-direct-message-page]');
  const expectFullWidth = async () => {
    const box = (await canvas.boundingBox())!;
    expect(Math.abs(box.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.width - 2560)).toBeLessThanOrEqual(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  };
  await expectFullWidth();
  await page.getByRole("button", { name: /^Maya Rao/ }).click();
  await expect(page.getByRole("textbox", { name: "Message Maya Rao" })).toBeVisible();
  await expectFullWidth();
  await page.getByRole("tab", { name: "Circles 3" }).click();
  await expect(page.locator('[data-circle-messages-pane]')).toBeVisible();
  await expectFullWidth();
  // Changing the effective viewport models browser zoom without a reload.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('[data-circle-messages-pane]')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 2560, height: 1440 });
  await expectFullWidth();
});

for (const [width, height] of [[320, 568], [393, 844], [430, 932], [767, 852], [768, 500], [768, 852], [959, 852], [960, 852], [1024, 499], [1024, 500], [1024, 768], [1100, 500], [1440, 1000], [1920, 1080], [2560, 1440], [844, 390]]) {
  test(`keeps chat navigation and keyboard controls reachable at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width: width!, height: height! });
    const errors = await mount(page, width === 430);
    const mine = page.locator('article[data-message-role="user"] [class*="messageBubble_"]').first();
    await expect(mine).toHaveCSS("font-size", width! <= 767 ? "16px" : "14px");
    await expect(mine).toHaveCSS("line-height", width! <= 767 ? "24px" : "21px");
    await expect(mine).toHaveCSS("font-weight", "400");
    await expect(mine).toHaveCSS("border-top-left-radius", "18px");
    const splitPadding = width! >= 768 && (height! >= 500 || width! >= 1024) ? "24px" : "16px";
    const scrollStyle = await transcript(page).evaluate(node => ({ left: getComputedStyle(node).paddingLeft, right: getComputedStyle(node).paddingRight }));
    expect(scrollStyle).toEqual({ left: splitPadding, right: splitPadding });
    // Date tint belongs to the compact label, never the full conversation row.
    const date = page.locator('[class*="messageDateMarker"]').first();
    await expect(date).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const dateRow = (await date.boundingBox())!;
    const datePill = (await date.locator("time").boundingBox())!;
    expect(datePill.width).toBeLessThan(dateRow.width);
    expect(Math.abs(datePill.x + datePill.width / 2 - dateRow.x - dateRow.width / 2)).toBeLessThanOrEqual(1);
    // A reading-position control stays centered within the active conversation.
    await transcript(page).evaluate(node => { node.scrollTop = Math.max(0, node.scrollTop - 300); });
    const latest = page.getByRole("button", { name: "Go to latest messages", exact: true });
    await expect(latest).toBeVisible();
    const latestBox = (await latest.boundingBox())!;
    const threadBox = (await page.locator('[data-direct-message-page] > section').boundingBox())!;
    expect(latestBox.x).toBeGreaterThanOrEqual(threadBox.x);
    expect(latestBox.x + latestBox.width).toBeLessThanOrEqual(threadBox.x + threadBox.width);
    expect(threadBox.x + threadBox.width - (latestBox.x + latestBox.width)).toBeLessThanOrEqual(24);
    expect(latestBox.height).toBeGreaterThanOrEqual(44);
    await latest.click();
    await expect(latest).toBeHidden();
    const layout = await page.evaluate(() => {
      const root = document.querySelector('[data-app-scroll-root="true"]')!;
      const canvas = document.querySelector('[data-direct-message-page]')!;
      const threadHeader = canvas.querySelector(':scope > section > header')!;
      const aside = canvas.querySelector('aside[aria-label="Conversations"]');
      const frame = (node: Element) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return { x, y, width, height };
      };
      const style = getComputedStyle(root);
      return { canvas: frame(canvas), threadHeader: frame(threadHeader), aside: aside ? frame(aside) : null,
        top: root.getBoundingClientRect().top + parseFloat(style.paddingTop),
        availableHeight: innerHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) };
    });
    expect(Math.abs(layout.canvas.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(layout.canvas.width - width!)).toBeLessThanOrEqual(2);
    expect(Math.abs(layout.canvas.y - layout.top)).toBeLessThanOrEqual(2);
    expect(layout.canvas.height).toBeGreaterThanOrEqual(layout.availableHeight - 2);
    expect(Math.abs(layout.threadHeader.y - layout.canvas.y)).toBeLessThanOrEqual(1);
    const split = width! >= 768 && (height! >= 500 || width! >= 1024);
    if (split) {
      expect(layout.aside).not.toBeNull();
      expect(Math.abs(layout.aside!.x - layout.canvas.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(layout.aside!.width - (width! < 1024 ? Math.max(width! * 0.3, 272) : width! * 0.3))).toBeLessThanOrEqual(1);
      const inboxHeader = page.getByRole("complementary", { name: "Conversations" }).locator("header");
      const inboxHeaderBox = (await inboxHeader.boundingBox())!;
      expect(Math.abs(inboxHeaderBox.y + inboxHeaderBox.height - layout.threadHeader.y - layout.threadHeader.height)).toBeLessThanOrEqual(1);
      const heading = (await inboxHeader.getByRole("heading", { name: "Messages" }).boundingBox())!;
      const actions = (await inboxHeader.locator('[class*="inboxHeaderActions"]').boundingBox())!;
      expect(heading.x + heading.width + 4).toBeLessThanOrEqual(actions.x);
      expect(layout.aside!.y + layout.aside!.height).toBeLessThanOrEqual((await page.locator('[data-bottom-shell-motion-stack]').boundingBox())!.y + 1);
      const overflow = await page.locator('[data-app-scroll-root]').evaluate(node => node.scrollHeight - node.clientHeight);
      expect(overflow, "The desktop workspace must not scroll beneath the fixed dock").toBeLessThanOrEqual(1);
      const thread = (await page.locator('[data-direct-message-page] > section').boundingBox())!;
      const header = (await page.locator('[class*="threadHeaderContent"]').boundingBox())!;
      const row = (await page.locator('[data-chat-message]').last().boundingBox())!;
      const dock = (await page.locator('[data-bottom-shell-motion-stack]').boundingBox())!;
      expect(Math.abs(thread.x - layout.aside!.x - layout.aside!.width)).toBeLessThanOrEqual(1);
      expect(header.x).toBe(thread.x);
      expect(header.width).toBe(thread.width);
      const expectedRowOffset = Math.max(24, (thread.width - 896) / 2);
      expect(Math.abs(row.x - thread.x - expectedRowOffset)).toBeLessThanOrEqual(1);
      await expectSharedDockFrame(page);
      const navigation = (await page.locator('[data-bottom-shell-navigation-slot]').boundingBox())!;
      expect(navigation.x).toBe(dock.x);
      expect(navigation.width).toBe(dock.width);
    }
    if (width! < 768) {
      await fixture(page, "fixture.remoteChange('maya-79', 'A long outgoing message with details. '.repeat(5)); fixture.remoteChange('maya-78', 'A long incoming message with details. '.repeat(5))");
      for (const id of ["maya-79", "maya-78"]) {
        const row = page.locator(`[data-chat-message="${id}"]`);
        await expect(row).toContainText("with details.");
        await row.hover();
        for (const label of ["React to message", "Message options"]) {
          const box = (await row.getByRole("button", { name: label }).boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width!);
        }
      }
    }
    await page.screenshot({ path: test.info().outputPath(`direct-chat-${width}.png`), animations: "disabled" });
    await page.locator("[data-direct-message-composer-input]").fill("A multiline draft\n".repeat(40));
    const inset = height! < 500 ? 140 : 300;
    await page.evaluate((value) => { document.documentElement.classList.add("kb-open", "native-keyboard-inset"); document.documentElement.style.setProperty("--kb-height", `${value}px`); }, inset);
    const editor = page.locator("[data-direct-message-composer-input]");
    const send = page.getByRole("button", { name: "Send message" });
    await expect.poll(async () => (await send.boundingBox())!.y + (await send.boundingBox())!.height).toBeLessThanOrEqual(height! - inset + 1);
    await expect.poll(() => page.evaluate(() => {
      const transcript = document.querySelector('[data-testid="direct-message-list"]')!;
      const dock = document.querySelector('[data-bottom-shell-agent-slot] > [data-agent-bar-shell]')!;
      return transcript.getBoundingClientRect().bottom - dock.getBoundingClientRect().top;
    })).toBeLessThanOrEqual(1);
    const geometry = await editor.boundingBox(); const target = await send.boundingBox();
    expect(Math.round(geometry!.height * 100) / 100).toBeGreaterThanOrEqual(44); expect(Math.round(target!.width * 100) / 100).toBeGreaterThanOrEqual(44); expect(Math.round(target!.height * 100) / 100).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width! + 1);
    if (!split) {
      const workspace = (await page.locator('[data-direct-message-page]').boundingBox())!;
      const thread = (await page.locator('[data-direct-message-page] > section').boundingBox())!;
      expect(Math.abs(thread.width - workspace.width)).toBeLessThanOrEqual(1);
    }
    if (split) await expect(page.getByRole("complementary", { name: "Conversations" })).toBeVisible();
    else { await page.getByRole("button", { name: "Back to messages" }).click(); await expect(page.getByRole("complementary", { name: "Conversations" })).toBeVisible(); }
    expect(errors).toEqual([]);
  });
}
test("preserves history during pagination and incoming events, but follows your send", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); await mount(page);
  await transcript(page).evaluate((node) => { node.scrollTop = 0; });
  const anchor = page.locator('[data-chat-message="maya-20"]');
  const before = (await anchor.boundingBox())!.y;
  await page.getByRole("button", { name: "Load older messages" }).click();
  await expect(page.locator('[data-chat-message="maya-0"]')).toHaveCount(1);
  expect(Math.abs((await anchor.boundingBox())!.y - before)).toBeLessThan(3);
  const scroll = await transcript(page).evaluate((node) => node.scrollTop);
  await fixture(page, "fixture.incoming()"); await expect(page.getByText("New message 81", { exact: true }).last()).toHaveCount(1);
  expect(Math.abs(await transcript(page).evaluate((node) => node.scrollTop) - scroll)).toBeLessThan(3);
  await page.locator("[data-direct-message-composer-input]").fill("My reply while reading history"); await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator("[data-direct-message-composer-input]")).toHaveValue("");
  await expect.poll(() => transcript(page).evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(8);
  await expect(page.locator('[data-chat-message="maya-0"]')).toHaveCount(1);
});

test("quoted history navigation preserves live updates while an older page is pending", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 844 }); const errors = await mount(page);
  await fixture(page, "fixture.quoteOldest()");
  const quote = page.getByRole("button", { name: "Go to original message from Maya Rao" });
  await expect(quote).toBeVisible();
  await fixture(page, "fixture.holdOlder()"); await quote.click();
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.olderPending())).toBe(true);
  await fixture(page, "fixture.incoming(); fixture.remoteChange('maya-79', 'Live edit during quote navigation')");
  await expect(page.locator('[data-chat-message="maya-79"]')).toContainText("Live edit during quote navigation");
  await fixture(page, "fixture.releaseOlder()");
  await expect(page.locator('[data-chat-message="maya-0"] [data-chat-bubble]')).toBeFocused();
  await expect(page.locator('[data-chat-message="maya-incoming-80"]')).toHaveCount(1);
  await expect(page.locator('[data-chat-message="maya-79"]')).toContainText("Live edit during quote navigation");
  expect(errors).toEqual([]);
});

for (const width of [320, 768]) for (const caption of [false, true]) test(`file and voice bubbles stay usable with native tap targets at ${width}px${caption ? " with captions" : ""}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 852 }); const errors = await mount(page);
  await fixture(page, caption ? 'fixture.addFiles("Notes shared with the attachment")' : "fixture.addFiles()");
  const file = page.locator('[data-chat-message="fixture-file"]');
  const voice = page.locator('[data-chat-message="fixture-audio"]');
  await expect(file).toContainText("Chat_Spec_v2.pdf"); await expect(file).toContainText("PDF");
  await expect(voice).toContainText("0:04");
  for (const message of [file, voice]) {
    const metadata = message.locator('[class*="messageBubbleMeta"]');
    await expect(metadata).toHaveCSS("display", "flex");
    await expect(metadata).toHaveCSS("justify-content", "flex-end");
    await expect(metadata).toHaveCSS("margin-inline-start", "0px");
    const time = (await metadata.locator("time").boundingBox())!;
    const bubble = (await message.locator("[data-chat-bubble]").boundingBox())!;
    expect(time.x).toBeGreaterThan(bubble.x + bubble.width / 2);
    expect(time.y + time.height).toBeLessThanOrEqual(bubble.y + bubble.height);
  }
  await expect(voice.getByLabel("Delivered", { exact: true })).toBeVisible();
  for (const button of [file.getByRole("button", { name: "Download Chat_Spec_v2.pdf" }), voice.getByRole("button", { name: "Play voice message" })]) {
    const box = (await button.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44); expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
  await voice.getByRole("button", { name: "Play voice message" }).click();
  await expect(voice.getByRole("button", { name: "Pause voice message" })).toBeVisible();
  await voice.getByRole("button", { name: "Pause voice message" }).click();
  await expect(voice.getByRole("button", { name: "Play voice message" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
  await page.screenshot({ path: test.info().outputPath(`file-voice-${width}.png`), animations: "disabled" });
  expect(errors).toEqual([]);
});
test("individual chats send, play, reload and reply to video attachments", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 393, height: 844 });
  const errors = await mount(page, false, false, false, "idle", { preview: true });
  // A 64x48 H.264 clip recorded from a solid-color canvas, with no personal media.
  const clip = Buffer.from("AAAAJGZ0eXBpc29tAAACAGlzb21pc282aXNvMmF2YzFtcDQxAAACym1vb3YAAAB4bXZoZAEAAAAAAAAA5wPtqAAAAADnA+2oAAAD6AAAAAAAAAbNAAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAIidHJhawAAAGh0a2hkAQAAAwAAAADnA+2oAAAAAOcD7agAAAABAAAAAAAAAAAAAAbNAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAABAAAAAMAAAAAABsm1kaWEAAAAsbWRoZAEAAAAAAAAA5wPtqAAAAADnA+2oAAB1MAAAAAAAAAbNVcQAAAAAAC1oZGxyAAAAAAAAAAB2aWRlAAAAAAAAAAAAAAAAVmlkZW9IYW5kbGVyAAAAAVFtaW5mAAAAFHZtaGQAAAABAAAAAAAAAAAAAAAlZGluZgAAAB1kcmVmAAAAAAAAAAEAAAANdXJsIAAAAAEAAAABEHN0YmwAAAAQc3RzYwAAAAAAAAAAAAAAEHN0dHMAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAMRzdHNkAAAAAAAAAAEAAAC0YXZjMQAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAABAADAASAAAAEgAAAAAAAAAAQtBVkMxIENvZGluZwAAAAAAAAAAAAAAAAAAAAAAAAAAABj//wAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAAAAAAAAAAAAACdhdmNDAULACv/hABBnQsAKjGhHJqDAwMDwiEagAQAEaM48gAAAABNjb2xybmNseAAGAAYABgAAAAAobXZleAAAACB0cmV4AAAAAAAAAAEAAAABAAAAAAAAAAAAAAAAAAAA6G1vb2YAAAAQbWZoZAAAAAAAAAABAAAA0HRyYWYAAAAUdGZoZAACACAAAAABAQEAAAAAABR0ZmR0AQAAAAAAAAAAAAAAAAAAoHRydW4BAAMFAAAAEQAAAPACAAAAAAANCQAAACEAAArTAAAAKAAADMMAAAAmAAALCgAAACYAAAr6AAAAJQAADO8AAAAlAAAK/wAAACMAAAzLAAAAJQAACxwAAAAjAAALAgAAACUAAAzEAAAAIwAACyYAAAAlAAAK7gAAACMAAAzjAAAAJQAACscAAAAjAAANBwAAACUAAAPnAAAAIwAAAnJtZGF0AAAAHWW4AAQEP//+CKL8cAA5HAAMyYuTk6xdddddddeAAAAAJGHgAH5AQ83//wRRR8cAAQDI4AAgC4neJ8T55Hn8/n88mfz+fwAAACJh4AC+QGPN//8EVeOAAUjgAE8Ti8T4nz4vP5/P55M/n8/gAAAAImHgAP5Aa83//wRRXxwABAAjgAG8T4nxPnrP5/P55M/n8/gAAAAhYeABPkBzzf//BFXjgAEo4ABHE6xPifPSz+fz+es/n8/gAAAAIWHgAX5Ae83//wRX44AByOAAXxOK4nxPnp5/P5/P5/P5/AAAAB9h4AG+QCDzf//BFXjgAEI4ADifE+J8/n8/n8/n8/n8AAAAIWHgAf5AIPN//8EV+OAAajgAFcTvE+J8+8/n8/n8/n8/gAAAAB9h4AI+QCDzf//BFXjgAEI4ADifE+J8/n8/n8/n8/n8AAAAIWHgAn5AIPN//8EV+OAAajgAFcTvE+J8+8/n8/n8/n8/gAAAAB9h4AK+QCDzf//BFXjgAEI4ADifE+J8/n8/n8/n8/n8AAAAIWHgAv5AIPN//8EV+OAAajgAFcTvE+J8+8/n8/n8/n8/gAAAAB9h4AM+QCDzf//BFXjgAEI4ADifE+J8/n8/n8/n8/n8AAAAIWHgA35AIPN//8EV+OAAajgAFcTvE+J8+8/n8/n8/n8/gAAAAB9h4AO+QCDzf//BFXjgAEI4ADifE+J8/n8/n8/n8/n8AAAAIWHgA/5AIPN//8EV+OAAajgAFcTvE+J8+8/n8/n8/n8/gAAAAB9h4AQ+QCDzf//BFXjgAEI4ADifE+J8/n8/n8/n8/n8AAAAaG1vb2YAAAAQbWZoZAAAAAAAAAACAAAAUHRyYWYAAAAUdGZoZAACACAAAAABAQEAAAAAABR0ZmR0AQAAAAAAAAAAAMgyAAAAIHRydW4BAAMFAAAAAQAAAHACAAAAAAAD5wAAACQAAAAsbWRhdAAAACBluAAGE///4IooA+OAAIFUcAAQHZMVk5OsVrrrrrrrwAAAAGhtZnJhAAAAUHRmcmEBAAAAAAAAAQAAAD8AAAACAAAAAAAAAAAAAAAAAAAC7gAAAAEAAAABAAAAAQAAAAAAAMgyAAAAAAAABkgAAAABAAAAAQAAAAEAAAAQbWZybwAAAAAAAABo", "base64");
  await page.getByRole("button", { name: "Add attachment", exact: true }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByTestId("message-attach-sheet").getByRole("button", { name: "Video", exact: true }).click();
  await (await chooser).setFiles({ name: "Shared clip.mp4", mimeType: "video/mp4", buffer: clip });
  await expect(page.getByLabel("Selected attachment")).toContainText("Shared clip.mp4");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const sent = page.locator("[data-chat-message]").filter({ hasText: "Shared clip.mp4" });
  await expect(sent).toBeVisible();
  await expect(sent.getByRole("button", { name: "Download Shared clip.mp4", exact: true })).toBeEnabled();
  await expect(sent.locator("video")).toHaveCount(0);
  await sent.getByRole("button", { name: "Open video", exact: true }).click();
  const video = sent.getByLabel("Video: Shared clip.mp4", { exact: true });
  await expect(video).toBeVisible();
  await expect(video).toHaveJSProperty("controls", true);
  await expect(video).toHaveJSProperty("playsInline", true);
  if (browserName === "webkit" && process.platform === "win32") {
    // This WebKit build rejects the reference MP4 outside the app too.
    // Keep picker/player/reply/lifecycle proof; qualify codec playback separately.
    test.info().annotations.push({ type: "codec-limitation", description: "Windows WebKit rejects the reference MP4; actual playback is verified in Chromium." });
  } else {
    await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState)).toBeGreaterThanOrEqual(1);
    await video.evaluate(async (node: HTMLVideoElement) => { node.loop = true; await node.play(); });
    await expect(video).toHaveJSProperty("paused", false);
    await video.evaluate((node: HTMLVideoElement) => node.pause());
  }
  const firstUrl = await video.getAttribute("src");
  await sent.getByRole("button", { name: "Reload video", exact: true }).click();
  await expect.poll(() => video.getAttribute("src")).not.toBe(firstUrl);
  if (browserName !== "webkit" || process.platform !== "win32") {
    await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState)).toBeGreaterThanOrEqual(1);
    await video.evaluate(async (node: HTMLVideoElement) => { node.loop = true; await node.play(); });
    await expect(video).toHaveJSProperty("paused", false);
    await video.evaluate((node: HTMLVideoElement) => node.pause());
  }
  await page.screenshot({ path: test.info().outputPath("individual-chat-video.png"), animations: "disabled" });
  await holdMessage(page, sent);
  await page.getByRole("menuitem", { name: "Reply", exact: true }).click();
  await expect(page.locator('[class*="composerReplyPreview"]')).toContainText("Attachment");
  const replyEditor = page.getByRole("textbox", { name: "Message Maya Rao", exact: true });
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(replyEditor).toBeFocused();
  await replyEditor.fill("A reply to the video");
  await expect(replyEditor).toHaveValue("A reply to the video");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByText("A reply to the video", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Go to original message from you", exact: true })).toContainText("Attachment");
  await page.getByRole("button", { name: "Back to messages", exact: true }).click();
  await expect(page.locator("video")).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const scrollAway of [false, true]) test(`a delayed inline photo preserves ${scrollAway ? "the reader’s scrolled position" : "bottom alignment"}`, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 844 }); const errors = await mount(page);
  await fixture(page, "fixture.addPhoto()");
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.photoPending())).toBe(true);
  const list = transcript(page);
  if (scrollAway) {
    await list.evaluate(node => { node.scrollTop -= 350; });
    await expect(page.getByRole("button", { name: "Go to latest messages" })).toBeVisible();
  }
  const before = await list.evaluate(node => node.scrollTop);
  await list.evaluate(node => {
    const beforePhotoLoad = (event: Event) => {
      if (!(event.target instanceof HTMLImageElement) || event.target.alt !== "Photo") return;
      // Some browsers deliver an anchoring scroll after layout, before React's
      // image-load callback. Preserve that ordering deterministically.
      node.dispatchEvent(new Event("scroll"));
      node.removeEventListener("load", beforePhotoLoad, true);
    };
    node.addEventListener("load", beforePhotoLoad, true);
  });
  await fixture(page, "fixture.releasePhotos()");
  const image = page.getByRole("img", { name: "Photo", exact: true });
  await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(400);
  if (scrollAway) await expect.poll(() => list.evaluate(node => node.scrollTop)).toBe(before);
  else await expect.poll(() => list.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
});
test("retries a committed send with the same id and keeps older history available", async ({ page }) => {
  await mount(page); await fixture(page, "fixture.loseNextResponse()");
  await page.locator("[data-direct-message-composer-input]").fill("One message, even after a lost response"); await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  await expect(page.locator("[data-direct-message-composer-input]")).toHaveAttribute("readonly", "");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.locator("[data-direct-message-composer-input]")).toHaveValue("");
  const sends = await page.evaluate(() => (window as any).directChatFixture.sends);
  expect(sends).toHaveLength(2); expect(sends[0].clientMessageId).toBe(sends[1].clientMessageId);
  await expect(page.locator(`[data-chat-message="${sends[0].clientMessageId}"]`)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Load older messages" })).toHaveCount(1);
});
test("a late send cannot redirect another conversation or erase its draft", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); await mount(page); await fixture(page, "fixture.holdSend()");
  await page.locator("[data-direct-message-composer-input]").fill("Message for Maya"); await page.getByRole("button", { name: "Send message" }).click();
  await page.getByRole("button", { name: /^Arjun Mehta/ }).click();
  await expect(page.getByRole("textbox", { name: /Message Arjun/ })).toBeVisible();
  await page.locator("[data-direct-message-composer-input]").fill("Arjun’s separate draft");
  await fixture(page, "fixture.releaseSend()");
  await expect(page.locator("[data-direct-message-composer-input]")).toHaveValue("Arjun’s separate draft"); expect(page.url()).toBe("http://localhost/one/messages");
  expect(await page.evaluate(() => history.state.directMessageSelection.token)).toBe("dm1.arjun");
  await expect(page.locator('[data-chat-message]').filter({ hasText: "Message for Maya" })).toHaveCount(0);
});
registerMessagesPresentationCases({ mount, touchMessageActions, expectSharedDockFrame });

test.describe("compact message layout", () => {
  test.use({ timezoneId: "UTC", locale: "en-US" });
  for (const width of [393, 768, 1440]) test(`long received quotes keep actions clear and avoid extra boxes at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const actionSize = await touchMessageActions(page) ? 44 : 32;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mount(page, width === 1440);
    if (width >= 768) {
      await page.evaluate(() => document.documentElement.style.setProperty("--app-messages-sidebar-width", "360px"));
      const selected = page.getByRole("group", { name: "Maya Rao chat" }).locator('[class*="conversationRow"]');
      await page.mouse.move(0, 0);
      await expect(selected).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(selected).toHaveCSS("border-top-width", "0px");
      await expect(selected).toHaveCSS("box-shadow", /3px 0px 0px 0px inset$/);
    }
    const text = "A received message with a tagged original and enough words to fill a narrow conversation pane. ".repeat(4);
    await fixture(page, `fixture.remoteChange('maya-78', ${JSON.stringify(text)}); fixture.quoteOldest('maya-78')`);
    const row = page.locator('[data-chat-message="maya-78"]');
    const bubble = row.locator('[data-chat-bubble]');
    const quote = row.getByRole("button", { name: "Go to original message from Maya Rao" });
    await expect(bubble).toHaveCSS("background-color", width === 1440 ? "rgb(30, 33, 40)" : "rgb(242, 242, 247)");
    await expect(bubble).toHaveCSS("border-top-width", "0px");
    await expect(bubble).toHaveCSS("box-shadow", "none");
    await expect(quote).toBeVisible();
    await expect(quote).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(quote).toHaveCSS("border-top-width", "0px");
    await expect(quote).toHaveCSS("border-bottom-width", "0px");
    await expect(quote).toHaveCSS("box-shadow", "none");
    await bubble.scrollIntoViewIfNeeded();
    const stable = [bubble, bubble.locator("time"), quote];
    const before = await Promise.all(stable.map(node => node.boundingBox()));
    for (const label of ["React to message", "Message options"]) {
      const control = row.getByRole("button", { name: label, exact: true });
      await control.focus();
      expect(await Promise.all(stable.map(node => node.boundingBox()))).toEqual(before);
      const button = (await control.boundingBox())!;
      const time = (await bubble.locator("time").boundingBox())!;
      const list = (await transcript(page).boundingBox())!;
      expect(button.width).toBe(actionSize);
      expect(button.height).toBe(actionSize);
      expect(button.x).toBeGreaterThanOrEqual(list.x);
      expect(button.x + button.width).toBeLessThanOrEqual(list.x + list.width);
      expect(button.x + button.width <= time.x || button.x >= time.x + time.width || button.y + button.height <= time.y || button.y >= time.y + time.height,
        `${label} cannot hide the timestamp`).toBe(true);
      await control.press("Enter");
      await expect(page.getByRole(label === "Message options" ? "menu" : "dialog")).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await page.screenshot({ path: test.info().outputPath(`received-quote-${width}.png`), animations: "disabled" });
    await quote.focus();
    await quote.press("Enter");
    const original = page.locator('[data-chat-message="maya-0"]');
    await expect(original.locator('[data-chat-bubble]')).toBeFocused();
    await expect(original).not.toBeFocused();
    await expect(original.locator('[data-chat-bubble]')).toHaveCSS("outline-style", "solid");
  });
  for (const width of [768, 1440]) test(`Circle action circles stay outside messages and timestamps at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const actionSize = await touchMessageActions(page) ? 44 : 32;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mount(page, width === 1440, false, true);
    await page.evaluate(() => document.documentElement.style.setProperty("--app-messages-sidebar-width", "360px"));
    await page.getByRole("tab", { name: "Circles 3" }).click();
    await page.getByRole("button", { name: /Weekend friends/ }).click();
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("A short sent Circle message.");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(page.locator('[data-circle-chat-lane] [data-chat-message="message-45"] [data-message-role]')).toHaveAttribute("data-message-role", "user");
    await page.evaluate(() => (window as any).chatFixture.incoming("A long received Circle message with a stable timestamp. ".repeat(6), "fixture-owner"));
    const list = page.getByLabel("Circle messages", { exact: true });
    for (const id of ["message-45", "incoming-46"]) {
      const row = page.locator(`[data-circle-chat-lane] [data-chat-message="${id}"]`);
      const bubble = row.locator("[data-chat-bubble]");
      await bubble.scrollIntoViewIfNeeded();
      if (id === "incoming-46") await expect(bubble).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      const before = await bubble.boundingBox();
      for (const label of ["React to message", "Message options"]) {
        const control = row.getByRole("button", { name: label, exact: true });
        await control.focus();
        expect(await bubble.boundingBox()).toEqual(before);
        const target = (await control.boundingBox())!;
        const time = (await bubble.locator("time").boundingBox())!;
        const frame = (await list.boundingBox())!;
        expect(target.width).toBe(actionSize);
        expect(target.height).toBe(actionSize);
        expect(target.x).toBeGreaterThanOrEqual(frame.x);
        expect(target.x + target.width).toBeLessThanOrEqual(frame.x + frame.width);
        expect(target.x + target.width <= time.x || target.x >= time.x + time.width || target.y + target.height <= time.y || target.y >= time.y + time.height,
          `${label} cannot hide the Circle timestamp`).toBe(true);
        if (id === "message-45") expect(target.x + target.width).toBeLessThanOrEqual(before!.x);
        else expect(target.x).toBeGreaterThanOrEqual(before!.x + before!.width);
      }
    }
    await page.screenshot({ path: test.info().outputPath(`circle-action-clearance-${width}.png`), animations: "disabled" });
  });
  for (const width of [320, 393, 768, 1440]) test(`message timestamps share the text baseline at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const actionSize = await touchMessageActions(page) ? 44 : 32;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mount(page, width === 393);
    if (width === 320) await transcript(page).evaluate(element => {
      // Reproduce CI's 15px classic scrollbar gutter on overlay-scrollbar hosts.
      const gutter = element.getBoundingClientRect().width - element.clientWidth;
      if (gutter < 15) element.style.paddingRight = `${parseFloat(getComputedStyle(element).paddingRight) + 15 - gutter}px`;
    });
    await fixture(page, "fixture.remoteChange('maya-79', 'Hi 🙂'); fixture.remoteChange('maya-78', 'Hi 🙂')");
    for (const id of ["maya-79", "maya-78"]) {
      const row = page.locator(`[data-chat-message="${id}"]`);
      const bubble = row.locator('[data-chat-bubble]');
      await expect(bubble).toContainText("Hi 🙂");
      await page.mouse.move(0, 0);
      await page.locator("[data-direct-message-composer-input]").focus();
      const stable = [bubble, bubble.locator(":scope > p"), bubble.locator("time"), bubble.locator('[class*="messageBubbleMeta"]')];
      const before = await Promise.all(stable.map(node => node.boundingBox()));
      const options = row.getByRole("button", { name: "Message options" });
      for (const state of ["hover", "focus", "menu", "dismiss"] as const) {
        if (state === "hover") await row.hover();
        else if (state === "focus") await options.focus();
        else if (state === "menu") { await options.click(); await expect(page.getByRole("menu")).toBeVisible(); }
        else await page.keyboard.press("Escape");
        expect(await Promise.all(stable.map(node => node.boundingBox())), state).toEqual(before);
      }
      const geometry = await bubble.evaluate(element => {
        const text = element.querySelector(":scope > p")!.getBoundingClientRect();
        const time = element.querySelector("time")!.getBoundingClientRect();
        const bubble = element.getBoundingClientRect();
        const meta = element.querySelector('[class*="messageBubbleMeta"]')!.getBoundingClientRect();
        return { textTop: text.top, textBottom: text.bottom, timeTop: time.top, timeBottom: time.bottom, bubbleBottom: bubble.bottom, rightInset: bubble.right - meta.right, expectedInset: parseFloat(getComputedStyle(element).paddingRight), textGap: meta.left - text.right, timeSize: parseFloat(getComputedStyle(element.querySelector("time")!).fontSize) };
      });
      expect(geometry.timeTop, JSON.stringify(geometry)).toBeLessThan(geometry.textBottom);
      expect(geometry.timeTop, JSON.stringify(geometry)).toBeGreaterThanOrEqual(geometry.textTop);
      expect(geometry.timeBottom, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.textBottom);
      expect(Math.abs(geometry.textGap - 14)).toBeLessThanOrEqual(1);
      expect(geometry.timeBottom).toBeLessThanOrEqual(geometry.bubbleBottom);
      expect(Math.abs(geometry.rightInset - geometry.expectedInset), JSON.stringify(geometry)).toBeLessThanOrEqual(1);
      expect(geometry.timeSize).toBeLessThanOrEqual(12);
      for (const label of ["React to message", "Message options"]) {
        const button = row.getByRole("button", { name: label });
        const rect = (await button.boundingBox())!;
        expect(rect.width).toBe(actionSize);
        expect(rect.height).toBe(actionSize);
        expect(rect.x).toBeGreaterThanOrEqual(0);
        expect(rect.x + rect.width).toBeLessThanOrEqual(width);
        const time = (await bubble.locator("time").boundingBox())!;
        expect(rect.x + rect.width <= time.x || rect.x >= time.x + time.width || rect.y + rect.height <= time.y || rect.y >= time.y + time.height,
          `${label} must not cover the timestamp`).toBe(true);
        if (!(await touchMessageActions(page))) await button.hover();
        await expect(button).toHaveCSS("background-image", /14px.*15px/);
        await page.keyboard.press("Tab");
        await button.focus();
        await expect(button).toHaveCSS("outline-style", "solid");
        await expect(button).toHaveCSS("outline-width", "2px");
      }
    }
    await page.screenshot({ path: test.info().outputPath(`compact-message-controls-${width}.png`), animations: "disabled" });
  });
});
test("hidden encrypted selections survive browser history and refresh", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); await mount(page);
  await expect.poll(() => page.url()).toBe("http://localhost/one/messages");
  await page.getByRole("button", { name: /^Arjun Mehta/ }).click();
  await expect(page.getByRole("textbox", { name: /Message Arjun/ })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("textbox", { name: "Message Maya Rao" })).toBeVisible();
  expect(page.url()).toBe("http://localhost/one/messages");
  await page.goForward();
  await expect(page.getByRole("textbox", { name: /Message Arjun/ })).toBeVisible();
  expect(page.url()).toBe("http://localhost/one/messages");
  await page.reload(); await page.addScriptTag({ content: script });
  await expect(page.getByRole("textbox", { name: /Message Arjun/ })).toBeVisible();
  expect(page.url()).toBe("http://localhost/one/messages");
});
for (const width of [320, 1440]) {
  test(`whole chat deletion uses the ${width < 768 ? "phone hold" : "web menu"} and confirmation at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mount(page, false, false, true);
    const chat = page.getByRole("group", { name: "Maya Rao chat" });
    const row = chat.getByRole("button").first();
    const options = chat.getByRole("button", { name: "Chat options" });
    await chat.hover();
    const box = (await options.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(await chat.locator("button button").count()).toBe(0);
    if (width < 768) {
      // A moving touch is a scroll, while a stationary hold opens chat actions.
      await row.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, pointerId: 1, button: 0, clientX: 30, clientY: 50 });
      await row.dispatchEvent("pointermove", { pointerType: "touch", clientX: 55, clientY: 50 });
      await page.waitForTimeout(1050);
      await expect(page.getByRole("menu")).toHaveCount(0);
      await row.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, pointerId: 1, button: 0, clientX: 30, clientY: 50 });
      await expect(page.getByRole("menuitem", { name: "Delete chat" })).toBeVisible();
      await row.dispatchEvent("pointerup", { pointerType: "touch", button: 0 });
      await row.dispatchEvent("click", { detail: 1 });
      await expect(page.getByRole("searchbox", { name: "Search conversations" })).toBeVisible();
    } else {
      await options.click();
    }
    await page.getByRole("menuitem", { name: "Delete chat" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toHaveAccessibleDescription("All messages in this chat will be permanently removed from your device.");
    await expect(dialog.locator('[data-slot="alert-dialog-description"]')).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(chat).toBeVisible();
    if (width < 768) {
      // Native context menus can precede the hold timer and synthesize a click.
      await row.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, pointerId: 2, button: 0, clientX: 30, clientY: 50 });
      await row.dispatchEvent("contextmenu");
      await row.dispatchEvent("pointerup", { pointerType: "touch", button: 0 });
      await row.dispatchEvent("click", { detail: 1 });
      await expect(page.getByRole("searchbox", { name: "Search conversations" })).toBeVisible();
    } else {
      await options.click();
    }
    await page.getByRole("menuitem", { name: "Delete chat" }).click();
    await page.getByRole("button", { name: "Delete chat", exact: true }).click();
    await expect(chat).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Arjun Mehta/ })).toBeVisible();
    await fixture(page, "fixture.incoming('maya')");
    await expect(chat).toBeVisible();
    await row.click();
    await expect(transcript(page).locator("[data-chat-message]")).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const width of [320, 1440]) {
  test(`name and photos open the profile and Back restores the conversation at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mount(page);
    const name = "View Maya Rao's profile";
    const identity = page.locator("[data-direct-message-page] > section > header").getByRole("link", { name, exact: true });
    const messageLink = transcript(page).getByRole("link", { name }).last();
    await expect(identity).toContainText("Maya Rao");
    await identity.focus();
    await expect(identity).toBeFocused();
    await expect(identity).toHaveCSS("outline-style", "solid");
    expect(Math.abs((await identity.locator(":scope > span").first().boundingBox())!.x - (await identity.boundingBox())!.x)).toBeLessThanOrEqual(1);
    for (const link of [identity, messageLink]) {
      await expect(link).toHaveAttribute("href", "/people/person-maya?from=%2Fone%2Fmessages");
      const box = (await link.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    // Avatar gestures never activate the message's long-press menu.
    await messageLink.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, pointerId: 1, button: 0 });
    await page.waitForTimeout(650);
    await expect(page.getByRole("menu")).toHaveCount(0);
    await messageLink.dispatchEvent("pointerup", { pointerType: "touch", button: 0 });
    await page.route("http://localhost/people/**", route => route.fulfill({ contentType: "text/html", body: "<main>Profile route reached</main>" }));
    for (const target of [identity.getByRole("heading", { name: "Maya Rao", exact: true }), identity.locator("img"), messageLink]) {
      await target.click();
      await expect(page).toHaveURL("http://localhost/people/person-maya?from=%2Fone%2Fmessages");
      await expect(page.getByText("Profile route reached")).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL("http://localhost/one/messages");
      if (await page.locator("[data-direct-message-page]").count() === 0) await page.addScriptTag({ content: script });
      await expect(page.getByRole("textbox", { name: "Message Maya Rao", exact: true })).toBeVisible();
    }
  });
}

test("returning to Messages restores the last People thread until Back closes it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await mount(page);
  await page.getByRole("button", { name: /^Arjun Mehta/ }).click();
  await expect(page.getByRole("textbox", { name: /Message Arjun/ })).toBeVisible();

  // A new document has no conversation token in its URL or history.state.
  // Restoring here requires the user-scoped session selection.
  await page.goto("http://localhost/one/messages");
  await page.addScriptTag({ content: script });
  await expect(page.getByRole("textbox", { name: /Message Arjun/ })).toBeVisible();
  await expect(page.locator("[data-direct-message-page]")).toHaveAttribute("data-chat-open", "true");

  expect(await page.evaluate(() => (window as any).directChatUnwindBack())).toBe(true);
  await expect(page.locator("[data-direct-message-page]")).toHaveAttribute("data-chat-open", "false");
  await page.goto("http://localhost/one/messages");
  await page.addScriptTag({ content: script });
  await expect(page.locator("[data-direct-message-page]")).toHaveAttribute("data-chat-open", "false");
  await expect(page.getByRole("searchbox", { name: "Search conversations" })).toBeVisible();
});
test("background refreshes do not read new messages; changing owner clears prior previews immediately", async ({ page }) => {
  await mount(page);
  fs.writeFileSync(test.info().outputPath("read-geometry.json"), JSON.stringify(await page.evaluate(() => {
    const root = document.querySelector('[data-testid="direct-message-list"]')!;
    const bottom = root.lastElementChild!;
    return { focus: document.hasFocus(), visibility: document.visibilityState, root: root.getBoundingClientRect().toJSON(), bottom: bottom.getBoundingClientRect().toJSON(), scrollTop: root.scrollTop, scrollHeight: root.scrollHeight, clientHeight: root.clientHeight };
  })));
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.reads.length)).toBeGreaterThan(0);
  const readCount = await page.evaluate(() => (window as any).directChatFixture.reads.length);
  await fixture(page, "fixture.lifecycle('background'); fixture.incoming()");
  await expect(page.locator('[data-chat-message]').filter({ hasText: "New message 81" })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).directChatFixture.reads.length)).toBe(readCount);
  await fixture(page, "fixture.lifecycle('active')"); await expect(page.locator('[data-chat-message]').filter({ hasText: "New message 81" })).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.reads.length)).toBeGreaterThan(readCount);
  await fixture(page, "fixture.changeOwner()");
  await expect(page.getByRole("button", { name: /^Arjun Mehta/ })).toHaveCount(0);
  await fixture(page, "fixture.releaseInbox()");
});

test("incoming messages covered by a modal or moving composer keep their unread receipt", async ({ page }) => {
  await mount(page, false, false, false, "idle", { modal: true }); await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.reads.length)).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Open fixture modal" }).click();
  await expect(page.getByRole("dialog", { name: "Fixture modal" })).toBeVisible();
  const before = await page.evaluate(() => (window as any).directChatFixture.reads.length);
  await fixture(page, "fixture.incoming()");
  await expect(page.locator('[data-chat-message]').filter({ hasText: "New message 81" })).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).directChatFixture.reads.length)).toBe(before);
  await page.getByRole("button", { name: "Finish fixture modal" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.reads.length)).toBeGreaterThan(before);
  const afterModal = await page.evaluate(() => (window as any).directChatFixture.reads.length);
  // A moving native dock can occlude an otherwise intersecting bottom marker.
  await page.locator('[data-bottom-shell-agent-slot] > [data-agent-bar-shell]').evaluate((node) => { (node as HTMLElement).style.transform = 'translateY(-120px)'; });
  await fixture(page, "fixture.incoming()");
  await expect(page.locator('[data-chat-message]').filter({ hasText: "New message 82" })).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).directChatFixture.reads.length)).toBe(afterModal);
  await page.locator('[data-bottom-shell-agent-slot] > [data-agent-bar-shell]').evaluate((node) => { (node as HTMLElement).style.removeProperty('transform'); });
  // Touch focus restoration can preserve an earlier transcript position.
  // A read requires returning to the actual latest message in that case.
  const latest = page.getByRole('button', { name: 'Go to latest messages' });
  if (await latest.isVisible()) await latest.click();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.reads.length)).toBeGreaterThan(afterModal);
});

test("a message arriving during an outstanding read gets its own read boundary", async ({ page }) => {
  await mount(page); await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.reads.length)).toBeGreaterThan(0);
  const before = await page.evaluate(() => (window as any).directChatFixture.reads.length);
  await fixture(page, "fixture.holdRead(); fixture.incoming()");
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.reads.length)).toBe(before + 1);
  await fixture(page, "fixture.incoming()");
  await expect(page.locator('[data-chat-message]').filter({ hasText: "New message 82" })).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).directChatFixture.reads.length)).toBe(before + 1);
  await fixture(page, "fixture.releaseRead()");
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.reads.at(-1).throughMessageId)).toBe("maya-incoming-81");
});

test("Enter preserves composition and mobile newlines while desktop Enter sends", async ({ page }) => {
  await mount(page);
  const editor = page.locator("[data-direct-message-composer-input]");
  await editor.fill("Hello from the keyboard");
  await editor.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  await editor.press("Shift+Enter");
  expect(await page.evaluate(() => (window as any).directChatFixture.sends.length)).toBe(0);
  await editor.fill("Hello from the keyboard");
  await editor.press("Enter");
  if (await page.evaluate(() => matchMedia("(pointer: fine)").matches)) await expect(editor).toHaveValue("");
  else { await expect(editor).toHaveValue("Hello from the keyboard\n"); expect(await page.evaluate(() => (window as any).directChatFixture.sends.length)).toBe(0); }
});


registerMessagesReactionCases({ mount, fixture, holdMessage });

registerMessagesVoiceCases({ mount, fixture });
registerMessagesMotionCases({ mount, fixture });

test("preserves reply sending and editing with a short phone keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 }); await mount(page);
  const received = page.locator('[data-chat-message="maya-77"]');
  await expect(received.getByRole("button", { name: "Message options" })).toHaveCSS("pointer-events", "none");
  await holdMessage(page, received);
  await page.getByRole("menuitem", { name: "Reply", exact: true }).click();
  await expect(page.getByText("Replying to Maya Rao", { exact: true })).toBeVisible();
  await page.locator("[data-direct-message-composer-input]").fill("Reply stays in this chat\nA multiline reply\nwith another line\nand a final line");
  await page.evaluate(() => { document.documentElement.classList.add('kb-open', 'native-keyboard-inset'); document.documentElement.style.setProperty("--kb-height", "300px"); });
  const send = page.getByRole("button", { name: "Send message" });
  await expect.poll(async () => (await send.boundingBox())!.y + (await send.boundingBox())!.height).toBeLessThanOrEqual(269);
  await send.click();
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.sends.at(-1)?.replyToMessageId)).toBe("maya-77");
  await page.evaluate(() => { document.documentElement.classList.remove('kb-open', 'native-keyboard-inset'); document.documentElement.style.removeProperty("--kb-height"); });
  const own = page.locator('[data-chat-message]').filter({ hasText: "Reply stays in this chat" });
  await holdMessage(page, own);
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Edit message", exact: true })).toBeFocused();
  await page.evaluate(() => { document.documentElement.classList.add('kb-open', 'native-keyboard-inset'); document.documentElement.style.setProperty("--kb-height", "300px"); });
  await page.getByRole("textbox", { name: "Edit message", exact: true }).fill("Edited reply");
  await expect.poll(async () => (await page.getByRole("button", { name: "Save", exact: true }).boundingBox())!.y + (await page.getByRole("button", { name: "Save", exact: true }).boundingBox())!.height).toBeLessThanOrEqual(268);

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator('[data-chat-message]').filter({ hasText: "Edited reply" })).toHaveCount(1);
  await page.evaluate(() => { document.documentElement.classList.remove('kb-open', 'native-keyboard-inset'); document.documentElement.style.removeProperty("--kb-height"); });
});

test("preserves pending reactions and deleted reply geometry with a short phone keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 }); await mount(page);
  // The preceding case proves reply/send with the keyboard. Seed an own reply
  // through the existing synthetic port, then edit/react/delete through the UI.
  await fixture(page, "fixture.quoteOldest(); fixture.remoteChange('maya-79', 'Reply stays in this chat')");
  const own = page.locator('[data-chat-message]').filter({ hasText: "Reply stays in this chat" });
  await holdMessage(page, own);
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await page.getByRole("textbox", { name: "Edit message", exact: true }).fill("Edited reply");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const edited = page.locator('[data-chat-message]').filter({ hasText: "Edited reply" });
  await holdMessage(page, edited);
  await fixture(page, "fixture.holdReaction()");
  await page.getByRole("menuitem", { name: "More reactions…" }).click();
  await page.getByPlaceholder("Search emoji").fill("heart");
  await page.getByRole("button", { name: "Use ❤️", exact: true }).click();
  await expect(edited.getByRole("button", { name: "❤️ reaction, 1", exact: true })).toBeVisible();
  await edited.locator("[data-chat-bubble]").click();
  await fixture(page, "fixture.releaseReaction()");
  await holdMessage(page, edited);
  await page.getByRole("menuitem", { name: "Delete for everyone", exact: true }).click();
  await page.getByRole("button", { name: "Yes, delete", exact: true }).click();
  const deleted = page.getByText("This message was deleted.", { exact: true });
  await expect(deleted).toHaveCount(1);
  const deletedBubble = deleted.locator("xpath=..");
  const deletedMeta = deletedBubble.locator('[class*="messageBubbleMeta"]');
  const deletedGeometry = await deletedBubble.evaluate(element => {
    const text = element.querySelector(":scope > p")!;
    const meta = element.querySelector('[class*="messageBubbleMeta"]')!;
    const time = element.querySelector("time")!;
    return {
      textTop: text.getBoundingClientRect().top,
      textBottom: text.getBoundingClientRect().bottom,
      timeTop: time.getBoundingClientRect().top,
      timeBottom: time.getBoundingClientRect().bottom,
      rightInset: element.getBoundingClientRect().right - meta.getBoundingClientRect().right,
      expectedInset: parseFloat(getComputedStyle(element).paddingRight) + parseFloat(getComputedStyle(meta).marginRight),
    };
  });
  expect(deletedGeometry.timeTop, JSON.stringify(deletedGeometry)).toBeLessThan(deletedGeometry.textBottom);
  expect(deletedGeometry.timeTop, JSON.stringify(deletedGeometry)).toBeGreaterThanOrEqual(deletedGeometry.textTop);
  expect(deletedGeometry.timeBottom, JSON.stringify(deletedGeometry)).toBeLessThanOrEqual(deletedGeometry.textBottom);
  expect(Math.abs(deletedGeometry.rightInset - deletedGeometry.expectedInset), JSON.stringify(deletedGeometry)).toBeLessThanOrEqual(1);
  await expect(deletedMeta).toHaveCSS("justify-content", "flex-end");
  // Muted ink on the darker pressed fill fell below the text contrast floor.
  await deleted.hover();
  await page.mouse.down();
  try { await expect(deleted).toHaveCSS("color", "rgb(23, 24, 28)"); }
  finally { await page.mouse.up(); }
});


test("refresh reconciles remote edits and deletions throughout loaded history", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); await mount(page);
  await page.getByRole("button", { name: "Load older messages" }).click();
  await expect(page.locator('[data-chat-message="maya-0"]')).toHaveCount(1);
  await fixture(page, "fixture.remoteChange('maya-2', 'Edited on another device')");
  await expect(page.locator('[data-chat-message="maya-2"]')).toContainText("Edited on another device");
  await fixture(page, "fixture.remoteChange('maya-3', null)");
  await expect(page.locator('[data-chat-message="maya-3"]')).toHaveCount(0);
  await fixture(page, "fixture.remoteChange('maya-77', null)");
  await expect(page.locator('[data-chat-message="maya-77"]')).toHaveCount(0);
  await expect(page.locator('[data-chat-message="maya-0"]')).toHaveCount(1);
  await fixture(page, "fixture.holdHistory(); fixture.incoming()");
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.historyPending())).toBe(true);
  const own = page.locator('[data-chat-message="maya-79"]');
  if (await touchMessageActions(page)) await holdMessage(page, own);
  else {
    await own.locator("[data-chat-bubble]").click();
    await own.getByRole("button", { name: "Message options" }).click();
  }
  await page.getByRole("menuitem", { name: "Delete for me", exact: true }).click();
  await page.getByRole("button", { name: "Yes, delete", exact: true }).click();
  await expect(own).toHaveCount(0);
  await fixture(page, "fixture.releaseHistory()");
  await expect.poll(() => page.evaluate(() => (window as any).directChatFixture.historyPending())).toBe(false);
  await expect(own).toHaveCount(0);
});


for (const width of [390, 1440]) test(`visited conversations stay readable during revalidation at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const errors = await mount(page);
  await page.getByRole("button", { name: "Back to messages" }).click();
  await page.getByRole("button", { name: /^Arjun Mehta/ }).click();
  await expect(page.getByRole("textbox", { name: /Message Arjun Mehta/ })).toBeEnabled();
  await page.getByRole("button", { name: "Back to messages" }).click();
  await fixture(page, "fixture.holdHistory(); fixture.holdRouteMint()");
  const resolutions = await page.evaluate(() => (window as any).directChatFixture.routeResolutions());
  await page.evaluate(() => {
    const proof = { wrongFrames: [] as string[], frames: 0, stopped: false };
    (window as any).messageOpeningProof = proof;
    const frame = () => {
      const root = document.querySelector('[data-direct-message-page] > section');
      const title = root?.querySelector('header h2')?.textContent;
      if (title) { proof.frames++; if (title !== 'Maya Rao') proof.wrongFrames.push(title); }
      if (!proof.stopped) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await page.getByRole("button", { name: /^Maya Rao/ }).click();
  await expect(page.getByRole("heading", { name: "Maya Rao", exact: true })).toBeVisible();
  await expect(page.locator('[data-chat-message="maya-79"]')).toBeVisible();
  await expect(page.getByRole("status", { name: "Loading message history" })).toHaveCount(0);
  await expect(page.getByText("Loading messages…", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Connecting…", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message Maya Rao" })).toBeDisabled();
  await fixture(page, "fixture.releaseRouteMint()");
  await expect.poll(() => page.evaluate(() => history.state.directMessageSelection?.token)).toBe("dm1.maya");
  expect(await page.evaluate(() => (window as any).directChatFixture.routeResolutions())).toBe(resolutions + 1);
  await page.screenshot({ path: test.info().outputPath(`messages-warm-${width}.png`), animations: "disabled" });
  await fixture(page, "fixture.releaseHistory()");
  await expect(page.getByRole("textbox", { name: "Message Maya Rao" })).toBeEnabled();
  const proof = await page.evaluate(() => { const proof = (window as any).messageOpeningProof; proof.stopped = true; return proof; });
  expect(proof.frames).toBeGreaterThan(0);
  expect(proof.wrongFrames).toEqual([]);
  expect(errors).toEqual([]);
});

test("cold route resolution completes an already pending inbox request", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); await mount(page, false, true);
  await expect(page.getByRole("button", { name: /^Arjun Mehta/ })).toHaveCount(0);
  await fixture(page, "fixture.releaseInbox()");
  await expect(page.getByRole("button", { name: /^Arjun Mehta/ })).toBeVisible();
});

for (const width of [320, 393, 1440]) {
  test(`selected and sent photos stay image-only at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const errors = await mount(page);
    const photo = fs.readFileSync(path.join(process.cwd(), "public/one-location/onboarding/orbit-office.webp"));
    await page.locator('input[accept="image/jpeg,image/png,image/webp"]').setInputFiles({ name: "private-photo.webp", mimeType: "image/webp", buffer: photo });
    const preview = page.getByRole("img", { name: "Photo ready to send", exact: true });
    await expect(preview).toBeVisible();
    await expect(page.getByText("private-photo.webp", { exact: true })).toHaveCount(0);
    const box = (await preview.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    const inputBox = (await page.locator("[data-direct-message-composer-input]").boundingBox())!;
    const sendBox = (await page.getByRole("button", { name: "Send message", exact: true }).boundingBox())!;
    expect(inputBox.width).toBeGreaterThanOrEqual(80);
    // A long recipient placeholder may use two lines on a narrow phone.
    expect(inputBox.height).toBeLessThanOrEqual(80);
    expect(inputBox.y).toBeGreaterThanOrEqual(box.y + box.height);
    expect(Math.abs(inputBox.y + inputBox.height / 2 - sendBox.y - sendBox.height / 2)).toBeLessThan(2);
    await page.screenshot({ path: test.info().outputPath(`selected-photo-${width}.png`), animations: "disabled" });
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(preview).toHaveCount(0);
    const sent = page.locator('[data-message-role="user"]').filter({ has: page.getByRole("button", { name: "Open photo", exact: true }) });
    await expect(sent.getByRole("img", { name: "Photo", exact: true })).toBeVisible();
    await expect(sent).not.toContainText("private-photo.webp");
    await expect(sent).not.toContainText("MB");
    await sent.hover();
    const bubble = sent.locator("[data-chat-bubble]");
    await expect(bubble).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(bubble).toHaveCSS("padding", "0px");
    await expect(bubble).toHaveCSS("border-top-width", "0px");
    const bubbleBox = (await bubble.boundingBox())!;
    const imageBox = (await sent.getByRole("img", { name: "Photo", exact: true }).boundingBox())!;
    const metadata = sent.locator('[class*="messageBubbleMeta"]');
    await expect(metadata).toHaveCSS("display", "flex");
    await expect(metadata).toHaveCSS("margin-inline-start", "0px");
    const time = (await metadata.locator("time").boundingBox())!;
    expect(time.x).toBeGreaterThan(bubbleBox.x + bubbleBox.width / 2);
    expect(time.y + time.height).toBeLessThanOrEqual(bubbleBox.y + bubbleBox.height);
    expect(Math.abs(imageBox.x - bubbleBox.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(imageBox.y - bubbleBox.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(imageBox.width - bubbleBox.width)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: test.info().outputPath(`sent-photo-${width}.png`), animations: "disabled" });
    await sent.getByRole("button", { name: "Open photo", exact: true }).click();
    await expect(page.getByRole("img", { name: "Shared photo", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("img", { name: "Shared photo", exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

// Acceptance regressions for reaction completion after a newer remote mutation.
for (const change of ["edit", "delete"] as const) {
  test(`additional fixes: failed reaction preserves a newer remote ${change}`, async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 844 });
    await mount(page);
    const row = page.locator('[data-chat-message="maya-79"]');
    const oldText = await row.locator("[data-chat-bubble] p").first().textContent();
    await fixture(page, "fixture.holdReaction()");
    await holdMessage(page, row); await page.keyboard.press("Escape");
    await row.getByRole("button", { name: "React to message", exact: true }).click();
    await page.getByPlaceholder("Search emoji").fill("heart");
    await page.getByRole("button", { name: "Use \u2764\ufe0f", exact: true }).click();
    await expect(row.getByRole("button", { name: "\u2764\ufe0f reaction, 1", exact: true })).toBeVisible();
    const latest = change === "edit" ? "A newer edit received while the reaction waits" : "This message was deleted.";
    await fixture(page, change === "edit"
      ? "fixture.remoteChange('maya-79', 'A newer edit received while the reaction waits')"
      : "fixture.remoteTombstone('maya-79')");
    await expect(row.getByText(latest, { exact: true })).toBeVisible();
    await fixture(page, "fixture.rejectReaction()");
    await expect(row.getByRole("status").filter({ hasText: "update that reaction" })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`reaction-failure-after-${change}.png`), animations: "disabled" });
    await expect(row.getByText(latest, { exact: true })).toBeVisible();
    if (oldText) await expect(row.getByText(oldText, { exact: true })).toHaveCount(0);
  });
}

test("additional fixes: deleted messages expose no failing reaction controls", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 844 }); await mount(page);
  const row = page.locator('[data-chat-message="maya-79"]');
  await holdMessage(page, row); await page.keyboard.press("Escape");
  await row.getByRole("button", { name: "React to message", exact: true }).click();
  await page.getByPlaceholder("Search emoji").fill("heart");
  await page.getByRole("button", { name: "Use \u2764\ufe0f", exact: true }).click();
  const chip = row.getByRole("button", { name: "\u2764\ufe0f reaction, 1", exact: true });
  await expect(chip).toBeVisible();
  await fixture(page, "fixture.remoteTombstone('maya-79')");
  await expect(row.getByText("This message was deleted.", { exact: true })).toBeVisible();

  await page.screenshot({ path: test.info().outputPath("deleted-message-reaction-controls.png"), animations: "disabled" });
  await expect(chip).toHaveCount(0);
});

test("additional fixes: successful delayed reaction keeps a newer remote edit", async ({ page }) => {
  await mount(page);
  const row = page.locator('[data-chat-message="maya-79"]');
  await fixture(page, "fixture.holdReaction()");
  await holdMessage(page, row); await page.keyboard.press("Escape");
  await row.getByRole("button", { name: "React to message", exact: true }).click();
  await page.getByPlaceholder("Search emoji").fill("heart");
  await page.getByRole("button", { name: "Use \u2764\ufe0f", exact: true }).click();
  await expect(row.getByRole("button", { name: "\u2764\ufe0f reaction, 1", exact: true })).toBeVisible();
  await fixture(page, "fixture.remoteChange('maya-79', 'A newer edit received while the reaction waits')");
  await expect(row.getByText("A newer edit received while the reaction waits", { exact: true })).toBeVisible();
  await fixture(page, "fixture.releaseReaction()");
  await expect(row.getByText("A newer edit received while the reaction waits", { exact: true })).toBeVisible();
});

for (const width of [393, 1440]) {
  test(`additional fixes: inbox search reaches conversation 101 at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const errors = await mount(page, false, false, true, 'idle', { paginatedInbox: true });
    await expect(page.getByRole('button', { name: 'Load more chats', exact: true })).toBeVisible();
    await page.getByRole('searchbox', { name: 'Search conversations' }).fill('Oldest unread');
    await expect(page.getByRole('button', { name: 'Oldest unread connection', exact: true })).toBeVisible();
    await expect(page.getByText('No matching chats', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Load more chats', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).directChatFixture.inboxPages)).toEqual([null, 'fixture-page-2']);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath(`inbox-search-101-${width}.png`), animations: 'disabled' });
    expect(errors).toEqual([]);
  });
}

// Regression: preserve unsent text without replaying a sent message.
test("draft persistence: Circle draft survives switching circles", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const errors = await mount(page, false, false, true);
  await page.getByRole("tab", { name: "Circles 3" }).click();
  const circles = page.getByRole("complementary", { name: "Circles", exact: true });
  await circles.getByRole("button", { name: /Weekend friends/ }).click();
  const editor = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(editor).toBeEnabled();
  await expect(editor).toHaveAttribute("placeholder", "Message Weekend friends");
  const draft = "Audit draft kept while I check another Circle";
  await editor.fill(draft);
  await expect(editor).toHaveValue(draft);
  await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toHaveCount(1);
  await circles.getByRole("button", { name: /Family/ }).click();
  await expect(page.getByRole("region", { name: "Family messages", exact: true })).toBeVisible();
  await expect(editor).toHaveAttribute("placeholder", "Message Family");
  await expect(editor).toBeEnabled();
  await expect(editor).toHaveValue("");
  await circles.getByRole("button", { name: /Weekend friends/ }).click();
  await expect(page.getByRole("region", { name: "Weekend friends messages", exact: true })).toBeVisible();
  await expect(editor).toHaveAttribute("placeholder", "Message Weekend friends");
  await expect(editor).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath("circle-draft-after-switch.png"), animations: "disabled" });
  expect(errors).toEqual([]);
  await expect(editor).toHaveValue(draft);
});

test("draft persistence: People draft survives a page reload", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const errors = await mount(page);
  const editor = page.getByRole("textbox", { name: "Message Maya Rao", exact: true });
  await expect(editor).toBeEnabled();
  const draft = "Audit draft kept after reopening the page";
  await editor.fill(draft);
  await expect(editor).toHaveValue(draft);
  await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toHaveCount(1);
  await expect(transcript(page).getByText(draft, { exact: true })).toHaveCount(0);
  await page.reload();
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
  await expect(editor).toBeVisible();
  await expect(editor).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath("people-draft-after-reload.png"), animations: "disabled" });
  expect(errors).toEqual([]);
  await expect(editor).toHaveValue(draft);
});

test("draft persistence: pending draft save blocks unsafe reload", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await mount(page);
  const editor = page.getByRole("textbox", { name: "Message Maya Rao", exact: true });
  await expect(editor).toBeEnabled();
  await page.evaluate(() => {
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    const view = window as Window & { releaseDraftEncryption?: () => void };
    const gate = new Promise<void>(resolve => { view.releaseDraftEncryption = resolve; });
    crypto.subtle.encrypt = (...args: Parameters<SubtleCrypto["encrypt"]>) => gate.then(() => original(...args));
  });
  await editor.click();
  await editor.pressSequentially("Keep this pending draft");
  const dialog = page.waitForEvent("dialog");
  const reload = page.reload({ timeout: 10000 }).catch(() => null);
  const prompt = await dialog;
  expect(prompt.type()).toBe("beforeunload");
  await prompt.dismiss();
  await reload;
  await expect(editor).toHaveValue("Keep this pending draft");
  await page.evaluate(() => (window as Window & { releaseDraftEncryption?: () => void }).releaseDraftEncryption?.());
  await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toHaveCount(1);
});

test("draft persistence: account switching erases encrypted drafts before the owner returns", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await mount(page);
  const editor = page.getByRole("textbox", { name: "Message Maya Rao", exact: true });
  await expect(editor).toBeEnabled();
  await editor.fill("Private text belonging to the first account");
  await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toHaveCount(1);
  await fixture(page, "fixture.changeOwner('other-owner')");
  await expect(editor).toHaveCount(0);
  await page.getByRole("button", { name: /^Maya Rao/ }).click();
  await expect(editor).toHaveValue("");
  await expect(editor).toBeEnabled();
  await fixture(page, "fixture.changeOwner('fixture-owner')");
  await page.getByRole("button", { name: /^Maya Rao/ }).click();
  await expect(editor).toBeEnabled();
  await expect(editor).toHaveValue("");
  await page.reload();
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
  await expect(editor).toBeEnabled();
  await expect(editor).toHaveValue("");
});

for (const width of [390, 1280]) for (const dark of [false, true]) {
  test(`Circle inbox preview metadata fits at ${width}px in ${dark ? "dark" : "light"}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const errors = await mount(page, dark, false, true, "idle", { workspace: true });
    await page.getByRole("tab", { name: "Circles 3" }).click();
    const preview = page.getByText("Circle preview audit", { exact: true });
    await expect(preview).toBeVisible();
    const row = preview.locator('xpath=ancestor::button[1]');
    await expect(row.getByLabel("3 unread messages")).toBeVisible();
    await expect(row.locator("time")).toBeVisible();
    const emptyRow = page.getByRole("group", { name: "Team circle", exact: true });
    await expect(emptyRow.locator("time")).toBeVisible();
    await expect(emptyRow.locator("time")).toHaveAttribute("datetime", "2026-10-01T08:30:00Z");
    await expect(emptyRow).toContainText("6 members");
    await expect(emptyRow.getByLabel(/unread messages/)).toHaveCount(0);
    const emptyGeometry = await emptyRow.evaluate(node => ({ width: node.clientWidth, content: node.scrollWidth }));
    expect(emptyGeometry.content).toBeLessThanOrEqual(emptyGeometry.width + 1);
    const geometry = await row.evaluate(node => ({ width: node.clientWidth, content: node.scrollWidth }));
    expect(geometry.content).toBeLessThanOrEqual(geometry.width + 1);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1280]) for (const dark of [false, true]) {
  test(`location inbox preview follows stopped sharing at ${width}px in ${dark ? "dark" : "light"}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const errors = await mount(page, dark, false, true);
    await fixture(page, "fixture.locationPreview('active')");
    await expect(page.getByText("You: Shared location", { exact: true })).toBeVisible();
    await fixture(page, "fixture.locationPreview('revoked')");
    const ended = page.getByText("You: Location sharing ended", { exact: true });
    await expect(ended).toBeVisible();
    const box = (await ended.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(errors).toEqual([]);
  });

  test(`shared media View opens a viewer and Back preserves gallery at ${width}px ${dark ? "dark" : "light"}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const errors = await mount(page, dark);
    await fixture(page, "fixture.addPhoto(); fixture.releasePhotos()");
    await page.getByRole("button", { name: "Media, links, and docs", exact: true }).click();
    const media = page.getByRole("list", { name: "Shared media" });
    await media.getByRole("button", { name: /Photo.png/ }).click();
    const viewer = page.getByRole("region", { name: "Attachment viewer" });
    await expect(viewer).toBeVisible();
    await expect(viewer.getByRole("img", { name: "Photo.png", exact: true })).toBeVisible();
    await expect(viewer.getByRole("button", { name: "Download", exact: true })).toBeEnabled();
    await expect(viewer.getByRole("button", { name: "Share", exact: true })).toBeEnabled();
    await expect(viewer.getByRole("button", { name: "Forward", exact: true })).toBeVisible();
    const box = (await viewer.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    await page.screenshot({ path: testInfo.outputPath("viewer.png") });
    await page.evaluate(() => (window as any).directChatUnwindBack());
    await expect(media).toBeVisible();
    await media.getByRole("button", { name: /Photo.png/ }).click();
    await page.getByRole("button", { name: "Go to message", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Media, links, and docs", exact: true }).click();
    await page.getByRole("list", { name: "Shared media" }).getByRole("button", { name: /Photo.png/ }).click();
    await page.getByRole("region", { name: "Attachment viewer" }).getByRole("button", { name: "Forward", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Forward message", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Attachment viewer" })).toHaveCount(0);
    await page.getByRole("button", { name: "Back to chat", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Forward message", exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}
