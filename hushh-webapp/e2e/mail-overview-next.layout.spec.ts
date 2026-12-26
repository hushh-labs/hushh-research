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
      "@/lib/agent/use-one-display-name": "e2e/fixtures/mail-overview-next-boundaries.ts",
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

/** Opens the other tab of the same page. */
const show = (page: Page, view: "overview" | "followups") =>
  page.evaluate((detail) => { window.dispatchEvent(new CustomEvent("view", { detail })); }, view);

const boxes = (page: Page | Locator, testId: string) =>
  page.getByTestId(testId).evaluateAll((elements) =>
    elements.map((element) => { const box = element.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom }; }).filter((box) => box.width));

async function openCardMenu(page: Page, card: Locator = page.getByTestId("attention-card").first()) {
  await card.getByTestId("attention-more").click();
}

/** "Why this?" is behind the dots of the row. */
async function openWhy(page: Page, card: Locator) {
  await openCardMenu(page, card);
  await page.getByRole("dialog").getByRole("button", { name: "Why this?" }).click();
}

/** The row itself, clear of the title and the buttons on it. */
const openRow = (card: Locator) => card.getByTestId("attention-open").click({ position: { x: 5, y: 5 } });

for (const width of [360, 375, 430, 768, 1024, 1280, 1600]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Overview ${theme} at ${width}px: sections, cards, reminders and dialogs`, async ({ page }, testInfo) => {
      const errors = await open(page, width, theme, "full");
      await expect(page.getByTestId("mail-brief")).toBeVisible();

      // Needs your attention, then Reminders, then Recent updates, and nothing from the old Overview above them.
      const headings = page.getByTestId("mail-brief").getByRole("heading", { level: 2 });
      // Six cards; the signed document waits on Prof. Sen, so it is in the Follow-ups tab and five need the owner.
      await expect(headings).toHaveText([/5 emails need you/, "Needs your attention", "Reminders", "Recent updates"]);
      await expect(page.getByText("From One")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Recent mail" })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

      const cards = await boxes(page.getByTestId("attention-list"), "attention-card");
      expect(cards).toHaveLength(4);
      await expect(page.getByTestId("show-all")).toHaveText("Show all 5");
      await show(page, "followups");
      await expect(headings).toHaveText(["1 waiting on someone else", "Follow-ups"]);
      await expect(page.getByTestId("followups-list").getByTestId("attention-title")).toHaveText(["Get the signed document"]);
      await show(page, "overview");

      await expect(page.getByTestId("attention-badge")).toHaveCount(0);
      await expect(page.getByTestId("attention-summary")).toHaveCount(0);
      await expect(page.getByTestId("attention-obligations")).toHaveCount(0);
      await expect(page.getByTestId("update-badge")).toHaveCount(0);

      // Reminders: two lines each, nearest first, with only Dismiss in sight. Add reminder brings up the calendar and the bell.
      const rows = page.getByTestId("reminder-row");
      await expect(rows).toHaveCount(5);
      await expect(rows.first().locator("[data-slot=title]")).toHaveText("Parcel from Cedar Kits arrives");
      await expect(rows.first().getByTestId("reminder-kicker")).toContainText("Delivery");
      await expect(page.getByTestId("reminder-remind")).toHaveCount(0);
      await page.getByTestId("add-reminder").click();
      await expect(rows.first().getByRole("button", { name: "Remind me about Parcel from Cedar Kits arrives" })).toBeVisible();
      for (const box of [...await boxes(page, "reminder-calendar"), ...await boxes(page, "reminder-remind"), ...await boxes(page, "reminder-dismiss")]) {
        expect(Math.min(box.height, box.width)).toBeGreaterThanOrEqual(44);
        expect(box.right).toBeLessThanOrEqual(width);
      }
      for (const box of await boxes(page, "reminder-row")) expect(box.height).toBeLessThanOrEqual(58);
      await page.getByTestId("add-reminder").click();
      await expect(page.getByTestId("reminder-calendar")).toHaveCount(0);
      await rows.first().getByTestId("reminder-open").click();
      await expect(rows.first().getByTestId("reminder-suggested-time")).toContainText("Suggested reminder");
      await expect(rows.first().getByTestId("reminder-view-email")).toBeVisible();
      await rows.first().getByTestId("reminder-open").click();
      await page.getByRole("button", { name: "Show all 6" }).click();
      await expect(rows).toHaveCount(6);
      await page.getByTestId("reminders-show-all").click();
      await expect(page.getByTestId("add-reminder")).toBeVisible();
      await expect(page.getByTestId("update-row")).toHaveCount(2);
      const firstUpdate = page.getByTestId("update-row").first();
      await firstUpdate.getByTestId("update-open").click({ position: { x: 5, y: 5 } });
      await expect(firstUpdate.getByRole("button", { name: "View conversation" })).toBeVisible();
      await expect(firstUpdate.getByRole("button", { name: "Thank Priya" })).toBeVisible();
      await firstUpdate.getByTestId("update-open").click({ position: { x: 5, y: 5 } });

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
    const sender = card.getByTestId("attention-sender").locator("span").first();
    const heading = card.getByTestId("attention-title");
    await expect(card.getByTestId("attention-meta")).toHaveText("2 tasks · overdue");
    await expect(sender).toHaveCSS("text-overflow", "ellipsis");
    // The row shortens a sender it has no room for; the detail never does.
    expect(await sender.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(width < 768);
    expect(await heading.evaluate((el) => {
      const css = getComputedStyle(el);
      return el.clientHeight <= 2 * parseFloat(css.lineHeight) + 1;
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
    await openRow(card);
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await openRow(card);
    await page.locator('[data-slot="sheet-overlay"][data-state="open"], [data-slot="dialog-overlay"][data-state="open"]')
      .click({ position: { x: 8, y: 8 } });
    await expect(dialog).toHaveCount(0);

    await openWhy(page, card);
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
      // Morning on a weekday: late at night "Later today" is not offered, and on a Sunday "Next week" is not.
      const now = new Date();
      now.setUTCHours(4, 30, 0, 0);
      while (now.getUTCDay() !== 3) now.setUTCDate(now.getUTCDate() + 1);
      await page.clock.setFixedTime(now);
      const errors = await open(page, width, theme, "full");
      await expect(page.getByTestId("attention-list").getByTestId("attention-card")).toHaveCount(4);

      // Snooze a card until tomorrow: it leaves, the count follows, nothing else changes.
      await expect(page.getByTestId("show-all")).toHaveText("Show all 5");
      const others = page.getByTestId("attention-list").getByTestId("attention-card").filter({ hasNotText: "Reply to the offer letter" });
      const first = (await others.first().getByTestId("attention-title").textContent())!;
      await openCardMenu(page, others.first());
      await page.getByTestId("card-snooze").click();
      await expect(page.getByRole("dialog").getByText("Later today")).toBeVisible();
      await expect(page.getByRole("dialog").getByText("Next week")).toBeVisible();
      await page.getByTestId("when-tomorrow").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByTestId("show-all")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "4 emails need you" })).toBeVisible();
      await expect(page.getByRole("heading", { name: first })).toHaveCount(0);

      // Dismiss another: it is not marked done, and the count falls again.
      await openCardMenu(page, others.first());
      await page.getByTestId("card-dismiss").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "3 emails need you" })).toBeVisible();
      await expect(page.getByTestId("attention-list").getByTestId("attention-card")).toHaveCount(3);

      // A due date becomes a reminder in two taps, listed with the others by its date.
      await openCardMenu(page, page.getByTestId("attention-card").filter({ hasText: "Reply to the offer letter" }));
      await page.getByTestId("card-remind").click();
      await page.getByTestId("when-suggested").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByTestId("reminders-show-all")).toHaveText("Show all 7");
      await expect(page.getByTestId("reminder-row").filter({ hasText: "Reply to the offer letter" }).getByTestId("reminder-time")).toBeVisible();

      // The bell on a suggestion: the row now shows when.
      await page.getByTestId("add-reminder").click();
      const offer = page.getByTestId("reminder-row").filter({ hasText: "Offer reply deadline" });
      await offer.getByTestId("reminder-remind").click();
      await page.getByTestId("when-suggested").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(offer.getByTestId("reminder-time")).toBeVisible();

      // Add a reminder of one's own.
      await page.getByTestId("write-reminder").click();
      await page.getByTestId("add-reminder-title").fill("Call the bank");
      const later = new Date(now.getTime() + 5 * 86_400_000);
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
      await expect(page.getByLabel("Needs your attention").getByText("One is looking over your mail")).toBeVisible();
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

// The first load in steps, measured the way a real load is: by the browser's own record of what it had to move.
for (const width of [360, 390, 768, 1280]) {
  for (const scenario of ["stages", "today"]) {
    test(`Nothing on screen moves while Mail loads in stages at ${width}px (${scenario})`, async ({ page }, info) => {
      await page.addInitScript(() => {
        const moved: string[] = [];
        (window as unknown as { moved: string[] }).moved = moved;
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as (PerformanceEntry & { sources: { node?: Node; previousRect: DOMRect; currentRect: DOMRect }[] })[]) {
            for (const { node, previousRect: a, currentRect: b } of entry.sources) {
              const far = a.width && b.width ? Math.round(Math.hypot(b.x - a.x, b.y - a.y)) : 0;
              if (far) moved.push(`${document.documentElement.dataset.step ?? "0"}: ${far}px ${(node?.textContent ?? "").slice(0, 40)}`);
            }
          }
        }).observe({ type: "layout-shift", buffered: true });
      });
      const errors = await open(page, width, "light", scenario);
      // Tall enough that nothing can move unseen below the fold.
      await page.setViewportSize({ width, height: 2000 });
      await expect(page.getByRole("heading", { name: "Needs your attention" })).toBeVisible();
      const card = page.getByTestId("attention-list").getByTestId("attention-card");
      const step = async (name: number) => {
        await page.evaluate((name) => {
          document.documentElement.dataset.step = String(name);
          window.dispatchEvent(new CustomEvent("stage", { detail: name }));
        }, name);
        await page.waitForTimeout(120);
        await page.screenshot({ path: info.outputPath(`load-${scenario}-${width}-${name}.png`) });
      };
      await page.evaluate(() => { (window as unknown as { moved: string[] }).moved.length = 0; });
      for (const name of [1, 2, 3, 4] as const) await step(name);
      // What the first answer has is there at once.
      const early = { first: await card.first().textContent(), updates: await page.getByTestId("update-row").count(), due: await page.getByText("Pay the deposit").count() };
      for (const name of [5, 6, 7, 8] as const) await step(name);
      expect(await page.evaluate(() => (window as unknown as { moved: string[] }).moved)).toEqual([]);
      expect(early.first).toContain("Reply to request 5");
      expect(early.updates).toBeGreaterThan(0);
      expect(early.due).toBe(scenario === "today" ? 1 : 0);

      // An ordinary first load ends with full lists that say how much more there is.
      await expect(card).toHaveCount(4);
      await expect(card.first()).toContainText("Reply to request 5");
      await expect(page.getByTestId("update-row")).toHaveCount(5);
      await expect(page.getByTestId("brief-kept-note")).toBeVisible();
      for (const id of ["attention-new", "reminders-new"]) await expect(page.getByTestId(id)).toHaveCount(0);
      // Only something urgent that found no free row is announced: here a locked account.
      await expect(page.getByTestId("updates-new")).toHaveText("1 new");
      await page.getByTestId("updates-new").click();
      await expect(page.getByTestId("update-row").first()).toContainText("Account locked after sign-in attempts");
      // Asked for all of them, they come in their right order.
      await page.getByTestId("reminders-show-all").click();
      const days = await page.getByTestId("reminders-list").getByRole("listitem").count();
      expect(days).toBeGreaterThan(5);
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

// One list, in order, whatever is in it: everything on a row has its column, and nothing is cut.
for (const width of [360, 390, 768, 1280]) {
  for (const [scenario, count] of [["few", 1], ["three", 3], ["full", 5], ["dense", 8]] as const) {
    test(`Needs your attention and Follow-ups are tidy lists of ${count} at ${width}px`, async ({ page }, info) => {
      const errors = await open(page, width, "light", scenario);
      if (count === 8) await page.getByTestId("show-all").click();
      // What the owner has to do, then what waits on someone else: one kind of row.
      const list = page.getByTestId("mail-brief");
      await expect(list.getByTestId("attention-card")).toHaveCount(count);
      const read = () => list.getByTestId("attention-card").filter({ visible: true }).evaluateAll((cards) => cards.map((card) => {
        const of = (id: string) => {
          const node = card.dataset.testid === id ? card : card.querySelector(`[data-testid="${id}"]`)!;
          const box = node.getBoundingClientRect();
          return { left: Math.round(box.left), right: Math.round(box.right), top: Math.round(box.top), bottom: Math.round(box.bottom), width: box.width, height: box.height, whole: node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1 };
        };
        return {
          list: card.closest("ul")!.dataset.testid, row: of("attention-card"), sender: of("attention-sender"), title: of("attention-title"), due: of("attention-meta"),
          face: of("attention-sender-avatar"), more: of("attention-more"), action: of("attention-action"), buttons: card.querySelectorAll("button").length,
        };
      }));
      const rows = await read();
      await show(page, "followups");
      await expect(page.getByTestId("mail-followups")).toBeVisible();
      rows.push(...await read());
      expect(rows).toHaveLength(count);
      const one = (pick: (row: (typeof rows)[number]) => number, name: string) => expect(new Set(rows.map(pick)).size, name).toBe(1);
      one((row) => row.sender.left, "senders start on one edge");
      one((row) => row.face.left, "pictures start on one edge");
      one((row) => row.more.right, "dots end on one edge");
      for (const [index, { row, face, sender, title, due, more, action, buttons }] of rows.entries()) {
        expect([title.left, due.left]).toEqual([sender.left, sender.left]);
        // Who, then what it is, then one button and the dots. Nothing else: the row, its title, and those two.
        expect(buttons).toBe(4);
        expect(face.right).toBeLessThan(sender.left);
        expect(sender.top - row.top, "room above the sender").toBeGreaterThanOrEqual(12);
        expect(action.left).toBeGreaterThanOrEqual(due.right);
        expect(more.left).toBeGreaterThanOrEqual(action.right);
        expect(more.right).toBeLessThanOrEqual(row.right);
        expect(more.top).toBe(action.top);
        // Beside the words where there is room, and under them on a phone.
        if (width < 768) expect(more.top).toBeGreaterThanOrEqual(title.bottom);
        else expect(Math.abs(more.top + more.bottom - row.top - row.bottom)).toBeLessThanOrEqual(3);
        expect(due.whole, "the date is whole").toBe(true);
        for (const target of [more, action]) expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44);
        if (index && rows[index]!.list === rows[index - 1]!.list) expect(row.top - rows[index - 1]!.row.bottom, "one line between rows").toBeLessThanOrEqual(2);
      }
      expect(rows[0]!.row.width).toBeCloseTo((await page.getByTestId("mail-brief").boundingBox())!.width - 2, 0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.setViewportSize({ width, height: 1400 });
      await page.screenshot({ path: info.outputPath(`attention-${count}-${width}.png`) });
      expect(errors).toEqual([]);
    });
  }
}

// The title, the row menu, Why this and an update all open the same conversation, inside the app.
for (const [width, theme] of [[390, "light"], [390, "dark"], [1280, "light"], [1280, "dark"]] as const) {
  test(`An email's conversation opens in the app at ${width}px ${theme}`, async ({ page }, info) => {
    const errors = await open(page, width, theme, "full");
    const card = page.getByTestId("attention-card").first();
    const link = page.getByRole("dialog").getByRole("button", { name: "View conversation" });
    for (const [name, go] of [
      ["title", () => card.getByTestId("attention-thread").click()],
      ["menu", async () => { await openCardMenu(page); await link.click(); }],
      ["why", async () => { await openWhy(page, card); await link.first().click(); }],
      ["update", () => page.getByTestId("update-row").first().locator('[data-slot="title"]').click()],
    ] as const) {
      await go();
      const dialog = page.getByRole("dialog", { name: "Conversation" });
      await expect(dialog.getByText("The email this came from"), name).toBeVisible();
      await expect(dialog.getByText("Thanks Maya, I will look today."), name).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Back" })).toHaveCount(name === "why" ? 1 : 0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: info.outputPath(`thread-${name}-${width}-${theme}.png`) });
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }
    expect(errors).toEqual([]);
  });
}

// All Mail: every readable mailbox together, each item marked with the mailbox it belongs to, no list of mailboxes, and a mailbox
// that could not be read named without hiding the others.
for (const width of [360, 393, 768, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`All Mail ${theme} at ${width}px names each mailbox and keeps the sender readable`, async ({ page }, testInfo) => {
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

      // One mailbox's card and the other's are told apart. Each action describes its own mailbox.
      const cards = page.getByTestId("attention-card");
      const count = await cards.count();
      expect(count).toBeGreaterThanOrEqual(2);
      await expect(cards.getByTestId("mail-origin")).toHaveCount(0);
      const firstTwo: string[] = [];
      const mailboxColors = new Set<string>();
      await show(page, "followups");
      for (const card of await page.getByTestId("followups-list").getByTestId("attention-card").all()) {
        const sender = card.getByTestId("attention-sender");
        const shown = await sender.getByTestId("attention-mailbox").innerText();
        // The address is whole, and the sender beside it keeps enough room to be read.
        const cut = await sender.evaluate((line) => { const [name, , box] = [...line.children] as HTMLElement[]; return { name: name!.clientWidth, whole: name!.scrollWidth, line: line.clientWidth, box: box!.scrollWidth - box!.clientWidth }; });
        expect(cut.box, shown).toBeLessThanOrEqual(1);
        expect(cut.name).toBeGreaterThanOrEqual(Math.min(cut.whole, cut.line * 0.35));
        const senderAvatar = card.getByTestId("attention-sender-avatar");
        await expect(senderAvatar.locator('[data-person-avatar="initials"]')).toHaveText(/^[\p{L}\p{N}]\p{M}*$/u);
        await expect(card.getByTestId("attention-mailbox-avatar")).toHaveCount(0);
        await openRow(card);
        const mailboxAvatar = page.getByTestId("attention-detail").getByTestId("attention-mailbox-avatar");
        const origin = page.getByTestId("attention-detail").getByTestId("mail-origin");
        await expect(origin.getByText("Mailbox", { exact: true })).toBeVisible();
        const mailbox = (await origin.innerText()).replace(/^Mailbox\s*/, "").trim();
        await expect(mailboxAvatar.locator('[data-person-avatar="initials"]')).toHaveText("N");
        await expect(mailboxAvatar.locator("img")).toHaveCount(0);
        mailboxColors.add(await mailboxAvatar.evaluate(node => getComputedStyle(node).backgroundColor));
        await expect(page.getByTestId("attention-detail").getByRole("button", { name: new RegExp(mailbox.replaceAll(".", "\\.")) })).toBeVisible();
        expect(shown).toContain(mailbox);
        firstTwo.push(mailbox);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("attention-detail")).toHaveCount(0);
        for (const control of ["attention-open", "attention-more", "attention-action"]) {
          await expect(card.getByTestId(control)).toHaveAccessibleDescription(`Mailbox: ${mailbox}`);
        }
      }
      expect(new Set(firstTwo)).toEqual(new Set(["neha@hushh.ai", "neha.personal@example.com"]));
      expect(mailboxColors.size).toBe(2);
      const legacy = cards.filter({ hasText: "Confirm the venue booking" });
      await expect(legacy.getByTestId("attention-sender-avatar").locator("img")).toHaveCount(0);
      await show(page, "overview");
      for (const row of await page.getByTestId("update-row").all()) {
        await row.getByTestId("update-open").click({ position: { x: 5, y: 5 } });
        await expect(row.getByTestId("mail-origin")).toHaveCount(1);
      }
      for (const row of await page.getByTestId("reminder-row").all()) {
        await row.getByTestId("reminder-open").click();
        await expect(row.getByTestId("mail-origin")).toHaveCount(1);
      }

      // A mailbox tag never pushes an action off its card or out of the screen.
      const card = await boxes(page, "attention-card");
      const draft = await boxes(page, "attention-action");
      for (const [index, box] of card.entries()) {
        expect(box.right).toBeLessThanOrEqual(width);
        expect(draft[index]!.right).toBeLessThanOrEqual(box.right);
        expect(draft[index]!.height).toBeGreaterThanOrEqual(44);
      }
      await testInfo.attach(`all-mail-${theme}-${width}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
      if (theme === "light" && (width === 393 || width === 1440)) {
        await page.screenshot({ path: testInfo.outputPath(`all-mail-${width}.png`) });
        await openRow(cards.first());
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
  test(`Mail range at ${width}px`, async ({ page }, testInfo) => {
    const errors = await open(page, width, "light", "full");
    // Folders, search and writing are in the Inbox.
    await expect(page.getByRole("group", { name: "Mail shortcuts" })).toHaveCount(0);
    const range = page.getByRole("button", { name: /Last 7 days synced/ });
    const brief = (await page.getByTestId("mail-brief").boundingBox())!;
    const chip = (await range.boundingBox())!;
    if (width >= 768) {
      // At the right of the banner, just clear of the mark that hides it.
      const close = (await page.getByRole("button", { name: "Hide banner" }).boundingBox())!;
      expect(chip.x + chip.width).toBeLessThanOrEqual(close.x);
      expect(chip.x + chip.width).toBeGreaterThan(brief.x + brief.width - 46);
    }
    await page.screenshot({ path: testInfo.outputPath(`mail-range-${width}.png`) });
    await range.click();
    const history = page.getByRole("dialog", { name: "Mail history" });
    await expect(history.getByText("How far back should One look for updates?")).toBeVisible();
    await history.getByRole("button", { name: "1 month" }).click();
    await expect(page.getByRole("button", { name: /Last 30 days synced/ })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

for (const width of [360, 390, 768, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Recent updates fills and then stays still through a slow check at ${width}px (${theme})`, async ({ page }, info) => {
      const errors = await open(page, width, theme, "slow");
      const list = page.getByTestId("updates-list");
      await expect(page.getByRole("heading", { name: "Needs your attention" })).toBeVisible();
      // Every change to the list from the first line to the end of the check.
      await page.evaluate(() => {
        const seen: string[] = [];
        (window as unknown as { seen: string[] }).seen = seen;
        const read = () => {
          const rows = [...document.querySelectorAll('[data-testid="update-row"]')].map((row) => row.querySelector("[data-slot=title]")!.textContent);
          const next = rows.join("|");
          if (next !== seen.at(-1)) seen.push(next);
        };
        read();
        new MutationObserver(read).observe(document.body, { childList: true, subtree: true });
      });
      await expect(list.getByTestId("update-row")).toHaveCount(5);
      const top = (await list.boundingBox())!.y;
      await expect(page.getByTestId("updates-pager")).toContainText("Showing 5 of 30", { timeout: 8000 });
      const seen = (await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).filter(Boolean);
      expect(seen.every((rows, index) => !index || rows.startsWith(seen[index - 1]!)), "a row once drawn keeps its place").toBe(true);
      expect((await list.boundingBox())!.y).toBeCloseTo(top, 0);

      const rows = list.getByTestId("update-row");
      await page.getByTestId("updates-more").click();
      await page.getByTestId("updates-fewer").click();
      await expect(rows.first()).toContainText("Account locked after sign-in attempts");
      await expect(rows.first().locator("[data-tone]")).toHaveAttribute("data-tone", "warning");
      const sizes = await rows.evaluateAll((elements) => elements.map((element) => {
        const row = element.getBoundingClientRect();
        const title = element.querySelector("[data-slot=title]")!.getBoundingClientRect();
        const time = element.querySelector("time")!.getBoundingClientRect();
        const dismiss = element.querySelector('[data-testid="update-dismiss"]')!.getBoundingClientRect();
        return { height: row.height, clear: title.right <= time.left && time.right <= dismiss.left + 1, target: Math.min(dismiss.width, dismiss.height), inside: dismiss.right <= row.right + 1 };
      }));
      for (const size of sizes) {
        expect(size.height).toBeLessThanOrEqual(58);
        expect(size.clear && size.inside).toBe(true);
        expect(size.target).toBeGreaterThanOrEqual(44);
      }
      await page.getByRole("heading", { name: "Recent updates" }).evaluate((node) => node.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: info.outputPath(`updates-${width}-${theme}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

      await rows.nth(1).getByTestId("update-open").click({ position: { x: 5, y: 5 } });
      await expect(rows.nth(1).getByRole("button", { name: "View conversation" })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`updates-open-${width}-${theme}.png`) });
      await rows.nth(1).getByTestId("update-open").click({ position: { x: 5, y: 5 } });
      await page.getByTestId("updates-clear").click();
      await expect(page.getByTestId("update-row")).toHaveCount(0);
      await page.getByRole("button", { name: "Undo" }).click();
      await expect(rows).toHaveCount(5);
      expect(errors).toEqual([]);
    });
  }
}

for (const width of [360, 390, 768, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Reminders and Recent updates are the same size, row for row, at ${width}px (${theme})`, async ({ page }, info) => {
      const errors = await open(page, width, theme, "busy");
      await expect(page.getByTestId("updates-pager")).toHaveText(/^Showing 5 of /);
      await expect(page.getByTestId("reminders-pager")).toHaveText(/^Showing 5 of 6/);
      const measure = (list: string) => page.getByTestId(list).evaluate((node) => {
        const round = (value: number) => Math.round(value * 10) / 10;
        const card = node.parentElement!;
        const box = card.getBoundingClientRect();
        const type = (element: Element) => { const own = getComputedStyle(element); return [own.fontSize, own.lineHeight, own.fontWeight, own.color].join(" "); };
        const at = (element: Element) => { const own = element.getBoundingClientRect(); return [round(own.left - box.left), round(own.width), round(own.height)]; };
        const [title, note, footer, own] = [node.querySelector("[data-slot=title]")!, node.querySelector("[data-slot=note]")!, card.lastElementChild!, getComputedStyle(card)];
        return {
          card: [box.left, box.width, box.height].map(round), corner: own.borderRadius, edge: own.border, fill: own.backgroundColor, shadow: own.boxShadow,
          rows: [...node.children].map((row) => round(row.getBoundingClientRect().height)),
          icon: at(node.querySelector("[data-tone]")!),
          title: [round(title.getBoundingClientRect().left - box.left), type(title)],
          note: type(note),
          padding: getComputedStyle(node.querySelector("button")!).padding,
          dismiss: at(node.querySelector("[data-testid$=dismiss]")!),
          footer: [at(footer), type(footer.firstElementChild!), round(footer.lastElementChild!.getBoundingClientRect().right - box.left)],
        };
      });
      const [reminders, updates] = [await measure("reminders-list"), await measure("updates-list")];
      expect(reminders).toEqual(updates);
      // The last button of each heading ends on the same edge.
      const right = async (id: string) => { const box = (await page.getByTestId(id).boundingBox())!; return box.x + box.width; };
      expect(await right("reminders-show-all")).toBeCloseTo(await right("updates-clear"), 0);
      expect(await right("add-reminder")).toBeLessThan(await right("reminders-show-all"));

      const section = page.getByTestId("reminders-section");
      const [first, last] = [(await section.boundingBox())!, (await page.getByRole("region", { name: "Recent updates" }).boundingBox())!];
      expect(last.y + last.height - first.y, "both fit one tall screen").toBeLessThanOrEqual(987);
      if (width < 768) for (const button of await section.getByRole("button").all()) {
        expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await section.evaluate((node) => node.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: info.outputPath(`lists-${width}-${theme}.png`) });
      await page.getByTestId("reminder-open").first().click();
      await page.screenshot({ path: info.outputPath(`lists-open-${width}-${theme}.png`) });
      expect(errors).toEqual([]);
    });
  }
}

for (const width of [360, 390, 768, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`A card at ${width}px ${theme} is dismissed from its menu with Undo, and Why this? is set out in rows`, async ({ page }, testInfo) => {
      const errors = await open(page, width, theme, "full");
      // This one waits on Prof. Sen, so dismissing it leaves the number alone.
      await show(page, "followups");
      const cards = page.getByTestId("followups-list").getByTestId("attention-card");

      const title = (await cards.first().getByTestId("attention-title").textContent())!;
      const avatar = cards.first().getByTestId("attention-sender-avatar");
      await expect(avatar.locator('[data-person-avatar="initials"]')).toHaveText("P");
      await expect(avatar.locator('[data-person-avatar="initials"]')).toHaveCSS("font-size", "16px");
      await page.screenshot({ path: testInfo.outputPath(`needs-you-${width}-${theme}.png`) });
      await openWhy(page, cards.first());
      const why = page.getByTestId("brief-why");
      await expect(why.getByRole("term")).toHaveText(["Owed", "Due", "Important", "Mailbox"]);
      await expect(why.getByText(/^Prof\. Sen · .* · 7:57 AM$/)).toBeVisible();
      const edges = await why.getByRole("definition").evaluateAll((rows) => rows.map((row) => Math.round(row.getBoundingClientRect().left)));
      expect(new Set(edges).size, "every answer starts on one edge").toBe(1);
      await page.waitForTimeout(400);
      await page.screenshot({ path: testInfo.outputPath(`why-${width}-${theme}.png`) });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      await openCardMenu(page, cards.first());
      await page.screenshot({ path: testInfo.outputPath(`card-menu-${width}-${theme}.png`) });
      await page.getByTestId("card-dismiss").click();
      await expect(page.getByRole("heading", { name: title })).toHaveCount(0);
      await show(page, "overview");
      await expect(page.getByRole("heading", { name: "5 emails need you" })).toBeVisible();
      await expect(page.getByTestId("show-all")).toHaveText("Show all 5");
      await page.getByRole("button", { name: "Undo" }).click();
      await expect(page.getByRole("heading", { name: "5 emails need you" })).toBeVisible();
      await show(page, "followups");
      await expect(cards.first().getByTestId("attention-title")).toHaveText(title);
      expect(errors).toEqual([]);
    });
  }
}

// Mail that One has listed and not read is counted under the cards, with one press to have it read.
for (const width of [390, 1280]) {
  test(`Mail that waits is counted at ${width}px, with a button big enough to touch`, async ({ page }, testInfo) => {
    const errors = await open(page, width, "light", "waiting");
    const notice = page.getByRole("status").filter({ hasText: "29 emails not read yet" });
    await expect(notice).toBeVisible();
    const button = notice.getByRole("button", { name: "Read now" });
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await notice.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: testInfo.outputPath(`waiting-${width}.png`) });
    expect(errors).toEqual([]);
  });
}
