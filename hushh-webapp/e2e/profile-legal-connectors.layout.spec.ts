import { registerProfileConnectorNavigation } from "./helpers/profile-connectors-navigation";
import { expectProfileHeaderControl } from "./helpers/header-control-geometry";
import { assertReaderGeometry, readerGeometry } from "./helpers/legal-reader-geometry";
import { expectProfilePaneClosed } from "./helpers/profile-pane-state";
import { touchHeight } from "./helpers/touch-target";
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
 * Legal and Connectors are Profile sections, read and managed inside the
 * Profile pane (founder, 2026-10-02). The production ProfilePane, legal
 * reader, Legal and Connectors stack entries and pane navigation run here;
 * only routing, the vault gate and the heavy Profile workspace are stood in
 * for (e2e/fixtures/profile-legal-connectors-boundaries.tsx).
 *
 * Before: Profile's Legal rows left the pane for the full-screen /terms page,
 * and chat's Connectors opened a drawer of its own. Every test below fails on
 * that code.
 */

let css: string;
let globalCss: string;
let script: string;
let fixtureDirectory: string | undefined;

test.afterAll(() => {
  if (fixtureDirectory) fs.rmSync(fixtureDirectory, { recursive: true, force: true });
});

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-legal-connectors-"));
  fixtureDirectory = outDir;
  const boundary = path.join(root, "e2e/fixtures/profile-legal-connectors-boundaries.tsx");
  const exact = (id: string) => new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  await build({
    configFile: false,
    logLevel: "error",
    oxc: { jsx: { runtime: "automatic" } },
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
    resolve: {
      alias: [
        ...[
          "@/hooks/use-auth",
          "@/lib/services/auth-service",
          "@/lib/vault/vault-context",
          "@/lib/services/api-service",
          "./api-service",
          "@/lib/services/auth-service",
          "./auth-service",
          "./agent-chat-client",
          "@/lib/capacitor",
          "@/lib/profile/gmail-connector-store",
          "@/lib/services/gmail-receipts-service",
          "@/lib/calendar/use-calendar-connection-status",
          "@/lib/pkm/pkm-domain-resource",
          "@/lib/finance/plaid-vault/vault-sync",
          "@/lib/connections/custom-connector-configuration",
          "@/components/profile/profile-workspace-page",
          "next/navigation",
        ].map((find) => ({ find: exact(find), replacement: boundary })),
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
      copyPublicDir: false,
      rolldownOptions: { output: { codeSplitting: false } },
      lib: {
        entry: path.join(root, "e2e/fixtures/profile-legal-connectors.tsx"),
        name: "Fixture",
        formats: ["es"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = fs.readFileSync(path.join(outDir, "fixture.js"), "utf8");
  const componentCss = fs.readdirSync(outDir)
    .filter((name) => name.endsWith(".css"))
    .map((name) => fs.readFileSync(path.join(outDir, name), "utf8"))
    .join("\n");
  const { compile } = await import("tailwindcss");
  const compiler = await compile(
    fs.readFileSync(path.join(root, "app/globals.css"), "utf8").replace(/^@source\s+[^;]+;\s*$/gm, ""),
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
  const { transform } = await import("lightningcss");
  globalCss = transform({ filename: "profile-global.css", code: Buffer.from(stripAppFontFaces(compiler.build([...candidates]))), minify: true }).code.toString();
  css = transform({ filename: "profile-legal.css", code: Buffer.from(globalCss + componentCss + productFontStyle()), minify: true }).code.toString();
});

async function mount(
  page: Page,
  options: { width?: number; theme?: "light" | "dark"; at?: string; nativeIos?: boolean; regions?: { top: number; bottom: number; fullWindow?: boolean } } = {},
) {
  const { width = 393, theme = "light", at = "/", nativeIos = false, regions } = options;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width, height: 852 });
  await page.route(/\/icons\/connectors\/[a-z0-9-]+\.(?:svg|png|jpg)$/, (route) =>
    route.fulfill({ path: path.join(process.cwd(), "public", new URL(route.request().url()).pathname) }),
  );
  await page.route("**/api/**", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ features: {}, connectors: [], documents: [] }),
    }),
  );
  await page.route(/^http:\/\/localhost\/(?!api\/|icons\/)/, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html data-private-connectors="true" class="${theme === "dark" ? "dark" : ""} ${nativeIos ? "native-ios" : ""} ${regions ? "native-reserved-chrome" : ""} ${regions?.fullWindow ? "native-full-window-overlays" : ""}" style="${nativeIos ? "--app-native-safe-area-top:59px;" : ""}${regions ? `--native-overlay-top:${regions.fullWindow ? 0 : regions.top}px;--native-overlay-bottom:${regions.fullWindow ? 0 : regions.bottom}px` : ""}" ${regions?.fullWindow ? "data-native-full-window-covered" : ""}><head><title>Profile Legal and Connectors</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
    }),
  );
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
  await page.goto(`http://localhost${at}`);
  await page.addScriptTag({ type: "module", content: script });
  await awaitProductFont(page);
  return errors;
}

const pane = (page: Page) => page.getByTestId("profile-pane");
const paneTitle = (page: Page) => pane(page).locator("h2").first();

test("Plaid Link receives exit dialog clicks above the open Profile pane", async ({ page }) => {
  await mount(page, { width: 1440, at: "/?profile_pane=1" });
  await expect(paneTitle(page)).toHaveText("Profile");
  await page.route("http://plaid-link.test/confirmation", route => route.fulfill({
    contentType: "text/html",
    body: `<button type="button" id="open">Ask to exit</button>
      <div id="confirm" hidden>
        <button type="button" id="stay">No, go back</button>
        <button type="button" id="exit">Yes, exit</button>
      </div>
      <script>
        const confirm = document.getElementById("confirm");
        document.getElementById("open").onclick = () => { confirm.hidden = false; };
        document.getElementById("stay").onclick = () => { confirm.hidden = true; };
        document.getElementById("exit").onclick = () => parent.postMessage("fixture-link-exit", "http://localhost");
      </script>`,
  }));
  await page.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.id = "plaid-link-iframe-fixture";
    frame.title = "Plaid Link";
    frame.src = "http://plaid-link.test/confirmation";
    frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;z-index:2147483647";
    window.addEventListener("message", function onExit(event) {
      if (event.source !== frame.contentWindow || event.data !== "fixture-link-exit") return;
      window.removeEventListener("message", onExit);
      frame.remove();
    });
    document.body.append(frame);
  });

  const frame = page.locator('iframe[title="Plaid Link"]');
  const dialog = page.frameLocator('iframe[title="Plaid Link"]');
  const open = dialog.getByRole("button", { name: "Ask to exit" });
  const stay = dialog.getByRole("button", { name: "No, go back" });
  const exit = dialog.getByRole("button", { name: "Yes, exit" });
  // The open pane shares the page with Plaid Link rather than blocking the
  // body, so the point over the pane itself must belong to Plaid.
  await expect(pane(page)).toHaveAttribute("data-state", "open");
  await expect(frame).toHaveCSS("pointer-events", "auto", { timeout: 3_000 });
  expect(await pane(page).evaluate(node => {
    const box = node.getBoundingClientRect();
    return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.id;
  })).toBe("plaid-link-iframe-fixture");
  await open.click();
  await stay.click();
  await expect(exit).toBeHidden();
  await open.click();
  await exit.click();
  await expect(frame).toHaveCount(0);
  await expect(paneTitle(page)).toHaveText("Profile");
  await pane(page).getByRole("button", { name: "Close Profile", exact: true }).click();
  await expect(pane(page)).not.toBeVisible();
});

for (const theme of ["light", "dark"] as const) for (const width of [390, 1440]) {
  test(`Profile header has one smaller round surface per control at ${width}px ${theme}`, async ({ page }) => {
    const errors = await mount(page, { width, theme, at: "/one?profile_pane=1&profile_panel=account" });
    await expect(paneTitle(page)).toHaveText("Your account");
    const close = pane(page).getByRole("button", { name: "Close Profile", exact: true });
    const back = pane(page).getByRole("button", { name: "Back in Profile", exact: true });
    const material = () => pane(page).evaluate(node => {
      const slot = node.querySelector('.profile-pane-close')!;
      const style = getComputedStyle(slot);
      return { background: style.backgroundColor, border: style.borderTopWidth, transform: style.transform };
    });
    for (const control of [back, close]) await expectProfileHeaderControl(control, page);
    // A later shared stylesheet must not repaint the transparent placement slot.
    await page.addStyleTag({ content: globalCss });
    await expect.poll(material).toEqual({ background: "rgba(0, 0, 0, 0)", border: "0px", transform: "none" });
    await close.hover();
    await pane(page).locator('.profile-pane-header').screenshot({ path: test.info().outputPath("profile-header.png") });
    await expect.poll(material).toEqual({ background: "rgba(0, 0, 0, 0)", border: "0px", transform: "none" });
    // The retained invisible outer edge still activates Back, not just the
    // smaller painted circle. Closing then remains available from the keyboard.
    await back.click({ position: { x: 1, y: 22 } });
    await expect(paneTitle(page)).toHaveText("Profile");
    await close.focus();
    await page.keyboard.press("Enter");
    await expect(pane(page)).not.toBeVisible();
    expect(errors).toEqual([]);
  });
}

test("Profile header, Preferences and body follow one whole-panel pull without replaying entrance", async ({ page }) => {
  const errors = await mount(page, { at: "/one?profile_pane=1&profile_panel=preferences" });
  const preferences = pane(page).locator("[data-profile-appearance-preferences]");
  await expect(preferences.getByText("Appearance", { exact: true })).toBeVisible();
  await expect(preferences.getByRole("radiogroup", { name: "Theme", exact: true })).toBeVisible();
  const controlEdges = await preferences.evaluate(node => {
    const appearance = node.querySelector('[role="radiogroup"]')!.getBoundingClientRect();
    const accent = node.querySelector('[role="combobox"][aria-label="App accent color"]')!.getBoundingClientRect();
    return { appearance: appearance.right, accent: accent.right };
  });
  expect(Math.abs(controlEdges.appearance - controlEdges.accent)).toBeLessThanOrEqual(1);
  // Visibility does not mean the entrance transform has settled. Starting a
  // pull offscreen correctly clamps at the panel width, masking its movement.
  await expect.poll(() => pane(page).evaluate(frame => {
    const transform = getComputedStyle(frame).transform;
    return transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m41;
  })).toBeCloseTo(0, 0);
  const measured = await page.evaluate(async () => {
    const frame = document.querySelector<HTMLElement>('[data-testid="profile-pane"]')!;
    const body = frame.querySelector<HTMLElement>('[data-profile-pane-scroll-root]')!;
    const title = frame.querySelector("h2")!;
    const controls = frame.querySelector("[data-profile-appearance-preferences]")!;
    const settledRight = frame.getBoundingClientRect().right;
    const read = () => [title.getBoundingClientRect().x, controls.getBoundingClientRect().x, body.getBoundingClientRect().x];
    const before = read();
    const dispatch = (type: string, x: number, time: number) => {
      const point = { identifier: 1, clientX: x, clientY: 320 };
      const event = new Event(type, { bubbles: true });
      Object.defineProperties(event, { touches: { value: [point] }, changedTouches: { value: [point] }, timeStamp: { value: time } });
      body.dispatchEvent(event);
    };
    // A move is drawn on the next frame, never later.
    const drawn = () => new Promise(requestAnimationFrame);
    dispatch("touchstart", 120, 100); dispatch("touchmove", 140, 160); await drawn();
    const caught = read();
    dispatch("touchmove", 190, 220); await drawn();
    const after = read();
    dispatch("touchcancel", 190, 240);
    return { before, caught, after, settledRight, hasDuplicatedAppearance: frame.querySelectorAll('[data-profile-appearance-preferences]').length };
  });
  for (const part of [0, 1, 2]) {
    // The 10px that identify the pull are not replayed as a jump; from there
    // the whole panel moves exactly as far as the finger.
    expect(measured.caught[part]! - measured.before[part]!).toBeCloseTo(20 - 10, 0);
    expect(measured.after[part]! - measured.caught[part]!).toBeCloseTo(50, 0);
  }
  expect(measured.after[1]! - measured.after[2]!).toBeCloseTo(measured.before[1]! - measured.before[2]!, 0);
  expect(measured.hasDuplicatedAppearance).toBe(1);
  await expect(pane(page)).toBeVisible(); // Cancellation never commits dismissal.
  // Observe settlement cleanup, where removing animation suppression used to
  // replay the entire opening slide. A settled screenshot cannot catch it.
  const afterCancellation = await pane(page).evaluate(async (frame, settledRight) => {
    let worstSettledOffset = 0;
    const started = performance.now();
    while (performance.now() - started < 550) {
      await new Promise(requestAnimationFrame);
      if (!frame.style.transform) worstSettledOffset = Math.max(worstSettledOffset,
        Math.abs(frame.getBoundingClientRect().right - settledRight));
    }
    return { worstSettledOffset, inlineTransform: frame.style.transform };
  }, measured.settledRight);
  expect(afterCancellation.inlineTransform).toBe("");
  expect(afterCancellation.worstSettledOffset).toBeLessThanOrEqual(1);
  await preferences.getByRole("button", { name: "AI connection", exact: false }).click({ timeout: 5_000 });
  await expect.poll(() => query(page).get("profile_detail")).toBe("gemini");
  await page.getByRole("button", { name: "Back in Profile", exact: true }).click();
  await expect.poll(() => query(page).get("profile_detail")).toBeNull();
  await expect(preferences).toBeVisible();
  expect(errors).toEqual([]);
});

for (const reducedMotion of ["reduce", "no-preference"] as const) {
  test(`A swipe closes Profile with motion set to ${reducedMotion}`, async ({ page }) => {
    const errors = await mount(page, { at: "/one?profile_pane=1&profile_panel=preferences" });
    await page.emulateMedia({ reducedMotion });
    await expect(pane(page).locator("[data-profile-appearance-preferences]")).toBeVisible();
    await page.evaluate(async () => {
      const body = document.querySelector<HTMLElement>('[data-testid="profile-pane"] [data-profile-pane-scroll-root]')!;
      const dispatch = (type: string, x: number, time: number) => {
        const point = { identifier: 1, clientX: x, clientY: 320 };
        const event = new Event(type, { bubbles: true });
        Object.defineProperties(event, { touches: { value: type === "touchend" ? [] : [point] }, changedTouches: { value: [point] }, timeStamp: { value: time } });
        body.dispatchEvent(event);
      };
      dispatch("touchstart", 120, 100); dispatch("touchmove", 150, 130);
      await new Promise(requestAnimationFrame);
      dispatch("touchmove", 300, 200);
      await new Promise(requestAnimationFrame);
      dispatch("touchend", 300, 210);
    });
    await expect.poll(() => query(page).get("profile_pane")).toBeNull();
    await expectProfilePaneClosed(page);
    expect(errors).toEqual([]);
  });
}

for (const width of [320, 393, 1440]) for (const theme of ["light", "dark"] as const) test.describe(() => {
  test.use({ hasTouch: width < 1024 });
  test(`Profile Appearance keeps its label and controls aligned at ${width}px ${theme}`, async ({ page }) => {
    const errors = await mount(page, { width, theme, at: "/one?profile_pane=1&profile_panel=preferences" });
    const preferences = pane(page).locator("[data-profile-appearance-preferences]");
    const control = preferences.getByRole("radiogroup", { name: "Theme", exact: true });
    await expect(control).toBeVisible();
    const geometry = await preferences.evaluate(node => {
      const group = node.querySelector('[role="radiogroup"]')!;
      const wrapper = group.closest('[data-theme-control]')!;
      const row = wrapper.parentElement!.parentElement!;
      const heading = row.firstElementChild!;
      const title = [...heading.querySelectorAll("span")].find(node => node.textContent === "Appearance" && !node.childElementCount)!;
      const rect = (element: Element) => {
        const box = element.getBoundingClientRect();
        return { x: box.x, y: box.y, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
      };
      return {
        root: rect(node), row: rect(row), heading: rect(heading), title: rect(title), group: rect(group), wrapper: rect(wrapper),
        lineHeight: parseFloat(getComputedStyle(title).lineHeight),
        wrapperBorder: getComputedStyle(wrapper).borderTopWidth,
        options: [...group.querySelectorAll('[role="radio"]')].map(rect),
        overflow: node.scrollWidth > node.clientWidth,
      };
    });
    expect(geometry.title.height).toBeLessThanOrEqual(geometry.lineHeight + 1);
    expect(geometry.wrapper.height).toBe(geometry.group.height);
    expect(geometry.wrapperBorder).toBe("0px");
    expect(geometry.overflow).toBe(false);
    for (const option of geometry.options) {
      expect(option.width).toBeGreaterThanOrEqual(44);
      expect(Math.abs(option.width - geometry.options[0]!.width)).toBeLessThanOrEqual(1);
      expect(option.right).toBeLessThanOrEqual(geometry.root.right);
    }
    // The control reaches 44px to a finger although it is drawn smaller.
    for (const option of await control.getByRole("radio").all())
      expect(await touchHeight(option)).toBeGreaterThanOrEqual(width < 1024 ? 44 : 30);
    // One full-width control under its heading: equal margins, System centered.
    expect(geometry.root.width).toBeLessThanOrEqual(440);
    expect(Math.abs(geometry.group.x - geometry.heading.x)).toBeLessThanOrEqual(1);
    expect(Math.abs((geometry.group.x - geometry.row.x) - (geometry.row.right - geometry.group.right))).toBeLessThanOrEqual(1);
    expect(geometry.group.y - geometry.heading.bottom).toBeGreaterThanOrEqual(8);
    const system = geometry.options[1]!;
    expect(Math.abs((system.x + system.right) - (geometry.group.x + geometry.group.right)) / 2).toBeLessThanOrEqual(1);
    await preferences.screenshot({ path: test.info().outputPath("profile-appearance-alignment.png") });
    // One link to the core files, the same height and edges as the Voice row.
    const voice = (await preferences.getByRole("button", { name: /^Voice/ }).boundingBox())!;
    const files = preferences.getByRole("button", { name: /^Style and core files/ });
    await expect(files).toHaveCount(1);
    const link = (await files.boundingBox())!;
    expect(link.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(link.height - voice.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(link.x - voice.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(link.width - voice.width)).toBeLessThanOrEqual(1);
    await files.click();
    await expect(page.locator("body")).toHaveAttribute("data-core-files-opened", "true");
    for (const label of ["Light", "Dark", "System"]) {
      const option = control.getByRole("radio", { name: label, exact: true });
      await expect(option.getByText(label, { exact: true })).toBeVisible();
      await option.click();
      await expect(option).toHaveAttribute("aria-checked", "true");
      expect(await page.evaluate(() => localStorage.getItem("theme"))).toBe(label.toLowerCase());
    }
    // System sits between Light and Dark, so each arrow reaches its neighbor.
    await control.getByRole("radio", { name: "System" }).press("ArrowRight");
    await expect(control.getByRole("radio", { name: "Dark" })).toBeFocused();
    await expect(control.getByRole("radio", { name: "Dark" })).toHaveAttribute("aria-checked", "true");
    await control.getByRole("radio", { name: "Dark" }).press("ArrowLeft");
    await expect(control.getByRole("radio", { name: "System" })).toBeFocused();
    expect(errors).toEqual([]);
  });
});

test.describe("Profile route controls", () => {
test.use({ hasTouch: true });
test("Profile route controls share one accessible track and retain the selected accent", async ({ page }) => {
  await mount(page, { at: "/one?profile_pane=1&profile_panel=preferences&renderer=controls" });
  const preferences = pane(page).locator("[data-profile-stack-active='true']");
  await expect(preferences.getByText("Appearance", { exact: true })).toBeVisible();
  await expect(preferences.getByRole("radiogroup", { name: "Theme", exact: true })).toBeVisible();
  const controlEdges = await preferences.evaluate(node => {
    const theme = node.querySelector('[role="radiogroup"]')!;
    const appearance = theme.getBoundingClientRect();
    const accent = node.querySelector('[role="combobox"]')!.getBoundingClientRect();
    return { appearance: appearance.right, accent: accent.right,
      appearanceWidth: appearance.width, accentWidth: accent.width,
      appearanceTrackHeight: appearance.height,
      accentTrackHeight: node.querySelector('[data-slot="accent-control-surface"]')!.getBoundingClientRect().height };
  });
  expect(Math.abs(controlEdges.appearance - controlEdges.accent)).toBeLessThanOrEqual(1);
  expect(controlEdges.accentWidth).toBe(138);
  expect(controlEdges.accentWidth).toBe(controlEdges.appearanceWidth);
  const accentTarget = await touchHeight(preferences.getByRole("combobox", { name: "App accent color" }));
  expect(accentTarget).toBeGreaterThanOrEqual(44);
  for (const option of await preferences.getByRole("radiogroup", { name: "Theme" }).getByRole("radio").all()) {
    const optionTarget = await touchHeight(option);
    expect(optionTarget).toBeGreaterThanOrEqual(44);
    // Half a pixel is the probe's own step.
    expect(Math.abs(optionTarget - accentTarget)).toBeLessThanOrEqual(0.5);
  }
  expect(controlEdges.accentTrackHeight).toBe(36);
  expect(controlEdges.accentTrackHeight).toBe(controlEdges.appearanceTrackHeight);
  const accentChoice = preferences.getByRole("combobox", { name: "App accent color" });
  await accentChoice.click();
  await page.getByRole("option", { name: "Molten Gold", exact: true }).click();
  await expect(accentChoice).toContainText("Molten Gold");
  const label = accentChoice.getByText("Molten Gold", { exact: true });
  // Linux's product face is wider; reserve space beyond the local font metric.
  await label.evaluate(node => { (node as HTMLElement).style.letterSpacing = "0.03em"; });
  expect(await label.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await accentChoice.click();
  await page.getByRole("option", { name: "Blue", exact: true }).click();
  await expect(accentChoice).toContainText("Blue");
  await preferences.screenshot({ path: test.info().outputPath("profile-appearance-controls.png") });
});
});

test("Accent stays coherent through repeated selection and Profile close/reopen", async ({ page }) => {
  // Ten full open/menu/selection/close cycles, not one 30s interaction.
  test.setTimeout(60_000);
  const errors = await mount(page, { at: "/one?profile_pane=1&profile_panel=preferences" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const trigger = page.getByRole("combobox", { name: "App accent color" });
  for (let cycle = 0; cycle < 10; cycle += 1) {
    const accent = cycle % 2 === 0 ? "Molten Gold" : "Blue";
    await trigger.click();
    await page.getByRole("option", { name: accent, exact: true }).click();
    await expect(trigger).toContainText(accent);
    if (accent === "Molten Gold") await expect(page.locator("html")).toHaveAttribute("data-accent", "gold");
    else await expect(page.locator("html")).not.toHaveAttribute("data-accent", /.+/);
    await page.getByRole("button", { name: "Close Profile", exact: true }).click();
    await expect(pane(page)).not.toBeVisible();
    await expect(page).not.toHaveURL(/profile_pane=1/);
    await page.getByTestId("open-profile").click();
    await expect(pane(page)).toBeVisible();
    const root = pane(page).locator('[data-profile-stack-screen="root"][data-profile-stack-active="true"]');
    await expect(root).toBeVisible();
    await root.getByRole("button", { name: "Preferences", exact: true }).click();
    await expect(trigger).toContainText(accent);
  }
  expect(errors).toEqual([]);
});

function query(page: Page) {
  return new URL(page.url()).searchParams;
}

for (const order of ["notice-first", "profile-first"] as const) {
  test(`Payments remains clickable with a ${order} release notice`, async ({ page }) => {
    const errors = await mount(page, { at: "/one" });
    const notice = page.getByRole("dialog", { name: "Synthetic release notice", exact: true });
    const events = order === "notice-first"
      ? ["fixture-release-notice", "fixture-open-payouts"]
      : ["fixture-open-payouts", "fixture-release-notice"];
    await page.evaluate((event) => window.dispatchEvent(new Event(event)), events[0]);
    await expect(order === "notice-first" ? notice : pane(page)).toBeVisible();
    await page.evaluate((event) => window.dispatchEvent(new Event(event)), events[1]);
    await expect(pane(page)).toBeVisible();
    await expect(notice).not.toBeVisible();
    const close = page.getByRole("button", { name: "Close Profile", exact: true });
    await expect.poll(() => close.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
    await close.click();
    await expect(pane(page)).not.toBeVisible();
    await expect(page).not.toHaveURL(/profile_pane=1/);
    await expect(notice).toBeVisible();
    await notice.getByRole("button", { name: "Got it", exact: true }).click();
    await expect(notice).not.toBeVisible();
    expect(errors).toEqual([]);
  });
}
for (const width of [390, 1280])
  for (const theme of ["light", "dark"] as const)
    test(`Profile keeps the opaque theme canvas at ${width}px in ${theme}`, async ({ page }, info) => {
      const errors = await mount(page, { width, theme });
      const readCanvas = () => page.evaluate(() => {
        const swatch = document.createElement("div");
        swatch.style.backgroundColor = "var(--background)";
        document.body.append(swatch);
        const color = getComputedStyle(swatch).backgroundColor;
        swatch.remove();
        return { color, route: [getComputedStyle(document.documentElement).backgroundColor, getComputedStyle(document.body).backgroundColor] };
      });
      const before = await readCanvas();
      await page.getByTestId("open-profile").click();
      await expect(page.getByTestId("profile-account-row")).toBeVisible();
      await expect(pane(page)).toHaveCSS("background-color", before.color);
      expect(before.color).toMatch(/^rgb\([^)]+\)$/);
      expect((await readCanvas()).route).toEqual(before.route);
      await pane(page).screenshot({ path: info.outputPath("profile-theme-canvas.png"), animations: "disabled" });
      await pane(page).getByRole("button", { name: "Close Profile", exact: true }).click();
      await expect(pane(page)).not.toBeVisible();
      expect((await readCanvas()).route).toEqual(before.route);
      expect(errors).toEqual([]);
    });

test("Profile root and nested screens share one gutter", async ({ page }) => {
  for (const options of [{ width: 320 }, { width: 393 }, { width: 768 },
    { width: 393, regions: { top: 120, bottom: 280 } },
    { width: 393, regions: { top: 120, bottom: 280, fullWindow: true } }]) {
    const { width, regions } = options;
    await mount(page, { ...options, at: "/one?profile_pane=1" });
    // A visible sheet can still be travelling in from the right. Measure
    // only its settled grid, not the opening animation's translated frame.
    // The pane is flush with the right edge at every width.
    await expect.poll(async () => {
      const frame = await pane(page).boundingBox();
      return frame ? Math.abs(frame.x + frame.width - width) : Number.POSITIVE_INFINITY;
    }).toBeLessThanOrEqual(0.5);
    if (regions) {
      const html = page.locator("html");
      await expect(html).toHaveClass(/native-reserved-chrome/);
      if (regions.fullWindow) await expect(html).toHaveClass(/native-full-window-overlays/);
      else await expect(html).not.toHaveClass(/native-full-window-overlays/);
      expect(await html.evaluate(node => [
        (node as HTMLElement).style.getPropertyValue("--native-overlay-top"),
        (node as HTMLElement).style.getPropertyValue("--native-overlay-bottom"),
      ])).toEqual(regions.fullWindow ? ["0px", "0px"] : ["120px", "280px"]);
      // Full-window native overlays use the entire phone viewport; otherwise
      // the pane sits exactly between the native bars, like every side pane.
      const expected = regions.fullWindow
        ? { top: 0, height: 852, bottom: 852 }
        : { top: 120, height: 452, bottom: 572 };
      await expect.poll(async () => {
        const box = await pane(page).boundingBox();
        return box ? Math.max(
          Math.abs(box.y - expected.top),
          Math.abs(box.height - expected.height),
          Math.abs(box.y + box.height - expected.bottom),
        ) : Number.POSITIVE_INFINITY;
      }).toBeLessThanOrEqual(0.5);
    }
    const cardEdges = () => pane(page).locator("[data-profile-stack-active='true'] [data-slot='settings-group-shell']").first().evaluate(node => {
      const box = node.getBoundingClientRect();
      return { left: box.left, right: box.right };
    });
    const root = await cardEdges();
    await page.getByTestId("profile-account-row").getByRole("button").click();
    await expect(paneTitle(page)).toHaveText(/account/i);
    await expect.poll(async () => Math.abs((await cardEdges()).left - root.left)).toBeLessThanOrEqual(0.5);
    await expect.poll(async () => Math.abs((await cardEdges()).right - root.right)).toBeLessThanOrEqual(0.5);
    await pane(page).getByRole("button", { name: /back/i }).click();
    await page.getByTestId("profile-legal-terms-row").getByRole("button").click();
    const reader = pane(page).getByTestId("legal-reader-terms");
    await expect(reader).toBeVisible();
    await expect.poll(async () => Math.abs((await reader.boundingBox())!.x - root.left)).toBeLessThanOrEqual(0.5);
    const legal = await reader.boundingBox();
    expect(Math.abs(legal!.x - root.left)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(legal!.x + legal!.width - root.right)).toBeLessThanOrEqual(0.5);
  }
});

for (const width of [320, 390, 768, 1440]) test.describe(() => {
  test.use({ hasTouch: width < 1024 });
  test(`Mail reconnect receipt preserves draft and returns focus at ${width}px`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await mount(page, { width });
    const draft = page.getByRole("textbox", { name: "Chat draft" });
    await draft.fill("Keep this draft and conversation");
    const original = await draft.elementHandle();
    const receipt = page.getByRole("region", { name: "Mail read details" });
    await expect(receipt).toHaveText(/Reconnect Gmail to continue/);
    // The receipt names the connector and what the person will do there.
    const button = receipt.getByRole("button", { name: "Review Gmail access" });
    const bounds = (await button.boundingBox())!;
    // Full touch size on phones and tablets; the compact 32px pill for a mouse.
    expect(bounds.height + 0.0001).toBeGreaterThanOrEqual(width < 1024 ? 44 : 32);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    await button.click();
    await expect(paneTitle(page)).toHaveText("Gmail");
    await page.getByRole("button", { name: "Close Profile", exact: true }).click();
    await expect(pane(page)).not.toBeVisible();
    await expect(button).toBeFocused();
    await expect(draft).toHaveValue("Keep this draft and conversation");
    expect(await original!.evaluate((element) => element.isConnected)).toBe(true);
    await expect(page.getByTestId("stream")).toHaveText("Streaming turn 1");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    await testInfo.attach("Mail reconnect receipt", { body: await page.screenshot({ path: testInfo.outputPath("mail-receipt.png") }), contentType: "image/png" });
  });
});

test("Legal opens in place in the Profile pane and Back returns to Profile", async ({ page }) => {
  const errors = await mount(page, { at: "/one" });
  await page.getByTestId("open-profile").click();
  await expect(pane(page)).toBeVisible();

  await page.getByTestId("profile-legal-terms-row").getByRole("button").click();
  await expect(paneTitle(page)).toHaveText("Terms of Use");
  await expect(pane(page).getByTestId("legal-reader-terms")).toBeVisible();
  // Still the screen under the pane; never the public page.
  expect(new URL(page.url()).pathname).toBe("/one");
  expect(query(page).get("profile_panel")).toBe("legal");
  expect(query(page).get("profile_detail")).toBe("terms");

  // The other document swaps in place, without stacking a history entry.
  await pane(page).getByTestId("legal-reader-open-privacy").getByRole("button").click();
  await expect(paneTitle(page)).toHaveText("Privacy Policy");
  expect(query(page).get("profile_detail")).toBe("privacy");

  await page.getByRole("button", { name: "Back in Profile" }).click();
  await expect(paneTitle(page)).toHaveText("Profile");
  await expect(
    pane(page).locator("[data-profile-stack-active='true']").getByTestId("profile-legal-terms-row"),
  ).toBeVisible();
  expect(query(page).get("profile_panel")).toBeNull();
  expect(new URL(page.url()).pathname).toBe("/one");
  expect(errors).toEqual([]);
});

test("a direct Legal address climbs to the Legal section, then Profile", async ({ page }) => {
  await mount(page, { at: "/one?profile_pane=1&profile_panel=legal&profile_detail=privacy" });
  await expect(paneTitle(page)).toHaveText("Privacy Policy");
  await page.getByRole("button", { name: "Back in Profile" }).click();
  await expect(paneTitle(page)).toHaveText("Legal");
  await expect(
    pane(page).locator("[data-profile-stack-active='true']").getByTestId("profile-legal-privacy-row"),
  ).toBeVisible();
});

registerProfileConnectorNavigation(mount);

test("Connector pane text uses the Profile account scale", async ({ page }) => {
  await mount(page, { at: "/?profile_pane=1&profile_panel=connectors" });
  const size = (selector: string) =>
    pane(page).locator(selector).first().evaluate((element) => getComputedStyle(element).fontSize);

  await expect(pane(page).getByTestId("private-connector-row-calendar")).toBeVisible();
  expect(await size('[data-testid="private-google-connectors"] [data-slot="settings-group-heading"]')).toBe("11px");
  expect(await size('[data-testid="private-connector-row-calendar"] [data-slot="settings-row-title"]')).toBe("14px");
  expect(await size('[data-testid="private-connector-row-calendar"] [data-slot="settings-row-description"]')).toBe("12px");

  await mount(page, {
    at: "/?profile_pane=1&profile_panel=connectors&profile_detail=connector:calendar",
  });
  const detail = pane(page).locator('[data-connector-detail="calendar"]');
  await expect(detail).toBeVisible();
  expect(await size('[data-connector-detail="calendar"] [data-slot="settings-row-title"]')).toBe("14px");
  expect(await size('[data-connector-detail="calendar"] [data-slot="settings-row-description"]')).toBe("12px");
});

for (const regions of [undefined, { top: 120, bottom: 149, fullWindow: true }, { top: 120, bottom: 149 }]) {
  test(`Connectors header clears the iOS status bar with ${regions?.fullWindow ? "full-window" : regions ? "reserved" : "web"} chrome`, async ({ page }) => {
    await mount(page, { at: "/?profile_pane=1&profile_panel=connectors", nativeIos: true, regions });
    await expect(paneTitle(page)).toHaveText("Connectors");
    const headerControls = [
      paneTitle(page),
      pane(page).getByRole("button", { name: "Back in Profile" }),
      pane(page).getByRole("button", { name: "Close Profile" }),
    ];
    for (const control of headerControls) {
      const frame = await control.boundingBox();
      expect(frame, "The header control must be rendered").not.toBeNull();
      expect(frame!.y, "The header control must clear the published 59px status area").toBeGreaterThanOrEqual(59);
    }
  });
}

test("Back from Connectors opened in chat returns to the chat", async ({ page }) => {
  await mount(page, { at: "/" });
  await page.getByTestId("chat-open-connectors").click();
  await expect(paneTitle(page)).toHaveText("Connectors");
  await page.getByRole("button", { name: "Back in Profile" }).click();
  await expectProfilePaneClosed(page);
  expect(query(page).get("profile_pane")).toBeNull();
  await expect(page.getByTestId("host-screen")).toBeVisible();
});

for (const at of ["/?profile_pane=1&profile_panel=connectors", "/one?profile_pane=1&profile_panel=connectors"]) {
  test(`a connector sign-in return (${at.split("?")[0]}) lands on Connectors in the pane`, async ({ page }) => {
    await mount(page, { at });
    await expect(paneTitle(page)).toHaveText("Connectors");
    await expect(pane(page).getByTestId("private-connector-row-drive")).toBeVisible();
    await expect(page.getByRole("button", { name: "Close connectors" })).toHaveCount(0);
  });
}

for (const width of [320, 393, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    for (const type of ["terms", "privacy"] as const) {
    test(`the in-pane ${type} reader is symmetric on the 4pt grid at ${width}px ${theme}`, async ({ page }) => {
      const errors = await mount(page, {
        width,
        theme,
        at: `/one?profile_pane=1&profile_panel=legal&profile_detail=${type}`,
      });
      const reader = pane(page).getByTestId(`legal-reader-${type}`);
      await expect(reader).toBeVisible();
      assertReaderGeometry(await readerGeometry(page), `${width}px ${theme}`);
      const typography = await reader.evaluate(article => {
        const size = (selector: string) => [...article.querySelectorAll(selector)].map(node => getComputedStyle(node).fontSize);
        const weights = (selector: string) => [...article.querySelectorAll(selector)].map(node => getComputedStyle(node).fontWeight);
        // The same production markup outside Profile keeps the public scale.
        const publicArticle = article.cloneNode(true) as HTMLElement;
        document.body.appendChild(publicArticle);
        const publicBody = getComputedStyle(publicArticle.querySelector('.ui-text-body')!).fontSize;
        const publicHeading = getComputedStyle(publicArticle.querySelector('.ui-text-section-title')!).fontSize;
        publicArticle.remove();
        return { body: size('.ui-text-body'), headings: size('.ui-text-section-title, .ui-text-headline'),
          weights: weights('.ui-text-section-title, .ui-text-headline'),
          metadata: getComputedStyle(article.querySelector('[data-testid="legal-reader-meta"]')!).fontSize,
          publicBody, publicHeading };
      });
      expect(typography.body.length).toBeGreaterThan(0);
      expect(typography.body.every(size => size === "13px")).toBe(true);
      expect(typography.headings.every(size => size === "13px")).toBe(true);
      expect(typography.weights.every(weight => weight === "600")).toBe(true);
      expect(typography.metadata).toBe("12px");
      expect(typography.publicBody).toBe("14px");
      // Public section headings retain the larger responsive foundation role.
      expect(parseFloat(typography.publicHeading)).toBeGreaterThanOrEqual(22);
      // CI's Linux faces set wider than a Mac. Widen on purpose.
      await page.addStyleTag({ content: "[data-legal-document] *{letter-spacing:0.03em}" });
      assertReaderGeometry(await readerGeometry(page), `${width}px ${theme} widened`);
      expect(errors).toEqual([]);
    });
    }

    test(`request pricing has no inner divider and compact spacing at ${width}px ${theme}`, async ({ page }) => {
      const errors = await mount(page, { width, theme, at: "/one?profile_pane=1&profile_panel=request-pricing" });
      const pricing = pane(page).getByRole("region", { name: "Request pricing" });
      const field = pricing.getByRole("textbox", { name: "Default price (USD)" });
      await expect(field).toBeVisible();
      const geometry = await pricing.evaluate(root => {
        const form = root.querySelector("form")!;
        const firstRow = root.querySelector('[data-row-layout="settings"]')!;
        const rowGrid = firstRow.querySelector(':scope > .grid')!;
        const description = firstRow.querySelector('[data-slot="settings-row-description"]')!.getBoundingClientRect();
        const label = form.querySelector("label")!.getBoundingClientRect();
        return { formBorder: getComputedStyle(form).borderTopWidth, rowBorder: getComputedStyle(firstRow).borderBottomWidth,
          separator: getComputedStyle(firstRow, "::after").content, rowPadding: getComputedStyle(rowGrid).paddingTop,
          labelGap: label.top - description.bottom,
          overflow: root.scrollWidth > root.clientWidth };
      });
      expect(geometry.formBorder).toBe("0px");
      expect(geometry.rowBorder).toBe("0px");
      expect(geometry.separator).toBe("none");
      expect(geometry.rowPadding).toBe("4px");
      expect(geometry.labelGap).toBeGreaterThanOrEqual(0);
      expect(geometry.labelGap).toBeLessThanOrEqual(8);
      expect(geometry.overflow).toBe(false);
      await expect(pricing.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
      await field.fill("0.49");
      await expect(pricing.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
      await field.fill("0.50");
      await expect(pricing.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
      expect(errors).toEqual([]);
      if (width === 393 && theme === "light") await pricing.screenshot({ path: test.info().outputPath("request-pricing.png") });
    });
  }
}

// Review renders for the founder, written only when LEGAL_RENDER_DIR is set.
test.describe("review renders", () => {
  test.skip(!process.env.LEGAL_RENDER_DIR, "set LEGAL_RENDER_DIR to write review renders");
  for (const [width, theme] of [[393, "light"], [393, "dark"], [820, "light"], [1440, "light"]] as const) {
    test(`pane renders at ${width}px ${theme}`, async ({ page }) => {
      const dir = process.env.LEGAL_RENDER_DIR!;
      for (const [name, at] of [
        ["pane-preferences", "/one?profile_pane=1&profile_panel=preferences"],
        ["pane-legal-terms", "/one?profile_pane=1&profile_panel=legal&profile_detail=terms"],
        ["pane-legal-section", "/one?profile_pane=1&profile_panel=legal"],
        ["pane-connectors", "/?profile_pane=1&profile_panel=connectors"],
      ] as const) {
        await mount(page, { width, theme, at });
        await expect(pane(page)).toBeVisible();
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(dir, `${name}-${width}-${theme}.png`) });
      }
    });
  }
});
