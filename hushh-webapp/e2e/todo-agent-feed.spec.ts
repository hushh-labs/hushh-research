import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

for (const width of [393, 1280]) {
  test(`task source permissions persist and removal survives reopening at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    await page.route("http://localhost/todo-fixture", route => route.fulfill({ contentType: "text/html",
      body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>` }));
    await page.goto("http://localhost/todo-fixture");
    await page.addScriptTag({ content: script });
    await page.getByRole("button", { name: "Task sources", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("region", { name: "One task suggestions" })).toHaveCount(0);
    const access = dialog.getByRole("switch", { name: "Access", exact: true });
    const task = page.getByRole("button", { name: "Review Alex's connection request", exact: true });
    await expect(access).toBeChecked();
    await access.click();
    await expect(access).not.toBeChecked();
    await expect(page.locator("body")).toHaveAttribute("data-todo-saves", "1");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Reopen list" }).click();
    await expect(page.locator("[data-todo-empty-state]")).toBeVisible();
    await expect(task).toHaveCount(0);
    await page.getByRole("button", { name: "Task sources", exact: true }).click();
    await expect(access).not.toBeChecked();
    await access.click();
    await expect(access).toBeChecked();
    await expect(page.locator("body")).toHaveAttribute("data-todo-saves", "2");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Toggle save failure" }).click();
    await page.getByRole("button", { name: "Task sources", exact: true }).click();
    await access.click();
    await expect(dialog.getByRole("status")).toContainText(/save/i);
    await expect(access).toBeChecked();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Toggle save failure" }).click();
    await task.click();
    const detail = page.getByRole("region", { name: "Task details" });
    await expect(detail).toBeVisible();
    const complete = detail.getByRole("button", { name: "Mark as completed", exact: true });
    const remove = detail.getByRole("button", { name: "Remove task", exact: true });
    await complete.click();
    await expect(detail).toHaveCount(0);
    await page.getByRole("button", { name: /^Done\b/ }).click();
    await task.click();
    await expect(detail.getByRole("status")).toHaveText("Completed");
    await detail.getByRole("button", { name: "Mark as not completed", exact: true }).click();
    await expect(detail.getByRole("status")).toHaveText("To do");
    await remove.click();
    await expect(page.getByRole("alert")).toHaveText("Item deleted.");
    await expect(detail).toHaveCount(0);
    await page.getByRole("button", { name: "Reopen list" }).click();
    await expect(page.locator("[data-todo-empty-state]")).toBeVisible();
    await expect(task).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

// Production TodoListPage + persistence adapter. Only session/provider/storage
// boundaries are isolated; no real owner, Calendar or Gmail records are changed.
let script: string;
let css: string;
let fixtureDir: string | undefined;
test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "todo-agent-flow-"));
  fixtureDir = outDir;
  const boundary = path.join(
    root,
    "e2e/fixtures/todo-agent-feed-boundaries.tsx",
  );
  const overrides: Record<string, string> = {
    "hooks/use-auth.ts": "useAuth",
    "lib/firebase/config.ts": "app,auth,getRecaptchaVerifier,prepareRecaptchaVerifier,resetRecaptcha",
    "lib/services/auth-service.ts": "AuthService",
    "lib/services/feed-service.ts": "FeedService",
    "lib/agent/use-one-display-name.ts": "useOneDisplayName",
    "lib/cache/use-stale-resource.ts": "useStaleResource",
    "lib/feed/use-feed-live-refresh.ts": "useFeedLiveRefresh",
    "components/profile/live-mirror-preview.tsx": "LiveMirrorPreview",
    "components/app-ui/native-feature-page.tsx": "NativeFeaturePage",
    "lib/vault/vault-context.tsx": "useVault",
    "lib/feed/use-agent-deployment-follow.ts": "useAgentDeploymentFollow",
    "lib/feed/use-proactive-agent-wake.ts": "useProactiveAgentWake,hasRecentAwakeVerdict",
    "lib/feed/use-feed-actionables.ts": "useFeedActionables",
    "lib/feed/use-feed-briefing.ts": "useFeedBriefing",
    "lib/calendar/use-calendar-connection-status.ts":
      "useCalendarConnectionStatus",
    "lib/profile/gmail-connector-store.ts": "useGmailConnectorStatus",
    "lib/profile/gmail-receipts-cache.ts":
      "getCachedGmailReceipts,cachedGmailReceiptDisplayItems,clearCachedGmailReceipts",
    "lib/services/todo-capability-sources.ts": "readTodoCapabilities",
    "lib/services/todo-suggestion-service.ts":
      "todoSuggestionsAvailable,suggestTodoTasks",
    "lib/calendar/use-calendar-upcoming-events.ts": "useCalendarUpcomingEvents",
    "lib/services/personal-knowledge-model-service.ts":
      "PersonalKnowledgeModelService,OPENAI_RUNTIME_CREDENTIAL_REF,GEMINI_RUNTIME_CREDENTIAL_REF,GEMINI_RUNTIME_TRANSPORT_REF,GEMINI_VERTEX_LOCATION_REF,GEMINI_VERTEX_PROJECT_REF,RUNTIME_CREDENTIAL_MODE_REF",
    "lib/services/pkm-write-coordinator.ts": "PkmWriteCoordinator,PkmWriteReviewConflict",
    "components/app-ui/app-page-shell.tsx":
      "AppPageShell,AppPageHeaderRegion,AppPageContentRegion",
  };
  await build({
    configFile: false,
    logLevel: "error",
    oxc: { jsx: { runtime: "automatic" } },
    resolve: { alias: [{ find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root }] },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env": "{}",
    },
    plugins: [
      {
        name: "todo-provider-boundaries",
        enforce: "pre",
        load(id) {
          const clean = id.split("?")[0];
          const relative = path.relative(root, clean).split(path.sep).join("/");
          if (relative === "packages/morphy/src/ui/morphy.tsx")
            return `export {morphyToast} from ${JSON.stringify(boundary)};
              export {Button} from "./button"; export {Card} from "./card";`;
          if (overrides[relative])
            return `export {${overrides[relative]}} from ${JSON.stringify(boundary)};`;
          if (clean.endsWith("/node_modules/next/navigation.js")) return `export {useSearchParams,usePathname,useRouter} from ${JSON.stringify(boundary)};`;
          if (clean.endsWith("/node_modules/next/link.js"))
            return `export {default} from ${JSON.stringify(boundary)};`;
        },
        transform(source, id) {
          if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id))
            for (const token of scanner.scanFiles([
              { content: source, extension: "tsx" },
            ]))
              candidates.add(token);
        },
      },
    ],
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/todo-agent-feed.tsx"),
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
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle() + fs.readdirSync(outDir).filter(file => file.endsWith(".css")).map(file => fs.readFileSync(path.join(outDir, file), "utf8")).join("\n");
});

test.afterAll(() => {
  if (!fixtureDir) return;
  const target = fs.realpathSync(fixtureDir);
  if (path.dirname(target) !== fs.realpathSync(os.tmpdir()) || !path.basename(target).startsWith("todo-agent-flow-")) {
    throw new Error("Unexpected To-do fixture cleanup path");
  }
  fs.rmSync(target, { recursive: true, force: true });
  fixtureDir = undefined;
});

for (const [width, dark] of [
  [320, false],
  [393, true],
  [1280, false],
] as const) {
  test(`agent task lifecycle and recovery at ${width}px${dark ? " dark" : ""}`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    await page.route("http://localhost/todo-fixture", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html class="${dark ? "dark" : ""}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
      }),
    );
    await page.goto("http://localhost/todo-fixture");
    await page.addScriptTag({ content: script });
    await page.waitForTimeout(100);
    expect(errors, "To-do fixture must mount without a browser exception").toEqual([]);
    const heading = page.getByRole("heading", {
      name: "Your tasks",
      exact: true,
    });
    try {
      await expect(heading).toBeVisible();
    } catch (error) {
      expect(errors, "To-do fixture initialization errors").toEqual([]);
      throw error;
    }
    const title = "Review Alex's connection request";
    const checkbox = page.getByRole("checkbox", {
      name: `Mark ${title} as completed`,
    });
    await expect(checkbox).toBeVisible();
    const remove = page.getByRole("button", { name: `Delete ${title}`, exact: true });
    const [box, removeBox] = [(await checkbox.boundingBox())!, (await remove.boundingBox())!];
    for (const target of [box, removeBox]) {
      expect(target.width).toBeGreaterThanOrEqual(44);
      expect(target.height).toBeGreaterThanOrEqual(44);
    }
    // Deleting must never sit under the edge of completing.
    expect(removeBox.x).toBeGreaterThanOrEqual(box.x + box.width);
    await page.getByRole("button", { name: "Toggle save failure" }).click();
    await checkbox.click();
    await expect(page.getByRole("alert")).toContainText("couldn’t be updated");
    await expect(checkbox).toBeVisible();
    await page.getByRole("button", { name: "Toggle save failure" }).click();
    await checkbox.click();
    await expect(page.getByRole("alert")).toHaveText("Item completed.");
    await page.getByRole("button", { name: "Reopen list" }).click();
    await expect(checkbox).toHaveCount(0);
    await page.getByRole("button", { name: /^Done\b/ }).click();
    await page
      .getByRole("checkbox", { name: `Mark ${title} as not completed` })
      .click();
    await expect(checkbox).toBeVisible();
    await expect(page.getByRole("alert")).toHaveText("Item restored.");
    await page.getByRole("button", { name: "Toggle lock" }).click();
    await expect(checkbox).toHaveCount(0);
    await page.getByRole("button", { name: "Toggle lock" }).click();
    await expect(checkbox).toBeVisible();
    await page
      .getByRole("button", { name: "Simulate refresh failure" })
      .click();
    await expect(checkbox).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Some agent tasks" })).toHaveText(
      "Some agent tasks couldn’t refresh. Your other items are still here.",
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath("tasks-refresh-error.png"),
      animations: "disabled",
    });
    await page.getByRole("button", { name: "Retry agent tasks" }).click();
    await expect(
      page.getByRole("button", { name: "Retry agent tasks" }),
    ).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath("tasks.png"),
      animations: "disabled",
    });
    await page.getByRole("link", { name: `Open ${title}` }).click();
    await expect(
      page.getByRole("region", { name: "Agent workspace" }),
    ).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test.describe("Calendar and email task list", () => {
  test.use({ timezoneId: "Asia/Kolkata" });
  test("shows source/requester context and local meeting time without the source panel", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.setViewportSize({ width: 393, height: 900 });
    await page.route("http://localhost/todo-fixture", route => route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
    }));
    await page.goto("http://localhost/todo-fixture");
    await page.addScriptTag({ content: script });
    await page.getByRole("button", { name: "Open agent Todo" }).click();
    await page.getByRole("button", { name: "Load Calendar and email" }).click();
    const preview = page.locator('[data-profile-type-scale="todo"]');
    await expect(preview.getByRole("button", { name: "Planning meeting", exact: true })).toBeVisible();
    await expect(preview.getByRole("heading", { name: "Any time", exact: true })).toBeVisible();
    await expect(preview.getByRole("heading", { name: /Jan 2/ })).toBeVisible();
    await expect(preview.getByText(/5:00\s*AM/)).toBeVisible();
    await expect(preview.getByRole("button", { name: "Connect Google Drive — Request from Saru", exact: true })).toBeVisible();
    await expect(preview.getByRole("button", { name: "Reply to Saru: Meeting details", exact: true })).toBeVisible();
    await expect(preview.getByRole("button", { name: "Task sources", exact: true })).toBeVisible();
    await expect(preview.getByRole("button", { name: "Suggest tasks", exact: true })).toHaveCount(0);
    await expect(preview.getByText("Some tasks could not refresh.", { exact: true })).toHaveCount(0);
    await preview.getByRole("checkbox", { name: "Mark Reply to Saru: Meeting details as completed", exact: true }).click();
    await expect(preview.getByRole("button", { name: "Reply to Saru: Meeting details", exact: true })).toHaveCount(0);
    await expect(preview).toHaveAttribute("aria-busy", "false");
    await page.getByRole("button", { name: "Toggle lock" }).click();
    await expect(preview.getByText("Unlock your vault to view your to-do list.")).toBeVisible();
    await page.getByRole("button", { name: "Toggle lock" }).click();
    await expect(preview.getByRole("button", { name: "Planning meeting", exact: true })).toBeVisible();
    await expect(preview.getByRole("button", { name: "Reply to Saru: Meeting details", exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("todo-clean-calendar-email.png") });
  });
});


for (const width of [320, 390]) {
  test(`source save rollback explains the failure and keeps the selected permission at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.route("http://localhost/todo-fixture?profile=1&failSave=1", route => route.fulfill({
      contentType: "text/html", body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
    }));
    await page.goto("http://localhost/todo-fixture?profile=1&failSave=1");
    await page.addScriptTag({ content: script });
    await page.getByRole("tab", { name: "Tasks", exact: true }).click();
    await page.getByRole("button", { name: "Task sources", exact: true }).click();
    const sources = page.getByRole("dialog", { name: "Task sources", exact: true });
    const messages = sources.getByRole("switch", { name: "Messages", exact: true });
    await messages.click();
    const failure = sources.getByRole("alert");
    await expect(failure).toContainText(/save/i);
    await expect(messages).toBeChecked();
    await sources.getByRole("button", { name: "Done", exact: true }).click();
    await expect(sources).toHaveCount(0);
  });
}

for (const [width, height] of [[320, 568], [390, 844], [1440, 900]] as const) {
  test(`profile Tasks preserves source selection and task removal at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width, height });
    await page.route("http://localhost/todo-fixture?profile=1", route => route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
    }));
    await page.goto("http://localhost/todo-fixture?profile=1");
    await page.addScriptTag({ content: script });
    const tasks = page.getByRole("tab", { name: "Tasks", exact: true });
    await tasks.click();
    const heading = page.getByRole("heading", { name: "Your tasks", exact: true });
    await expect(heading).toBeVisible();
    await page.getByRole("button", { name: "Task sources", exact: true }).click();
    const sources = page.getByRole("dialog", { name: "Task sources", exact: true });
    await sources.getByRole("switch", { name: "Messages", exact: true }).click();
    await expect(sources.getByRole("switch", { name: "Messages", exact: true })).not.toBeChecked();
    await expect(sources.getByRole("button", { name: "Done", exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(sources).toHaveCount(0);
    await expect(heading).toBeVisible();
    await page.getByRole("button", { name: "Demo with Ankit", exact: true }).click();
    const detail = page.getByRole("region", { name: "Task details" });
    await expect(detail).toBeVisible();
    const complete = detail.getByRole("button", { name: "Mark as completed", exact: true });
    const remove = detail.getByRole("button", { name: "Remove task", exact: true });
    await complete.click();
    await expect(detail).toHaveCount(0);
    await page.getByText("Completed (1)", { exact: true }).click();
    await page.getByRole("button", { name: "Demo with Ankit", exact: true }).click();
    await detail.getByRole("button", { name: "Mark as not completed", exact: true }).click();
    await expect(detail.getByRole("status")).toHaveText("To do");
    await remove.click();
    await expect(detail).toHaveCount(0);
    await expect(heading).toBeVisible();
    await expect(page.getByRole("button", { name: "Demo with Ankit", exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"]) {
    test(`Reviewing approvals exposes both decisions without acting at ${width}px ${theme}`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const url = "http://localhost/todo-fixture?profile=1&approvals=1";
      await page.route(url, route => route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html class="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
      }));
      await page.goto(url);
      await page.addScriptTag({ content: script });
      await page.getByRole("tab", { name: "Approvals" }).click();
      const rows = page.getByTestId(/^one-approval-row-/);
      await expect(rows).toHaveCount(2);
      for (const row of await rows.all()) {
        const trigger = row.getByRole("button", { name: /Share/ });
        const allow = row.getByRole("button", { name: "Allow", exact: true });
        const deny = row.getByRole("button", { name: "Deny", exact: true });
        await expect(allow).toBeHidden();
        await trigger.click();
        await expect(trigger).toHaveAttribute("aria-expanded", "true");
        // Check both actions can be reached without granting or denying access.
        await allow.click({ trial: true });
        await deny.click({ trial: true });
        await trigger.click();
        await expect(trigger).toHaveAttribute("aria-expanded", "false");
        await expect(allow).toBeHidden();
        await expect(deny).toBeHidden();
      }
      expect(errors).toEqual([]);
    });
  }
}
