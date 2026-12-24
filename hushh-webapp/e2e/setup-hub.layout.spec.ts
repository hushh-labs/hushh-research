import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { awaitProductFont, productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

let css: string;
let scripts: Map<string, string>;

test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-hub-"));
  let moduleCss = "";
  try {
    await build({
      configFile: false,
      logLevel: "error",
      plugins: [
        {
          name: "fixture-css-candidates",
          transform(source, id) {
            if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id)) {
              for (const candidate of scanner.scanFiles([{ content: source, extension: "tsx" }])) {
                candidates.add(candidate);
              }
            }
          },
        },
      ],
      oxc: { jsx: { runtime: "automatic", development: false } },
      resolve: {
        alias: [
          ...[
            "@/components/account/use-marketing-preference",
            "@/components/onboarding/initial-contacts-bridge",
            "@/lib/services/initial-contacts-onboarding-service",
            "@/lib/services/personal-knowledge-model-service",
            "@/lib/one/ai-selection-vault",
            "@/components/onboarding/setup/local-first-vault-sequence",
            "@/lib/services/onboarding-buffer-migration-service",
            "@/lib/feed/personal-agent-readiness",
            "@/lib/services/account-identity-service",
            "@/lib/services/api-service",
            "@/lib/onboarding/use-capability-setup-states",
            "@/components/dashboard/one-agent-presence",
            "@/components/profile/public-profile-discovery-card",
            "next/navigation",
            "next/image",
            "next/link",
            "@/lib/firebase/auth-context",
            "@/lib/vault/vault-context",
            "@/components/vault/vault-unlock-dialog",
            "@/components/app-ui/native-test-beacon",
            "@/lib/services/pre-vault-user-state-service",
            "@/lib/services/cache-service",
            "@/lib/services/one-setup-exit-service",
            "@/lib/services/pre-vault-sensitive-draft-service",
            "@/lib/services/finance-setup-draft-service",
            "@/lib/services/post-unlock-sync-service",
            "@/lib/connections/gemini-runtime-configuration",
            "@/lib/agent/one-conversation-session",
            "@/lib/finance/actions/voice-surface-metadata",
            "@/lib/agent/local-onboarding-actions",
            "@/lib/agent/chat-memory-owner",
            "@/lib/agent/one-name-preference-writer",
            "@/lib/agent/owner-style-settings-writer",
            "@/lib/pkm/agent-core-markdown-files",
            "@/lib/agent/agent-pkm-memory",
          ].map((find) => ({
            find,
            replacement: path.join(root, "e2e/fixtures/setup-hub-boundaries.tsx"),
          })),
          { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" },
          { find: "@", replacement: root },
        ],
      },
      define: {
        "process.env.NODE_ENV": JSON.stringify("production"),
        "process.env.NEXT_PUBLIC_FIREBASE_API_KEY": JSON.stringify("layout-fixture-only"),
        "process.env": "{}",
      },
      build: {
        outDir,
        emptyOutDir: false,
        rolldownOptions: { output: { codeSplitting: false } },
        lib: {
          entry: path.join(root, "e2e/fixtures/setup-hub.tsx"),
          name: "Fixture",
          formats: ["es"],
          fileName: () => "fixture.js",
        },
      },
    });
    scripts = new Map(
      fs
        .readdirSync(outDir)
        .filter((name) => name.endsWith(".js"))
        .map((name) => [name, fs.readFileSync(path.join(outDir, name), "utf8")]),
    );
    moduleCss = fs
      .readdirSync(outDir)
      .filter((name) => name.endsWith(".css"))
      .map((name) => fs.readFileSync(path.join(outDir, name), "utf8"))
      .join("\n");
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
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
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle() + moduleCss;
});

const origin = "http://localhost/setup-hub-fixture";

async function startFixture(page: Page) {
  await page.addScriptTag({ type: "module", url: `${origin}/fixture.js` });
  await awaitProductFont(page);
}

async function openFixture(page: Page, theme: "light" | "dark", query = "") {
  await page.route("**/*", (route) => route.abort());
  await page.route(`${origin}/${query}`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<html class="${theme === "dark" ? "dark" : ""}"><head><base href="${origin}/"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body class="bg-background text-foreground"><div id="root"></div></body></html>`,
    }),
  );
  await page.route(`${origin}/**/*.js`, async (route) => {
    const file = new URL(route.request().url()).pathname.split("/").at(-1) ?? "";
    const body = scripts.get(file);
    await route.fulfill(
      body === undefined ? { status: 404 } : { contentType: "text/javascript", body },
    );
  });
  await page.goto(`${origin}/${query}`);
  await startFixture(page);
}

const proofDir = process.env.ONBOARDING_PROOF_DIR || "";
if (proofDir) {
  fs.mkdirSync(proofDir, { recursive: true });
}

for (const { width, height, label } of [
  { width: 390, height: 844, label: "mobile-390" },
  { width: 1280, height: 860, label: "desktop-1280" },
]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Value-first A2UI onboarding 3 steps ${label} ${theme}`, async ({ page }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(msg.text());
      });

      await page.setViewportSize({ width, height });
      await openFixture(page, theme);

      const saveShot = async (stepName: string) => {
        const fileName = `${stepName}-${label}-${theme}.png`;
        await page.screenshot({ path: testInfo.outputPath(fileName) });
        if (proofDir) {
          await page.screenshot({ path: path.join(proofDir, fileName) });
        }
      };

      // Step 1 — Name Your Agent (0ms frame-1 render, zero AI/hosting interrogation)
      const heading = page.getByRole("heading", { name: "Set up One", exact: true });
      await expect(heading).toBeVisible();
      await expect(page.getByText("Name your agent")).toBeVisible();
      await expect(page.getByText(/Choose your AI/i)).toHaveCount(0);
      await expect(page.getByText(/Choose where Agent One works/i)).toHaveCount(0);
      await expect(page.locator("select")).toHaveCount(0);
      await expect(page.getByText(/hosting/i)).toHaveCount(0);
      // Verify shared start line between PageHeader and conversational A2UI card
      const headingBox = (await heading.boundingBox())!;
      const cardBox = (await page.locator('[data-a2ui-capability="neutral"]').first().boundingBox())!;
      expect(Math.abs(headingBox.x - cardBox.x)).toBeLessThanOrEqual(4);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await saveShot("step1-name");

      // Advance to Step 2: what One can do, with real connections
      await page.getByPlaceholder("e.g. Jarvis").fill("Jarvis");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.getByText("What I can help with")).toBeVisible();
      for (const connectorId of ["gmail", "calendar", "finance", "contacts"]) {
        const connect = page.locator(`[data-a2ui-intent="onboarding.connect:${connectorId}"]`);
        await expect(connect).toBeVisible();
        // The action stays on the trailing edge, level with its own words.
        const row = connect.locator('xpath=ancestor::*[@data-slot="a2ui-section-stack"][1]');
        const [connectBox, rowBox] = [(await connect.boundingBox())!, (await row.boundingBox())!];
        expect(Math.abs(connectBox.x + connectBox.width - (rowBox.x + rowBox.width))).toBeLessThanOrEqual(1);
        expect(rowBox.height).toBeLessThanOrEqual(90);
      }
      await expect(page.locator("select")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await saveShot("step2-connect");

      // A full-page sign-in redirect reloads the document: same step after it.
      await page.reload();
      await startFixture(page);
      await expect(page.getByText("What I can help with")).toBeVisible();
      await expect(page.getByText("You can call me Jarvis.")).toBeVisible();

      // Advance to Step 3: conversation style, then finish
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.getByText("Conversation style")).toBeVisible();
      for (const style of ["Warm and balanced", "Direct and concise", "Deep and thorough", "Custom style"]) {
        await expect(page.getByRole("radio", { name: style })).toBeVisible();
      }
      await expect(page.getByTestId("one-setup-hosting-settings-link")).toBeVisible();
      // Verify 50/50 paired action footer geometry
      const pairBoxes = await page.locator('[data-slot="a2ui-action-row"][data-symmetric-pair="true"] button').evaluateAll(
        (buttons) => buttons.map((b) => b.getBoundingClientRect()),
      );
      expect(pairBoxes).toHaveLength(2);
      expect(Math.abs(pairBoxes[0]!.width - pairBoxes[1]!.width)).toBeLessThanOrEqual(2);
      expect(Math.abs(pairBoxes[0]!.height - pairBoxes[1]!.height)).toBeLessThanOrEqual(1);

      const finish = page.getByTestId("one-setup-master-ack");
      await expect(finish).toBeEnabled();
      await expect(page.locator('select:not([aria-hidden="true"])')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await saveShot("step3-style");

      // Clicking Finish setup opens the mandatory Vault Lock dialog
      await finish.click();
      await expect(page.getByRole("dialog")).toBeVisible();
      expect(errors).toEqual([]);
    });

    test(`Hosting sample request ${label} ${theme}`, async ({ page }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(msg.text());
      });
      await page.setViewportSize({ width, height });
      await openFixture(page, theme, "?sample-request");
      const card = page.getByTestId("pchp-live-knock-card");
      const shot = async (state: string) => {
        const fileName = `sample-request-${state}-${label}-${theme}.png`;
        await page.screenshot({ path: path.join(proofDir || testInfo.outputDir, fileName) });
      };
      const fits = async () => {
        for (const button of await card.getByRole("button").all()) {
          expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        }
        expect(
          await card.evaluate((node) =>
            [...node.querySelectorAll("*")].every((el) => el.scrollWidth <= el.clientWidth + 1 || getComputedStyle(el).display === "inline"),
          ),
        ).toBe(true);
      };

      await fits();
      await shot("pending");
      await page.getByTestId("pchp-preview-approve").click();
      await expect(card.getByText("The hotel can see both details.")).toBeVisible();
      await fits();
      await shot("approved");
      await page.getByTestId("pchp-preview-receipt").click();
      await expect(card.getByText("Sharing stopped right away.")).toBeVisible();
      await fits();
      await page.getByTestId("pchp-preview-reset").click();
      await page.getByTestId("pchp-preview-decline").click();
      await expect(card.getByText("Declined. Nothing was shared.")).toBeVisible();
      await fits();
      expect(errors).toEqual([]);
    });
  }
}
