import { normalizeTodoDate } from "./todo-list-model";

/** Manual task dates are deadlines, not authority to execute background work. */
export function todoDueDateError(date: string | null, time: string | null, now = new Date()): string | null {
  if (time && !date) return "Choose a date for this time.";
  if (!date) return null;
  if (normalizeTodoDate(date) !== date || time && !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time)) return "Choose a valid date and time.";
  const due = new Date(`${date}T${time || "23:59"}:00`);
  if (!Number.isFinite(due.getTime())) return "Choose a valid date and time.";
  return due <= now ? "That time has already passed. Pick a future time." : null;
}
