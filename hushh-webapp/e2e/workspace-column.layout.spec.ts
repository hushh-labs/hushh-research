import { expect, test, type Page } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

/**
 * Issue 11112: every One screen shares Location's column. The attached tabs, the
 * page and the bottom dock of a workspace have the same left and right edges, and
 * moving to a related screen (Goals to Tasks, Memory to Vault) keeps them.
 * Setup screens keep their own width, and their tabs match it.
 *
 * The top row is the same on every screen: from 1024px, Back and the account photo
 * sit on the screen-edge gutters Agent Chat uses, with the title between them on
 * the screen's centre line. Below that the column already reaches those gutters.
 */
const DESKTOP_GUTTER_PX = 24;
const EDGE_TOLERANCE_PX = 2;
const WIDTHS = [390, 768, 1280] as const;

const WORKSPACES = [
  "/one/location", "/one/goals", "/one/tasks", "/one/pkm", "/one/vault", "/one/consent",
  "/one/documents/open", "/one/connect", "/marketplace", "/marketplace/ria", "/one/marketplace",
  "/one/career", "/one/identity-verification", "/one/connected-systems",
  "/one/connected-systems/salesforce", "/one/puppy", "/one/referrals", "/people/synthetic-person",
].map((route) => [route, "agent"] as const);

const SETUP_SCREENS = [
  ["/one/setup", "agent"], ["/one/setup/gmail", "agent"], ["/one/setup/calendar", "agent"],
  ["/one/setup/cloud", "agent"], ["/one/setup/connections", "agent"], ["/one/setup/email", "agent"],
  ["/one/setup/finance", "agent"], ["/one/setup/finance/import", "agent"], ["/one/setup/ria", "agent"],
  ["/one/setup/connected-systems", "agent"], ["/one/finance/import", "agent"],
  ["/ria/claim", "agent"], ["/ria/onboarding", "agent"],
] as const;

/** Profile settings use the narrower reading column. */
const SETTINGS_SCREENS = [
  "/one/profile/account", "/one/profile/preferences", "/one/profile/security", "/one/profile/hosting",
  "/one/profile/payouts", "/one/profile/support", "/one/profile/connected-systems",
].map((route) => [route, "reading"] as const);

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;

test.beforeAll(async () => {
  fixture = await buildMailWorkspaceFixture(false, {
    entry: "e2e/fixtures/workspace-column.tsx",
    aliases: { "next/navigation": "e2e/fixtures/workspace-column-navigation.ts" },
    module: true,
  });
});
test.afterAll(() => fixture?.dispose());

/** Left and right edges of an element's content box, so padding is not counted as column. */
async function edges(page: Page, selector: string) {
  return page.locator(selector).evaluate((node) => {
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return { left: box.left + parseFloat(style.paddingLeft), right: box.right - parseFloat(style.paddingRight) };
  });
}

for (const theme of ["light", "dark"] as const) {
  for (const [group, routes] of [["workspace", WORKSPACES], ["setup", SETUP_SCREENS], ["settings", SETTINGS_SCREENS]] as const) {
    test(`${group} header and page share one column on every route (${theme})`, async ({ page }) => {
      test.setTimeout(120_000);
      const errors: string[] = [];
      const drift: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.route("http://localhost/fixture.js", (route) =>
        route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script }));

      for (const [path, pageWidth] of routes) {
        await page.route("http://localhost/workspace-column", (route) =>
          route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: `<!doctype html><html class="${theme}" data-path="${path}" data-page-width="${pageWidth}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><style>${fixture.css}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`,
          }));
        await page.goto("http://localhost/workspace-column");
        await expect(page.locator(".app-page-content-region")).toBeVisible();
        await awaitProductFont(page);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 850 });
          const content = await edges(page, ".app-page-content-region");
          const frames = {
            header: await edges(page, ".app-top-shell-frame"),
            ...(group === "workspace" ? { dock: await edges(page, ".kai-bottom-nav-pill") } : {}),
          };
          const row = await edges(page, ".app-top-shell-rail");
          if (width < 1024) Object.assign(frames, { "top row": row });
          else {
            const off = Math.max(Math.abs(row.left - DESKTOP_GUTTER_PX), Math.abs(width - row.right - DESKTOP_GUTTER_PX));
            if (off > EDGE_TOLERANCE_PX) drift.push(`${path} at ${width}: top row ${Math.round(off)}px off the screen gutter`);
            const title = page.getByTestId("top-app-bar-breadcrumb-trail");
            if (await title.count()) {
              const box = (await title.boundingBox())!;
              const lean = Math.abs(box.x + box.width / 2 - width / 2);
              if (lean > EDGE_TOLERANCE_PX) drift.push(`${path} at ${width}: title ${Math.round(lean)}px off centre`);
            }
          }
          for (const [name, frame] of Object.entries(frames)) {
            const off = Math.max(Math.abs(frame.left - content.left), Math.abs(frame.right - content.right));
            if (off > EDGE_TOLERANCE_PX) drift.push(`${path} at ${width}: ${name} ${Math.round(off)}px off`);
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        }
        await page.unroute("http://localhost/workspace-column");
      }
      expect(drift).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}
