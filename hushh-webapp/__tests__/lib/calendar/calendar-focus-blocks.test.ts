import { describe, expect, it } from "vitest";
import { candidateSlots, focusStanding, needsFocusSuggestion, taskDeadline, type ScheduleTask } from "@/lib/calendar/calendar-focus-blocks";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import type { FocusBlock } from "@/lib/todos/todo-list-model";

const ZONE = "Asia/Kolkata";
const NOW = Date.parse("2026-12-03T08:00:00Z");

describe("Focus time deadlines", () => {
  it("treats a date-only task as on time through the whole local day and a timed task as that wall-clock time", () => {
    expect(new Date(taskDeadline({ dueDate: "2026-12-03" }, ZONE)).toISOString()).toBe("2026-12-03T18:30:00.000Z");
    expect(new Date(taskDeadline({ dueDate: "2026-12-03", dueTime: "11:00" }, ZONE)).toISOString()).toBe("2026-12-03T05:30:00.000Z");
    // A 25-hour day (clocks go back) still ends at its own local midnight.
    expect(new Date(taskDeadline({ dueDate: "2026-11-01" }, "America/New_York")).toISOString()).toBe("2026-11-02T05:00:00.000Z");
  });

  it("offers only slots whose whole booking ends by the deadline", () => {
    const task: ScheduleTask = { id: "t", title: "Send invites", dueDate: "2026-12-03", dueTime: "14:00" };
    const openings = [{ start_at: "2026-12-03T08:00:00Z", end_at: "2026-12-03T12:00:00Z" }];
    const slots = candidateSlots(task, openings, NOW, ZONE);
    expect(slots.length).toBeGreaterThan(0);
    expect(slots.every(slot => slot.end <= taskDeadline(task, ZONE) && slot.end - slot.start === 30 * 60_000)).toBe(true);
    // 14:00 IST is 08:30Z: only one half hour fits after now.
    expect(slots.map(slot => new Date(slot.end).toISOString())).toEqual(["2026-12-03T08:30:00.000Z"]);
    expect(candidateSlots({ ...task, dueTime: "13:00" }, openings, NOW, ZONE)).toEqual([]);
  });
});

describe("A remembered Focus block", () => {
  const block: FocusBlock = { eventRef: "evt-1", account: "work", start: "2026-12-03T09:00:00.000Z", end: "2026-12-03T09:30:00.000Z", status: "confirmed", bookedAt: "2026-12-03T07:00:00.000Z" };
  const event = (extra: Partial<CalendarEventSummary> = {}): CalendarEventSummary =>
    ({ id: "evt-1", account_id: "work", title: "Focus", start: { dateTime: block.start }, end: { dateTime: block.end }, ...extra });

  it("holds while the event stands, even when no read has covered its day yet", () => {
    expect(focusStanding(block, null, NOW)).toBe("held");
    expect(focusStanding(block, [event()], NOW)).toBe("held");
    expect(needsFocusSuggestion("held")).toBe(false);
  });

  it("recognises a private agent's keyed event name as the same event", () => {
    const keyed = { ...block, eventRef: "ref-9" };
    expect(focusStanding(keyed, [event({ id: "digest-of-day-read", event_ref: "ref-9" })], NOW)).toBe("held");
  });

  it("is reconsidered when the event was cancelled, moved, or its time passed with the task still pending", () => {
    expect(focusStanding(block, [], NOW)).toBe("gone");
    expect(focusStanding(block, [event({ status: "cancelled" })], NOW)).toBe("gone");
    expect(focusStanding(block, [event({ account_id: "other" })], NOW)).toBe("gone");
    expect(focusStanding(block, [event({ start: { dateTime: "2026-12-03T10:00:00.000Z" }, end: { dateTime: "2026-12-03T10:30:00.000Z" } })], NOW)).toBe("moved");
    expect(focusStanding(block, [event()], Date.parse("2026-12-03T12:00:00Z"))).toBe("ended");
    for (const standing of ["gone", "moved", "ended", "none"] as const) expect(needsFocusSuggestion(standing)).toBe(true);
  });
});
