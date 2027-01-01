import { expect, test } from "./helpers/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  fixture = await buildMailWorkspaceFixture(false, {
    entry: "e2e/fixtures/chat-mail-rows.tsx", module: true,
    aliases: {
      "@/lib/services/mail-followups-service": "e2e/fixtures/mail-inbox-boundaries.ts",
      "@/lib/services/mail-inbox-service": "e2e/fixtures/mail-inbox-boundaries.ts",
    },
  });
});
test.afterAll(() => fixture?.dispose());

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`emails in an answer fit, open and reply inside One at ${width}px in ${theme}`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.route("http://localhost/fixture.js", (route) => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script }));
    await page.route("http://localhost/one", (route) => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixture.css}</style><style>html,body{height:auto;overflow:auto}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`,
    }));
    await page.route(/gmail[^/]*\.(svg|png|webp)$/, (route) => route.fulfill({ path: `public${new URL(route.request().url()).pathname}` }));
    await page.goto("http://localhost/one");
    await awaitProductFont(page);

    const rows = page.locator("[data-mail-row]");
    await expect(rows).toHaveCount(5);
    await expect(page.getByRole("button", { name: /Download Quarterly/ })).toBeVisible();
    await page.screenshot({ path: info.outputPath("rows.png"), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const answer = (await page.locator(".agent-markdown").boundingBox())!;
    for (const part of await page.locator(".agent-markdown [data-mail-row]").locator("button, li").all()) {
      const box = (await part.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(answer.x);
      expect(box.x + box.width).toBeLessThanOrEqual(answer.x + answer.width + 1);
    }

    // Every word is inside its line: a long address or file name wraps, it is never cut off.
    expect(await page.locator(".agent-markdown li, [data-mail-row]").evaluateAll((lines) => lines.map((line) => {
      const words = document.createRange();
      words.selectNodeContents(line);
      return Math.ceil(words.getBoundingClientRect().right - line.getBoundingClientRect().right);
    }).filter((past) => past > 1))).toEqual([]);

    // The cards under an answer: the exact emails of a change, Undo, and a draft that is not to be sent.
    const cards = page.locator("[data-mail-cards]");
    await expect(cards.getByTestId("specialist-directive-items").locator("li")).toHaveCount(2);
    await expect(cards.getByTestId("one-email-draft-send")).toHaveCount(0);
    const room = (await cards.boundingBox())!;
    for (const part of await cards.locator("button, li, p, input").all()) {
      const box = await part.boundingBox();
      if (box) expect(box.x + box.width).toBeLessThanOrEqual(room.x + room.width + 1);
    }
    expect((await cards.getByTestId("specialist-directive-confirm").boundingBox())!.height).toBeGreaterThanOrEqual(width === 390 ? 44 : 36);

    await page.getByRole("button", { name: "Open email 2" }).click();
    const email = page.getByRole("dialog", { name: "Email" });
    await expect(email.getByText("Maya Rao")).toBeVisible();
    await page.screenshot({ path: info.outputPath("open.png") });
    await email.getByRole("button", { name: "Draft a reply" }).click();
    await expect(email).toBeHidden();
    await expect(page.locator("body")).toHaveAttribute("data-asked", "Draft a reply to email #2.");
    expect(await page.locator('a[href*="mail.google.com"]').count()).toBe(0);
    expect(errors).toEqual([]);
  });
}
