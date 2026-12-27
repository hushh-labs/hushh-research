import type { AttentionItem } from "./mail-brief-client";
import { priorityTier } from "./mail-reminder-model";

/**
 * What "Why this?" opens with, written here from what the product proved about the card, not by the
 * model: a line on who asked whom, then one labelled row each for what is owed and why that date.
 *
 * The date line is computed when the sheet is opened, never read from the brief. A brief is saved and
 * shown days after it was written, so a sentence that said "today" when it was made would be wrong by
 * then; this one is always counted from the real day.
 */

/** One row of "Why this?": a short label beside its answer. */
export type WhyLine = { label: string; text: string };

const DAY = 24 * 60 * 60 * 1000;

function localDay(value: Date): number {
  return Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
}

/** Whole days from `now` to the stated day: negative once it has passed. Null for a day that is not one. */
export function daysUntil(isoDay: string, now: Date): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDay);
  if (!match) return null;
  const target = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Math.round((target - localDay(now)) / DAY);
}

/** "That is today." / "That was yesterday." / "That is in 3 days." / "That was 5 days ago." */
export function relativeDay(days: number): string {
  if (days === 0) return "That is today.";
  if (days === 1) return "That is tomorrow.";
  if (days === -1) return "That was yesterday.";
  return days > 1 ? `That is in ${days} days.` : `That was ${-days} days ago.`;
}

/** Who asked, in the owner's own part: written to directly, or only copied. */
export function askedLine(item: Pick<AttentionItem, "kind" | "person" | "askedRole">): string {
  if (item.kind === "follow_up") return `${item.person} promised you this.`;
  if (item.askedRole === "direct") return `${item.person} asked you directly.`;
  if (item.askedRole === "cc_only") return `${item.person} asked, and you were only copied.`;
  return `${item.person} asked you.`;
}

export function whyLines(
  item: Pick<AttentionItem, "title" | "due">,
  now: Date,
): WhyLine[] {
  const days = item.due ? daysUntil(item.due.date, now) : null;
  // The row is already called "Due", so "Due 15 December" keeps only its date.
  const due = item.due ? `${item.due.label.replace(/^Due /, "")}.` : "The email states no date.";
  return [
    { label: "What to do", text: item.title.replace(/[.!?]+$/, "") },
    { label: "Due", text: days === null ? due : `${due} ${relativeDay(days)}` },
  ];
}

/** A request this many days overdue no longer leads its level, see `attentionKey` in mail-all-mail. */
const STALE_OVERDUE_DAYS = 14;

/**
 * Why the first card under "Needs your attention" is first. `cards` are all of them, in the order they are
 * listed; `more` says that something without a level is listed after them. The order is by level, then what is due
 * soonest, then the newest, but cards keep their place while mail is checked. So each reason is tried against
 * the list itself, and one that is not true of it is not given.
 */
export function orderLine(cards: readonly AttentionItem[], more: boolean, now: Date): string | null {
  const [first, ...rest] = cards;
  if (!first || !(rest.length || more)) return null;
  const tier = priorityTier(first);
  const level = tier <= 1 && cards.every((card, index) => !index || priorityTier(cards[index - 1]!) <= priorityTier(card))
    ? tier === 0 ? "Urgent" : "Important" : null;
  if (!level && more) return null;
  const peers = level ? rest.filter((card) => priorityTier(card) === tier) : rest;
  const dueIn = (card: AttentionItem) => {
    const days = card.due ? daysUntil(card.due.date, now) : null;
    return days !== null && days >= -STALE_OVERDUE_DAYS ? days : null;
  };
  const due = dueIn(first);
  const soonest = due !== null && peers.every((card) => (dueIn(card) ?? Infinity) >= due);
  if (level) return `${level} emails come first${soonest && peers.length ? ", the soonest due on top" : ""}.`;
  if (soonest) return "The soonest due comes first.";
  const sent = (card: AttentionItem) => Math.max(0, ...card.evidence.map(({ on }) => Date.parse(on) || 0));
  return !first.due && sent(first) && peers.every((card) => sent(card) <= sent(first)) ? "The newest comes first." : null;
}
