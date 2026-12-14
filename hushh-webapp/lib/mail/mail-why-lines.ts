import type { AttentionItem } from "./mail-brief-client";

/**
 * The plain lines "Why this?" opens with, written here from what the product proved about the card,
 * not by the model. They answer three things in order: who asked whom, what is owed, and why that date.
 *
 * The date line is computed when the sheet is opened, never read from the brief. A brief is saved and
 * shown days after it was written, so a sentence that said "today" when it was made would be wrong by
 * then; this one is always counted from the real day.
 */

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
  item: Pick<AttentionItem, "kind" | "person" | "askedRole" | "title" | "due">,
  now: Date,
): string[] {
  const lines = [askedLine(item), `Owed: ${item.title.replace(/[.!?]+$/, "")}.`];
  if (item.due) {
    const days = daysUntil(item.due.date, now);
    lines.push(days === null ? `${item.due.label}.` : `${item.due.label}. ${relativeDay(days)}`);
  } else {
    lines.push("The email states no date.");
  }
  return lines;
}
