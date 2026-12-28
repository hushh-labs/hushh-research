import { expect, test } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  fixture = await buildMailWorkspaceFixture(false, {
    entry: "e2e/fixtures/chat-calendar-cards.tsx",
    module: true,
    aliases: { "@/lib/services/api-service": "e2e/fixtures/chat-calendar-api-boundary.ts" },
  });
});
test.afterAll(() => fixture?.dispose());

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`guest choices, waiting cards and Undo fit and work at ${width}px in ${theme}`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.route("http://localhost/fixture.js", (route) => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script }));
    await page.route("http://localhost/one", (route) => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixture.css}</style><style>html,body{height:auto;overflow:auto}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/one");
    await awaitProductFont(page);

    /** Nothing wider than the screen, no control cut off, none below the shared compact button. */
    const fits = async (name: string) => {
      await page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
      expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(width);
      const wrong = await page.locator("main button").evaluateAll((buttons, edge) => buttons.flatMap((button) => {
        const box = button.getBoundingClientRect();
        const cut = button.scrollWidth > button.clientWidth + 1;
        return cut || box.height < 36 || box.left < 0 || box.right > edge ? [`${button.textContent}: ${JSON.stringify(box)}`] : [];
      }), width);
      expect(wrong, name).toEqual([]);
    };
    await fits("start");

    const choices = page.locator('[data-part="choices"]').getByRole("button");
    await expect(choices).toHaveCount(3);
    await choices.nth(1).click();
    await expect(page.locator("body")).toHaveAttribute("data-asked", "Bo Reed, b… (averylongcompanyname-partnerships.example)");

    // One card at a time, in order, and each says where it stands.
    const card = page.getByTestId("agent-calendar-proposal-card");
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("Ready to schedule · 1 of 2");
    await card.getByRole("button", { name: "Add to Calendar" }).click();
    await expect(card).toContainText("Ready to schedule · 2 of 2");
    await expect(card).toContainText("Catch up with Jhumma");

    const review = page.locator('[data-part="invitations"]');
    await review.getByRole("button", { name: "Apply 2 replies" }).click();
    const undo = review.getByRole("button", { name: "Undo your reply to Standup" });
    await expect(undo).toBeVisible();
    await expect(review.getByText("The organiser gets an update.")).toHaveCount(2);
    await fits("applied");
    await undo.click();
    await expect(review.getByText("Undone. This invitation is waiting for your reply again.")).toBeVisible();
    await expect(undo).toHaveCount(0);
    await expect(review.getByRole("button", { name: /^Undo your reply to Partnership/ })).toBeVisible();
    await fits("undone");
    expect(errors).toEqual([]);
  });
}
