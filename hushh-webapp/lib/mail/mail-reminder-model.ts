import { z } from "zod";

import type { AttentionItem, BriefPriority, BriefReminder, MailOrigin, PriorityLevel, UpdateItem } from "@/lib/mail/mail-brief-client";
import { foldAttentionRepeats, foldUpdateRepeats } from "@/lib/mail/mail-repeats";
import type { TodoItem } from "@/lib/todos/todo-list-model";

/**
 * The owner's decisions about what the Overview shows, kept as ordinary Tasks.
 *
 * A reminder the owner sets, a card they snooze, a card or reminder they dismiss: each is one Task
 * with a `mailReminder` record, so it is private, synced and reminded by the same Tasks machinery
 * as every other task. Nothing here is a second reminder engine, and none of it completes, sends or
 * changes any email: dismissing is not completing, and snoozing is not either.
 *
 * Import-safe and pure: no I/O, no clock except the `now` a caller passes.
 */

const identity = z.string().min(1).max(256);
const source = z.string().regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/);

export const mailReminderSchema = z.object({
  account: identity,
  connection: identity,
  /** Which list the decision is about. */
  subject: z.enum(["reminder", "attention", "update", "conversation"]),
  /** The Overview item: a reminder's `rem_…` id, a card's id, a Recent update's id, a conversation, or the id of a reminder the owner wrote. */
  item: z.string().min(1).max(64),
  /** `set`: the owner asked to be reminded. `snoozed`: hidden until its time. `dismissed`: hidden. */
  state: z.enum(["set", "snoozed", "dismissed"]),
  /**
   * What the item said when the owner decided: a reminder's date, or the message a card answers. If
   * it says something else later (the date moved, a new message arrived) the decision no longer
   * applies and the item is shown again.
   */
  stamp: z.string().max(2100).nullable(),
  /** The email to open from this task. */
  source: source.nullable(),
  /** Written by the owner, not suggested by One. */
  manual: z.boolean().optional(),
});
export type MailReminder = z.infer<typeof mailReminderSchema>;

type Mailbox = { account: string; connection: string };

/** One task per mailbox, list and item, so deciding again replaces the earlier decision. */
export function mailItemTaskId(meta: Pick<MailReminder, "account" | "connection" | "subject" | "item">): string {
  return `mail_item:${meta.account.slice(0, 16)}:${meta.connection.slice(0, 16)}:${meta.subject}:${meta.item}`.slice(0, 240);
}

/** The decisions that belong to this mailbox, whatever their state. */
export function mailItemTasks(tasks: readonly TodoItem[], mailbox: Mailbox): TodoItem[] {
  return tasks.filter(
    (task) =>
      task.mailReminder?.account === mailbox.account &&
      task.mailReminder.connection === mailbox.connection &&
      task.sourceAgent === "gmail",
  );
}

// -- times --------------------------------------------------------------------------------------

/** 9:00 in the owner's own time zone, the hour a reminder or a snooze brings an item back. */
export const MORNING_HOUR = 9;

function at(day: Date, hour: number, minute = 0): Date {
  const next = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0);
  return next;
}

function addDays(day: Date, days: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + days, day.getHours(), day.getMinutes(), 0, 0);
}

export type SnoozePreset = "later_today" | "tomorrow" | "next_week";

export const SNOOZE_LABEL: Record<SnoozePreset, string> = {
  later_today: "Later today",
  tomorrow: "Tomorrow",
  next_week: "Next week",
};

/**
 * When a snooze ends. Times are the owner's local time. Later today is a few hours on, or tomorrow
 * morning when that would run into the night; Next week is Monday morning.
 */
export function snoozeEnds(preset: SnoozePreset, now: Date): Date {
  if (preset === "tomorrow") return at(addDays(now, 1), MORNING_HOUR);
  if (preset === "next_week") {
    const toMonday = ((8 - now.getDay()) % 7) || 7;
    return at(addDays(now, toMonday), MORNING_HOUR);
  }
  const later = new Date(now.getTime() + 3 * 3_600_000);
  later.setSeconds(0, 0);
  later.setMinutes(Math.ceil(later.getMinutes() / 15) * 15);
  return later.getDate() === now.getDate() && later.getHours() < 21 ? later : at(addDays(now, 1), MORNING_HOUR);
}

/** `YYYY-MM-DD` and `HH:MM` as a local instant, or null when either is not a real date and time. */
export function localInstant(day: string, time: string = `${String(MORNING_HOUR).padStart(2, "0")}:00`): Date | null {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const clock = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!date || !clock) return null;
  const [year, month, dayOfMonth] = [Number(date[1]), Number(date[2]), Number(date[3])];
  const when = new Date(year, month - 1, dayOfMonth, Number(clock[1]), Number(clock[2]), 0, 0);
  return when.getFullYear() === year && when.getMonth() === month - 1 && when.getDate() === dayOfMonth ? when : null;
}

/** The instant as the reminders store it: UTC, with milliseconds, so it never moves with a time zone. */
export function reminderInstant(when: Date): string {
  return when.toISOString();
}

/**
 * When to remind about a suggestion. The suggested day at 9:00; if that has passed today it is
 * later today, and never after the date the mail states.
 */
export function suggestedReminderTime(reminder: Pick<BriefReminder, "remindOn" | "eventDate">, now: Date): Date | null {
  const wanted = localInstant(reminder.remindOn);
  const event = localInstant(reminder.eventDate, "23:59");
  if (!wanted || !event || event.getTime() <= now.getTime()) return null;
  if (wanted.getTime() > now.getTime() + 60_000) return wanted;
  // Today's morning has gone: a little later today, but before the date ends.
  const soon = snoozeEnds("later_today", now);
  return soon.getTime() < event.getTime() ? soon : new Date(now.getTime() + 15 * 60_000);
}

/**
 * When to remind about something due on a given day: the evening before is too late to act, so the
 * morning before at 9:00; when that has passed, the morning of the day. Null once the day is over.
 */
export function dueReminderTime(dueDate: string, now: Date): Date | null {
  const due = localInstant(dueDate);
  if (!due) return null;
  const before = new Date(due.getFullYear(), due.getMonth(), due.getDate() - 1, MORNING_HOUR, 0, 0, 0);
  for (const candidate of [before, due]) if (candidate.getTime() > now.getTime() + 60_000) return candidate;
  return null;
}

// -- what is shown ------------------------------------------------------------------------------

/** The message a card answers: what a decision about the card is tied to. */
export function cardStamp(card: Pick<AttentionItem, "action">): string {
  return card.action.sourceId;
}

type Decision = { task: TodoItem; meta: MailReminder };

function decisions(tasks: readonly TodoItem[], mailbox: Mailbox, subject: MailReminder["subject"]): Map<string, Decision> {
  const out = new Map<string, Decision>();
  for (const task of mailItemTasks(tasks, mailbox)) {
    const meta = task.mailReminder;
    if (meta && meta.subject === subject && !meta.manual) out.set(meta.item, { task, meta });
  }
  return out;
}

/** True while this task's reminder (a snooze's end) is still ahead. */
function endsAfter(task: TodoItem, now: Date): boolean {
  const reminder = task.personalReminder;
  return reminder?.state === "pending" && Date.parse(reminder.dueAt) > now.getTime();
}

/**
 * The message a Recent update is about: what a decision about the update is tied to. When another copy of the
 * same notice arrives the newest message changes, so the update is news again and is shown again.
 */
export function updateStamp(update: Pick<UpdateItem, "evidence">): string | null {
  return update.evidence[0]?.sourceId ?? null;
}

/** Only explicit tracking moves a whole message out of Overview. Automatic tracking is per request. */
function followedMessages(tasks: readonly TodoItem[], mailbox: Mailbox): Set<string> {
  const followed = new Set<string>();
  for (const task of tasks) {
    const item = task.mailFollowup;
    if (
      item &&
      !item.automatic &&
      task.status !== "deleted" &&
      task.sourceAgent === "gmail" &&
      item.account === mailbox.account &&
      item.connection === mailbox.connection
    )
      followed.add(item.source);
  }
  return followed;
}

const askKey = (ask: { source: string; quote: string }) => JSON.stringify([ask.source, ask.quote]);

/** Requests One tracked by itself that are finished, dismissed or snoozed in Follow-ups. */
function settledAsks(tasks: readonly TodoItem[], mailbox: Mailbox, now: Date): Set<string> {
  return new Set(tasks.flatMap(({ status, mailFollowup: item }) =>
    item?.automatic && item.account === mailbox.account && item.connection === mailbox.connection &&
    (status !== "pending" || Date.parse(item.snoozedUntil ?? "") > now.getTime())
      ? [askKey(item), ...(item.next ? [askKey(item.next)] : [])] : []));
}

/** The messages whose card is dismissed or snoozed on the Overview right now. */
export function putAwaySources(tasks: readonly TodoItem[], mailbox: Mailbox, now: Date): Set<string> {
  const allowed = attentionAllowed(tasks, mailbox, now);
  return new Set([...decisions(tasks, mailbox, "attention")].flatMap(([id, { meta }]) =>
    meta.stamp && !allowed(id, meta.stamp) ? [meta.stamp] : []));
}

/**
 * Which cards are on the Overview. A card whose conversation is already a Follow-up (a draft was started or sent,
 * or the owner tracks it) has moved there and is not listed twice. One whose every request was put away in
 * Follow-ups is put away here too. A card the owner snoozed is hidden until its
 * time; one they dismissed is hidden. Either returns when the conversation changes (a new message to answer). A
 * decision about a card the brief no longer holds changes nothing. The same ask that arrived more than once is one
 * card that says how many times it came.
 */
export function visibleAttention(cards: readonly AttentionItem[], tasks: readonly TodoItem[], mailbox: Mailbox, now: Date): AttentionItem[] {
  const allowed = attentionAllowed(tasks, mailbox, now);
  const followed = followedMessages(tasks, mailbox);
  const settled = settledAsks(tasks, mailbox, now);
  return foldAttentionRepeats(cards).filter((card) => {
    const open = (card.obligations ?? []).filter((ask) => ask.status === "open");
    return !followed.has(card.action.sourceId) && allowed(card.id, cardStamp(card)) &&
      !(open.length && open.every(({ evidence: [proof] }) => proof && settled.has(askKey({ source: proof.sourceId, quote: proof.quote }))));
  });
}

/** A dismissal or snooze governs both Overview and automatic tracking until this message changes. */
export function attentionAllowed(tasks: readonly TodoItem[], mailbox: Mailbox, now: Date) {
  const held = decisions(tasks, mailbox, "attention");
  return (id: string, stamp: string) => {
    const decision = held.get(id);
    if (!decision || decision.meta.stamp !== stamp) return true;
    if (decision.meta.state === "dismissed") return decision.task.status !== "deleted";
    if (decision.meta.state === "snoozed") return !(decision.task.status === "pending" && endsAfter(decision.task, now));
    return true;
  };
}

/**
 * Which Recent updates are listed. A notice that came several times is one row that says how many. One the owner
 * removed is hidden until another copy arrives; keeping one changes nothing.
 */
export function visibleUpdates(updates: readonly UpdateItem[], tasks: readonly TodoItem[], mailbox: Mailbox): UpdateItem[] {
  const held = decisions(tasks, mailbox, "update");
  return foldUpdateRepeats(updates).filter((update) => {
    const decision = held.get(update.id);
    if (!decision || decision.meta.stamp !== updateStamp(update)) return true;
    return !(decision.meta.state === "dismissed" && decision.task.status === "deleted");
  });
}

/** Cards the owner snoozed that have not come back yet, soonest first. For "Snoozed" and Undo. */
export function snoozedCards(cards: readonly AttentionItem[], tasks: readonly TodoItem[], mailbox: Mailbox, now: Date): { card: AttentionItem; until: Date; task: TodoItem }[] {
  const held = decisions(tasks, mailbox, "attention");
  return cards
    .flatMap((card) => {
      const decision = held.get(card.id);
      if (!decision || decision.meta.stamp !== cardStamp(card) || decision.meta.state !== "snoozed") return [];
      if (decision.task.status !== "pending" || !endsAfter(decision.task, now)) return [];
      return [{ card, until: new Date(Date.parse(decision.task.personalReminder!.dueAt)), task: decision.task }];
    })
    .sort((a, b) => a.until.getTime() - b.until.getTime());
}

export type ReminderRow = {
  /** Stable across renders and devices. */
  key: string;
  title: string;
  reason: string | null;
  /** `YYYY-MM-DD`: the date the row is about. */
  date: string;
  /** What the reminder is about, when One suggested it. */
  kind: BriefReminder["kind"] | null;
  person: string | null;
  /** The email to open. */
  source: string | null;
  /** When the owner will be reminded, if they asked to be. */
  remindAt: Date | null;
  /**
   * The moment the row belongs to on the timeline: the time the owner set, else the time One would
   * suggest, else the morning of the day itself. It is not the date of the event.
   */
  effectiveAt: Date;
  /** The reminder already fired. */
  delivered: boolean;
  /** Written by the owner. */
  manual: boolean;
  /** One's suggestion, for a row One suggested. */
  suggestion: BriefReminder | null;
  /** The Task that holds the owner's reminder, when there is one. */
  task: TodoItem | null;
  /** What the owner's mailbox says about the conversation behind a suggestion. */
  signals: BriefReminder["signals"] | null;
  /** The mailbox it belongs to, when several are shown together. */
  origin?: MailOrigin;
};

/**
 * Every reminder to show, soonest reminder first: One's suggestions that are not dismissed, the ones the
 * owner set, and the ones they wrote. A suggestion whose date moved is a fresh suggestion again.
 */
export function reminderRows(
  suggestions: readonly BriefReminder[],
  tasks: readonly TodoItem[],
  mailbox: Mailbox,
  now: Date,
): ReminderRow[] {
  const held = decisions(tasks, mailbox, "reminder");
  const rows: ReminderRow[] = [];
  const today = localDay(now);
  for (const suggestion of suggestions) {
    if (suggestion.eventDate < today) continue;
    const decision = held.get(suggestion.id);
    const current = decision && decision.meta.stamp === suggestion.eventDate ? decision : null;
    if (current?.meta.state === "dismissed" && current.task.status === "deleted") continue;
    const set = current?.meta.state === "set" && current.task.status === "pending" ? current : null;
    const reminder = set?.task.personalReminder;
    const remindAt = reminder && reminder.state !== "cancelled" ? new Date(Date.parse(reminder.dueAt)) : null;
    rows.push({
      key: suggestion.id,
      title: suggestion.title,
      reason: suggestion.reason,
      date: suggestion.eventDate,
      kind: suggestion.kind,
      person: suggestion.person,
      source: suggestion.evidence[0]?.sourceId ?? null,
      remindAt,
      effectiveAt: remindAt ?? suggestedReminderTime(suggestion, now) ?? localInstant(suggestion.eventDate, "09:00") ?? now,
      delivered: reminder?.state === "delivered",
      manual: false,
      suggestion,
      task: set?.task ?? null,
      signals: suggestion.signals ?? null,
    });
  }
  for (const task of mailItemTasks(tasks, mailbox)) {
    const meta = task.mailReminder;
    if (!meta?.manual || task.status !== "pending" || !task.date || task.date < today) continue;
    const reminder = task.personalReminder;
    const remindAt = reminder && reminder.state !== "cancelled" ? new Date(Date.parse(reminder.dueAt)) : null;
    rows.push({
      key: meta.item,
      title: task.title,
      reason: task.notes,
      date: task.date,
      kind: null,
      person: null,
      source: meta.source,
      remindAt,
      effectiveAt: remindAt ?? localInstant(task.date, "09:00") ?? now,
      delivered: reminder?.state === "delivered",
      manual: true,
      suggestion: null,
      task,
      signals: null,
    });
  }
  // By when the owner is reminded, not by the date of the event: a reminder for the 20th that fires on the
  // 6th belongs before one for the 9th that fires on the 8th.
  return rows.sort(
    (a, b) =>
      a.effectiveAt.getTime() - b.effectiveAt.getTime() ||
      a.date.localeCompare(b.date) ||
      a.title.localeCompare(b.title) ||
      a.key.localeCompare(b.key),
  );
}

/** `YYYY-MM-DD` in the owner's own time zone. */
export function localDay(when: Date): string {
  return `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, "0")}-${String(when.getDate()).padStart(2, "0")}`;
}

// -- ordering -----------------------------------------------------------------------------------

/**
 * What the owner has told One, only by dismissing a card: how many cards from each person they
 * dismissed. Read from their own Tasks. It never leaves the device, and it only reorders.
 */
export function dismissalsByPerson(
  cards: readonly AttentionItem[],
  tasks: readonly TodoItem[],
  mailbox: Mailbox,
): ReadonlyMap<string, number> {
  const dismissed = new Set(
    mailItemTasks(tasks, mailbox).flatMap((task) =>
      task.mailReminder?.subject === "attention" && task.mailReminder.state === "dismissed" && task.status === "deleted"
        ? [task.mailReminder.item]
        : [],
    ),
  );
  const counts = new Map<string, number>();
  for (const card of cards) {
    if (dismissed.has(card.id)) counts.set(card.person, (counts.get(card.person) ?? 0) + 1);
  }
  return counts;
}

const LEVEL_TIER: Record<PriorityLevel, number> = { urgent: 0, important: 1, routine: 2, low: 3 };

/** 0 for urgent down to 3 for low. A finding without a level counts as routine. */
export function priorityTier(item: { priority?: Pick<BriefPriority, "level"> }): number {
  return LEVEL_TIER[item.priority?.level ?? "routine"];
}

/** A person the owner has dismissed this many times sinks within their level. One dismissal is not a verdict. */
export const DISMISSALS_TO_DEMOTE = 2;

/**
 * Cards in the order the owner should look at them. The brief already arrives ordered by how much
 * each matters (the level One gave it, then what is due soon, then recency, then the owner's star), so
 * this only keeps that order and applies what the owner has told One: within a level, a person whose
 * cards they keep dismissing sinks. A date never lifts a card above a more important one.
 */
export function rankAttention(cards: readonly AttentionItem[], dismissals: ReadonlyMap<string, number> = new Map()): AttentionItem[] {
  const demoted = (card: AttentionItem) => ((dismissals.get(card.person) ?? 0) >= DISMISSALS_TO_DEMOTE ? 1 : 0);
  return cards
    .map((card, index) => ({ card, index }))
    .sort((a, b) => priorityTier(a.card) - priorityTier(b.card) || demoted(a.card) - demoted(b.card) || a.index - b.index)
    .map(({ card }) => card);
}

// -- keeping decisions true ---------------------------------------------------------------------

export type Reconcile =
  /** The conversation moved on or is gone: the snooze no longer says anything true. Cancel it. */
  | { kind: "clear"; task: TodoItem }
  /** The mail moved the date of a reminder the owner set: move the reminder with it. */
  | { kind: "revise"; task: TodoItem; suggestion: BriefReminder; remindAt: Date }
  /** The mail moved the due date of the request a reminder was set for: move the reminder with it. */
  | { kind: "move"; task: TodoItem; card: AttentionItem; remindAt: Date };

/** The prefix of the reminder a card's due date turned into: `due_` and the card's id. */
export const CARD_DUE_ITEM = "due_";

/**
 * What to change so a decision still matches the mail. Only a complete, current brief may be
 * reconciled against (a partial scan has not seen everything). Nothing is invented: a reminder the
 * owner set is moved only when the mail itself moved its date, and left alone when the mail says
 * nothing about it any more.
 */
export function reconcileMailItems(
  brief: {
    attention: readonly AttentionItem[];
    reminders: readonly BriefReminder[];
    closedReminders?: readonly { id: string }[];
  },
  tasks: readonly TodoItem[],
  mailbox: Mailbox,
  now: Date,
): Reconcile[] {
  const out: Reconcile[] = [];
  const closed = new Set((brief.closedReminders ?? []).map((item) => item.id));
  const cards = new Map(brief.attention.map((card) => [card.id, card]));
  const suggestions = new Map(brief.reminders.map((reminder) => [reminder.id, reminder]));
  for (const task of mailItemTasks(tasks, mailbox)) {
    const meta = task.mailReminder;
    if (!meta || task.status !== "pending") continue;
    if (meta.manual) {
      // A reminder the owner set from a request's due date follows that request: it is lifted when the
      // request is no longer open in a complete brief (it was settled, or its conversation moved on), and
      // moved when the mail moved its due date. A reminder the owner wrote from scratch is never touched.
      if (meta.subject !== "reminder" || meta.state !== "set" || !meta.item.startsWith(CARD_DUE_ITEM)) continue;
      const card = cards.get(meta.item.slice(CARD_DUE_ITEM.length));
      if (!card) {
        out.push({ kind: "clear", task });
      } else if (card.due && card.due.date !== meta.stamp) {
        const remindAt = dueReminderTime(card.due.date, now);
        if (remindAt) out.push({ kind: "move", task, card, remindAt });
      }
      continue;
    }
    if (meta.subject === "attention" && meta.state === "snoozed") {
      const card = cards.get(meta.item);
      if (!card || cardStamp(card) !== meta.stamp) out.push({ kind: "clear", task });
    } else if (meta.subject === "reminder" && meta.state === "set") {
      const suggestion = suggestions.get(meta.item);
      if (suggestion && suggestion.eventDate !== meta.stamp) {
        const remindAt = suggestedReminderTime(suggestion, now);
        if (remindAt) out.push({ kind: "revise", task, suggestion, remindAt });
      } else if (!suggestion && closed.has(meta.item)) {
        // A later email said the delivery arrived or the request was withdrawn. Only a reminder the
        // brief names as closed is lifted: one that is merely missing from a partial brief stays.
        out.push({ kind: "clear", task });
      }
    }
  }
  return out;
}
