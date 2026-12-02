import { describe, expect, it } from "vitest";
import { buildBrief, focusBrief, overlapBrief } from "@/lib/calendar/calendar-schedule-brief";
import { scheduleTasksFrom } from "@/lib/calendar/use-schedule-tasks";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";

const zone = "UTC";
const now = Date.parse("2026-11-25T11:00:00Z");
const meeting = (id: string, from: string, to: string, account = "default"): CalendarEventSummary =>
  ({ id, account_id: account, calendar_id: "primary", title: id, start: { dateTime: `2026-11-25T${from}:00Z` }, end: { dateTime: `2026-11-25T${to}:00Z` } });
const task = (id: string, title: string, dueDate: string) => ({ id, title, dueDate });

describe("From One suggestions are grounded in what the person actually has", () => {
  const openings = [{ start_at: "2026-11-25T11:45:00Z", end_at: "2026-11-25T15:00:00Z" }];
  const walkthrough = meeting("Product walkthrough", "11:00", "11:45");
  const input = { date: "2026-11-25", zone, now, openings, events: [walkthrough], calendarCount: 3, reservedTaskIds: new Set<string>() };

  it("offers the earliest-due task a real opening before it is due, and names the meeting it follows", () => {
    const item = focusBrief({ ...input, tasks: [task("b", "Prepare roadmap", "2026-11-30"), task("a", "Invite 10 customers", "2026-11-27")] });
    expect(item).toMatchObject({ key: "focus", title: "30 min to invite 10 customers", actionLabel: "Review time" });
    expect(item!.detail).toBe("11:45 am–12:15 pm · after Product walkthrough · due Fri 27 Nov");
    expect(item!.action).toMatchObject({ kind: "focus", task: { id: "a" } });
  });

  it("invents nothing: no task, a past-due task, a reserved task or no opening means no suggestion", () => {
    expect(focusBrief({ ...input, tasks: [] })).toBeNull();
    expect(focusBrief({ ...input, tasks: [task("old", "Overdue report", "2026-11-20")] })).toBeNull();
    expect(focusBrief({ ...input, tasks: [task("a", "Invite customers", "2026-11-27")], reservedTaskIds: new Set(["a"]) })).toBeNull();
    expect(focusBrief({ ...input, openings: [], tasks: [task("a", "Invite customers", "2026-11-27")] })).toBeNull();
  });

  it("names the clashing meetings and the shared minutes, and is absent when nothing clashes", () => {
    const clash = overlapBrief([meeting("Client call", "15:00", "16:00", "work"), meeting("Supplier check-in", "15:15", "15:45", "projects")], now, zone);
    expect(clash).toMatchObject({ key: "overlap", title: "Two meetings overlap", detail: "Client call and Supplier check-in · 3:15–3:45 pm" });
    expect(overlapBrief([meeting("A", "15:00", "16:00"), meeting("B", "16:00", "17:00")], now, zone)).toBeNull();
  });

  it("orders suggestions by when they matter", () => {
    const items = buildBrief([focusBrief({ ...input, tasks: [task("a", "Invite customers", "2026-11-27")] }), overlapBrief([meeting("A", "15:00", "16:00"), meeting("B", "15:15", "15:45")], now, zone), null]);
    expect(items.map(item => item.key)).toEqual(["focus", "overlap"]);
  });
});

describe("The task reader", () => {
  const row = (id: string, extra: Partial<TodoItem>): TodoItem => ({ id, title: id, type: "manual", date: "2026-11-27", time: null, status: "pending", sourceAgent: null,
    sourceId: null, link: null, notes: null, createdAt: "", updatedAt: "", completedAt: null, deletedAt: null, ...extra });

  it("reads only pending tasks with a real due date, never a meeting to join", () => {
    const tasks = scheduleTasksFrom([
      row("keep", {}), row("done", { status: "done" }), row("deleted", { status: "deleted" }),
      row("undated", { date: null }), row("bad-date", { date: "2026-02-31" }),
      row("join", { sourceAgent: "calendar", type: "automatic" }), row("mail", { sourceAgent: "gmail", type: "automatic", date: "2026-11-28", time: "09:00" }),
    ]);
    expect(tasks.map(item => item.id)).toEqual(["keep", "mail"]);
    expect(tasks[1]).toMatchObject({ dueDate: "2026-11-28", dueTime: "09:00" });
  });
});
