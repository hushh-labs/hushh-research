import { expect, test, type Browser, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

/**
 * Computed-style proof for the literal 16px mobile and touch/hybrid-tablet
 * (`any-pointer: coarse`) input floor across:
 *   - non-opted-in global routes and portaled dialogs
 *   - `[data-one-type-scale="16-14-12"]` workspaces and portaled overlays
 *   - `[data-feed-page]`, `[data-consent-presentation]`, `[data-pkm-workspace]`,
 *     and `[data-location-type-scale="connect"]` surfaces
 *   - active `contenteditable` editors (e.g., `email-rich-text.tsx`'s `text-[15px]`)
 *   - user Dynamic Type (`html { font-size: 20px }` must not shrink to 16px)
 *   - smaller root (`html { font-size: 12px }` must still floor at 16px)
 *   - inactive `[contenteditable="false"]` and non-text input types (`checkbox`)
 *   - fine-pointer desktop (`768px`, `1280px`) keeping opted-in 14px / 12px / 15px
 *
 * Run: CI=1 npx playwright test e2e/mobile-input-floor.layout.spec.ts --project=chromium --retries=0
 */

let css = "";

test.beforeAll(async () => {
  const root = process.cwd();
  const { compile } = await import("tailwindcss");
  const globalsSource = fs
    .readFileSync(path.join(root, "app/globals.css"), "utf8")
    .replace(/^@source\s+[^;]+;\s*$/gm, "");
  const compiler = await compile(globalsSource, {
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
  });
  const baseCss = compiler.build([
    "text-[15px]",
    "text-[14px]",
    "text-[12px]",
    "text-sm",
    "text-xs",
    "text-base",
    "text-lg",
    "text-xl",
  ]);
  const loadCssModule = (relPath: string) =>
    fs
      .readFileSync(path.join(root, relPath), "utf8")
      .replace(/^\s*composes:\s*[^;]+;\s*$/gm, "")
      .replace(/:global\(([^)]+)\)/g, "$1");
  const connectCss = loadCssModule("packages/morphy/src/ui/connect-type-scale.module.css");
  const profileModulesCss = [
    "components/profile/communication-preferences-pane.module.css",
    "components/profile/profile-preference-details.module.css",
    "components/profile/profile-secondary-typography.module.css",
    "components/profile/profile-your-account.module.css",
    "components/profile/profile-auxiliary-tabs.module.css",
    "components/vault/vault-setup-v10.module.css",
    "app/register-phone/page.module.css",
    "components/auth/country-picker.module.css",
  ]
    .map(loadCssModule)
    .join("\n");
  css = `${baseCss}\n${connectCss}\n${profileModulesCss}`;
});

const FIXTURE_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /></head>
  <body>
    <main id="non-opted">
      <input id="global-input" class="text-[14px]" value="hello" />
      <select id="global-select" class="text-[14px]"><option>One</option></select>
      <textarea id="global-textarea" class="text-[14px]">hi</textarea>
      <div id="global-ce-true" contenteditable="true" role="textbox" class="text-[15px]">Draft</div>
      <div id="global-ce-empty" contenteditable="" role="textbox" class="text-[15px]">Draft</div>
      <div id="global-ce-plain" contenteditable="plaintext-only" role="textbox" class="text-[15px]">Draft</div>
      <div id="global-ce-false" contenteditable="false" class="text-[12px]">Static</div>
    </main>

    <section data-one-type-scale="16-14-12" id="opted-one">
      <input id="one-input" value="hello" />
      <input id="one-checkbox" type="checkbox" class="text-[12px]" />
      <select id="one-select"><option>One</option></select>
      <textarea id="one-textarea">hi</textarea>
      <div id="one-ce-true" contenteditable="true" role="textbox" class="text-[15px]">Draft</div>
    </section>

    <section data-feed-page id="opted-feed">
      <div data-testid="feed-sticky-search">
        <input id="feed-search-input" data-voice-control-id="feed.search.query" value="query" />
      </div>
      <input id="feed-input" value="filter" />
      <div id="feed-ce-true" contenteditable="true" role="textbox" class="text-[15px]">Note</div>
    </section>

    <section data-consent-presentation id="opted-consent">
      <input id="consent-input" data-consent-input value="scope" />
    </section>

    <section data-pkm-workspace id="opted-pkm">
      <input id="pkm-input" data-slot="input" value="memory" />
    </section>

    <section data-location-type-scale="connect" class="surface" id="opted-connect">
      <input id="connect-input" data-location-type-role="input" value="place" />
      <div id="connect-ce-true" contenteditable="true" role="textbox" class="text-[15px]">Place note</div>
    </section>

    <div role="dialog" data-slot="dialog-content" id="portaled-dialog">
      <input id="portal-input" class="text-[14px]" value="portal" />
      <select id="portal-select" class="text-[14px]"><option>One</option></select>
      <textarea id="portal-textarea" class="text-[14px]">portal</textarea>
      <div id="portal-ce-true" contenteditable="true" role="textbox" class="text-[15px]">Portal draft</div>
    </div>

    <div class="profile-pane-scroll-root" id="profile-pane-root">
      <div class="app-page-shell" data-app-density="compact">
        <div class="paneTypography">
          <input id="profile-comm-input" data-slot="input" value="style" />
        </div>
        <div class="geminiRoot">
          <input id="profile-gemini-input" data-slot="input" value="key" />
        </div>
      </div>
      <div class="paneReferrals">
        <input id="profile-referrals-input" class="field" value="code" />
      </div>
      <div class="paneEditor">
        <input id="profile-account-input" value="Name" />
      </div>
      <div class="managedContent">
        <input id="profile-managed-input" value="Email" />
      </div>
      <div class="connectors">
        <div data-social-profile-form>
          <input id="profile-social-input" value="@handle" />
        </div>
        <div data-connector-detail>
          <input id="profile-connector-input" value="token" />
        </div>
      </div>
      <div class="support">
        <textarea id="support-message">Need help</textarea>
      </div>
    </div>

    <div class="setupDialog">
      <div data-vault-password-field>
        <input id="vault-setup-input" type="password" value="secret" />
      </div>
    </div>

    <form class="phoneForm">
      <input id="register-phone-input" data-slot="input-group-control" value="5551234" />
    </form>

    <div class="surface">
      <div class="search">
        <input id="country-search-input" value="US" />
      </div>
    </div>
    <div class="inlinePanel">
      <div class="inlineSearch">
        <input id="country-inline-search-input" value="US" />
      </div>
    </div>
  </body>
</html>`;

const PROFILE_AND_FORM_SELECTORS = [
  "#profile-comm-input",
  "#profile-gemini-input",
  "#profile-referrals-input",
  "#profile-account-input",
  "#profile-managed-input",
  "#profile-social-input",
  "#profile-connector-input",
  "#support-message",
  "#vault-setup-input",
  "#register-phone-input",
  "#country-search-input",
  "#country-inline-search-input",
];

const FLOOR_SELECTORS = [
  "#global-input",
  "#global-select",
  "#global-textarea",
  "#global-ce-true",
  "#global-ce-empty",
  "#global-ce-plain",
  "#one-input",
  "#one-select",
  "#one-textarea",
  "#one-ce-true",
  "#feed-search-input",
  "#feed-input",
  "#feed-ce-true",
  "#consent-input",
  "#pkm-input",
  "#connect-input",
  "#connect-ce-true",
  "#portal-input",
  "#portal-select",
  "#portal-textarea",
  "#portal-ce-true",
  ...PROFILE_AND_FORM_SELECTORS,
];

async function mountFixture(page: Page, rootFontSizePx?: number) {
  await page.setContent(FIXTURE_HTML, { waitUntil: "domcontentloaded" });
  await page.addStyleTag({ content: css });
  if (rootFontSizePx !== undefined) {
    await page.addStyleTag({
      content: `html { font-size: ${rootFontSizePx}px !important; }`,
    });
  }
}

async function measureFontSizes(page: Page, selectors: string[]) {
  return page.evaluate((sels) => {
    const out: Record<string, number> = {};
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`Missing fixture element: ${sel}`);
      out[sel] = Number.parseFloat(getComputedStyle(el).fontSize);
    }
    return {
      sizes: out,
      media: {
        pointerCoarse: matchMedia("(pointer: coarse)").matches,
        pointerFine: matchMedia("(pointer: fine)").matches,
        anyPointerCoarse: matchMedia("(any-pointer: coarse)").matches,
      },
    };
  }, selectors);
}

async function withViewport(
  browser: Browser,
  options: { width: number; height: number; hasTouch: boolean; isMobile?: boolean },
  fn: (page: Page) => Promise<void>,
) {
  const context = await browser.newContext({
    viewport: { width: options.width, height: options.height },
    hasTouch: options.hasTouch,
    isMobile: options.isMobile ?? false,
  });
  try {
    const page = await context.newPage();
    await fn(page);
  } finally {
    await context.close();
  }
}

for (const width of [621, 767]) {
  test(`enforces >=16px floor at ${width}px fine pointer including contenteditable and portals`, async ({
    browser,
  }) => {
    await withViewport(browser, { width, height: 800, hasTouch: false }, async (page) => {
      await mountFixture(page);
      const { sizes } = await measureFontSizes(page, [
        ...FLOOR_SELECTORS,
        "#global-ce-false",
        "#one-checkbox",
      ]);
      for (const sel of FLOOR_SELECTORS) {
        expect(sizes[sel], `${sel} at ${width}px`).toBeGreaterThanOrEqual(16);
      }
      expect(sizes["#global-ce-false"], "contenteditable=false").toBe(12);
      expect(sizes["#one-checkbox"], "checkbox input").toBe(12);
    });
  });
}

for (const vp of [
  { label: "768px coarse/touch", width: 768, height: 1024, isMobile: true },
  { label: "844px coarse/touch (iPhone landscape)", width: 844, height: 390, isMobile: true },
  { label: "1024px hybrid touch (hasTouch only)", width: 1024, height: 768, isMobile: false },
]) {
  test(`enforces >=16px floor at ${vp.label} via any-pointer: coarse`, async ({ browser }) => {
    await withViewport(
      browser,
      { width: vp.width, height: vp.height, hasTouch: true, isMobile: vp.isMobile },
      async (page) => {
        await mountFixture(page);
        const { sizes, media } = await measureFontSizes(page, [
          ...FLOOR_SELECTORS,
          "#global-ce-false",
          "#one-checkbox",
        ]);
        expect(media.anyPointerCoarse, `${vp.label} media=${JSON.stringify(media)}`).toBe(true);
        for (const sel of FLOOR_SELECTORS) {
          expect(sizes[sel], `${sel} at ${vp.label} media=${JSON.stringify(media)}`).toBeGreaterThanOrEqual(16);
        }
        expect(sizes["#global-ce-false"], "contenteditable=false").toBe(12);
        expect(sizes["#one-checkbox"], "checkbox input").toBe(12);
      },
    );
  });
}

for (const width of [768, 1280]) {
  test(`preserves desktop 14px/12px/15px sizes at ${width}px fine-only pointer`, async ({
    browser,
  }) => {
    await withViewport(browser, { width, height: 800, hasTouch: false }, async (page) => {
      await mountFixture(page);
      const { sizes, media } = await measureFontSizes(page, [
        "#one-input",
        "#feed-input",
        "#global-ce-true",
        "#one-ce-true",
      ]);
      expect(media.anyPointerCoarse).toBe(false);
      expect(sizes["#one-input"], `#one-input at ${width}px`).toBe(14);
      expect(sizes["#feed-input"], `#feed-input at ${width}px`).toBe(12);
      expect(sizes["#global-ce-true"], `#global-ce-true at ${width}px`).toBe(15);
      expect(sizes["#one-ce-true"], `#one-ce-true at ${width}px`).toBe(15);
    });
  });
}

test("never shrinks larger 20px or 32px (200% zoom) root Dynamic Type size on mobile, coarse-pointer, and desktop viewports", async ({
  browser,
}) => {
  for (const rootPx of [20, 32]) {
    for (const vp of [
      { label: "621px fine", width: 621, height: 800, hasTouch: false, isMobile: false },
      { label: "844px coarse", width: 844, height: 390, hasTouch: true, isMobile: true },
    ]) {
      await withViewport(browser, vp, async (page) => {
        await mountFixture(page, rootPx);
        const { sizes } = await measureFontSizes(page, FLOOR_SELECTORS);
        for (const sel of FLOOR_SELECTORS) {
          expect(sizes[sel], `${sel} at ${vp.label} with html=${rootPx}px`).toBeGreaterThanOrEqual(rootPx);
        }
      });
    }
    await withViewport(browser, { width: 1280, height: 800, hasTouch: false }, async (page) => {
      await mountFixture(page, rootPx);
      const { sizes } = await measureFontSizes(page, PROFILE_AND_FORM_SELECTORS);
      const expectedDesktopBody = rootPx * 0.875;
      for (const sel of PROFILE_AND_FORM_SELECTORS) {
        expect(
          sizes[sel],
          `${sel} at 1280px fine with html=${rootPx}px (200% zoom must not freeze at 17px)`,
        ).toBeCloseTo(expectedDesktopBody, 1);
      }
    });
  }
});

test("keeps literal 16px floor even when root font size is reduced to 12px", async ({
  browser,
}) => {
  for (const vp of [
    { label: "621px fine", width: 621, height: 800, hasTouch: false, isMobile: false },
    { label: "844px coarse", width: 844, height: 390, hasTouch: true, isMobile: true },
  ]) {
    await withViewport(browser, vp, async (page) => {
      await mountFixture(page, 12);
      const { sizes } = await measureFontSizes(page, FLOOR_SELECTORS);
      for (const sel of FLOOR_SELECTORS) {
        expect(sizes[sel], `${sel} at ${vp.label} with html=12px`).toBeGreaterThanOrEqual(16);
      }
    });
  }
});
