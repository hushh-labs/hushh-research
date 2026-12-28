import { z } from "zod";

const CHANGES = {
  invited: "Invitation", updated: "Updated", cancelled: "Cancelled", proposed: "New time suggested",
  accepted: "Accepted", declined: "Declined", tentative: "Maybe",
} as const;

/** What a calendar email is about, from the calendar file it carries. An older agent does not say. */
export const calendarNoticeSchema = z.object({
  change: z.enum(Object.keys(CHANGES) as [keyof typeof CHANGES, ...(keyof typeof CHANGES)[]]),
  title: z.string().trim().min(1).max(200),
  /** A day for an all-day event, else an exact time. */
  start: z.string().nullish(),
  end: z.string().nullish(),
  /** Names an invitation that can still be answered, the way the calendar names it. An older agent does not say. */
  invitation: z.string().regex(/^[a-f0-9]{64}$/).nullish().catch(null),
});
export type CalendarNotice = z.infer<typeof calendarNoticeSchema>;

/** "Cancelled · Mon, Dec 28, 5:00 PM to 5:30 PM", in the time of this device. */
export function calendarNoticeLine({ change, start, end }: CalendarNotice, locale?: string): string {
  const what = CHANGES[change];
  const allDay = start?.length === 10;
  const from = start ? new Date(allDay ? `${start}T12:00:00Z` : start) : null;
  if (!from || Number.isNaN(from.getTime())) return what;
  const zone = allDay ? { timeZone: "UTC" } : {};
  const day = (at: Date) => new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric", ...zone }).format(at);
  if (allDay) return `${what} · ${day(from)}`;
  const time = (at: Date) => new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(at);
  const to = end ? new Date(end) : null;
  const until = to && to > from ? (day(to) === day(from) ? time(to) : `${day(to)}, ${time(to)}`) : "";
  return `${what} · ${day(from)}, ${time(from)}${until ? ` to ${until}` : ""}`;
}

/** The row of a calendar email: its event as the subject, and what happened to it below. */
export function withCalendarNotice<T extends { subject: string; preview: string; notice?: CalendarNotice | null }>({ notice, ...row }: T) {
  if (!notice) return row;
  return { ...row, subject: notice.title, preview: calendarNoticeLine(notice), ...(notice.invitation ? { invitation: notice.invitation } : {}) };
}
