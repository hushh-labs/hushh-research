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

// Relative, not "@/": the e2e tsconfig deliberately carries no path aliases.
import {
  AGENT_SURFACE_SOURCE as SRC,
  evaluateShippedExpression,
} from "./fixtures/agent-surface-source";

// The signed-in workspace needs a vault and a live pod. Mount the real picker
// in a projection of its surrounding header and the two retained surfaces.
const PICKER = "agent-chat-model-picker";
const WIDTHS = [320, 350, 360, 390, 430, 450, 639, 640, 768, 1024, 1280] as const;
type Mode = "one" | "puppy";
interface Variant {
  welcomeName?: string;
  welcomeTheme?: "light" | "dark";
  canPickOneModel: boolean;
  centeredHeader: boolean;
  stackedPhoneCss?: boolean;
  workingSubtitle?: string;
  safeTop?: number;
  unlinked?: boolean;
  offline?: boolean;
}

const SHIPPED = { canPickOneModel: true, centeredHeader: true };
const SINGLE_MODEL = { ...SHIPPED, canPickOneModel: false };

function decide(mode: Mode, variant: Variant) {
  const scope = {
    isPuppySurface: mode === "puppy",
    oneDisplayName: "One",
    nativeCompact: !variant.centeredHeader,
  };
  return {
    centered: evaluateShippedExpression(SRC.header.centeredMarkerExpression, scope) === "true",
    name: String(evaluateShippedExpression(SRC.header.nameExpression, scope)),
    subtitle: String(
      evaluateShippedExpression(SRC.header.subtitleExpression, scope),
    ),
    oneComposerHidden: String(
      evaluateShippedExpression(SRC.visibility.oneComposerHiddenExpression, scope) ||
        "",
    ),
    oneTranscriptHidden: String(
      evaluateShippedExpression(SRC.visibility.oneTranscriptHiddenExpression, scope) ||
        "",
    ),
    puppyHidden: String(
      evaluateShippedExpression(SRC.visibility.puppyHiddenExpression, scope) ||
        "",
    ),
  };
}

let css: string;
let script: BrowserFixtureModule;
let outDir: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-runtime-"));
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
        // The picker uses the real link store. Keep its transport out of Firebase.
        { find: "@/lib/services/api-service", replacement: path.join(root, "e2e/fixtures/puppy-machine-boundary.ts") },
        {
          find: /^@\/lib\/capacitor\/(native-navigation|native-presentation-regions)$/,
          replacement: path.join(root, "e2e/fixtures/files-move-boundaries.tsx"),
        },
        { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" },
        { find: "@", replacement: root },
      ],
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env": "{}",
    },
    build: {
      copyPublicDir: false,
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/model-runtime-header.tsx"),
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
  for (const candidate of scanner.scanFiles([{ content: JSON.stringify(SRC), extension: "json" }]))
    candidates.add(candidate);
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle();
});
test.afterAll(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

async function openFixture(page: Page, variant: Variant, width: number) {
  await page.setViewportSize({ width, height: 844 });
  const plans = { one: decide("one", variant), puppy: decide("puppy", variant) };
  let geometry = `:root { --agent-chat-header-safe-top:${variant.safeTop ?? 0}px; }`;
  if (variant.stackedPhoneCss) {
    // Historical negative control: identity and controls occupy separate rows.
    geometry += `@media (max-width:767px) {
      .agent-chat-header[data-one-centered-header="true"] { grid-template-columns:44px minmax(0,1fr); grid-template-rows:88px 44px; height:calc(152px + var(--agent-chat-header-safe-top)); }
      .agent-chat-header[data-one-centered-header="true"] [data-agent-chat-header-region="identity"] { position:static; transform:none; grid-column:1 / -1; grid-row:1; }
      .agent-chat-header[data-one-centered-header="true"] > :first-child, .agent-chat-header[data-one-centered-header="true"] > :last-child { grid-row:2; }
      .agent-chat-header[data-one-centered-header="true"] > :last-child { grid-column:2; }
    }`;
  }

  if (variant.workingSubtitle) {
    const poster = "one-presence/poster/compact/working.png";
    await page.route("http://localhost/" + poster, route =>
      route.fulfill({ path: path.join(process.cwd(), "public", poster), contentType: "image/png" }), { times: 1 });
  }
  const url = "http://localhost/model-runtime-header";
  await page.route(url, route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html class="${variant.welcomeTheme ?? "light"}">
      <head><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>${css}
${geometry}</style></head><body>
      <div id="screen" data-agent-chat-workspace="page" data-profile-type-scale="chat"></div>
      </body></html>`,
  }), { times: 1 });
  await page.goto(url);
  await page.locator("#screen").evaluate((el, data) => el.setAttribute("data-fixture", data),
    JSON.stringify({ ...SRC, plans, variant }));
  await mountBrowserFixtureModule(page, script);
  await expect(page.getByTestId(PICKER)).toBeVisible();
  await awaitProductFont(page);
}

async function switchTo(page: Page, mode: Mode) {
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: mode === "one" ? /Gemini Helium/ : /Puppy One/ }).click();
  await expect(page.locator("[data-agent-surface-mode]")).toHaveAttribute("data-agent-surface-mode", mode);
  await expect(page.getByRole("listbox")).toBeHidden();
}

async function visibleClaims(page: Page): Promise<string> {
  return page.evaluate(() => {
    const root = document.getElementById("screen");
    if (!root) return "";
    const parts = [root.innerText];
    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (element.getClientRects().length === 0) continue;
      const title = element.getAttribute("title");
      const label = element.getAttribute("aria-label");
      if (title) parts.push(title);
      if (label) parts.push(label);
    }
    return parts.join("\n");
  });
}

async function box(page: Page, testId: string) {
  const rect = await page.locator(`[data-testid="${testId}"]`).boundingBox();
  if (!rect) throw new Error(`[data-testid="${testId}"] has no layout box`);
  return rect;
}

test.describe("Agent Chat: which agent is answering", () => {

  for (const width of [390, 1280]) {
    for (const theme of ["light", "dark"] as const) {
      test(`working status and offline picker at ${width}px in ${theme}`, async ({ page }, info) => {
        await openFixture(page, { ...SHIPPED, welcomeTheme: theme, workingSubtitle: "Writing…", offline: true }, width);
        const trigger = page.getByRole("combobox");
        const target = await trigger.boundingBox();
        expect(target!.height).toBeGreaterThanOrEqual(44);
        expect(target!.width).toBeLessThanOrEqual(width === 390 ? 96 : 164);
        const label = trigger.getByText(width === 390 ? "Helium" : "Gemini Helium", { exact: true });
        await expect(label).toBeVisible();
        expect(await label.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        await expect(page.getByTestId("one-artwork")).toHaveJSProperty("complete", true);
        expect(await page.getByTestId("one-artwork").evaluate(node => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
        await page.screenshot({ path: info.outputPath("working.png"), animations: "disabled" });
        await trigger.click();
        const row = page.getByRole("option", { name: /Puppy One/ });
        await expect(row).toContainText("Offline");
        await expect(row).not.toContainText(/Paired|Ready|Live/);
        await expect(page.getByText(/Provider memory:/)).toHaveCount(0);
        await page.screenshot({ path: info.outputPath("offline.png"), animations: "disabled" });
        await row.click();
        await expect(trigger).toHaveAccessibleName(/Puppy One/);
        await expect(page.getByTestId("agent-name")).toHaveText("Puppy One");
      });

      test(`cloud selection and Puppy share one control at ${width}px in ${theme}`, async ({ page }, info) => {
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await openFixture(page, { ...SHIPPED, welcomeTheme: theme }, width);
        const header = page.getByTestId("agent-header");
        const picker = header.getByRole("combobox");
        await expect(picker).toHaveCount(1);
        await expect(header.getByRole("radiogroup")).toHaveCount(0);
        await expect(picker).toHaveAccessibleName(/Gemini Helium/i);
        await picker.click();
        const options = page.getByRole("listbox");
        await expect(options).toBeVisible();
        const panel = page.locator(width < 640 ? '[data-slot="sheet-content"]' : '[data-slot="popover-content"]');
        await expect(panel.getByRole("listbox")).toBeVisible();
        await expect(panel).toBeInViewport({ ratio: 0.99 });
        await expect(header.locator("select")).toHaveCount(0);
        const helium = options.getByRole("option", { name: /Gemini Helium/ });
        await expect(helium).toHaveAttribute("aria-selected", "true");
        await expect(helium).toContainText("Default");
        await expect(options.getByRole("option", { name: /Puppy One/ })).toContainText("Live");
        await page.screenshot({ path: info.outputPath("model-runtime.png"), animations: "disabled" });
        await options.getByRole("option", { name: /Gemini 4 Hydrogen/ }).click();
        await expect(picker).toHaveAccessibleName(/Gemini 4 Hydrogen/i);
        await switchTo(page, "puppy");
        await expect(picker).toHaveAccessibleName(/Puppy One/);
        await expect(page.getByTestId("agent-name")).toHaveText("Puppy One");
        await expect(page.getByTestId("agent-subtitle")).toHaveCount(0);
        await expect(page.getByTitle(SRC.puppy.pickerTitle)).toBeVisible();
        expect(await visibleClaims(page)).not.toMatch(/gemini|helium|hydrogen/i);
        await expect(page.locator("[data-cloud-model]")).toHaveAttribute("data-cloud-model", "gemini-4-hydrogen");
        await switchTo(page, "one");
        await expect(picker).toHaveAccessibleName(/Gemini Helium/i);
        await expect(page.getByTestId("agent-name")).toHaveText("One");
        await expect(page.getByTitle(SRC.puppy.pickerTitle)).toBeHidden();
        expect(errors).toEqual([]);
      });
    }
  }

  test("the authority check catches a stale cloud claim in a tooltip", async ({ page }) => {
    await openFixture(page, SHIPPED, 768);
    await switchTo(page, "puppy");
    await page.getByTestId(PICKER).evaluate(el => el.setAttribute("title", "Gemini Helium"));
    expect(await visibleClaims(page)).toMatch(/Gemini Helium/);
  });

  test("One's transcript and composer leave the accessibility tree without leaving the document", async ({
    page,
  }) => {
    await openFixture(page, SHIPPED, 1024);
    await expect(
      page.getByRole("textbox", { name: SRC.oneComposer.ariaLabel }),
    ).toBeVisible();
    // Only mount the local surface once the owner requests it.
    expect(SRC.visibility.puppyMountedLazily).toBe(true);
    await expect(page.getByTestId("puppy-surface")).toHaveCount(0);
    await page.getByTestId(SRC.oneComposer.testId).fill("Keep this cloud draft");

    await switchTo(page, "puppy");

    // Out of the accessibility tree and the tab order: a message typed here
    // would go to the cloud agent under a header that says "Puppy One".
    // Playwright's role engine skips hidden elements, so this is the a11y tree
    // and not a CSS assertion dressed as one.
    await expect(
      page.getByRole("textbox", { name: SRC.oneComposer.ariaLabel }),
    ).toHaveCount(0);
    await expect(page.getByTestId("one-transcript")).toBeHidden();

    // Still in the document, though. `hidden` and not unmounted is what keeps
    // a cloud turn in flight alive through a glance at the other agent, and a
    // "fix" that unmounted it would destroy the stream and pass a naive
    // visibility check. Both halves are pinned.
    await expect(
      page.getByRole("textbox", {
        name: SRC.oneComposer.ariaLabel,
        includeHidden: true,
      }),
    ).toHaveCount(1);

    // Symmetrically, Puppy One is the one hidden in One mode, so a local
    // answer that takes tens of seconds survives a glance the other way.
    await switchTo(page, "one");
    await expect(page.getByTestId("puppy-surface")).toBeHidden();
    await expect(page.getByTestId("puppy-surface")).toHaveCount(1);
    await expect(page.getByTestId(SRC.oneComposer.testId)).toHaveValue("Keep this cloud draft");
    await expect(
      page.getByRole("textbox", { name: SRC.oneComposer.ariaLabel }),
    ).toBeVisible();
  });

  for (const width of WIDTHS) {
    test(`the agent mark and controls stay anchored across runtime changes at ${width}px`, async ({
      page,
    }) => {
      await openFixture(page, SHIPPED, width);

      const brandTile = page.getByTestId("agent-brand-tile");
      await expect(brandTile).toBeVisible();

      const tile = await box(page, "agent-brand-tile");
      const header = await box(page, "agent-header");
      if (width < 640) {
        const identity = await box(page, "agent-identity");
        expect(tile.x).toBeCloseTo(identity.x, 0);
      }
      expect(tile.width).toBeGreaterThan(0);
      expect(tile.height).toBeGreaterThan(0);
      expect(tile.x).toBeGreaterThanOrEqual(header.x - 0.5);
      expect(tile.x + tile.width).toBeLessThanOrEqual(
        header.x + header.width + 0.5,
      );
      const picker = page.getByTestId(PICKER);
      await expect(picker).toHaveAccessibleName(/Gemini Helium/);
      if (width === 320 || width === 350) {
        await expect(picker).toHaveText("", { useInnerText: true });
        await expect(picker.locator("svg:visible").first()).toBeVisible();
      } else if (width === 390) {
        await expect(picker).toHaveText("Helium", { useInnerText: true });
      } else if (width === 1280) {
        await expect(picker).toHaveText("Gemini Helium", { useInnerText: true });
      }
      const profileTarget = await box(page, "profile-open-button");
      const profilePhoto = await box(page, "profile-photo");
      expect(profileTarget.width).toBeGreaterThanOrEqual(44);
      expect(profileTarget.height).toBeGreaterThanOrEqual(44);
      expect(profilePhoto.width).toBe(36);
      expect(profilePhoto.height).toBe(36);

      const before = {
        trigger: await box(page, PICKER),
        cluster: await box(page, "agent-header-cluster"),
        header: await box(page, "agent-header"),
      };

      await switchTo(page, "puppy");

      await expect(page.getByTestId("one-artwork")).toBeVisible();
      expect(await box(page, "agent-brand-tile")).toEqual(tile);
      const after = {
        trigger: await box(page, PICKER),
        cluster: await box(page, "agent-header-cluster"),
        header: await box(page, "agent-header"),
      };

      // The label determines width. The edge next to Profile must stay put.
      expect(Math.abs(after.trigger.x + after.trigger.width -
        (before.trigger.x + before.trigger.width))).toBeLessThanOrEqual(0.5);
      for (const { trigger } of [before, after]) {
        expect(trigger.width).toBeGreaterThanOrEqual(44);
        expect(trigger.width).toBeLessThanOrEqual(width < 640 ? 96 : width < 1024 ? 132 : 164);
        expect(trigger.height).toBeGreaterThanOrEqual(44);
      }
      expect(Math.abs(after.trigger.y - before.trigger.y)).toBeLessThanOrEqual(
        0.5,
      );

      // The action cluster keeps its right edge and stays on the page.
      expect(
        Math.abs(
          after.cluster.x +
            after.cluster.width -
            (before.cluster.x + before.cluster.width),
        ),
      ).toBeLessThanOrEqual(0.5);
      expect(after.cluster.x + after.cluster.width).toBeLessThanOrEqual(
        width + 0.5,
      );
      expect(after.cluster.x).toBeGreaterThanOrEqual(-0.5);

      // Both agents retain the same portrait reservation.
      expect(after.header.height).toBe(before.header.height);
      expect(before.header.height).toBeGreaterThan(60);

      // Identity and actions remain disjoint in both modes.
      for (const mode of ["puppy", "one"] as const) {
        if (mode === "one") await switchTo(page, "one");
        const identity = await box(page, "agent-identity");
        const cluster = await box(page, "agent-header-cluster");
        const trigger = await box(page, PICKER);
        const profile = await box(page, "profile-open-button");
        const portrait = await box(page, "one-profile-button");
        expect(trigger.x).toBeGreaterThanOrEqual(portrait.x + portrait.width - 0.5);
        expect(trigger.x + trigger.width).toBeLessThanOrEqual(profile.x + 0.5);
        expect(trigger.width).toBeGreaterThanOrEqual(44);
        expect(trigger.height).toBeGreaterThanOrEqual(44);
        const disjoint = identity.y + identity.height <= cluster.y + 0.5 || identity.x + identity.width <= cluster.x + 0.5;
        expect(disjoint, "Identity and actions must occupy separate tracks, never overlap").toBe(true);

        expect((await box(page, "agent-name")).width).toBeGreaterThan(0);
        expect((await box(page, "agent-header")).height).toBeGreaterThanOrEqual(60);
        const name = page.getByTestId("agent-name");
        expect(await name.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      }
    });
  }

  test("active tool status cannot overlap the full action cluster at constrained widths", async ({ page }) => {
    for (const width of [768, 1024, 1280]) {
      await openFixture(page, { ...SHIPPED, workingSubtitle: "Searching connected information" }, width);
      const identity = await box(page, "agent-identity");
      const actions = await box(page, "agent-header-cluster");
      expect(identity.y + identity.height <= actions.y + 0.5 || identity.x + identity.width <= actions.x + 0.5).toBe(true);
      expect(actions.x + actions.width).toBeLessThanOrEqual(width + 0.5);
    }
  });

  test("a single cloud choice still lets an unlinked owner reach Puppy and return", async ({ page }) => {
    await openFixture(page, { ...SINGLE_MODEL, unlinked: true }, 390);
    await page.getByRole("combobox").click();
    const puppy = page.getByRole("option", { name: /Connect your Puppy/ });
    await expect(puppy).toContainText("Not paired");
    await puppy.click();
    await expect(page.getByTestId("agent-name")).toHaveText("Puppy One");
    await switchTo(page, "one");
    await expect(page.getByTestId("agent-name")).toHaveText("One");
  });
});

test.describe("Empty One chat: welcome spacing", () => {
  test("detects the previous viewport-centered gap", async ({ page }) => {
    await openFixture(page, { ...SINGLE_MODEL, centeredHeader: true, welcomeName: "Smirthika" }, 1920);
    // Negative control: the reported layout reserved up to 32rem and centered
    // the welcome inside it, independently of the header directly above it.
    await page.addStyleTag({ content: '[data-testid="welcome"] { min-height: clamp(18rem, 45vh, 32rem); justify-content: center; padding-block: 2.5rem; }' });
    const gaps: number[] = [];
    for (const height of [600, 1080]) {
      await page.setViewportSize({ width: 1920, height });
      const identity = await box(page, "agent-identity");
      const heading = await box(page, "welcome-heading");
      gaps.push(heading.y - identity.y - identity.height);
    }
    expect(gaps[1]).toBeGreaterThan(64);
    expect(gaps[1] - gaps[0]).toBeGreaterThan(64);
  });

  test("keeps the greeting close to the identity at every viewport height", async ({ page }) => {
    for (const width of [390, 1920]) {
      const gaps: number[] = [];
      for (const height of [390, 600, 1080]) {
        await openFixture(page, { ...SINGLE_MODEL, centeredHeader: true, safeTop: width < 768 ? 44 : 0, welcomeName: "Smirthika" }, width);
        await page.setViewportSize({ width, height });
        const identity = await box(page, "agent-identity");
        const heading = await box(page, "welcome-heading");
        const gap = heading.y - identity.y - identity.height;
        gaps.push(gap);
        expect(gap).toBeGreaterThanOrEqual(16);
        expect(gap).toBeLessThanOrEqual(64);
        await page.screenshot({ path: test.info().outputPath(`welcome-${width}x${height}px.png`) });
      }
      expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
      await test.info().attach(`welcome-gaps-${width}px`, { body: JSON.stringify({ width, heights: [390, 600, 1080], gaps }), contentType: "application/json" });
    }
  });

  test("keeps welcome text within the reading column on small and large screens", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const [width, height] of [[320, 568], [390, 844], [844, 390], [768, 1024], [1280, 720], [2560, 1440]]) {
      for (const [name, welcomeTheme] of [["there", "light"], ["Smirthika", "light"], ["Zoë 🦋", "dark"], ["نور", "dark"], ["A".repeat(64), "light"]] as const) {
        await openFixture(page, { ...SINGLE_MODEL, centeredHeader: true, safeTop: width < 768 ? 44 : 0, welcomeName: name, welcomeTheme }, width);
        await page.setViewportSize({ width, height });
        const geometry = await page.getByTestId("welcome-heading").evaluate(element => {
          const rect = element.getBoundingClientRect();
          return { left: rect.left, right: rect.right, top: rect.top, scrollWidth: element.scrollWidth, width: element.clientWidth };
        });
        const identity = await box(page, "agent-identity");
        const gap = geometry.top - identity.y - identity.height;
        expect(gap).toBeGreaterThanOrEqual(16);
        expect(gap).toBeLessThanOrEqual(64);
        expect(geometry.left).toBeGreaterThanOrEqual(0);
        expect(geometry.right).toBeLessThanOrEqual(width);
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
        const transcript = await page.getByTestId("one-transcript").evaluate(element => ({ scroll: element.scrollWidth, width: element.clientWidth }));
        expect(transcript.scroll).toBeLessThanOrEqual(transcript.width);
      }
    }
  });
});

test.describe("One portrait header: responsive restoration", () => {
  test("retains compact artwork and reservation for coherent native chrome", async ({ page }) => {
    for (const width of [393, 768]) {
      await openFixture(page, { ...SHIPPED, centeredHeader: false }, width);
      expect((await box(page, "agent-header")).height).toBe(width < 640 ? 60 : 67);
      expect((await box(page, "one-profile-button")).width).toBe(44);
      expect((await box(page, "one-artwork")).width).toBe(32);
    }
  });

  test("keeps the portrait above its name and all controls reachable without overlap", async ({
    page,
  }) => {
    for (const width of [320, 332, 360, 393, 430, 640, 767]) {
      for (const canPickOneModel of [false, true]) {
        const safeTop = width === 393 ? 64 : width === 360 ? 0 : 32;
        const variant = {
          ...SHIPPED,
          canPickOneModel,
          centeredHeader: true,
          safeTop,
          workingSubtitle: "Checking your upcoming calendar appointments…",
        };
        await openFixture(page, variant, width);
        const targets = [
          "history-button",
          "one-profile-button",
          PICKER,
          "profile-open-button",
        ];
        const boxes = await Promise.all(targets.map((id) => box(page, id)));
        for (const rect of boxes) {
          expect(rect.width).toBeGreaterThanOrEqual(44);
          expect(rect.height).toBeGreaterThanOrEqual(44);
          expect(rect.y).toBe(boxes[0].y);
          expect(rect.x).toBeGreaterThanOrEqual(0);
          expect(rect.x + rect.width).toBeLessThanOrEqual(width);
        }
        for (let i = 1; i < boxes.length; i++)
          expect(boxes[i].x).toBeGreaterThanOrEqual(
            boxes[i - 1].x + boxes[i - 1].width,
          );
        const identity = await box(page, "agent-identity");
        const avatar = await box(page, "one-profile-button");
        const name = await box(page, "agent-name");
        expect(avatar.x).toBeGreaterThanOrEqual(identity.x);
        expect(name.y).toBeGreaterThanOrEqual(avatar.y + avatar.height);
        await expect(page.getByTestId("agent-name")).toBeVisible();
        expect(
          await page
            .getByTestId("agent-name")
            .evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
        const oneTarget = await box(page, "one-profile-button");
        // WebKit resolves viewport clamps on a 1/64px grid.
        const expectedArtwork = Math.min(64, Math.max(52, width - 268));
        expect(oneTarget.width).toBeCloseTo(expectedArtwork, 1);
        expect(oneTarget.height).toBeCloseTo(expectedArtwork, 1);
        const artwork = await box(page, "one-artwork");
        expect(artwork.width).toBeCloseTo(expectedArtwork, 1);
        expect(artwork.height).toBeCloseTo(expectedArtwork, 1);
        await expect(page.getByTestId("agent-name")).toHaveText("One");
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        const header = await box(page, "agent-header");
        expect(header.height).toBeCloseTo(expectedArtwork + 64 + safeTop, 1);
        expect(name.y + name.height).toBeLessThanOrEqual(
          header.y + header.height - 8,
        );
        await page.getByTestId("agent-name").evaluate(el => { el.textContent = "A much longer saved private agent name"; });
        const longName = await box(page, "agent-name");
        const longLabel = (await page.getByTestId("agent-name").locator("..").boundingBox())!;
        expect(longName.x).toBeGreaterThanOrEqual(0);
        expect(longName.x + longName.width).toBeLessThanOrEqual(width);
        expect(longName.y).toBe(name.y);
        expect(longName.height).toBe(name.height);
        expect(longName.x).toBeGreaterThanOrEqual(longLabel.x);
        expect(longName.x + longName.width).toBeLessThanOrEqual(longLabel.x + longLabel.width);
        expect(Math.abs(longLabel.x + longLabel.width / 2 - (avatar.x + avatar.width / 2))).toBeLessThanOrEqual(1);
        expect(longName.y + longName.height).toBeLessThanOrEqual(header.y + header.height - 8);
        await expect(page.getByTestId("agent-name")).toHaveCSS("text-overflow", "ellipsis");
      }
    }
  });

  test("preserves desktop geometry at the breakpoint and wider screens", async ({
    page,
  }) => {
    for (const width of [768, 1024, 1440]) {
      const variant = { ...SHIPPED, centeredHeader: true };
      await openFixture(page, variant, width);
      const portrait = await box(page, "one-profile-button");
      expect(portrait.width).toBe(104);
      expect((await box(page, "one-artwork")).width).toBe(104);
      expect(portrait.x + portrait.width / 2).toBeCloseTo(width / 2, 0);
      for (const id of ["history-button", PICKER, "profile-open-button"]) {
        const target = await box(page, id);
        expect(target.width).toBeGreaterThanOrEqual(44);
        expect(target.height).toBeGreaterThanOrEqual(44);
        expect(target.x + target.width).toBeLessThanOrEqual(width);
      }
      await openFixture(page, { ...variant, workingSubtitle: "Checking your upcoming calendar appointments…" }, width);
      const activeHeader = await box(page, "agent-header");
      const subtitle = await box(page, "agent-subtitle");
      expect(subtitle.y + subtitle.height).toBeLessThanOrEqual(activeHeader.y + activeHeader.height);
    }
  });

  test("detects the previous stacked phone header", async ({ page }) => {
    await openFixture(
      page,
      { ...SINGLE_MODEL, centeredHeader: true, stackedPhoneCss: true },
      393,
    );
    const avatar = await box(page, "one-profile-button");
    const history = await box(page, "history-button");
    expect(
      Math.abs(avatar.y + avatar.height / 2 - history.y - history.height / 2),
    ).toBeGreaterThan(40);
  });
});
