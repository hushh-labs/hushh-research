import { focusStanding } from "@/lib/calendar/calendar-focus-blocks";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";

/**
 * Open steps whose booked Calendar time has ended, proven by a complete read of that calendar.
 *
 * An ended booking shows that the time passed, never that the work is done, so this only earns the
 * question. A cancelled, moved or unread event earns nothing. Words in an email are never consulted.
 */
export function endedFocusSteps(
  steps: readonly TodoItem[], observed: ReadonlyMap<string, CalendarEventSummary[]>, now: number,
): ReadonlySet<string> {
  return new Set(steps.flatMap(step => {
    const events = observed.get(step.id);
    return step.status === "pending" && events && focusStanding(step.focusBlock, events, now) === "ended" ? [step.id] : [];
  }));
}
