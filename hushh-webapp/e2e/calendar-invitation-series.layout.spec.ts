import { expect, test, type Locator, type Page } from "./helpers/test";
import path from "node:path";
import { dayEvents, openFixture, qaNow, registerCalendarConnectedFixture, screenshotDirectory } from "./fixtures/calendar-connected-workspace-harness";

registerCalendarConnectedFixture();

const ref = (letter: string) => letter.repeat(64);
/** One pending series the server signed for the tab, and one all-day invitation. Invented people. */
function invitations(page: Page, answers: Record<string, unknown>[]) {
  return async () => {
    const [first] = dayEvents("2026-10-14");
    const organizer = (name: string, index: number) => ({ displayName: name, email: `qa-organizer-${index}@example.test` });
    await page.route("**/api/one/calendar/invitations", route => route.fulfill({ json: {
      events: [
        { ...first, title: "QA Standup", response_status: "needsAction", can_respond: true, conflicts: [], organizer: organizer("Priya Mehta", 0), attendees: [],
          recurring_event_id: "series", series_available: true, following_available: true, review_ref: ref("a"), review_revision: ref("b"),
          recurrence_summary: "Weekdays", instance_count: 65, next_time: "Wed, Oct 14 · 10:00 AM - 10:30 AM IST", conflict_summary: "No conflicts" },
        { ...first, id: "all-day", title: "QA Offsite", start: { date: "2026-10-14" }, end: { date: "2026-10-15" }, conference_url: null, conference_name: null,
          response_status: "needsAction", can_respond: true, conflicts: [], organizer: organizer("Rohan Kapoor", 1), attendees: [] },
      ],
      review: { card: `${qaNow / 1000}.${"c".repeat(24)}`, chat: "calendar-invitations", total: 1, rows: [{ ref: ref("a"), revision: ref("b"), proof: ref("d") }] },
      people: {}, pending_count: 2, unreadable_calendars: [], time_zone: "Asia/Kolkata", complete: true, account_email: "qa-owner@example.com",
      start_at: "2026-10-14T00:00:00Z", end_at: "2027-01-12T00:00:00Z",
    } }));
    await page.route("**/api/kai/gmail/status/*", route => route.fulfill({ json: { connected: true, google_email: "qa-owner@example.com", send_permission_granted: true } }));
    await page.route("**/api/one/calendar/attendance/rsvp/batch", route => {
      const body = route.request().postDataJSON() as { items: Record<string, unknown>[] };
      answers.push(...body.items);
      return route.fulfill({ json: { results: body.items.map(item => ({ ref: item.ref, status: item.response, response: item.response, scope: item.scope, attempt: 0 })) } });
    });
    await page.route("**/api/one/calendar/invitations/decision", route => route.fulfill({ json: {
      ...(route.request().postDataJSON() as { event_id: string; calendar_id: string }), account_email: "qa-owner@example.com", conflicts: [],
      availability: { state: "free", complete: true, checked_at: new Date(qaNow).toISOString(), accounts: [], suggested_openings: [] },
    } }));
    await page.route("**/api/one/calendar/invitations/day-view", route => route.fulfill({ json: {
      date: (route.request().postDataJSON() as { date: string }).date, time_zone: "Asia/Kolkata", people: [],
      you: { complete: true, accounts: [], busy: [], original: null },
    } }));
  };
}

/** Everything inside the dialog's edges, every control a full tap target, and equal gutters. */
async function measured(dialog: Locator, width: number) {
  // Measured once it has stopped moving, not on its way in.
  await dialog.evaluate(element => Promise.all(element.getAnimations().map(motion => motion.finished.catch(() => undefined))));
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  const found = await dialog.evaluate(element => {
    const edge = element.getBoundingClientRect();
    return {
      overflow: element.scrollWidth - element.clientWidth, selects: element.querySelectorAll("select").length,
      controls: [...element.querySelectorAll<HTMLElement>("[role=radio], form > button, footer button")].map(control => {
        const rect = control.getBoundingClientRect();
        return { name: control.textContent, height: rect.height, left: rect.left - edge.left, right: edge.right - rect.right, clipped: control.scrollWidth > control.clientWidth + 1 };
      }),
    };
  });
  expect(found.overflow).toBeLessThanOrEqual(1);
  expect(found.selects).toBe(0);
  for (const control of found.controls) {
    expect(control.height, control.name ?? "").toBeGreaterThanOrEqual(40);
    expect(control.clipped, control.name ?? "").toBe(false);
    expect(Math.min(control.left, control.right), control.name ?? "").toBeGreaterThanOrEqual(8);
  }
  return found.controls;
}

for (const width of [320, 390, 768, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`a repeating and an all-day invitation read and answer cleanly at ${width}px ${theme}`, async ({ page }) => {
    const answers: Record<string, unknown>[] = [];
    const { errors, unexpectedRequests } = await openFixture(page, width, false, "standard", false, false, { beforeOpen: invitations(page, answers) });
    if (theme === "dark") await page.evaluate(() => document.documentElement.classList.add("dark"));
    const shot = (name: string) => page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `${name}-${width}-${theme}.png`) });
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    const card = page.getByRole("article", { name: "QA Standup" });
    await expect(card).toHaveCount(1);
    await expect(card.getByText("Weekdays · 65 upcoming", { exact: true })).toHaveCount(0);
    await expect.poll(() => card.evaluate(element => {
      const panel = element.closest('[role="tabpanel"]')!;
      return panel.getBoundingClientRect().left - panel.closest("[data-swipe-views-root]")!.getBoundingClientRect().left;
    })).toBe(0);
    await shot("series-board");
    const cardBox = (await card.boundingBox())!;
    const declineBtn = (await card.getByRole("button", { name: "Decline QA Standup", exact: true }).boundingBox())!;
    const maybeBtn = (await card.getByRole("button", { name: "Maybe QA Standup", exact: true }).boundingBox())!;
    const acceptBtn = (await card.getByRole("button", { name: "Accept", exact: true }).boundingBox())!;
    expect(Math.abs(declineBtn.y - maybeBtn.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(declineBtn.y - acceptBtn.y)).toBeLessThanOrEqual(1);
    expect(acceptBtn.x + acceptBtn.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1);

    await card.getByRole("button", { name: "Accept", exact: true }).click();
    const accept = page.getByRole("dialog");
    await expect(accept.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await expect(accept.getByRole("radio", { name: "This event", exact: true })).toBeChecked();
    await expect(accept.getByLabel("Message", { exact: true })).toHaveValue(/Yes, I’ll be there for “QA Standup” on Wed 14 Oct/);
    await accept.getByRole("radio", { name: "All events", exact: true }).click();
    await expect(accept.getByLabel("Message", { exact: true })).toHaveValue(/Yes, I’ll be there for all the “QA Standup” meetings\./);
    await shot("series-accept");
    await measured(accept, width);
    await accept.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // Maybe asks the same question in the same place.
    await card.getByRole("button", { name: "Maybe QA Standup", exact: true }).click();
    const maybe = page.getByRole("dialog", { name: "Reply Maybe" });
    await expect(maybe.getByRole("radio", { name: "This event", exact: true })).toBeChecked();
    await shot("series-maybe");
    await measured(maybe, width);
    await maybe.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.getByRole("button", { name: "Offer another day", exact: true }).click();
    const offer = page.getByRole("dialog");
    await expect(offer.getByText("Your day is clear.", { exact: true })).toBeVisible();
    await expect(offer.getByLabel("Start time")).toHaveCount(0);
    await shot("day-offer");
    await measured(offer, width);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.getByRole("button", { name: "Decline QA Standup", exact: true }).click();
    const decline = page.getByRole("dialog", { name: "Decline invitation" });
    await expect(decline.getByRole("radio", { name: "This event", exact: true })).toBeChecked();
    await expect(decline.getByLabel("Message", { exact: true })).toHaveValue(/Sorry, I can’t make “QA Standup” on Wed 14 Oct/);
    await shot("single-decline");
    const controls = await measured(decline, width);
    const before = (await decline.boundingBox())!;
    const [single, following, series] = controls;
    expect(Math.abs(single!.left - series!.right)).toBeLessThanOrEqual(1);
    expect(following!.name).toBe("This and following");
    await decline.getByRole("radio", { name: "All events", exact: true }).click();
    await expect(decline.getByLabel("Message", { exact: true })).toHaveValue(/Sorry, I can’t make all the “QA Standup” meetings\./);
    await shot("series-decline");
    expect((await decline.boundingBox())!.width).toBe(before.width);
    await decline.getByRole("button", { name: "Reply without email", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ response: "declined", scope: "series", note: "", ref: ref("a"), proof: ref("d") });
    expect(errors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
}

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`proposal mail stays in review until Send at ${width}px ${theme}`, async ({ page }) => {
    const answers: Record<string, unknown>[] = [];
    const sent: Record<string, unknown>[] = [];
    const owner = "qa-owner@example.com";
    let connected = false;
    let wrongSender = true;
    const { errors, unexpectedRequests } = await openFixture(page, width, false, "standard", false, false, {
      beforeOpen: async () => {
        await invitations(page, answers)();
        await page.route("**/api/kai/gmail/status/*", route => route.fulfill({ json: { connected, google_email: owner, send_permission_granted: connected } }));
        await page.route("**/api/one/email/prepare", route => route.fulfill({ json: {
          action_id: "selected", sender_token: "synthetic", sender_label: wrongSender ? "different@example.com" : owner,
        } }));
        await page.route("**/api/one/email/send", route => {
          sent.push(route.request().postDataJSON());
          return route.fulfill({ json: { state: "sent", action_id: "selected" } });
        });
      },
    });
    if (theme === "dark") await page.evaluate(() => document.documentElement.classList.add("dark"));
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    const draft = page.getByRole("dialog", { name: "Mail draft" });
    const open = async () => {
      await page.getByRole("article", { name: "QA Standup" }).getByRole("button", { name: "Offer another time" }).click();
      const offer = page.getByRole("dialog", { name: "Offer another time" });
      await offer.getByLabel("Start time").fill("23:00");
      await offer.getByLabel("End time").fill("23:30");
      await offer.getByRole("button", { name: "Review draft" }).click();
      await expect(draft).toBeVisible();
      await measured(draft, width);
      const message = await draft.getByLabel("Message", { exact: true }).inputValue();
      expect(message).toContain("11:00–11:30 PM IST");
      expect(message).not.toMatch(/Asia\/Kolkata|hold|24 hours|23:00/i);
    };
    const capture = async (state: string, cta: Locator) => {
      await expect(cta).toBeInViewport();
      const primary = (await cta.boundingBox())!;
      const secondary = (await draft.getByRole("button", { name: "Change time" }).boundingBox())!;
      expect(secondary.x + secondary.width).toBeLessThan(primary.x);
      expect(Math.abs(primary.y - secondary.y)).toBeLessThanOrEqual(1);
      if (state !== "ready") {
        const error = (await draft.getByRole("alert").boundingBox())!;
        expect(error.y + error.height).toBeLessThan(primary.y);
      }
      await page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `offer-${state}-${width}-${theme}.png`) });
    };
    await open();
    const link = draft.getByRole("link", { name: "Connect Mail" });
    await expect(link).toHaveAttribute("href", /connector%3Agmail/);
    await capture("connect", link);
    await page.keyboard.press("Escape");
    connected = true;
    await open();
    const send = draft.getByRole("button", { name: "Send proposal" });
    await capture("ready", send);
    await send.hover();
    await send.click();
    await expect(draft.getByRole("alert")).toHaveText(/account changed/);
    await capture("error", draft.getByRole("button", { name: "Done", exact: true }));
    expect(sent).toEqual([]);
    await page.keyboard.press("Escape");
    wrongSender = false;
    await open();
    await send.click();
    await expect(draft).toBeHidden();
    expect(sent).toEqual([expect.objectContaining({ to: "qa-organizer-0@example.test", body: expect.stringContaining("11:00–11:30 PM IST") })]);
    expect(answers).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
    expect(errors).toEqual([]);
  });
}
