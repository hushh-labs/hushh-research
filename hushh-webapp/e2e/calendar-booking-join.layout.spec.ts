import { expect, test, type Locator, type Page } from "./helpers/test";
import path from "node:path";
import { calendarBoardDayFixture } from "./fixtures/calendar-board-day";
import { openFixture, qaNow, registerCalendarConnectedFixture, screenshotDirectory } from "./fixtures/calendar-connected-workspace-harness";

registerCalendarConnectedFixture();

async function chooseAccount(page: Page, email: string) {
  await page.getByRole("button", { name: /^Show schedule for/ }).click();
  await page.getByRole("menuitemradio", { name: new RegExp(email) }).click();
}
async function openFirstSlot(page: Page) {
  const toggle = page.getByRole("button", { name: "Find free time" });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  const free = page.getByRole("region", { name: "Free time" });
  await expect(free.locator('svg[data-calendar-art="quick-pick"]')).toBeVisible();
  await expect(free.getByRole("combobox", { name: "Duration", exact: true })).toContainText("30 min");
  const slot = free.locator("button[data-opening]").first();
  await slot.click();
  await expect(slot).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("dialog", { name: "Schedule meeting" })).toHaveCount(0);
  const start = (await slot.getAttribute("data-opening"))!;
  const confirm = free.getByRole("button", { name: "Schedule meeting", exact: true });
  await expect(confirm).toHaveAttribute("data-book-start", start);
  await confirm.click();
  return Number(start);
}

async function chooseBookingOption(page: Page, dialog: Locator, label: string, option: string | RegExp) {
  await dialog.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: typeof option === "string" }).click();
}

test("booking dropdown arrows have a consistent responsive inset", async ({ page }, testInfo) => {
  const { errors, unexpectedRequests } = await openFixture(page, 393, false, "busy", false, true);
  await openFirstSlot(page);
  const dialog = page.getByRole("dialog", { name: "Schedule meeting" });
  await expect(dialog).toHaveAttribute("data-connect-type-scale", "page");
  const titleHeading = dialog.getByRole("heading", { name: "Schedule meeting" });
  await expect(titleHeading).toHaveCSS("font-size", "20px");
  await expect(titleHeading).toHaveCSS("font-weight", "600");
  await expect(titleHeading).toHaveCSS("line-height", "28px");
  await expect(dialog.getByRole("button", { name: "Schedule meeting" })).toHaveCSS("font-weight", "550");
  await expect(dialog.getByPlaceholder("Project planning meeting").locator("..")).toHaveCSS("font-size", "14px");
  for (const width of [320, 393, 480, 481, 620, 621, 767, 768, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    await page.screenshot({ animations: "disabled" });
    // Inputs keep 16px up to the app's phone breakpoint, so iOS never zooms on focus.
    for (const label of ["Calendar", "Where"]) {
      const select = dialog.getByRole("combobox", { name: label, exact: true });
      await select.scrollIntoViewIfNeeded();
      await expect(select).toHaveCSS("font-family", /Google Sans Flex/);
      await expect(select).toHaveCSS("font-size", width <= 767 ? "16px" : "14px");
      await expect(select).toHaveCSS("line-height", width <= 767 ? "24px" : "21px");
      await expect(select).toHaveCSS("font-weight", "400");
      const selectBounds = (await select.boundingBox())!;
      const chevron = select.locator("svg").last();
      const chevronBounds = (await chevron.boundingBox())!;
      expect(selectBounds.height).toBeGreaterThanOrEqual(44);
      await expect(select).toHaveCSS("padding-inline-end", "12px");
      const border = await select.evaluate(element => parseFloat(getComputedStyle(element).borderInlineEndWidth));
      expect(selectBounds.x + selectBounds.width - chevronBounds.x - chevronBounds.width, `${label} inset at ${width}px`).toBeCloseTo(12 + border, 0);
      expect(Math.abs(selectBounds.y + selectBounds.height / 2 - chevronBounds.y - chevronBounds.height / 2)).toBeLessThanOrEqual(1);
      const labelRight = await select.locator("span.truncate").last().evaluate(element => element.getBoundingClientRect().right);
      expect(labelRight).toBeLessThanOrEqual(chevronBounds.x);
      await expect(chevron).toHaveAttribute("aria-hidden", "true");
      await expect(chevron).toHaveCSS("pointer-events", "none");
    }
    const title = dialog.getByPlaceholder("Project planning meeting");
    await expect(title).toHaveCSS("font-size", width <= 767 ? "16px" : "14px");
    await expect(title).toHaveCSS("line-height", width <= 767 ? "24px" : "21px");
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  }
  await chooseBookingOption(page, dialog, "Calendar", /qa-work@example\.com/);
  await chooseBookingOption(page, dialog, "Where", "In person");
  await expect(dialog.getByLabel("Location", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "Calendar", exact: true })).toContainText("qa-work@example.com");
  await expect(dialog.locator("p").filter({ hasText: "qa-work@example.com" })).toHaveCount(0);
  for (const width of [393, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `calendar-booking-dropdowns-${testInfo.project.name}-${width}.png`) });
  }
  expect(errors).toEqual([]); expect(unexpectedRequests).toEqual([]);
});

test("Schedule confirms the selected time for account B and refreshes its event and free time", async ({ page }) => {
  const { errors, unexpectedRequests } = await openFixture(page, 393, false, "busy", false, true);
  await page.getByTestId("calendar-fixture-authorize").dispatchEvent("click");

  await page.getByRole("button", { name: /^QA Client Call 1/ }).click();
  const joinTrigger = page.getByRole("dialog").getByRole("link", { name: /^Join /});
  const handoff = new URL((await joinTrigger.getAttribute("href"))!);
  expect(handoff.origin + handoff.pathname).toBe("https://accounts.google.com/AccountChooser");
  expect(handoff.searchParams.get("Email")).toBe("qa-work@example.com");
  expect(handoff.searchParams.get("continue")).toBe("https://meet.google.com/abc-defg-hij?authuser=qa-work%40example.com");
  await expect(joinTrigger).toHaveAttribute("target", "_blank");
  await page.keyboard.press("Escape");

  let created: Record<string, unknown> | null = null;
  let reviewed: Record<string, unknown> | null = null;
  let execution: Record<string, unknown> | null = null;
  // A read right after a change asks the hub for a fresh copy (`?refresh=1`), so the route accepts a query.
  await page.route(/\/api\/one\/calendar\/board\/day(\?.*)?$/, route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    const board = calendarBoardDayFixture({
      day: String(body.date), zone: String(body.time_zone), durationMinutes: Number(body.duration_minutes),
      now: qaNow, busy: true,
      instant: (day, clock) => Date.parse(`${day}T${clock}:00+05:30`),
    });
    if (created) {
      const destination = board.accounts.find(account => account.account_id === "work")!;
      destination.events.push({
        account_id: "work", id: "created-bug-bash", calendar_id: "primary", title: String(created.title),
        etag: "created-etag", start: { dateTime: String(created.start_at) }, end: { dateTime: String(created.end_at) },
        organizer: { email: "qa-work@example.com" }, can_decline: false, attendees: [],
      });
      destination.free_windows = [];
      board.shared_free_windows = [];
    }
    return route.fulfill({ json: board });
  });
  await page.route("**/api/one/calendar/proposals", route => {
    reviewed = route.request().postDataJSON() as Record<string, unknown>;
    return route.fulfill({ json: {
      proposal_id: "gcal_browser_review", expires_at: "2030-01-01T00:00:00Z", confirmation_required: true,
      plan: { ...reviewed, board_conflicts: [], board_accounts: [
        { account_id: "default", account_email: "qa-owner@example.com", binding: ["default"], calendar_ids: ["primary"] },
        { account_id: "work", account_email: "qa-work@example.com", binding: ["work"], calendar_ids: ["primary"] },
        { account_id: "projects", account_email: "qa-projects@example.com", binding: ["projects"], calendar_ids: ["primary"] },
      ] },
    } });
  });
  await page.route("**/api/one/calendar/proposals/execute", route => {
    execution = route.request().postDataJSON() as Record<string, unknown>;
    created = reviewed;
    return route.fulfill({ json: { action: "create", event: { id: "created-bug-bash", title: "Bug Bash", conference_status: "pending" } } });
  });

  await chooseAccount(page, "qa-work@example.com");
  const selectedStart = await openFirstSlot(page);
  const dialog = page.getByRole("dialog", { name: "Schedule meeting" });
  await expect(dialog.getByRole("combobox", { name: "Calendar", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("combobox", { name: "Time zone" })).toHaveCount(0);
  await expect.poll(() => dialog.locator("[data-photo-source=hussh] img").evaluate(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0)).toBe(true);
  // Date, Start and End: End takes the place Duration had.
  await expect(dialog.getByLabel("End", { exact: true })).toBeVisible();
  // The full-width date sits above Start on mobile, and both remain inside the dialog.
  const dialogBox = (await dialog.boundingBox())!;
  const dateBox = (await dialog.getByLabel("Date", { exact: true }).boundingBox())!;
  const startBox = (await dialog.getByLabel("Start", { exact: true }).boundingBox())!;
  expect(dateBox.y + dateBox.height).toBeLessThanOrEqual(startBox.y);
  expect(startBox.x + startBox.width).toBeLessThanOrEqual(dialogBox.x + dialogBox.width);
  await dialog.getByLabel("Title").fill("Bug Bash");
  await dialog.getByRole("combobox", { name: "Guests" }).fill("guest@example.com");
  await dialog.getByRole("combobox", { name: "Guests" }).press("Enter");
  const schedule = dialog.getByRole("button", { name: "Schedule meeting", exact: true });
  const mobileBounds = (await dialog.boundingBox())!;
  expect(mobileBounds.x).toBeGreaterThanOrEqual(0);
  expect(mobileBounds.y).toBeGreaterThanOrEqual(0);
  expect(mobileBounds.x + mobileBounds.width).toBeLessThanOrEqual(393);
  expect(mobileBounds.y + mobileBounds.height).toBeLessThanOrEqual(950);
  expect(await schedule.evaluate(button => button.scrollWidth)).toBeLessThanOrEqual(await schedule.evaluate(button => button.clientWidth));
  await schedule.click();
  await expect.poll(() => execution).toMatchObject({ proposal_id: "gcal_browser_review", account_id: "work" });
  await expect(dialog).toHaveCount(0);
  // Google confirmed the event, so the day reads again: the booked time is no longer an opening.
  await expect(page.getByRole("button", { name: /^Bug Bash/ })).toBeVisible();
  const free = page.getByRole("region", { name: "Free time" });
  await expect(free).toBeVisible();
  await expect(free.locator("button[data-opening], [data-book-start]")).toHaveCount(0);
  expect(created).toMatchObject({
    start_at: new Date(selectedStart).toISOString(),
    end_at: new Date(selectedStart + 30 * 60_000).toISOString(),
  });
  expect(created).toMatchObject({ account_id: "work", checked_account_ids: ["default", "work", "projects"], title: "Bug Bash", meeting_type: "google_meet", attendees: ["guest@example.com"], send_updates: true });
  expect(unexpectedRequests).toEqual([]);
  expect(errors).toEqual([]);
});

for (const width of [320, 393]) {
  test(`booking fields and guest controls remain reachable in a short viewport at ${width}px`, async ({ page }) => {
    const { errors, unexpectedRequests } = await openFixture(page, width, false, "busy", false, true);
    await page.setViewportSize({ width, height: 620 });
    await chooseAccount(page, "qa-work@example.com");
    await openFirstSlot(page);
    const dialog = page.getByRole("dialog", { name: "Schedule meeting" });
    await expect.poll(() => dialog.evaluate(element => element.getAnimations().filter(animation => animation.playState === "running").length)).toBe(0);
    const guest = `${"calendar-guest-".repeat(4)}@a-long-guest-domain.example.test`;
    await dialog.getByRole("combobox", { name: "Guests" }).fill(guest);
    await dialog.getByRole("combobox", { name: "Guests" }).press("Enter");
    await dialog.getByRole("combobox", { name: "Guests" }).press("Escape");
    await expect(dialog.getByRole("listbox", { name: "People" })).toHaveCount(0);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    const body = dialog.locator("[data-calendar-booking-body]");
    const actions = dialog.locator("[data-calendar-booking-actions]");
    const header = dialog.locator('[data-slot="dialog-header"]');
    const assertHitTarget = async (locator: ReturnType<typeof dialog.getByRole>) => {
      await locator.scrollIntoViewIfNeeded();
      expect(await locator.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })).toBe(true);
    };
    for (const keyboardHeight of [0, 220]) {
      await page.evaluate(height => {
        document.documentElement.classList.toggle("kb-open", height > 0);
        document.documentElement.style.setProperty("--kb-height", `${height}px`);
        document.documentElement.style.setProperty("--app-safe-area-top-effective", "44px");
      }, keyboardHeight);
      await page.screenshot({ animations: "disabled" });
      const frame = (await dialog.boundingBox())!;
      const headerAtOpen = (await header.boundingBox())!;
      expect(headerAtOpen.y - frame.y).toBeLessThan(32);
      expect(frame.y).toBeGreaterThanOrEqual(16);
      expect(frame.y + frame.height).toBeLessThanOrEqual(620 - keyboardHeight);
      await assertHitTarget(dialog.getByRole("button", { name: `Remove ${guest}` }));
      await dialog.getByRole("textbox", { name: "Description" }).fill("Meeting notes.\n".repeat(12));
      await assertHitTarget(dialog.locator("textarea"));
      const lastField = (await dialog.locator("textarea").boundingBox())!;
      const footer = (await actions.boundingBox())!;
      expect(lastField.y + lastField.height).toBeLessThanOrEqual(footer.y + 1);
      await page.screenshot({ animations: "disabled" });
      const headerBeforeScroll = (await header.boundingBox())!;
      const actionsBeforeScroll = (await actions.boundingBox())!;
      await body.evaluate(element => { element.scrollTop = 0; });
      expect((await header.boundingBox())!.y).toBe(headerBeforeScroll.y);
      expect((await actions.boundingBox())!.y).toBe(actionsBeforeScroll.y);
      for (const field of [dialog.getByLabel("Date", { exact: true }), dialog.getByLabel("Start", { exact: true }), dialog.getByLabel("End", { exact: true })]) {
        await assertHitTarget(field);
        const box = (await field.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(frame.x);
        expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width);
      }
      expect(await body.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `calendar-booking-short-${width}.png`) });
    expect(unexpectedRequests).toEqual([]); expect(errors).toEqual([]);
  });
}

for (const [width, height, dark] of [[390, 844, false], [1280, 900, true], [390, 844, true], [1280, 900, false]] as const) {
  test(`Calendar meeting and booking at ${width}px in ${dark ? "dark" : "light"} mode`, async ({ page }, testInfo) => {
    const { errors, unexpectedRequests } = await openFixture(page, width, false, "busy", false, true);
    await page.setViewportSize({ width, height });
    await page.evaluate(enabled => document.documentElement.classList.toggle("dark", enabled), dark);
    await page.getByTestId("calendar-fixture-authorize").dispatchEvent("click");
    const event = page.getByRole("button", { name: /^QA Client Call 1/ }).first();
    await expect(event).toBeVisible();
    const shot = async (name: string) => {
      const file = path.join(screenshotDirectory, `${name}-${width}-${dark ? "dark" : "light"}.png`);
      await page.screenshot({ animations: "disabled", path: file });
      await testInfo.attach(name, { path: file, contentType: "image/png" });
    };
    await shot("schedule");
    await event.click();
    const dialog = page.getByRole("dialog");
    const join = dialog.getByRole("link", { name: /^Join / });
    await expect(join).toHaveText("Join");
    await expect(dialog.getByRole("button", { name: "Copy meeting link" })).toBeVisible();
    await shot("meeting");
    expect((await join.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Find free time" }).click();
    const slot = page.getByRole("region", { name: "Free time" }).locator("button[data-opening]").first();
    await slot.scrollIntoViewIfNeeded();
    await shot("openings");
    await openFirstSlot(page);
    const booking = page.getByRole("dialog", { name: "Schedule meeting" });
    await expect(booking).toBeVisible();
    await expect.poll(() => booking.evaluate(element => element.getAnimations().filter(animation => animation.playState === "running").length)).toBe(0);
    const actions = booking.locator("[data-calendar-booking-actions]");
    const cancel = booking.getByRole("button", { name: "Cancel", exact: true });
    const schedule = booking.getByRole("button", { name: "Schedule meeting", exact: true });
    const description = booking.getByRole("textbox", { name: "Description" });
    await expect(actions).toHaveCSS("justify-content", "flex-end");
    await expect(actions).toHaveCSS("gap", "8px");
    const [actionsBox, cancelBox, scheduleBox, descBox] = await Promise.all([
      actions.boundingBox(),
      cancel.boundingBox(),
      schedule.boundingBox(),
      description.boundingBox(),
    ]);
    expect(cancelBox!.height).toBeGreaterThanOrEqual(44);
    expect(scheduleBox!.height).toBeGreaterThanOrEqual(44);
    expect(cancelBox!.y).toBeGreaterThanOrEqual(actionsBox!.y);
    expect(scheduleBox!.y).toBeGreaterThanOrEqual(actionsBox!.y);
    expect(Math.abs(cancelBox!.y - scheduleBox!.y)).toBeLessThanOrEqual(1);
    expect(Math.abs((scheduleBox!.x - (cancelBox!.x + cancelBox!.width)) - 8)).toBeLessThanOrEqual(1);
    expect(Math.abs((scheduleBox!.x + scheduleBox!.width) - (descBox!.x + descBox!.width))).toBeLessThanOrEqual(1);
    expect(await booking.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await actions.evaluate(element => element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1)).toBe(true);
    await shot("booking");
    expect(errors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
}
