import { expect, test } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  fixture = await buildMailWorkspaceFixture(false, { entry: "e2e/fixtures/chat-next-meeting.tsx", module: true, aliases: {} });
});
test.afterAll(() => fixture?.dispose());

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`the next meeting fits and joins in one tap at ${width}px in ${theme}`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.route("http://localhost/**", (route) => route.request().url().endsWith("/fixture.js")
      ? route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script })
      : route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixture.css}</style><style>html,body{height:auto;overflow:auto}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`,
      }));
    await page.goto("http://localhost/one");
    await awaitProductFont(page);

    const bubble = page.locator("[data-one-chat-surface]");
    for (const words of ["Quarterly partnership review", "9:00 to 10:30 AM IST", "and 2 more", "Priyadarshini Venkataraman, Christopher Montgomery", "Bengaluru", "Design crit, Vendor sync"])
      await expect(bubble.getByText(words).first()).toBeVisible();
    await page.screenshot({ path: info.outputPath("card.png"), fullPage: true });

    // Nothing runs off the side, and no name, place or time is cut short.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(await bubble.locator("*").evaluateAll((parts) => parts.filter((part) =>
      part.childElementCount === 0 && part.textContent?.trim() && part.scrollWidth > part.clientWidth + 1 &&
      getComputedStyle(part).overflowX !== "visible").map((part) => part.textContent))).toEqual([]);

    const join = page.getByRole("button", { name: "Join" });
    expect((await join.boundingBox())!.height).toBeGreaterThanOrEqual(36);
    await join.click();
    // The link opens in the account that holds the meeting, not whichever one is signed in first.
    await expect(page.locator("body")).toHaveAttribute("data-opened", "https://meet.google.com/abc-defg-hij?authuser=owner%40example.com");
    await expect(page.locator("body")).toHaveAttribute("data-in-tap", "true");
    expect(errors).toEqual([]);
  });
}
