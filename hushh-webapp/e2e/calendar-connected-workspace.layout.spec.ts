import { expect, test, type Page } from "./helpers/test";
import path from "node:path";
import { calendarBoardDayFixture } from "./fixtures/calendar-board-day";
import {
  registerCalendarConnectedFixture,
  openFixture,
  screenshotDirectory,
  qaNow,
  dayEvents,
  privateLongTitle,
  privateLongLocation,
  assertActionsClearChrome,
  disconnectCalendarButton,
  combinedMeetings,
} from "./fixtures/calendar-connected-workspace-harness";

registerCalendarConnectedFixture();

/** The Invitations hero's headline: the count and what it asks, or the all-clear. It is on screen before any read lands. */
const invitationsHeadline = (page: Page) => page.locator('[data-calendar-hero-banner="invitations"]').getByRole("heading", { level: 2, name: /invitations?$/i });

test("Calendar product font and real action targets survive responsive boundaries", async ({ page }) => {
  test.setTimeout(60_000);
  const { errors, unexpectedRequests } = await openFixture(page, 393);
  for (const width of [350, 351, 360, 393, 430, 520, 521, 620, 621, 639, 640, 759, 760, 767, 768, 900, 901, 1024, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    expect(await page.locator("[data-calendar-workspace]").evaluate(element => getComputedStyle(element).fontFamily)).toMatch(/Google Sans Flex|Plus Jakarta Sans/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `horizontal overflow at ${width}px`).toBe(true);
    const row = page.locator('[data-calendar-event="primary:shared-id"]');
    const join = (await row.getByRole("link", { name: "Join meeting: QA Product Sync" }).boundingBox())!;
    const more = (await row.getByRole("button", { name: /^More options:/ }).boundingBox())!;
    expect(join.height, `Join target at ${width}px`).toBeGreaterThanOrEqual(44);
    expect(more.height, `more target at ${width}px`).toBeGreaterThanOrEqual(44);
    expect(join.x + join.width, `adjacent targets at ${width}px`).toBeLessThanOrEqual(more.x);
  }
  await page.setViewportSize({ width: 393, height: 950 });
  await page.getByRole("tab", { name: "Invitations", exact: true }).click();
  const card = page.getByRole("article", { name: "QA Product Sync" });
  await expect(card.getByRole("button", { name: /^Overlaps QA Existing meeting/ })).toBeVisible();
  await expect(card.getByRole("heading", { name: "QA Product Sync" })).toHaveCSS("font-family", /Google Sans Flex|Plus Jakarta Sans/);
  // The title's button is stretched over the card, so a click on the time or the name opens the invitation.
  await card.getByText(/10:00.{1,3}10:30 AM/).click({ force: true });
  const opened = page.getByRole("dialog", { name: "QA Product Sync" });
  await expect(opened).toBeVisible();
  await opened.getByRole("button", { name: "Close", exact: true }).click();
  await expect(opened).toBeHidden();
  // Visibility precedes the end of the swipe. Measure hover only at the snapped position.
  await expect.poll(() => card.evaluate(element => {
    const panel = element.closest('[role="tabpanel"]')!;
    const viewport = panel.closest("[data-swipe-views-root]")!;
    return panel.getBoundingClientRect().left - viewport.getBoundingClientRect().left;
  })).toBe(0);
  for (const name of ["Decline QA Product Sync", "Accept"]) {
    const button = card.getByRole("button", { name, exact: true });
    await page.mouse.move(0, 0);
    const normal = (await button.boundingBox())!;
    expect(normal.height, `${name} target`).toBeGreaterThanOrEqual(40);
    await button.hover();
    const hovered = (await button.boundingBox())!;
    expect(hovered.width, `${name} hover width`).toBe(normal.width);
    expect(hovered.height, `${name} hover height`).toBe(normal.height);
    expect(hovered.x, `${name} hover alignment`).toBe(normal.x);
  }
  const accept = card.getByRole("button", { name: "Accept", exact: true });
  await accept.focus();
  await page.keyboard.press("Shift+Tab");
  // Focus set after a key press is a keyboard focus in every engine; Tab itself skips buttons in macOS WebKit.
  await accept.focus();
  await expect(accept).toBeFocused();
  expect(await accept.evaluate(element => getComputedStyle(element).outlineStyle)).toBe("solid");
  await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, "calendar-invitation-keyboard-focus-393.png") });
  await accept.evaluate(element => element.blur());
  await page.mouse.move(0, 0);
  const lightCard = await card.evaluate(element => getComputedStyle(element).backgroundColor);
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await expect.poll(() => card.evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe(lightCard);
  await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, "calendar-invitation-dark-393.png") });
  expect(unexpectedRequests).toEqual([]);
  expect(errors).toEqual([]);
});

test("@presentation Calendar account pickers show verified portraits and readable initials for transparent photos", async ({ page }) => {
  const { errors, unexpectedRequests } = await openFixture(page, 390, false, "standard", false, true, { workPhoto: "transparent" });
  for (const section of ["Insights", "Invitations"]) {
    await page.getByRole("tab", { name: section, exact: true }).click();
    const picker = page.getByTestId("calendar-account-chip");
    await expect(page.getByRole("button", { name: /^Calendar account:/ })).toHaveCount(0);
    // One page heading over every account's board; each card names its own account in a pill.
    if (section === "Invitations") await expect(invitationsHeadline(page)).toHaveCount(1);
    await picker.press("Enter");
    await expect(picker).toHaveAttribute("aria-expanded", "true");
    const owner = page.getByRole("menuitemradio", { name: /qa-owner@example.com/ });
    await expect.poll(() => owner.locator("[data-photo-source=hussh] img").evaluate(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0)).toBe(true);
    const work = page.getByRole("menuitemradio", { name: /qa-work@example.com/ });
    await expect.poll(() => work.locator("[data-photo-source=hussh] img").evaluate(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0)).toBe(true);
    await expect(work.locator("[data-slot=avatar-fallback]")).toHaveText("Q");
    const unmatched = page.getByRole("menuitemradio", { name: /qa-projects@example.com/ });
    await expect(unmatched.locator("[data-photo-url]")).toHaveCount(0);
    await expect(unmatched.locator("[data-slot=avatar-fallback]")).toHaveText("Q");
    await page.keyboard.press("Escape");
  }
  expect(unexpectedRequests).toEqual([]);
  expect(errors).toEqual([]);
});

// TopShellTabs renders a compact 36px track (32px inner tabs + 2px vertical
// padding) that grows with h-auto on 200% zoom or wrapped labels, while coarse
// pointers expand the touch hit area by 6px top/bottom to preserve 44px targets.
const calendarStripHeight = 32 + 2 * 2;

test("the Calendar navigation strip keeps its height on every tab", async ({ page }) => {
  await openFixture(page, 1100, false, "standard", false, true);
  const tabs = page.getByRole("tablist", { name: "Calendar sections navigation" });
  for (const name of ["Schedule", "Invitations", "Insights"]) {
    const tab = tabs.getByRole("tab", { name, exact: true });
    if (name !== "Schedule") await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(32);
    expect((await tabs.boundingBox())!.height).toBe(calendarStripHeight);
  }
});

for (const { width, theme } of [{ width: 390, theme: "light" }, { width: 390, theme: "dark" }, { width: 1280, theme: "light" }, { width: 1280, theme: "dark" }]) {
  test(`Attend both is remembered, Keep only this asks first, and free time starts with weekday hours at ${width}px ${theme}`, async ({ page }, testInfo) => {
    const { errors, unexpectedRequests } = await openFixture(page, width, false, "standard", false, true);
    if (theme === "dark") await page.evaluate(() => document.documentElement.classList.add("dark"));
    const clash = page.locator("[data-calendar-clash]").first();
    await clash.getByRole("button", { name: /^(Attend both|Keep both|Keep all)$/ }).click();
    await expect(clash.getByRole("button", { name: "Undo" })).toBeFocused();
    await page.screenshot({ animations: "disabled", path: testInfo.outputPath(`attending-${width}-${theme}.png`) });
    await clash.getByRole("button", { name: "Undo" }).click();
    const keep = page.locator("[data-calendar-clash] li").getByRole("button", { name: /^Keep only this/ }).first();
    await keep.click();
    const question = page.getByRole("alertdialog");
    await expect(question).toContainText(/will be (declined|cancelled)/);
    const box = (await question.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await page.screenshot({ animations: "disabled", path: testInfo.outputPath(`keep-question-${width}-${theme}.png`) });
    await question.getByRole("button", { name: "Go back" }).click();
    await expect(question).toBeHidden();
    await expect(keep).toBeEnabled();

    // Saturday is outside weekday hours. Changing the filter must keep the selected day.
    await page.locator('[data-date="2026-10-17"]').first().click();
    await expect(page.locator('[data-date="2026-10-17"]').first()).toHaveAttribute("aria-pressed", "true");
    const artDay = page.locator('svg[data-calendar-art="pencil-in"] [data-art-day]');
    await expect(artDay).toHaveText("17");
    const toggle = page.getByRole("button", { name: "Find free time" });
    await toggle.click();
    const free = page.getByRole("region", { name: "Free time" });
    const duration = free.getByRole("combobox", { name: "Duration", exact: true });
    const availability = free.getByRole("combobox", { name: "Availability", exact: true });
    await expect(duration).toContainText("30 min");
    await expect(availability).toContainText("Weekday hours");
    await expect(free.locator("select")).toHaveCount(0);
    await expect(free.getByText("No openings in weekday hours, 9 am to 6 pm.")).toBeVisible();
    const centered = await free.evaluate(card => {
      const center = (el: Element) => {
        const rect = el.getBoundingClientRect();
        return rect.top + rect.height / 2;
      };
      const count = [...card.querySelectorAll("h3")].find(heading => heading.textContent?.includes("openings"))!;
      return Math.abs(center(count) - center(card.querySelector("summary")!));
    });
    expect(centered).toBeLessThanOrEqual(1);
    await expect(free.locator("[data-opening]")).toHaveCount(0);
    await free.screenshot({ animations: "disabled", path: testInfo.outputPath(`free-weekday-${width}-${theme}.png`) });
    for (const control of [availability, duration]) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await availability.click();
    await expect(page.getByRole("option")).toHaveCount(3);
    await expect(page.getByRole("searchbox")).toHaveCount(0);
    await page.getByRole("option", { name: "All hours", exact: true }).click();
    const openings = free.locator("button[data-opening]");
    await expect(openings).toHaveCount(2);
    await expect(free.locator("[data-opening-list]")).toBeVisible();
    await expect(free.getByRole("slider")).toHaveCount(0);
    await expect(free.getByRole("button", { name: /Orbit|View list/i })).toHaveCount(0);
    const clock = free.locator('svg[data-calendar-art="quick-pick"]');
    await expect(clock).toBeVisible();
    await expect(clock).toHaveAttribute("aria-hidden", "true");
    // Check the clock hands against the civil time, including the hour hand at half past.
    const angles = () => clock.locator('path[transform^="rotate("]').evaluateAll(hands =>
      hands.map(hand => Number(hand.getAttribute("transform")!.slice(7, -1)) % 360));
    await expect.poll(angles).toEqual([90, 0]);
    await openings.last().click();
    const start = (await openings.last().getAttribute("data-opening"))!;
    const book = free.getByRole("button", { name: "Schedule meeting" });
    await expect(book).toHaveAttribute("data-book-start", start);
    await expect.poll(angles).toEqual([105, 180]);
    await free.screenshot({ animations: "disabled", path: testInfo.outputPath(`quick-pick-${width}-${theme}.png`) });
    await openings.last().press("ArrowLeft");
    await expect(openings.first()).toBeFocused();
    await expect(openings.first()).toHaveAttribute("aria-pressed", "true");
    await expect.poll(angles).toEqual([90, 0]);
    const first = Number(await openings.first().getAttribute("data-opening"));
    await expect(book).toHaveAttribute("data-book-start", String(first));
    await book.click();
    const booking = page.getByRole("dialog", { name: "Schedule meeting", exact: true });
    const local = (ms: number) => page.evaluate(value => {
      const time = new Date(value);
      return [time.getHours(), time.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
    }, ms);
    await expect(booking.getByLabel("Start", { exact: true })).toHaveValue(await local(first));
    await expect(booking.getByLabel("End", { exact: true })).toHaveValue(await local(first + 30 * 60_000));
    await booking.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(booking).toBeHidden();
    await free.getByRole("button", { name: "Next day" }).click();
    await expect(page.locator('[data-calendar-day-strip] [data-date="2026-10-18"]').first()).toHaveAttribute("aria-pressed", "true");
    await expect(artDay).toHaveText("18");
    await expect(free.getByRole("heading", { name: /Sunday.*18 Oct/ })).toBeVisible();
    await expect(availability).toContainText("All hours");
    await free.getByRole("button", { name: "Previous day" }).click();
    await expect(artDay).toHaveText("17");
    await expect(openings).toHaveCount(2);
    await free.getByRole("button", { name: "Back to schedule" }).click();
    await expect(toggle).toBeFocused();
    await toggle.click();
    await expect(availability).toContainText("Weekday hours");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    const home = page.locator("[data-calendar-today]");
    await expect(home).toContainText("14");
    await home.scrollIntoViewIfNeeded();
    expect((await home.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const dayStrip = page.locator("[data-calendar-day-strip]");
    expect(await dayStrip.locator("button[data-date] span").evaluateAll(nodes =>
      nodes.some(node => getComputedStyle(node, "::after").content === '""'))).toBe(false);
    await page.screenshot({ animations: "disabled", path: testInfo.outputPath(`today-${width}-${theme}.png`) });
    await home.click();
    await expect(artDay).toHaveText("14");
    await expect(page.getByRole("heading", { name: "Today's schedule" })).toBeVisible();
    await expect(home).toHaveCount(0);
    await expect(free).toHaveCount(0);
    expect(unexpectedRequests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("Free time follows the visible columns for keyboard movement and filters the same day", async ({ page }, testInfo) => {
  // Six half-hour openings in a single afternoon, with all three accounts checked.
  const beforeOpen = () => page.route(/\/api\/one\/calendar\/board\/day(\?.*)?$/, route => {
    const { date, time_zone: zone, duration_minutes: durationMinutes } = route.request().postDataJSON();
    const instant = (day: string, clock: string) => Date.parse(`${day}T${clock}:00+05:30`);
    const board = calendarBoardDayFixture({ day: date, zone, durationMinutes, now: qaNow, busy: false, instant });
    const windowAt = (from: string, to: string) => ({
      start_at: new Date(instant(date, from)).toISOString(), end_at: new Date(instant(date, to)).toISOString(),
    });
    const opening = date === "2026-10-15"
      ? [windowAt("09:00", "10:00"), windowAt("11:30", "12:00"), windowAt("14:00", "18:00")]
      : [windowAt("14:00", "17:00")];
    board.shared_free_windows = opening;
    for (const account of board.accounts) account.free_windows = opening;
    return route.fulfill({ json: board });
  });
  const { errors, unexpectedRequests } = await openFixture(page, 390, false, "standard", false, true, { beforeOpen });
  await page.getByRole("button", { name: "Find free time" }).click();
  const free = page.getByRole("region", { name: "Free time" });
  const times = free.locator("button[data-opening]");
  const book = free.getByRole("button", { name: "Schedule meeting", exact: true });
  const duration = free.getByRole("combobox", { name: "Duration", exact: true });
  const availability = free.getByRole("combobox", { name: "Availability", exact: true });
  const columns = () => times.evaluateAll(items => {
    const top = items[0]!.getBoundingClientRect().top;
    return items.filter(item => Math.abs(item.getBoundingClientRect().top - top) < 1).length;
  });
  await expect(times).toHaveCount(6);
  for (const [width, count] of [[390, 3], [1280, 5]] as const) {
    await page.setViewportSize({ width, height: 950 });
    await expect.poll(columns).toBe(count);
    await times.first().press("ArrowDown");
    await expect(times.nth(count)).toBeFocused();
    await expect(times.nth(count)).toHaveAttribute("aria-pressed", "true");
    await expect(book).toHaveAttribute("data-book-start", (await times.nth(count).getAttribute("data-opening"))!);
    await free.screenshot({ animations: "disabled", path: testInfo.outputPath(`quick-pick-grid-${width}.png`) });
    await times.nth(count).press("ArrowUp");
    await expect(times.first()).toBeFocused();
    await expect(times.first()).toHaveAttribute("aria-pressed", "true");
    expect(await free.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  }
  await availability.click();
  await page.getByRole("option", { name: "Next openings", exact: true }).click();
  await expect(times).toHaveCount(3);
  await expect.poll(columns).toBe(3);
  await availability.click();
  await page.getByRole("option", { name: "Weekday hours", exact: true }).click();
  await expect(times).toHaveCount(6);
  // Wait for the closing popover to release focus before opening the next one.
  await expect(page.getByRole("listbox")).toHaveCount(0);
  for (const [label, count] of [["1 hr", 5], ["2 hr", 3], ["30 min", 6]] as const) {
    await duration.click();
    const search = page.getByRole("searchbox", { name: "Search durations", exact: true });
    await expect(search).toBeFocused();
    await search.fill(label);
    await expect(page.getByRole("option", { name: label, exact: true })).toBeVisible();
    await search.press("Enter");
    await expect(search).toHaveCount(0);
    await expect(duration).toBeFocused();
    await expect(duration).toContainText(label);
    await expect(times).toHaveCount(count);
  }
  // The following day has openings on both sides of the afternoon.
  await free.getByRole("button", { name: "Next day" }).click();
  const dayparts = free.getByRole("group", { name: "Time of day" });
  await expect(dayparts.getByRole("button", { name: "Morning" })).toHaveAttribute("aria-pressed", "true");
  await expect(times).toHaveCount(3);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 950 });
    await dayparts.getByRole("button", { name: "Afternoon" }).click();
    await expect(times).toHaveCount(6);
    await free.screenshot({ animations: "disabled", path: testInfo.outputPath(`quick-pick-periods-${width}.png`) });
    await dayparts.getByRole("button", { name: "Evening" }).click();
    await expect(times).toHaveCount(2);
    await expect(book).toHaveAttribute("data-book-start", (await times.first().getAttribute("data-opening"))!);
    await free.getByText("Busy times", { exact: true }).click();
    await expect(free.getByRole("button", { name: /^QA Design Review/ })).toBeVisible();
    await free.getByText("Busy times", { exact: true }).click();
    await expect(free.getByRole("button", { name: /^QA Design Review/ })).toBeHidden();
  }
  await expect(page.getByRole("dialog", { name: "Schedule meeting" })).toHaveCount(0);
  expect(errors).toEqual([]);
  expect(unexpectedRequests).toEqual([]);
});

for (const width of [390, 1440]) {
  test(`cross-account overlap review resolves inline from the Schedule at ${width}px`, async ({ page }) => {
    const { errors, unexpectedRequests, calls } = await openFixture(page, width, false, "standard", false, true);
    for (const event of ["QA Design Review", "QA Client Call", "QA Project Focus"]) await expect(page.getByRole("button", { name: new RegExp(`^${event}`) })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.getByRole("button", { name: /^QA Design Review/ }).click();
    await page.getByRole("button", { name: "Decline with a note" }).click();
    await page.getByRole("button", { name: "Keep this instead" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox").check();
    await dialog.getByPlaceholder("Explain why you cannot attend").fill("I need to join the client call.");
    await dialog.getByRole("button", { name: "Review Calendar and Mail" }).click();
    await expect(dialog.getByText("To: organizer-design@example.test")).toBeVisible();
    const confirm = dialog.getByRole("button", { name: "Confirm selected changes" });
    await expect(confirm).toHaveCSS("font-size", "12px");
    await expect(confirm).toHaveCSS("font-weight", "550");
    await confirm.click();
    await expect(dialog.getByText("Calendar: declined · Mail: sent")).toBeVisible();
    expect(page.url()).toContain("/calendar-connected-fixture?board=1");
    expect(calls.some(call => call.path.endsWith("/conflicts/workspace/review"))).toBe(true);
    expect(calls.some(call => call.path.endsWith("/conflicts/workspace/confirm"))).toBe(true);
    expect(unexpectedRequests).toEqual([]);
    expect(errors).toEqual([]);
  });
}
for (const width of [320, 390, 1440]) {
  test(`connected Calendar geometry, timeline, windows and shared session recovery at ${width}px`, async ({ page }) => {
    const { errors, unexpectedRequests, calls, failAvailability } = await openFixture(page, width);
    const tabs = page.getByRole("tablist", { name: "Calendar navigation" });
    const tabBounds = (await tabs.boundingBox())!;
    expect(tabBounds.height).toBe(calendarStripHeight);
    expect(Math.abs((await page.locator("[data-calendar-workspace]").boundingBox())!.width - tabBounds.width)).toBeLessThanOrEqual(1);
    if (width > 1000) expect(tabBounds.width).toBe(824);
    const segments = await tabs.getByRole("tab").evaluateAll(elements => elements.map(element => element.getBoundingClientRect().width));
    expect(Math.max(...segments) - Math.min(...segments)).toBeLessThanOrEqual(1);
    expect(await tabs.locator("[data-ui-role=agent-tab-label]").evaluateAll(elements => elements.every(element => element.scrollWidth <= element.clientWidth))).toBe(true);
    expect(await tabs.evaluate(element => getComputedStyle(element).borderTopLeftRadius)).toBe("10px");
    expect((await page.getByRole("tablist", { name: "Schedule views" }).boundingBox())!.height).toBeLessThan(tabBounds.height);
    expect(await page.locator("[data-calendar-workspace]").evaluate(element => getComputedStyle(element).fontFamily)).toMatch(/Google Sans Flex|Plus Jakarta Sans/);
    await expect(page.getByText("qa-owner@example.com", { exact: true })).toBeVisible();
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "All-day events" })).toBeVisible();
    const countdown = page.getByText("In 25 min", { exact: true });
    await expect(countdown).toBeVisible();
    await expect(countdown).toHaveCSS("white-space", "nowrap");
    const countdownGeometry = await countdown.evaluate(element => ({
      height: element.getBoundingClientRect().height,
      lineHeight: parseFloat(getComputedStyle(element).lineHeight),
    }));
    expect(countdownGeometry.height).toBeLessThanOrEqual(countdownGeometry.lineHeight + 1);
    const selectedSurface = await page.locator("[data-highlighted]").evaluate(element => getComputedStyle(element).backgroundColor);
    const inactiveSurface = await page.getByRole("tab", { name: "Free time", exact: true }).evaluate(element => getComputedStyle(element).backgroundColor);
    await expect(page.getByRole("tab", { name: "Today", exact: true })).toHaveCSS("background-color", selectedSurface);
    await expect(page.getByRole("link", { name: "Join meeting: QA Product Sync", exact: true })).toHaveAttribute("href", "https://accounts.google.com/AccountChooser?Email=qa-owner%40example.com&continue=https%3A%2F%2Fmeet.google.com%2Fabc-defg-hij%3Fauthuser%3Dqa-owner%2540example.com");
    await expect(page.getByRole("link", { name: "Join meeting: QA Design Review", exact: true })).toHaveAttribute("href", "https://zoom.us/j/123456789");
    await expect(page.getByRole("link", { name: "Join meeting: QA Client Call – Acme", exact: true })).toHaveAttribute("href", "https://teams.microsoft.com/l/meetup-join/19%3ameeting_qa/0");
    await expect(page.locator('[data-calendar-event="primary:shared-id"] img[src="/one-calendar/providers/google-meet-reference.png"]')).toBeVisible();
    await expect(page.locator('[data-calendar-event="qa-work@example.com:design"] svg circle[fill="#0784ff"]')).toBeAttached();
    await expect(page.locator('[data-calendar-event="qa-work@example.com:design"] svg rect[fill="white"]')).toBeAttached();
    await expect(page.locator('[data-calendar-event="qa-work@example.com:client"] img[src="/one-calendar/providers/microsoft-teams-reference.png"]')).toBeVisible();
    await expect.poll(() => page.locator('[data-calendar-event] img').evaluateAll(elements => elements.every(element => element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0))).toBe(true);
    await expect(page.locator('[data-calendar-event="primary:shared-id"]')).toHaveCount(1);
    await expect(page.locator('[data-calendar-event="qa-work@example.com:shared-id"]')).toHaveCount(1);
    const activeEvent = page.locator('[data-calendar-event="primary:shared-id"]');
    const regularEvent = page.locator('[data-calendar-event="qa-work@example.com:design"]');
    const timelineCorners = await regularEvent.evaluate(element => ({
      group: getComputedStyle(element.parentElement!).borderTopLeftRadius,
      expected: getComputedStyle(document.documentElement).getPropertyValue("--app-card-radius-standard").trim(),
      containsHighlight: Boolean(element.parentElement!.querySelector("[data-highlighted]")),
    }));
    expect(timelineCorners.group).toBe(timelineCorners.expected);
    expect(timelineCorners.containsHighlight).toBe(false);
    await expect(activeEvent).toHaveCSS("border-top-left-radius", timelineCorners.expected);
    for (const row of [activeEvent, regularEvent]) {
      const join = (await row.getByRole("link", { name: /^Join meeting:/ }).boundingBox())!;
      const overflow = (await row.getByRole("button", { name: /^More options:/ }).boundingBox())!;
      expect(join.x + join.width).toBeLessThanOrEqual(overflow.x);
      expect(Math.abs(join.y + join.height / 2 - overflow.y - overflow.height / 2)).toBeLessThanOrEqual(1);
    }
    expect(await page.locator('[data-calendar-event="primary:lunch"] [aria-hidden="true"][style]').evaluate(element => getComputedStyle(element).backgroundColor)).toBe("rgb(246, 191, 38)");
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `calendar-today-${width}.png`) });
    await assertActionsClearChrome(page, width, "today");
    await page.getByTestId("calendar-scroll-root").evaluate(element => { element.scrollTop = 0; });
    await page.getByRole("button", { name: /^QA Product Sync/ }).click();
    const eventDialog = page.getByRole("dialog");
    await expect(eventDialog).toContainText("Synthetic event details for rendered QA.");
    for (let index = 0; index < 5; index++) { await page.keyboard.press("Tab"); expect(await eventDialog.evaluate(element => element.contains(document.activeElement))).toBe(true); }
    const readsBeforeVaultLock = calls.filter(call => call.path.endsWith("/schedule/today")).length;
    await page.getByTestId("calendar-fixture-lock").dispatchEvent("click");
    await expect(eventDialog).toContainText("Synthetic event details for rendered QA.");
    expect(calls.filter(call => call.path.endsWith("/schedule/today"))).toHaveLength(readsBeforeVaultLock);
    await expect(page.getByText("Calendar session unavailable.", { exact: false })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /unlock/i })).toHaveCount(0);
    await page.getByTestId("calendar-fixture-authorize").dispatchEvent("click");
    await expect(eventDialog).toContainText("Synthetic event details for rendered QA.");
    await page.keyboard.press("Escape");
    await expect(eventDialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^QA Product Sync/ })).toBeVisible();
    const menu = page.getByRole("button", { name: "Calendar settings and actions", exact: true });
    await menu.focus(); await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("Choose calendars and alternative meeting hours. Free time checks the whole selected day.");
    await expect(page.getByRole("dialog").getByRole("combobox", { name: "Time zone" })).toHaveCount(0);
    const settings = page.getByRole("dialog", { name: "Calendar settings" });
    await expect.poll(() => settings.evaluate(element => element.contains(document.activeElement))).toBe(true);
    const closeSettings = settings.getByRole("button", { name: "Close", exact: true });
    await closeSettings.focus();
    await page.keyboard.press("Tab");
    await expect(settings.locator('input[type="time"]').first()).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(closeSettings).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await tabs.getByRole("tab", { name: "Schedule", exact: true }).focus();
    await page.keyboard.press("ArrowRight"); await expect(tabs.getByRole("tab", { name: "Invitations", exact: true })).toBeFocused();
    await expect(page.getByRole("heading", { name: "Needs your reply" })).toBeVisible();
    await page.keyboard.press("ArrowRight"); await expect(tabs.getByRole("tab", { name: "Insights", exact: true })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Home");
    await page.getByRole("tab", { name: "Free time", exact: true }).click();
    await expect(page.getByRole("heading", { name: "7 available slots today", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Free time", exact: true })).toHaveCSS("background-color", selectedSurface);
    await expect(page.getByRole("tab", { name: "Today", exact: true })).toHaveCSS("background-color", inactiveSurface);
    const availabilityCall = calls.find(call => call.path.endsWith("/schedule/availability"))!;
    expect(availabilityCall.body.duration_minutes).toBe(15);
    expect(availabilityCall.authorization).toBe("Bearer synthetic-firebase-owner-token");
    expect(availabilityCall.response?.windows).toHaveLength(3);
    await expect(page.getByRole("button", { name: /^Ask One about/ })).toHaveCount(3);
    await expect(page.getByText("Showing 3 of 7 available windows.")).toBeVisible();
    for (const window of availabilityCall.response!.windows) expect(Math.floor((Date.parse(window.end_at) - Date.parse(window.start_at)) / 60_000)).toBe(window.duration_minutes);
    await page.getByTestId("calendar-scroll-root").evaluate(element => { element.scrollTop = 0; });
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `calendar-free-time-${width}.png`) });
    await assertActionsClearChrome(page, width, "free");
    const add = page.getByRole("button", { name: /^Ask One about/ }).last();
    const rowBox = (await add.boundingBox())!;
    expect(rowBox.height).toBeGreaterThanOrEqual(44);
    expect(rowBox.width).toBeGreaterThan(width < 500 ? 250 : 500);
    await add.focus();
    await page.keyboard.press("Enter"); await expect(page.getByTestId("calendar-action")).toContainText('"durationMinutes":15');
    await expect(page.getByTestId("calendar-action")).toContainText("2026-10-14");
    await page.getByRole("button", { name: /Need a different time/ }).click();
    await expect(page.getByTestId("calendar-action")).toContainText("Check the full selected local day");
    await page.getByRole("tab", { name: "30 min", exact: true }).click();
    await expect(page.getByRole("heading", { name: "6 available slots today", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Next day", exact: true }).click();
    await expect(page.getByLabel("Selected date")).toHaveValue("2026-10-15");
    await expect(page.getByRole("link", { name: "Open Google Calendar" })).toHaveCount(0);
    expect(errors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
    failAvailability();
    await menu.click(); await page.getByRole("menuitem", { name: "Refresh Calendar", exact: true }).click();
    await expect(page.getByText("Availability could not be checked.", { exact: true })).toBeVisible();
    await expect(page.getByText("No free slots in this window.", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(page.getByText("Checking again automatically when connected.", { exact: true })).toHaveCount(0);
    await page.getByTestId("calendar-scroll-root").evaluate(element => { element.scrollTop = 0; });
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `calendar-free-error-${width}.png`) });
    failAvailability(false);
    await page.getByRole("button", { name: "Retry", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: /available slots on this day/ })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try Calendar Agent with One", exact: true })).toHaveCount(0);
    await disconnectCalendarButton(page).click(); await expect(page.getByTestId("calendar-action")).toHaveText("disconnect-calendar");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(errors.every(error => /Failed to load resource.*(?:502|Bad Gateway)/i.test(error))).toBe(true);
    // A connected Firebase owner can read Schedule without a vault token;
    // Google consent remains enforced by the backend provider boundary.
    const locked = await openFixture(page, width, true);
    await page.getByRole("tab", { name: "Free time", exact: true }).click();
    await page.getByRole("button", { name: "Next day", exact: true }).click();
    expect(locked.calls.some(call => call.path.endsWith("/schedule/today"))).toBe(true);
    await expect(page.getByText("Calendar session unavailable.", { exact: false })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /unlock/i })).toHaveCount(0);
    await page.getByTestId("calendar-fixture-authorize").dispatchEvent("click");
    await expect(page.getByRole("heading", { name: "7 available slots on this day", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Free time", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(locked.calls.filter(call => call.path.endsWith("/schedule/availability")).at(-1)?.body.date).toBe("2026-10-15");
    expect(locked.errors).toEqual([]);
    expect(locked.unexpectedRequests).toEqual([]);

    const long = await openFixture(page, width, false, "long");
    const longTitle = page.getByText(privateLongTitle, { exact: true });
    // Other people's text wraps in full; nothing is cut or ends in dots.
    for (const text of [longTitle, page.getByText(privateLongLocation, { exact: true })]) {
      await expect(text).toHaveCSS("white-space", "normal");
      expect(await text.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    }
    await expect(page.getByRole("button", { name: new RegExp(`^${privateLongTitle}`) })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole("button", { name: new RegExp(`^${privateLongTitle}`) }).click();
    await expect(page.getByRole("dialog")).toContainText(privateLongTitle);
    await expect(page.getByRole("dialog")).toContainText(privateLongLocation);
    const previousReads = long.calls.filter(call => call.path.endsWith("/schedule/today")).length;
    const releaseSchedule = long.holdSchedule();
    try {
      await page.getByTestId("calendar-fixture-switch-owner").dispatchEvent("click");
      await expect.poll(() => long.calls.filter(call => call.path.endsWith("/schedule/today")).length).toBeGreaterThan(previousReads);
      expect(long.calls.filter(call => call.path.endsWith("/schedule/today")).at(-1)?.authorization).toBe("Bearer synthetic-firebase-other-owner-token");
      // A new owner never sees the prior owner's details while their read is held.
      await expect.poll(() => page.evaluate(({ title, location }) => document.body.textContent?.includes(title) || document.body.textContent?.includes(location), { title: privateLongTitle, location: privateLongLocation })).toBe(false);
    } finally {
      releaseSchedule("standard");
    }
    await expect(page.getByText("other-owner@example.com", { exact: true })).toBeVisible();
    await expect(page.getByText("No events today.", { exact: true })).toBeVisible();
    expect(await page.evaluate(({ title, location }) => document.body.textContent?.includes(title) || document.body.textContent?.includes(location), { title: privateLongTitle, location: privateLongLocation })).toBe(false);
    expect(long.errors).toEqual([]);
    expect(long.unexpectedRequests).toEqual([]);

    const empty = await openFixture(page, width, false, "empty");
    await expect(page.getByText("No events today.", { exact: true })).toBeVisible();
    await expect(page.locator("[data-calendar-event]")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open Google Calendar" })).toHaveCount(0);
    await page.getByTestId("calendar-scroll-root").evaluate(element => { element.scrollTop = element.scrollHeight; });
    const emptyChrome = (await page.getByTestId("reserved-bottom-chrome").boundingBox())!;
    const emptyDisconnect = (await disconnectCalendarButton(page).boundingBox())!;
    expect(emptyDisconnect.y + emptyDisconnect.height).toBeLessThanOrEqual(emptyChrome.y);
    expect(empty.errors).toEqual([]);
    expect(empty.unexpectedRequests).toEqual([]);
  });
}

if (process.env.CALENDAR_PROVIDER_REPLAY_PATH) {
  for (const width of [390, 1440]) test(`Explorer-backed actual calculation renders at ${width}px`, async ({ page }) => {
    const { errors, unexpectedRequests } = await openFixture(page, width, false, "empty", "future");
    await page.getByRole("button", { name: "Calendar settings and actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Save settings", exact: true }).click();
    await page.getByRole("button", { name: "Next day", exact: true }).click();
    await page.getByRole("tab", { name: "Free time", exact: true }).click();
    for (const duration of [15, 30, 60]) {
      await page.getByRole("tab", { name: `${duration} min`, exact: true }).click();
      await expect(page.getByText("23 hr", { exact: true })).toBeVisible();
      await expect(page.getByText("12:00 AM – 11:00 PM", { exact: true })).toBeVisible();
      await expect(page.getByText(/Midnight \(next day\)/)).toHaveCount(duration === 60 ? 0 : 1);
      await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `explorer-local-${width}-${duration}.png`) });
    }
    await page.getByRole("button", { name: "Next day", exact: true }).click();
    await expect(page.getByText("23 hr", { exact: true })).toBeVisible();
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `explorer-local-next-day-${width}.png`) });
    expect(errors).toEqual([]); expect(unexpectedRequests).toEqual([]);
    const today = await openFixture(page, width, false, "empty", "today");
    await page.getByRole("button", { name: "Calendar settings and actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Save settings", exact: true }).click();
    await page.getByRole("tab", { name: "Free time", exact: true }).click();
    await expect(page.getByText(/^2:13.*11:00 PM$/)).toBeVisible();
    await expect(page.getByText(/Midnight \(next day\)/)).toBeVisible();
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `explorer-local-today-${width}.png`) });
    expect(today.errors).toEqual([]); expect(today.unexpectedRequests).toEqual([]);
  });
}


for (const width of [320, 390, 1440]) {
  test(`slot chat proposal and Change time remain accessible at ${width}px`, async ({ page }) => {
    await openFixture(page, width);
    await page.getByTestId("calendar-fixture-proposal").evaluate((element: HTMLButtonElement) => element.click());
    const card = page.getByTestId("agent-calendar-proposal-card");
    const confirm = page.getByRole("button", { name: "Schedule meeting" });
    await confirm.scrollIntoViewIfNeeded();
    const bounds = (await confirm.boundingBox())!;
    expect(bounds.y + bounds.height).toBeLessThanOrEqual((await page.getByTestId("reserved-bottom-chrome").boundingBox())!.y);
    expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: path.join(screenshotDirectory, `calendar-chat-proposal-${width}.png`) });
    await page.getByRole("button", { name: "Change time" }).click();
    await expect(confirm).toBeDisabled();
    await page.getByRole("combobox", { name: "Choose a start inside your free window" }).click();
    await page.getByRole("option").nth(1).click();
    await expect(page.getByTestId("calendar-action")).toHaveText("change-time:2030-01-17T08:45:00Z");
    await expect(card).toContainText("long-calendar-attendee-for-responsive-verification@example.test");
    await page.getByRole("button", { name: "Not now" }).click();
    await expect(page.getByTestId("calendar-action")).toHaveText("cancelled-without-event");
    await confirm.click();
    await expect(page.getByTestId("agent-calendar-proposal-confirm")).toBeDisabled();
    await expect(page.getByTestId("agent-calendar-proposal-confirm")).toHaveText("Working");
    await expect(page.getByRole("button", { name: "Change time" })).toBeDisabled();
  });
}


for (const width of [320, 375, 390, 1440]) {
  test(`Invitations cards, compare times, clash confirmation and accept at ${width}px`, async ({ page }, testInfo) => {
    const { errors, unexpectedRequests, calls } = await openFixture(page, width, false, "standard", false, false, { beforeOpen: async () => {
      // Mail is not connected here: the answer must still be one tap away.
      await page.route("**/api/kai/gmail/status/*", route => route.fulfill({ json: { connected: false, google_email: null, send_permission_granted: false } }));
    } });
    await expect(page.getByRole("button", { name: "Try Calendar Agent with One", exact: true })).toHaveCount(0);
    const cta = page.getByRole("button", { name: "Disconnect Google Calendar", exact: true });
    const scheduleBounds = (await cta.boundingBox())!;
    expect(scheduleBounds.width).toBeLessThanOrEqual(420);
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Needs your reply" })).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Invitation filters" })).toHaveCount(0);
    // One date button, written without a weekday, opens the Choose date dialog; the stepper and the Today pill are gone.
    await expect(page.getByRole("button", { name: /^\d{1,2} [A-Z][a-z]+ \d{4}$/ })).toBeVisible();
    for (const gone of ["Next day", "Previous day", "Go to today", "Back to today"]) await expect(page.getByRole("button", { name: gone, exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Calendar account:/ })).toHaveCount(0);
    const invitationBounds = (await cta.boundingBox())!;
    expect(invitationBounds.width).toBe(scheduleBounds.width);
    expect(invitationBounds.height).toBe(scheduleBounds.height);
    const card = page.getByRole("article", { name: "QA Product Sync" });
    // The card: one amber line for the clash, only the time under the title, and nothing else of the old copy.
    await expect(card.getByRole("button", { name: /^Overlaps QA Existing meeting/ })).toBeVisible();
    await expect(card).toContainText(/10:00.{1,3}10:30 AM/i);
    await expect(card).not.toContainText(/with Priya/i);
    await expect(card).not.toContainText(/@|From One|Compare times|free for all|works for you|\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/);
    await expect(card.getByText(/UTC|IST|GMT/)).toHaveCount(0);
    await expect(card.getByText("Today", { exact: true })).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Accept", exact: true })).toHaveCSS("border-radius", "9px");
    // Horizontal white rounded invitation row (Screenshot 9): amber Overlaps warning, Offer action, Decline left of Accept.
    expect(await card.evaluate(element => [getComputedStyle(element).backgroundColor, getComputedStyle(element).borderTopLeftRadius])).toEqual(["rgb(255, 255, 255)", "18px"]);
    const [acceptBox, declineBox] = [(await card.getByRole("button", { name: "Accept", exact: true }).boundingBox())!, (await card.getByRole("button", { name: "Decline QA Product Sync", exact: true }).boundingBox())!];
    expect(declineBox.x + declineBox.width, "Decline on the left, Accept on the right").toBeLessThanOrEqual(acceptBox.x);
    expect(Math.min(acceptBox.height, declineBox.height)).toBeGreaterThanOrEqual(40);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `invitations-list-${testInfo.project.name}-${width}.png`) });
    await card.getByRole("button", { name: /^Overlaps QA Existing meeting/ }).click();
    const overlaps = page.getByRole("dialog", { name: "Overlapping meetings" });
    await expect(overlaps.getByText("QA Existing meeting")).toBeVisible();
    await overlaps.getByRole("button", { name: "Done", exact: true }).click();
    await expect(overlaps).toBeHidden();
    await card.getByRole("button", { name: "QA Product Sync", exact: true }).click();
    const detail = page.getByRole("dialog", { name: "QA Product Sync" });
    await expect(detail.getByRole("radiogroup", { name: "Going?" })).toBeVisible();
    // A centred dialog at every width, never docked to the bottom edge.
    const windowBox = (await detail.boundingBox())!;
    expect(windowBox.x).toBeGreaterThan(0);
    expect(Math.abs(windowBox.y + windowBox.height / 2 - page.viewportSize()!.height / 2)).toBeLessThanOrEqual(2);
    await expect(detail.getByText(/^\d+ guests?$/)).toBeVisible();
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `invitations-window-${testInfo.project.name}-${width}.png`) });
    const guests = detail.getByRole("button", { name: /^\d+ guests?/ });
    await guests.click();
    await expect(guests).toHaveAttribute("aria-expanded", "true");
    await expect(detail.getByText("Organizer", { exact: true })).toBeVisible();
    await detail.getByRole("button", { name: "Close", exact: true }).click();
    // Offer another time is one screen: suggested times, date and time, who is free, the day, and one button at the bottom.
    await card.getByRole("button", { name: /^Offer / }).click();
    const offerDialog = page.getByRole("dialog", { name: "Offer another time" });
    await expect(offerDialog.getByLabel("Start time")).toBeVisible();
    await expect(offerDialog.getByRole("button", { name: "Review draft", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `invitations-offer-dialog-${testInfo.project.name}-${width}.png`) });
    await page.keyboard.press("Escape");
    await expect(offerDialog).toBeHidden();
    await card.getByRole("button", { name: "Accept", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Accept invitation" });
    await expect(sheet.getByText("QA Existing meeting")).toBeVisible();
    expect(calls.filter(call => call.path.endsWith("/attendance/rsvp/confirm"))).toHaveLength(0);
    await sheet.getByRole("button", { name: "Reply without email" }).click();
    await expect(sheet).toBeHidden();
    expect(calls.filter(call => call.path.endsWith("/attendance/rsvp/confirm"))).toHaveLength(1);
    await expect(page.getByRole("heading", { name: "Responded" })).toBeVisible();
    const accepted = page.getByRole("article", { name: "QA Product Sync" });
    const state = accepted.getByText("Accepted", { exact: true });
    await expect(state).toHaveCSS("color", "rgb(8, 115, 77)");
    await expect(page.getByRole("button", { name: "View in Schedule" })).toHaveCount(0);
    await expect(accepted.getByRole("button", { name: "Change", exact: true })).toHaveCount(0);
    await accepted.getByRole("button", { name: "QA Product Sync", exact: true }).click();
    await expect(detail).toBeVisible();
    await expect(detail.locator("[data-meeting-day]")).toHaveAttribute("data-meeting-day", "14");
    await expect(detail.locator('[role="radio"]:enabled')).toHaveCount(0);
    await expect(detail.getByRole("button", { name: "Decline invitation" })).toHaveCount(0);
    expect(calls.filter(call => call.path.endsWith("/attendance/rsvp/confirm"))).toHaveLength(1);
    expect(errors).toEqual([]); expect(unexpectedRequests).toEqual([]);
  });
}

// Only the first fixture event overlaps, so leave it pending only in the two-invitation case.
for (const { pending, headline, badge, complete } of [
  { pending: 0, headline: "No pending invitations", badge: "check", complete: true },
  { pending: 1, headline: "1 invitation", badge: "clock", complete: true },
  { pending: 2, headline: "2 invitations", badge: "overlap", complete: true },
  { pending: 0, headline: "Invitations", badge: "clock", complete: false },
] as const) {
  test(`Invitations banner shows ${headline} across accounts`, async ({ page }, testInfo) => {
    const beforeOpen = () => page.route("**/api/one/calendar/invitations", route => {
      const { account_id, time_zone } = route.request().postDataJSON();
      const events = account_id ? [] : dayEvents("2026-10-14").slice(0, 2).map((event, index) => ({
        ...event, response_status: index >= 2 - pending ? "needsAction" : "accepted", can_respond: true, conflicts: [],
      }));
      return route.fulfill({ json: {
        events, pending_count: account_id ? 0 : pending, complete: complete || !account_id, unreadable_calendars: [], time_zone,
        start_at: "2026-10-14T00:00:00Z", end_at: "2027-01-12T00:00:00Z",
      } });
    });
    await openFixture(page, 390, false, "standard", false, true, { beforeOpen });
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    await expect(invitationsHeadline(page)).toHaveText(headline);
    const banner = page.locator('[data-calendar-hero-banner="invitations"]');
    await expect(banner.locator("[data-invitation-art]")).toHaveAttribute("data-invitation-art", badge);
    if (!complete) await expect(banner).toContainText("Some invitations unavailable");
    await banner.screenshot({ animations: "disabled", path: testInfo.outputPath(`invitation-${complete ? badge : "partial"}.png`) });
    if (!pending) await expect(page.getByRole("heading", { name: "Responded" })).toBeVisible();
  });
}

for (const coverage of ["fourth", "over-limit", "unsupported", "unavailable"] as const) {
  test(`Invitations requires full coverage for All calendars (${coverage})`, async ({ page }) => {
    const checked = new Set<string>();
    const beforeOpen = () => page.route("**/api/one/calendar/invitations", route => {
      const { account_id, time_zone } = route.request().postDataJSON();
      checked.add(account_id || "default");
      return route.fulfill({ json: {
        events: [], pending_count: 0, complete: true, unreadable_calendars: [], time_zone,
        start_at: "2026-10-14T00:00:00Z", end_at: "2027-01-12T00:00:00Z",
      } });
    });
    const { errors, unexpectedRequests } = await openFixture(page, 390, false, "standard", false, true, { coverage, beforeOpen });
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    const banner = page.locator('[data-calendar-hero-banner="invitations"]');
    const badge = banner.locator("[data-invitation-art]");
    await expect(banner.locator("[data-calendar-summary]")).not.toHaveAttribute("aria-busy", "true");
    expect([...checked].sort()).toEqual(["default", "projects", "work"]);
    await expect(invitationsHeadline(page)).toHaveText("Invitations");
    await expect(badge).toHaveAttribute("data-invitation-art", "clock");
    await expect(page.getByText(/No invitations today/)).toHaveCount(0);

    await page.getByTestId("calendar-account-chip").press("Enter");
    await page.getByRole("menuitemradio", { name: /qa-work@example.com/ }).click();
    await expect(invitationsHeadline(page)).toHaveText("No pending invitations");
    await expect(badge).toHaveAttribute("data-invitation-art", "check");
    expect(errors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
}

test("Booking link durations stay in one row and page without changing the selection", async ({ page }) => {
  await openFixture(page, 390, false, "standard", false, true);
  await page.getByRole("tab", { name: "Invitations", exact: true }).click();
  await page.getByRole("button", { name: "Booking links", exact: true }).click();
  const durations = page.getByRole("dialog", { name: "New booking link" }).getByRole("group", { name: "Duration" });
  const options = durations.getByRole("radio");
  await expect(options).toHaveCount(8);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => options.evaluateAll(nodes => {
      const labels = nodes.map(node => node.parentElement!);
      const row = labels[0]!.parentElement!;
      return new Set(labels.map(label => label.offsetTop)).size === 1 && row.scrollWidth > row.clientWidth &&
        labels.every(label => {
          const text = label.querySelector("span")!;
          return text.scrollWidth <= text.clientWidth + 1;
        });
    })).toBe(true);
    await expect(durations.getByRole("button", { name: "Shorter durations" })).toBeDisabled();
    await durations.getByRole("button", { name: "Longer durations" }).click();
    await expect(durations.getByRole("button", { name: "Shorter durations" })).toBeEnabled();
    await expect(options.nth(1)).toBeChecked();
    await options.last().focus();
    await expect(options.last()).toBeInViewport({ ratio: .99 });
    // The checked duration is still 30 min. Resizing must not scroll a
    // different, keyboard-focused choice out of view.
    await page.setViewportSize({ width: width === 320 ? 1280 : 320, height: 900 });
    await expect(durations.getByRole("button", { name: "Longer durations" })).toBeDisabled();
    await expect(options.last()).toBeFocused();
    await expect(options.last()).toBeInViewport({ ratio: .99 });
    await expect(options.nth(1)).toBeChecked();
    await options.last().press("ArrowRight");
    await expect(options.first()).toBeChecked();
    await expect(options.first()).toBeInViewport({ ratio: .99 });
    await options.first().press("ArrowLeft");
    await expect(options.last()).toBeChecked();
    await expect(options.last()).toBeInViewport({ ratio: .99 });
    await options.last().press("ArrowRight");
    await options.first().press("ArrowRight");
    await expect(options.nth(1)).toBeChecked();
  }
});

test("Booking link durations glide on paging and scroll independently of the Calendar tab", async ({ page, browserName }) => {
  const { errors, unexpectedRequests } = await openFixture(page, 390, false, "standard", false, true);
  const tab = page.getByRole("tab", { name: "Invitations", exact: true });
  await tab.click();
  await page.getByRole("button", { name: "Booking links", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New booking link" });
  const group = dialog.getByRole("group", { name: "Duration" });
  const rail = group.locator("div[data-swipe-views-horizontal-scroll] > div[data-swipe-views-horizontal-scroll]");
  const shorter = group.getByRole("button", { name: "Shorter durations" });
  const longer = group.getByRole("button", { name: "Longer durations" });
  await expect(rail).toBeVisible();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // Sample the browser's scroll position without driving its motion.
  await rail.evaluate(row => {
    row.addEventListener("scroll", () => {
      if (row.scrollLeft > 1 && row.scrollLeft < row.clientWidth - 1) row.dataset.glided = "true";
    }, { passive: true });
  });
  await longer.click();
  await expect(rail).toHaveAttribute("data-glided", "true");
  await expect.poll(() => rail.evaluate(row => Math.abs(row.clientWidth - row.scrollLeft))).toBeLessThan(2);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await shorter.click();
  await expect(shorter).toBeDisabled();
  if (browserName === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    try {
      const rect = (await rail.boundingBox())!;
      const point = (progress: number) => [{ x: rect.x + rect.width * (.9 - .8 * progress), y: rect.y + rect.height / 2 }];
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(0) });
      for (let step = 1; step <= 8; step++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(step / 8) });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } finally {
      await cdp.detach();
    }
  } else {
    await rail.hover();
    await page.mouse.wheel(185, 0);
  }
  await expect(shorter).toBeEnabled();
  await expect(group.getByRole("radio", { name: "30 min" })).toBeChecked();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  expect(errors).toEqual([]);
  expect(unexpectedRequests).toEqual([]);
});

test("invitation titles retain source spacing and wrap within the card", async ({ page }) => {
  const { errors, unexpectedRequests } = await openFixture(page, 390, false, "long", false, true);
  await page.getByRole("tab", { name: "Invitations", exact: true }).click();
  const account = page.getByLabel("qa-owner@example.com");
  const title = account.getByRole("heading", { name: privateLongTitle });
  await expect(title).toHaveText(privateLongTitle);
  await expect(title).toHaveCSS("white-space", "pre-wrap");
  expect(await title.evaluate(element => element.textContent)).toBe(privateLongTitle);
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    // The tab strip follows a resize a frame later; measure once the page is back in view.
    await expect.poll(async () => Math.round((await account.getByRole("article", { name: privateLongTitle }).boundingBox())!.x)).toBeGreaterThanOrEqual(0);
    await expect.poll(async () => Math.round((await account.getByRole("article", { name: privateLongTitle }).boundingBox())!.x)).toBeLessThan(width / 4);
    const card = (await account.getByRole("article", { name: privateLongTitle }).boundingBox())!;
    const heading = (await title.boundingBox())!;
    expect(heading.x + heading.width).toBeLessThanOrEqual(card.x + card.width + 1);
    expect(await title.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(errors).toEqual([]); expect(unexpectedRequests).toEqual([]);
});

for (const width of [390, 820, 1200]) {
  test(`Calendar canvas, free time and meeting brief at ${width}px`, async ({ page }, testInfo) => {
    const { errors, unexpectedRequests } = await openFixture(page, width, false, "standard", false, true);
    for (const dark of [false, true]) {
      await page.evaluate(value => document.documentElement.classList.toggle("dark", value), dark);
      for (const tab of ["Schedule", "Invitations", "Insights"]) {
        await page.getByRole("tab", { name: tab, exact: true }).click();
        const panel = page.getByRole("tabpanel", { name: tab, exact: true });
        const heroBanner = panel.locator("[data-calendar-hero-banner]");
        const banner = heroBanner.locator("[data-calendar-summary]");
        await expect(page.locator('[role="tab"][aria-selected="true"] [data-ui-role="agent-tab-label"]').first())
          .toHaveCSS("color", dark ? "rgb(145, 201, 255)" : "rgb(7, 85, 168)");
        const schedule = tab === "Schedule";
        await expect(banner.locator("h2")).toHaveCSS("font-size", "16px");
        await expect(banner.locator("h2")).toHaveCSS("color", dark ? "rgb(248, 248, 251)" : "rgb(28, 35, 47)");
        await expect(heroBanner.locator(":scope > div")).toHaveCSS("background-color", dark ? "rgb(27, 52, 43)" : "rgb(222, 244, 228)");
        await expect(banner.locator("p")).toHaveCSS("font-size", "14px");
        for (const line of ["h2", "p"]) await expect(banner.locator(line)).toHaveCSS("font-family", /Jakarta|Google Sans|sans-serif/i);
        const canvas = await page.locator("body").evaluate(body => getComputedStyle(body).backgroundColor);
        await expect(page.locator("[data-app-top-bar]")).toHaveCSS("background-color", canvas);
        await expect(page.locator("[data-app-shell-root]")).toHaveCSS("background-color", canvas);
        expect((await heroBanner.boundingBox())!.width).toBeLessThanOrEqual(880);
        const artwork = heroBanner.locator(':scope > div > [aria-hidden="true"] > svg[focusable="false"]');
        await expect(artwork).toBeVisible();
        await expect(artwork).toHaveCSS("pointer-events", "none");
        if (schedule) await expect(artwork.locator("[data-art-day]")).toHaveText("14");
        await expect(heroBanner.locator("img, image")).toHaveCount(0);
        // Measure in a single frame while the tab slides into place.
        const { gaps, periodGap, alignment } = await artwork.evaluate(svg => {
          const banner = svg.closest("[data-calendar-hero-banner]")!;
          const frame = banner.getBoundingClientRect();
          const art = svg.getBoundingClientRect();
          const summary = banner.querySelector("[data-calendar-summary]")!;
          const text = summary.getBoundingClientRect();
          const period = summary.nextElementSibling?.getBoundingClientRect();
          const compact = frame.width <= 540;
          return {
            gaps: [art.left - frame.left, frame.right - art.right, art.top - frame.top, frame.bottom - art.bottom, text.left - art.right],
            periodGap: period && (compact ? period.top - text.bottom : period.left - text.right),
            alignment: compact && period ? Math.abs(period.left - text.left) : 0,
          };
        });
        expect(Math.min(...gaps), "Full drawing fits to the left of the summary").toBeGreaterThan(0);
        if (tab !== "Insights") expect(periodGap).toBeDefined();
        if (periodGap !== undefined) expect(periodGap).toBeGreaterThanOrEqual(-1);
        expect(alignment, "Compact period aligns below the summary").toBeLessThanOrEqual(2);
        await heroBanner.screenshot({ animations: "disabled", path: testInfo.outputPath(`banner-${tab}-${width}-${dark}.png`) });
        if (tab !== "Schedule") continue;
        const hero = (await heroBanner.boundingBox())!;
        const selected = (await page.locator("button[data-date][aria-pressed=true]").boundingBox())!;
        expect(selected.y).toBeGreaterThanOrEqual(hero.y + hero.height);
        await expect(page.locator("[data-calendar-timeline]")).toHaveCSS("height", "232px");
        const toggle = page.getByRole("button", { name: "Find free time" });
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        await toggle.click();
        const free = panel.getByRole("region", { name: "Free time" });
        await expect(free.getByRole("combobox", { name: "Duration", exact: true })).toBeVisible();
        await expect(free.getByRole("combobox", { name: "Availability", exact: true })).toBeVisible();
        const clock = free.locator('svg[data-calendar-art="quick-pick"]');
        await expect(clock).toBeVisible();
        const date = free.getByRole("heading", { name: /Wednesday.*14 Oct/ });
        const right = free.getByRole("button", { name: "Next day" });
        const artBox = (await clock.boundingBox())!;
        for (const control of [date, right]) {
          const bounds = (await control.boundingBox())!;
          expect(bounds.x + bounds.width).toBeLessThanOrEqual(artBox.x);
        }
        await free.screenshot({ animations: "disabled", path: testInfo.outputPath(`free-time-${width}-${dark}.png`) });
        await page.getByRole("button", { name: /^QA Design Review/ }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toHaveCount(1);
        await expect(dialog.locator("[data-meeting-day]")).toHaveAttribute("data-meeting-day", "14");
        await expect(dialog.getByRole("button", { name: /connect|allow access/i })).toHaveCount(0);
        await dialog.screenshot({ animations: "disabled", path: testInfo.outputPath(`details-${width}-${dark}.png`) });
        await dialog.getByRole("button", { name: "Close meeting details" }).click();
        await expect(dialog).toHaveCount(0);
        // SwipeViews retains the Schedule pane between theme passes.
        await toggle.click();
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
      }
    }
    expect(errors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
}

for (const width of [390, 768, 1280]) {
  test(`Calendar header covers the scrolled Insights page at ${width}px`, async ({ page }) => {
    // Enough past meetings that the page scrolls well beyond the 620px viewport.
    const beforeOpen = () => page.route("**/api/one/calendar/meetings", route => {
      const { account_id, mode } = route.request().postDataJSON() as { account_id: string; mode?: string };
      if (mode !== "combined") return route.fallback();
      const events = account_id === "default" ? Array.from({ length: 12 }, (_, index) => ({
        id: `past-${index}`, title: `QA past meeting ${index + 1}`, account_id, calendar_id: "primary", status: "confirmed", can_edit: true, revision: "b".repeat(64),
        // With nobody else and no link it would be time the owner blocked, which Past meetings leaves out.
        attendees: [{ display_name: "Ari", email: "ari@example.test" }],
        start: { dateTime: `2026-10-${String(12 - Math.floor(index / 3)).padStart(2, "0")}T0${index % 3 + 1}:00:00Z` },
        end: { dateTime: `2026-10-${String(12 - Math.floor(index / 3)).padStart(2, "0")}T0${index % 3 + 1}:30:00Z` },
      })) : [];
      return route.fulfill({ json: combinedMeetings(account_id, events) });
    });
    await openFixture(page, width, false, "standard", false, true, { beforeOpen });
    await page.setViewportSize({ width, height: 620 });
    await page.getByRole("tab", { name: "Insights", exact: true }).click();
    const past = page.getByRole("heading", { name: "Past meetings" });
    const header = page.locator("[data-app-top-bar]");
    await expect(past).toBeVisible();
    // The collapsed preview is too short to move its heading under the bar.
    await page.getByRole("region", { name: "Past meetings" }).getByRole("button", { name: "See all" }).click();
    await expect(page.getByRole("button", { name: "Show less" })).toBeVisible();
    await page.getByTestId("calendar-scroll-root").evaluate(scroll => {
      const heading = [...scroll.querySelectorAll("h2")].find(node => node.textContent === "Past meetings")!;
      scroll.scrollTop += heading.getBoundingClientRect().top - 20;
    });
    const rect = (await past.boundingBox())!;
    expect(rect.y).toBeLessThan((await header.boundingBox())!.height);
    const desktopPaint = await header.evaluate((bar, { x, y }) => ({
      above: bar.contains(document.elementFromPoint(x, y)),
      opaque: getComputedStyle(bar).backgroundColor !== "rgba(0, 0, 0, 0)",
    }), { x: rect.x + rect.width / 2, y: Math.max(24, rect.y + 1) });
    expect(desktopPaint).toEqual({ above: true, opaque: true });
  });
}

for (const width of [390, 1280]) {
  test(`many invitations on one day stay in one list, with centered sheets at ${width}px`, async ({ page }) => {
    const fixture = await openFixture(page, width);
    const events = Array.from({ length: 10 }, (_, index) => ({ ...dayEvents("2026-10-14")[0], id: `invitation-${index + 1}`, title: `QA Invitation ${index + 1}`, response_status: "needsAction", can_respond: true, conflicts: [] }));
    events.push({ ...events[0], ...dayEvents("2026-10-15")[0], id: "tomorrow", title: "QA Tomorrow" });
    let reads = 0;
    await page.route("**/api/one/calendar/invitations", route => {
      reads++;
      return route.fulfill({ json: { events, pending_count: 11, unreadable_calendars: [], complete: true, time_zone: "Asia/Kolkata", start_at: "2026-10-13T00:00:00Z", end_at: "2026-12-12T00:00:00Z" } });
    });
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    const cards = page.getByRole("article");
    // The response includes tomorrow, but the board and its count are for today only.
    await expect(cards).toHaveCount(10);
    await expect(page.getByRole("article", { name: "QA Tomorrow" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Needs your reply" })).toHaveCount(1);
    await expect(page.getByRole("tablist", { name: "Invitation filters" })).toHaveCount(0);
    // The suggested time starts at one place on every card, whatever the note under it says.
    const offers = page.getByRole("article").getByRole("button", { name: /^Offer \d/ });
    await expect(offers.first()).toBeVisible();
    const lefts = await offers.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().x)));
    expect(new Set(lefts).size, `offer positions ${lefts.join(", ")}`).toBe(1);
    await page.screenshot({ path: path.join(screenshotDirectory, `invitations-day-list-${width}.png`) });
    for (const index of [1, 9]) {
      const source = page.getByRole("article", { name: `QA Invitation ${index}`, exact: true }).getByRole("button", { name: `QA Invitation ${index}`, exact: true });
      await source.scrollIntoViewIfNeeded();
      await source.click();
      const modal = page.getByRole("dialog", { name: `QA Invitation ${index}`, exact: true });
      await expect(modal.getByRole("heading", { name: `QA Invitation ${index}` })).toBeVisible();
      const detailBox = (await modal.boundingBox())!;
      expect(Math.abs(detailBox.x + detailBox.width / 2 - width / 2)).toBeLessThanOrEqual(2);
      await page.screenshot({ path: path.join(screenshotDirectory, `invitations-day-selected-${index}-${width}.png`) });
      await modal.getByRole("button", { name: "Close", exact: true }).click();
      await expect(modal).toBeHidden();
    }
    const before = reads;
    await page.getByRole("tab", { name: "Schedule", exact: true }).click();
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    await expect(cards).toHaveCount(10);
    await expect(page.getByRole("status", { name: "Invitations loading" })).toHaveCount(0);
    expect(reads).toBe(before);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(fixture.errors).toEqual([]);
  });
}

test("quiet loading preserves same-context previews and exposes real failures", async ({ page }) => {
  await openFixture(page, 1280);
  let release!: () => void;
  let gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/one/calendar/invitations", async route => {
    await gate;
    return route.fulfill({ status: 503, json: { detail: { message: "Calendar temporarily unavailable", reason_code: "calendar_invalid_response" } } });
  });
  await page.getByRole("tab", { name: "Invitations", exact: true }).click();
  await expect(page.getByRole("status", { name: "Invitations loading" })).toBeVisible();
  await expect(page.getByText("Loading invitations…", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: path.join(screenshotDirectory, "invitations-initial-loading.png") });
  release();
  await expect(page.getByRole("alert")).toContainText("Invitations for qa-owner@example.com could not be loaded.");
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Schedule", exact: true }).click();
  await page.getByRole("tab", { name: "Free time", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Ask One about/ })).toHaveCount(3);
  const before = await page.getByRole("button", { name: /^Ask One about/ }).first().boundingBox();
  gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/one/calendar/schedule/availability", async route => {
    await gate;
    return route.fulfill({ status: 503, json: { detail: { message: "Calendar temporarily unavailable", reason_code: "calendar_invalid_response" } } });
  });
  await page.clock.setFixedTime(new Date(qaNow + 5000));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const preview = page.locator('[aria-label="Previous availability"]');
  await expect(preview).toBeVisible();
  await expect(page.getByRole("button", { name: /^Ask One about/ })).toHaveCount(0);
  expect((await preview.locator("li").first().boundingBox())!.y).toBe(before!.y);
  await page.screenshot({ path: path.join(screenshotDirectory, "free-time-background-refresh.png") });
  release();
  await expect(preview).toHaveCount(0);
  await expect(page.getByText("Availability could not be checked.", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Insights", exact: true }).click();
  await expect(page.getByText("Scheduled events", { exact: true })).toBeVisible();
  gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/one/calendar/insights", async route => { await gate; return route.fulfill({ status: 503, json: { detail: "Insights temporarily unavailable" } }); });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Scheduled events", { exact: true })).toBeVisible();
  await page.screenshot({ path: path.join(screenshotDirectory, "insights-background-refresh.png") });
  release();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByText("Scheduled events", { exact: true })).toBeVisible();
  gate = new Promise<void>(resolve => { release = resolve; });
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByText("Scheduled events", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Snapshot loading")).toHaveCount(0);
  release();
  await expect(page.getByRole("alert")).toBeVisible();
});


test("No writes the organizer an email, and one Send answers and sends it on the same Calendar page", async ({ page }) => {
  const sent: Record<string, unknown>[] = [];
  const { calls, errors, unexpectedRequests } = await openFixture(page, 390, false, "standard", false, false, { beforeOpen: async () => {
    await page.route("**/api/kai/gmail/status/*", route => route.fulfill({ json: { connected: true, google_email: "qa-owner@example.com", send_permission_granted: true } }));
    await page.route("**/api/one/email/prepare", route => route.fulfill({ json: { action_id: "selected", sender_token: "synthetic", sender_label: "qa-owner@example.com" } }));
    await page.route("**/api/one/email/send", route => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: { state: "sent", action_id: "selected" } }); });
  } });
  await page.getByRole("tab", { name: "Invitations", exact: true }).click();
  // Screenshot 6 -> 7: Clicking invitation title opens Invitation Detail (Going? Yes/No/Maybe), and No opens its reply.
  // A tap while the tab is still sliding belongs to the swipe, so wait for the panel to settle.
  await expect.poll(() => page.getByRole("article", { name: "QA Product Sync" }).evaluate(element => {
    const panel = element.closest('[role="tabpanel"]')!;
    const viewport = panel.closest("[data-swipe-views-root]")!;
    return panel.getBoundingClientRect().left - viewport.getBoundingClientRect().left;
  })).toBe(0);
  await page.getByRole("button", { name: "QA Product Sync", exact: true }).click();
  const detail = page.getByRole("dialog");
  await expect(detail.getByText("Going?", { exact: true })).toBeVisible();
  await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, "invitation-detail-390.png") });
  await detail.getByRole("radio", { name: "No", exact: true }).click();
  const declineDialog = page.getByRole("dialog", { name: "Decline invitation" });
  await expect(declineDialog.getByRole("button", { name: "Another commitment", exact: true })).toBeVisible();
  await expect(declineDialog.getByRole("button", { name: "Travelling", exact: true })).toBeVisible();
  await declineDialog.getByRole("button", { name: "Another commitment", exact: true }).click();
  const message = declineDialog.getByLabel("Message", { exact: true });
  await expect(message).toHaveValue(/Sorry, I can’t make “QA Product Sync” on .+ I have another commitment\./);
  await expect(declineDialog.getByText("qa-organizer-0@example.test")).toBeVisible();
  await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, "invitation-decline-390.png") });
  await message.fill("Sorry, not this week.");
  expect(calls.filter(call => call.path.endsWith("/attendance/rsvp/confirm"))).toHaveLength(0);
  expect(sent).toEqual([]);
  await declineDialog.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(page.url()).toContain("/calendar-connected-fixture");
  expect(calls.filter(call => call.path.endsWith("/attendance/rsvp/confirm"))).toHaveLength(1);
  expect(sent).toEqual([expect.objectContaining({ to: "qa-organizer-0@example.test", subject: "Re: QA Product Sync", body: "Sorry, not this week." })]);
  expect(errors).toEqual([]); expect(unexpectedRequests).toEqual([]);
});

for (const width of [320, 390, 480, 481, 768, 1440]) {
  test(`Meeting inspector title, Join, close and invitation reply stay aligned at ${width}px`, async ({ page }, testInfo) => {
    const title = width === 390 ? "Hushh Growth Sync" : "QA Client Call with a deliberately long title for the invitation header";
    const { errors, unexpectedRequests, calls } = await openFixture(page, width, false, "busy", false, true, { workMeetingTitle: title });
    const schedule = page.locator("[data-calendar-schedule]");
    const timeline = schedule.locator("[data-calendar-timeline]");
    const day = (await schedule.boundingBox())!;
    const grid = (await timeline.boundingBox())!;
    expect(grid.x + grid.width).toBeLessThanOrEqual(day.x + day.width + 1);
    await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
    // Meeting opens in centered Dialog (>= 768px) or bottom Sheet (< 768px) with zero split view.
    const panel = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: title }) });
    await expect(panel.getByRole("heading", { name: title })).toBeVisible();
    await page.screenshot({ animations: "disabled" });
    const join = panel.getByRole("link", { name: /^Join /, exact: false });
    const close = panel.getByRole("button", { name: "Close meeting details", exact: true });
    await expect(join).toBeVisible();
    const panelBounds = (await panel.boundingBox())!;
    const joinBounds = (await join.boundingBox())!;
    const closeBounds = (await close.boundingBox())!;
    const heading = panel.getByRole("heading", { name: title });
    const titleBounds = (await heading.boundingBox())!;
    // Every target is at least 44px, Close sits in the top illustrated header above the title, and Join is under the title.
    expect(joinBounds.height).toBeGreaterThanOrEqual(44);
    expect(closeBounds.width).toBeGreaterThanOrEqual(44);
    expect(closeBounds.height).toBeGreaterThanOrEqual(44);
    expect(titleBounds.y).toBeGreaterThanOrEqual(closeBounds.y + closeBounds.height - 1);
    expect(joinBounds.y).toBeGreaterThanOrEqual(titleBounds.y + titleBounds.height);
    expect(joinBounds.x).toBeGreaterThanOrEqual(panelBounds.x);
    expect(joinBounds.x + joinBounds.width).toBeLessThanOrEqual(panelBounds.x + panelBounds.width + 1);
    const handoff = new URL((await join.getAttribute("href"))!);
    expect(handoff.origin + handoff.pathname).toBe("https://accounts.google.com/AccountChooser");
    expect(handoff.searchParams.get("Email")).toBe("qa-work@example.com");
    await expect(join).toHaveAttribute("target", "_blank");
    // The reply is one row of three full-size answers, all inside the window.
    const going = panel.getByRole("radiogroup", { name: "Going?" });
    await expect(going.getByRole("radio")).toHaveText(["Yes", "No", "Maybe"]);
    const answers = await going.getByRole("radio").evaluateAll(nodes => nodes.map(node => { const { x, y, width, height } = node.getBoundingClientRect(); return { x, y, width, height }; }));
    for (const [index, answer] of answers.entries()) {
      expect(answer.height).toBeGreaterThanOrEqual(44);
      expect(answer.width).toBeGreaterThanOrEqual(44);
      expect(answer.y).toBeCloseTo(answers[0]!.y, 0);
      expect(answer.x).toBeGreaterThanOrEqual(index ? answers[index - 1]!.x + answers[index - 1]!.width : panelBounds.x);
    }
    expect(answers[2]!.x + answers[2]!.width).toBeLessThanOrEqual(panelBounds.x + panelBounds.width + 1);
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `calendar-meeting-inspector-${testInfo.project.name}-${width}.png`) });
    // Nothing is answered until Send, and it is answered once.
    const confirmed = () => calls.filter(call => call.path.endsWith("/attendance/rsvp/confirm")).length;
    expect(confirmed()).toBe(0);
    const no = going.getByRole("radio", { name: "No", exact: true });
    await going.getByRole("radio", { name: "Yes" }).press("ArrowRight");
    await expect(no).toBeFocused();
    expect(confirmed()).toBe(0);
    await no.click();
    await expect(no).toHaveAttribute("aria-checked", "true");
    const send = panel.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeEnabled();
    // A choice can be put away: Not now sends nothing and every answer stays open.
    await expect(panel.getByLabel("Note to the organiser")).toBeVisible();
    expect((await join.boundingBox())!.x).toBe(joinBounds.x);
    await panel.getByRole("button", { name: "Not now", exact: true }).click();
    await expect(panel.getByLabel("Note to the organiser")).toHaveCount(0);
    await expect(going.locator('[role="radio"]:enabled')).toHaveCount(3);
    expect(confirmed()).toBe(0);
    await no.click();
    await panel.getByLabel("Note to the organiser").fill("");
    await send.click();
    await expect(going.locator('[role="radio"]:enabled')).toHaveCount(0);
    await expect.poll(confirmed).toBe(1);
    expect(calls.some(call => call.path.endsWith("/attendance/workspace/confirm"))).toBe(false);
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    expect(errors).toEqual([]); expect(unexpectedRequests).toEqual([]);
  });
}

test("Calendar Follow-ups carries Connect roles through pagination, Review, Schedule and Remove", async ({ page }) => {
  const { errors, unexpectedRequests } = await openFixture(page, 393, false, "standard", false, true);
  const conversation = "11111111-1111-4111-8111-111111111111";
  const request = {
    id: "22222222-2222-4222-8222-222222222222",
    kind: "meeting", state: "pending", title: "Review the proposed meeting",
    proposed_at: "2026-10-26T04:00:00Z", proposed_date: "2026-10-26", time_zone: "Asia/Kolkata",
    ambiguities: [], urgency: "time_bound", meeting_state: "proposed", revision: 1, responsibility: "owner",
    reminder_at: "2026-10-25T04:00:00Z", booking_state: "not_booked",
  };
  await page.route("**/api/one/calendar/insights", route => route.fulfill({ json: {
    complete: true, meeting_count: 0, meeting_minutes: 0, overlaps: 0, back_to_back: 0,
    time_zone: "Asia/Kolkata", days: [], recurring: [], focus: [],
  } }));
  await page.route("**/api/one/calendar/followups/**", route => {
    const { account_id, offset } = route.request().postDataJSON();
    const entry = { id: conversation, subject: "Fixture meeting", sender: "Tester <tester@example.test>", latest_internal_date_ms: qaNow, source_completeness: "complete" };
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/status")) return route.fulfill({ json: {
      account_id, mail_connected: true, monitoring_enabled: true, monitor_current: true,
      background_available: true, scan_state: "complete", coverage: { coverage: "complete" },
      notifications_enabled: true, historical_start_at: "2026-09-10T00:00:00Z", time_zone: "Asia/Kolkata",
    } });
    if (pathname.endsWith("/list")) return route.fulfill({ json: {
      account_id, scan_state: "complete", total_conversations: 16, next_offset: offset ? null : 15,
      view_counts: { upcoming: 16, overdue: 0, snoozed: 0, history: 0 },
      conversations: [{ ...entry, request_count: 1, active_count: 1, preview_requests: [request] }],
    } });
    if (pathname.endsWith("/detail")) return route.fulfill({ json: { ...entry, account_id, requests: [request] } });
    if (pathname.endsWith("/source/link")) return route.fulfill({ json: { account_id, request_id: request.id, gmail_message_id: "18c0ffee" } });
    if (pathname.endsWith("/scan")) return route.fulfill({ json: { state: "not_due" } });
    unexpectedRequests.push(pathname);
    return route.abort();
  });
  await page.getByRole("tab", { name: "Insights", exact: true }).click();
  await page.getByRole("button", { name: /^My actions, \d+ open$/ }).click();
  await page.getByRole("button", { name: "Follow-ups from email", exact: true }).click();
  const next = page.getByRole("button", { name: "Go to next page" });
  await expect(next).toHaveCSS("font-size", "12px");
  await expect(next).toHaveCSS("line-height", "18px");
  await expect(next).toHaveCSS("font-weight", "550");
  await next.click();
  await expect(page.getByText("Page 2 of 2")).toBeVisible();
  await page.getByRole("button", { name: "Go to previous page" }).click();
  await expect(page.getByText("Page 1 of 2")).toBeVisible();

  const row = page.getByRole("button", { name: `Review ${request.title}` });
  await row.press("ArrowRight");
  const toast = page.locator("[data-sonner-toast] [data-title]").filter({ hasText: "Kept in Follow-ups" });
  await expect(toast).toHaveCSS("font-family", /Google Sans Flex|Plus Jakarta Sans/);
  await expect(toast).toHaveCSS("font-size", "14px");
  await expect(toast).toHaveCSS("line-height", "21px");
  await expect(toast).toHaveCSS("font-weight", "550");
  await row.click();
  const review = page.getByRole("dialog", { name: "Follow-up", exact: true });
  await expect(review).toHaveAttribute("data-connect-type-scale", "page");
  await expect(review.getByRole("heading", { name: request.title })).toHaveCSS("font-weight", "600");
  await expect(review.getByText(/Reminder/)).toBeVisible();
  const timeZone = review.getByRole("combobox", { name: "Time zone" });
  await expect(timeZone).toHaveCSS("font-size", "16px");
  await expect(timeZone).toHaveCSS("line-height", "24px");
  await expect(timeZone).toHaveCSS("font-weight", "400");
  // The proposed time fills Start with a half hour End; moving End makes it an hour.
  await expect(review.getByLabel("Start", { exact: true })).toHaveValue("09:30");
  await expect(review.getByLabel("End", { exact: true })).toHaveValue("10:00");
  await review.getByLabel("End", { exact: true }).fill("10:30");
  await review.getByRole("button", { name: "Schedule", exact: true }).click();
  const booking = page.getByRole("dialog", { name: "Schedule meeting", exact: true });
  await expect(booking).toHaveAttribute("data-connect-type-scale", "page");
  // The chosen hour arrives as an end one hour after the start.
  const minutes = async (name: string) => {
    const [hour, minute] = (await booking.getByLabel(name, { exact: true }).inputValue()).split(":").map(Number);
    return hour! * 60 + minute!;
  };
  expect(((await minutes("End")) - (await minutes("Start")) + 1440) % 1440).toBe(60);
  await expect(booking.getByRole("heading", { name: "Schedule meeting" })).toBeVisible();
  await expect(booking.getByRole("heading", { name: "Schedule meeting" })).toHaveCSS("line-height", "28px");
  await booking.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(booking).toBeHidden();

  await row.press("Delete");
  const removal = page.getByRole("alertdialog", { name: "Remove follow-up?" });
  await expect(removal).toHaveAttribute("data-connect-type-scale", "page");
  await expect(removal.getByRole("heading", { name: "Remove follow-up?" })).toBeVisible();
  await expect(removal.getByRole("button", { name: "Remove", exact: true })).toBeEnabled();
  await removal.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(row).toBeVisible();
  expect(errors).toEqual([]);
  expect(unexpectedRequests).toEqual([]);
});

test("Schedule marks today and returns to a remembered day without a loading state", async ({ page }) => {
  test.setTimeout(60_000);
  const { errors } = await openFixture(page, 1280, false, "standard", false, true);
  const today = page.locator('[data-calendar-schedule] button[aria-current="date"]');
  await expect(today).toContainText("14");
  await expect(page.getByRole("heading", { name: "Today's schedule" })).toBeVisible();

  // Leave Calendar and come back: the day is on screen at once while the re-check is still pending.
  await page.getByTestId("calendar-fixture-toggle-mounted").evaluate(button => (button as HTMLButtonElement).click());
  await expect(page.locator("[data-calendar-schedule]")).toHaveCount(0);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  // Past the one-minute freshness window, still within the ten-minute preview lifetime.
  await page.clock.setFixedTime(new Date(qaNow + 61_000));
  let requested = 0;
  await page.route(/\/api\/one\/calendar\/board\/day(\?.*)?$/, async route => { requested += 1; await gate; await route.fallback(); });
  await page.getByTestId("calendar-fixture-toggle-mounted").evaluate(button => (button as HTMLButtonElement).click());
  await expect(page.getByRole("button", { name: /^QA Design Review/ }).first()).toBeVisible({ timeout: 2000 });
  await expect(page.getByRole("status", { name: "Checking all connected calendars" })).toHaveCount(0);
  await expect(page.getByText("Checking calendars…")).toHaveCount(0);
  await expect.poll(() => requested).toBeGreaterThan(0);
  release();
  expect(errors).toEqual([]);
});

test("Insights keeps both libraries below From One and filters notes by participant", async ({ page }) => {
  const meetings = () => page.route("**/api/one/calendar/meetings", route => {
    const { account_id, date, time_zone, mode, days } = route.request().postDataJSON();
    const event = {
      id: "review", calendar_id: "primary", title: "QA review", status: "confirmed",
      start: { dateTime: "2026-10-13T06:00:00Z" }, end: { dateTime: "2026-10-13T06:30:00Z" },
      attendees: [{ display_name: "Ari", email: "ari@example.test" }],
    };
    if (mode === "combined") {
      return route.fulfill({ json: combinedMeetings(account_id, account_id === "default" ? [event] : []) });
    }
    return route.fulfill({ json: {
      account_id, date, time_zone, complete: true, calendar_complete: true, next_cursor: null,
      limitations: [], checked_events: 1, meeting_file_access: "ready",
      meetings: (date === "2026-10-13" || (date === "2026-10-14" && days >= 2)) && account_id === "default" ? [{
        ...event, grant_id: "b".repeat(64), occurrence_id: "a".repeat(64), sources: [],
        discovery: "checked", availability: {}, file_state: "available", artifact_kinds: ["notes", "recording"],
      }] : [],
    } });
  });
  // From One is hidden when Mail is disconnected. Keep this layout fixture
  // connected without starting any monitoring or issuing real requests.
  const beforeOpen = async () => {
    await page.route("**/api/one/calendar/followups/status", route => route.fulfill({ json: {
      account_id: route.request().postDataJSON().account_id, mail_connected: true, monitoring_enabled: false,
      background_available: false, scan_state: "off", incomplete_source_count: 0,
      notifications_enabled: false, historical_start_at: null, time_zone: null,
    } }));
    await page.route("**/api/one/calendar/followups/preferences", route =>
      route.fulfill({ json: { monitoring_enabled: false } }));
    await meetings();
  };
  await openFixture(page, 1280, false, "standard", false, true, { beforeOpen });
  await page.getByRole("tab", { name: "Insights" }).click();
  const notes = page.getByRole("button", { name: "Notes, 1 meeting" });
  const recordings = page.getByRole("button", { name: "Recordings, 1 meeting" });
  await expect(notes).toBeVisible();
  const header = (await page.getByRole("region", { name: "From One" }).boundingBox())!;
  const left = (await notes.boundingBox())!, right = (await recordings.boundingBox())!;
  expect(left.y).toBeGreaterThan(header.y + header.height);
  expect(left.y).toBe(right.y);
  expect(left.width).toBe(right.width);
  await notes.click();
  const dialog = page.getByRole("dialog", { name: "Notes", exact: true });
  await expect(dialog).toBeVisible();
  await expect.poll(async () => (await dialog.boundingBox())?.width).toBeCloseTo(720, 0);
  // One row per meeting: its title, then its date, time and people.
  const row = dialog.getByRole("listitem").filter({ hasText: "QA review" });
  await expect(row).toContainText("13 Oct");
  await dialog.getByRole("searchbox").fill("unmatched");
  await expect(dialog.getByText("Nothing matches that search.")).toBeVisible();
  await dialog.getByRole("searchbox").fill("Ari");
  await expect(row).toBeVisible();
});

for (const width of [390, 1280]) {
  test(`Schedule time opens the matching meeting at ${width}px`, async ({ page }) => {
    const { errors, unexpectedRequests } = await openFixture(page, width, false, "standard", false, true);
    const time = page.locator("[data-calendar-summary]").getByRole("button", { name: /First at|Next at/ });
    for (const dark of [false, true]) {
      await page.evaluate(value => document.documentElement.classList.toggle("dark", value), dark);
      await expect(time).toBeVisible();
      await time.click();
      const details = page.getByRole("dialog");
      await expect(details).toContainText("QA Design Review");
      await details.getByRole("button", { name: "Close meeting details" }).click();
      await expect(details).toBeHidden();
    }
    expect(errors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
}

for (const width of [390, 1280]) {
  test(`Team sync keeps a final Yes through a fresh Schedule read at ${width}px`, async ({ page }, testInfo) => {
    const { errors, unexpectedRequests, calls } = await openFixture(page, width, false, "busy", false, true);
    const open = () => page.getByRole("button", { name: /^QA Client Call 1,/ }).click();
    const panel = page.getByRole("dialog");
    const choice = (name: string) => panel.getByRole("radio", { name, exact: true });
    await open();
    await expect(panel.locator("[data-meeting-day]")).toHaveAttribute("data-meeting-day", "14");
    const send = async () => {
      await panel.getByLabel("Note to the organiser").fill("");
      await panel.getByRole("button", { name: "Send", exact: true }).click();
    };
    await choice("Maybe").click();
    await send();
    await expect(choice("Maybe")).toBeDisabled();
    await expect(choice("No")).toBeEnabled();
    await choice("Yes").click();
    await send();
    await expect(choice("Yes")).toBeChecked();
    await expect(panel.locator('[role="radio"]:enabled')).toHaveCount(0);
    const reads = () => calls.filter(c => c.path.endsWith("/board/day")).length;
    const before = reads();
    await panel.getByRole("button", { name: "Close meeting details" }).click();
    await expect.poll(reads).toBeGreaterThan(before);
    await open();
    await expect(choice("Yes")).toBeChecked();
    await expect(panel.locator('[role="radio"]:enabled')).toHaveCount(0);
    await expect(panel.getByText(/^(Cancelled|Declined)$/)).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
    for (const dark of [false, true]) {
      await page.evaluate(value => document.documentElement.classList.toggle("dark", value), dark);
      await panel.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `sync-${testInfo.project.name}-${width}-${dark}.png`) });
    }
    expect(calls.filter(c => c.path.endsWith("/attendance/rsvp/confirm"))).toHaveLength(2);
    expect(calls.some(c => c.path.includes("/cancel") || c.path.endsWith("/attendance/workspace/confirm"))).toBe(false);
    await expect(page.locator("select")).toHaveCount(0);
    expect(errors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
}

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`a repeating meeting asks which dates and saves only on Send at ${width}px ${theme}`, async ({ page }, testInfo) => {
    const { errors, unexpectedRequests, calls } = await openFixture(page, width, false, "standard", false, true);
    if (theme === "dark") await page.evaluate(() => document.documentElement.classList.add("dark"));
    await page.getByRole("button", { name: /^QA Design Review,/ }).first().click();
    const panel = page.getByRole("dialog");
    const choice = (name: string) => panel.getByRole("radio", { name, exact: true });
    const shot = (name: string) => panel.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `series-reply-${name}-${testInfo.project.name}-${width}-${theme}.png`) });
    await expect(choice("All events")).toHaveCount(0);
    await shot("start");
    await choice("Yes").click();
    // One date stays two taps: This event is already picked and Send is ready.
    await expect(choice("This event")).toBeChecked();
    await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await choice("This and following").click();
    await shot("choice");
    const bounds = (await panel.boundingBox())!;
    const options = await panel.getByRole("radiogroup", { name: "Reply to" }).getByRole("radio").evaluateAll(nodes => nodes.map(node => {
      const { x, y, width: wide, height } = node.getBoundingClientRect();
      return { x, y, right: x + wide, height, cut: node.scrollWidth > node.clientWidth + 1 };
    }));
    expect(options).toHaveLength(3);
    for (const option of options) {
      expect(option.height).toBeGreaterThanOrEqual(44);
      expect(option.y).toBeCloseTo(options[0]!.y, 0);
      expect(option.cut).toBe(false);
      expect(option.x).toBeGreaterThanOrEqual(bounds.x);
      expect(option.right).toBeLessThanOrEqual(bounds.x + bounds.width);
    }
    await panel.getByRole("button", { name: "Not now", exact: true }).click();
    const writes = () => calls.filter(call => call.path.includes("/attendance/rsvp/"));
    expect(writes()).toHaveLength(0);
    await choice("Yes").click();
    await choice("This and following").click();
    await panel.getByLabel("Note to the organiser").fill("");
    await panel.getByRole("button", { name: "Send", exact: true }).click();
    await expect(panel.getByText("Yes saved for 12 dates, up to Dec 30, 2026.", { exact: true })).toBeVisible();
    await expect(panel.locator('[role="radio"]:enabled')).toHaveCount(0);
    await shot("saved");
    expect(writes().map(call => call.path.split("/").at(-1))).toEqual(["review", "confirm"]);
    expect(writes()[0]!.body).toMatchObject({ scope: "following", response_status: "accepted" });
    expect(errors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
}
