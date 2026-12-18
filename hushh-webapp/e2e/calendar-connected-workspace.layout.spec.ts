import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import {
  registerCalendarConnectedFixture,
  openFixture,
  screenshotDirectory,
  qaNow,
  dayEvents,
  privateLongTitle,
  privateLongLocation,
  assertActionsClearChrome,
} from "./fixtures/calendar-connected-workspace-harness";

registerCalendarConnectedFixture();

/** Move the Schedule to a day the way a person does: the month opens the Choose date dialog, and a day in its grid is the choice. */
async function chooseDay(page: Page, day: string) {
  await page.getByRole("heading", { level: 2, name: /^[A-Z][a-z]+ \d{4}$/ }).getByRole("button").click();
  await page.getByRole("dialog", { name: "Choose date" }).locator(`[data-date="${day}"]`).click();
}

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
  for (const target of [card.getByRole("link", { name: "Join" }), card.getByRole("button", { name: "Original invitation from Priya Mehta" }), card.getByRole("button", { name: /^View .* in Schedule$/ })]) {
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  for (const name of ["Offer another time", "Decline QA Product Sync", "Accept"]) {
    const button = card.getByRole("button", { name, exact: true });
    await page.mouse.move(0, 0);
    const normal = (await button.boundingBox())!;
    expect(normal.height, `${name} target`).toBeGreaterThanOrEqual(44);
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
  const { errors, unexpectedRequests } = await openFixture(page, 390, false, "standard", false, true, "transparent");
  for (const section of ["Insights", "Invitations"]) {
    await page.getByRole("tab", { name: section, exact: true }).click();
    const picker = page.getByTestId("calendar-account-chip");
    await expect(page.getByRole("button", { name: /^Calendar account:/ })).toHaveCount(0);
    // One page heading over every account's board; each card names its own account in a pill.
    if (section === "Invitations") await expect(page.getByRole("heading", { name: "Needs your reply" })).toHaveCount(1);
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

test("the three Calendar tabs keep the app's own 36px bar on every tab", async ({ page }) => {
  await openFixture(page, 1100, false, "standard", false, true);
  const bar = () => page.evaluate(() => Math.round(document.querySelector('[data-top-shell-tab-set="calendar"] [role="tablist"]')!.getBoundingClientRect().height));
  expect(await bar()).toBe(36);
  for (const tab of ["Invitations", "Insights"]) {
    await page.getByRole("tab", { name: tab, exact: true }).click();
    expect(await bar()).toBe(36);
  }
});

for (const width of [390, 1440]) {
  test(`cross-account overlap review resolves inline from the Schedule at ${width}px`, async ({ page }) => {
    const { errors, unexpectedRequests, calls } = await openFixture(page, width, false, "standard", false, true);
    for (const event of ["QA Design Review", "QA Client Call", "QA Project Focus"]) await expect(page.getByRole("button", { name: new RegExp(`^${event}`) })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.getByRole("button", { name: /^QA Design Review/ }).click();
    await page.getByRole("button", { name: "Resolve these overlaps" }).click();
    await page.getByRole("button", { name: "Keep this instead" }).click();
    // Under 768px the resolver is the bottom sheet; from 768px it is the open inspector beside the timeline.
    const dialog = width < 768 ? page.getByRole("dialog") : page.getByRole("region", { name: "Meeting inspector" });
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
    expect(tabBounds.height).toBe(36);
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
    await expect(page.getByRole("link", { name: "Open Google Calendar" })).toHaveAttribute("href", "https://calendar.google.com/calendar/u/0/r/day/2026/10/15?authuser=qa-owner%40example.com");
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
    await page.getByRole("button", { name: "Try Calendar Agent with One", exact: true }).click(); await expect(page.getByTestId("calendar-action")).toHaveText("calendar-chat");
    await page.getByRole("button", { name: "Disconnect Calendar", exact: true }).click(); await expect(page.getByTestId("calendar-action")).toHaveText("disconnect-calendar");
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
    await expect(longTitle).toHaveCSS("white-space", "nowrap");
    await expect(longTitle).toHaveCSS("text-overflow", "ellipsis");
    await expect(page.getByText(privateLongLocation, { exact: true })).toHaveCSS("text-overflow", "ellipsis");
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
    await expect(page.getByRole("link", { name: "Open Google Calendar" })).toHaveAttribute("href", "https://calendar.google.com/calendar/u/0/r/day/2026/10/14?authuser=qa-owner%40example.com");
    await page.getByTestId("calendar-scroll-root").evaluate(element => { element.scrollTop = element.scrollHeight; });
    const emptyChrome = (await page.getByTestId("reserved-bottom-chrome").boundingBox())!;
    const emptyDisconnect = (await page.getByRole("button", { name: "Disconnect Calendar", exact: true }).boundingBox())!;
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
    await expect(page.getByTestId("agent-calendar-proposal-confirm")).toHaveText("Working…");
    await expect(page.getByRole("button", { name: "Change time" })).toBeDisabled();
  });
}


for (const width of [320, 375, 390, 1440]) {
  test(`Invitations cards, compare times, clash confirmation and accept at ${width}px`, async ({ page }, testInfo) => {
    const { errors, unexpectedRequests, calls } = await openFixture(page, width);
    const cta = page.getByRole("button", { name: "Try Calendar Agent with One", exact: true });
    const scheduleBounds = (await cta.boundingBox())!;
    expect(scheduleBounds.height).toBe(50);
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
    // The reference card: one amber line for the clash, the time with the organizer's name, a short account label, and nothing else of the old copy.
    await expect(card.getByRole("button", { name: /^Overlaps QA Existing meeting/ })).toBeVisible();
    await expect(card).toContainText(/10:00.{1,3}10:30 AM\s+with\s+Priya Mehta/i);
    await expect(card).not.toContainText(/@|From One|Compare times|free for all|works for you|\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/);
    await expect(card.getByText(/UTC|IST|GMT/)).toHaveCount(0);
    // A clash is the cream card with its amber border; Decline sits left of Accept at one width, both at least 44px tall.
    expect(await card.evaluate(element => [getComputedStyle(element).backgroundColor, getComputedStyle(element).borderTopColor, getComputedStyle(element).borderTopLeftRadius])).toEqual(["rgb(255, 249, 235)", "rgb(245, 230, 196)", "18px"]);
    const [acceptBox, declineBox] = [(await card.getByRole("button", { name: "Accept", exact: true }).boundingBox())!, (await card.getByRole("button", { name: "Decline QA Product Sync", exact: true }).boundingBox())!];
    expect(declineBox.x + declineBox.width, "Decline on the left, Accept on the right").toBeLessThanOrEqual(acceptBox.x);
    expect(Math.abs(acceptBox.width - declineBox.width)).toBeLessThanOrEqual(1);
    expect(Math.min(acceptBox.height, declineBox.height)).toBeGreaterThanOrEqual(44);
    await expect(card.getByRole("link", { name: "Join" })).toHaveAttribute("href", "https://accounts.google.com/AccountChooser?Email=qa-owner%40example.com&continue=https%3A%2F%2Fmeet.google.com%2Fabc-defg-hij%3Fauthuser%3Dqa-owner%2540example.com");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `invitations-list-${testInfo.project.name}-${width}.png`) });
    await card.getByRole("button", { name: /^Overlaps QA Existing meeting/ }).click();
    const overlaps = page.getByRole("dialog", { name: "Overlapping meetings" });
    await expect(overlaps.getByText("QA Existing meeting")).toBeVisible();
    await overlaps.getByRole("button", { name: "Done", exact: true }).click();
    await expect(overlaps).toBeHidden();
    await card.getByRole("button", { name: "Original invitation from Priya Mehta" }).click();
    const original = page.getByRole("dialog", { name: "Original invitation" });
    await expect(original.getByText("Synthetic event details for rendered QA.")).toBeVisible();
    await original.getByRole("button", { name: "Done", exact: true }).click();
    await card.getByRole("button", { name: "Offer another time" }).click();
    const suggest = page.getByRole("dialog", { name: "Propose a new time" });
    await expect(suggest.getByRole("button", { name: "Send proposal" })).toBeEnabled();
    // One compact row: a start date with a start and an end time, the end following the start at the invitation's length.
    await expect(suggest.getByLabel("Start date")).toBeVisible();
    await expect(suggest.getByLabel("Start time")).toBeVisible();
    await expect(suggest.getByLabel("End time")).toBeVisible();
    await expect(suggest.getByLabel("End date")).toHaveCount(0);
    await expect(suggest.getByText("Current event time")).toHaveCount(0);
    await expect(suggest.getByText("Needs your reply")).toHaveCount(0);
    await expect(suggest.getByText(/· From Priya Mehta$/)).toBeVisible();
    await expect(suggest.getByRole("textbox", { name: "Add a note (optional)" })).toBeVisible();
    await expect(suggest.getByTestId("proposal-timeline")).toBeVisible();
    await expect(suggest).not.toContainText(/UTC|IST|GMT/);
    // Suggested times come first, above the time fields, as one-tap chips.
    const chips = suggest.getByText("Suggested", { exact: true });
    await expect(chips).toBeVisible();
    expect((await chips.boundingBox())!.y, "Suggested sits above the time fields").toBeLessThan((await suggest.getByLabel("Start date").boundingBox())!.y);
    // The one availability line, never a paragraph: you are free, and the one calendar nobody shared is counted, not drawn.
    await expect(suggest.getByRole("status")).toContainText(/Free for you and 3 teammates · 1 calendar not shared|Overlaps with/);
    // Four people do not become four stripes: the one that cannot be read is one pill, and the day keeps You and the three that can.
    await expect(suggest.getByRole("group", { name: /^Manish:/ })).toHaveCount(0);
    for (const name of ["You", "Priya Mehta", "Anoushka", "Divya"]) await expect(suggest.getByRole("group", { name: new RegExp(`^${name}:`) })).toBeVisible();
    const pill = suggest.getByRole("button", { name: "1 calendar not shared" });
    await expect(pill).toBeVisible();
    await expect(suggest.getByText("Calendar not shared", { exact: true })).toHaveCount(0);
    await pill.click();
    await expect(suggest.getByText("Manish", { exact: true })).toBeVisible();
    await expect(suggest.getByText("Calendar not shared", { exact: true })).toBeVisible();
    await pill.click();
    // The layout: the proposal beside the day from a tablet up, the day under the proposal on a phone, and never wider than the screen.
    const panel = (await suggest.locator("form > div").first().boundingBox())!, day = (await suggest.getByTestId("proposal-timeline").boundingBox())!, frame = (await suggest.boundingBox())!;
    expect(frame.width).toBeLessThanOrEqual(Math.min(1152, width - 32) + 1);
    if (width >= 768) {
      expect(day.x, "the day sits beside the proposal").toBeGreaterThanOrEqual(panel.x + panel.width - 1);
      expect(frame.width).toBeGreaterThan(720);
      expect(panel.width).toBeLessThanOrEqual(310);
    } else {
      expect(day.y, "the day sits under the proposal").toBeGreaterThanOrEqual(panel.y + panel.height - 1);
      expect(day.x).toBeGreaterThanOrEqual(frame.x);
      // Four people and you do not fit a phone: the columns scroll sideways inside the day, the page and the sheet never do.
      expect(await suggest.getByTestId("proposal-timeline").evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
      for (const [name, control] of [["Start date", suggest.getByLabel("Start date")], ["Start time", suggest.getByLabel("Start time")], ["End time", suggest.getByLabel("End time")], ["Send proposal", suggest.getByRole("button", { name: "Send proposal" })], ["Cancel", suggest.getByRole("button", { name: "Cancel" })], ["Previous day", suggest.getByRole("button", { name: "Previous day" })], ["a suggestion", suggest.getByRole("button", { name: /\d–\d.* [ap]m$/ }).first()]] as const) {
        // The sheet zooms in as it opens: measure once it has settled.
        await expect.poll(async () => (await control.boundingBox())!.height, { message: `${name} target`, timeout: 3000 }).toBeGreaterThanOrEqual(44);
      }
    }
    expect(await suggest.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // The timeline answers a click: a time on the day becomes the proposal, and the fields follow it.
    const before = await suggest.getByLabel("Start time").inputValue();
    await suggest.getByRole("application", { name: /Day timeline/ }).focus();
    await page.keyboard.press("ArrowDown");
    expect(await suggest.getByLabel("Start time").inputValue()).not.toBe(before);
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `invitations-detail-${testInfo.project.name}-${width}.png`) });
    await page.keyboard.press("Escape");
    await expect(suggest).toBeHidden();
    await card.getByRole("button", { name: "Accept", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Accept this invitation?" });
    await expect(sheet.getByText("QA Existing meeting")).toBeVisible();
    expect(calls.filter(call => call.path.endsWith("/attendance/rsvp/confirm"))).toHaveLength(0);
    await sheet.getByRole("button", { name: "Accept anyway" }).click();
    await expect(sheet).toBeHidden();
    expect(calls.filter(call => call.path.endsWith("/attendance/rsvp/confirm"))).toHaveLength(1);
    await expect(page.getByRole("heading", { name: "Responded" })).toBeVisible();
    await expect(page.getByRole("article", { name: "QA Product Sync" }).getByText("Accepted", { exact: true })).toBeVisible();
    expect(errors).toEqual([]); expect(unexpectedRequests).toEqual([]);
  });
}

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
    const card = (await account.getByRole("article", { name: privateLongTitle }).boundingBox())!;
    const heading = (await title.boundingBox())!;
    expect(heading.x + heading.width).toBeLessThanOrEqual(card.x + card.width + 1);
    expect(await title.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(errors).toEqual([]); expect(unexpectedRequests).toEqual([]);
});

for (const width of [390, 768, 1280]) {
  test(`Calendar header covers the scrolled Insights chart at ${width}px`, async ({ page }) => {
    await openFixture(page, width, false, "standard", false, true);
    await page.setViewportSize({ width, height: 620 });
    await page.route("**/api/one/calendar/meetings", route => {
      const { account_id } = route.request().postDataJSON() as { account_id: string };
      return route.fulfill({ json: { account_id, complete: true, memory_complete: true, next_offset: null, events: [] } });
    });
    await page.getByRole("tab", { name: "Insights", exact: true }).click();
    const today = page.getByRole("button", { name: /^Wednesday,/ });
    const header = page.locator("[data-app-top-bar]");
    await expect(today).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("calendar-scroll-root").evaluate(scroll => {
      const selected = scroll.querySelector('[aria-label="Meeting and deep focus time by day"] [aria-pressed="true"]')!;
      scroll.scrollTop += selected.getBoundingClientRect().top - 20;
    });
    const rect = (await today.boundingBox())!;
    expect(rect.y).toBeLessThan((await header.boundingBox())!.height);
    const desktopPaint = await header.evaluate((bar, { x, y }) => ({
      above: bar.contains(document.elementFromPoint(x, y)),
      opaque: getComputedStyle(bar).backgroundColor !== "rgba(0, 0, 0, 0)",
    }), { x: rect.x + rect.width / 2, y: Math.max(24, rect.y + 1) });
    expect(desktopPaint).toEqual({ above: true, opaque: true });
  });
}

for (const width of [390, 1280]) {
  test(`Calendar Insights library and notes at ${width}px`, async ({ page }) => {
    const fixture = await openFixture(page, width, false, "standard", false, true);
    await page.route("**/api/one/calendar/meetings", route => {
      const body = route.request().postDataJSON() as { date: string; time_zone: string; query: string; mode?: string; account_id: string };
      if (body.mode === "activity" || body.mode === "archive") {
        const fixtures = [
          { id: "design-review", title: "Design review", account: "default", start: "2026-10-14T05:00:00Z", end: "2026-10-14T05:30:00Z", attendee_count: 2, has_agenda: false },
          { id: "product-sync", title: "Product sync", account: "work", start: "2026-10-14T05:30:00Z", end: "2026-10-14T06:00:00Z" },
          { id: "release-check", title: "Release check", account: "work", start: "2026-10-02T09:00:00Z", end: "2026-10-02T09:30:00Z", status: "cancelled", cancel_reason: "Moved to async" },
          { id: "planning", title: "Planning", account: "default", start: "2026-10-12T09:00:00Z", end: "2026-10-12T09:30:00Z", outcome: "Approve the workspace" },
        ];
        const events = (body.mode === "activity" ? fixtures.slice(0, 2) : fixtures.slice(2))
          .filter(event => event.account === body.account_id)
          .map(({ start, end, ...event }) => ({
            status: "confirmed", can_edit: true, revision: "b".repeat(64), calendar_id: "primary", ...event,
            start: { dateTime: start }, end: { dateTime: end },
            attendees: [{ email: "maya@example.test", display_name: "Maya" }],
          }));
        return route.fulfill({
          json: { account_id: body.account_id, complete: true, memory_complete: true, next_offset: null, events },
        });
      }
      const rows = [
        { id: "notes", calendar_id: "primary", account_id: "default", occurrence_id: "a".repeat(64), grant_id: "b".repeat(64), sources: [{ calendar_id: "primary", event_id: "notes" }], title: "QA Design review", start: { dateTime: "2026-10-14T09:00:00Z" }, artifact_kinds: ["notes"], availability: { notes: "available" }, discovery: "checked", file_state: "available" },
        { id: "video", calendar_id: "primary", account_id: "default", occurrence_id: "c".repeat(64), grant_id: "b".repeat(64), sources: [{ calendar_id: "primary", event_id: "video" }], title: "QA Product demo", start: { dateTime: "2026-10-14T08:00:00Z" }, artifact_kinds: ["recording"], availability: { recording: "available" }, discovery: "checked", file_state: "available" },
      ];
      return route.fulfill({ json: { complete: true, calendar_complete: true, next_cursor: null, limitations: [], checked_events: 2, meeting_file_access: "ready", account_id: body.account_id, date: body.date, time_zone: body.time_zone, meetings: rows.filter(row => row.title.toLowerCase().includes((body.query || "").toLowerCase())) } });
    });
    await page.route(/\/api\/one\/calendar\/meetings\/(?:approved-)?detail$/, route => route.fulfill({ json: { complete: true, discovery: "checked", calendar_id: "primary", event: { title: "QA Design review" }, artifacts: [
      { file_id: "qa-doc", kind: "notes", state: "available", title: "QA Meeting notes", url: "https://docs.google.com/document/d/qa-doc", text: "Synthetic browser fixture only.", text_format: "plain", can_download: true },
      { file_id: "qa-transcript", kind: "transcript", state: "permission_required" },
    ] } }));
    await page.getByRole("tab", { name: "Insights", exact: true }).click();
    await expect(page.getByRole("heading", { name: "This week at a glance" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Schedule health & recent changes" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Past & cancelled meetings" })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Calendar account:/ })).toHaveCount(0);
    const chart = page.getByRole("button", { name: /^Monday,/ });
    await chart.click();
    await expect(chart).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Shorten to 25m" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add agenda" })).toBeVisible();
    await expect(page.getByText("Reason: Moved to async")).toBeVisible();
    await expect(page.getByText(/^Outcome: Approve the workspace/)).toBeVisible();
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `insights-overview-${width}.png`), fullPage: true });
    const libraryEntry = page.getByRole("button", { name: "Meeting files" });
    await libraryEntry.scrollIntoViewIfNeeded();
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `insights-entry-${width}.png`) });
    await libraryEntry.click();
    await page.getByRole("tab", { name: "Notes", exact: true }).click();
    await expect(page.getByRole("button", { name: /QA Product demo/ })).toBeVisible();
    await expect(page.getByText(/Notes access is not verified/)).toBeVisible();
    await page.getByRole("searchbox").fill("Design");
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `insights-library-${width}.png`), fullPage: true });
    await page.getByRole("button", { name: /QA Design review/ }).click();
    await expect(page.getByRole("button", { name: "Open", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Download" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Ask One about this meeting" })).toHaveCount(0);
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `insights-meeting-${width}.png`), fullPage: true });
    await page.getByTestId("calendar-scroll-root").evaluate(element => { element.scrollTop = element.scrollHeight; });
    const askBounds = (await page.getByRole("button", { name: "Download" }).boundingBox())!;
    const chromeBounds = (await page.getByTestId("reserved-bottom-chrome").boundingBox())!;
    expect(askBounds.y + askBounds.height).toBeLessThanOrEqual(chromeBounds.y);
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `insights-meeting-actions-${width}.png`) });
    await expect(page.getByText("Synthetic browser fixture only.")).toBeVisible();
    await expect(page.getByText("QA Meeting notes")).toBeVisible();
    await page.getByRole("button", { name: "Back to recordings and notes" }).click();
    await expect(page.getByRole("searchbox")).toHaveValue("Design");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(fixture.errors).toEqual([]);
  });
}

for (const width of [390, 1280]) {
  test(`Calendar meeting grant stays ready across an empty day and denied Meet day at ${width}px`, async ({ page }) => {
    const fixture = await openFixture(page, width);
    await page.route("**/api/one/calendar/insights", route => route.fulfill({ json: {
      complete: true, meeting_count: 0, meeting_minutes: 0, overlaps: 0, back_to_back: 0,
      time_zone: "Asia/Kolkata", days: [], recurring: [], focus: [],
    } }));
    await page.route("**/api/one/calendar/meetings", route => {
      const body = route.request().postDataJSON() as { date: string; time_zone: string };
      const denied = body.date !== "2026-10-14";
      const meetings = denied ? [{
        id: "restricted", calendar_id: "primary", account_id: "default",
        occurrence_id: "d".repeat(64), grant_id: "b".repeat(64),
        sources: [{ calendar_id: "primary", event_id: "restricted" }],
        title: "QA Restricted meeting", start: { dateTime: "2026-10-15T09:00:00Z" },
        artifact_kinds: [], availability: {}, discovery: "meet_discovery_denied", file_state: "unknown",
      }] : [];
      return route.fulfill({ json: {
        complete: !denied, calendar_complete: true, next_cursor: null, limitations: denied ? ["meet_discovery_denied"] : [],
        checked_events: denied ? 1 : 0, meeting_file_access: "ready", meetings,
        account_id: "default", date: body.date, time_zone: body.time_zone,
      } });
    });
    await page.getByRole("tab", { name: "Insights", exact: true }).click();
    await page.getByRole("button", { name: /Recordings & Notes/ }).click();
    await expect(page.getByText("No timed meetings for this day.")).toBeVisible();
    await page.getByRole("button", { name: "Next day" }).click();
    await expect(page.getByText(/Google denied the Meet discovery check/)).toBeVisible();
    await expect(page.getByRole("button", { name: /QA Restricted meeting/ })).toBeVisible();
    await expect(page.getByText("No timed meetings for this day.")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Allow recording and notes access" })).toHaveCount(0);
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `insights-denied-with-ready-grant-${width}.png`) });
    await page.getByRole("button", { name: "Previous day" }).click();
    await expect(page.getByText("No timed meetings for this day.")).toBeVisible();
    await expect(page.getByTestId("calendar-action")).toBeEmpty();
    expect(fixture.errors).toEqual([]);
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
    await expect(cards).toHaveCount(10);
    await expect(page.getByRole("article", { name: "QA Tomorrow" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Needs your reply" })).toHaveCount(1);
    await expect(page.getByRole("tablist", { name: "Invitation filters" })).toHaveCount(0);
    await page.screenshot({ path: path.join(screenshotDirectory, `invitations-day-list-${width}.png`) });
    for (const index of [1, 9]) {
      const source = page.getByRole("article", { name: `QA Invitation ${index}`, exact: true }).getByRole("button", { name: /^Original invitation from/ });
      await source.scrollIntoViewIfNeeded();
      await source.click();
      const modal = page.getByRole("dialog", { name: "Original invitation", exact: true });
      await expect(modal.getByRole("heading", { name: `QA Invitation ${index}` })).toBeVisible();
      const detailBox = (await modal.boundingBox())!;
      expect(Math.abs(detailBox.x + detailBox.width / 2 - width / 2)).toBeLessThanOrEqual(2);
      await page.screenshot({ path: path.join(screenshotDirectory, `invitations-day-selected-${index}-${width}.png`) });
      await modal.getByRole("button", { name: "Done", exact: true }).click();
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


test("decline drafts the email from one line, sends it once and stays on the same Calendar page", async ({ page }) => {
  const { calls, errors, unexpectedRequests } = await openFixture(page, 390);
  await page.getByRole("tab", { name: "Invitations", exact: true }).click();
  await page.getByRole("button", { name: "Decline QA Product Sync", exact: true }).click();
  // The reason is asked for on the card itself; nothing is sent until a reviewed email is confirmed.
  const form = page.getByRole("form", { name: "Decline QA Product Sync" });
  const send = form.getByRole("button", { name: "Send Decline", exact: true });
  const byEmail = form.getByRole("button", { name: "Write an email reply instead", exact: true });
  await expect(send).toBeDisabled();
  await expect(byEmail).toBeDisabled();
  await form.getByLabel("Reason for declining").fill("I have another commitment.");
  await expect(send).toBeEnabled();
  await byEmail.click();
  const reason = page.getByRole("dialog", { name: "Decline QA Product Sync" });
  const draft = reason.getByRole("button", { name: "Draft reply", exact: true });
  await expect(reason.getByLabel("Reason (one line)")).toHaveValue("I have another commitment.");
  await draft.click();
  const review = page.getByRole("dialog", { name: "Review your reply" });
  await expect(review.getByText("qa-organizer-0@example.test")).toBeVisible();
  await expect(review.getByLabel("Message")).toHaveValue("I have another commitment.");
  expect(calls.filter(call => call.path.endsWith("/attendance/workspace/confirm"))).toHaveLength(0);
  await review.getByRole("button", { name: "Decline & send", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(page.url()).toContain("/calendar-connected-fixture");
  expect(calls.filter(call => call.path.endsWith("/attendance/workspace/confirm"))).toHaveLength(1);
  expect(errors).toEqual([]); expect(unexpectedRequests).toEqual([]);
});

for (const width of [320, 390, 480, 481, 768, 1440]) {
  test(`Meeting inspector title, Join, close and invitation reply stay aligned at ${width}px`, async ({ page }, testInfo) => {
    const { errors, unexpectedRequests, calls } = await openFixture(page, width, false, "busy", false, true);
    const title = width === 390 ? "Hushh Growth Sync" : "QA Client Call with a deliberately long title for the invitation header";
    await page.route("**/api/one/calendar/board/day", async route => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      const board = (await import("./fixtures/calendar-board-day")).calendarBoardDayFixture({
        day: String(body.date), zone: String(body.time_zone), durationMinutes: Number(body.duration_minutes), now: qaNow, busy: true,
        instant: (day, clock) => Date.parse(`${day}T${clock}:00+05:30`),
      });
      board.accounts[1]!.events[0]!.title = title;
      await route.fulfill({ json: board });
    });
    // The account menu no longer carries Refresh; moving off the day and back reads the overridden day again.
    await chooseDay(page, "2026-10-15");
    await chooseDay(page, "2026-10-14");
    await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
    // Under 768px the meeting opens in a bottom sheet; from 768px it opens beside the timeline in the same 880px shell.
    const panel = width < 768 ? page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: title }) }) : page.getByRole("region", { name: "Meeting inspector" });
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
    // Every target is at least 44px, the title never runs under Close, and Join is the full-width call to action under the title.
    expect(joinBounds.height).toBeGreaterThanOrEqual(44);
    expect(closeBounds.width).toBeGreaterThanOrEqual(44);
    expect(closeBounds.height).toBeGreaterThanOrEqual(44);
    expect(titleBounds.x + titleBounds.width).toBeLessThanOrEqual(closeBounds.x + 1);
    expect(joinBounds.y).toBeGreaterThanOrEqual(titleBounds.y + titleBounds.height);
    expect(joinBounds.width).toBeGreaterThan(panelBounds.width / 2);
    expect(joinBounds.x).toBeGreaterThanOrEqual(panelBounds.x);
    expect(joinBounds.x + joinBounds.width).toBeLessThanOrEqual(panelBounds.x + panelBounds.width + 1);
    const handoff = new URL((await join.getAttribute("href"))!);
    expect(handoff.origin + handoff.pathname).toBe("https://accounts.google.com/AccountChooser");
    expect(handoff.searchParams.get("Email")).toBe("qa-work@example.com");
    await expect(join).toHaveAttribute("target", "_blank");
    // The invitation reply keeps equal Decline and Accept targets, with the longer offer under them.
    const decline = panel.getByRole("button", { name: "Decline", exact: true });
    const accept = panel.getByRole("button", { name: "Accept", exact: true });
    const declineBounds = (await decline.boundingBox())!;
    const acceptBounds = (await accept.boundingBox())!;
    expect(declineBounds.x + declineBounds.width).toBeLessThan(acceptBounds.x);
    expect(declineBounds.width).toBeCloseTo(acceptBounds.width, 0);
    expect(declineBounds.height).toBeGreaterThanOrEqual(44);
    const offer = (await panel.getByRole("button", { name: "Decline & offer another time", exact: true }).boundingBox())!;
    expect(offer.width).toBeLessThan(acceptBounds.x + acceptBounds.width - declineBounds.x);
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `calendar-meeting-inspector-${testInfo.project.name}-${width}.png`) });
    await decline.click();
    await panel.getByLabel("Reason for declining").fill("A different commitment.");
    const back = panel.getByRole("button", { name: "Back", exact: true });
    await expect(decline).toBeEnabled();
    expect((await join.boundingBox())!.x).toBe(joinBounds.x);
    await back.click();
    await expect(decline).toBeVisible();
    await expect(accept).toBeVisible();
    expect(calls.some(call => call.path.endsWith("/attendance/rsvp/confirm"))).toBe(false);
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
  await page.getByRole("button", { name: "Follow-ups", exact: true }).click();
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
  const duration = review.getByRole("combobox", { name: "Duration" });
  await expect(duration).toHaveCSS("font-size", "16px");
  await expect(duration).toHaveCSS("line-height", "24px");
  await expect(duration).toHaveCSS("font-weight", "400");
  await duration.click();
  await page.getByRole("option", { name: "60 min", exact: true }).click();
  await review.getByRole("button", { name: "Schedule", exact: true }).click();
  const booking = page.getByRole("dialog", { name: "Schedule meeting", exact: true });
  await expect(booking).toHaveAttribute("data-connect-type-scale", "page");
  await expect(booking.getByRole("combobox", { name: "Duration" })).toHaveText("60 min");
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
  let requested = 0;
  await page.route("**/api/one/calendar/board/day", async route => { requested += 1; await gate; await route.fallback(); });
  await page.getByTestId("calendar-fixture-toggle-mounted").evaluate(button => (button as HTMLButtonElement).click());
  await expect(page.getByRole("button", { name: /^QA Design Review/ }).first()).toBeVisible({ timeout: 2000 });
  await expect(page.getByRole("status", { name: "Checking all connected calendars" })).toHaveCount(0);
  await expect(page.getByText("Checking calendars…")).toHaveCount(0);
  await expect.poll(() => requested).toBeGreaterThan(0);
  release();
  expect(errors).toEqual([]);
});
