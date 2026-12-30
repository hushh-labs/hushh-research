import { expect, test, type Page } from "./helpers/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  awaitProductFont,
  productFontStyle,
  stripAppFontFaces,
} from "./fixtures/product-font";
import { assertThinFocusedCircleType } from "./helpers/circle-type-focus";
import { assertConnectionRemoveDialog } from "./helpers/connection-remove-dialog";
import { assertMutualListLayout } from "./helpers/mutual-list-layout";

/** Production Connect page against synthetic identity/network boundaries. */
const WIDTHS = [320, 375, 393, 430, 640, 768, 1440] as const;

const STUBBED = [
  "next/navigation",
  "@/hooks/use-auth",
  "@/lib/vault/vault-context",
  "@/lib/firebase/config",
  "@/lib/services/auth-service",
  "@/lib/services/direct-messages-service",
  "@/lib/services/connections-service",
  "@/lib/services/cache-service",
  "@/lib/cache/cache-sync-service",
  "@/lib/one-location/service",
  "@/lib/contacts/use-contact-sync",
  "@/lib/finance/actions/voice-surface-metadata",
  "@/lib/agent/local-onboarding-actions",
  "@/lib/connections/use-outgoing-request-resolution-watch",
  "@/lib/connections/connection-graph-events",
  "@/components/connect/circles/connect-circles-tab",
  "@/components/connect/nearby-directories",
  "@/components/one-location/contact-sync-results-sheet",
  "@/components/connections/contact-discoverability-consent-dialog",
  "@/components/one-location/onboarding/location-onboarding-interaction-surface",
];

let script: string;
let css: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "connect-page-grid-"));
  const boundaries = path.join(root, "e2e/fixtures/connect-page-boundaries.tsx");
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
        ...STUBBED.map((find) => ({ find, replacement: boundaries })),
        { find: /^\.\/person-profile-page$/, replacement: boundaries },
        { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
      ],
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env.NEXT_PUBLIC_APP_URL": JSON.stringify("https://one.example"),
      "process.env": "{}",
    },
    build: {
      copyPublicDir: false,
      outDir,
      emptyOutDir: false,
      rolldownOptions: { output: { codeSplitting: false } },
      lib: {
        entry: path.join(root, "e2e/fixtures/connect-page.tsx"),
        name: "Fixture",
        formats: ["es"],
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
  const { transform } = await import("lightningcss");
  css = transform({ filename: "connect-page-grid.css", code: Buffer.from(css), minify: true }).code.toString();
});

type Timings = { connectionsMs: number; circlesMs: number; directoryMs: number };

/** Loads the page. `beforeScript` runs in the document before React does. */
async function open(
  page: Page,
  width: number,
  dark: boolean,
  timings: Timings = { connectionsMs: 0, circlesMs: 0, directoryMs: 0 },
  beforeScript?: () => void,
) {
  await page.setViewportSize({ width, height: 900 });
  const url = "http://localhost/connect-page-grid";
  await page.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html class="${dark ? "dark" : ""}" data-connections-ms="${timings.connectionsMs}" data-circles-ms="${timings.circlesMs}" data-directory-ms="${timings.directoryMs}"><head><title>Connect layout fixture</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
    }),
  );
  await page.goto(url);
  await awaitProductFont(page);
  if (beforeScript) await page.evaluate(beforeScript);
  await page.addScriptTag({ content: script, type: "module" });
}

async function settle(page: Page, _width: number) {
  const group = page.getByTestId("connect-my-connections-group");
  // The page bundle is large; its first commit can take a few seconds under
  // parallel workers before the timed network even starts.
  await expect(group.locator("[data-voice-label]")).toHaveCount(6, { timeout: 30_000 });
  await expect(page.getByTestId("connect-directory-group").getByText("Avery Stone")).toBeVisible();
  await expect(page.getByRole("tab", { name: "Connections", exact: true })).toHaveAttribute("aria-selected", "true");
  // Circle discovery belongs to Circles, never the Connections panel.
  await expect(page.getByRole("button", { name: /Your Trusted Circle/ })).toBeHidden();
  // Circles now lives in an inactive pager pane, including desktop; it must
  // not expose off-screen controls while the Connections pane is selected.
  await expect(page.locator('[data-connect-surface="circles"]').getByRole("button", { name: /Circle ideas/, includeHidden: true })).toHaveCount(1);
  await expect(page.locator('[data-connect-surface="circles"]').getByRole("button", { name: /Circle ideas/ })).toHaveCount(0);
  await expect(page.locator('[data-connect-surface="circles"]').locator('..')).toHaveAttribute("aria-hidden", "true");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document
            .getAnimations()
            .filter(
              (animation) =>
                animation.playState === "running" &&
                // The spinner is a spinner.
                !(animation as CSSAnimation).animationName?.includes("spin"),
            ).length,
      ),
    )
    .toBe(0);
}

async function showConnectTab(page: Page, name: "Find people" | "Connections" | "Circles") {
  const surface = name === "Find people" ? "discover" : name === "Circles" ? "circles" : "all";
  const tab = page.getByRole("tab", { name, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  // Selection commits before the transform ends. Geometry and gestures
  // must target the settled panel, not its off-screen starting position.
  await expect.poll(() => page.locator(`[data-connect-surface="${surface}"]`).evaluate(node => {
    const viewport = node.closest('[data-swipe-views-root="true"]')!;
    return Math.abs(node.parentElement!.getBoundingClientRect().x - viewport.getBoundingClientRect().x);
  })).toBeLessThan(0.5);
}

test("Connect preloads Explore before opening and keeps warmed tabs ready", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await open(page, 393, false);
  await showConnectTab(page, "Find people");
  const source = page.getByRole("button", { name: "Explore the network", exact: true });
  const html = page.locator("html");
  await expect.poll(async () => ({ reads: await html.getAttribute("data-network-list-reads"), errors })).toEqual({ reads: "4", errors: [] });
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (document.querySelector("[data-person-profile-preview]")?.textContent?.includes("Loading connections…")) {
        document.documentElement.dataset.networkLoaderSeen = "yes";
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await source.click();
  const preview = page.getByRole("dialog", { name: "Your network" });
  await expect(preview.getByText("No connections yet")).toBeVisible();
  await preview.getByRole("button", { name: "Through connections" }).click();
  await expect(preview.getByText("No introductions yet")).toBeVisible();
  await preview.getByRole("button", { name: "Back to previous screen" }).click();
  await expect(preview).toHaveCount(0);
  await source.click();
  await expect(preview.getByText("No connections yet")).toBeVisible();
  await expect(html).toHaveAttribute("data-network-list-reads", "4");
  expect(await html.getAttribute("data-network-loader-seen")).toBeNull();
});

for (const destination of ["mutual-list", "discovery"] as const) {
  test(`late single-mutual lookup cannot replace a newer ${destination} visit`, async ({ page }) => {
    await open(page, 393, false, { connectionsMs: 0, circlesMs: 0, directoryMs: 0 }, () => { document.documentElement.dataset.delayedSingleMutual = "1"; });
    await showConnectTab(page, "Find people");
    await page.getByRole("button", { name: "Open mutual connection Hussh member's profile", exact: true }).click();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.singleMutualPending)).toBe("1");
    if (destination === "mutual-list") await page.getByRole("button", { name: "View all 2 mutual connections with Avery Stone" }).click();
    else {
      await page.getByRole("button", { name: "Explore the network", exact: true }).click();
    }
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-resolve-single-mutual")));
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.singleMutualSettled)).toBe("1");
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.getByTestId("fixture-person-profile")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: destination === "mutual-list" ? "25 mutual connections" : "Your network", exact: true })).toBeVisible();
    if (destination === "discovery") {
      const preview = page.locator("[data-person-profile-preview]");
      await preview.getByRole("button", { name: "Back to previous screen", exact: true }).click();
      await expect(preview).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Explore the network", exact: true })).toBeFocused();
    }
  });
}

for (const width of [393, 1440]) {
  test(`Connect retains the latest tab through delayed navigation and resize at ${width}px`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await open(page, width, false, { connectionsMs: 0, circlesMs: 0, directoryMs: 0 }, () => {
      document.documentElement.dataset.navigationMs = "650";
    });
    await expect(page).toHaveURL("http://localhost/connect-page-grid");
    await expect(page).toHaveTitle("Connect layout fixture");
    const connections = page.getByRole("tab", { name: "Connections", exact: true });
    const circles = page.getByRole("tab", { name: "Circles", exact: true });
    const pager = page.locator('[data-swipe-views-root="true"]').first();
    const circlePane = page.locator('[data-connect-surface="circles"]');
    await expect(connections).toHaveAttribute("aria-selected", "true");
    if (width === 393) {
      // A drag starting in either page gutter must still reach the pager.
      await expect.poll(async () => {
        const box = (await pager.boundingBox())!;
        return Math.max(box.x, width - box.x - box.width);
      }).toBeLessThanOrEqual(1);
    }
    await circles.click();
    // Resize the real pager before Next's query acknowledgment arrives.
    await pager.evaluate(node => { node.style.width = "calc(100% - 8px)"; });
    await page.waitForTimeout(150);
    await expect.poll(async () => {
      const viewport = await pager.boundingBox();
      const panel = await circlePane.locator("..").boundingBox();
      return Math.abs(panel!.x - viewport!.x);
    }, { timeout: 250 }).toBeLessThan(2);
    await expect(circles).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("body")).toHaveAttribute("data-navigation-count", "1");

    // Reverse before the first animation settles; the final tap owns the URL.
    await connections.click();
    await circles.click();
    await connections.click();
    await expect(connections).toHaveAttribute("aria-selected", "true");
    await expect(circlePane.locator("..")).toHaveAttribute("aria-hidden", "true");
    // Wait beyond both route acknowledgment and the compositor's settle tail.
    await page.waitForTimeout(1100);
    await expect(connections).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("body")).toHaveAttribute("data-navigation-count", "4");
    // Return from the simulated narrow layout before dragging from the phone gutter.
    await pager.evaluate(node => node.style.removeProperty("width"));
    // Find people is the adjacent pane to Circles. Moving between the
    // two contact tabs keeps the current route and must not write history.
    await showConnectTab(page, "Find people");
    await expect(page.locator("body")).toHaveAttribute("data-navigation-count", "4");
    const indicator = page.getByTestId("top-shell-tab-indicator");
    await expect(indicator).toHaveClass(/\btransition-transform\b/);
    const box = (await pager.boundingBox())!;
    const startX = width === 393 ? width - 6 : box.x + box.width * 0.8;
    const swipeY = await pager.evaluate((node, x) => {
      const bounds = node.getBoundingClientRect();
      for (let y = Math.min(bounds.bottom - 20, innerHeight - 20); y > bounds.top; y -= 30) {
        const hit = document.elementFromPoint(x, y);
        if (hit && hit.closest('[data-swipe-views-root="true"]') === node && !hit.closest("button,input,a,[role=button],[role=tab]")) return y;
      }
      throw new Error("No unobstructed pager gesture area");
    }, startX);
    await page.mouse.move(startX, swipeY);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.15, swipeY, { steps: 8 });
    await page.mouse.up();
    await expect(circles).toHaveAttribute("aria-selected", "true");
    await page.waitForTimeout(1100);
    await expect(circles).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("body")).toHaveAttribute("data-navigation-count", "5");
    // Return to the current route by swipe before a contrary tap is echoed.
    await expect(page.locator("body")).toHaveAttribute("data-navigation-applied", "5");
    await page.evaluate(() => { document.documentElement.dataset.holdNavigation = "1"; });
    await showConnectTab(page, "Find people");
    await expect(indicator).toHaveClass(/\btransition-transform\b/);
    await expect(page.locator("body")).toHaveAttribute("data-navigation-count", "6");
    // Deliberately cross the 1.2s stale-echo window with the contrary
    // navigation still pending. Expiry alone must not cause a route write.
    await page.waitForTimeout(1250);
    await expect(page.locator("body")).toHaveAttribute("data-navigation-count", "6");
    await expect(page.locator("body")).toHaveAttribute("data-navigation-applied", "5");
    await page.mouse.move(startX, swipeY);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.15, swipeY, { steps: 8 });
    await page.mouse.up();
    await expect(circles).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("body")).toHaveAttribute("data-navigation-count", "7");
    await expect(page.locator("body")).toHaveAttribute("data-navigation-applied", "5");
    await page.evaluate(() => {
      delete document.documentElement.dataset.holdNavigation;
      window.dispatchEvent(new Event("fixture-release-navigation"));
    });
    await expect(page.locator("body")).toHaveAttribute("data-navigation-applied", "7");
    await expect(circles).toHaveAttribute("aria-selected", "true");
    await expect(circlePane.locator("..")).toHaveAttribute("aria-hidden", "false");
    // An ordinary short drag returning to the same pane owns no route write.
    await page.mouse.move(startX, swipeY);
    await page.mouse.down();
    await page.mouse.move(startX - 12, swipeY, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(1100);
    await expect(page.locator("body")).toHaveAttribute("data-navigation-count", "7");
    await expect(page.locator("nextjs-portal")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`connect-tabs-${width}.png`) });
  });

  test(`mutual list keeps paged people and retraces profile and directory at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    await open(page, width, false, { connectionsMs: 0, circlesMs: 0, directoryMs: 0 }, () => { document.documentElement.dataset.longMutualName = "1"; });
    await expect(page).toHaveTitle("Connect layout fixture");
    await showConnectTab(page, "Find people");
    await page.getByRole("button", { name: "View all 2 mutual connections with Avery Stone" }).click();
    await expect(page.getByTestId("mutual-connections-list")).toBeVisible();
    await assertMutualListLayout(page, width);
    await page.getByRole("button", { name: "Load more mutual connections" }).click();
    const last = page.getByRole("button", { name: "Open Mutual Person 25's profile" });
    await last.scrollIntoViewIfNeeded();
    const scrollTop = await page.locator('[data-app-scroll-root="true"]').evaluate((root) => root.scrollTop);
    expect(scrollTop).toBeGreaterThan(0);
    await last.click();
    await expect(page.getByTestId("fixture-person-profile")).toBeVisible();
    await page.locator("[data-person-profile-preview]").getByRole("button", { name: "Back to previous screen", exact: true }).click();
    await expect(page.getByTestId("mutual-connections-list")).toBeVisible();
    await expect(last).toBeVisible();
    await expect.poll(() => page.locator('[data-app-scroll-root="true"]').evaluate((root) => root.scrollTop)).toBe(scrollTop);
    expect(await page.getByTestId("mutual-connections-list").getByRole("button", { name: /Open Mutual Person/ }).count()).toBe(25);
    if (process.env.MUTUAL_EVIDENCE_DIR) await page.screenshot({ path: path.join(process.env.MUTUAL_EVIDENCE_DIR, `mutual-list-${width}.png`) });
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByRole("tab", { name: "Connections", exact: true })).toHaveAttribute("aria-selected", "true");
    await showConnectTab(page, "Find people");
    await expect(page.getByLabel("Search people", { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const dark of [false, true]) {
  for (const width of WIDTHS) {
    test(`Stitch Connect cards preserve actions at ${width}px ${dark ? "dark" : "light"}`, async ({ page }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await open(page, width, dark);
      await settle(page, width);
      await showConnectTab(page, "Find people");
      const directory = page.getByTestId("connect-directory-group");
      const explore = page.locator('[data-connect-surface="discover"]').getByRole("button", { name: "Explore the network", exact: true });
      await expect(explore).toBeVisible();
      await expect(page.getByRole("tablist", { name: "Connection views" }).getByText("Explore the network")).toHaveCount(0);
      const [searchBox, directoryBox, exploreBox, firstResult] = await Promise.all([
        page.getByRole("textbox", { name: "Search people" }).boundingBox(),
        directory.boundingBox(),
        explore.boundingBox(),
        directory.getByText("Avery Stone", { exact: true }).boundingBox(),
      ]);
      // Explore the network sits cleanly beneath the directory group with a 44px touch target.
      expect(exploreBox!.height).toBeGreaterThanOrEqual(44);
      expect(firstResult!.y).toBeGreaterThanOrEqual(searchBox!.y + searchBox!.height);
      expect(exploreBox!.y).toBeGreaterThanOrEqual(directoryBox!.y + directoryBox!.height - 1);
      expect(exploreBox!.x).toBeGreaterThanOrEqual(searchBox!.x - 1);
      expect(exploreBox!.x + exploreBox!.width).toBeLessThanOrEqual(searchBox!.x + searchBox!.width + 1);
      const workspaceBox = await page.locator("[data-connect-page]").boundingBox();
      expect(workspaceBox).not.toBeNull();
      expect(workspaceBox!.width).toBeLessThanOrEqual(Math.min(880, width));
      if (width >= 900) expect(workspaceBox!.width).toBe(880);
      await showConnectTab(page, "Connections");
      await expect(explore).toBeHidden();
      const connectionGroup = page.getByTestId("connect-my-connections-group");
      await expect(connectionGroup.getByRole("heading", { name: "From contacts", exact: true })).toHaveCount(0);
      const contactBadge = connectionGroup.getByRole("button", { name: "Via contacts" });
      await expect(contactBadge).toHaveCount(1);
      const contactIcon = await contactBadge.locator("svg").evaluate((icon) => {
        const box = icon.getBoundingClientRect();
        const reference = document.createElement("span");
        icon.parentElement!.appendChild(reference);
        reference.style.color = "var(--ios-account-accent)";
        const accent = getComputedStyle(reference).color;
        reference.style.color = "var(--ios-account-label)";
        const outline = getComputedStyle(reference).color;
        reference.remove();
        return { width: box.width, height: box.height, accent, outline,
          fill: getComputedStyle(icon.querySelector("g[fill]")!).fill,
          stroke: getComputedStyle(icon.querySelector("g[stroke]")!).stroke };
      });
      expect(contactIcon.width).toBe(12);
      expect(contactIcon.height).toBe(12);
      expect(contactIcon.fill).toBe(contactIcon.accent);
      expect(contactIcon.stroke).toBe(contactIcon.outline);
      expect(contactIcon.fill).not.toBe(contactIcon.stroke);
      await expect(connectionGroup.getByRole("heading", { name: "Other connections", exact: true })).toHaveCount(0);
      const connectionRows = connectionGroup.getByTestId("connect-person-row");
      const jordan = connectionRows.filter({ hasText: "Jordan Lee" });
      const avatar = jordan.locator('[data-avatar-size="compact"]');
      const avatarContactBadge = avatar.getByRole("button", { name: "Via contacts" });
      const riaBadge = avatar.getByRole("button", { name: "Verified Advisor" });
      await expect(avatarContactBadge).toBeVisible();
      await expect(riaBadge).toBeVisible();
      const face = (await avatar.boundingBox())!;
      const contact = (await avatarContactBadge.boundingBox())!;
      const advisor = (await riaBadge.boundingBox())!;
      expect(advisor.y + advisor.height / 2).toBeLessThan(face.y + face.height / 2);
      expect(contact.y + contact.height / 2).toBeGreaterThan(face.y + face.height / 2);
      expect(advisor.y + advisor.height).toBeLessThanOrEqual(contact.y);
      await expect(connectionRows.filter({ hasText: "Alex Chen" }).getByRole("button", { name: "Via contacts" })).toHaveCount(0);
      if (width === WIDTHS[0]) {
        const glyph = contactBadge.locator("svg");
        if (testInfo.project.use.hasTouch) await glyph.tap();
        else await glyph.hover();
        const contactDetails = page.locator('[data-slot="tooltip-content"]').filter({ hasText: "Via contacts" });
        await expect(contactDetails).toBeVisible();
        await expect(contactDetails).toContainText("Matched from your contacts.");
        const descriptionLines = await contactDetails.locator(":scope > span").nth(1).evaluate(node => node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight));
        expect(descriptionLines).toBeLessThanOrEqual(1.1);
        const bounds = (await contactDetails.boundingBox())!;
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
        await page.keyboard.press("Escape");
        await expect(contactDetails).toBeHidden();

        if (testInfo.project.use.hasTouch) await riaBadge.tap();
        else await riaBadge.hover();
        const riaDetails = page.getByRole("tooltip", { name: "Verified Advisor" });
        await expect(riaDetails).toHaveText("Verified Advisor");
        await page.keyboard.press("Escape");
        await expect(riaDetails).toHaveCount(0);

        if (!testInfo.project.use.hasTouch) {
          await riaBadge.focus();
          await expect(riaDetails).toBeAttached();
          await page.keyboard.press("Escape");
          await expect(riaDetails).toHaveCount(0);
        }
      }
      const rowGeometry = await connectionGroup.locator('[data-testid="connect-person-row"]').evaluateAll(rows => rows.map(row => {
        const rect = row.getBoundingClientRect();
        const avatar = row.querySelector('[data-avatar-size="compact"]')!.getBoundingClientRect();
        const title = row.querySelector('[data-slot="settings-row-title"]')!.getBoundingClientRect();
        const description = row.querySelector('[data-slot="settings-row-description"]')!;
        const trailing = row.querySelector('[data-slot="settings-row-trailing"]')!.getBoundingClientRect();
        return { height: rect.height, left: rect.left, right: rect.right, avatarLeft: avatar.left, avatarWidth: avatar.width, titleRight: title.right, trailingLeft: trailing.left, date: description.textContent,
          actions: [...row.querySelectorAll('[data-slot="settings-row-trailing"] button')].map(button => ({ width: button.getBoundingClientRect().width, height: button.getBoundingClientRect().height })),
        };
      }));
      // Compact face stays aligned with the leading edge.
      for (const row of rowGeometry) {
        expect(Math.abs(row.avatarLeft - row.left)).toBeLessThan(1);
        expect(row.avatarWidth).toBeCloseTo(width <= 350 ? 32 : 36, 1);
      }
      expect(rowGeometry.every(row => row.height >= 44 && row.height <= 78)).toBe(true);
      expect(rowGeometry.every(row => row.titleRight <= row.trailingLeft && row.date === "Connected 28 Sep")).toBe(true);
      expect(rowGeometry.every(row => row.actions.every(action => action.width >= 44 && action.height >= 44))).toBe(true);
      // The face sits on the centre line of its name block (one line or two), in
      // both lists, never above it.
      const centred = await page.locator('[data-testid="connect-person-row"], [data-testid="directory-person-row"]').evaluateAll((rows) => rows.filter(row => row.getBoundingClientRect().height > 0).map((row) => {
        const avatar = row.querySelector('[data-avatar-size="compact"]')!.getBoundingClientRect();
        const block = row.querySelector('[data-slot="settings-row-identity"]')!.getBoundingClientRect();
        return Math.abs((avatar.top + avatar.bottom) / 2 - (block.top + block.bottom) / 2);
      }));
      expect(centred.length).toBeGreaterThan(5);
      expect(centred.every((offset) => offset <= 1)).toBe(true);
      await showConnectTab(page, "Find people");
      const cards = page.getByTestId("directory-person-row");
      await expect(cards).toHaveCount(3);
      await expect(cards.first()).not.toContainText("p***0@example.com");
      // Discovery presents names and relationship context, not contact identifiers.
      await expect(cards.first()).not.toContainText("98******10");
      await expect(page.getByTestId("directory-person-masked-phone")).toHaveCount(0);
      await expect(cards.first().getByText("Alex Chen", { exact: true })).toHaveCount(0);
      await expect(cards.first()).toContainText("2 mutual connections");
      await cards.first().getByRole("button", { name: "View all 2 mutual connections with Avery Stone" }).click();
      await expect(page.getByTestId("mutual-connections-list")).toBeVisible();
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await expect(cards.nth(1).getByTestId("mutual-connection")).toHaveCount(0);
      // Circle creation moved to its named flow; Connect cards no longer own
      // the retired discovery-card dialog (also asserted by the page unit contract).
      await expect(page.getByRole("button", { name: "Create your own circle" })).toHaveCount(0);
      await showConnectTab(page, "Connections");
      const messageButtons = page.getByRole("button", { name: /^Message / });
      await expect(messageButtons).toHaveCount(6);
      const alexMessage = page.getByRole("button", { name: "Message Alex Chen", exact: true });
      await expect(alexMessage).toBeEnabled();
      await alexMessage.click();
      await expect(page.locator("body")).toHaveAttribute(
        "data-last-navigation",
        "/one/messages?token=dm1.fixture",
      );
      await expect(page.locator("body")).toHaveAttribute("data-message-recipient", "person_0");
      await showConnectTab(page, "Find people");
      const geometry = await cards.evaluateAll((nodes) => nodes.map((node) => {
        const r = node.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, width: r.width };
      }));
      expect(geometry.every((r) => r.left >= 0 && r.right <= width)).toBe(true);
      // One column at every width, rows no taller than a compact person row plus
      // its mutual-connections line.
      expect(geometry[1]!.top).toBeGreaterThan(geometry[0]!.top);
      expect(geometry.every((r) => Math.abs(r.width - geometry[0]!.width) <= 1)).toBe(true);
      await showConnectTab(page, "Connections");
      await assertConnectionRemoveDialog(page, "Alex Chen", width);
      await showConnectTab(page, "Find people");
      await expect(page.getByRole("tabpanel", { name: "Connections", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Message Alex Chen" })).toHaveCount(0);
      await showConnectTab(page, "Connections");
      await expect(page.getByRole("tabpanel", { name: "Connections", exact: true }).locator("#connect-my-connections-panel")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      expect(errors).toEqual([]);
      const shotDir = process.env.CONNECT_GRID_SHOT_DIR;
      if (shotDir && (width === 393 || width === 1440)) {
        fs.mkdirSync(shotDir, { recursive: true });
        await page.locator("[data-app-scroll-root]").evaluate((node) => { node.scrollTop = 0; });
        await page.screenshot({ path: path.join(shotDir, `connect-${width}-${dark ? "dark" : "light"}-top.png`) });
        await showConnectTab(page, "Find people");
        await cards.first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(shotDir, `connect-${width}-${dark ? "dark" : "light"}-people.png`) });
      }
    });
  }
}

for (const width of [320, 1440]) {
  test(`keeps a long connection name clear of actions at ${width}px`, async ({ page }) => {
    await open(page, width, false, undefined, () => { document.documentElement.dataset.longConnectionName = "1"; });
    await settle(page, width);
    await showConnectTab(page, "Connections");
    const row = page.getByTestId("connect-my-connections-group").getByTestId("connect-person-row").filter({ hasText: "24E2100221 Mayank Featherstonehaugh-Rajendran" });
    await expect(row).toHaveCount(1);
    // The name wraps in its column and the row grows; nothing is cut off or
    // pushed under the actions.
    const fit = await row.evaluate(node => {
      const title = node.querySelector<HTMLElement>('[data-slot="settings-row-title"]')!;
      const trailing = node.querySelector('[data-slot="settings-row-trailing"]')!;
      const style = getComputedStyle(title);
      return title.scrollWidth <= title.clientWidth + 1 && title.getBoundingClientRect().right <= trailing.getBoundingClientRect().left && style.overflowWrap === 'anywhere' && style.textOverflow !== 'ellipsis' && node.getBoundingClientRect().height >= title.getBoundingClientRect().height;
    });
    expect(fit).toBe(true);
    await expect(row.getByRole("button", { name: /^Message / })).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  });
}

for (const width of [320, 393, 1440]) {
  test(`stacks an empty search and keeps its invite above bottom chrome at ${width}px`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await open(page, width, false, undefined, () => {
      document.documentElement.dataset.emptyDirectoryOnQuery = "1";
      document.documentElement.dataset.bottomChrome = "1";
    });
    await settle(page, width);
    await expect(page).toHaveURL("http://localhost/connect-page-grid");
    await expect(page).toHaveTitle("Connect layout fixture");
    await expect(page.locator("nextjs-portal, vite-error-overlay")).toHaveCount(0);

    const query = "avery.with.a.very.long.identity@international-research.example.com";
    await showConnectTab(page, "Find people");
    const search = page.getByRole("textbox", { name: "Search people" });
    await search.fill(query);
    await search.press("Enter");
    const group = page.getByTestId("connect-directory-group");
    const empty = group.getByTestId("settings-row").filter({ hasText: `No one matches "${query}"` });
    const invite = group.getByTestId("connect-invite-to-one");
    await expect(empty).toHaveCount(1);
    await expect(invite).toBeVisible();
    await expect(group.getByTestId("directory-person-row")).toHaveCount(0);
    // Search focus can still be smoothly scrolling the page. Read all viewport
    // boxes in one turn so scrolling cannot move between measurements.
    const { emptyBox, inviteBox, groupBox } = await group.evaluate((node, label) => {
      const row = [...node.querySelectorAll('[data-testid="settings-row"]')]
        .find((candidate) => candidate.textContent?.includes(label));
      const box = (element: Element | null | undefined) => {
        if (!element) return null;
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      return {
        emptyBox: box(row),
        inviteBox: box(node.querySelector('[data-testid="connect-invite-to-one"]')),
        groupBox: box(node),
      };
    }, `No one matches "${query}"`);
    expect(emptyBox).not.toBeNull();
    expect(inviteBox).not.toBeNull();
    expect(groupBox).not.toBeNull();
    expect(inviteBox!.y).toBeGreaterThanOrEqual(emptyBox!.y + emptyBox!.height);
    expect(Math.abs(emptyBox!.width - groupBox!.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(inviteBox!.width - groupBox!.width)).toBeLessThanOrEqual(2);
    expect(await empty.locator('[data-slot="settings-row-title"]').evaluate(node => {
      const style = getComputedStyle(node);
      return node.scrollWidth <= node.clientWidth + 1 && style.overflowWrap === "anywhere";
    })).toBe(true);

    await page.locator("[data-app-scroll-root]").evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect.poll(async () => {
      const last = await invite.boundingBox();
      const chrome = await page.locator("[data-fixture-bottom-shell]").boundingBox();
      return Boolean(last && chrome && last.y + last.height <= chrome.y);
    }).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    const shotDir = process.env.CONNECT_GRID_SHOT_DIR;
    if (shotDir && width === 393) {
      fs.mkdirSync(shotDir, { recursive: true });
      await page.screenshot({ path: path.join(shotDir, `connect-393-empty-search-${testInfo.project.name}.png`) });
    }
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(search).toHaveValue("");
    await expect(group.getByTestId("directory-person-row")).toHaveCount(3);
    await expect(empty).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test(`wraps a long directory identity beside its action at ${width}px`, async ({ page }, testInfo) => {
    await open(page, width, false, undefined, () => {
      document.documentElement.dataset.longDirectoryIdentity = "1";
    });
    await showConnectTab(page, "Find people");
    const cards = page.getByTestId("directory-person-row");
    await expect(cards).toHaveCount(3);
    const first = cards.first();
    await expect(first).toContainText("Avery Featherstonehaugh-Rajendran");
    await expect(first).not.toContainText("a***@international-research-department.example.com");
    await expect(first).not.toContainText("98******10");
    const groupBox = await page.getByTestId("connect-directory-group").boundingBox();
    const cardBox = await first.boundingBox();
    expect(groupBox).not.toBeNull();
    expect(cardBox).not.toBeNull();
    expect(Math.abs(cardBox!.width - groupBox!.width)).toBeLessThanOrEqual(2);
    expect(await first.evaluate(node => [...node.querySelectorAll<HTMLElement>("span, button")]
      .every(child => child.scrollWidth <= child.clientWidth + 1))).toBe(true);
    const add = first.getByRole("button", { name: "Connect", exact: true });
    await expect(add).toBeEnabled();
    const actionBox = await add.boundingBox();
    // Outer button owns the 44px touch target around the compact 36px visual pill.
    expect(actionBox!.height).toBeGreaterThanOrEqual(44);
    const pill = await add.locator('[data-slot="connect-row-action-pill"]').boundingBox();
    expect(pill!.height).toBe(36);
    expect(actionBox!.x + actionBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
    // The identity keeps its own column: the action never sits on the text.
    const textBox = await first.locator('[data-slot="settings-row-title"]').boundingBox();
    expect(textBox!.x + textBox!.width).toBeLessThanOrEqual(actionBox!.x + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    const shotDir = process.env.CONNECT_GRID_SHOT_DIR;
    if (shotDir && width === 393) {
      fs.mkdirSync(shotDir, { recursive: true });
      await first.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(shotDir, `connect-393-long-identity-${testInfo.project.name}.png`) });
    }
  });
}

for (const width of [390, 1280]) {
  for (const dark of [false, true]) {
    test(`Connect search has a neutral hairline and visible accent focus at ${width}px ${dark ? "dark" : "light"}`, async ({ page }, testInfo) => {
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await open(page, width, dark);
      await settle(page, width);
      const { color, accent, ring } = await page.locator("[data-connect-page]").evaluate(node => {
        const ref = document.createElement("span");
        ref.style.borderColor = "color-mix(in srgb, var(--foreground) 12%, transparent)";
        ref.style.color = "var(--app-accent)";
        ref.style.boxShadow = "0 0 0 3px color-mix(in srgb, var(--app-accent) 14%, transparent)";
        node.appendChild(ref);
        const style = getComputedStyle(ref);
        const tokens = { color: style.borderTopColor, accent: style.color, ring: style.boxShadow };
        ref.remove();
        return tokens;
      });
      expect(accent).not.toBe(color);
      const check = async (field: ReturnType<Page["getByRole"]>) => {
        await field.scrollIntoViewIfNeeded();
        await expect(field).toHaveValue("");
        await expect(field).toHaveCSS("border-top-width", "1px");
        await expect(field).toHaveCSS("border-top-color", color);
        await field.hover();
        await expect(field).toHaveCSS("border-top-color", color);
        await field.focus();
        await expect(field).toHaveCSS("border-top-color", accent);
        await expect(field).toHaveCSS("border-top-width", "1px");
        await expect(field).toHaveCSS("outline-style", "none");
        await expect(field).toHaveCSS("outline-width", "0px");
        await expect(field).toHaveCSS("box-shadow", ring);
        await field.fill("Avery");
        await expect(field).toHaveCSS("border-top-color", accent);
        await expect(field).toHaveCSS("outline-width", "0px");
        await field.fill("");
        await field.blur();
        await expect(field).toHaveCSS("box-shadow", "none");
        await expect(field).toHaveCSS("border-top-color", color);
        return field.evaluate((input) => {
          const { x, y, width, height } = input.getBoundingClientRect();
          const { backgroundColor, borderRadius, borderColor, fontSize } = getComputedStyle(input);
          return { x, y, width, height, backgroundColor, borderRadius, borderColor, fontSize };
        });
      };
      await showConnectTab(page, "Find people");
      const findPeople = page.getByRole("textbox", { name: "Search people", exact: true });
      await expect(findPeople).toHaveAttribute("placeholder", "Search by name or mail");
      const filters = page.getByRole("group", { name: "Filter people search" });
      await expect(filters.getByRole("button")).toHaveText(["All", "Name", "Mail"]);
      await filters.getByRole("button", { name: "Mail" }).click();
      await expect(findPeople).toHaveAttribute("placeholder", "Search by mail");
      await filters.getByRole("button", { name: "All" }).click();
      const discovery = await check(findPeople);
      await page.screenshot({ path: testInfo.outputPath("find-people.png") });
      await showConnectTab(page, "Connections");
      expect(await check(page.getByRole("searchbox", { name: "Search my connections by name or mail" }))).toEqual(discovery);
      await page.screenshot({ path: testInfo.outputPath("connections.png") });
      await page.evaluate(() => {
        document.documentElement.dataset.realCircles = "1";
        document.documentElement.dataset.circleSearchPortal = "1";
      });
      await showConnectTab(page, "Circles");
      const circleSearch = page.locator('[data-connect-surface="circles"]').getByRole("searchbox", { name: "Search your and joined circles" });
      expect(await check(circleSearch)).toEqual(discovery);
      await page.screenshot({ path: testInfo.outputPath("circles.png") });
      await expect(page.locator("select")).toHaveCount(0);
      expect(pageErrors).toEqual([]);
    });
  }
}

for (const width of [390, 1280]) {
  for (const dark of [false, true]) {
    test(`Connect header offset at ${width}px ${dark ? "dark" : "light"}`, async ({ page }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await open(page, width, dark, undefined, () => {
        document.documentElement.dataset.realCircles = "1";
        document.documentElement.dataset.initialQuery = "?tab=circles";
      });
      const circles = page.getByRole("tab", { name: "Circles", exact: true });
      await expect(circles).toHaveAttribute("aria-selected", "true");
      const search = page.getByPlaceholder("Search circles");
      await expect(search).toBeVisible();
      const header = page.getByTestId("connect-sticky-header");
      const checkOffset = async () => {
        await expect.poll(async () => {
          const headerRect = await header.evaluate(node => node.getBoundingClientRect().toJSON());
          const searchRect = await search.evaluate(node => node.getBoundingClientRect().toJSON());
          return headerRect.height > 0 && searchRect.top >= headerRect.bottom - 1;
        }).toBe(true);
      };
      await checkOffset();
      // Capture the deep link independently of the JS swipe animation.
      await expect(search).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath("connect-header.png"), animations: "disabled" });
      await page.getByRole("tab", { name: "Connections", exact: true }).click();
      await expect(circles).toHaveAttribute("aria-selected", "false");
      await header.evaluate(node => { node.style.minHeight = "150.5px"; });
      await circles.click();
      await expect(circles).toHaveAttribute("aria-selected", "true");
      await expect(search).toBeInViewport();
      await checkOffset();
      expect(errors).toEqual([]);
    });
  }
}

// ---- Profile type roles (profile-ui skill) ------------------------------------
for (const width of [320, 393, 1440]) {
  test(`Circle type hierarchy preserves owned and joined circles at ${width}px`, async ({ page }) => {
    await open(page, width, false, undefined, () => {
      document.documentElement.dataset.realCircles = "1";
      document.documentElement.dataset.customCircles = "1";
    });
    await settle(page, width);
    await page.getByRole("tab", { name: "Circles", exact: true }).click();
    const group = page.getByRole("region", { name: "Finance circles", exact: true });
    await expect(group.getByText("Investments", { exact: true })).toBeVisible();
    await expect(group.getByRole("heading", { level: 3 })).toHaveCSS("font-size", "17px");
    const owned = page.getByTestId("connect-circle-group-owned");
    const joined = page.getByTestId("connect-circle-group-joined");
    await expect(owned.getByRole("region", { name: "Family circles", exact: true })).toContainText("Weekend family");
    await expect(owned.getByRole("region", { name: "Friends circles", exact: true })).toContainText("Old classmates");
    await expect(owned.getByRole("region", { name: "Other circles", exact: true })).toContainText("Project team");
    await expect(joined).toContainText("Shared budget");
    expect(await group.evaluate(node => node.closest('[data-testid="connect-circle-group-owned"]') !== null)).toBe(true);
    expect(await owned.evaluate(node => Boolean(node.compareDocumentPosition(document.querySelector('[data-testid="connect-circle-group-joined"]')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    await expect(group.getByRole("button", { name: "Options for Investments" })).toHaveCount(0);
    await group.getByRole("button", { name: "Open Investments", exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`circle-types-${width}.png`), animations: "disabled" });
    await group.getByRole("button", { name: "Delete Finance type" }).click();
    await expect(page.getByRole("alertdialog")).toContainText("Your circles and their members will stay. They will appear without a type heading");
    await page.getByRole("button", { name: "Delete type", exact: true }).click();
    await expect(group).toBeHidden();
    await expect(page.getByTestId("connect-circle-group-owned").getByText("Investments", { exact: true })).toBeVisible();
  });
}

// Values are the Profile pane's, read from the running native app on 2026-10-18.
const read = (page: Page, selector: string, index = 0) =>
  page.locator(selector).nth(index).evaluate((node) => {
    const s = getComputedStyle(node);
    return { size: s.fontSize, weight: s.fontWeight, line: s.lineHeight, color: s.color };
  });

for (const width of [320, 393, 768]) {
  test(`Connect uses its own readable roles at ${width}px without changing shell typography`, async ({ page }) => {
    await open(page, width, false);
    await settle(page, width);
    const shell = await read(page, '[data-testid="top-app-bar-breadcrumb-trail"]');
    await showConnectTab(page, "Connections");
    const row = '[data-testid="connect-my-connections-group"] [data-testid="connect-person-row"]';
    expect(await read(page, `${row} [data-slot="settings-row-title"]`)).toMatchObject({ size: "14px", weight: "550", line: "21px" });
    expect(await read(page, `${row} [data-slot="settings-row-description"]`)).toMatchObject({ size: "12px", weight: "400", line: "18px" });
    await showConnectTab(page, "Find people");
    expect(await read(page, '[data-testid="directory-person-row"] [data-slot="settings-row-title"]')).toMatchObject({ size: "14px", weight: "550", line: "21px" });
    const directory = page.getByRole("button", { name: "Current directory: People" });
    await expect(directory).toBeVisible();
    expect(await directory.evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    expect(await directory.locator("span").first().evaluate(node => {
      const style = getComputedStyle(node);
      return { size: style.fontSize, line: style.lineHeight };
    })).toMatchObject({ size: "12px", line: "18px" });
    await page.locator("[data-connect-page]").evaluate(node => {
      const scopedClass = [...node.classList].find(name => name.includes("workspace"));
      if (!scopedClass) throw new Error("Connect typography scope is missing");
      node.removeAttribute("class");
      const outer = node.closest("[data-typography-scope]");
      outer?.removeAttribute("class");
    });
    expect(await read(page, '[data-testid="directory-person-row"] [data-slot="settings-row-title"]')).not.toMatchObject({ size: "14px", line: "21px" });
    expect(await read(page, '[data-testid="top-app-bar-breadcrumb-trail"]')).toEqual(shell);
  });

  test(`a drag that starts inside My connections scrolls its full roster at ${width}px`, async ({ page }) => {
    await open(page, width, false, undefined, () => {
      document.documentElement.dataset.connections = "24";
      document.documentElement.dataset.bottomChrome = "1";
    });
    await expect(page.getByTestId("connect-my-connections-group").getByTestId("connect-person-row")).toHaveCount(24, { timeout: 30_000 });
    await expect(page.getByTestId("directory-person-row")).toHaveCount(3);
    await showConnectTab(page, "Connections");
    const root = page.locator("[data-app-scroll-root]");
    const list = page.locator("#connect-my-connections-panel");
    const rows = page.getByTestId("connect-my-connections-group").getByTestId("connect-person-row");

    // The list is part of the page: not a scroller, not a scroll trap.
    const supportsOverscroll = await page.evaluate(() =>
      CSS.supports("overscroll-behavior-y", "contain"),
    );
    const listStyle = await list.evaluate(node => {
      const style = getComputedStyle(node);
      return {
        overflowY: style.overflowY,
        overscroll: style.getPropertyValue("overscroll-behavior-y"),
        own: node.scrollHeight - node.clientHeight,
      };
    });
    expect(listStyle).toMatchObject({ overflowY: "visible", own: 0 });
    if (supportsOverscroll) expect(listStyle.overscroll).toBe("auto");

    const wheelFromRow = async () => {
      const box = await rows.nth(3).boundingBox();
      await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
      const before = await root.evaluate((node) => node.scrollTop);
      for (let step = 0; step < 6; step += 1) await page.mouse.wheel(0, 700);
      await page.waitForTimeout(150);
      return (await root.evaluate((node) => node.scrollTop)) - before;
    };
    // The active pager measures its height in ResizeObserver + rAF after the
    // rows mount. Wait for that layout commit before testing wheel propagation.
    await expect.poll(() => root.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeGreaterThan(600);
    // A real gesture can begin after the page has already moved.
    await root.evaluate((node) => { node.scrollTop = 12; });
    await expect.poll(() => root.evaluate((node) => node.scrollTop)).toBe(12);
    const maxScroll = await root.evaluate((node) => node.scrollHeight - node.clientHeight);
    // The gesture carries all the way to the end of the page, through People.
    await wheelFromRow();
    await expect.poll(() => root.evaluate((node) =>
      node.scrollHeight - node.clientHeight - node.scrollTop,
    )).toBeLessThanOrEqual(2);

    // The last result and its action stay clear of the bottom chrome.
    await root.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await expect.poll(async () => {
      const last = await rows.last().boundingBox();
      const chrome = await page.locator("[data-fixture-bottom-shell]").boundingBox();
      return Boolean(last && chrome && last.y + last.height <= chrome.y);
    }).toBe(true);

    // The 44px action targets reach past the column, so the list's shell must not
    // be a clipped box: a clipped one can be scrolled sideways (a click that
    // scrolls the target into view moved every row 10px left and cut the avatars).
    const shell = page.locator('[data-testid="connect-my-connections-group"] [data-slot="settings-group-shell"]');
    expect(await shell.evaluate((node) => getComputedStyle(node).overflowX)).toBe("visible");
    await page.getByRole("button", { name: /^Options for/ }).last().focus();
    expect(await shell.evaluate((node) => node.scrollLeft)).toBe(0);

    // Negative control: the old markup (a capped list that contains its
    // overscroll) swallows the same gesture, so the assertion above can fail.
    if (supportsOverscroll) {
      await root.evaluate((node) => { node.scrollTop = 0; });
      await list.evaluate((node) => node.classList.add("max-h-[min(60dvh,28rem)]", "overflow-y-auto", "overscroll-contain"));
      expect(await wheelFromRow()).toBeLessThan(maxScroll / 2);
    }
  });
}

// 200% enlargement of the narrowest and the standard phone is a 160px and a 196px
// layout viewport. Long names wrap and rows grow; nothing is clipped, nothing
// slides under an action, and the page does not scroll sideways.
for (const width of [160, 196]) {
  test(`keeps long names and actions readable at 200% enlargement (${width}px layout width)`, async ({ page }) => {
    await open(page, width, false, undefined, () => {
      document.documentElement.dataset.longConnectionName = "1";
      document.documentElement.dataset.longDirectoryIdentity = "1";
    });
    await expect(page.getByTestId("connect-my-connections-group").getByTestId("connect-person-row")).toHaveCount(6, { timeout: 30_000 });
    await expect(page.getByTestId("directory-person-row")).toHaveCount(3);
    const fits: boolean[] = [];
    for (const view of ["Connections", "Find people"] as const) {
      await showConnectTab(page, view);
      const rows = page.getByTestId(view === "Connections" ? "connect-person-row" : "directory-person-row");
      fits.push(...await rows.evaluateAll((nodes, viewport) => nodes.map((row) => {
      const box = row.getBoundingClientRect();
      const text = row.querySelector<HTMLElement>('[data-slot="settings-row-title"]')!.getBoundingClientRect();
      const trailing = row.querySelector('[data-slot="settings-row-trailing"]')!.getBoundingClientRect();
      const reach = [...row.querySelectorAll<HTMLElement>('[data-slot="settings-row-trailing"] button')]
        .every((button) => { const r = button.getBoundingClientRect(); return r.left >= 0 && r.right <= viewport && r.width >= 44 && r.height >= 44; });
      return (text.right <= trailing.left + 1 || text.bottom <= trailing.top + 1) && box.right <= viewport + 1 && reach;
    }), width));
    }
    expect(fits.length).toBeGreaterThan(8);
    expect(fits.every(Boolean)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  });
}

for (const width of [393, 1440]) {
  for (const dark of [false, true]) {
    test(`Connection count stays in the roster header at ${width}px ${dark ? "dark" : "light"}`, async ({ page }) => {
      await open(page, width, dark);
      await settle(page, width);
      const tabs = page.getByRole("tablist", { name: "Connection views" });
      const mine = tabs.getByRole("tab", { name: "Connections", exact: true });
      // The three tabs share one fixed rail. The live count belongs beside
      // Refresh in the roster, so loading it cannot resize the tab labels.
      const group = page.getByTestId("connect-my-connections-group");
      const count = group.getByText("6 connections", { exact: true });
      const refresh = group.getByRole("button", { name: "Refresh contacts" });
      await expect(count).toBeVisible();
      await expect(count).toHaveCSS("font-size", "14px");
      await expect(count).toHaveCSS("line-height", "21px");
      // Refresh is centered beside the roster count in the header.
      const [stack, action] = await Promise.all([count.boundingBox(), refresh.boundingBox()]);
      expect(Math.abs(stack!.y + stack!.height / 2 - action!.y - action!.height / 2)).toBeLessThanOrEqual(2);
      expect(stack!.x + stack!.width).toBeLessThanOrEqual(action!.x);
      await expect(mine).toHaveText("Connections");
      const activeWidth = (await mine.boundingBox())!.width;
      await showConnectTab(page, "Find people");
      await expect(mine).toHaveAttribute("aria-selected", "false");
      await expect(mine).toHaveText("Connections");
      expect((await mine.boundingBox())!.width).toBeCloseTo(activeWidth, 1);
      await showConnectTab(page, "Connections");
      await expect(mine).toHaveAttribute("aria-selected", "true");
      await expect(count).toBeVisible();
      await expect(tabs).toHaveCSS("border-bottom-width", "0px");
      await page.screenshot({ path: test.info().outputPath(`connections-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
    });
  }
}

async function assertPlainActionHover(action: import("@playwright/test").Locator) {
  await expect(action).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const hoverFill = await action.evaluate(node => {
    const sample = document.createElement("span");
    sample.style.backgroundColor = "color-mix(in oklab, var(--foreground) 5%, transparent)";
    node.appendChild(sample);
    const fill = getComputedStyle(sample).backgroundColor;
    sample.remove();
    return fill;
  });
  await action.hover();
  await expect(action).toHaveCSS("background-color", hoverFill);
}

for (const width of [393, 1440]) {
  for (const presentation of ["page", "modal"]) {
    test(`Create Circle reuses Connect typography in ${presentation} at ${width}px`, async ({ page }) => {
      const prepare = presentation === "modal" ? () => {
        document.documentElement.dataset.realCircles = "1";
        document.documentElement.dataset.customCircles = "1";
        document.documentElement.dataset.initialQuery = "?tab=circles&action=create-circle";
        document.documentElement.dataset.createModal = "1";
      } : () => {
        document.documentElement.dataset.realCircles = "1";
        document.documentElement.dataset.customCircles = "1";
        document.documentElement.dataset.initialQuery = "?tab=circles&action=create-circle";
      };
      await open(page, width, presentation === "modal", undefined, prepare);
      if (presentation === "modal") await expect(page.getByRole("dialog", { name: "Create a Circle" })).toBeVisible();
      const form = page.getByTestId("one-location-create-circle-flow");
      const name = form.getByRole("textbox", { name: "Circle name" });
      await expect(name).toBeVisible();
      await expect(name).toHaveCSS("font-size", width <= 620 ? "16px" : "14px");
      await expect(name).toHaveCSS("line-height", width <= 620 ? "24px" : "21px");
      await expect(form.getByText("Circle name", { exact: true })).toHaveCSS("font-size", "14px");
      await expect(form.getByText("Circle name", { exact: true })).toHaveCSS("font-weight", "550");
      await expect(form.getByRole("radio", { name: "Finance", exact: true })).toBeVisible();
      await form.getByRole("radio", { name: "Other", exact: true }).click();
      const type = form.getByRole("textbox", { name: "Type name (optional)" });
      await assertThinFocusedCircleType(type, width <= 620 ? "16px" : "14px");
      await expect(form.getByText("Type name (optional)", { exact: true })).toHaveCSS("font-size", "14px");
      const error = form.getByText("Enter a Circle name.", { exact: true });
      await expect(error).toHaveCSS("font-size", "12px");
      await expect(error).toHaveCSS("line-height", "18px");
      await expect(error).toHaveCSS("color", presentation === "modal" ? "rgb(255, 69, 58)" : "rgb(255, 59, 48)");
      await expect(form.getByText("Reuse this type for other circles. You can keep up to 3 custom types.")).toHaveCSS("font-size", "12px");
      await page.screenshot({ path: test.info().outputPath(`create-circle-${presentation}-${width}.png`), animations: "disabled" });
    });
  }
  test(`Connect inline actions use one hover layer at ${width}px`, async ({ page }) => {
    await open(page, width, false);
    await settle(page, width);
    const tabs = page.getByRole("tablist", { name: "Connection views" });
    const mine = tabs.getByRole("tab", { name: "Connections", exact: true });
    await mine.click();
    const discover = tabs.getByRole("tab", { name: "Find people" });
    const refresh = page.getByRole("button", { name: "Refresh contacts" });
    const profile = page.getByRole("button", { name: "Open Jordan Lee's profile", exact: true });

    await expect(discover).toHaveAttribute("aria-selected", "false");
    // Message and Options are icon actions that keep a centred hover circle;
    // their geometry is covered by the centering test below.
    await discover.hover();
    await expect(discover).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(discover.locator("md-ripple")).toHaveCount(0);
    await assertPlainActionHover(refresh);
    await expect(refresh.locator("md-ripple")).toHaveCSS("--md-ripple-hover-opacity", "0");

    await profile.hover();
    await expect(profile).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const title = page.getByTestId("connect-person-row").filter({ has: profile }).locator('[data-slot="settings-row-title"]');
    await expect(title).toHaveCSS("text-decoration-line", "none");
    await page.screenshot({ path: test.info().outputPath(`inline-hover-${width}.png`), animations: "disabled" });
  });

  test(`Connection icons and their feedback stay centered in 44px targets at ${width}px`, async ({ page }) => {
    await open(page, width, false);
    await settle(page, width);
    await showConnectTab(page, "Connections");
    const row = page.getByTestId("connect-person-row").filter({ has: page.getByRole("button", { name: "Message Jordan Lee", exact: true }) });
    for (const label of ["Message Jordan Lee", "Options for Jordan Lee"]) {
      const action = row.getByRole("button", { name: label, exact: true });
      await expect(action.locator("md-ripple")).not.toHaveCSS("--md-ripple-pressed-opacity", "0");
      const geometry = await action.evaluate(node => {
        const target = node.getBoundingClientRect();
        const icon = node.querySelector("svg")!.getBoundingClientRect();
        const feedback = node.querySelector(".morphy-ripple-host")!.getBoundingClientRect();
        const centre = (box: DOMRect): [number, number] => [box.left + box.width / 2, box.top + box.height / 2];
        const apart = (a: [number, number], b: [number, number]) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
        return {
          target: [target.width, target.height],
          glyphOffTarget: apart(centre(icon), centre(target)),
          feedbackOffGlyph: apart(centre(feedback), centre(icon)),
          feedbackInsideTarget: feedback.width < target.width && feedback.height < target.height,
        };
      });
      expect(geometry.target, label).toEqual([44, 44]);
      expect(geometry.glyphOffTarget, label).toBeLessThanOrEqual(0.5);
      expect(geometry.feedbackOffGlyph, label).toBeLessThanOrEqual(1);
      expect(geometry.feedbackInsideTarget, label).toBe(true);
    }
    const [message, options] = await Promise.all(["Message Jordan Lee", "Options for Jordan Lee"].map(label => row.getByRole("button", { name: label, exact: true }).boundingBox()));
    expect(message!.x + message!.width).toBeLessThanOrEqual(options!.x + 0.5);
  });
  for (const joined of [false, true]) {
    test(`Join with code uses one hover layer with joined=${joined} at ${width}px`, async ({ page }) => {
      const prepare = joined ? () => {
        document.documentElement.dataset.realCircles = "1";
        document.documentElement.dataset.customCircles = "1";
        document.documentElement.dataset.initialQuery = "?tab=circles";
      } : () => {
        document.documentElement.dataset.realCircles = "1";
        document.documentElement.dataset.initialQuery = "?tab=circles";
      };
      await open(page, width, false, undefined, prepare);
      if (joined) await expect(page.getByTestId("connect-circle-group-joined")).toBeVisible();
      else await expect(page.getByText("Make a circle", { exact: true })).toBeVisible();
      const join = page.getByTestId("connect-circle-join");
      await join.scrollIntoViewIfNeeded();
      await expect(join).toHaveCSS("background-color", "rgb(255, 255, 255)");
      await join.hover();
      await expect(join).not.toHaveCSS("background-color", "rgb(255, 255, 255)");
      await expect(join.locator("[data-ripple-mode]")).toHaveCount(0);
      const gap = await join.evaluate(node => {
        const icon = node.querySelector("svg")!.getBoundingClientRect();
        const text = node.querySelector("span > span")!.getBoundingClientRect();
        return text.left - icon.right;
      });
      expect(gap).toBeCloseTo(6, 1);
    });
  }
}

for (const width of [393, 1440]) {
  test(`Network Connect action matches directory at ${width}px`, async ({ page }) => {
    await open(page, width, false, undefined, () => { document.documentElement.dataset.networkActions = "1"; });
    await settle(page, width);
    const pillStyle = (node: Element) => {
      const style = getComputedStyle(node);
      return { color: style.color, background: style.backgroundColor, border: style.borderColor,
        width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height,
        font: style.fontSize, weight: style.fontWeight, radius: style.borderRadius };
    };
    await showConnectTab(page, "Find people");
    const expected = await page.getByTestId("connect-directory-group").locator('[data-slot="connect-row-action-pill"]').first().evaluate(pillStyle);
    await page.getByRole("button", { name: "Explore the network", exact: true }).click();
    const button = page.getByRole("button", { name: "Connect with Avery Stone", exact: true });
    await expect(button).toBeVisible();
    // Wait for the preview's entry transform before comparing painted sizes.
    await expect.poll(() => button.locator('[data-slot="connect-row-action-pill"]').evaluate(pillStyle)).toEqual(expected);
    await page.screenshot({ path: test.info().outputPath(`network-actions-${width}.png`), animations: "disabled" });
  });
}
