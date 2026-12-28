import { bookingInstant } from "./calendar-booking-time";
import { dayBounds, eventInterval, openingSlots, type ScheduleInterval } from "./calendar-schedule-model";
import type { CalendarEventSummary, CalendarOpening } from "@/lib/services/google-calendar-service";
import type { FocusBlock } from "@/lib/todos/todo-list-model";

/** The default length of a Focus time booking: a booking unit, never a claim about how long the work takes. */
export const FOCUS_BLOCK_MINUTES = 30;

/** A pending task that has a real due date, and the Focus block it already has, if any. */
export type ScheduleTask = { id: string; title: string; dueDate: string; dueTime?: string | null; focusBlock?: FocusBlock };

/**
 * When a task is due, under the To-do list's own rule: a date alone is on time through that whole
 * civil day (the list calls it overdue only once the date has passed), and a time is that wall-clock
 * time. Both are read in the owner's zone, so a day with 23 or 25 hours is still exact.
 */
export function taskDeadline(task: Pick<ScheduleTask, "dueDate" | "dueTime">, zone: string): number {
  return task.dueTime ? Date.parse(bookingInstant(task.dueDate, task.dueTime, zone)) : dayBounds(task.dueDate, zone).end;
}

/** Slots in the given openings that the whole booking fits in, still ahead, and ending by the real deadline. */
export function candidateSlots(task: ScheduleTask, openings: CalendarOpening[], now: number, zone: string, limit = 6): ScheduleInterval[] {
  const deadline = taskDeadline(task, zone);
  // A task due tonight may only fit after 6 pm, so its suggestions are not held to weekday hours. It is the
  // owner's own time, so it needs no warning either.
  return openingSlots(openings, FOCUS_BLOCK_MINUTES, now, zone, true, 0).filter(slot => slot.end <= deadline).slice(0, limit);
}

/** The identity an event is recognised by, the same on a shared read and a private one. */
export function eventIdentity(event: Pick<CalendarEventSummary, "id" | "event_ref">): string | null {
  return event.event_ref || event.id || null;
}

/**
 * Whether a task's remembered Focus block still stands.
 * - `held`: the event is there at the reserved time, or it could not be checked and has not ended.
 * - `ended`: the block's time has passed and the task is still pending: the work needed more time.
 * - `gone`: the covering calendar read is complete and the event is not in it (cancelled or deleted).
 * - `moved`: the event is there but no longer at the reserved time.
 * `observed` is the events of a read that covers the block's day completely, or null when none did.
 */
export type FocusStanding = "none" | "held" | "ended" | "gone" | "moved";

export function focusStanding(block: FocusBlock | undefined, observed: CalendarEventSummary[] | null, now: number): FocusStanding {
  if (!block) return "none";
  const start = Date.parse(block.start), end = Date.parse(block.end);
  if (observed) {
    const found = observed.find(event => event.account_id === block.account && eventIdentity(event) === block.eventRef);
    if (!found || found.status === "cancelled") return "gone";
    const at = eventInterval(found);
    if (!at || at.start !== start || at.end !== end) return "moved";
  }
  return end <= now ? "ended" : "held";
}

/** A task is worth suggesting Focus time for unless a block that still stands already covers it. */
export function needsFocusSuggestion(standing: FocusStanding): boolean {
  return standing !== "held";
}
