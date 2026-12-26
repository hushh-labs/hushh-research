import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

// Render actual controls with production CSS. Only catalog/network and native
// presentation ports are fixtures: this is geometry/input proof, not relay acceptance.
let script: string;
let css: string;
test.use({ hasTouch: true });

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "puppy-controls-"));
  let moduleCss = "";
  try {
    await build({ configFile: false, logLevel: "error", oxc: { jsx: { runtime: "automatic", development: false } },
      plugins: [{ name: "fixture-css", transform(source, id) {
        if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id)) for (const candidate of scanner.scanFiles([{ content: source, extension: "tsx" }])) candidates.add(candidate);
      } }], resolve: { alias: [
        ...["@/lib/capacitor/native-navigation", "@/lib/capacitor/native-presentation-regions", "@/components/app-ui/native-chat-chrome", "./native-chat-chrome"].map(find => ({ find, replacement: path.join(root, "e2e/fixtures/files-move-boundaries.tsx") })),
        { find: /^\.\/files-(?:settings-panel|organization-history)$/, replacement: path.join(root, "e2e/fixtures/files-move-boundaries.tsx") },
        ...["next/navigation", "@/components/agent/agent-structured-experience"].map(find => ({ find, replacement: path.join(root, "e2e/fixtures/agent-markdown-boundaries.ts") })),
        ...["@/lib/firebase", "@/lib/services/api-service", "@/lib/vault/vault-context", "@/lib/services/owner-pod-endpoint", "@/lib/hermes/local-host", "@/lib/hermes/use-puppy-link", "@/lib/services/puppy-one-service"].map(find => ({ find, replacement: path.join(root, "e2e/fixtures/puppy-machine-boundary.ts") })),
        { find: "@/lib/agent/use-puppy-catalog", replacement: path.join(root, "e2e/fixtures/puppy-catalog-boundary.ts") },
        { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
      ] }, define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
      build: { outDir, emptyOutDir: false, lib: { entry: path.join(root, "e2e/fixtures/puppy-chat-controls.tsx"), name: "Fixture", formats: ["iife"], fileName: () => "fixture.js" } },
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
  css = stripAppFontFaces(compiler.build([...candidates])) + moduleCss + productFontStyle();
});

for (const width of [320, 390, 768, 1280]) {
 for (const variant of width === 320 || width === 1280 ? ["remote", "expired", "local"] : ["remote", "expired"]) {
  const expired = variant === "expired";
  test(`Puppy ribbon and One-style composer stay aligned and usable at ${width}px${variant === "remote" ? "" : ` with ${variant} controls`}`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", error => { errors.push(error.message); console.error("Puppy fixture:", error.message); });
    await page.goto(`about:blank${variant === "remote" ? "" : `#${variant}`}`);
    await page.setViewportSize({ width, height: 844 });
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.addScriptTag({ content: script });
    const ribbon = page.getByRole("group", { name: "Puppy controls" });
    const composer = page.getByTestId("puppy-chat-composer");
    await expect(ribbon, errors.join("\n")).toBeVisible();
    await expect(composer).toBeVisible();
    await expect(page.getByRole("button", { name: "Talk to One" })).toBeHidden();
    await expect(page.locator("[data-agent-dock-composer]").getByRole("textbox", { name: "Message Puppy One" })).toBeVisible();
    await awaitProductFont(page);
    if (expired) await expect(page.getByText(/This machine is signed out/)).toBeVisible();
    const geometry = await page.evaluate(() => {
      const bounds = (selector: string) => {
        const node = document.querySelector(selector)!;
        const box = node.getBoundingClientRect();
        return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, height: box.height };
      };
      const composerStyle = getComputedStyle(document.querySelector('[data-testid="puppy-chat-composer"]')!);
      const compactHeight = 44 + ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce((sum, key) => sum + Number.parseFloat(composerStyle[key as keyof CSSStyleDeclaration] as string), 0);
      return { compactHeight, ribbon: bounds("[data-puppy-controls]"), composer: bounds('[data-testid="puppy-chat-composer"]'),
        controls: Array.from(document.querySelectorAll("[data-puppy-controls] button")).map(node => {
          const box = node.getBoundingClientRect(); return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, height: box.height };
        }), overflow: document.documentElement.scrollWidth > innerWidth };
    });
    expect(Math.abs(geometry.ribbon.left - geometry.composer.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.ribbon.right - geometry.composer.right)).toBeLessThanOrEqual(1);
    // Shared 44px field and padding; WebKit may resolve borders to half pixels.
    expect(geometry.composer.height).toBeCloseTo(geometry.compactHeight, 0);
    expect(geometry.overflow).toBe(false);
    for (const control of geometry.controls) {
      expect(control.height).toBeGreaterThanOrEqual(44);
      expect(control.left).toBeGreaterThanOrEqual(geometry.ribbon.left - 1);
      expect(control.right).toBeLessThanOrEqual(geometry.ribbon.right + 1);
    }
    // A wrapped local pin must not vertically displace the machine trigger.
    expect(Math.abs(geometry.controls[0].top - geometry.controls.at(-1)!.top), JSON.stringify(geometry.controls)).toBeLessThanOrEqual(1);
    // Top-align both grid tracks even with inherited leading; centering only
    // the model produced the cross-platform 1.5px displacement.
    await ribbon.evaluate(node => { node.style.lineHeight = "48px"; });
    const leadingOffset = await ribbon.evaluate(node => {
      const buttons = Array.from(node.querySelectorAll("button"));
      return Math.abs(buttons[0].getBoundingClientRect().top - buttons.at(-1)!.getBoundingClientRect().top);
    });
    expect(leadingOffset).toBeLessThanOrEqual(1);
    await ribbon.evaluate(node => { node.style.removeProperty("line-height"); });
    const before = await ribbon.boundingBox();
    await page.getByTestId("transcript").evaluate(node => { node.scrollTop = node.scrollHeight; });
    expect(await ribbon.boundingBox()).toEqual(before);
    await page.getByRole("button", { name: "This machine", exact: true }).tap();
    const machine = page.getByRole("dialog");
    await expect(machine).toBeVisible();
    await expect(machine.getByRole("heading", { name: "This machine", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(machine).toBeHidden();
    const input = page.getByRole("textbox", { name: "Message Puppy One" });
    await input.fill("Synthetic Puppy question");
    await input.press("Enter");
    await expect(page.getByTestId("sent-count")).toHaveText("1");
    await expect(input).toHaveValue("");
    const pacing = await page.evaluate(() => window.__hushhPerf?.snapshot());
    expect(pacing?.tick_errors).toBe(0);
    const pacingPath = info.outputPath("frame-pacing.json");
    fs.writeFileSync(pacingPath, JSON.stringify(pacing, null, 2));
    await info.attach("frame-pacing", { path: pacingPath, contentType: "application/json" });
    await info.attach("geometry", { body: JSON.stringify({ width, ...geometry }), contentType: "application/json" });
    await page.evaluate(({ left, right }) => {
      for (const x of [left, right]) {
        const line = document.createElement("div");
        line.style.cssText = `position:fixed;inset:0 auto 0 ${x}px;width:1px;background:magenta;pointer-events:none;z-index:9999`;
        document.body.append(line);
      }
    }, geometry.ribbon);
    const screenshot = info.outputPath(`Puppy-${width}px-grid.png`);
    await page.screenshot({ path: screenshot });
    await info.attach(`Puppy-${width}px-grid`, { path: screenshot, contentType: "image/png" });
  });
}

}

for (const width of [390, 1280]) {
  test(`Offline Puppy opens saved messages without a writable composer at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("about:blank#main?offline=1&from=one");
    await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.addScriptTag({ content: script });
    const trigger = page.getByTestId("agent-chat-model-picker");
    await trigger.click();
    const puppy = page.getByRole("option", { name: /Puppy One/ });
    await expect(puppy).toContainText("Offline");
    await puppy.click();
    await expect(trigger).toHaveAccessibleName(/Puppy One/);
    await expect(page.getByText("Hey there! What can I help you with?")).toBeVisible();
    const field = page.getByPlaceholder("Puppy One is offline — viewing saved chats");
    await expect(field).toBeVisible();
    await expect(field).toBeDisabled();
    await awaitProductFont(page);
    expect(await field.evaluate(node => node.scrollHeight <= node.clientHeight)).toBe(true);
    await expect(page.getByRole("button", { name: "Send to Puppy One" })).toBeDisabled();
    await page.screenshot({ path: info.outputPath("offline-history.png"), animations: "disabled" });
  });
}

for (const [width, height, variant, top] of [
  [1390, 667, "main", 188], [768, 844, "main", 188], [640, 844, "main", 148],
  [390, 844, "main", 148], [320, 667, "main", 148], [390, 844, "compact", 76],
] as const) {
  test(`Saved Puppy chat clears the shared header at ${width}px (${variant})`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width, height });
    await page.goto(`about:blank#${variant}`);
    await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.addScriptTag({ content: script });
    await awaitProductFont(page);
    const transcript = page.getByTestId("puppy-transcript");
    await expect(transcript).toBeVisible();
    await expect(page.locator("[data-puppy-controls]")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Copy response" })).toBeVisible();
    const identity = (await page.locator("[data-agent-chat-identity-pill]").boundingBox())!;
    const user = (await transcript.locator('[data-one-chat-bubble="user"]').boundingBox())!;
    const reply = (await transcript.locator('[data-one-chat-bubble="assistant"]').boundingBox())!;
    // The shared transcript reserves header clearance, then its column
    // adds pt-2 / md:pt-3 before the first message.
    expect(await transcript.evaluate(node => parseFloat(getComputedStyle(node).paddingTop))).toBe(top);
    expect(user.y).toBeCloseTo(top + (width >= 768 ? 12 : 8), 0);
    expect(user.y).toBeGreaterThan(identity.y + identity.height);
    // The transcript column is centered. Replies start at its left edge and
    // stop at the shared 68ch reading measure on wide screens.
    const column = (await transcript.locator(".agent-chat-transcript-column").boundingBox())!;
    expect(Math.abs(column.x * 2 + column.width - width)).toBeLessThanOrEqual(1);
    expect(Math.abs(user.x + user.width - column.x - column.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(reply.x - column.x)).toBeLessThanOrEqual(1);
    const measure = await transcript.locator('[data-one-chat-bubble="assistant"]').evaluate(node => {
      const ruler = document.createElement("div");
      ruler.style.cssText = "position:absolute;visibility:hidden;width:68ch";
      node.parentElement!.append(ruler);
      const pixels = ruler.getBoundingClientRect().width;
      ruler.remove();
      return pixels;
    });
    expect(Math.abs(reply.width - Math.min(column.width, measure))).toBeLessThanOrEqual(1);
    expect(await transcript.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
    const actions = page.locator('[data-agent-chat-header-region="actions"]');
    const trigger = actions.getByTestId("agent-chat-model-picker");
    await expect(trigger).toHaveRole("combobox");
    await expect(trigger).toBeEnabled();
    await expect(actions.locator("button")).toHaveCount(1);
    await expect(page.getByTestId("puppy-header-chip")).toHaveCount(0);
    const box = (await trigger.boundingBox())!;
    expect(box.height).toBe(44);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.x >= identity.x + identity.width || box.y + box.height <= identity.y).toBe(true);
    expect(await page.locator(".agent-chat-header").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);

    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const row = page.getByRole("option", { name: "google/gemma-4-12b" });
    await expect(row).toBeEnabled();
    await expect(row).toBeInViewport({ ratio: 1 });
    await expect(row).toHaveCSS("min-height", "44px");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole("button", { name: "This machine", exact: true }).click();
    await expect(page.getByRole("heading", { name: "This machine", exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test("unlinked Puppy pairing offers a direct return to One", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("about:blank#pairing");
  await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`);
  await page.addScriptTag({ content: script });
  const pairing = page.getByTestId("puppy-pairing-card");
  await expect(pairing).toBeVisible();
  await pairing.getByRole("button", { name: "Back to One" }).tap();
  await expect(page.getByText("Cloud chat restored")).toBeVisible();
  await expect(pairing).toHaveCount(0);
});

for (const [width, scheme] of [[320, "light"], [390, "light"], [390, "dark"], [1280, "light"], [1280, "dark"]] as const) {
 for (const more of [1, 4]) {
  test(`one menu lists cloud and ${more + 1} local models and picks from One at ${width}px ${scheme}`, async ({ browser }, info) => {
    const touch = width < 640;
    const context = await browser.newContext({ hasTouch: touch, viewport: { width, height: 844 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.goto(`about:blank#main?more=${more}&from=one`);
    await page.setContent(`<!doctype html><html class="${scheme}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.addScriptTag({ content: script });
    await awaitProductFont(page);
    const trigger = page.getByTestId("agent-chat-model-picker");
    await expect(trigger).toHaveAccessibleName(/Gemini Helium/);
    await trigger.click();
    const panel = page.locator(touch ? '[data-slot="sheet-content"]' : '[data-slot="popover-content"]').filter({ has: page.getByRole("listbox") });
    const options = panel.getByRole("option");
    await expect(options).toHaveCount(3 + more);
    // Measure the settled menu, not a frame of its opening movement.
    await panel.evaluate(async (node) => { await Promise.all(node.getAnimations().map((animation) => animation.finished)); });
    const search = page.getByRole("searchbox", { name: "Search models" });
    await expect(search).toHaveCount(more === 4 ? 1 : 0);
    // A mouse types at once; a finger must not raise the keyboard uninvited.
    if (more === 4) {
      if (touch) await expect(search).not.toBeFocused();
      else await expect(search).toBeFocused();
    }
    const geometry = await panel.evaluate((node) => {
      const frame = node.getBoundingClientRect();
      return { frame: { left: frame.left, right: frame.right, top: frame.top, bottom: frame.bottom, radius: parseFloat(getComputedStyle(node).borderTopLeftRadius) },
        rows: [...node.querySelectorAll('[role="option"]')].map(row => { const box = row.getBoundingClientRect();
          return { left: box.left - frame.left, right: frame.right - box.right, height: box.height, radius: parseFloat(getComputedStyle(row).borderTopLeftRadius) }; }) };
    });
    for (const row of geometry.rows) {
      expect(row.height).toBeGreaterThanOrEqual(44);
      expect(Math.abs(row.left - geometry.rows[0].left)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(row.left - row.right)).toBeLessThanOrEqual(1);
      if (!touch) expect(Math.abs(row.radius - Math.max(6, geometry.frame.radius - row.left))).toBeLessThanOrEqual(1);
    }
    expect(geometry.frame.left).toBeGreaterThanOrEqual(0);
    expect(geometry.frame.right).toBeLessThanOrEqual(width);
    expect(geometry.frame.bottom).toBeLessThanOrEqual(844);
    await expect(page.locator("select")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`one-menu-${more + 1}-${width}-${scheme}.png`), animations: "disabled" });
    const target = `qwen/qwen4-local-${more === 4 ? 3 : 1}`;
    if (more === 4) {
      if (touch) await search.tap();
      await search.fill("local-3");
      await expect(options).toHaveCount(1);
      await search.press("Enter");
    } else await options.filter({ hasText: target }).click();
    const confirmation = page.getByRole("heading", { name: `Use ${target}?` });
    await expect(confirmation).toBeVisible();
    await expect(page.getByRole("listbox")).toHaveCount(0);
    // The window must outlast the menu's own closing focus.
    await page.waitForTimeout(600);
    await page.screenshot({ path: info.outputPath(`confirm-${width}-${scheme}.png`), animations: "disabled" });
    await page.getByRole("button", { name: "Use this model" }).click();
    await expect(confirmation).toHaveCount(0);
    await expect(trigger).toHaveAccessibleName(/Puppy One/);
    await trigger.click();
    await expect(page.getByRole("option", { name: target })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("option", { selected: true })).toHaveCount(1);
    // Back to a cloud model in one tap.
    await page.getByRole("option", { name: /Gemini Helium/ }).click();
    await expect(trigger).toHaveAccessibleName(/Gemini Helium/);
    expect(errors).toEqual([]);
    await context.close();
  });
 }
}
