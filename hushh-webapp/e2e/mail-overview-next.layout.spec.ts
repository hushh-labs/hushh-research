import { expect, type Page, test } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

// The private Overview as an owner meets it: the sections in their order, two columns of cards on a wide
// screen and one on a phone, the Reminders timeline, the "…" dialogs in the middle of the screen, and the
// board of a mailbox that was just connected. The components are the real ones; only the mailbox
// session and the Tasks write are stood in for (e2e/fixtures/mail-overview-next-*).
test.use({ timezoneId: "Asia/Kolkata", locale: "en-US" });

let script: string;
let css: string;
let disposeFixture: (() => void) | undefined;

test.beforeAll(async () => {
  const fixture = await buildMailWorkspaceFixture(false, {
    entry: "e2e/fixtures/mail-overview-next.tsx",
    aliases: {
      "@/lib/mail/private-mail-session": "e2e/fixtures/mail-overview-next-session.tsx",
      "@/lib/services/todo-list-pkm-service": "e2e/fixtures/mail-overview-next-boundaries.ts",
      "@/lib/services/mail-followups-service": "e2e/fixtures/mail-overview-next-boundaries.ts",
    },
  });
  script = fixture.script;
  css = fixture.css;
  disposeFixture = fixture.dispose;
});
test.afterAll(() => disposeFixture?.());

async function open(page: Page, width: number, theme: "light" | "dark", scenario: string) {
  await page.setViewportSize({ width, height: width >= 768 ? 1000 : 852 });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("http://localhost/fixture.js", (route) => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
  await page.route("http://localhost/overview", (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="${theme}" data-scenario="${scenario}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/overview");
  await awaitProductFont(page);
  return errors;
}

const boxes = (page: Page, testId: string) =>
  page.getByTestId(testId).evaluateAll((elements) =>
    elements.map((element) => { const box = element.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom }; }));

for (const width of [360, 393, 430, 768, 1024, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Overview ${theme} at ${width}px: sections, cards, reminders and dialogs`, async ({ page }, testInfo) => {
      const errors = await open(page, width, theme, "full");
      await expect(page.getByTestId("mail-brief")).toBeVisible();

      // Needs your attention, then Reminders, then Recent updates, and nothing from the old Overview above them.
      const headings = await page.getByTestId("mail-brief").getByRole("heading", { level: 2 }).allTextContents();
      expect(headings).toEqual(["Needs your attention", "Reminders", "Recent updates"]);
      await expect(page.getByText("From One")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Recent mail" })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

      // Two rows of two at most, one column on a phone, each card standing on its own.
      const cards = await boxes(page, "attention-card");
      expect(cards).toHaveLength(4);
      const wide = width >= 768;
      const columns = new Set(cards.map((box) => Math.round(box.x)));
      expect(columns.size).toBe(wide ? 2 : 1);
      if (wide) {
        expect(Math.abs(cards[0]!.height - cards[1]!.height)).toBeLessThanOrEqual(1);
        expect(Math.abs(cards[2]!.height - cards[3]!.height)).toBeLessThanOrEqual(1);
        expect(cards[1]!.x).toBeGreaterThan(cards[0]!.right);
      }
      for (const box of cards) {
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(width);
      }
      await expect(page.getByTestId("all-in-followups")).toHaveText("Show all 6");

      // Why this?, Draft reply and the menu sit on the same two lines in every card, and are real touch targets.
      const why = await boxes(page, "why-this");
      const draft = await boxes(page, "attention-action");
      const more = await boxes(page, "attention-more");
      expect(why).toHaveLength(4);
      for (const [index, card] of cards.entries()) {
        expect(card.bottom - draft[index]!.bottom, `draft ${index}`).toBeGreaterThanOrEqual(10);
        expect(Math.abs((draft[index]!.y + draft[index]!.height / 2) - (more[index]!.y + more[index]!.height / 2)), `menu ${index}`).toBeLessThanOrEqual(2);
        expect(more[index]!.right, `menu edge ${index}`).toBeLessThanOrEqual(card.right + 1);
        expect(more[index]!.width).toBeGreaterThanOrEqual(44);
        expect(more[index]!.height).toBeGreaterThanOrEqual(44);
        expect(draft[index]!.height).toBeGreaterThanOrEqual(44);
        expect(why[index]!.right).toBeLessThanOrEqual(card.right);
      }
      if (wide) {
        // The two cards of a row line up to the pixel: the same line for Why this? and for Draft reply.
        expect(Math.abs(why[0]!.y - why[1]!.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(draft[0]!.y - draft[1]!.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(why[2]!.y - why[3]!.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(draft[2]!.y - draft[3]!.y)).toBeLessThanOrEqual(1);
      }
      // What the mailbox says shows as quiet lines, never as a request.
      await expect(page.getByTestId("attention-signal")).toHaveCount(3);
      // Only what the product justified is marked, and the reason sits with an update.
      await expect(page.getByTestId("attention-priority")).toHaveCount(1);
      await expect(page.getByTestId("attention-priority")).toHaveText("Important");
      // The rent notice is view-only even when the model flagged it as important.
      await expect(page.getByTestId("update-badge")).toHaveCount(0);
      // The tile on a reminder is the day the owner is reminded, apart from the date of the event on the line above.
      await expect(page.getByTestId("reminder-row").first().getByTestId("reminder-kicker")).toContainText("Delivery");
      await expect(page.getByTestId("reminder-row").first().getByTestId("reminder-suggested-time")).toContainText("Suggested reminder");
      await expect(page.getByTestId("attention-signal").nth(2)).toContainText("Sam reacted 👍");

      // Reminders: a compact timeline, nearest date first, with a date tile, View email and a time or "Remind me".
      const rows = page.getByTestId("reminder-row");
      await expect(rows).toHaveCount(4);
      await expect(rows.first().getByRole("heading", { level: 3 })).toHaveText("Parcel from Cedar Kits arrives");
      await expect(rows.first().getByTestId("reminder-view-email")).toBeVisible();
      await expect(rows.first().getByTestId("reminder-remind")).toHaveText("Remind me");
      const remind = await boxes(page, "reminder-remind");
      const dots = await boxes(page, "reminder-more");
      for (const box of [...remind, ...dots]) {
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.right).toBeLessThanOrEqual(width);
      }
      await expect(page.getByTestId("reminders-show-all")).toHaveText("Show all 6");
      await expect(page.getByTestId("add-reminder")).toBeVisible();
      await expect(page.getByTestId("update-row")).toHaveCount(2);
      await expect(page.getByTestId("update-row").first().getByRole("button", { name: "View email" })).toBeVisible();
      await expect(page.getByTestId("update-row").first().getByRole("button", { name: "Thank Priya" })).toBeVisible();

      // The card menu is a dialog in the middle of the screen, on a phone as well, never up from the bottom.
      await page.getByTestId("attention-more").first().click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId("card-snooze")).toBeVisible();
      await expect(dialog.getByTestId("card-open-email")).toBeVisible();
      await expect(dialog.getByTestId("card-dismiss")).toBeVisible();
      const shown = (await dialog.boundingBox())!;
      const height = page.viewportSize()!.height;
      expect(shown.x).toBeGreaterThanOrEqual(0);
      expect(shown.x + shown.width).toBeLessThanOrEqual(width);
      expect(shown.y).toBeGreaterThan(0);
      expect(shown.y + shown.height, "not a bottom sheet").toBeLessThan(height - 24);
      await page.screenshot({ path: testInfo.outputPath(`overview-menu-${width}-${theme}.png`) });
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      // The whole page in one frame (the app scrolls inside its shell, so a full-page capture would stop at the fold).
      await page.setViewportSize({ width, height: 2000 });
      await page.screenshot({ path: testInfo.outputPath(`overview-${width}-${theme}.png`) });
      expect(errors).toEqual([]);
    });
  }
}

for (const width of [360, 1024]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Overview ${theme} at ${width}px: snooze, dismiss and remind keep the counts true`, async ({ page }) => {
      const errors = await open(page, width, theme, "full");
      await expect(page.getByTestId("attention-card")).toHaveCount(4);

      // Snooze a card until tomorrow: it leaves, the count follows, nothing else changes.
      await page.getByTestId("attention-more").first().click();
      await page.getByTestId("card-snooze").click();
      await expect(page.getByRole("dialog").getByText("Later today")).toBeVisible();
      await expect(page.getByRole("dialog").getByText("Next week")).toBeVisible();
      await page.getByTestId("when-tomorrow").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByTestId("all-in-followups")).toHaveText("Show all 5");
      await expect(page.getByRole("heading", { name: "Get the signed document" })).toHaveCount(0);

      // Dismiss another: it is not marked done, and the count falls again.
      await page.getByTestId("attention-more").first().click();
      await page.getByTestId("card-dismiss").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByTestId("all-in-followups")).toHaveCount(0);
      await expect(page.getByTestId("attention-card")).toHaveCount(4);

      // A due date becomes a reminder in two taps, listed with the others by its date.
      await page.getByTestId("attention-card").filter({ hasText: "Reply to the offer letter" }).getByTestId("attention-more").click();
      await page.getByTestId("card-remind").click();
      await page.getByTestId("when-suggested").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByTestId("reminders-show-all")).toHaveText("Show all 7");
      await expect(page.getByTestId("reminder-row").filter({ hasText: "Reply to the offer letter" }).getByTestId("reminder-time")).toBeVisible();

      // "Remind me" on a suggestion: the row now shows when.
      const offer = page.getByTestId("reminder-row").filter({ hasText: "Offer reply deadline" });
      await offer.getByTestId("reminder-remind").click();
      await page.getByTestId("when-suggested").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(offer.getByTestId("reminder-time")).toBeVisible();

      // Add a reminder of one's own.
      await page.getByTestId("add-reminder").click();
      await page.getByTestId("add-reminder-title").fill("Call the bank");
      const later = new Date(Date.now() + 5 * 86_400_000);
      const date = `${later.getFullYear()}-${String(later.getMonth() + 1).padStart(2, "0")}-${String(later.getDate()).padStart(2, "0")}`;
      await page.getByTestId("add-reminder-date").fill(date);
      await page.getByTestId("add-reminder-save").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByTestId("reminders-show-all")).toHaveText("Show all 8");
      expect(errors).toEqual([]);
    });
  }
}

// A mailbox that was just connected goes straight to the board: no question first, no empty space where
// one used to be, and what the first read finds arrives without moving anything.
for (const width of [360, 375, 768, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`A just-connected mailbox ${theme} at ${width}px shows the board at once and nothing moves when cards arrive`, async ({ page }, testInfo) => {
      const errors = await open(page, width, theme, "firstscan");
      const attention = page.getByRole("heading", { name: "Needs your attention" });
      await expect(attention).toBeVisible();
      await expect(page.getByTestId("scan-window")).toHaveCount(0);
      await expect(page.getByRole("radio")).toHaveCount(0);
      await expect(page.getByText("How far back should One look?")).toHaveCount(0);
      await expect(page.getByLabel("Needs your attention").getByText("Checking…")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const before = (await attention.boundingBox())!;
      await page.screenshot({ path: testInfo.outputPath(`first-scan-start-${width}-${theme}.png`) });

      await expect(page.getByTestId("attention-card").first()).toBeVisible();
      await expect(page.getByTestId("scan-window")).toHaveCount(0);
      // The first section is where the finished board has it: nothing was held open above it.
      const after = (await attention.boundingBox())!;
      expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath(`first-scan-done-${width}-${theme}.png`) });
      expect(errors).toEqual([]);
    });
  }
}

test("Overview with nothing to show says so, and still lets the owner add a reminder", async ({ page }) => {
  const errors = await open(page, 393, "light", "empty");
  await expect(page.getByTestId("reminders-empty")).toBeVisible();
  await expect(page.getByTestId("add-reminder")).toBeVisible();
  await expect(page.getByText("No action found.")).toBeVisible();
  await expect(page.getByTestId("attention-card")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("One card on its own is one column, never stretched across two", async ({ page }) => {
  const errors = await open(page, 1024, "light", "few");
  const cards = await boxes(page, "attention-card");
  expect(cards).toHaveLength(1);
  const frame = await page.locator(".app-page-shell").boundingBox();
  expect(cards[0]!.width).toBeLessThan(frame!.width * 0.62);
  expect(errors).toEqual([]);
});

// All Mail: every readable mailbox together, each item marked with the mailbox it belongs to, no list of mailboxes, and a mailbox
// that could not be read named without hiding the others.
for (const width of [360, 393, 768, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`All Mail ${theme} at ${width}px: every mailbox together, each item marked, a failed mailbox named`, async ({ page }, testInfo) => {
      const errors = await open(page, width, theme, "allmail");
      await expect(page.getByTestId("mail-brief")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

      // No list of mailboxes on top; only the one that failed is named, as a real touch target with a way to retry.
      const rows = await boxes(page, "mailbox-status-row");
      expect(rows).toHaveLength(1);
      for (const row of rows) {
        expect(row.height).toBeGreaterThanOrEqual(44);
        expect(row.right).toBeLessThanOrEqual(width);
      }
      await expect(page.getByTestId("mailbox-status-row").nth(0)).toContainText("Could not check");
      await expect(page.getByTestId("mailbox-status-retry")).toHaveCount(1);

      // Every card, update and reminder carries its mailbox; the first two cards tie on importance and come from both.
      const cards = page.getByTestId("attention-card");
      const count = await cards.count();
      expect(count).toBeGreaterThanOrEqual(2);
      for (let index = 0; index < count; index += 1) await expect(cards.nth(index).getByTestId("mail-origin")).toHaveCount(1);
      const firstTwo = await Promise.all([0, 1].map((index) => cards.nth(index).getByTestId("mail-origin").innerText()));
      expect(new Set(firstTwo.map((text) => text.replace("Mailbox:", "").trim()))).toEqual(new Set(["neha@hushh.ai", "neha.personal@example.com"]));
      for (const row of await page.getByTestId("update-row").all()) await expect(row.getByTestId("mail-origin")).toHaveCount(1);
      for (const row of await page.getByTestId("reminder-row").all()) await expect(row.getByTestId("mail-origin")).toHaveCount(1);

      // A mailbox tag never pushes an action off its card or out of the screen.
      const card = await boxes(page, "attention-card");
      const draft = await boxes(page, "attention-action");
      for (const [index, box] of card.entries()) {
        expect(box.right).toBeLessThanOrEqual(width);
        expect(draft[index]!.right).toBeLessThanOrEqual(box.right);
        expect(draft[index]!.height).toBeGreaterThanOrEqual(44);
      }
      await testInfo.attach(`all-mail-${theme}-${width}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });

      // Choosing a mailbox shows that mailbox alone: no status rows and no mailbox tags.
      await page.getByTestId("mailbox-status-row").nth(0).click();
      await expect(page.getByTestId("mailbox-status")).toHaveCount(0);
      await expect(page.getByTestId("mail-origin")).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }
}
