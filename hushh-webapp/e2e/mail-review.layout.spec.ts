import { expect, type Locator, test } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;

test.beforeAll(async () => {
  fixture = await buildMailWorkspaceFixture(false, { entry: "e2e/fixtures/mail-review.tsx" });
});

test.afterAll(() => fixture?.dispose());

async function checkLayout(dialog: Locator) {
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("h2")).toHaveCSS("font-size", "16px");
  await expect(dialog.locator("h3, strong").first()).toHaveCSS("font-size", "14px");
  await expect(dialog.getByRole("paragraph").filter({ hasText: "neha@owner.example" })).toHaveCSS("font-size", "12px");
  const dimensions = await dialog.evaluate(element => ({
    overflow: element.scrollWidth - element.clientWidth,
    buttons: Array.from(element.querySelectorAll("button"))
      .filter(button => button.offsetHeight > 0)
      .map(button => ({ label: button.innerText, size: Math.min(button.offsetHeight, button.offsetWidth) })),
  }));
  expect(dimensions.overflow).toBeLessThanOrEqual(1);
  for (const { label, size } of dimensions.buttons) expect(size, label).toBeGreaterThanOrEqual(44);
}

for (const width of [360, 1280]) {
  test(`Mail review, drafting and conversation dialogs fit ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route(/\/(?:_next\/image.*|brand\/)hushh-mark\.png/, route =>
      route.fulfill({ path: "public/brand/hushh-mark.png" }));
    await page.route("http://localhost/fixture.js", route =>
      route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script }));
    await page.route("http://localhost/mail-review", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="light"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <style>${fixture.css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-review");
    await awaitProductFont(page);

    const review = page.getByRole("dialog", { name: "Emails to review" });
    await checkLayout(review);
    await expect(review.getByRole("listitem")).toHaveCount(4);
    await review.getByRole("button", { name: /Get the signed document/ }).click();

    const guidance = page.getByRole("dialog", { name: "Follow up with One" });
    await checkLayout(guidance);
    await expect.poll(() => guidance.locator("[data-hushh-mark] img")
      .evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect(guidance.getByRole("button", { name: "Professional" })).toHaveAttribute("aria-pressed", "true");
    await guidance.getByRole("button", { name: "Write my follow-up" }).click();

    await page.getByRole("button", { name: "View sent email" }).click();
    const conversation = page.getByRole("dialog", { name: "Conversation" });
    await checkLayout(conversation);
    const attachment = conversation.getByRole("button", { name: "Pricing-sheet.txt" });
    await expect(attachment).toBeVisible();
    await conversation.getByRole("button", { name: /Sam/ }).click();
    await expect(attachment).toBeHidden();
    await expect(conversation.getByText("Please send the pricing sheet to Priya.")).toBeVisible();
  });
}
