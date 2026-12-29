import { expect, test } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  const boundaries = "e2e/fixtures/mail-inbox-boundaries.ts";
  fixture = await buildMailWorkspaceFixture(false, {
    entry: "e2e/fixtures/mail-inbox.tsx",
    aliases: {
      "@/lib/mail/private-mail-session": "e2e/fixtures/mail-inbox-session.tsx",
      ...Object.fromEntries(["@/lib/services/todo-list-pkm-service", "@/lib/services/mail-followups-service", "@/lib/services/mail-inbox-service",
        "@/lib/services/private-mail-state-service", "@/lib/services/pod-scheduled-tasks", "@/lib/mail/mail-saved-drafts"].map((name) => [name, boundaries])),
    },
  });
});
test.afterAll(() => fixture?.dispose());

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`Mail fades out behind the message bar at ${width}px in ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    // The bar's moving light would change the picture on its own.
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.route(/hushh-mark\.png/, (route) => route.fulfill({ path: "public/brand/hushh-mark.png" }));
    await page.route("http://localhost/fixture.js", (route) => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script }));
    // The app turns both fades on while a page is scrolled. This page has no scroll controller, so it does it here.
    await page.route("http://localhost/one/gmail", (route) => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="${theme}" data-workspace="inbox" data-shell="1" style="--infinity-shell-top-edge:1;--infinity-shell-bottom-edge:1"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixture.css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/one/gmail");
    await awaitProductFont(page);
    const list = page.getByRole("list", { name: "Conversations" });
    await expect(list).toBeVisible();
    const bar = page.getByTestId("one-voice-agent-bar");

    /** The bar's part of the screen with the page scrolled to `top`, once two pictures in a row are the same. */
    const band = async (top: number) => {
      await page.evaluate((to) => { document.querySelector("[data-app-scroll-root]")!.scrollTop = to; }, top);
      const shot = async () => {
        const y = Math.floor((await bar.boundingBox())!.y);
        return page.screenshot({ clip: { x: 0, y, width, height: 844 - y }, animations: "disabled", caret: "hide" });
      };
      let last = await shot();
      await expect.poll(async () => {
        const next = await shot();
        const still = next.equals(last);
        last = next;
        return still;
      }, { message: "the bar comes to rest", intervals: [120] }).toBe(true);
      return last;
    };
    await band(500);
    // Rows stay drawn and fade with the shared dissolve. No solid block cuts them off.
    const shown = await band(900);
    await page.screenshot({ path: info.outputPath("scrolled.png") });
    await list.evaluate((node) => { node.style.opacity = "0"; });
    const empty = await band(900);
    await list.evaluate((node) => { node.style.opacity = ""; });
    expect(shown.equals(empty), "the rows are cut off at the bar").toBe(false);

    await band(1_000_000);
    const last = (await list.getByRole("listitem").last().boundingBox())!;
    await page.screenshot({ path: info.outputPath("end.png") });
    expect(last.y + last.height).toBeLessThanOrEqual((await bar.boundingBox())!.y);
  });
}
