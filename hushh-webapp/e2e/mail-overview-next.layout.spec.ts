import { expect, type Locator, type Page, test } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

// Private Overview renders its real cards, detail and reminders over a synthetic mailbox and Tasks service.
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
  await page.route(/\/(?:_next\/image.*|brand\/)hushh-mark\.png/, route =>
    route.fulfill({ path: "public/brand/hushh-mark.png" }));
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

async function openCardMenu(page: Page, card: Locator = page.getByTestId("attention-card").first()) {
  await card.getByTestId("attention-open").click();
  await page.getByTestId("attention-detail").getByTestId("attention-more").click();
}

for (const width of [360, 375, 430, 768, 1024, 1280, 1600]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Overview ${theme} at ${width}px: sections, cards, reminders and dialogs`, async ({ page }, testInfo) => {
      const errors = await open(page, width, theme, "full");
      await expect(page.getByTestId("mail-brief")).toBeVisible();

      // Needs your attention, then Reminders, then Recent updates, and nothing from the old Overview above them.
      const headings = await page.getByTestId("mail-brief").getByRole("heading", { level: 2 }).allTextContents();
      expect(headings).toEqual([expect.stringContaining("6 emails need your input"),"Needs your attention", "Reminders", "Recent updates"]);
      await expect(page.getByText("From One")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Recent mail" })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

      const cards = await boxes(page, "attention-card");
      expect(cards).toHaveLength(4);
      const perRow = width < 768 ? 4 : width >= 1024 ? 3 : 2;
      const firstRow = cards.filter((card) => Math.abs(card.y - cards[0]!.y) < 1);
      expect(firstRow).toHaveLength(perRow);
      await expect(page.getByTestId("all-in-followups")).toHaveText("Show all 6");

      const why = await boxes(page, "why-this");
      const draft = await boxes(page, "attention-action");
      await expect(page.getByTestId("attention-more")).toHaveCount(0);
      await expect(page.getByTestId("attention-badge")).toHaveCount(0);
      await expect(page.getByTestId("attention-summary")).toHaveCount(0);
      await expect(page.getByTestId("attention-obligations")).toHaveCount(0);
      for (const [index, card] of cards.entries()) {
        expect(Math.abs(card.height - cards[0]!.height)).toBeLessThanOrEqual(1);
        expect(card.bottom - draft[index]!.bottom).toBeGreaterThanOrEqual(10);
        expect(draft[index]!.height).toBeGreaterThanOrEqual(44);
        expect(draft[index]!.right).toBeLessThanOrEqual(card.right);
        expect(why[index]!.right).toBeLessThanOrEqual(card.right);
        if (width >= 768) expect(card.right).toBeLessThanOrEqual(width);
      }
      if (width < 768) {
        const rail = page.getByTestId("attention-list");
        const edge = (await rail.boundingBox())!;
        expect(cards[1]!.x).toBeLessThan(edge.x + edge.width);
        expect(cards[1]!.right).toBeGreaterThan(edge.x + edge.width);
        await expect(rail).toHaveCSS("scroll-snap-type", "x mandatory");
        await expect(rail).toHaveCSS("scrollbar-width", "none");
      }
      await expect(page.getByTestId("update-badge")).toHaveCount(0);
      await expect(page.getByTestId("reminder-row").first().getByTestId("reminder-kicker")).toContainText("Delivery");
      await expect(page.getByTestId("reminder-row").first().getByTestId("reminder-suggested-time")).toContainText("Suggested reminder");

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
      await openCardMenu(page);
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

for (const width of [375, 1280]) {
  test(`Attention detail at ${width}px keeps the full sender, heading, summary and checklist`, async ({ page }, testInfo) => {
    await open(page, width, "light", "full");
    const card = page.getByTestId("attention-card").filter({ hasText: "Confirm the venue booking" });
    const trigger = card.getByTestId("attention-open");
    const sender = card.getByTestId("attention-sender");
    const heading = card.getByTestId("attention-title");
    await expect(card.getByTestId("attention-meta")).toHaveText("2 tasks · overdue");
    await expect(sender).toHaveCSS("text-overflow", "ellipsis");
    expect(await sender.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await heading.evaluate((el) => {
      const css = getComputedStyle(el);
      return css.webkitLineClamp === "2" && el.scrollHeight > el.clientHeight
        && Math.abs(el.clientHeight - 2 * parseFloat(css.lineHeight)) <= 1;
    })).toBe(true);

    await trigger.press("Enter");
    const dialog = page.getByRole("dialog");
    const detail = dialog.getByTestId("attention-detail");
    await expect(dialog.getByRole("heading", { name: await heading.textContent() ?? "" })).toBeVisible();
    await expect(dialog).toContainText(await sender.textContent() ?? "");
    await expect(detail.getByTestId("attention-summary")).toContainText("INR 7,500");
    await expect(detail.getByTestId("attention-badge")).toHaveText("Important");
    await expect(detail.getByTestId("attention-due")).toContainText("Needed by");
    await expect(detail.getByTestId("attention-obligation")).toHaveCount(3);
    await expect(detail.getByTestId("attention-obligation").nth(1)).toContainText("Needed by");
    const resolved = detail.getByTestId("attention-obligation").nth(2);
    await expect(resolved).toContainText("Done · within sixty business days after the signed contract arrives");
    expect(await resolved.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const rect = (await dialog.boundingBox())!;
    const viewport = page.viewportSize()!;
    if (width < 768) {
      expect(Math.abs(rect.y + rect.height - viewport.height)).toBeLessThanOrEqual(2);
    } else {
      expect(Math.abs(rect.y + rect.height / 2 - viewport.height / 2)).toBeLessThanOrEqual(2);
    }
    await page.screenshot({ path: testInfo.outputPath(`attention-detail-${width}.png`) });

    await dialog.getByRole("button", { name: /^Close( detail panel)?$/ }).click();
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await trigger.click();
    await page.locator('[data-slot="sheet-overlay"][data-state="open"], [data-slot="dialog-overlay"][data-state="open"]')
      .click({ position: { x: 8, y: 8 } });
    await expect(dialog).toHaveCount(0);

    await card.getByTestId("why-this").click();
    await expect(page.getByTestId("brief-why")).toBeVisible();
    await expect(page.getByTestId("attention-detail")).toHaveCount(0);
    await expect(dialog).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await card.getByTestId("attention-action").click();
    await expect(page.getByTestId("attention-detail")).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "Reply with One" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await trigger.press("Enter");
    await detail.getByTestId("attention-action").press("Enter");
    await expect(page.getByRole("dialog", { name: "Reply with One" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
}

for (const width of [360, 1024]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Overview ${theme} at ${width}px: snooze, dismiss and remind keep the counts true`, async ({ page }) => {
      const errors = await open(page, width, theme, "full");
      await expect(page.getByTestId("attention-card")).toHaveCount(4);

      // Snooze a card until tomorrow: it leaves, the count follows, nothing else changes.
      await openCardMenu(page);
      await page.getByTestId("card-snooze").click();
      await expect(page.getByRole("dialog").getByText("Later today")).toBeVisible();
      await expect(page.getByRole("dialog").getByText("Next week")).toBeVisible();
      await page.getByTestId("when-tomorrow").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByTestId("all-in-followups")).toHaveText("Show all 5");
      await expect(page.getByRole("heading", { name: "Get the signed document" })).toHaveCount(0);

      // Dismiss another: it is not marked done, and the count falls again.
      await openCardMenu(page);
      await page.getByTestId("card-dismiss").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByTestId("all-in-followups")).toHaveCount(0);
      await expect(page.getByTestId("attention-card")).toHaveCount(4);

      // A due date becomes a reminder in two taps, listed with the others by its date.
      await openCardMenu(page, page.getByTestId("attention-card").filter({ hasText: "Reply to the offer letter" }));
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
    test(`All Mail ${theme} at ${width}px shows source in details and keeps sender lines clear`, async ({ page }, testInfo) => {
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

      // The first two cards come from different mailboxes. Each action describes its own mailbox.
      const cards = page.getByTestId("attention-card");
      const count = await cards.count();
      expect(count).toBeGreaterThanOrEqual(2);
      await expect(cards.getByTestId("mail-origin")).toHaveCount(0);
      const firstTwo: string[] = [];
      const faces = new Map<string, string>();
      for (const card of (await cards.all()).slice(0, 2)) {
        const sender = card.getByTestId("attention-sender");
        await expect(sender).not.toContainText(/neha@hushh\.ai|neha\.personal@example\.com/);
        const senderAvatar = card.getByTestId("attention-sender-avatar");
        const mailboxAvatar = card.getByTestId("attention-mailbox-avatar");
        await expect(senderAvatar.locator('[data-person-avatar="cartoon"]')).toHaveCount(1);
        await expect(card.getByTestId("attention-people").locator("img")).toHaveCount(0);
        const mailboxFace = await mailboxAvatar.innerHTML();
        await card.getByTestId("attention-open").click();
        const origin = page.getByTestId("attention-detail").getByTestId("mail-origin");
        await expect(origin.getByText("Mailbox", { exact: true })).toBeVisible();
        const mailbox = (await origin.innerText()).replace(/^Mailbox\s*/, "").trim();
        expect(mailboxFace).toContain("<svg");
        faces.set(mailbox, mailboxFace);
        // The mailbox keeps the same face in the card and in its details.
        expect(await page.getByTestId("attention-detail").getByTestId("attention-mailbox-avatar").innerHTML()).toBe(mailboxFace);
        await expect(page.getByTestId("attention-detail").getByRole("button", { name: new RegExp(mailbox.replaceAll(".", "\\.")) })).toBeVisible();
        firstTwo.push(mailbox);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("attention-detail")).toHaveCount(0);
        for (const control of ["attention-open", "why-this", "attention-action"]) {
          await expect(card.getByTestId(control)).toHaveAccessibleDescription(`Mailbox: ${mailbox}`);
        }
      }
      expect(new Set(firstTwo)).toEqual(new Set(["neha@hushh.ai", "neha.personal@example.com"]));
      // Two different mailboxes are told apart by their faces.
      expect(new Set(faces.values()).size).toBe(2);
      const legacy = cards.filter({ hasText: "Confirm the venue booking" });
      await expect(legacy.getByTestId("attention-sender-avatar").locator("img")).toHaveCount(0);
      for (const row of await page.getByTestId("update-row").all()) await expect(row.getByTestId("mail-origin")).toHaveCount(1);
      for (const row of await page.getByTestId("reminder-row").all()) await expect(row.getByTestId("mail-origin")).toHaveCount(1);

      // A mailbox tag never pushes an action off its card or out of the screen.
      const card = await boxes(page, "attention-card");
      const draft = await boxes(page, "attention-action");
      for (const [index, box] of card.entries()) {
        if (width >= 768) expect(box.right).toBeLessThanOrEqual(width);
        expect(draft[index]!.right).toBeLessThanOrEqual(box.right);
        expect(draft[index]!.height).toBeGreaterThanOrEqual(44);
      }
      await testInfo.attach(`all-mail-${theme}-${width}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
      if (theme === "light" && (width === 393 || width === 1440)) {
        await page.getByTestId("attention-list").evaluate(el => { el.scrollLeft = 0; });
        await page.screenshot({ path: testInfo.outputPath(`all-mail-${width}.png`) });
        await cards.first().getByTestId("attention-open").click();
        await expect(page.getByTestId("attention-detail").getByTestId("mail-origin")).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath(`all-mail-detail-${width}.png`) });
        await page.keyboard.press("Escape");
      }

      // Choosing a mailbox shows that mailbox alone: no status rows and no mailbox tags.
      await page.getByTestId("mailbox-status-row").nth(0).click();
      await expect(page.getByTestId("mailbox-status")).toHaveCount(0);
      await expect(page.getByTestId("mail-origin")).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }
}

for (const width of [390, 1280]) {
  test(`Mail range and inline search at ${width}px`, async ({ page }, testInfo) => {
    const errors = await open(page, width, "light", "full");
    const toolbar = page.getByRole("group", { name: "Mail shortcuts" });
    await expect(toolbar.getByRole("button", { name: "Inbox" })).toHaveText("Inbox");
    await expect(toolbar.getByRole("button", { name: "Drafts" })).toContainText("3");
    for (const name of ["Inbox", "Sent", "Drafts", "Compose"]) {
      await expect(toolbar.getByRole("button", { name })).toHaveCSS("border-radius", "9px");
    }
    const range = page.getByRole("button", { name: /Last 7 days synced/ });
    const brief = (await page.getByTestId("mail-brief").boundingBox())!;
    const tools = (await toolbar.boundingBox())!;
    const chip = (await range.boundingBox())!;
    expect(tools.width).toBeCloseTo(brief.width, 0);
    if (width >= 768) {
      expect(chip.x + chip.width).toBeGreaterThan(brief.x + brief.width - 34);
      expect(tools.height).toBeLessThanOrEqual(60);
    }
    await page.screenshot({ path: testInfo.outputPath(`mail-shortcuts-${width}.png`) });
    await range.click();
    const history = page.getByRole("dialog", { name: "Mail history" });
    await expect(history.getByText("How far back should One look for updates?")).toBeVisible();
    await history.getByRole("button", { name: "1 month" }).click();
    await expect(page.getByRole("button", { name: /Last 30 days synced/ })).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "Inbox" })).toHaveText("Inbox");
    await expect(toolbar.getByRole("button", { name: "Drafts" })).toContainText("3");
    const search = toolbar.getByRole("searchbox");
    await search.fill("shelving");
    await search.press("Enter");
    const results = page.getByRole("dialog", { name: "Search" });
    await expect(results.getByRole("heading", { name: "Search", exact: true })).toHaveCSS("font-size", "16px");
    await results.getByRole("button", { name: /Estimate for shelving/ }).click();
    await expect(results.getByRole("heading", { name: /Estimate for shelving/ })).toHaveCSS("font-size", "14px");
    await expect(results.getByTestId("brief-message-body")).toHaveCSS("font-size", "12px");
    await expect(results.getByText(/Could you confirm this by Friday/)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(search).toBeFocused();
    expect(errors).toEqual([]);
  });
}
