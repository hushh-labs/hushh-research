import type { Page } from "@playwright/test";
import { combinedMeetings } from "./calendar-connected-workspace-harness";

/** Meetings on three accounts. The fixture clock is Wednesday 14 October 2026, 09:35 in Kolkata. */
export const insightsEvents = [
  { id: "planning", title: "Planning", account: "default", start: "2026-10-12T09:00:00Z", end: "2026-10-12T09:30:00Z", attendees: [["lin@acme.com", "Lin"]] },
  { id: "weekly", title: "Weekly review", account: "default", start: "2026-10-13T08:30:00Z", end: "2026-10-13T09:00:00Z", recurring_event_id: "weekly",
    attendees: [["manish@example.test", "Manish"], ["chris@acme.com", "Chris"]] },
  { id: "design", title: "Design review", account: "default", start: "2026-10-14T05:00:00Z", end: "2026-10-14T05:30:00Z", attendees: [] },
  { id: "mentor", title: "Mentor call", account: "default", start: "2026-10-06T10:00:00Z", end: "2026-10-06T10:30:00Z", attendees: [["vibhas@iitkgp.ac.in", "Vibhas Rao"]] },
  { id: "release", title: "Release check", account: "work", start: "2026-10-02T09:00:00Z", end: "2026-10-02T09:30:00Z", status: "cancelled", cancel_reason: "Moved to async", attendees: [["maya@example.test", "Maya"]] },
  { id: "daily", title: "Daily sync", account: "work", start: "2026-10-08T07:00:00Z", end: "2026-10-08T07:30:00Z", recurring_event_id: "daily", outcome: "Launch moves to Friday", attendees: [] },
] as const;

/** Notes and recordings the signed-in account already exposes, by civil day. */
const filesByDay: Record<string, { id: string; account: string; title: string; start: string; kinds: string[] }[]> = {
  "2026-10-13": [{ id: "weekly", account: "default", title: "Weekly review", start: "2026-10-13T08:30:00Z", kinds: ["recording", "notes"] }],
  "2026-10-12": [{ id: "planning", account: "default", title: "Planning", start: "2026-10-12T09:00:00Z", kinds: ["notes"] }],
  "2026-10-06": [{ id: "mentor", account: "default", title: "Mentor call", start: "2026-10-06T10:00:00Z", kinds: ["recording"] }],
};

const source = { occurrence_ref: "occ-weekly", artifact_ref: "doc-weekly", revision: "1", passage_id: "p1", start: 0, end: 40, date: "2026-10-13" };

/** Everything the Insights page and its sheets read, answered from the fixture. */
export async function routeInsights(page: Page) {
  await page.route("https://drive.google.com/**", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Synthetic recording preview</title>" }));
  // One guest is known to Hussh by their own name; the other keeps the calendar's.
  await page.route("**/api/one/calendar/people/lookup", route => route.fulfill({ json: {
    people: { "manish@example.test": { userId: "manish", displayName: "Manish Rao", photoUrl: null } },
  } }));
  await page.route("**/api/one/calendar/meetings/open", route => route.fulfill({ json: { url: "https://drive.google.com/file/d/qa-video/preview" } }));
  await page.route("**/api/one/calendar/meetings/workspace", route => route.fulfill({ json: {
    event: { title: "Weekly review" }, availability: null, discovery: "checked", complete: true, has_notes: true, occurrence_ref: "occ-weekly", earlier_dates: [],
    original: { text: "We went through the test results and agreed the launch moves to Friday." },
    developments: {
      lead: { text: "Launch moves to Friday after the test results.", quote: "the launch moves to Friday", source },
      changes: [],
      followups: [{ ref: "customer-update", known: false, text: "Draft the customer update", quote: "draft the customer update", due_wording: "Due 19 Oct 2026", owner_quote: "I will draft the customer update", source }],
      model_ran: true,
    },
  } }));
  await page.route(/\/api\/one\/calendar\/meetings\/(?:approved-)?detail$/, route => route.fulfill({ json: {
    complete: true, discovery: "checked", calendar_id: "primary", event: { title: "Weekly review" },
    artifacts: [
      { file_id: "qa-doc", kind: "notes", state: "available", title: "Meeting notes", url: "https://docs.google.com/document/d/qa-doc", text: "Synthetic browser fixture only.", text_format: "plain", can_download: true },
      { file_id: "qa-video", kind: "recording", state: "available", title: "Meeting recording", url: "https://drive.google.com/file/d/qa-video/view", can_download: false },
    ],
  } }));
  await page.route("**/api/one/calendar/meetings", route => {
    const body = route.request().postDataJSON() as { date: string; time_zone: string; account_id: string; mode?: string; days?: number };
    const eventsFor = (mode: "activity" | "archive") => {
      const week = (day: string) => day >= "2026-10-12" && day <= "2026-10-18";
      return insightsEvents.filter(event => event.account === body.account_id && (mode === "activity") === week(event.start.slice(0, 10)))
        .map(({ start, end, attendees, ...event }) => ({
          status: "confirmed", can_edit: true, revision: "b".repeat(64), calendar_id: "primary", account_id: body.account_id, ...event,
          start: { dateTime: start }, end: { dateTime: end },
          attendees: attendees.map(([email, display_name]) => ({ email, display_name })),
        }));
    };
    if (body.mode === "combined" || body.mode === "activity" || body.mode === "archive") {
      const combined = combinedMeetings(body.account_id, eventsFor("archive"), eventsFor("activity"));
      return route.fulfill({ json: body.mode === "combined" ? combined : combined[body.mode] });
    }
    // The file index requests a lookback window ending on the selected civil date.
    const end = Date.parse(body.date);
    const start = end - ((body.days ?? 1) - 1) * 86_400_000;
    const files = Object.entries(filesByDay).flatMap(([day, rows]) => Date.parse(day) >= start && Date.parse(day) <= end ? rows : []);
    const meetings = files.filter(row => row.account === body.account_id).map(row => ({
      id: row.id, calendar_id: "primary", account_id: row.account, occurrence_id: "a".repeat(64), grant_id: "b".repeat(64),
      sources: [{ calendar_id: "primary", event_id: row.id }], title: row.title, start: { dateTime: row.start },
      artifact_kinds: row.kinds, availability: {}, discovery: "checked", file_state: "available",
    }));
    return route.fulfill({ json: { complete: true, calendar_complete: true, next_cursor: null, limitations: [], checked_events: meetings.length,
      meeting_file_access: body.account_id === "default" ? "ready" : "missing", account_id: body.account_id, date: body.date, time_zone: body.time_zone, meetings } });
  });
}

/** Every distinct rendered font size inside the Insights page and its open sheet. */
export const fontSizes = (page: Page) => page.evaluate(() => {
  const sizes = new Set<string>();
  const roots = [...document.querySelectorAll('[data-one-type-scale="16-14-12"]')];
  for (const root of roots) for (const node of root.querySelectorAll("*")) {
    if (node instanceof SVGElement) continue;
    const own = [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent?.trim());
    const field = node instanceof HTMLInputElement;
    if (!own && !field) continue;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") continue;
    // The swipe row keeps its reveal labels mounted even while completely hidden.
    if (node.getAttribute("aria-hidden") === "true" && style.opacity === "0") continue;
    sizes.add(style.fontSize);
  }
  return [...sizes].sort();
});
