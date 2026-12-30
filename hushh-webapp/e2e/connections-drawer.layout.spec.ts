import { expectHeaderControl, verifyChatHeaderControls } from "./helpers/header-control-geometry";
import { verifyHistoryMovement } from "./helpers/history-motion";
import { expectPaneRestingAtFrame, mountAppChrome, hitAt, awaitClosedHistoryGeometry } from "./helpers/drawer-geometry";
import { expect, test, type Locator } from "./helpers/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { HUSHH_MARK_PATH } from "../lib/brand/hushh-mark";
import { touchHeight } from "./helpers/touch-target";
import {
  productFontStyle,
  stripAppFontFaces,
  awaitProductFont,
} from "./fixtures/product-font";

let script: string;
let css: string;
test.beforeAll(async () => {
  const root = process.cwd();
  const workspace = fs.readFileSync(path.join(root, "components/agent/agent-chat-workspace.tsx"), "utf8");
  const profileTriggerClass = workspace.match(/data-agent-chat-one-profile-trigger[\s\S]*?className="([^"]+)"/)?.[1];
  if (!profileTriggerClass) throw new Error("Missing production One profile trigger");
  const identityClass = workspace.match(/data-agent-chat-header-region="identity"\s+className="([^"]+)"/)?.[1];
  const nameClass = workspace.match(/<div[^>]*className="(truncate text-base[^"]+)"[^>]*>\s*\{isPuppySurface/)?.[1];
  if (!identityClass || !nameClass) throw new Error("Missing production One header identity");
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  for (const className of [profileTriggerClass, identityClass, nameClass])
    for (const candidate of className.split(/\s+/)) candidates.add(candidate);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "connections-drawer-"));
  await build({
    configFile: false,
    logLevel: "error",
    oxc: { jsx: { runtime: "automatic" } },
    plugins: [
      {
        name: "fixture-css-candidates",
        enforce: "pre",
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
          "@/hooks/use-auth",
          "@/lib/services/auth-service",
          "@/lib/firebase",
          "@/lib/firebase/auth-context",
          "@/lib/firebase/config",
          "@/lib/vault/vault-context",
          "@/lib/services/api-service",
          "./api-service",
          "./auth-service",
          "./agent-chat-client",
          "@/lib/chat/mail-choices",
          "@/lib/services/todo-list-pkm-service",
          "@/lib/cache/cache-sync-service",
          "@/lib/capacitor",
          "@/lib/profile/gmail-connector-store",
          "@/lib/services/gmail-receipts-service",
          "@/lib/calendar/use-calendar-connection-status",
          "@/lib/pkm/pkm-domain-resource",
          "@/lib/finance/plaid-vault/vault-sync",
          "@/lib/connections/custom-connector-configuration",
          "@/lib/pkm/use-live-mirror-view",
          "next/navigation",
        ].map((find) => ({
          // Vite string aliases match subpaths; every boundary mock is exact.
          find: new RegExp(`^${find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
          replacement: path.join(
            root,
            "e2e/fixtures/connections-boundaries.tsx",
          ),
        })),
        {
          find: /^@\/lib\/one\/connector-custody$/,
          replacement: path.join(root, "e2e/fixtures/connector-custody-boundary.ts"),
        },
        // PKM imports these same providers as siblings. Keep their boundary
        // synthetic for both import spellings instead of loading Firebase.
        {
          find: /^\.\/(?:api-service|auth-service)$/,
          replacement: path.join(root, "e2e/fixtures/connections-boundaries.tsx"),
        },
        { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
      ],
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env": "{}",
      __ONE_PROFILE_TRIGGER_CLASS__: JSON.stringify(profileTriggerClass),
      __ONE_HEADER_IDENTITY_CLASS__: JSON.stringify(identityClass),
      __ONE_HEADER_NAME_CLASS__: JSON.stringify(nameClass),
    },
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/connections-drawer.tsx"),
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
  const { transform } = await import("lightningcss");
  const optimized = transform({
    filename: "globals.css", code: Buffer.from(compiler.build([...candidates])), minify: true,
  }).code.toString();
  css = stripAppFontFaces(optimized) + productFontStyle() +
    fs.readdirSync(outDir).filter(name => name.endsWith(".css"))
      .map(name => fs.readFileSync(path.join(outDir, name), "utf8")).join("\n");
});

/** Both native-alpha encodings of a pose: Apple HEVC (.mov) and VP9 WebM (.webm). */
const PRESENCE_VIDEO = /^http:\/\/localhost\/one-presence\/video\/alpha\/[a-z-]+\.(?:mov|webm)$/;

test.beforeEach(async ({ page }) => {
  const fixtureErrors: string[] = [];
  page.on("pageerror", (error) => fixtureErrors.push(error.message));
  const mark = fs.readFileSync(path.join(process.cwd(), "public", new URL(HUSHH_MARK_PATH, "http://localhost").pathname));
  await page.route("**/_next/image?**", route => {
    if (new URL(route.request().url()).searchParams.get("url") === HUSHH_MARK_PATH)
      return route.fulfill({ contentType: "image/png", body: mark });
    return route.continue();
  });
  await page.route(`**${HUSHH_MARK_PATH}`, route => route.fulfill({ contentType: "image/png", body: mark }));
  await page.route("http://localhost/one-presence/*.png", route =>
    route.fulfill({
      contentType: "image/png",
      body: fs.readFileSync(path.join(process.cwd(), "public", new URL(route.request().url()).pathname)),
    }),
  );
  await page.route(PRESENCE_VIDEO, servePresenceFile);
  await page.route(/^http:\/\/localhost\/one-presence\/poster\/(?:compact\/)?[a-z]+\.png$/, servePresenceFile);
  let status = "connected";
  let documents: { documentId: string; name: string; status: string; backgroundProcessing: boolean }[] = [];
  await page.route(/^http:\/\/localhost\/icons\/connectors\/[a-z0-9-]+\.(?:svg|png|jpg)$/, (route) =>
    route.fulfill({
      contentType: route.request().url().endsWith(".svg") ? "image/svg+xml" : route.request().url().endsWith(".png") ? "image/png" : "image/jpeg",
      body: fs.readFileSync(path.join(process.cwd(), "public", new URL(route.request().url()).pathname)),
    }),
  );
  await page.route("http://localhost/connections-fixture*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><title>One Connectors contract</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
    }),
  );
  await page.route("**/api/connectors**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    let body: unknown = {};
    if (url.pathname === "/api/connectors")
      body = {
        features: {
          connections_panel_v2: true,
          google_drive_connection: true,
          google_drive_live: true,
          google_drive_picker: true,
          drive_document_indexing: true,
          drive_four_group_index: new URL(page.url()).searchParams.has("data-packets"),
        },
        connectors: [
          {
            connectorId: "google_drive",
            status,
            available: true,
            accountLabel: "drive-owner@synthetic.invalid",
            profile: new URL(page.url()).searchParams.has("data-packets") ? "live" : null,
            authStyle: "oauth",
          },
        ],
      };
    else if (url.pathname === "/api/connectors/google_drive/groups") body = {
      status: { enabled: true, state: "ready", revision: 1, timeZone: "UTC", listedFiles: 54, indexedFiles: 54,
        counts: { financial_statements: 51, insurance_statements: 0, non_financial_statements: 0, personal_documents: 0, kept: 3 }, listingComplete: true, limited: false, lastRunAt: null },
      groups: [{ shelf: "financial_statements", name: "Financial Assets" }, { shelf: "insurance_statements", name: "Insurance" },
        { shelf: "non_financial_statements", name: "Non-Financial Records" }, { shelf: "personal_documents", name: "Personal Documents" }], folders: [],
    };
    else if (url.pathname.startsWith("/api/connectors/google_drive/groups/") && url.pathname.endsWith("/files")) {
      const cursor = Number(url.searchParams.get("cursor") || 0), total = url.pathname.includes("financial_statements") ? 51 : 0;
      body = { items: Array.from({ length: Math.min(50, Math.max(0, total - cursor)) }, (_, index) => ({
        ref: (cursor + index + 1).toString(16).padStart(64, "0"), title: `Synthetic statement ${cursor + index + 1} — a long document title for the phone layout`,
        viewUrl: `https://drive.google.com/file/d/synthetic-file-${cursor + index}/view`, day: "2026-10-22",
      })), total, nextCursor: cursor + 50 < total ? cursor + 50 : null };
    }
    else if (url.pathname.endsWith("/live/background")) body = { enabled: true };
    else if (url.pathname.endsWith("/disconnect")) {
      status = "revoked";
      documents = [];
      body = {
        status,
        connectorId: "google_drive",
        revocationOutcome: "failed",
      };
    } else if (url.pathname.endsWith("/picker/session"))
      body = {
        sessionId: "550e8400-e29b-41d4-a716-446655440000",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        accessToken: "synthetic-picker-token",
        appId: "12345678",
        developerKey: "synthetic-browser-key",
        origin: "http://localhost",
      };
    else if (url.pathname.endsWith("/documents/select")) {
      expect(request.postDataJSON()).toMatchObject({
        confirmed: true,
        fileIds: ["synthetic-file"],
      });
      documents = [
        {
          documentId: "550e8400-e29b-41d4-a716-446655440001",
          name: "<script>untrusted filename</script>",
          status: "queued",
          backgroundProcessing: request.postDataJSON().processingConsent === "selected-files-background-v1",
        },
      ];
      body = { documents };
    } else if (url.pathname.endsWith("/processing")) {
      const input = request.postDataJSON();
      expect(input).toEqual(input.enabled
        ? { enabled: true, confirmed: true, disclosure: "selected-files-background-v1" }
        : { enabled: false, confirmed: true });
      documents = documents.map((document) => ({ ...document, backgroundProcessing: input.enabled }));
      body = { status: input.enabled ? "enabled" : "paused" };
    } else if (url.pathname.endsWith("/sync")) {
      body = { status: "queued" };
    } else if (request.method() === "DELETE") {
      documents = [];
      body = { status: "removed" };
    } else if (url.pathname.endsWith("/documents")) body = { documents };
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(body),
      headers: { "Cache-Control": "no-store" },
    });
  });
  await page.goto("http://localhost/connections-fixture");
  await page.addScriptTag({ content: script });
  try {
    await expect(page.getByRole("button", { name: "Open drawer", exact: true })).toBeVisible();
  } catch (error) {
    // Distinguish a synthetic startup failure from product geometry failures.
    expect(fixtureErrors, "Connections fixture initialization errors").toEqual([]);
    throw error;
  }
  expect(fixtureErrors, "Connections fixture initialized").toEqual([]);
  await expect(page.getByRole("button", { name: "Open drawer", exact: true })).toBeVisible();
  await awaitProductFont(page);
});

for (const width of [390, 1440])
  test(`Profile Connectors section keeps the reading width at ${width}px`, async ({ page }) => {
    // The shipped section uses Profile's reading-width shell. Keep this
    // bounded on desktop and viewport-wide without overflow on a phone.
    await page.setViewportSize({ width, height: 820 });
    await page.evaluate(() => { document.documentElement.dataset.privateConnectors = "true"; });
    await page.evaluate(() => (window as unknown as { __renderConnectorsSettingsPage: () => void }).__renderConnectorsSettingsPage());
    const shell = page.locator('main[data-app-shell-width]');
    await expect(shell.getByRole("heading", { name: "Google Workspace", exact: true })).toBeVisible();
    await expect(shell.getByRole("button", { name: /^Gmail Connected/ })).toBeVisible();
    const readingMeasure = await page.evaluate(() => {
      // Ask CSS to resolve the authored measure; custom properties preserve
      // their units, so multiplying a px value by the root font size is wrong.
      const probe = document.createElement("div");
      probe.style.cssText = "position:fixed;visibility:hidden;width:var(--app-shell-reading);padding:0;border:0";
      document.body.append(probe);
      const width = probe.getBoundingClientRect().width;
      probe.remove();
      return width;
    });
    expect(readingMeasure).toBeGreaterThan(0);
    const rootFontSize = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
    expect(readingMeasure).toBeCloseTo(47.5 * rootFontSize, 0);
    const box = (await shell.boundingBox())!;
    if (width > readingMeasure) {
      expect(box.width).toBeCloseTo(readingMeasure, 0);
      expect(Math.abs(box.x + box.width / 2 - width / 2)).toBeLessThan(2);
    } else {
      expect(Math.abs(box.x)).toBeLessThan(1);
      expect(Math.abs(box.width - width)).toBeLessThan(1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

for (const width of [320, 390, 1280])
  for (const theme of ["light", "dark"] as const)
    test(`Calendar permission controls fit at ${width}px in ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(theme => {
        document.documentElement.classList.toggle("dark", theme === "dark");
        Object.assign(document.documentElement.dataset, { privateConnectors: "true", privateCalendar: "read" });
      }, theme);
      await page.getByRole("button", { name: "Open drawer", exact: true }).click();
      await page.getByLabel("Open Connectors", { exact: true }).click();
      await page.getByTestId("private-connector-row-calendar").getByRole("button").click();
      const detail = page.getByTestId("private-connector-detail-calendar");
      const accounts = detail.getByTestId("private-calendar-accounts-group");
      const permissions = detail.getByRole("group", { name: "Calendar permissions" });
      await expect(detail.getByRole("button", { name: /Disconnect/ })).toHaveCount(1);
      await expect(detail.locator("[data-connector-action-bar]").getByRole("button")).toHaveText(["Add another account"]);

      const heading = (await accounts.getByRole("heading", { name: "Connected accounts" }).boundingBox())!;
      const refresh = (await accounts.getByRole("button", { name: "Refresh connection" }).boundingBox())!;
      expect(refresh.x).toBeGreaterThanOrEqual(heading.x + heading.width - 1);
      expect(Math.abs(refresh.y + refresh.height / 2 - heading.y - heading.height / 2)).toBeLessThan(2);
      await page.screenshot({ animations: "disabled", path: testInfo.outputPath(`calendar-accounts-${width}-${theme}.png`) });

      const allow = permissions.getByRole("button", { name: "Allow changes" });
      await allow.hover();
      await page.mouse.move(0, 0);
      const group = (await permissions.boundingBox())!;
      const allowBox = (await allow.boundingBox())!;
      expect(allowBox.x).toBeGreaterThanOrEqual(group.x);
      expect(allowBox.x + allowBox.width).toBeLessThanOrEqual(group.x + group.width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ animations: "disabled", path: testInfo.outputPath(`calendar-permissions-${width}-${theme}.png`) });

      await allow.hover();
      const hovered = (await allow.boundingBox())!;
      expect([hovered.x, hovered.y, hovered.width, hovered.height]).toEqual([allowBox.x, allowBox.y, allowBox.width, allowBox.height]);
      // Once Google grants edit access, Refresh removes the control.
      await page.evaluate(() => { document.documentElement.dataset.privateCalendar = "manage"; });
      await accounts.getByRole("button", { name: "Refresh connection" }).click();
      await expect(permissions.getByText("Allowed · review required")).toHaveCount(3);
      await expect(allow).toHaveCount(0);
    });

async function profileFrame(page: import("@playwright/test").Page, safeSidePane = false) {
  return page.evaluate(({ safeSidePane }) => {
    const reference = document.createElement("div");
    reference.className = safeSidePane ? "" : "profile-pane-sheet";
    reference.dataset.slot = "sheet-content";
    // The real Profile frame uses this shared material/geometry marker too.
    reference.dataset.appSidePane = "";
    if (safeSidePane) reference.dataset.chatDetailPane = "";
    reference.style.cssText = "position:fixed;visibility:hidden;pointer-events:none";
    // Measure the authored leading inset independently: landscape safe-area
    // left/right values need not be symmetric.
    reference.style.setProperty("left", "var(--app-side-pane-left-inset)", "important");
    reference.style.setProperty("right", "auto", "important");
    const card = document.createElement("div");
    const stack = document.createElement("div");
    stack.className = "profile-pane-scroll-root";
    const content = document.createElement("div");
    content.dataset.profileStackContent = "true";
    card.dataset.slot = "settings-group-shell";
    content.append(card);
    stack.append(content);
    reference.append(stack);
    const canvas = document.createElement("div");
    canvas.style.backgroundColor = "var(--background)";
    reference.append(canvas);
    document.body.append(reference);
    const bounds = reference.getBoundingClientRect();
    const style = getComputedStyle(reference);
    const result = { canvas: getComputedStyle(canvas).backgroundColor,
      x: bounds.x, y: bounds.y,
      width: bounds.width, height: bounds.height,
      radius: style.borderTopLeftRadius,
      mirroredCorners: [style.borderTopRightRadius, style.borderTopLeftRadius,
        style.borderBottomLeftRadius, style.borderBottomRightRadius],
      card: { background: getComputedStyle(card).backgroundColor,
        radius: getComputedStyle(card).borderTopLeftRadius, shadow: getComputedStyle(card).boxShadow },
      material: {
        background: style.backgroundColor, border: style.borderTopColor,
        shadow: style.boxShadow, blur: style.backdropFilter,
        webkitBlur: style.getPropertyValue("-webkit-backdrop-filter"),
      } };
    reference.remove();
    return result;
  }, { safeSidePane });
}

for (const width of [390, 1440]) for (const dark of [false, true])
  test(`New chat stays a plain action at ${width}px in ${dark ? "dark" : "light"}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 850 });
    await page.evaluate(enabled => {
      document.documentElement.classList.toggle("dark", enabled);
      (window as unknown as { __seedChatHistory: () => void }).__seedChatHistory();
    }, dark);
    await page.getByRole("button", { name: "Open drawer", exact: true }).click();
    const chats = page.getByRole("dialog", { name: "Agent chat history", exact: true });
    const newChat = chats.getByRole("button", { name: "Create new chat", exact: true });
    await page.mouse.move(0, 0);
    await expect(newChat).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(newChat).toHaveCSS("border-top-width", "0px");
    const shadow = await newChat.evaluate(element => getComputedStyle(element).boxShadow);
    expect(shadow === "none" || shadow.split(/,(?![^()]*\))/)
      .every(layer => layer.trim().endsWith("0px 0px 0px 0px"))).toBe(true);
    expect((await newChat.boundingBox())!.height + 0.001).toBeGreaterThanOrEqual(44);
    await chats.screenshot({ path: info.outputPath("new-chat-plain.png"), animations: "disabled" });
    const requests = () => page.evaluate(() => (window as unknown as { __newChatRequests: () => number }).__newChatRequests());
    await newChat.click();
    expect(await requests()).toBe(1);
    await page.keyboard.press("Tab");
    await newChat.focus();
    // WebKit does not infer keyboard modality from programmatic focus.
    // Exercise a non-activating key on the focused action before checking its ring.
    await page.keyboard.press("ArrowRight");
    expect(await newChat.evaluate(element => element.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Enter");
    expect(await requests()).toBe(2);
  });

for (const width of [320, 1440]) for (const dark of [false, true])
  test(`Drive sharing stays on the Chats side with Profile detail material and returns safely at ${width}px in ${dark ? "dark" : "light"}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 820 });
    const shareId = "22222222-2222-4222-8222-222222222222";
    const now = new Date().toISOString();
    const share = {
      shareId, searchJobId: "11111111-1111-4111-8111-111111111111", status: "review_ready", revision: 1,
      reviewDigest: "a".repeat(64), fileCount: 14, recipientCount: 1,
      recipients: [{ name: "Fixture recipient", email: "recipient@synthetic.invalid" }], excluded: [],
      counts: { total: 14, processed: 0, shared: 0, alreadyShared: 0, skipped: 0, failed: 0, needsReview: 0, unknown: 0, pending: 14 },
      notifications: { settled: 0, pending: 0, unavailable: 0 },
      canApprove: true, canStop: true, createdAt: now, updatedAt: now,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const writes: string[] = [];
    await page.route("**/api/connectors/google_drive/sharing/bulk**", route => {
      if (route.request().method() !== "GET") {
        writes.push(route.request().url());
        return route.fulfill({ status: 403, json: {} });
      }
      const pathname = new URL(route.request().url()).pathname;
      return route.fulfill({ json: pathname.endsWith("/files") ? {
        shareId, files: Array.from({ length: 14 }, (_, index) => ({ position: index + 1,
          name: `Fixture document ${index + 1}.pdf`, mimeType: "application/pdf", modifiedTime: null, openUrl: null })), nextCursor: null,
      } : pathname.endsWith(shareId) ? share : { shares: [share] } });
    });
    await page.goto("http://localhost/connections-fixture?drive-sharing=1");
    await page.evaluate(enabled => document.documentElement.classList.toggle("dark", enabled), dark);
    await page.addScriptTag({ content: script });
    await page.getByRole("button", { name: "Open drawer", exact: true }).click();
    const row = page.getByRole("button", { name: "Review files. 14 files to review. View details" });
    const history = page.getByRole("dialog", { name: "Agent chat history", exact: true });
    await row.click();
    // The nested modal makes Chats inert; read its mounted frame during motion.
    const historyFrame = page.locator("[data-agent-history-drawer]");
    const detail = page.getByRole("dialog", { name: "Drive sharing", exact: true });
    await expect(detail.getByRole("button", { name: "Share 14 files with 1 person" })).toBeVisible();
    // Nested translucent panes use the existing safe WebKit side-pane material.
    const reference = await profileFrame(page, true);
    await expect.poll(async () => {
      const box = (await detail.boundingBox())!;
      const parent = (await historyFrame.boundingBox())!;
      return Math.abs(box.x - parent.x);
    }).toBeLessThan(2);
    const box = (await detail.boundingBox())!;
    const historyBox = (await historyFrame.boundingBox())!;
    expect(Math.abs(box.width - reference.width)).toBeLessThan(2);
    expect(Math.abs(box.height - reference.height)).toBeLessThan(2);
    expect(Math.abs(box.y - historyBox.y)).toBeLessThan(2);
    expect(Math.abs(box.width - historyBox.width)).toBeLessThan(2);
    expect(Math.abs(box.height - historyBox.height)).toBeLessThan(2);
    expect(await detail.evaluate(element => getComputedStyle(element).backgroundColor)).toBe(reference.material.background);
    expect(await detail.getByRole("region", { name: "Drive sharing", exact: true }).evaluate(element => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, radius: style.borderTopLeftRadius, shadow: style.boxShadow };
    })).toEqual(reference.card);
    for (const name of ["Back to Chats", "Close Drive sharing"])
      await expectHeaderControl(detail.getByRole("button", { name, exact: true }), detail.getByRole("heading", { name: "Drive sharing" }));
    const title = (await detail.getByRole("heading", { name: "Drive sharing" }).boundingBox())!;
    expect(Math.abs(title.x + title.width / 2 - box.x - box.width / 2)).toBeLessThan(2);
    expect(await detail.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    const overlay = page.locator("[data-slot=sheet-overlay]").last();
    const historyZ = await page.locator("[data-agent-history-drawer]").evaluate(element => Number(getComputedStyle(element).zIndex));
    expect(await overlay.evaluate(element => Number(getComputedStyle(element).zIndex))).toBeGreaterThan(historyZ);
    const approve = detail.getByRole("button", { name: "Share 14 files with 1 person" });
    const buttonBox = (await approve.boundingBox())!;
    const labelBox = (await approve.locator(":scope > span").first().boundingBox())!;
    expect(labelBox.x).toBeGreaterThanOrEqual(buttonBox.x);
    expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(buttonBox.x + buttonBox.width + 1);
    await page.screenshot({ path: testInfo.outputPath("drive-sharing-profile.png") });
    await detail.getByRole("button", { name: "Back to Chats" }).click();
    await expect(detail).not.toBeVisible();
    await expect(history).toBeVisible();
    await expect(row).toBeFocused();
    for (const close of ["Close Drive sharing", "Escape"]) {
      await row.click();
      await expect(detail).toBeVisible();
      if (close === "Escape") await page.keyboard.press("Escape");
      else await detail.getByRole("button", { name: close, exact: true }).click();
      await expect(detail).not.toBeVisible();
      await expect(history).toBeVisible();
      await expect(row).toBeFocused();
    }
    expect(writes).toEqual([]);
  });

for (const width of [320, 390, 1440]) for (const dark of [false, true])
  test(`Chats keeps Profile material through row actions at ${width}px in ${dark ? "dark" : "light"}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    await page.evaluate(enabled => {
      document.documentElement.classList.toggle("dark", enabled);
      const fixture = document.querySelector<HTMLElement>("main")!;
      fixture.style.background = "linear-gradient(135deg, #86b6ed, #dcaa9d 55%, #94c4b3)";
      (window as unknown as { __seedChatHistory: () => void }).__seedChatHistory();
    }, dark);
    const routeBackgrounds = () => page.evaluate(() => [
      getComputedStyle(document.documentElement).backgroundColor,
      getComputedStyle(document.body).backgroundColor,
    ]);
    // Capture the theme after its root/body color transitions have settled.
    await page.waitForFunction(() => [document.documentElement, document.body]
      .every(element => element.getAnimations().every(animation => animation.playState !== "running")));
    const beforeOpen = await routeBackgrounds();
    await page.getByRole("button", { name: "Open drawer", exact: true }).click();
    const chats = page.getByRole("dialog", { name: "Agent chat history", exact: true });
    const reference = await profileFrame(page);
    expect(reference.material.background).toBe(reference.canvas);
    expect(reference.material.background).toMatch(/^rgb\([^)]+\)$/);
    expect(await chats.evaluate(element => getComputedStyle(element).backgroundColor)).toBe(reference.canvas);
    expect(await routeBackgrounds()).toEqual(beforeOpen);
    const row = chats.locator('[data-agent-history-row][data-state="active"]');
    const actions = row.getByRole("button", { name: "Open actions for Weekly planning" });
    await expect(actions).toBeVisible();
    const hit = (await actions.boundingBox())!;
    // WebKit's translated matrices can round a 44px box down by 0.00002px.
    expect(hit.width + 0.0001).toBeGreaterThanOrEqual(44);
    expect(hit.height + 0.0001).toBeGreaterThanOrEqual(44);
    await actions.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await page.waitForFunction(() => document.querySelector('[role="menu"]')?.getAnimations().every(animation => animation.playState !== "running"));
    const menuBounds = (await menu.boundingBox())!;
    expect(menuBounds.width).toBeLessThan(180);
    expect(menuBounds.x).toBeGreaterThanOrEqual(12);
    expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(width - 12);
    for (const item of await menu.getByRole("menuitem").all()) {
      expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    if (width === 390 && !dark) {
      await page.screenshot({ path: testInfo.outputPath("chats-compact-menu.png"), animations: "disabled" });
    }
    expect(await menu.evaluate(element => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, radius: style.borderTopLeftRadius, shadow: style.boxShadow };
    })).toEqual(reference.card);
    expect(await menu.evaluate(element => getComputedStyle(element).backdropFilter)).toBe(reference.material.blur);
    expect(await page.evaluate(() => (window as unknown as { __chatHistorySelections: string[] }).__chatHistorySelections)).toEqual([]);
    await menu.getByRole("menuitem", { name: "Rename" }).click();
    const rename = row.getByRole("textbox", { name: "Rename chat" });
    await expect(rename).toBeFocused();
    for (const target of [rename, row.getByRole("button", { name: "Save chat name" }), row.getByRole("button", { name: "Cancel rename" })]) {
      const bounds = (await target.boundingBox())!;
      // WebKit's translated matrices can round a 44px box down by 0.00002px.
      expect(bounds.width + 0.0001).toBeGreaterThanOrEqual(44);
      expect(bounds.height + 0.0001).toBeGreaterThanOrEqual(44);
    }
    await expect(chats.getByRole("heading", { name: "Chats", exact: true })).toBeVisible();
    expect(await chats.evaluate(element => element.scrollTop)).toBe(0);
    await page.screenshot({ path: testInfo.outputPath("chats-profile-rename.png") });
    await row.getByRole("button", { name: "Cancel rename" }).click();
    await page.screenshot({ path: testInfo.outputPath("chats-profile-material.png") });
    await chats.getByRole("button", { name: /^Draft email/ }).click();
    await expect(chats).not.toBeVisible();
    expect(await page.locator("[data-agent-history-drawer]").evaluate(element =>
      element.getAnimations().filter(animation =>
        animation.playState === "running" && animation.effect?.getComputedTiming().iterations === Infinity).length)).toBe(0);
    await expect(page.locator("[data-agent-history-drawer]")).toHaveCSS("visibility", "hidden");
    expect(await routeBackgrounds()).toEqual(beforeOpen);
    expect(await page.evaluate(() => (window as unknown as { __chatHistorySelections: string[] }).__chatHistorySelections)).toEqual(["history-two"]);
  });

for (const dark of [false, true])
  test(`Chats and Profile keep a solid material in Android blur-free mode (${dark ? "dark" : "light"})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 850 });
    await page.evaluate(enabled => {
      document.documentElement.classList.add("native-android");
      document.documentElement.classList.toggle("dark", enabled);
      (window as unknown as { __seedChatHistory: () => void }).__seedChatHistory();
    }, dark);
    await page.getByRole("button", { name: "Open drawer", exact: true }).click();
    const chats = page.getByRole("dialog", { name: "Agent chat history", exact: true });
    const reference = await profileFrame(page);
    // With the platform's intentional blur-off policy, alpha must not expose
    // sharp transcript text through either pane or its portaled action menu.
    expect(reference.material.background).toMatch(/^rgb\([^)]+\)$/);
    expect(reference.material.background).toBe(reference.canvas);
    expect(await chats.evaluate(element => getComputedStyle(element).backgroundColor)).toBe(reference.material.background);
    expect(await chats.evaluate(element => getComputedStyle(element).backdropFilter)).toBe("none");
    await chats.getByRole("button", { name: "Open actions for Weekly planning" }).click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    expect(reference.card.background).toMatch(/^rgb\([^)]+\)$/);
    expect(await menu.evaluate(element => getComputedStyle(element).backgroundColor)).toBe(reference.card.background);
    expect(await menu.evaluate(element => getComputedStyle(element).backdropFilter)).toBe("none");
  });

for (const { width, native } of [...[390, 768, 1440].map(width => ({ width, native: false })), { width: 390, native: true }])
  test(`chat sidebar keeps Connectors in a visible footer at ${width}px${native ? " with iOS safe area" : ""}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 640 });
    if (native) await page.evaluate(() => {
      document.documentElement.classList.add("native-ios");
      document.documentElement.style.setProperty("--app-safe-area-top-effective", "59px");
    });
    // Exercise the production opener and injected Close, not fixture buttons.
    const opener = page.getByRole("button", { name: "Open chat history", exact: true });
    await opener.click();
    const chats = page.getByRole("dialog", { name: "Agent chat history", exact: true });
    const search = chats.getByRole("searchbox", { name: "Search chats" });
    const connectors = chats.getByRole("button", { name: "Open Connectors" });
    await expect(search).toBeVisible();
    await expect(connectors).toBeVisible();
    const reference = await profileFrame(page);
    await expect.poll(async () => (await chats.boundingBox())!.x).toBeCloseTo(reference.x, 0);
    const searchBox = (await search.boundingBox())!;
    const connectorBox = (await connectors.boundingBox())!;
    const drawerBox = (await chats.boundingBox())!;
    // Search and New Chat share the bottom control row. The Connectors
    // footer must stay above both and clear the scrollable history.
    const newChat = chats.getByRole("button", { name: "Create new chat", exact: true });
    await expect(newChat).toBeVisible();
    const newBox = (await newChat.boundingBox())!;
    expect(connectorBox.y).toBeGreaterThanOrEqual(drawerBox.y);
    expect(connectorBox.y + connectorBox.height).toBeLessThanOrEqual(Math.min(searchBox.y, newBox.y));
    expect(searchBox.y + searchBox.height).toBeLessThanOrEqual(drawerBox.y + drawerBox.height + 1);
    expect(newBox.y + newBox.height).toBeLessThanOrEqual(drawerBox.y + drawerBox.height + 1);
    expect(newBox.x).toBeGreaterThanOrEqual(searchBox.x + searchBox.width);
    expect(Math.min(newBox.width, newBox.height) + 0.0001).toBeGreaterThanOrEqual(44);
    expect(connectorBox.y + connectorBox.height).toBeLessThanOrEqual(drawerBox.y + drawerBox.height + 1);
    expect(await chats.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    // The drawer attaches to the opposite edge from Profile.
    const corners = await chats.evaluate((element) => {
      const style = getComputedStyle(element);
      return [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius];
    });
    expect(corners).toEqual(reference.mirroredCorners);
    const close = chats.getByRole("button", { name: "Close chat history", exact: true });
    const closeBox = (await close.boundingBox())!;
    const target = await close.evaluate(element => {
      const style = getComputedStyle(element);
      return { width: parseFloat(style.width), height: parseFloat(style.height) };
    });
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
    // Preserve rendered hitbox coverage without treating matrix roundoff as shrinkage.
    expect(closeBox.width).toBeCloseTo(target.width, 4);
    expect(closeBox.height).toBeCloseTo(target.height, 4);
    const leadingInset = await chats.evaluate(node => {
      const header = node.querySelector("[data-agent-history-header]")!;
      return parseFloat(getComputedStyle(header).paddingLeft) + parseFloat(getComputedStyle(node).borderLeftWidth);
    });
    expect(closeBox.x - drawerBox.x).toBeCloseTo(leadingInset, 0);
    expect(await close.evaluate(element => parseFloat(getComputedStyle(element).borderRadius))).toBeGreaterThanOrEqual(closeBox.width / 2);
    const title = chats.getByText("A weekend idea", { exact: true });
    const age = chats.locator("time");
    const titleBox = (await title.boundingBox())!, ageBox = (await age.boundingBox())!;
    expect(ageBox.x - (titleBox.x + titleBox.width)).toBeLessThanOrEqual(9);
    await page.screenshot({ path: testInfo.outputPath("public-history-leading-slot.png") });
    const titleStyle = await chats.getByRole("heading", { name: "Chats", exact: true }).evaluate(element => {
      const style = getComputedStyle(element);
      return { size: style.fontSize, line: style.lineHeight, weight: style.fontWeight };
    });
    expect(titleStyle).toEqual({ size: "20px", line: "23px", weight: "600" });
    // Match the side-pane renderer, including WebKit's intentional opaque
    // fallback. Floating Profile and portaled menus retain their glass policy.
    for (const dark of [false, true]) {
      await page.evaluate(enabled => document.documentElement.classList.toggle("dark", enabled), dark);
      const reference = await profileFrame(page);
      const material = await chats.evaluate(element => {
        const style = getComputedStyle(element);
        return {
          background: style.backgroundColor, border: style.borderTopColor,
          shadow: style.boxShadow, blur: style.backdropFilter,
          webkitBlur: style.getPropertyValue("-webkit-backdrop-filter"),
        };
      });
      // The leading pane casts its shadow to the right. Full-width panes
      // have no outer shadow. Use this engine's computed color serialization.
      const expectedShadow = await page.evaluate(({ fullWidth, dark }) => {
        const sample = document.createElement("div");
        sample.style.boxShadow = fullWidth ? "none" : dark
          ? "16px 0 44px rgba(0,0,0,0.52), 2px 0 10px rgba(0,0,0,0.28)"
          : "12px 0 36px rgba(15,23,42,0.12), 2px 0 8px rgba(15,23,42,0.05)";
        document.body.append(sample);
        const value = getComputedStyle(sample).boxShadow;
        sample.remove();
        return value;
      }, { fullWidth: reference.material.shadow === "none", dark });
      expect(material).toEqual({ ...reference.material, shadow: expectedShadow });
    }
    await close.click();
    await expect(opener).toBeFocused();
  });


test("History tap and interrupted pulls settle the entire panel without shifting Chat", async ({ page }) => {
  await verifyHistoryMovement(page, false);
});

for (const { width, safeLeft } of [
  { width: 390, safeLeft: 0 },
  { width: 1440, safeLeft: 0 },
  { width: 844, safeLeft: 59 },
])
  test(`body swipe reveals the realtime drawer without shifting chat or bottom chrome at ${width}px (safe left ${safeLeft}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    if (width === 1440) await page.evaluate(() => document.documentElement.classList.add("dark"));
    if (safeLeft) await page.addStyleTag({ content: `[data-agent-history-drawer] { --app-side-pane-left-inset: ${safeLeft}px; }` });
    await mountAppChrome(page, 64);
    await expect(page.locator("[data-agent-history-drawer]")).toBeAttached();
    await awaitClosedHistoryGeometry(page);
    const result = await page.evaluate(async () => {
      const body = document.querySelector<HTMLElement>("[data-gesture-body]")!;
      const frame = document.querySelector<HTMLElement>("[data-agent-history-drawer]")!;
      const panel = frame;
      const header = panel.querySelector<HTMLElement>("[data-stationary-panel-chrome]")!;
      const scrim = document.querySelector<HTMLElement>("[data-agent-history-scrim]")!;
      const bar = document.querySelector<HTMLElement>("[data-fixture-bottom-bar]")!;
      const before = { body: body.getBoundingClientRect().x, bar: bar.getBoundingClientRect().x,
        header: header.getBoundingClientRect().x - panel.getBoundingClientRect().x };
      const closed = panel.getBoundingClientRect().x;
      let time = 0;
      function finger(type: string, dx: number) {
        const event = new Event(type, { bubbles: true });
        const point = { identifier: 1, clientX: 80 + dx, clientY: 500, target: body };
        Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [point] });
        Object.defineProperty(event, "changedTouches", { value: [point] });
        Object.defineProperty(event, "timeStamp", { value: time += 120 });
        body.dispatchEvent(event);
      }
      finger("touchstart", 0);
      const samples: { offset: number; expected: number; opacity: number; visible: boolean; headerInset: number }[] = [];
      for (const dx of [24, 48, 72, 96, 120]) {
        finger("touchmove", dx);
        await new Promise(requestAnimationFrame);
        // The 16px that identify an opening pull are not replayed as a jump;
        // from there the drawer moves exactly as far as the finger.
        samples.push({ offset: panel.getBoundingClientRect().x, expected: closed + dx - 16,
          opacity: Number(getComputedStyle(scrim).opacity), visible: getComputedStyle(scrim).visibility === "visible",
          headerInset: header.getBoundingClientRect().x - panel.getBoundingClientRect().x });
      }
      const stationary = body.getBoundingClientRect().x === before.body && bar.getBoundingClientRect().x === before.bar;
      const filter = getComputedStyle(scrim).backdropFilter || getComputedStyle(scrim).webkitBackdropFilter;
      const inertDuringPull = frame.inert;
      finger("touchend", 120);
      return { samples, stationary, filter, inertDuringPull, headerInset: before.header };
    });
    for (const sample of result.samples) {
      expect(sample.offset).toBeCloseTo(sample.expected, 0);
      expect(sample.visible).toBe(true);
      expect(sample.opacity).toBeGreaterThan(0);
      expect(sample.opacity).toBeLessThan(1);
      expect(sample.headerInset).toBeCloseTo(result.headerInset, 0);
    }
    expect(result.stationary).toBe(true);
    expect(result.inertDuringPull).toBe(true);
    expect(result.filter).toContain("blur");
    const drawer = page.getByRole("dialog", { name: "Agent chat history" });
    await expect(drawer).toBeVisible();
    // Let the opening settle, then exercise the same owner in the other
    // direction. WebKit and Chromium must follow the finger, not wait for up.
    await expect(page.locator('[data-agent-history-drawer]')).not.toHaveAttribute("style", /will-change/);
    // Removing the gesture hint is not a rendered-position receipt. WebKit
    // can still be completing the CSS handoff; that is a valid interrupted
    // re-grab, tested separately, not this fully-open closing contract.
    await expectPaneRestingAtFrame(page, page.locator('[data-agent-history-drawer]'), safeLeft);
    await expect(page.locator("[data-agent-history-drawer]")).not.toHaveAttribute("style", /will-change/);
    // Auth freshness can temporarily disable the gesture while the drawer
    // remains open. Reattaching must preserve the same closed endpoint.
    for (const enabled of [false, true]) {
      await page.evaluate(value => {
        (window as unknown as { __setHistoryGestureEnabled: (enabled: boolean) => void }).__setHistoryGestureEnabled(value);
      }, enabled);
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
    await expect.poll(() => page.locator("[data-agent-history-drawer]").evaluate(panel =>
      Math.abs(panel.getBoundingClientRect().x - (panel as HTMLElement).offsetLeft),
    )).toBeLessThanOrEqual(1);
    const closing = await page.evaluate(async () => {
      const frame = document.querySelector<HTMLElement>("[data-agent-history-drawer]")!;
      const panel = frame;
      const scrim = document.querySelector<HTMLElement>("[data-agent-history-scrim]")!;
      const body = document.querySelector<HTMLElement>("[data-gesture-body]")!;
      const bar = document.querySelector<HTMLElement>("[data-fixture-bottom-bar]")!;
      const before = { body: body.getBoundingClientRect().x, bar: bar.getBoundingClientRect().x, panel: panel.getBoundingClientRect().x };
      let time = 0;
      function finger(type: string, dx: number) {
        const event = new Event(type, { bubbles: true });
        const point = { identifier: 1, clientX: 250 + dx, clientY: 500, target: panel };
        Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [point] });
        Object.defineProperty(event, "changedTouches", { value: [point] });
        Object.defineProperty(event, "timeStamp", { value: time += 120 });
        panel.dispatchEvent(event);
      }
      finger("touchstart", 0);
      const samples = [];
      for (const dx of [-24, -48, -72, -96, -120]) {
        finger("touchmove", dx);
        await new Promise(requestAnimationFrame);
        // A closing pull is identified in 10px, then tracks one to one.
        samples.push({ offset: panel.getBoundingClientRect().x, expected: before.panel + dx + 10,
          opacity: Number(getComputedStyle(scrim).opacity), inert: panel.inert });
      }
      const stationary = body.getBoundingClientRect().x === before.body && bar.getBoundingClientRect().x === before.bar;
      finger("touchend", -120);
      // Measure the declared settlement endpoint rather than racing its
      // animation timer against browser scheduling.
      const closedRight = panel.offsetLeft + panel.offsetWidth + new DOMMatrix(panel.style.transform).m41;
      return { samples, stationary, closedRight };
    });
    for (const sample of closing.samples) {
      expect(sample.offset).toBeCloseTo(sample.expected, 0);
      expect(sample.opacity).toBeGreaterThan(0);
      expect(sample.opacity).toBeLessThan(1);
      expect(sample.inert).toBe(false);
    }
    expect(closing.stationary).toBe(true);
    expect(closing.closedRight).toBeLessThanOrEqual(-24);
    await expect(drawer).toBeHidden();
    await expect(page.getByRole("textbox", { name: "Chat draft" })).toBeEnabled();
  });

for (const width of [390, 768, 1440])
  test(`chat sidebar matches Profile insets over the shared sheet scrim at ${width}px`, async ({ page }) => {
    // The reference card is inset; its modal scrim still protects the full
    // viewport, including the shared header and bottom navigation.
    const barHeight = 88;
    const height = 720;
    await page.setViewportSize({ width, height });
    await mountAppChrome(page, barHeight);
    const bottomBarBefore = await page.locator("[data-fixture-bottom-bar]").boundingBox();
    await page.getByRole("button", { name: "Open drawer", exact: true }).click();
    const chats = page.getByRole("dialog", { name: "Agent chat history", exact: true });
    const panel = chats.locator("aside");
    await expect(panel).toBeVisible();
    // Let the slide-in settle before measuring geometry.
    const reference = await profileFrame(page);
    await expect.poll(async () => (await chats.boundingBox())!.x).toBeCloseTo(reference.x, 0);
    expect(await page.locator("[data-fixture-bottom-bar]").boundingBox()).toEqual(bottomBarBefore);
    const scrim = page.locator("[data-agent-history-scrim]");
    const readScrim = () =>
      scrim.evaluate((element) => {
        const style = getComputedStyle(element);
        // Resolve the canonical tokens through a probe so the comparison is
        // computed-to-computed, whatever the pointer media query picked.
        const probe = document.createElement("div");
        probe.style.backgroundColor = "var(--app-scrim-color)";
        probe.style.backdropFilter = "var(--app-scrim-filter)";
        document.body.appendChild(probe);
        const canonical = getComputedStyle(probe);
        const result = {
          background: style.backgroundColor,
          filter: style.backdropFilter,
          canonicalBackground: canonical.backgroundColor,
          canonicalFilter: canonical.backdropFilter,
          opacity: style.opacity,
          visibility: style.visibility,
          pointer: style.pointerEvents,
        };
        probe.remove();
        return result;
      });
    await expect.poll(async () => (await readScrim()).opacity).toBe("1");
    const scrimStyle = await readScrim();
    expect(scrimStyle.filter).toContain("blur(");
    expect(scrimStyle.background).not.toBe("rgba(0, 0, 0, 0)");
    expect(scrimStyle.background).toBe(scrimStyle.canonicalBackground);
    expect(scrimStyle.filter).toBe(scrimStyle.canonicalFilter);
    expect(scrimStyle.visibility).toBe("visible");
    expect(scrimStyle.pointer).toBe("auto");

    // The scrim is the whole viewport, top to bottom.
    expect(await scrim.boundingBox()).toEqual({ x: 0, y: 0, width, height });
    // The panel and the inner content have the same size as Profile, with
    // mirrored left/right screen gaps.
    const box = (await chats.boundingBox())!;
    const surface = (await panel.boundingBox())!;
    expect(box.y).toBeCloseTo(reference.y, 0);
    expect(box.height).toBeCloseTo(reference.height, 0);
    expect(box.width).toBeCloseTo(reference.width, 0);
    const border = await chats.evaluate(node => parseFloat(getComputedStyle(node).borderTopWidth));
    expect(surface.y).toBeCloseTo(box.y + border, 0);
    expect(surface.height).toBeCloseTo(box.height - 2 * border, 0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    // The two panes attach to opposite edges. Compare all four mirrored corners.
    expect(await chats.evaluate(element => {
      const style = getComputedStyle(element);
      return [style.borderTopLeftRadius, style.borderTopRightRadius,
        style.borderBottomRightRadius, style.borderBottomLeftRadius];
    })).toEqual(reference.mirroredCorners);

    // The gaps around the card still belong to the modal scrim; underlying
    // navigation cannot become active while the drawer is open.
    const beside = (box.x + box.width + width) / 2;
    const bounded = box.width < width;
    if (bounded) {
      expect(await hitAt(page, beside, 20)).toBe("scrim");
      expect(await hitAt(page, beside, height - barHeight / 2)).toBe("scrim");
      // A flush edge belongs to the drawer. Only a real safe-area gap belongs to the scrim.
      const middle = box.x + box.width / 2;
      expect(await hitAt(page, middle, 2)).toBe(reference.y > 2 ? "scrim" : "panel");
      expect(await hitAt(page, middle, height - 2)).toBe(
        reference.y + reference.height <= height - 2 ? "scrim" : "panel",
      );
    }
    expect(await hitAt(page, box.x + 40, box.y + 40)).toBe("panel");
    expect(await hitAt(page, box.x + 40, box.y + box.height - 40)).toBe("panel");

    // A tap on the scrim beside the panel closes it.
    if (bounded) await page.mouse.click(beside, height / 2);
    else await chats.getByRole("button", { name: "Close chat history" }).click();
    await expect(page.getByRole("dialog", { name: "Agent chat history", exact: true })).toHaveCount(0);
    // Header and body translate as one full-height panel. Closed, the whole
    // presentation is hidden/inert and clears the viewport, not a split body.
    await expect(page.locator("[data-agent-history-drawer]")).toHaveAttribute("inert", "");
    await expect.poll(() => page.locator("[data-agent-history-drawer]")
      .evaluate(element => getComputedStyle(element).visibility)).toBe("hidden");
    await expect
      .poll(async () => {
        const closed = await page.locator("[data-agent-history-drawer]").boundingBox();
        return closed ? closed.x + closed.width : 0;
      })
      .toBeLessThanOrEqual(1);
    // Closed, the scrim fades out and leaves no live backdrop filter behind.
    await expect.poll(async () => (await readScrim()).visibility).toBe("hidden");
    expect((await readScrim()).opacity).toBe("0");
    // And the chrome underneath is reachable again.
    expect(await hitAt(page, width / 2, height - barHeight / 2)).toBe("bottom-bar");
    expect(await hitAt(page, 20, 20)).toBe("header");
  });

test("chat sidebar scrim does not animate under reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => (window as unknown as { __seedChatHistory: () => void }).__seedChatHistory());
  await page.getByRole("button", { name: "Open drawer", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Agent chat history", exact: true })).toBeVisible();
  const transition = await page
    .locator("[data-agent-history-scrim]")
    .evaluate((element) => getComputedStyle(element).transitionProperty);
  expect(transition).toBe("none");
  const drawer = page.getByRole("dialog", { name: "Agent chat history", exact: true });
  const row = drawer.locator('[data-agent-history-row][data-state="active"]');
  await row.getByRole("button", { name: /^Weekly planning/ }).hover();
  expect(await row.evaluate(element => getComputedStyle(element).transform)).toBe("none");
  const close = drawer.getByRole("button", { name: "Close chat history" });
  await close.hover();
  expect(await close.evaluate(element => getComputedStyle(element).transform)).toBe("none");
});

for (const width of [390, 768])
  test(`chat sidebar runs over the fixed bottom bar with Connectors reachable at ${width}px`, async ({ page }) => {
    // The bounded frame is still above fixed navigation, so its footer
    // controls remain tappable and the gaps remain modal.
    const barHeight = 88;
    const height = 640;
    await page.setViewportSize({ width, height });
    await mountAppChrome(page, barHeight);
    await page.getByRole("button", { name: "Open drawer", exact: true }).click();
    const chats = page.getByRole("dialog", { name: "Agent chat history", exact: true });
    const connectors = chats.getByRole("button", { name: "Open Connectors" });
    await expect(connectors).toBeVisible();
    const reference = await profileFrame(page);
    await expect.poll(async () => (await chats.boundingBox())!.x).toBeCloseTo(reference.x, 0);
    const drawerBox = (await chats.boundingBox())!;
    const connectorBox = (await connectors.boundingBox())!;
    expect(drawerBox.y + drawerBox.height).toBeCloseTo(reference.y + reference.height, 0);
    // The footer control lives in the band the bar occupies, and wins the hit test.
    expect(connectorBox.y + connectorBox.height).toBeGreaterThan(height - barHeight);
    expect(connectorBox.y + connectorBox.height).toBeLessThanOrEqual(height);
    expect(
      await page.evaluate(
        ([x, y]) => document.elementFromPoint(x, y)?.closest('[aria-label="Open Connectors"]') != null,
        [connectorBox.x + connectorBox.width / 2, connectorBox.y + connectorBox.height / 2] as const,
      ),
    ).toBe(true);
    await connectors.click();
    await expect(page.getByRole("dialog", { name: "Connectors", exact: true })).toBeVisible();
  });

for (const theme of ["light", "dark"] as const)
  test(`chat sidebar closes from its own control and returns focus to the trigger in ${theme}`, async ({ page }) => {
    await page.evaluate(() => { document.documentElement.dataset.privateConnectors = "true"; });
    await verifyChatHeaderControls(page, theme);
  });

test("History keyboard focus follows connector detail and returns to its origin", async ({ page }) => {
  await page.evaluate(() => { document.documentElement.dataset.privateConnectors = "true"; });
  const opener = page.getByRole("button", { name: "Open drawer", exact: true });
  await opener.press("Enter");
  const openConnectors = page.getByRole("button", { name: "Open Connectors", exact: true });
  await expect(openConnectors).toBeFocused();
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog", { name: "Connectors", exact: true });
  const row = drawer.getByTestId("private-connector-row-gmail").getByRole("button", { name: /^Gmail\b/ });
  await row.press("Enter");
  await expect(drawer.getByRole("heading", { name: "Gmail", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(openConnectors).toBeFocused();
  // While Connectors fades out it is still the top layer, so it owns Escape.
  await expect(drawer).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

for (const width of [320, 390, 768, 1440]) test.describe(() => {
  test.use({ hasTouch: width < 1024 });
  test(`mounted drawer retains chat and wraps controls at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 820 });
    await page.evaluate(() => { document.documentElement.dataset.privateConnectors = "true"; });
    const draft = page.getByRole("textbox", { name: "Chat draft" });
    await draft.fill("Keep my unsent draft");
    const handle = await draft.elementHandle();
    await page
      .getByRole("button", { name: "Open drawer", exact: true })
      .click();
    // Opening moves focus to Open Connectors after body entry. `fill` focuses
    // the box and then inserts text in a separate step, so typing before that
    // frame lands sent the text to the button about 1 run in 60 on WebKit and
    // left the search empty. Wait for the drawer's own focus to settle first.
    await expect(
      page.getByLabel("Open Connectors", { exact: true }),
    ).toBeFocused();
    const chatSearch = page.getByRole("searchbox", { name: "Search chats" });
    await chatSearch.fill("History filter");
    await expect(chatSearch).toHaveValue("History filter");
    await page.getByLabel("Open Connectors", { exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Connectors", exact: true });
    await expect(page.getByRole("dialog", { name: "Agent chat history", exact: true })).not.toBeVisible();
    await expect(drawer).toHaveAttribute("data-slot", width < 640 ? "sheet-content" : "dialog-content");
    if (width >= 640) {
      expect((await drawer.boundingBox())!.width).toBeLessThanOrEqual(448);
      await expect.poll(async () => {
        const box = (await drawer.boundingBox())!;
        return Math.abs(box.x + box.width / 2 - width / 2);
      }).toBeLessThan(2);
    } else {
      await expect.poll(async () => {
        const box = (await drawer.boundingBox())!;
        return Math.abs(box.y + box.height - 820);
      }).toBeLessThan(2);
    }
    const overlay = page.locator('[data-slot="dialog-overlay"], [data-slot="sheet-overlay"]').last();
    await expect(overlay).toBeVisible();
    expect(await overlay.evaluate((element) => getComputedStyle(element).backdropFilter)).toContain("blur(");
    await expect(drawer.getByRole("heading", { name: "Google Workspace", exact: true })).toBeVisible();
    for (const [connector, label, status, names] of [
      ["gmail", "Gmail", "Connected", ["Add another account", "Disconnect mail-owner@synthetic.invalid"]],
      ["drive", "Google Drive", "Not connected", ["Connect"]],
    ] as const) {
      const row = drawer.getByTestId(`private-connector-row-${connector}`).getByRole("button", { name: new RegExp(`^${label}\\b`) });
      await expect(row).toHaveAccessibleName(new RegExp(`^${label} ${status}`));
      await row.click();
      const detail = drawer.getByTestId(`private-connector-detail-${connector}`);
      await expect(drawer.getByRole("heading", { name: label, exact: true })).toBeFocused();
      await expect(detail).toBeVisible();
      await expect(detail.getByText("Connection", { exact: true })).toBeVisible();
      if (connector === "drive") {
        await expect(detail.getByText("Not connected", { exact: true })).toBeVisible();
        await expect(drawer.getByRole("button", { name: "Retry Google Drive" })).toHaveCount(0);
        await expect(drawer.getByRole("button", { name: "Choose files" })).toHaveCount(0);
      }
      if (connector === "drive" && width === 1440) {
        await testInfo.attach("Drive connection details", {
          body: await page.screenshot({ path: testInfo.outputPath("drive-connection-details.png") }),
          contentType: "image/png",
        });
      }
      for (const name of names) {
        const button = drawer.getByRole("button", { name, exact: true });
        await button.scrollIntoViewIfNeeded();
        const bounds = (await button.boundingBox())!;
        // A finger gets 44px even where the button is drawn smaller.
        expect(await touchHeight(button)).toBeGreaterThanOrEqual(width < 1024 ? 44 : 28);
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1);
      }
      await drawer.getByRole("button", { name: "Back to connectors" }).click();
      await expect(row).toBeFocused();
    }
    for (const name of ["Gmail", "Google Drive"]) {
      const button = drawer.getByRole("button", { name: new RegExp(`^${name}\\b`) });
      await button.scrollIntoViewIfNeeded();
      const bounds = (await button.boundingBox())!;
      expect(bounds.height + 0.0001).toBeGreaterThanOrEqual(44);
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1);
    }
    const overflow = await drawer.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return { scroll: element.scrollWidth, client: element.clientWidth,
        children: [...element.querySelectorAll<HTMLElement>("*")].filter(child => {
          const box = child.getBoundingClientRect();
          return box.width > 0 && box.right > bounds.right + 1;
        }).slice(0, 8).map(child => ({ tag: child.tagName, role: child.getAttribute("role"),
          className: child.className, right: child.getBoundingClientRect().right - bounds.right })) };
    });
    expect(overflow.scroll, JSON.stringify(overflow)).toBeLessThanOrEqual(overflow.client + 1);
    await testInfo.attach("mounted connections", {
      body: await page.screenshot({
        path: testInfo.outputPath("connections.png"),
      }),
      contentType: "image/png",
    });
    await drawer.getByRole("button", { name: "Close connectors" }).click();
    await expect(drawer).not.toBeVisible();
    await page.getByRole("button", { name: "Open drawer", exact: true }).click();
    await expect(
      page.getByRole("searchbox", { name: "Search chats" }),
    ).toHaveValue("History filter");
    // Escape is allowed during entry, before delayed body focus. An old
    // connector dismissal cannot make this newly opened layer unclosable.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Agent chat history", exact: true })).not.toBeVisible();
    await expect(
      page.getByRole("button", { name: "Open drawer", exact: true }),
    ).toBeFocused();
    expect(await handle!.evaluate((element) => element.isConnected)).toBe(true);
    await expect(draft).toHaveValue("Keep my unsent draft");
    await page
      .getByRole("button", { name: "Advance synthetic stream" })
      .click();
    await expect(page.getByTestId("stream")).toHaveText("Streaming turn 2");
  });
});

for (const width of [320, 390, 1440])
  test(`connectors remain scrollable with a short ${width}px viewport`, async ({ page }) => {
    await page.setViewportSize({ width, height: 440 });
    await page.evaluate(() => { document.documentElement.dataset.privateConnectors = "true"; });
    await page.getByRole("button", { name: "Open drawer", exact: true }).click();
    await page.getByLabel("Open Connectors", { exact: true }).click();

    const dialog = page.getByRole("dialog", { name: "Connectors", exact: true });
    const scrollRegion = dialog.locator('[data-history-connectors-scroll]');
    await expect(dialog.getByRole("banner").getByRole("heading", { name: "One access", exact: true })).toBeVisible();
    await expect.poll(() => scrollRegion.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);

    const plaid = dialog.getByTestId("private-connector-row-plaid").getByRole("button", { name: /Plaid/ });
    await plaid.scrollIntoViewIfNeeded();
    await expect(plaid).toBeVisible();
    const action = await plaid.boundingBox();
    const bounds = await dialog.boundingBox();
    expect(action).not.toBeNull();
    expect(bounds).not.toBeNull();
    expect(action!.y).toBeGreaterThanOrEqual(bounds!.y);
    expect(action!.y + action!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height + 1);
    expect(action!.x).toBeGreaterThanOrEqual(0);
    expect(action!.x + action!.width).toBeLessThanOrEqual(width + 1);
  });

for (const width of [390, 768, 1024]) {
  test(`dismissing Connectors returns the next hamburger open to chat history at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    await page.evaluate(() => { document.documentElement.dataset.privateConnectors = "true"; });
    const hamburger = page.getByRole("button", { name: "Open drawer", exact: true });
    const connectors = page.getByRole("dialog", { name: "Connectors", exact: true });
    const chats = page.getByRole("dialog", { name: "Agent chat history", exact: true });

    // Mobile uses the bottom Sheet; desktop uses the centered Dialog. Exercise
    // their actual dismissal targets after motion, then retain Escape coverage.
    const settled = () =>
      expect
        .poll(() =>
          page.evaluate(
            () => document.getAnimations().filter((a) => a.playState === "running").length,
          ),
        )
        .toBe(0);

    await hamburger.click();
    await page.getByLabel("Open Connectors", { exact: true }).click();
    await expect(connectors).toBeVisible();
    await settled();
    if (width < 640) await connectors.getByRole("button", { name: "Close connectors", exact: true }).click();
    else {
      const bounds = (await connectors.boundingBox())!;
      expect(bounds.x).toBeGreaterThan(0);
      const x = bounds.x / 2;
      expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-slot="dialog-overlay"]') != null, [x, 400])).toBe(true);
      await page.mouse.click(x, 400);
    }
    await expect(connectors).not.toBeVisible();
    await hamburger.click();
    await expect(chats.getByRole("searchbox", { name: "Search chats" })).toBeVisible();

    await page.getByLabel("Open Connectors", { exact: true }).click();
    await expect(connectors).toBeVisible();
    await settled();
    await page.keyboard.press("Escape");
    await expect(connectors).not.toBeVisible();
    await expect(chats.getByRole("searchbox", { name: "Search chats" })).toBeVisible();
    await expect(chats.getByRole("button", { name: "Open Connectors" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(chats).not.toBeVisible();
    await hamburger.click();
    await expect(chats.getByRole("searchbox", { name: "Search chats" })).toBeVisible();
  });
}

/** Opts one page into the retired shared connector flows; see connector-custody-boundary. */
const openLegacySharedConnectors = (page: import("@playwright/test").Page) =>
  page.evaluate(() => { document.documentElement.dataset.legacySharedConnectors = "true"; });

test("Picker focus, explicit admission, and removal", async ({
  page,
}) => {
  await openLegacySharedConnectors(page);
  await page.getByRole("button", { name: "Open drawer", exact: true }).click();
  await page.getByLabel("Open Connectors", { exact: true }).click();
  await page.getByTestId("profile-connector-row-google_drive").getByRole("button").first().click();
  await expect(page.getByRole("button", { name: "Choose files", exact: true })).not.toBeVisible();
  await page.getByText("Previously added files", { exact: true }).click();
  await page.getByRole("button", { name: "Choose files", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Synthetic Google Picker" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("dialog", { name: "Connectors", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Choose files", exact: true }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Choose files", exact: true }).click();
  await page.getByRole("button", { name: "Pick synthetic file" }).click();
  await expect(
    page.getByRole("region", { name: "Confirm selected files" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Add selected files" }),
  ).toBeFocused();
  await expect(
    page.getByRole("list", { name: "Selected Drive files" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Add selected files" }).click();
  await expect(
    page.getByRole("list", { name: "Selected Drive files" }),
  ).toContainText("Background processing is off");
  expect(
    await page.evaluate(() =>
      JSON.stringify({ ...localStorage, ...sessionStorage }),
    ),
  ).not.toMatch(/synthetic-picker-token|untrusted filename|synthetic-owner/);
  await page
    .getByRole("button", { name: "Remove <script>untrusted filename</script>" })
    .click();
  await page.getByRole("alertdialog", { name: "Remove this file from One?" }).getByRole("button", { name: "Remove" }).click();
  await expect(
    page.getByRole("list", { name: "Selected Drive files" }),
  ).toHaveCount(0);
});

test("failed Drive revocation preserves the independent Mail connection", async ({ page }) => {
  await openLegacySharedConnectors(page);
  await page.getByRole("button", { name: "Open drawer", exact: true }).click();
  await page.getByLabel("Open Connectors", { exact: true }).click();
  await page.getByTestId("profile-connector-row-google_drive").getByRole("button").first().click();
  await page.getByRole("button", { name: "Disconnect Google Drive" }).click();
  await expect(page.getByText(/Existing Google sharing stays active until you revoke it/)).toBeVisible();
  await page.getByRole("alertdialog", { name: "Disconnect Google Drive?" }).getByRole("button", { name: "Disconnect" }).click();
  await expect(
    page.getByText(/Google revocation was not confirmed/),
  ).toBeVisible();
  await page.getByRole("button", { name: "Back to connectors" }).click();
  await page.getByTestId("profile-connector-row-gmail").getByRole("button").first().click();
  await expect(
    page.getByRole("button", { name: "Disconnect Gmail" }),
  ).toBeEnabled();
});

test("background processing needs explicit consent and can be paused without removing files", async ({ page }) => {
  await openLegacySharedConnectors(page);
  const writes: { url: string; body: Record<string, unknown> }[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /documents\/(select|[^/]+\/processing)/.test(request.url()))
      writes.push({ url: request.url(), body: request.postDataJSON() });
  });
  await page.getByRole("textbox", { name: "Chat draft" }).fill("Keep my draft");
  await page.getByRole("button", { name: "Open drawer", exact: true }).click();
  await page.getByLabel("Open Connectors", { exact: true }).click();
  await page.getByTestId("profile-connector-row-google_drive").getByRole("button").first().click();
  await page.getByText("Previously added files", { exact: true }).click();
  const selectFile = async () => {
    await page.getByRole("button", { name: "Choose files", exact: true }).click();
    await page.getByRole("button", { name: "Pick synthetic file" }).click();
  };
  await selectFile();
  const consent = page.getByRole("checkbox", { name: "Agent One prepares these files while you’re away." });
  await expect(consent).toBeVisible();
  await expect(consent).not.toBeChecked();
  await consent.check();
  expect(writes).toHaveLength(0);
  await page.getByRole("button", { name: "Cancel selection" }).click();
  await selectFile();
  await expect(consent).not.toBeChecked();
  await consent.check();
  await expect(consent).toBeChecked();
  await page.getByRole("button", { name: "Add selected files" }).click();
  const processing = page.getByRole("checkbox", { name: /^Background processing for / });
  await expect(processing).toBeChecked();
  await expect(page.getByText("Agent One prepares this file while you’re away.", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 440 });
  const dialog = page.getByRole("dialog", { name: "Connectors", exact: true });
  const remove = dialog.getByRole("button", { name: /^Remove .+$/ });
  // The resize moves the dialog. Scroll and measure once it rests inside the shorter window.
  await expect.poll(async () => { const box = (await dialog.boundingBox())!; return [box.y, box.y + box.height]; }).toEqual([16, 424]);
  await remove.scrollIntoViewIfNeeded();
  const removeBox = (await remove.boundingBox())!;
  const dialogBox = (await dialog.boundingBox())!;
  expect(removeBox.y).toBeGreaterThanOrEqual(dialogBox.y);
  expect(removeBox.y + removeBox.height).toBeLessThanOrEqual(dialogBox.y + dialogBox.height + 1);
  await page.setViewportSize({ width: 1280, height: 720 });
  expect(writes[0].body.processingConsent).toBe("selected-files-background-v1");
  await expect(page.getByRole("button", { name: /^Sync .+ now$/ })).toBeVisible();
  await processing.click();
  await expect(processing).not.toBeChecked();
  await expect(page.getByRole("button", { name: /^Sync .+ now$/ })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Selected Drive files" })).toBeVisible();
  expect(writes[1].body).toEqual({ enabled: false, confirmed: true });
  await processing.click();
  await expect(processing).toBeChecked();
  expect(writes[2].body).toEqual({ enabled: true, confirmed: true, disclosure: "selected-files-background-v1" });
  await page.getByRole("button", { name: "Close connectors", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Chat draft" })).toHaveValue("Keep my draft");
});

for (const readiness of ["busy", "unavailable"] as const)
test(`blocked Drive popup fails closed when chat recovery is ${readiness}`, async ({ page }) => {
  await openLegacySharedConnectors(page);
  const attemptId = "synthetic-blocked-popup-attempt";
  let starts = 0;
  page.on("request", (request) => {
    if (request.url().includes("/oauth/start")) starts++;
  });
  await page.route("**/api/connectors/google_drive/connect/oauth/start", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        connectorId: "google_drive",
        attemptId,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        authorizeUrl: `https://accounts.google.com/o/oauth2/v2/auth?synthetic=blocked&redirect_uri=${encodeURIComponent("http://localhost/one/profile/connectors/oauth/return")}`,
      }),
    }),
  );
  await page.getByRole("textbox", { name: "Chat draft" }).fill("Unsent draft");
  await page.getByRole("button", { name: "Open drawer", exact: true }).click();
  await page.getByLabel("Open Connectors", { exact: true }).click();
  await page.getByTestId("profile-connector-row-google_drive").getByRole("button").first().click();
  await page.getByRole("button", { name: "Disconnect Google Drive" }).click();
  await page.getByRole("alertdialog", { name: "Disconnect Google Drive?" }).getByRole("button", { name: "Disconnect" }).click();
  await page.evaluate(() => {
    window.open = () => null;
  });
  await page.evaluate((value) => {
    (window as Window & { __driveRecoveryReadiness?: string }).__driveRecoveryReadiness = value;
  }, readiness);
  await page
    .getByRole("button", { name: "Connect Google Drive", exact: true })
    .click();
  await expect(page.getByText(readiness === "busy"
    ? "Finish the current chat action or allow popups before connecting Google Drive."
    : "Your draft could not be saved safely. Allow popups or try again.")).toBeVisible();
  expect(starts).toBe(1);
  expect(await page.evaluate(() =>
    (window as Window & { __driveRecoveryRequests?: unknown[] }).__driveRecoveryRequests,
  )).toEqual([{ attemptId, reason: "web_full_page" }]);
  expect(page.url()).toBe("http://localhost/connections-fixture");
  await page.getByRole("button", { name: "Close connectors", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Chat draft" })).toHaveValue(
    "Unsent draft",
  );
});

test("Drive popup reaches Google with server clock skew and ignores forged settlement", async ({
  page,
  context,
}) => {
  await openLegacySharedConnectors(page);
  const attemptId = "synthetic-oauth-attempt";
  const serverExpiresAt = Date.now() + 10 * 60_000 + 30_000;
  let statusReads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/connectors") statusReads++;
  });
  await page.route(
    "**/api/connectors/google_drive/connect/oauth/start",
    (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          connectorId: "google_drive",
          attemptId,
          expiresAt: new Date(serverExpiresAt).toISOString(),
          authorizeUrl:
            "https://accounts.google.com/o/oauth2/v2/auth?synthetic=1&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fconnectors%2Foauth%2Freturn",
        }),
      }),
  );
  await context.route(
    "https://accounts.google.com/o/oauth2/v2/auth?synthetic=1&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fconnectors%2Foauth%2Freturn",
    (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Synthetic consent</title><p>External consent fixture, not live Google proof</p>",
      }),
  );
  await page.getByRole("button", { name: "Open drawer", exact: true }).click();
  await page.getByLabel("Open Connectors", { exact: true }).click();
  await page.getByTestId("profile-connector-row-google_drive").getByRole("button").first().click();
  await page.getByRole("button", { name: "Disconnect Google Drive" }).click();
  await page.getByRole("alertdialog", { name: "Disconnect Google Drive?" }).getByRole("button", { name: "Disconnect" }).click();
  const popupEvent = page.waitForEvent("popup");
  await page
    .getByRole("button", { name: "Connect Google Drive", exact: true })
    .click();
  const popup = await popupEvent;
  await popup.waitForURL(
    "https://accounts.google.com/o/oauth2/v2/auth?synthetic=1&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fconnectors%2Foauth%2Freturn",
  );
  const popupExpiresAt = await page.evaluate(() => {
    const marker = localStorage.getItem("one_drive_popup_attempt_v1");
    return marker ? (JSON.parse(marker) as { expiresAt: number }).expiresAt : null;
  });
  expect(popupExpiresAt).not.toBeNull();
  expect(popupExpiresAt).toBeLessThan(serverExpiresAt);
  const before = statusReads;
  await page.evaluate(
    ({ attemptId, expiresAt }) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: location.origin,
          source: window,
          data: {
            type: "drive_oauth_settlement",
            connectorId: "google_drive",
            attemptId,
            expiresAt,
            outcome: "succeeded",
          },
        }),
      ),
    { attemptId, expiresAt: popupExpiresAt },
  );
  expect(popup.isClosed()).toBe(false);
  expect(statusReads).toBe(before);
  // Closing the window is not a completion signal: Google's COOP can sever the
  // popup's WindowProxy, so `popup.closed` can read true for a live consent
  // screen. The attempt stays pending until the callback settles it or the
  // person cancels it explicitly.
  await popup.close();
  await page.getByRole("button", { name: "Cancel sign-in", exact: true }).click();
  await expect(page.getByText("Google Drive connection cancelled.")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Connect Google Drive", exact: true }),
  ).toBeEnabled();
  expect(statusReads).toBe(before);
  // Neither the forged message nor the cancelled window implied authorization;
  // the server still says revoked.
  await expect(
    page.getByRole("button", { name: "Disconnect Google Drive", exact: true }),
  ).toHaveCount(0);
});

// Calendar connects from the chat drawer without navigating the chat window.
// The vault key is memory-only, so a reload would drop it; a JS-heap sentinel
// stands in for it and proves the window was never reloaded or navigated.
async function armCalendarConnect(page: import("@playwright/test").Page) {
  await openLegacySharedConnectors(page);
  const calendar = { connected: false, statusReads: 0, starts: 0 };
  await page.route("**/api/one/calendar/connect/start", (route) => {
    calendar.starts++;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        authorize_url: "https://accounts.google.com/o/oauth2/v2/auth?synthetic=calendar&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fgoogle%2Foauth%2Freturn",
        redirect_uri: "http://localhost/one/profile/google/oauth/return",
        expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
      }),
    });
  });
  await page.route("**/api/one/calendar/status/**", (route) => {
    calendar.statusReads++;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        configured: true,
        connected: calendar.connected,
        status: calendar.connected ? "connected" : "disconnected",
        access_level: calendar.connected ? "manage" : null, calendar_list_access: calendar.connected,
        google_email: calendar.connected ? "calendar-owner@synthetic.invalid" : null,
      }),
    });
  });
  await page.context().route(
    "https://accounts.google.com/o/oauth2/v2/auth?synthetic=calendar&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fgoogle%2Foauth%2Freturn",
    (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Synthetic consent</title><p>External consent fixture, not live Google proof</p>",
      }),
  );
  // The synthetic callback: same origin as the chat, like the real return URI.
  await page.context().route(
    "http://localhost/one/profile/google/oauth/return**",
    (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Finishing Google connection</title><div id=\"root\"></div>",
      }),
  );
  await page.evaluate(() => {
    (window as Window & { __vaultKeySentinel?: string }).__vaultKeySentinel = "in-memory-only";
  });
  let chatNavigations = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) chatNavigations++;
  });
  await page.getByRole("textbox", { name: "Chat draft" }).fill("Unsent draft");
  await page.getByRole("button", { name: "Open drawer", exact: true }).click();
  await page.getByLabel("Open Connectors", { exact: true }).click();
  await page.getByTestId("profile-connector-row-calendar").getByRole("button").first().click();
  return { calendar, navigations: () => chatNavigations };
}

async function finishCallback(
  consent: import("@playwright/test").Page,
  options: { severOpener?: boolean } = {},
) {
  await consent.waitForURL("https://accounts.google.com/o/oauth2/v2/auth?synthetic=calendar&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fgoogle%2Foauth%2Freturn");
  // Google redirects the consent window back to the registered return URI.
  // Navigate from inside the page, as Google's redirect does: a harness
  // `goto` is browser-initiated, which WebKit treats as severing the opener.
  const callback = "http://localhost/one/profile/google/oauth/return?code=synthetic&state=synthetic";
  await consent.evaluate((url) => location.replace(url), callback);
  await consent.waitForURL(callback);
  await consent.addScriptTag({ content: script });
  return consent.evaluate((sever) => {
    // Google's opener policy can null `window.opener`; storage is then the channel.
    if (sever) (window as { opener: Window | null }).opener = null;
    return (window as Window & {
      __settleGoogleOAuthCallback: (outcome: "succeeded") => boolean;
    }).__settleGoogleOAuthCallback("succeeded");
  }, options.severOpener ?? false);
}

async function expectChatStateIntact(
  page: import("@playwright/test").Page,
  navigations: () => number,
) {
  expect(navigations()).toBe(0);
  expect(page.url()).toBe("http://localhost/connections-fixture");
  expect(
    await page.evaluate(
      () => (window as Window & { __vaultKeySentinel?: string }).__vaultKeySentinel,
    ),
  ).toBe("in-memory-only");
  await expect(page.getByRole("region", { name: "Calendar details" })).toBeVisible();
  // The chat is inert behind the open drawer, so read the draft from the DOM.
  await expect(page.locator('textarea[aria-label="Chat draft"]')).toHaveValue("Unsent draft");
}

test("Calendar connects in a popup and the drawer updates in place", async ({ page }) => {
  const { calendar, navigations } = await armCalendarConnect(page);
  const popupEvent = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Connect Google Calendar", exact: true }).click();
  const consent = await popupEvent;
  await expect(page.getByText("Finish signing in with Google in the window that opened.")).toBeVisible();
  // One read before consent decides the scopes, so a renewal never widens a grant.
  await consent.waitForURL(/^https:\/\/accounts\.google\.com\//);
  expect(calendar.statusReads).toBe(1);
  // A forged same-window message never settles the attempt.
  await page.evaluate(() =>
    window.dispatchEvent(new MessageEvent("message", {
      origin: location.origin,
      source: window,
      data: { schemaVersion: 1, type: "google_oauth_settlement", attemptId: "forged-attempt-id", service: "calendar", outcome: "succeeded" },
    })),
  );
  expect(calendar.statusReads).toBe(1);
  calendar.connected = true;
  const closed = consent.waitForEvent("close");
  expect(await finishCallback(consent)).toBe(true);
  await closed;
  await expect(page.getByText("Google Calendar connected.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Disconnect Google Calendar" }).first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Calendar details" }).getByText("Connected as calendar-owner@synthetic.invalid", { exact: true })).toBeVisible();
  expect(calendar.starts).toBe(1);
  await expectChatStateIntact(page, navigations);
  await page.getByRole("button", { name: "Back to connectors", exact: true }).click();
  await expect(page.getByText("Connected as calendar-owner@synthetic.invalid", { exact: true })).toBeVisible();
  await expect(page.getByText("Connected as mail-owner@synthetic.invalid", { exact: true })).toBeVisible();
});

test("Calendar falls back to a new tab and settles through storage when the opener is severed", async ({ page }) => {
  const { calendar, navigations } = await armCalendarConnect(page);
  await page.evaluate(() => {
    const original = window.open.bind(window);
    // Refuse only the sized popup, as a strict popup policy would.
    window.open = (url, target, features) => (features ? null : original(url, target));
  });
  const tabEvent = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Connect Google Calendar", exact: true }).click();
  const tab = await tabEvent;
  calendar.connected = true;
  expect(await finishCallback(tab, { severOpener: true })).toBe(true);
  await expect(page.getByText("Google Calendar connected.")).toBeVisible();
  await expectChatStateIntact(page, navigations);
});

test("Calendar stays in place when both popup and tab are refused", async ({ page }) => {
  const { calendar, navigations } = await armCalendarConnect(page);
  await page.evaluate(() => {
    window.open = () => null;
  });
  await page.getByRole("button", { name: "Connect Google Calendar", exact: true }).click();
  await expect(page.getByText("Allow pop-ups for One, then try again. Your chat and draft stay here.")).toBeVisible();
  expect(calendar.starts).toBe(0);
  await expectChatStateIntact(page, navigations);
});

test("closing Calendar consent without finishing ends quietly as not connected", async ({ page }) => {
  const { calendar, navigations } = await armCalendarConnect(page);
  const popupEvent = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Connect Google Calendar", exact: true }).click();
  const consent = await popupEvent;
  await consent.waitForURL("https://accounts.google.com/o/oauth2/v2/auth?synthetic=calendar&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fgoogle%2Foauth%2Freturn");
  await consent.close();
  await page.getByRole("button", { name: "Cancel sign-in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Disconnect Google Calendar" })).toHaveCount(0);
  await expect(page.getByText(/^Connected\b/)).toHaveCount(0);
  await expect(page.getByText("Calendar not connected.")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Connect Google Calendar", exact: true }).last()).toBeEnabled();
  // Only the read before consent; closing the window confirms nothing.
  expect(calendar.statusReads).toBe(1);
  await expectChatStateIntact(page, navigations);
});

// In-chat connect cards: Gmail send upgrade and the Calendar card One shows.
// Real cards, real connector and hook; only Google's pages are synthetic.
async function armChatConnect(page: import("@playwright/test").Page) {
  await openLegacySharedConnectors(page);
  const server = { gmailSend: false, calendarManage: false, calendarStarts: 0, gmailReads: 0, calendarReads: 0 };
  await page.route("**/api/gmail/status/**", (route) => {
    server.gmailReads++;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ connected: true, send_permission_granted: server.gmailSend }),
    });
  });
  await page.route("**/api/one/calendar/connect/start", (route) => {
    server.calendarStarts++;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        authorize_url: "https://accounts.google.com/o/oauth2/v2/auth?synthetic=calendar&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fgoogle%2Foauth%2Freturn",
        redirect_uri: "http://localhost/one/profile/google/oauth/return",
        expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
      }),
    });
  });
  await page.route("**/api/one/calendar/status/**", (route) => {
    server.calendarReads++;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        configured: true,
        connected: true,
        status: "connected",
        access_level: server.calendarManage ? "manage" : "read", calendar_list_access: server.calendarManage,
      }),
    });
  });
  for (const consent of ["fixture=mail", "synthetic=calendar"])
    await page.context().route(`https://accounts.google.com/o/oauth2/v2/auth?${consent}`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Synthetic consent</title><p>External consent fixture, not live Google proof</p>",
      }),
    );
  for (const callback of ["gmail", "google"])
    await page.context().route(`http://localhost/one/profile/${callback}/oauth/return**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Finishing Google connection</title><div id=\"root\"></div>",
      }),
    );
  await page.evaluate(() => {
    (window as Window & { __vaultKeySentinel?: string }).__vaultKeySentinel = "in-memory-only";
  });
  let navigations = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations++;
  });
  await page.getByRole("textbox", { name: "Chat draft" }).fill("Unsent draft");
  return { server, navigations: () => navigations };
}

async function returnFromGoogle(
  consent: import("@playwright/test").Page,
  callbackPath: "gmail" | "google",
  settle: "__settleGmailOAuthCallback" | "__settleGoogleOAuthCallback",
) {
  await consent.waitForURL(/accounts\.google\.com/);
  const callback = `http://localhost/one/profile/${callbackPath}/oauth/return?code=synthetic&state=synthetic`;
  // Content-initiated, as Google's redirect is; a harness goto severs the opener in WebKit.
  await consent.evaluate((url) => location.replace(url), callback);
  await consent.waitForURL(callback);
  await consent.addScriptTag({ content: script });
  return consent.evaluate(
    (name) => (window as unknown as Record<string, (outcome: "succeeded") => boolean>)[name]("succeeded"),
    settle,
  );
}

async function expectChatIntact(
  page: import("@playwright/test").Page,
  navigations: () => number,
) {
  expect(navigations()).toBe(0);
  expect(page.url()).toBe("http://localhost/connections-fixture");
  expect(
    await page.evaluate(() => (window as Window & { __vaultKeySentinel?: string }).__vaultKeySentinel),
  ).toBe("in-memory-only");
  await expect(page.getByRole("textbox", { name: "Chat draft" })).toHaveValue("Unsent draft");
}

test("legacy Gmail reconnect stays in place and reopens the reviewed draft", async ({ page }) => {
  const { server, navigations } = await armChatConnect(page);
  const history = page.getByTestId("one-email-history-failed");
  await history.getByText("Mail activity").click();
  const popupEvent = page.waitForEvent("popup");
  await history.getByRole("button", { name: "Reconnect Gmail" }).click();
  const consent = await popupEvent;
  await expect(history.getByRole("button", { name: "Waiting for Google…" })).toBeDisabled();
  await expect(page.getByText("Draft reopened for review")).toHaveCount(0);
  server.gmailSend = true;
  expect(await returnFromGoogle(consent, "gmail", "__settleGmailOAuthCallback")).toBe(true);
  await expect(page.getByText("Draft reopened for review: The plan")).toBeVisible();
  await expect(page.getByTestId("chat-connect-notice")).toHaveText(
    "Gmail sending enabled. Review your message, then send.",
  );
  expect(server.gmailReads).toBe(1);
  await expectChatIntact(page, navigations);
});

test("Calendar card connects in place, clears, and a forged settlement is ignored", async ({ page }) => {
  const { server, navigations } = await armChatConnect(page);
  if (process.env.CALENDAR_CHAT_SCREENSHOT_DIR) {
    fs.mkdirSync(process.env.CALENDAR_CHAT_SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.CALENDAR_CHAT_SCREENSHOT_DIR, "synthetic-inline-calendar-permission.png"), fullPage: true });
  }
  const popupEvent = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Allow Calendar scheduling" }).click();
  const consent = await popupEvent;
  await expect(page.getByRole("button", { name: "Waiting for Google…" })).toBeDisabled();
  await page.evaluate(() =>
    window.dispatchEvent(new MessageEvent("message", {
      origin: location.origin,
      source: window,
      data: { schemaVersion: 1, type: "google_oauth_settlement", attemptId: "forged-attempt-id", service: "calendar", outcome: "succeeded" },
    })),
  );
  expect(server.calendarReads).toBe(0);
  server.calendarManage = true;
  expect(await returnFromGoogle(consent, "google", "__settleGoogleOAuthCallback")).toBe(true);
  await expect(page.getByTestId("chat-connect-notice")).toHaveText(
    "Google Calendar connected. Ask One again to continue.",
  );
  await expect(page.getByTestId("specialist-directive-card")).toHaveCount(0);
  expect(server.calendarStarts).toBe(1);
  await expectChatIntact(page, navigations);
});

test("Calendar card reports missing scheduling permission for a read-only grant", async ({ page }) => {
  const { navigations } = await armChatConnect(page);
  const popupEvent = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Allow Calendar scheduling" }).click();
  const consent = await popupEvent;
  expect(await returnFromGoogle(consent, "google", "__settleGoogleOAuthCallback")).toBe(true);
  await expect(page.getByTestId("chat-connect-notice")).toHaveText("The requested Google Calendar permission was not enabled.");
  await expect(page.getByTestId("specialist-directive-card")).toBeVisible();
  await expectChatIntact(page, navigations);
});

test("cancelling the Calendar card while Google is open ends quietly and ignores the late callback", async ({ page }) => {
  const { server, navigations } = await armChatConnect(page);
  const popupEvent = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Allow Calendar scheduling" }).click();
  const consent = await popupEvent;
  await consent.waitForURL(/accounts\.google\.com/);
  await page.getByTestId("specialist-directive-cancel").click();
  await expect(page.getByTestId("chat-connect-notice")).toHaveText(
    "Calendar change cancelled. Nothing was changed.",
  );
  await expect(page.getByTestId("specialist-directive-card")).toHaveCount(0);
  expect(server.calendarReads).toBe(0);
  await expectChatIntact(page, navigations);
});

test("in-chat connects stay in place when pop-ups and tabs are refused", async ({ page }) => {
  const { server, navigations } = await armChatConnect(page);
  await page.evaluate(() => {
    window.open = () => null;
  });
  await page.getByRole("button", { name: "Allow Calendar scheduling" }).click();
  await expect(page.getByTestId("chat-connect-notice")).toHaveText(
    "Allow pop-ups for One, then try again. Your chat and draft stay here.",
  );
  const history = page.getByTestId("one-email-history-failed");
  await history.getByText("Mail activity").click();
  await history.getByRole("button", { name: "Reconnect Gmail" }).click();
  await expect(page.getByTestId("chat-connect-notice")).toHaveText(
    "Allow pop-ups for One, then try again. Your chat and draft stay here.",
  );
  expect(server.calendarStarts).toBe(0);
  await expectChatIntact(page, navigations);
});

// One presence is seven long-lived video layers (one per pose) inside one
// surface. These helpers read that structure; none of them touch pixels, so a
// browser without H.264 still proves the layering, sizing and static fallback.
const PRESENCE_POSES = ["connected", "connecting", "thinking", "working", "answering", "waiting", "milestone"] as const;
type PresencePose = typeof PRESENCE_POSES[number];
const PRESENCE_FILE: Record<PresencePose, string> = {
  connected: "idle", connecting: "connecting", thinking: "thinking",
  working: "working", answering: "answering", waiting: "waiting", milestone: "milestone",
};
const PRESENCE_WORK: Record<PresencePose, Record<string, boolean>> = {
  connected: {}, connecting: { connecting: true }, thinking: { thinking: true },
  working: { drafting: true }, answering: { answering: true }, waiting: { waiting: true }, milestone: { milestone: true },
};
const IDLE_PRESENCE_WORK = { drafting: false, answering: false, thinking: false, done: false, waiting: false, connecting: false, milestone: false };

async function setPresencePose(page: import("@playwright/test").Page, pose: PresencePose) {
  await page.evaluate(work => (window as any).__setOnePresenceWork(work), { ...IDLE_PRESENCE_WORK, ...PRESENCE_WORK[pose] });
}

async function canPlayPresenceVideo(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const isHevc = Boolean(document.querySelector('[data-one-presence-alpha="hevc"]'));
    const video = document.createElement("video");
    return isHevc
      ? video.canPlayType('video/mp4; codecs="hvc1"') !== ""
      : video.canPlayType('video/webm; codecs="vp9"') !== "" ||
        video.canPlayType('video/webm; codecs="vp09.00.10.08"') !== "";
  });
}

/** WebKit plays HEVC-with-Alpha (.mov) and Chromium/Firefox play VP9-with-Alpha (.webm), both with zero SVG filter. */
function expectTransparentPresence(read: Awaited<ReturnType<typeof readPresence>>, browserName: string) {
  expect(read.alpha).toBe(browserName === "webkit" ? "hevc" : "vp9");
  expect(read.filter, "no SVG white-key filter over real native alpha").toBe("none");
}

/** Serves public/one-presence files, answering byte ranges the way a real host does. */
async function servePresenceFile(route: import("@playwright/test").Route) {
  const file = path.join(process.cwd(), "public", new URL(route.request().url()).pathname);
  if (!file.startsWith(path.join(process.cwd(), "public", "one-presence")) || !fs.existsSync(file)) return route.fulfill({ status: 404 });
  const body = fs.readFileSync(file);
  const contentType = file.endsWith(".webm")
    ? "video/webm"
    : file.endsWith(".mov")
      ? "video/quicktime"
      : file.endsWith(".png")
        ? "image/png"
        : "image/webp";
  const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers()["range"] ?? "");
  if (!range) return route.fulfill({ status: 200, contentType, headers: { "Accept-Ranges": "bytes" }, body });
  const start = Number(range[1]);
  const end = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
  return route.fulfill({
    status: 206, contentType,
    headers: { "Accept-Ranges": "bytes", "Content-Range": `bytes ${start}-${end}/${body.length}` },
    body: body.subarray(start, end + 1),
  });
}

/** Counts, identity and look of a surface's layers, read in one browser round trip. */
async function readPresence(surface: Locator) {
  return surface.evaluate(root => {
    const layers = [...root.querySelectorAll<HTMLElement>("[data-one-presence-artwork]")];
    const videos = layers.filter((layer): layer is HTMLVideoElement => layer instanceof HTMLVideoElement);
    const current = root.querySelector<HTMLElement>('[data-one-presence-layer="current"]');
    const style = getComputedStyle(root);
    const box = root.getBoundingClientRect();
    return {
      state: root.getAttribute("data-one-presence-state"),
      alpha: root.getAttribute("data-one-presence-alpha"),
      shown: current?.getAttribute("data-one-presence-artwork") ?? null,
      currentCount: root.querySelectorAll('[data-one-presence-layer="current"]').length,
      videoCount: videos.length,
      poses: videos.map(video => video.dataset.onePresenceArtwork),
      background: style.backgroundColor, radius: style.borderTopLeftRadius, filter: style.filter,
      width: box.width, height: box.height,
      layers: videos.map(video => ({
        pose: video.dataset.onePresenceArtwork, src: video.getAttribute("src"),
        muted: video.muted, loop: video.loop, playsInline: video.playsInline,
        preload: video.preload, controls: video.hasAttribute("controls"),
        autoplay: video.autoplay, background: getComputedStyle(video).backgroundColor,
        opacity: getComputedStyle(video).opacity, display: getComputedStyle(video).display,
        paused: video.paused, currentTime: video.currentTime,
      })),
    };
  });
}

test.describe("One profile artwork and animated presence", () => {
  test.use({ deviceScaleFactor: 3 });
  for (const width of [390, 1440]) for (const reducedMotion of [false, true]) {
    test(`shows four distinct activity portraits ${reducedMotion ? "as static images with reduced motion" : "as persistent video layers"} at ${width}px`, async ({ page, browserName }) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.emulateMedia({ reducedMotion: reducedMotion ? "reduce" : "no-preference" });
      const requested: string[] = [];
      await page.route(PRESENCE_VIDEO, route => {
        requested.push(new URL(route.request().url()).pathname);
        return servePresenceFile(route);
      });
      await page.route("**/api/one/feed**", route => route.fulfill({ json: { items: [], next_cursor: null, unread_count: 0 } }));
      await page.setViewportSize({ width, height: 850 });
      await page.goto("http://localhost/connections-fixture?one-profile=1");
      // The previous page may still finish a request; the app under test starts here.
      requested.length = 0;
      await page.addScriptTag({ content: script });
      await page.bringToFront();
      await page.getByRole("button", { name: "Open One profile", exact: true }).click();
      const surfaces = [page.getByTestId("one-presence-header"), page.getByRole("dialog", { name: "One", exact: true })]
        .map(host => host.locator("[data-one-presence-state]"));
      const stills = surfaces.map(() => new Set<number>());
      for (const pose of ["connected", "thinking", "working", "answering"] as const) {
        await setPresencePose(page, pose);
        for (const [index, surface] of surfaces.entries()) {
          await expect(surface).toHaveAttribute("data-one-presence-state", pose);
          const current = surface.locator('[data-one-presence-layer="current"]');
          await expect(current).toHaveAttribute("data-one-presence-artwork", pose);
          if (reducedMotion) {
            // Reduced motion shows the still reference image and never a video.
            await expect(surface.locator("video")).toHaveCount(0);
            const image = current.locator("img");
            await expect(image).toHaveCSS("visibility", "visible");
            await expect.poll(() => image.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
            const pixels = await image.evaluate((image: HTMLImageElement) => {
              const probe = document.createElement("canvas"); probe.width = probe.height = 32;
              const context = probe.getContext("2d", { willReadFrequently: true })!;
              context.drawImage(image, 0, 0, 32, 32);
              const data = context.getImageData(0, 0, 32, 32).data;
              let hash = 0, opaque = 0;
              data.forEach((value, at) => { hash = (Math.imul(hash, 31) + value) | 0; if (at % 4 === 3 && value > 0) opaque++; });
              return { hash, opaque };
            });
            expect(pixels.opaque).toBeGreaterThan(0);
            stills[index]!.add(pixels.hash);
          } else {
            await expect.poll(async () => (await readPresence(surface)).videoCount).toBe(7);
            // The incoming layer fades in over ~180ms; wait until it is opaque.
            await expect.poll(async () => (await readPresence(surface)).layers.find(layer => layer.pose === pose)?.opacity).toBe("1");
            const read = await readPresence(surface);
            expect(read.currentCount).toBe(1);
            expect(read.poses).toEqual([...PRESENCE_POSES]);
            // No tile behind the mascot: the surface paints nothing and the white
            // of the clips is keyed out of the finished frame.
            expect(read.background, "no tile behind the mascot").toBe("rgba(0, 0, 0, 0)");
            expect(read.radius).toBe("0px");
            expectTransparentPresence(read, browserName);
            const shown = read.layers.find(layer => layer.pose === pose)!;
            // The shown pose is a real alpha file, silent, inline and without controls.
            expect(shown).toMatchObject({
              muted: true, playsInline: true, preload: "auto", controls: false, autoplay: false,
              loop: !["connecting", "connected", "milestone"].includes(pose), opacity: "1",
              // Native alpha layers must never sit on a white backdrop.
              background: "rgba(0, 0, 0, 0)",
            });
            expect(shown.src).toBe(browserName === "webkit"
              ? `/one-presence/video/alpha/${PRESENCE_FILE[pose]}.mov`
              : `/one-presence/video/alpha/${PRESENCE_FILE[pose]}.webm`);
          }
        }
      }
      if (reducedMotion) {
        for (const distinct of stills) expect(distinct.size).toBe(4);
        expect(requested, "reduced motion never downloads a video").toEqual([]);
      } else {
        // Every pose file is warmed in idle time; none is fetched twice.
        await expect.poll(() => new Set(requested).size, { timeout: 15_000 }).toBeGreaterThanOrEqual(4);
      }
      expect(errors).toEqual([]);
    });
  }
  for (const density of [1, 2, 3]) {
    test.describe(`${density}x artwork surfaces`, () => {
      test.use({ deviceScaleFactor: density, hasTouch: true });
      test("keeps hover, press and tap clear", async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        page.on("console", message => {
          if (["warning", "error"].includes(message.type())) errors.push(message.text());
        });
        await page.route("**/api/one/feed**", route => route.fulfill({ contentType: "application/json", body: JSON.stringify({ items: [], next_cursor: null, unread_count: 0 }) }));
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto("http://localhost/connections-fixture?one-profile=1");
        await page.addScriptTag({ content: script });
        await page.bringToFront();
        // The modal correctly hides the underlying trigger from the a11y
        // tree; retain its DOM locator for material checks while it is open.
        const trigger = page.getByTestId("one-presence-header");
        await expect(trigger).toHaveAccessibleName("Open One profile");
        const clearSurface = async () => {
          await expect(trigger).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
          await expect(trigger).toHaveCSS("border-radius", "0px");
          await expect(trigger.locator(".morphy-ripple-host, md-ripple")).toHaveCount(0);
          await expect(trigger).toHaveCSS("touch-action", "manipulation");
          await expect(trigger).toHaveCSS("-webkit-tap-highlight-color", "rgba(0, 0, 0, 0)");
        };
        await trigger.hover();
        await clearSurface();
        await page.keyboard.press("Tab");
        await trigger.focus();
        await clearSurface();
        await expect(trigger).toHaveCSS("outline-width", /^1(?:\.\d+)?px$/);
        await expect(trigger).toHaveCSS("outline-style", "solid");
        const bounds = (await trigger.boundingBox())!;
        await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.mouse.down();
        await clearSurface();
        await expect(trigger).toHaveCSS("outline-style", "none");
        await page.mouse.up();
        const panel = page.getByRole("dialog", { name: "One", exact: true });
        await expect(panel).toBeVisible();
        await page.getByRole("button", { name: "Close One profile", exact: true }).click();
        await expect(panel).toBeHidden();
        // Use the browser's real touch path, including its synthesized click.
        await trigger.tap();
        await expect(panel).toBeVisible();
        await expect(page.getByRole("dialog", { name: "One", exact: true })).toHaveCount(1);
        await clearSurface();
        await expect(panel.locator('[data-one-presence-state="connected"] [data-one-presence-layer="current"]')).toBeVisible();
        expect(errors).toEqual([]);
      });
      // Resizing and changing pose never remount a layer. This is the contract
      // PR #10590 fixed: a video that is swapped or unmounted flashes blank.
      test("keeps the same seven videos mounted across a resize and every pose", async ({ page, browserName }) => {
        test.setTimeout(60_000);
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        page.on("console", message => {
          if (["warning", "error"].includes(message.type())) errors.push(message.text());
        });
        await page.route(PRESENCE_VIDEO, servePresenceFile);
        await page.route("**/api/one/feed**", route => route.fulfill({ contentType: "application/json", body: JSON.stringify({ items: [], next_cursor: null, unread_count: 0 }) }));
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto("http://localhost/connections-fixture?one-profile=1&initial-presence=working");
        await page.addScriptTag({ content: script });
        await page.bringToFront();
        await page.getByTestId("one-presence-header").click();
        const panel = page.getByRole("dialog", { name: "One", exact: true });
        await expect(panel).toBeVisible();
        const surface = panel.locator("[data-one-presence-state]");
        await expect.poll(async () => (await readPresence(surface)).videoCount).toBe(7);
        const handles = await surface.locator("video").elementHandles();
        const stillMounted = async () => {
          for (const handle of handles) expect(await handle.evaluate(video => video.isConnected)).toBe(true);
          expect(await surface.locator("video").count()).toBe(7);
        };
        for (const width of [390, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          // The surface stays a square its own size and no layer is replaced by the resize.
          await expect.poll(async () => {
            const read = await readPresence(surface);
            return { square: read.width > 0 && Math.abs(read.width - read.height) < 0.5, count: read.videoCount };
          }).toEqual({ square: true, count: 7 });
          await stillMounted();
        }
        for (const pose of ["connected", "thinking", "working", "answering", "waiting", "connected"] as const) {
          const before = await readPresence(surface);
          await setPresencePose(page, pose);
          await expect.poll(async () => (await readPresence(surface)).shown).toBe(pose);
          const after = await readPresence(surface);
          // No layout shift, one opaque top layer, and the surface never goes black.
          expect({ width: after.width, height: after.height }).toEqual({ width: before.width, height: before.height });
          expect(after.currentCount).toBe(1);
          expect(after.background).toBe("rgba(0, 0, 0, 0)");
          expectTransparentPresence(after, browserName);
          for (const layer of after.layers) expect(layer.display).not.toBe("none");
          await stillMounted();
        }
        expect(errors).toEqual([]);
      });
    });
  }
  test("plays the opening clip once, then hands over to the resting pose", async ({ page }, info) => {
    test.setTimeout(45_000);
    await page.route(PRESENCE_VIDEO, servePresenceFile);
    await page.route("**/api/one/feed**", route => route.fulfill({ json: { items: [], next_cursor: null, unread_count: 0 } }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("http://localhost/connections-fixture?one-profile=1&initial-presence=connecting");
    await page.addScriptTag({ content: script });
    await page.bringToFront();
    const header = page.getByTestId("one-presence-header").locator("[data-one-presence-state]");
    await expect(header).toHaveAttribute("data-one-presence-state", "connecting");
    // The surface is never blank: at every moment of the handover at least one
    // layer is fully opaque (the resting pose until the opening clip covers it).
    const start = await readPresence(header);
    expect(start.layers.some(layer => layer.opacity === "1")).toBe(true);
    expect(start.layers.find(layer => layer.pose === "connecting")).toMatchObject({ loop: false });
    // The resting pose rests between turns on its own timer; the others loop natively.
    expect(start.layers.find(layer => layer.pose === "connected")?.loop).toBe(false);
    expect(start.layers.find(layer => layer.pose === "thinking")?.loop).toBe(true);
    if (!await canPlayPresenceVideo(page)) {
      info.annotations.push({ type: "skipped-playback", description: "This browser cannot decode H.264, so the clip never ends here." });
      return;
    }
    // The resting pose also shows before the clip has data, so see it start first.
    await expect.poll(async () => (await readPresence(header)).shown, { timeout: 20_000 }).toBe("connecting");
    // The clip ends on its own and the resting pose takes over while the
    // caller still reports Connecting. It never loops back to the start.
    await expect.poll(async () => (await readPresence(header)).shown, { timeout: 20_000 }).toBe("connected");
    await expect(header).toHaveAttribute("data-one-presence-state", "connecting");
    await page.waitForTimeout(1500);
    expect((await readPresence(header)).shown).toBe("connected");
  });
  test("rests 1.5 seconds facing front before and after each slower turn of the idle clip", async ({ page }, info) => {
    test.setTimeout(60_000);
    await page.route(PRESENCE_VIDEO, servePresenceFile);
    await page.route(/^http:\/\/localhost\/one-presence\/poster\/(?:compact\/)?[a-z]+\.png$/, servePresenceFile);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("http://localhost/connections-fixture?one-profile=1");
    await page.addScriptTag({ content: script });
    await page.bringToFront();
    if (!await canPlayPresenceVideo(page)) {
      info.annotations.push({ type: "skipped-playback", description: "This browser cannot decode H.264, so the rests are not observable." });
      return;
    }
    const idle = page.getByTestId("one-presence-header").locator('video[data-one-presence-artwork="connected"]');
    // Sample the real clip every 50ms: whether it is held, where it is and how fast it plays.
    const samples = await idle.evaluate(video => new Promise<Array<{ at: number; paused: boolean; time: number; rate: number }>>(resolve => {
      const out: Array<{ at: number; paused: boolean; time: number; rate: number }> = [];
      const started = performance.now();
      const timer = setInterval(() => {
        out.push({ at: performance.now() - started, paused: video.paused, time: video.currentTime, rate: video.playbackRate });
        if (performance.now() - started > 14_000) { clearInterval(timer); resolve(out); }
      }, 50);
    }));
    // A rest is a run of paused samples that sits on a front-facing end of the clip.
    const rests: Array<{ from: number; to: number; time: number }> = [];
    for (const sample of samples) {
      const last = rests.at(-1);
      const front = sample.time < 0.15 || sample.time > 2.85;
      if (sample.paused && front) {
        if (last && sample.at - last.to < 120) last.to = sample.at; else rests.push({ from: sample.at, to: sample.at, time: sample.time });
      }
    }
    const long = rests.filter(rest => rest.to - rest.from > 400);
    // Opening rest, then one rest after the first pass, with no second rest at the seam.
    expect(long.length, JSON.stringify(rests)).toBeGreaterThanOrEqual(2);
    for (const rest of long.slice(0, 2)) {
      expect(rest.to - rest.from, "each rest lasts about a second and a half").toBeGreaterThan(1200);
      expect(rest.to - rest.from).toBeLessThan(2100);
    }
    // The turn between the two rests is the whole 3s clip at 0.75 speed: about 4s.
    expect(samples.some(sample => !sample.paused && sample.rate === 0.75), "the turn plays slower").toBe(true);
    expect(long[1]!.from - long[0]!.to, "the turn runs between the rests").toBeGreaterThan(3300);
    expect(long[1]!.from - long[0]!.to).toBeLessThan(4800);
  });
  test("shows the clip's own first frame while it loads, never an older picture of the mascot", async ({ page }) => {
    test.setTimeout(45_000);
    const requested: string[] = [];
    page.on("request", request => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/one-presence/")) requested.push(pathname);
    });
    // A slow network: the idle clip arrives late, so the poster is all there is to show.
    await page.route(PRESENCE_VIDEO, async route => {
      await new Promise(resolve => setTimeout(resolve, 2500));
      return servePresenceFile(route);
    });
    await page.route(/^http:\/\/localhost\/one-presence\/poster\/(?:compact\/)?[a-z]+\.png$/, servePresenceFile);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("http://localhost/connections-fixture?one-profile=1");
    await page.addScriptTag({ content: script });
    await page.bringToFront();
    const idle = page.getByTestId("one-presence-header").locator('video[data-one-presence-artwork="connected"]');
    await expect(idle).toHaveAttribute("poster", "/one-presence/poster/compact/connected.png");
    await expect.poll(() => requested).toContain("/one-presence/poster/compact/connected.png");
    expect(await idle.evaluate((video: HTMLVideoElement) => video.readyState), "the clip is still on its way").toBeLessThan(2);
    // The poster is the clip's own frame: the hand-over to the video moves nothing.
    const difference = await page.evaluate(async () => {
      const draw = (source: CanvasImageSource) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 64;
        const context = canvas.getContext("2d", { willReadFrequently: true })!;
        context.fillStyle = "#fff"; context.fillRect(0, 0, 64, 64);
        context.drawImage(source, 0, 0, 64, 64);
        return context.getImageData(0, 0, 64, 64).data;
      };
      const poster = new Image();
      poster.src = "/one-presence/poster/compact/connected.png";
      await poster.decode();
      const video = document.createElement("video");
      video.muted = true; video.preload = "auto";
      video.src = document.querySelector('[data-one-presence-alpha="hevc"]')
        ? "/one-presence/video/alpha/idle.mov"
        : "/one-presence/video/alpha/idle.webm";
      document.body.appendChild(video);
      await new Promise(resolve => { video.onloadeddata = resolve; });
      video.currentTime = 0;
      await new Promise(resolve => { video.onseeked = resolve; setTimeout(resolve, 1500); });
      await new Promise(resolve => setTimeout(resolve, 150));
      const a = draw(poster), b = draw(video);
      video.remove();
      let total = 0;
      for (let at = 0; at < a.length; at += 4) total += (Math.abs(a[at]! - b[at]!) + Math.abs(a[at + 1]! - b[at + 1]!) + Math.abs(a[at + 2]! - b[at + 2]!)) / 3;
      return total / (a.length / 4);
    });
    expect(difference, "poster and first frame are the same picture").toBeLessThan(4);
    const older = requested.filter(path => /^\/one-presence\/(?:compact|hd)\/|-hd\.png|\/still\.webp|\.webp$/.test(path));
    expect(older, "no earlier artwork is ever requested").toEqual([]);
  });
  for (const width of [375, 1440]) {
    test(`plays milestone once for a real completion and never for a normal answer at ${width}px`, async ({ page }, info) => {
      test.setTimeout(60_000);
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.route(PRESENCE_VIDEO, servePresenceFile);
      await page.route(/^http:\/\/localhost\/one-presence\/poster\/(?:compact\/)?[a-z]+\.png$/, servePresenceFile);
      await page.route("**/api/one/feed**", route => route.fulfill({ json: { items: [], next_cursor: null, unread_count: 0 } }));
      await page.setViewportSize({ width, height: 844 });
      await page.goto("http://localhost/connections-fixture?one-profile=1");
      await page.addScriptTag({ content: script });
      await page.bringToFront();
      const header = page.getByTestId("one-presence-header").locator("[data-one-presence-state]");
      await expect.poll(async () => (await readPresence(header)).videoCount).toBe(7);
      const count = () => page.evaluate(() => (window as unknown as { __milestonePlays: number }).__milestonePlays);
      await header.evaluate(root => {
        const w = window as unknown as { __milestonePlays: number };
        w.__milestonePlays = 0;
        root.querySelector('video[data-one-presence-artwork="milestone"]')!.addEventListener("play", () => { w.__milestonePlays++; });
      });
      if (!await canPlayPresenceVideo(page)) {
        info.annotations.push({ type: "skipped-playback", description: "This browser cannot decode H.264, so the clip never plays here." });
        return;
      }
      const before = await readPresence(header);
      // 1. A normal answer: the ordinary Done pose, never the milestone.
      await page.evaluate(work => (window as any).__setOnePresenceWork(work), { ...IDLE_PRESENCE_WORK, done: true });
      await expect.poll(async () => (await readPresence(header)).shown).toBe("answering");
      await page.waitForTimeout(800);
      expect((await readPresence(header)).shown).toBe("answering");
      expect(await count()).toBe(0);
      await setPresencePose(page, "connected");
      await expect.poll(async () => (await readPresence(header)).shown).toBe("connected");
      // 2. A real completion plays the clip once, then returns to the resting pose.
      await page.evaluate(() => {
        const w = window as unknown as { __gaps: number[]; __stop: () => void };
        w.__gaps = [];
        let last = performance.now(), live = true;
        const tick = (now: number) => { if (!live) return; w.__gaps.push(now - last); last = now; requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
        w.__stop = () => { live = false; };
      });
      await setPresencePose(page, "milestone");
      await expect.poll(async () => (await readPresence(header)).shown, { timeout: 10_000 }).toBe("milestone");
      // 3. A second completion while it plays is ignored: it never stacks or restarts.
      await setPresencePose(page, "milestone");
      const playing = await readPresence(header);
      expect({ width: playing.width, height: playing.height }, "no layout shift").toEqual({ width: before.width, height: before.height });
      expect(playing.currentCount).toBe(1);
      expect(playing.layers.some(layer => layer.opacity === "1"), "never blank").toBe(true);
      await expect.poll(async () => (await readPresence(header)).shown, { timeout: 10_000 }).toBe("connected");
      await page.waitForTimeout(1500);
      expect((await readPresence(header)).shown, "idle after the clip, even while the moment is reported").toBe("connected");
      expect(await count(), "played exactly once").toBe(1);
      const gaps = await page.evaluate(() => {
        const w = window as unknown as { __gaps: number[]; __stop: () => void };
        w.__stop();
        return w.__gaps.slice(2);
      });
      const sorted = [...gaps].sort((a, b) => a - b);
      const p95 = sorted[Math.floor(sorted.length * 0.95)]!;
      expect(p95, `frame pacing stayed smooth (p95 ${p95.toFixed(1)}ms over ${gaps.length} frames)`).toBeLessThan(60);
      expect(Math.max(...gaps), "no freeze").toBeLessThan(400);
      const after = await readPresence(header);
      expect({ width: after.width, height: after.height }).toEqual({ width: before.width, height: before.height });
      expect(errors).toEqual([]);
    });
  }
  test("falls back to the answering clip when the milestone alpha clip is missing, with no error and no blank box", async ({ page }) => {
    test.setTimeout(45_000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route(PRESENCE_VIDEO, route =>
      /\/milestone\.(?:mov|webm)$/.test(route.request().url()) ? route.fulfill({ status: 404 }) : servePresenceFile(route));
    await page.route(/^http:\/\/localhost\/one-presence\/poster\/(?:compact\/)?[a-z]+\.png$/, servePresenceFile);
    await page.setViewportSize({ width: 375, height: 844 });
    await page.goto("http://localhost/connections-fixture?one-profile=1");
    await page.addScriptTag({ content: script });
    await page.bringToFront();
    const header = page.getByTestId("one-presence-header").locator("[data-one-presence-state]");
    await expect.poll(async () => (await readPresence(header)).videoCount).toBe(7);
    await setPresencePose(page, "milestone");
    await expect.poll(async () => (await readPresence(header)).shown, { timeout: 10_000 }).toBe("answering");
    const read = await readPresence(header);
    expect(read.layers.some(layer => layer.opacity === "1"), "never blank").toBe(true);
    await setPresencePose(page, "connected");
    await expect.poll(async () => (await readPresence(header)).shown).toBe("connected");
    expect(errors).toEqual([]);
  });
  test("keeps header and profile presence in sync through the broad states", async ({ page }) => {
    test.setTimeout(60_000);
    await page.route(PRESENCE_VIDEO, servePresenceFile);
    await page.route("**/api/one/feed**", route => route.fulfill({ contentType: "application/json", body: JSON.stringify({ items: [], next_cursor: null, unread_count: 0 }) }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("http://localhost/connections-fixture?one-profile=1");
    await page.addScriptTag({ content: script });
    await page.bringToFront();
    await page.getByRole("button", { name: "Open One profile", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "One", exact: true });
    await expect(panel).toBeVisible();
    const surfaces = [page.getByTestId("one-presence-header"), panel].map(host => host.locator("[data-one-presence-state]"));
    for (const pose of ["thinking", "working", "answering", "waiting", "connected"] as const) {
      await setPresencePose(page, pose);
      for (const surface of surfaces) {
        await expect(surface).toHaveAttribute("data-one-presence-state", pose);
        await expect.poll(async () => (await readPresence(surface)).shown).toBe(pose);
        expect((await readPresence(surface)).currentCount).toBe(1);
      }
    }
    // Opening: the surface reports Connecting while the resting pose sits underneath.
    await setPresencePose(page, "connecting");
    for (const surface of surfaces) {
      await expect(surface).toHaveAttribute("data-one-presence-state", "connecting");
      await expect.poll(async () => ["connected", "connecting"].includes((await readPresence(surface)).shown ?? "")).toBe(true);
    }
    await setPresencePose(page, "connected");
  });
  test("keeps reduced-motion artwork still and pauses video for app lifecycle changes", async ({ page }, info) => {
    test.setTimeout(45_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route(PRESENCE_VIDEO, servePresenceFile);
    await page.route("**/api/one/feed**", route => route.fulfill({ contentType: "application/json", body: JSON.stringify({ items: [], next_cursor: null, unread_count: 0 }) }));
    await page.goto("http://localhost/connections-fixture?one-profile=1");
    await page.addScriptTag({ content: script });
    await page.bringToFront();
    await expect.poll(() => page.evaluate(() => document.hidden)).toBe(false);
    await awaitProductFont(page);
    await page.getByRole("button", { name: "Open One profile", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "One", exact: true });
    await setPresencePose(page, "working");
    const profile = panel.locator('[data-one-presence-state="working"]');
    await expect.poll(async () => (await readPresence(profile)).shown).toBe("working");
    const playable = await canPlayPresenceVideo(page);
    if (playable) {
      await expect.poll(async () => (await readPresence(profile)).layers.find(layer => layer.pose === "working")!.paused).toBe(false);
    }
    // Reduced motion swaps to the still reference image and removes every video.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(profile.locator("video")).toHaveCount(0);
    const poster = profile.locator('[data-one-presence-layer="current"] img');
    await expect(poster).toBeVisible();
    await expect(poster).toHaveAttribute("src", "/one-presence/poster/working.png");
    await expect.poll(() => poster.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth >= image.getBoundingClientRect().width * devicePixelRatio)).toBe(true);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect.poll(async () => (await readPresence(profile)).videoCount).toBe(7);
    // Backgrounding the app pauses every layer, and foregrounding resumes the shown one.
    await page.evaluate(() => (window as any).__setOnePresenceLifecycle("background"));
    await expect.poll(async () => (await readPresence(profile)).layers.every(layer => layer.paused)).toBe(true);
    await page.evaluate(() => (window as any).__setOnePresenceLifecycle("active"));
    if (playable) {
      await expect.poll(async () => (await readPresence(profile)).layers.find(layer => layer.pose === "working")!.paused).toBe(false);
    } else {
      info.annotations.push({ type: "skipped-playback", description: "This browser cannot decode H.264, so resume is not observable." });
    }
    await page.getByRole("button", { name: "Close One profile", exact: true }).click();
    await expect(panel).toBeHidden();
    await setPresencePose(page, "connected");
    const header = page.getByTestId("one-presence-header");
    await expect(header.locator('[data-one-presence-layer="current"]')).toHaveAttribute("data-one-presence-artwork", "connected");
    await expect(header.locator("[data-one-presence-layer='current']")).toHaveCount(1);
  });
  for (const viewport of [
    { width: 320, height: 568 },
    { width: 390, height: 844 },
    { width: 768, height: 720 },
    { width: 1440, height: 900 },
  ]) {
    test(`One profile keeps its header and tabs stationary while switching at ${viewport.width}px`, async ({ page }) => {
      // HD artwork and three complete tab round trips share this scenario's budget.
      // Geometry/state expectations retain their individual deadlines.
      test.setTimeout(60_000);
      // Layout is independent of playback. Exercise supported reduced motion;
      // the dedicated native cases above verify movement, fades and lifecycle.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize(viewport);
      await page.goto("http://localhost/connections-fixture?one-profile=1&session-steps=40");
      await page.addScriptTag({ content: script });
      await page.bringToFront();
      await expect.poll(() => page.evaluate(() => document.hidden)).toBe(false);
      await awaitProductFont(page);
      const trigger = page.getByRole("button", { name: "Open One profile", exact: true });
      const headerAvatar = trigger.locator("[data-one-presence-state]");
      const headerSize = 32;
      for (const artwork of [headerAvatar, headerAvatar.locator("img"), headerAvatar.locator('[data-one-presence-layer="current"]')]) {
        // Every layer fills the owning avatar exactly, whatever its visibility.
        const bounds = await artwork.evaluate(element => {
          const { width, height } = element.getBoundingClientRect();
          return { width, height };
        });
        expect(bounds.width).toBe(headerSize);
        expect(bounds.height).toBe(headerSize);
      }
      await trigger.click();
      const panel = page.getByRole("dialog", { name: "One", exact: true });
      await expect(panel).toBeVisible();
      const run = panel.getByRole("button", { name: /Current session · 40 steps/ });
      await expect(run).toBeVisible();
      await run.click();
      await expect(panel.getByTestId("action-log-substeps-live-session")).toBeVisible();
      // Geometry is measured after the sheet's entrance motion settles.
      await expect.poll(() => panel.evaluate(element =>
        new DOMMatrix(getComputedStyle(element).transform).m41)).toBeCloseTo(0, 1);
      const avatar = panel.locator("[data-one-presence-state]");
      await expect(avatar).toBeVisible();
      // A loaded thumbnail still fails: the source must cover the actual
      // profile presentation at the device's physical pixel density.
      await expect.poll(() => avatar.locator("img").evaluate((image: HTMLImageElement) => {
        const bounds = image.getBoundingClientRect();
        return image.complete &&
          image.naturalWidth >= Math.ceil(bounds.width * devicePixelRatio) &&
          image.naturalHeight >= Math.ceil(bounds.height * devicePixelRatio);
      })).toBe(true);
      // The mascot sits in the compact header row at every width.
      expect((await avatar.boundingBox())!.width).toBe(30);
      expect((await avatar.boundingBox())!.height).toBe(30);
      const rail = panel.getByRole("tablist", { name: "One agent sections" });
      const initial = (await rail.boundingBox())!;
      const frame = (await panel.boundingBox())!;
      const expectAlignedProfileContent = async () => {
        const geometry = await panel.evaluate(element => {
          const rail = element.querySelector('[role="tablist"]')!;
          const group = element.querySelector('[data-one-profile-scroll="activity"] [data-testid="action-log-run-live-session"]')!.parentElement!;
          const railBox = rail.getBoundingClientRect();
          const groupBox = group.getBoundingClientRect();
          const frameBox = element.getBoundingClientRect();
          const scrollBox = element.querySelector('[data-one-profile-scroll="activity"]')!.getBoundingClientRect();
          const surface = rail.closest('[data-slot="tabs"]')!;
          const surfaceBox = surface.getBoundingClientRect();
          const surfaceStyle = getComputedStyle(surface);
          return {
            left: Math.abs(railBox.left - groupBox.left),
            right: Math.abs(railBox.right - groupBox.right),
            centered: Math.abs((railBox.left - frameBox.left) - (frameBox.right - railBox.right)),
            separation: scrollBox.top - rail.parentElement!.getBoundingClientRect().bottom,
            viewportEdges: Math.max(Math.abs(scrollBox.left - surfaceBox.left),
              Math.abs(scrollBox.right - surfaceBox.right), Math.abs(scrollBox.bottom - surfaceBox.bottom)),
            // One flat canvas: no second card behind the tabs and rows.
            flatCanvas: surfaceStyle.backgroundColor === 'rgba(0, 0, 0, 0)' && parseFloat(surfaceStyle.borderTopLeftRadius) === 0 &&
              surfaceStyle.overflow === 'hidden' && getComputedStyle(element).backgroundColor !== 'rgba(0, 0, 0, 0)',
            labelsFit: Array.from(rail.querySelectorAll('[role="tab"]')).every(tab => {
              const box = tab.getBoundingClientRect();
              const span = tab.querySelector('span')!;
              const label = span.getBoundingClientRect();
              return label.left >= box.left && label.right <= box.right &&
                span.scrollWidth <= span.clientWidth + 1 && tab.scrollWidth <= tab.clientWidth + 1;
            }),
          };
        });
        expect(geometry.left).toBeLessThanOrEqual(1);
        expect(geometry.right).toBeLessThanOrEqual(1);
        expect(geometry.centered).toBeLessThanOrEqual(1);
        expect(geometry.separation).toBeCloseTo(0, 1);
        expect(geometry.viewportEdges).toBeLessThanOrEqual(1);
        expect(geometry.flatCanvas).toBe(true);
        expect(geometry.labelsFit).toBe(true);
      };
      await expectAlignedProfileContent();
      // The rows scroll under stationary tabs, including at a middle position.
      await panel.locator('[data-one-profile-scroll="activity"]').evaluate(element => { element.scrollTop = 137; });
      await expectAlignedProfileContent();
      expect((await rail.boundingBox())!.y).toBeCloseTo(initial.y, 1);
      await page.screenshot({ path: test.info().outputPath("one-profile-mid-scroll.png") });
      const activityScroll = panel.locator('[data-one-profile-scroll="activity"]');
      const scroll = await activityScroll.evaluate(element => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
      });
      expect(scroll).toBeGreaterThan(80);
      expect((await rail.boundingBox())!.y).toBeCloseTo(initial.y, 1);
      await expectAlignedProfileContent();
      for (let i = 0; i < 3; i += 1) {
        if (i === 2) await page.evaluate(() => document.documentElement.classList.add("dark"));
        await panel.getByRole("tab", { name: "Tasks", exact: true }).click();
        await expect(panel.getByRole("tabpanel", { name: "Tasks", exact: true })).toBeVisible();
        expect((await rail.boundingBox())!.y).toBeCloseTo(initial.y, 1);
        expect(await panel.locator('[data-one-profile-scroll="todo"]').evaluate(element => element.scrollTop)).toBe(0);
        await panel.getByRole("tab", { name: "Approvals", exact: true }).click();
        await expect(panel.getByTestId("one-approvals-workspace")).toBeVisible();
        expect((await rail.boundingBox())!.y).toBeCloseTo(initial.y, 1);
        // The fixture's vault is locked. Live Mirror must say so and must not
        // expose an unlocked Memory link.
        await expect(panel.getByTestId("live-mirror-status")).toContainText("Memory locked");
        await panel.getByRole("tab", { name: "Activity", exact: true }).click();
        await expect(run).toBeVisible();
        expect((await rail.boundingBox())!.y).toBeCloseTo(initial.y, 1);
        // Each tab keeps its own place.
        expect(await activityScroll.evaluate(element => element.scrollTop)).toBeCloseTo(scroll, 0);
        await expect.poll(async () => Math.round((await activityScroll.boundingBox())!.x - (await panel.boundingBox())!.x)).toBeLessThanOrEqual(1);
        await expectAlignedProfileContent();
      }
      // Full width on a phone, the shared 460px side pane above that; always
      // against the right edge.
      expect(frame.width).toBeCloseTo(Math.min(viewport.width, 460), 0);
      expect(frame.x + frame.width).toBeCloseTo(viewport.width, 0);
      expect(frame.y + frame.height).toBeLessThanOrEqual(viewport.height);
      expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.screenshot({ path: test.info().outputPath("one-profile-atd.png") });
    });
  }
});

// Reset is one destructive red (the head takes the row's ink), and the
// account pane's legacy 24-unit stroke overrides must not distort
// Phosphor's filled 256-unit reset glyph. Mount the real row and pane styles.
test("Reset icon is one destructive red and keeps native geometry in the account pane", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("http://localhost/connections-fixture?reset-icon=1");
  await page.addScriptTag({ content: script });
  await awaitProductFont(page);
  const row = page.getByRole("button", { name: /Reset account/ });
  const icon = row.locator('[data-slot="settings-row-icon"] svg');
  for (const theme of ["light", "dark"]) {
    await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), theme === "dark");
    await expect(icon).toBeVisible();
    const geometry = await icon.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { width: bounds.width, height: bounds.height, stroke: style.stroke,
        fill: style.fill,
        viewBox: element.getAttribute("viewBox") };
    });
    expect(geometry.viewBox).toBe("0 0 256 256");
    // The account pane draws capability glyphs at the /one list-row size.
    expect(geometry.width).toBe(28);
    expect(geometry.height).toBe(28);
    expect(geometry.stroke).toBe("none");
    expect(geometry.fill).not.toBe("none");
    const pixels = await icon.evaluate(async element => {
      const svg = element as SVGSVGElement;
      const copy = svg.cloneNode(true) as SVGSVGElement;
      copy.setAttribute("width", "256");
      copy.setAttribute("height", "256");
      copy.style.color = getComputedStyle(svg).color;
      const paintedNodes = svg.querySelectorAll("[fill]");
      // Standalone SVG images cannot inherit the page's theme variables.
      copy.querySelectorAll("[fill]").forEach((node, index) => {
        const fill = getComputedStyle(paintedNodes[index]).fill;
        if (!fill.startsWith("url(")) node.setAttribute("fill", fill);
      });
      const image = new Image();
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 256;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const sample = (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data);
      const color = (value: string) => {
        context.fillStyle = value;
        context.fillRect(0, 0, 1, 1);
        return sample(0, 0);
      };
      return {
        verticalHead: sample(24, 64), horizontalHead: sample(60, 104),
        diagonal: sample(48, 84), arc: sample(216, 128), bottom: sample(128, 216),
        ink: color(getComputedStyle(svg).color),
      };
    });
    for (const sample of [pixels.verticalHead, pixels.horizontalHead, pixels.diagonal, pixels.arc, pixels.bottom]) {
      expect(sample).toEqual(pixels.ink);
    }
    const [red, green, blue] = pixels.ink;
    expect(red).toBeGreaterThan(180);
    expect(Math.max(green, blue)).toBeLessThan(red - 80);
    await expect(row.getByText("Clears saved details")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`reset-icon-${theme}.png`) });
  }
});

for (const width of [320, 390])
  test(`History preserves full long titles at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const title = "Plan the next family holiday and discuss every booking " + "LongReservationReference".repeat(5);
    await page.evaluate(value => (window as unknown as { __seedChatHistory: (title: string) => void }).__seedChatHistory(value), title);
    await page.getByRole("button", { name: "Open drawer", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Agent chat history", exact: true });
    await expect(drawer).toBeVisible();
    // Range and element bounds must be sampled after the pane's entrance motion.
    await expect.poll(() => drawer.evaluate(element =>
      new DOMMatrix(getComputedStyle(element).transform).m41)).toBeCloseTo(0, 1);
    const row = page.locator('[data-agent-history-row][data-state="active"]');
    const label = row.locator("[data-agent-history-row-title]");
    await expect(label).toHaveText(title);
    const geometry = await label.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(element);
      return { lines: [...range.getClientRects()].map(rect => ({ x: rect.x, right: rect.right, y: rect.y })),
        x: bounds.x, right: bounds.right, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth };
    });
    expect(new Set(geometry.lines.map(line => Math.round(line.y))).size).toBeGreaterThan(1);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
    for (const line of geometry.lines) {
      expect(line.x).toBeGreaterThanOrEqual(geometry.x - 1);
      expect(line.right).toBeLessThanOrEqual(geometry.right + 1);
    }
    const actions = row.getByRole("button", { name: `Open actions for ${title}` });
    const box = (await actions.boundingBox())!;
    expect(box.width + 0.0001).toBeGreaterThanOrEqual(44);
    expect(box.height + 0.0001).toBeGreaterThanOrEqual(44);
    expect(geometry.right).toBeLessThanOrEqual(box.x + 1);
    const age = (await row.locator("time").boundingBox())!;
    expect(geometry.right).toBeLessThanOrEqual(age.x + 1);
    await row.getByTitle(title, { exact: true }).click();
    expect(await page.evaluate(() => (window as unknown as { __chatHistorySelections: string[] }).__chatHistorySelections)).toEqual(["history-one"]);
  });

for (const dark of [false, true])
  test(`Reduced-transparency History keeps the theme canvas in ${dark ? "dark" : "light"}`, async ({ page }) => {
    await page.evaluate(() => (window as unknown as { __seedChatHistory: () => void }).__seedChatHistory());
    const activated = await page.evaluate(enabled => {
      document.documentElement.classList.toggle("dark", enabled);
      let matched = 0;
      const visit = (rules: CSSRuleList) => {
        for (const rule of rules) {
          if (rule instanceof CSSMediaRule && rule.conditionText.includes("prefers-reduced-transparency")) {
            rule.media.mediaText = "all"; matched++;
          }
          if ("cssRules" in rule) visit((rule as CSSGroupingRule).cssRules);
        }
      };
      for (const sheet of document.styleSheets) visit(sheet.cssRules);
      return matched;
    }, dark);
    expect(activated).toBeGreaterThan(0);
    await page.waitForFunction(() => [document.documentElement, document.body]
      .every(element => element.getAnimations().every(animation => animation.playState !== "running")));
    const before = await page.evaluate(() => [getComputedStyle(document.documentElement).backgroundColor, getComputedStyle(document.body).backgroundColor]);
    await page.getByRole("button", { name: "Open drawer", exact: true }).click();
    const chats = page.getByRole("dialog", { name: "Agent chat history", exact: true });
    const reference = await profileFrame(page);
    expect(reference.material.background).toBe(reference.canvas);
    await expect(chats).toHaveCSS("background-color", reference.canvas);
    await expect(chats).toHaveCSS("backdrop-filter", "none");
    await chats.getByRole("button", { name: "Open actions for Weekly planning" }).click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    const solidCard = await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.backgroundColor = "var(--app-card-surface-default-solid)";
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    await expect(menu).toHaveCSS("background-color", solidCard);
    await expect(menu).toHaveCSS("backdrop-filter", "none");
    await page.keyboard.press("Escape");
    await expect(menu).not.toBeVisible();
    await page.getByRole("button", { name: "Close chat history", exact: true }).click();
    await expect(chats).not.toBeVisible();
    expect(await page.evaluate(() => [getComputedStyle(document.documentElement).backgroundColor, getComputedStyle(document.body).backgroundColor])).toEqual(before);
  });

for (const width of [320, 390, 1440]) test(`Drive data packets list and page without overflow at ${width}px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("http://localhost/connections-fixture?data-packets=1");
  await openLegacySharedConnectors(page);
  await page.addScriptTag({ content: script });
  await page.getByRole("button", { name: "Open drawer", exact: true }).click();
  await expect(page.getByLabel("Open Connectors", { exact: true })).toBeFocused();
  await page.getByLabel("Open Connectors", { exact: true }).click();
  await page.getByRole("button", { name: /^Google Drive\b/ }).click();
  const packets = page.getByRole("region", { name: "Data packets", exact: true });
  await expect(packets.getByRole("heading", { name: "Data packets", exact: true })).toBeVisible();
  for (const name of ["Financial Assets", "Insurance", "Non-Financial Records", "Personal Documents"]) {
    const folder = packets.getByRole("button", { name: `Open ${name}`, exact: true });
    await expect(folder).toBeVisible();
    expect((await folder.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  const trust = page.getByRole("region", { name: "Trusted documents", exact: true });
  expect((await packets.boundingBox())!.y).toBeGreaterThanOrEqual((await trust.boundingBox())!.y + (await trust.boundingBox())!.height);
  await testInfo.attach(`Data packets ${width}px`, { body: await page.screenshot(), contentType: "image/png" });
  await packets.getByRole("button", { name: "Open Financial Assets", exact: true }).click();
  await expect(packets.getByText("51 indexed files", { exact: true })).toBeVisible();
  await packets.getByRole("button", { name: "Load more files", exact: true }).click();
  await expect(packets.getByText(/^Synthetic statement 51 —/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await packets.getByRole("button", { name: "Back to data packets", exact: true }).click();
  await packets.getByRole("button", { name: "Open Insurance", exact: true }).click();
  await expect(packets.getByText("No indexed files in this folder yet.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back to data packets", exact: true }).first().click();
  await expect(packets.getByRole("heading", { name: "Insurance", exact: true })).toHaveCount(0);
});
