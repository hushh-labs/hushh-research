import { describe, expect, it } from "vitest";
import { buildBriefInputs, overlapFacts, toBriefItems, type BriefInputs } from "@/lib/calendar/calendar-schedule-brief";
import { followupTasksFrom, scheduleTasksFrom } from "@/lib/calendar/use-schedule-tasks";
import type { BriefReply } from "@/lib/calendar/calendar-schedule-reads";
import type { FocusBlock, TodoItem } from "@/lib/todos/todo-list-model";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";

const zone = "UTC";
const now = Date.parse("2026-11-25T11:00:00Z");
const meeting = (id: string, from: string, to: string, extra: Partial<CalendarEventSummary> = {}): CalendarEventSummary =>
  ({ id, account_id: "default", calendar_id: "primary", title: id, start: { dateTime: `2026-11-25T${from}:00Z` }, end: { dateTime: `2026-11-25T${to}:00Z` }, ...extra });
const task = (id: string, title: string, dueDate: string, extra = {}) => ({ id, title, dueDate, ...extra });
const openings = [{ start_at: "2026-11-25T11:45:00Z", end_at: "2026-11-25T15:00:00Z" }];

const base = (over: Partial<BriefInputs> = {}): BriefInputs => ({
  date: "2026-11-25", zone, now, events: [], openings, tasks: [], prep: [], privateOwner: false, observed: new Map(), ...over,
});

describe("What One is asked about comes only from real data", () => {
  it("asks nothing on a quiet day, and never about a task with no real opening before it is due", () => {
    expect(buildBriefInputs(base()).empty).toBe(true);
    expect(buildBriefInputs(base({ tasks: [task("old", "Overdue report", "2026-11-20")] })).empty).toBe(true);
    expect(buildBriefInputs(base({ openings: [], tasks: [task("a", "Invite customers", "2026-11-27")] })).empty).toBe(true);
  });

  it("offers each task only slots that end by its real deadline, earliest deadline first", () => {
    const built = buildBriefInputs(base({ tasks: [task("b", "Prepare roadmap", "2026-11-30"), task("a", "Invite customers", "2026-11-25", { dueTime: "12:30" })] }));
    expect(built.facts.tasks.map(item => item.title)).toEqual(["Invite customers", "Prepare roadmap"]);
    const first = built.facts.tasks[0]!;
    expect(first.slots.every(slot => Date.parse(slot.end_at) <= Date.parse("2026-11-25T12:30:00Z"))).toBe(true);
    expect(first.slots.map(slot => slot.end_at)).toEqual(["2026-11-25T12:15:00.000Z", "2026-11-25T12:30:00.000Z"]);
  });

  it("asks the same question for the whole quarter hour, so a passing minute never costs a new answer", () => {
    const tasks = [task("a", "Invite customers", "2026-11-27")];
    const early = buildBriefInputs(base({ tasks, now: Date.parse("2026-11-25T11:01:00Z") }));
    const later = buildBriefInputs(base({ tasks, now: Date.parse("2026-11-25T11:14:00Z") }));
    expect(later.fingerprint).toBe(early.fingerprint);
    expect(buildBriefInputs(base({ tasks, now: Date.parse("2026-11-25T11:16:00Z") })).facts.tasks[0]!.slots[0]!.start_at).toBe("2026-11-25T11:45:00.000Z");
  });

  it("does not ask again for a task that already has a Focus block that still stands", () => {
    const block: FocusBlock = { eventRef: "evt", account: "default", start: "2026-11-25T12:00:00.000Z", end: "2026-11-25T12:30:00.000Z", status: "confirmed", bookedAt: "2026-11-25T09:00:00.000Z" };
    const held = task("a", "Invite customers", "2026-11-27", { focusBlock: block });
    expect(buildBriefInputs(base({ tasks: [held] })).empty).toBe(true);
    // The same event is gone from a complete read of that day: One may reconsider.
    const gone = buildBriefInputs(base({ tasks: [held], observed: new Map([["a", []]]) }));
    expect(gone.facts.tasks.map(item => item.ref)).toEqual(["t1"]);
  });

  it("finds meetings that really run together and names them by a short ref, not by a provider id", () => {
    const built = buildBriefInputs(base({ events: [meeting("Client call", "15:00", "16:00"), meeting("Supplier", "15:15", "15:45"), meeting("Later", "17:00", "18:00")] }));
    expect(built.facts.overlaps).toEqual([["m1", "m2"]]);
    expect(built.facts.meetings.map(item => item.ref)).toEqual(["m1", "m2", "m3"]);
    expect(JSON.stringify(built.facts)).not.toContain("primary");
  });

  it("names an earlier occurrence by its keyed id for a private agent and by calendar and event for the shared hub", () => {
    const upcoming = meeting("Weekly sync", "15:00", "16:00", { recurring_event_id: "series" });
    const earlier = meeting("a".repeat(64), "15:00", "16:00", { recurring_event_id: "series" });
    const prep = [{ meeting: upcoming, earlier, sourceDate: "2026-11-24" }];
    expect(buildBriefInputs(base({ events: [upcoming], prep, privateOwner: true })).facts.prep_sources[0]).toMatchObject({ meeting_ref: "m1", source_id: "a".repeat(64) });
    const shared = buildBriefInputs(base({ events: [upcoming], prep })).facts.prep_sources[0]!;
    expect(shared).toMatchObject({ account_id: "default", calendar_id: "primary", event_id: "a".repeat(64) });
    expect(shared).not.toHaveProperty("source_id");
  });
});

describe("One's reply is checked before anything is shown", () => {
  const events = [meeting("Client call", "15:00", "16:00"), meeting("Supplier", "15:15", "15:45")];
  const built = buildBriefInputs(base({ events, tasks: [task("a", "Invite customers", "2026-11-25", { dueTime: "13:30" })] }));
  const slot = built.facts.tasks[0]!.slots[0]!;
  const reply = (items: BriefReply["items"]): BriefReply => ({ model_ran: true, items });

  it("keeps a grounded focus and overlap suggestion, with the time shown from verified data", () => {
    const items = toBriefItems(reply([
      { kind: "overlap", headline: "Decide which call to keep", detail: "Both need you.", meeting_refs: ["m1", "m2"] },
      { kind: "focus", headline: "Protect time for the invites", detail: "", task_ref: "t1", slot: { start_at: slot.start_at, end_at: slot.end_at } },
    ]), built, { zone, now });
    expect(items.map(item => item.key)).toEqual(["focus", "overlap"]);
    expect(items[0]).toMatchObject({ title: "Protect time for the invites", actionLabel: "Review time" });
    expect(items[0]!.detail).toContain("due Wed 25 Nov");
    expect(items[1]!.detail).toBe("Client call and Supplier · 3:15–3:45 pm");
  });

  it("drops a suggestion naming a task, slot or meeting the app never supplied", () => {
    const items = toBriefItems(reply([
      { kind: "focus", headline: "x", detail: "", task_ref: "t9", slot: { start_at: slot.start_at, end_at: slot.end_at } },
      { kind: "focus", headline: "y", detail: "", task_ref: "t1", slot: { start_at: "2026-11-25T14:00:00.000Z", end_at: "2026-11-25T14:30:00.000Z" } },
      { kind: "overlap", headline: "z", detail: "", meeting_refs: ["m1", "m7"] },
      { kind: "prep", headline: "p", detail: "", meeting_refs: ["m1"] },
    ]), built, { zone, now });
    expect(items).toEqual([]);
  });
});

describe("What the calendar shows when One is unavailable", () => {
  it("is a plain fact composed from the events, absent when nothing clashes", () => {
    const [fact] = overlapFacts([meeting("Client call", "15:00", "16:00"), meeting("Supplier check-in", "15:15", "15:45")], now, zone);
    expect(fact).toMatchObject({ key: "overlap", title: "Two meetings overlap", detail: "Client call and Supplier check-in · 3:15–3:45 pm" });
    expect(overlapFacts([meeting("A", "15:00", "16:00"), meeting("B", "16:00", "17:00")], now, zone)).toEqual([]);
  });
});

describe("The task reader", () => {
  const row = (id: string, extra: Partial<TodoItem>): TodoItem => ({ id, title: id, type: "manual", date: "2026-11-27", time: null, status: "pending", sourceAgent: null,
    sourceId: null, link: null, notes: null, createdAt: "", updatedAt: "", completedAt: null, deletedAt: null, ...extra });

  it("reads only pending tasks with a real due date, never a meeting to join, a finished task or an undated follow-up", () => {
    const tasks = scheduleTasksFrom([
      row("keep", {}), row("done", { status: "done" }), row("deleted", { status: "deleted" }),
      row("undated", { date: null }), row("bad-date", { date: "2026-02-31" }),
      row("join", { sourceAgent: "calendar", type: "automatic" }), row("mail", { sourceAgent: "gmail", type: "automatic", date: "2026-11-28", time: "09:00" }),
    ]);
    expect(tasks.map(item => item.id)).toEqual(["keep", "mail"]);
    expect(tasks[1]).toMatchObject({ dueDate: "2026-11-28", dueTime: "09:00" });
  });

  it("carries a remembered Focus block with its task, and lists meeting follow-ups with whether they are done", () => {
    const focusBlock: FocusBlock = { eventRef: "evt", account: "work", start: "2026-11-26T09:00:00.000Z", end: "2026-11-26T09:30:00.000Z", status: "confirmed", bookedAt: "2026-11-25T09:00:00.000Z" };
    expect(scheduleTasksFrom([row("a", { focusBlock })])[0]!.focusBlock).toEqual(focusBlock);
    const meetingFollowup = { series: "s", occurrenceRef: "o", artifactRef: "a", revision: null, passageId: "p", start: 1, end: 2, date: "2026-11-25", quote: "q", ownerQuote: "me", dueWording: null };
    const list = followupTasksFrom([row("f1", { date: null, meetingFollowup }), row("f2", { date: null, meetingFollowup, status: "done" }), row("f3", { date: null, meetingFollowup, status: "deleted" }), row("plain", {})]);
    expect(list.map(item => [item.id, item.done, item.series])).toEqual([["f1", false, "s"], ["f2", true, "s"]]);
  });
});
