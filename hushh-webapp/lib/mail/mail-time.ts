import type { AttentionItem } from "./mail-brief-client";
import { formatMailTime } from "./mail-overview-copy";
import { localDay, localInstant } from "./mail-reminder-model";

/** A calendar day the way every Mail row shows one: "Dec 20", with the year when it is another one. */
export function mailDay(day: string, now: Date = new Date()): string {
  const when = localInstant(day, "12:00");
  if (!when) return day;
  const sameYear = when.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(when);
}

/** When an email came: its time, or its day when only that is known. A time is never made up from a day. */
export function mailStamp(at: string | null | undefined, on: string | null | undefined, now: Date): string | null {
  if (at) return formatMailTime(at, now);
  if (!on) return null;
  if (on === localDay(now)) return "Today";
  if (on === localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return "Yesterday";
  return mailDay(on, now);
}

type Due = AttentionItem["due"];

/** The agent writes "Needed by 6 December". The words stay, and the date reads like every other one on the screen. */
function localDue(due: Due, now: Date): Due {
  return due && { ...due, label: due.label.replace(/\d{1,2} \p{L}+$/u, mailDay(due.date, now)) };
}

/** The card with its due dates, and those of its requests, in the format of the rows around it. */
export function withLocalDues(item: AttentionItem, now: Date): AttentionItem {
  return {
    ...item,
    due: localDue(item.due, now),
    obligations: item.obligations.map((obligation) => ({ ...obligation, due: localDue(obligation.due, now) })),
  };
}
