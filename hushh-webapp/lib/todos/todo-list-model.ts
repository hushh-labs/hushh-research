import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import type { MailReminder } from "@/lib/mail/mail-reminder-model";

/** Import-safe task values and projections. Persistence remains in the existing
 * encrypted PKM service; a renderer imports no authentication or native SDK. */

export type TodoType = "automatic" | "manual";
export type TodoStatus = "pending" | "done" | "deleted";

export type PersonalTaskReminder = {
  id: string;
  dueAt: string;
  state: "pending" | "delivered" | "cancelled";
};

/** Reminders store instants so they stay fixed across timezone changes. */
export function isReminderInstant(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

/** Calendar dates retain their authored day; reject JavaScript date rollover. */
export function normalizeTodoDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const date = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith("0000-")) return null;
  const parsed = new Date(`${date}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}
export const TODO_SOURCE_LABELS = {
  calendar: "Calendar",
  gmail: "Gmail",
  drive: "Drive",
  kai: "Finance",
  kyc: "KYC",
  location: "Location",
  connections: "Connections",
  consent: "Consent",
  agent: "Private agent",
  messages: "Messages",
  wallet: "Wallet",
  ria: "Advisor",
  pkm: "Memory",
} as const;
export type TodoSourceAgent = keyof typeof TODO_SOURCE_LABELS | null;

/**
 * The Calendar event a Focus time suggestion became. It is written only after Google
 * acknowledged the booking, and it names the exact event, the account that holds it and the
 * interval it reserved. Whether that event still stands is read from the calendar, never assumed.
 */
export type FocusBlock = {
  eventRef: string;
  account: string;
  start: string;
  end: string;
  status: "confirmed";
  bookedAt: string;
};

/**
 * Where a task from a meeting's notes came from: the exact occurrence, the file revision it was
 * read from, and the words in the notes. The task is the owner's own only because those words name them.
 */
export type MeetingFollowup = {
  series: string;
  occurrenceRef: string;
  artifactRef: string;
  revision: string | null;
  passageId: string;
  start: number;
  end: number;
  date: string;
  quote: string;
  ownerQuote: string;
  dueWording: string | null;
};

/**
 * The private task model. `userId` is intentionally not duplicated in the
 * value: the encrypted PKM domain is already owner-scoped by user id.
 */
export type TodoItem = {
  id: string;
  title: string;
  type: TodoType;
  date: string | null;
  time: string | null;
  status: TodoStatus;
  sourceAgent: TodoSourceAgent;
  sourceId: string | null;
  link: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  deletedAt: string | null;
  revision?: number;
  mailFollowup?: MailFollowup;
  /** The owner's decision about one Mail Overview item: a reminder, a snooze or a dismissal. */
  mailReminder?: MailReminder;
  personalReminder?: PersonalTaskReminder;
  focusBlock?: FocusBlock;
  meetingFollowup?: MeetingFollowup;
};

/** Active rows are pending tasks. Completed and dismissed rows stay private. */
export function openTodoItems(tasks: TodoItem[]): TodoItem[] {
  return tasks.filter((task) => task.status === "pending");
}

export function completedTodoItems(tasks: TodoItem[]): TodoItem[] {
  return tasks.filter((task) => task.status === "done");
}

export function taskSort(left: TodoItem, right: TodoItem): number {
  const date = (left.date ?? "9999-12-31").localeCompare(
    right.date ?? "9999-12-31",
  );
  if (date !== 0) return date;
  const time = (left.time ?? "99:99").localeCompare(right.time ?? "99:99");
  if (time !== 0) return time;
  return left.title.localeCompare(right.title);
}
