import { expect, test, type Page } from "./helpers/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertCompactChatChrome, assertComposerSendTarget } from "./fixtures/bottom-chrome-assertions";

import {
  awaitProductFont,
  productFontStyle,
  stripAppFontFaces,
} from "./fixtures/product-font";

/**
 * The "Talk to One" bar and the navigation bar under it are ONE column.
 *
 * Founder report, 2026-09-29: "talk to one bar and the bottom bar width is not
 * the same". They had two width sources and two gutter formulas: the voice
 * bar capped at `--app-agent-bar-max-width` (34rem) inside `100vw - 2rem`, the
 * navigation at `--app-bottom-shell-max-width` (760px)
 * inside `100vw - 1.5rem`, re-capped at `100vw - 2rem`, and a /one/location
 * frame of 45rem on top. On a phone the caps happened to coincide; from about
 * 576px up the two pills parted (544px over 736px at 768, 544px over 640px at
 * 1440), and `100vw` counted a desktop scrollbar the shell never covers.
 *
 * This renders the production `AppBottomShell` (the command bar, the One Live
 * Voice dock, and its expanded conversation panel) and holds the left and
 * right edges of both bars equal within half a pixel at every supported
 * width, light and dark, on the web and in the native iOS inset model, with
 * the keyboard up, and again with every label widened, because CI's Linux
 * fonts set about 1.5px wider than a Mac.
 *
 * Set BOTTOM_CHROME_SHOT_DIR to also capture screenshots.
 */

const WIDTHS = [320, 375, 393, 430, 768, 1440] as const;
const EDGE_TOLERANCE_PX = 0.5;

type Variant = {
  name: string;
  html: Record<string, string>;
  htmlClass?: string;
  /** The widths this state exists at. */
  widths?: readonly number[];
};

const VARIANTS: Variant[] = [
  { name: "web command bar", html: {} },
  { name: "web live voice", html: { agent: "live" } },
  {
    name: "live voice expanded",
    html: { agent: "live", voice: "expanded" },
  },
  { name: "command bar working", html: { command: "working" } },
  { name: "location route", html: { path: "/one/location" } },
  { name: "native ios DOM fallback", html: {}, htmlClass: "native-ios" },
  {
    // The native shell keeps the chrome while the keyboard is up (it simply
    // covers it); the mobile-web fade is a separate, opacity-only rule.
    name: "native keyboard up",
    html: {},
    htmlClass: "native-ios native-keyboard-inset kb-open",
  },
];

let script: string;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "bottom-chrome-width-"));
  const boundaries = path.join(root, "e2e/fixtures/bottom-shell-boundaries.tsx");
  await build({
    configFile: false,
    logLevel: "error",
    oxc: { jsx: { runtime: "automatic" } },
    plugins: [
      {
        name: "fixture-css-candidates",
        transform(source, id) {
          if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id))
            for (const candidate of scanner.scanFiles([
              { content: source, extension: "tsx" },
            ]))
              candidates.add(candidate);
        },
      },
    ],
    resolve: {
      alias: [
        ...[
          "next/navigation",
          "@/hooks/use-auth",
          "@/lib/vault/vault-context",
          "@/lib/consent/use-consent-pending-summary-count",
          "@/lib/feed/use-feed-unread-count",
          "@/lib/one-voice/readiness",
          "@/components/one-voice/voice-session-provider",
          "@/components/one-voice/tool-result-card",
          "@/components/one-location/onboarding/location-onboarding-interaction-surface",
        ].map((find) => ({ find, replacement: boundaries })),
        {
          find: /^(\.\/|@\/components\/agent\/)location-command-provider$/,
          replacement: boundaries,
        },
        {
          find: /^(\.\/|@\/components\/one-voice\/)tool-result-card$/,
          replacement: boundaries,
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
        entry: path.join(root, "e2e/fixtures/bottom-shell.tsx"),
        name: "Fixture",
        formats: ["iife"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = fs.readFileSync(path.join(outDir, "fixture.js"), "utf8");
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
        return {
          path: file,
          base: path.dirname(file),
          content: fs.readFileSync(file, "utf8"),
        };
      },
    },
  );
  css =
    stripAppFontFaces(compiler.build([...candidates])) +
    productFontStyle() +
    fs
      .readdirSync(outDir)
      .filter((name) => name.endsWith(".css"))
      .map((name) => fs.readFileSync(path.join(outDir, name), "utf8"))
      .join("\n");
});

async function open(page: Page, width: number, dark: boolean, variant: Variant, errors: string[]) {
  await page.setViewportSize({ width, height: 844 });
  const attributes = Object.entries(variant.html)
    .map(
      ([key, value]) =>
        `data-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${value}"`,
    )
    .join(" ");
  const htmlClass = [dark ? "dark" : "", variant.htmlClass ?? ""].join(" ").trim();
  const url = "http://localhost/bottom-chrome-width";
  await page.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html class="${htmlClass}" ${attributes}><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${css}</style></head><body><div id="root"></div></body></html>`,
    }),
  );
  await page.goto(url);
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
  try {
    await page.locator("[data-testid='one-voice-agent-bar']").waitFor({ timeout: 5_000 });
  } catch (error) {
    throw new Error(`Bottom shell did not mount: ${errors.join(" | ") || String(error)}`);
  }
  await page.locator(".kai-bottom-nav-pill").waitFor();
  if (variant.html.voice === "expanded")
    await page.locator("[data-testid='one-voice-panel']").waitFor();
}

for (const width of [320, 393, 768]) {
  test(`color value and dropdown share one bounded control at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    await open(page, width, false, { name: "public preferences fallback", html: { preferences: "true" } }, errors);
    const trigger = page.getByRole("combobox", { name: "App accent color" });
    await expect(trigger).toHaveText("Blue");
    const before = await trigger.boundingBox();
    expect(before!.height).toBeGreaterThanOrEqual(44);
    await trigger.click();
    await page.getByRole("option", { name: "Molten Gold" }).click();
    await expect(trigger).toHaveText("Molten Gold");
    const frame = await trigger.boundingBox();
    const label = await trigger.getByText("Molten Gold").boundingBox();
    expect(label!.x).toBeGreaterThanOrEqual(frame!.x);
    expect(label!.x + label!.width).toBeLessThanOrEqual(frame!.x + frame!.width + 0.5);
    expect(frame!.x).toBeGreaterThanOrEqual(0);
    expect(frame!.x + frame!.width).toBeLessThanOrEqual(width);
    expect(frame!.width).toBe(before!.width);
    expect(errors).toEqual([]);
  });
}

for (const dark of [false, true]) test(`the Feed count is read in words and moves nothing (${dark ? "dark" : "light"})`, async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const nav = page.locator(".kai-bottom-nav-pill");
  for (const width of [320, 390, 1280]) {
    await open(page, width, dark, { name: "nothing unread", html: {} }, errors);
    const quiet = nav.getByRole("radio", { name: "Feed", exact: true });
    const before = (await quiet.boundingBox())!;
    for (const [unread, shown] of [["3", "3"], ["12", "12"], ["128", "99+"]] as const) {
      await open(page, width, dark, { name: "unread", html: { unread } }, errors);
      const feed = nav.getByRole("radio", { name: `Feed, ${unread} unread`, exact: true });
      const badge = feed.getByText(shown, { exact: true });
      await expect(badge).toBeVisible();
      const frame = (await feed.boundingBox())!, mark = (await badge.boundingBox())!;
      for (const edge of ["x", "y", "width", "height"] as const) expect(Math.abs(frame[edge] - before[edge])).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
      expect(mark.x).toBeGreaterThanOrEqual(frame.x);
      expect(mark.x + mark.width).toBeLessThanOrEqual(frame.x + frame.width);
      expect(mark.y).toBeGreaterThanOrEqual(frame.y);
      // The count never sits on the word it counts for.
      const word = await feed.evaluate(element => {
        const text = [...element.querySelectorAll("span")].flatMap(span => [...span.childNodes]).find(node => node.nodeType === Node.TEXT_NODE && node.textContent === "Feed")!;
        const range = document.createRange();
        range.selectNodeContents(text);
        const { left, right, top, bottom } = range.getBoundingClientRect();
        return { left, right, top, bottom };
      });
      const across = Math.min(word.right, mark.x + mark.width) - Math.max(word.left, mark.x);
      const down = Math.min(word.bottom, mark.y + mark.height) - Math.max(word.top, mark.y);
      expect(across > 1 && down > 3, `${shown} covers the label at ${width}px`).toBe(false);
      const shotDir = process.env.BOTTOM_CHROME_SHOT_DIR;
      if (shotDir) {
        fs.mkdirSync(shotDir, { recursive: true });
        await nav.screenshot({ path: path.join(shotDir, `feed-${unread}-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
      }
    }
  }
  expect(errors).toEqual([]);
});

for (const dark of [false, true]) test(`shared dock retains mode materials and input identity with aligned edges and keyboard clearance (${dark ? "dark" : "light"})`, async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  for (const width of [320, 393, 768]) {
    await open(page, width, dark, { name: "shared text dock", html: { composer: "true", path: "/" } }, errors);
    const dock = page.locator("[data-agent-dock-surface]");
    const input = page.getByRole("textbox", { name: "Message One" });
    await expect(input).toBeVisible();
    await assertCompactChatChrome(page, width, dark);
    const retainedBar = await dock.elementHandle();
    const retainedInput = await input.elementHandle();
    const measureInput = () => input.evaluate(node => {
      const field = node as HTMLTextAreaElement;
      const frame = field.getBoundingClientRect();
      const surface = field.closest("[data-agent-dock-surface]")!.getBoundingClientRect();
      return {
        height: frame.height, contentHeight: field.scrollHeight,
        within: frame.left >= surface.left && frame.right <= surface.right,
        radius: getComputedStyle(field).borderRadius,
      };
    });
    await input.fill(Array.from({ length: 30 }, (_, i) => `Line ${i + 1}: ${"wrappedtext".repeat(8)}`).join("\n"));
    const multiline = await measureInput();
    expect(multiline.within).toBe(true);
    // CSS transforms can introduce subpixel floating-point noise (160.00006px).
    expect(Math.round(multiline.height)).toBeLessThanOrEqual(160);
    expect(multiline.contentHeight).toBeGreaterThan(multiline.height);
    expect(multiline.radius).toBe("0px");
    const sendFrame = await page.getByRole("button", { name: "Send message" }).boundingBox();
    const inputFrame = await input.boundingBox();
    expect(inputFrame!.x + inputFrame!.width).toBeLessThanOrEqual(sendFrame!.x);
    expect(sendFrame!.width).toBeGreaterThanOrEqual(44);
    await input.fill("");
    expect((await measureInput()).height).toBeLessThanOrEqual(48);
    // The multiline input shrinks with a transition. Compare settled route
    // frames rather than capturing an intermediate height during that shrink.
    await expect.poll(() => dock.evaluate(node =>
      node.getAnimations({ subtree: true }).filter(animation => animation.playState === "running").length,
    )).toBe(0);
    const emptyTextFrame = await dock.boundingBox();
    const material = () => dock.evaluate(node => {
      const style = getComputedStyle(node);
      return { radius: style.borderRadius, background: style.backgroundColor, border: style.borderWidth };
    });
    const textMaterial = await material();
    await page.getByTestId("fixture-route").click();
    await expect(input).toHaveCount(0);
    await expect.poll(async () => {
      const frame = await dock.boundingBox();
      return Math.max(...(["x", "y", "width", "height"] as const)
        .map(key => Math.abs(emptyTextFrame![key] - frame![key])));
    }, { message: "Route handoff must settle to the identical Agent Bar frame" }).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    // Voice and writing share the same translucent material. Geometry and
    // the outer host are retained when handing off between input modes.
    const voiceMaterial = await material();
    expect(voiceMaterial.radius).toBe(textMaterial.radius);
    expect(voiceMaterial.border).toBe(textMaterial.border);
    expect(voiceMaterial.background).toBe(textMaterial.background);
    expect(await dock.evaluate((node, original) => node === original, retainedBar)).toBe(true);
    await page.getByTestId("fixture-route").click();
    await expect(input).toBeVisible();
    expect(await material()).toEqual(textMaterial);
    // Routes retain the outer surface, not an unmounted route's textarea.
    await retainedInput?.dispose();
    const currentInput = await input.elementHandle();
    await input.fill("Unsent synthetic draft");
    const barFrame = await dock.boundingBox();
    const navFrame = await page.locator(".kai-bottom-nav-pill").boundingBox();
    expect(Math.abs(barFrame!.x - navFrame!.x)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    expect(Math.abs(barFrame!.width - navFrame!.width)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    await assertComposerSendTarget(page);
    const shotDir = process.env.BOTTOM_CHROME_SHOT_DIR;
    if (shotDir && width === 393) {
      fs.mkdirSync(shotDir, { recursive: true });
      await page.screenshot({ path: path.join(shotDir, "shared-chat-dock-393.png"), animations: "disabled" });
    }
    await page.getByTestId("fixture-mode").click();
    await expect(input).toBeHidden();
    await page.getByTestId("fixture-mode").click();
    await expect(input).toHaveValue("Unsent synthetic draft");
    expect(await input.evaluate((node, original) => node === original, currentInput)).toBe(true);
    expect(await dock.evaluate((node, original) => node === original, retainedBar)).toBe(true);
    await page.evaluate(() => {
      document.documentElement.classList.add("native-keyboard-inset", "kb-open");
      document.documentElement.style.setProperty("--kb-height", "280px");
    });
    await expect(page.locator("[data-bottom-shell-navigation-slot]")).toBeHidden();
    await expect.poll(async () => {
      const frame = await input.boundingBox();
      return frame ? Math.round(844 - 280 - frame.y - frame.height) : -1;
    }).toBeGreaterThanOrEqual(7);
    await expect.poll(async () => {
      const frame = await dock.boundingBox();
      return frame ? Math.round(844 - 280 - frame.y - frame.height) : -1;
    }).toBeLessThanOrEqual(9);
    await page.evaluate(() => {
      document.documentElement.classList.remove("native-keyboard-inset", "kb-open");
      document.documentElement.style.removeProperty("--kb-height");
    });
    await expect.poll(async () => {
      const frame = await dock.boundingBox();
      return Math.max(...(["x", "y", "width", "height"] as const)
        .map(key => Math.abs(barFrame![key] - frame![key])));
    }, { message: "Keyboard dismissal must restore the retained dock frame" }).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    await page.getByTestId("fixture-route").click();
    await expect(input).toHaveCount(0);
    expect(await dock.evaluate((node, original) => node === original, retainedBar)).toBe(true);
    expect(errors).toEqual([]);
    await currentInput?.dispose();
    await retainedBar?.dispose();
  }
});

test("Chat uses desktop edge controls and a right-edge Profile drawer with a centered dock", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  for (const [width, dark] of [
    [393, false], [768, false], [1023, false], [1024, false], [1470, false],
    [393, true], [1470, true],
  ] as const) {
    await open(page, width, dark, {
      name: "Chat workspace",
      html: { composer: "true", chatWidthProof: "true", path: "/" },
    }, errors);
    await page.addStyleTag({ content: `
      .agent-chat-transcript-scroll { overflow-y: scroll; scrollbar-width: auto; }
      .agent-chat-transcript-scroll::-webkit-scrollbar { width: 15px; }
    ` });
    const frame = await page.evaluate(() => {
      const profile = document.querySelector('[data-native-panel-group="profile"]')!;
      const pane = profile.getBoundingClientRect().toJSON();
      const preview = document.querySelector("[data-profile-preview]")!.getBoundingClientRect().toJSON();
      const actions = Array.from(
        document.querySelectorAll('[data-agent-chat-header-region="actions"] button'),
        (control) => control.getBoundingClientRect().toJSON(),
      );
      const [transcript, composer, navigation] = [
        ".agent-chat-transcript-column", "[data-agent-dock-surface='text']", ".kai-bottom-nav-pill",
      ].map(selector => document.querySelector(selector)!.getBoundingClientRect().toJSON());
      return {
        header: {
          left: document.querySelector('[aria-label="Open history"]')!.getBoundingClientRect().left,
          right: actions[2].right,
        },
        actions,
        pane,
        preview,
        transcript,
        composer,
        navigation,
        closeControls: {
          left: document.querySelector("[data-agent-history-close]")!.getBoundingClientRect().left,
          right: document.querySelector('[data-native-panel-group="profile"] .profile-pane-close')!.getBoundingClientRect().right,
        },
        paneOffsets: {
          historyDetail: document.querySelector("[data-chat-detail-pane]")!.getBoundingClientRect().left
            - document.querySelector("[data-agent-history-drawer]")!.getBoundingClientRect().left,
        },
      };
    });
    expect(Math.abs(frame.paneOffsets.historyDetail)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    expect(Math.abs(frame.preview.right - frame.pane.right)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    if (width < 640) {
      expect(frame.pane.right).toBeCloseTo(width);
      expect(frame.pane.width).toBeCloseTo(width);
    }
    if (width >= 1024) {
      expect(frame.header.left).toBeCloseTo(24);
      expect(frame.header.right).toBeCloseTo(width - 24);
      expect(frame.actions[0].right).toBeLessThan(frame.actions[1].left);
      expect(frame.actions[1].right).toBeLessThan(frame.actions[2].left);
      expect(frame.pane.right).toBeCloseTo(width);
      expect(frame.pane.width).toBeCloseTo(430);
      expect(frame.preview.width).toBeCloseTo(frame.pane.width);
      expect(Math.abs(frame.pane.top)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
      expect(Math.abs(frame.pane.bottom - 844)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    }
    for (const edge of ["left", "right"] as const) {
      expect(Math.abs(frame.closeControls[edge] - frame.header[edge]), `close ${edge} at ${width}px`)
        .toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
      const aligned = width < 1024 ? ["header", "transcript", "composer"] as const : ["transcript", "composer"] as const;
      for (const slot of aligned) {
        expect(Math.abs(frame[slot][edge] - frame.navigation[edge]), `${slot} ${edge} at ${width}px`)
          .toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
      }
    }
  }
  expect(errors).toEqual([]);
});

for (const dark of [false, true]) {
  test(`Messages footer matches the shared centered frame in ${dark ? "dark" : "light"} mode`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    for (const width of [320, 768, 1191, 1440]) {
      await open(page, width, dark, { name: "Location", html: { path: "/one/location" } }, errors);
      const reference = await page.locator(".kai-bottom-nav-pill").boundingBox();
      expect(reference).not.toBeNull();
      for (const composer of [false, true]) {
        const label = `${width}px Messages ${composer ? "conversation" : "inbox"}`;
        await open(page, width, dark, {
          name: label,
          html: { path: "/one/messages", reserveFullDock: "true", composer: String(composer) },
        }, errors);
        assertOneColumn(await measure(page), label);
        const navigation = await page.locator(".kai-bottom-nav-pill").boundingBox();
        expect(navigation).not.toBeNull();
        for (const dimension of ["x", "y", "width", "height"] as const) {
          expect.soft(Math.abs(navigation![dimension] - reference![dimension]), `${label}: shared ${dimension}`)
            .toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
        }
        const viewportWidth = await page.evaluate(() => document.documentElement.clientWidth);
        expect.soft(Math.abs(navigation!.x + navigation!.width / 2 - viewportWidth / 2), `${label}: viewport center`)
          .toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        if (width === 1191 && composer) {
          await page.screenshot({ path: testInfo.outputPath(`messages-footer-${dark ? "dark" : "light"}.png`) });
        }
      }
    }
    // Prove the diagnostic detects the removed split-pane offset.
    await page.addStyleTag({ content: "[data-messages-dock] { padding-inline-start: calc(var(--app-messages-sidebar-width) + var(--app-bottom-shell-inline-inset)); }" });
    const shifted = await page.locator(".kai-bottom-nav-pill").boundingBox();
    expect(Math.abs(shifted!.x + shifted!.width / 2 - 1440 / 2)).toBeGreaterThan(10);
    expect(errors).toEqual([]);
  });
}

test("Messages dock remains above the keyboard when the transcript reserves the full shell", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  for (const width of [320, 393, 768]) {
    await open(page, width, false, { name: "Messages dock", html: { composer: "true", reserveFullDock: "true" } }, errors);
    const input = page.getByRole("textbox", { name: "Message One" });
    await expect(input).toBeVisible();
    const agentSlot = page.locator("[data-bottom-shell-agent-slot]");
    expect(await agentSlot.evaluate(node => getComputedStyle(node).translate)).toMatch(/^(0px|none)$/);
    for (const mode of ["native-inset", "mobile-web", "resized-viewport"]) {
      const resized = mode === "resized-viewport";
      await page.setViewportSize({ width, height: resized ? 564 : 844 });
      await page.evaluate(({ mode, resized }) => {
        document.documentElement.classList.remove("native-keyboard-inset", "kb-resizes");
        document.documentElement.classList.add("kb-open");
        if (mode === "native-inset") document.documentElement.classList.add("native-keyboard-inset");
        if (resized) document.documentElement.classList.add("kb-resizes");
        document.documentElement.style.setProperty("--kb-height", resized ? "0px" : "280px");
      }, { mode, resized });
      await expect(input).toBeVisible();
      await expect(page.locator("[data-bottom-shell-navigation-slot]")).toBeHidden();
      const clearance = async () => {
        const frame = await page.locator("[data-agent-dock-surface]").boundingBox();
        return frame ? Math.round(564 - frame.y - frame.height) : -1;
      };
      await expect.poll(clearance).toBeGreaterThanOrEqual(7);
      await expect.poll(clearance).toBeLessThanOrEqual(9);
    }
    await page.locator("[data-messages-dock]").evaluate(node => node.setAttribute("data-native-agent-dock", "true"));
    await page.evaluate(() => {
      document.documentElement.classList.remove("kb-resizes");
      document.documentElement.classList.add("native-keyboard-inset");
      document.documentElement.style.setProperty("--kb-height", "280px");
    });
    expect(await agentSlot.evaluate(node => getComputedStyle(node).translate)).toBe("none");
    expect(errors).toEqual([]);
  }
});

test("Messages inbox hides its idle launcher while the search keyboard is open", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await open(page, 320, false, { name: "Messages inbox", html: { reserveFullDock: "true" } }, errors);
  const agentSlot = page.locator("[data-bottom-shell-agent-slot]");
  await expect(agentSlot).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.classList.add("kb-open");
    document.documentElement.style.setProperty("--kb-height", "280px");
  });
  await expect(agentSlot).toBeHidden();
  // Live voice and command surfaces publish engagement on their own shell.
  // Their cancellation controls remain accessible during inbox search.
  await agentSlot.locator('[data-ui-role="talk-to-one"]').evaluate(node => node.setAttribute("data-command-active", "true"));
  await expect(agentSlot).toBeVisible();
  await agentSlot.locator('[data-ui-role="talk-to-one"]').evaluate(node => node.removeAttribute("data-command-active"));
  await expect(agentSlot).toBeHidden();
  await page.evaluate(() => document.documentElement.classList.remove("kb-open"));
  await expect(agentSlot).toBeVisible();
  expect(errors).toEqual([]);
});

type Edges = { left: number; right: number; width: number };
type Measure = {
  voice: Edges;
  navigation: Edges;
  panel: Edges | null;
  shell: Edges;
};

function measure(page: Page): Promise<Measure> {
  return page.evaluate(() => {
    const edges = (element: Element | null) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { left: box.left, right: box.right, width: box.width };
    };
    return {
      voice: edges(document.querySelector("[data-testid='one-voice-agent-bar']"))!,
      navigation: edges(document.querySelector(".kai-bottom-nav-pill"))!,
      panel: edges(document.querySelector("[data-testid='one-voice-panel']")),
      shell: edges(document.querySelector("[data-app-bottom-shell]"))!,
    };
  });
}

function assertOneColumn(measured: Measure, label: string) {
  const { voice, navigation, panel, shell } = measured;
  const detail = `${label}: Talk to One ${voice.left.toFixed(2)}..${voice.right.toFixed(2)} (${voice.width.toFixed(2)}px), navigation ${navigation.left.toFixed(2)}..${navigation.right.toFixed(2)} (${navigation.width.toFixed(2)}px)`;
  expect.soft(Math.abs(voice.left - navigation.left), `${detail}: left edges`).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  expect.soft(Math.abs(voice.right - navigation.right), `${detail}: right edges`).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  expect.soft(navigation.width, `${label}: 760px maximum`).toBeLessThanOrEqual(760 + EDGE_TOLERANCE_PX);
  if (shell.width >= 792) {
    expect.soft(Math.abs(navigation.width - 760), `${label}: full desktop width`).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  }
  if (panel) {
    expect.soft(Math.abs(panel.left - navigation.left), `${label}: voice panel left edge`).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    expect.soft(Math.abs(panel.right - navigation.right), `${label}: voice panel right edge`).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  }
  // The column is centred in the shell it lives in: equal insets both sides.
  const leftInset = navigation.left - shell.left;
  const rightInset = shell.right - navigation.right;
  expect.soft(Math.abs(leftInset - rightInset), `${label}: insets ${leftInset.toFixed(2)} / ${rightInset.toFixed(2)}`).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  // Never flush to the screen edge on a phone.
  expect.soft(leftInset, `${label}: left inset`).toBeGreaterThanOrEqual(12);
}

for (const width of [393, 1440])
  for (const dark of [false, true])
    for (const profile of [false, true])
      test(`navigation uses its accent immediately: ${width}px ${dark ? "dark" : "light"} ${profile ? "profile" : "standard"}`, async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await open(page, width, dark, VARIANTS[0], errors);
        if (profile) {
          await page.locator("[data-fixture-page]").evaluate((element) => {
            element.classList.add("profile-account-content");
          });
        }
        const selected = page.getByRole("radio", { name: "Connect" });
        const accent = await selected.evaluate((element) => getComputedStyle(element).color);
        for (const label of ["One", "Dashboard", "Feed"]) {
          const button = page.getByRole("radio", { name: label });
          await button.hover();
          await page.mouse.down();
          const pressed = await button.evaluate((element) => ({
            color: getComputedStyle(element).color,
            transitions: getComputedStyle(element).transitionProperty,
          }));
          expect(pressed.color, `${label} press color`).toBe(accent);
          expect(pressed.transitions).not.toMatch(/color|all/);
          await page.mouse.move(0, 0);
          await page.mouse.up();
        }
        expect(errors).toEqual([]);
      });

for (const variant of VARIANTS)
  for (const width of variant.widths ?? WIDTHS)
    for (const dark of [false, true])
      test(`Talk to One and navigation share one column: ${variant.name} at ${width}px ${dark ? "dark" : "light"}`, async ({
        page,
      }) => {
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await open(page, width, dark, variant, errors);
        const label = `${variant.name} ${width}px ${dark ? "dark" : "light"}`;

        assertOneColumn(await measure(page), label);

        const shotDir = process.env.BOTTOM_CHROME_SHOT_DIR;
        if (shotDir && (width === 393 || width === 1440)) {
          fs.mkdirSync(shotDir, { recursive: true });
          const slug = variant.name.replace(/\s+/g, "-");
          await page.screenshot({
            path: path.join(shotDir, `shell-bars-${slug}-${width}-${dark ? "dark" : "light"}.png`),
            animations: "disabled",
          });
          fs.writeFileSync(
            path.join(shotDir, `shell-bars-${slug}-${width}-${dark ? "dark" : "light"}.json`),
            JSON.stringify(await measure(page), null, 2),
          );
        }

        // Widened labels: the column is set by the shell, never by its text.
        await page.addStyleTag({
          content:
            ".kai-bottom-nav-pill [role=radio] span,[data-testid='one-voice-agent-bar'] span{letter-spacing:0.3px}",
        });
        assertOneColumn(await measure(page), `${label} widened`);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
        ).toBe(true);
        expect(errors).toEqual([]);
      });
