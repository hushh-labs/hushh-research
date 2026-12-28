import type { CalendarEventTime } from "@/lib/calendar/calendar-event-types";
import { dayBounds, mergedMinutes, rangeLabel, shiftDate, type ScheduleInterval } from "./calendar-schedule-model";

/**
 * The Invitations decision, as plain facts. The server names what is true (the whole requested
 * interval was read on every connected calendar, or it was not); this file only decides what to
 * tell the owner about it. Nothing here is a default: an interval that could not be read is never
 * called free.
 */

export type InvitationReply = "needsAction" | "accepted" | "declined" | "tentative";
export type InvitationClash = { title: string; start: CalendarEventTime; end: CalendarEventTime; accountEmail?: string | null };
export type InvitationOpening = { start_at: string; end_at: string };
/** What one local day offers for an invitation's full length, as the server read it. `complete` is false when a calendar could not be read. */
export type InvitationDayOpenings = { date: string; openings: InvitationOpening[]; complete: boolean; limited: boolean; accounts: InvitationAccountRead[] };
/** One of the owner's Google accounts as a day was read on it. `reason` is a public code, never provider text. */
export type InvitationAccountRead = {
  accountId: string; email: string | null; status: "checked" | "incomplete" | "unavailable"; reason: string | null; uncheckedCalendars: string[];
};
export type InvitationCalendar = { name: string; email: string | null };

export type InvitationCheck = {
  state: "free" | "busy" | "unknown";
  /** True only when every connected calendar was read for the whole interval. */
  complete: boolean;
  clashes: InvitationClash[];
  calendars: InvitationCalendar[];
  unchecked: InvitationCalendar[];
  /** What could not be read, in words for the owner: an account, or a calendar on one. */
  uncheckedNames?: string[];
  /** Openings that fit the full requested duration, soonest first. */
  openings: InvitationOpening[];
};

/** A private hold of an offered time, kept while the organizer decides. */
export type InvitationHold = { holdId: string; startAt: string; endAt: string; expiresAt: string };

export type InvitationStatus = "free" | "conflict" | "unchecked" | "expired" | "waiting" | "accepted" | "tentative" | "declined";

export function intervalOf(start: CalendarEventTime | undefined, end: CalendarEventTime | undefined): ScheduleInterval | null {
  const from = start?.dateTime ? Date.parse(start.dateTime) : NaN, to = end?.dateTime ? Date.parse(end.dateTime) : NaN;
  return Number.isFinite(from) && Number.isFinite(to) && to > from ? { start: from, end: to } : null;
}

/**
 * Whether the invitation's own occurrence falls on this local day. It uses the meeting's times in
 * the owner's zone, never when the email arrived; a recurring invitation is one instance per day,
 * so the instance on this day is the one that matches.
 */
export function occursOnDay(event: { start?: CalendarEventTime; end?: CalendarEventTime }, date: string, zone: string): boolean {
  const span = intervalOf(event.start, event.end);
  if (span) { const day = dayBounds(date, zone); return span.start < day.end && span.end > day.start; }
  // An all-day invitation carries calendar dates, and its end date is the day after it.
  const first = event.start?.date;
  if (!first) return false;
  const last = event.end?.date ? shiftDate(event.end.date, -1) : first;
  return first <= date && date <= (last < first ? first : last);
}

/** What to say about one invitation now. `null` while a needed check has not arrived. */
export function invitationStatus(input: {
  reply: InvitationReply; interval: ScheduleInterval | null; now: number; check: InvitationCheck | null; hold: InvitationHold | null;
}): InvitationStatus | null {
  const { reply, interval, now, check, hold } = input;
  if (hold) return Date.parse(hold.startAt) <= now ? "expired" : "waiting";
  if (reply === "accepted") return "accepted";
  if (reply === "tentative") return "tentative";
  if (reply === "declined") return "declined";
  if (interval && interval.start <= now) return "expired";
  if (!check) return null;
  return check.state === "free" && check.complete ? "free" : check.state === "busy" ? "conflict" : "unchecked";
}

export function overlapMinutes(interval: ScheduleInterval, clashes: InvitationClash[]): number {
  const spans = clashes.flatMap(clash => { const span = intervalOf(clash.start, clash.end); return span ? [span] : []; });
  return mergedMinutes(spans, interval);
}

/** Each account that was not fully read, named once, with the calendars it could not read when those are known. */
export function uncheckedAccountNames(accounts: readonly { account_email: string | null; status: string; reason_code?: string; unchecked_calendars?: { name?: string; id?: string }[] }[]): string[] {
  return accounts.filter(account => account.status !== "checked").map(account => {
    const email = account.account_email || "Another Google account";
    if (account.reason_code === "calendar_reauthorization_required") return `${email} (sign in again)`;
    const names = (account.unchecked_calendars ?? []).map(calendar => calendar.name || "").filter(name => name && name !== account.account_email).slice(0, 3);
    return names.length ? `${names.join(", ")} on ${email}` : email;
  });
}

/** Clashes at a set time, apart from the ones that last the whole day: leave or a holiday is not a double booking. */
export function splitClashes(clashes: readonly InvitationClash[]): { timed: InvitationClash[]; allDay: InvitationClash[] } {
  const whole = (clash: InvitationClash) => Boolean(clash.start?.date) && !clash.start?.dateTime;
  return { timed: clashes.filter(clash => !whole(clash)), allDay: clashes.filter(whole) };
}

/** "A", "A and B", "A, B and C". */
export function formatList(items: string[]): string {
  if (items.length < 2) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The organizer as the owner would say it: a first name when there is one, else the address. */
export function organizerName(organizer: { email?: string; displayName?: string } | null | undefined): string {
  const name = organizer?.displayName?.trim();
  if (name) return name;
  return organizer?.email?.trim() || "the organizer";
}
export function organizerFirstName(organizer: { email?: string; displayName?: string } | null | undefined): string {
  const name = organizer?.displayName?.trim();
  if (name) return name.split(/\s+/)[0] || name;
  const local = organizer?.email?.split("@")[0]?.trim();
  return local || "the organizer";
}

/**
 * A person as a short line reads them: their display name, or the part of their address before the "@" with
 * its first segment capitalised ("jhumma@hushh.ai" is "Jhumma"). A raw address is never shown. `first` keeps only
 * the first word, for a list of names.
 */
export function friendlyName(email: string | null | undefined, displayName?: string | null, first = false): string {
  const name = displayName?.trim();
  if (name && !name.includes("@")) return first ? name.split(/\s+/)[0] || name : name;
  const local = String(email ?? "").split("@")[0]?.split(/[._+-]/)[0]?.replace(/\d+$/, "") ?? "";
  return local ? `${local.charAt(0).toUpperCase()}${local.slice(1)}` : "";
}

/** The range as the artifact writes it: "10–10:30 am", or "11:45 am–12:15 pm" across noon. */
export function compactRange(interval: ScheduleInterval, zone: string): string {
  return rangeLabel(interval.start, interval.end, zone);
}
export function openingLabel(opening: InvitationOpening, zone: string): string | null {
  const interval = intervalOf({ dateTime: opening.start_at }, { dateTime: opening.end_at });
  return interval ? compactRange(interval, zone) : null;
}
/** An offered time in words: "All day" for one whole local day, else its clock range. */
export function offerRange(interval: ScheduleInterval, zone: string): string {
  const day = dayBounds(civilDate(interval.start, zone), zone);
  return interval.start === day.start && interval.end === day.end ? "All day" : compactRange(interval, zone);
}
/**
 * What the owner can propose instead: a time for a timed invitation, a whole day for a one-day
 * all-day one. Nothing for one that spans several days, which a single day would not answer.
 */
export function offerMode(event: { start?: CalendarEventTime; end?: CalendarEventTime }): "time" | "day" | null {
  if (!event.start?.date) return "time";
  return !event.end?.date || event.end.date <= shiftDate(event.start.date, 1) ? "day" : null;
}
export function civilDate(instant: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(instant));
  return parts;
}
export function dayLabel(instant: number, zone: string, options: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short" }): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: zone, ...options }).format(new Date(instant));
}
/** Calendar dates have no clock or offset. The end is the first day outside the invitation. */
export function allDayInvitationLabel({ start, end }: { start?: CalendarEventTime; end?: CalendarEventTime }): string {
  if (!start?.date || start.dateTime) return "";
  const from = Date.parse(start.date + "T00:00:00Z");
  if (!Number.isFinite(from)) return "";
  const through = end?.date ? Date.parse(end.date + "T00:00:00Z") - 86400000 : from;
  const first = dayLabel(from, "UTC");
  return through > from ? first + " – " + dayLabel(through, "UTC") : first;
}
export function sameCivilDay(a: number, b: number, zone: string): boolean {
  return civilDate(a, zone) === civilDate(b, zone);
}

export type InvitationGuidance = {
  /** The one action One recommends, or none. It styles a button; it never presses one. */
  favour: "accept" | "offer" | "";
  title: string;
  reason: string;
};

export function invitationGuidance(input: {
  status: InvitationStatus; organizerFirst: string; interval: ScheduleInterval | null; zone: string; check: InvitationCheck | null;
  hold: InvitationHold | null; canOffer: boolean;
}): InvitationGuidance | null {
  const { status, organizerFirst, interval, zone, check, hold, canOffer } = input;
  const opening = check?.openings[0];
  switch (status) {
    case "free": {
      // Every connected calendar was read to say this; how many there are is not the owner's concern.
      const minutes = interval ? Math.round((interval.end - interval.start) / 60_000) : 0;
      return { favour: "accept", title: "This time works for you", reason: `You’re free for all ${minutes} minutes.` };
    }
    case "conflict": {
      const clashes = check?.clashes ?? [];
      const minutes = interval ? overlapMinutes(interval, clashes) : 0;
      const total = interval ? Math.round((interval.end - interval.start) / 60_000) : 0;
      const names = clashes.slice(0, 2).map(clash => clash.title);
      if (clashes.length > names.length) names.push(`${clashes.length - names.length} more`);
      const reason = `${formatList(names)} ${clashes.length === 1 ? "overlaps" : "overlap"} this request.`;
      return { favour: canOffer && opening ? "offer" : "", title: `You’re booked for ${minutes === total ? "all " : ""}${minutes} minutes`,
        reason: canOffer && !opening ? `${reason.replace(/\.$/, "")}. No other opening found.` : reason };
    }
    case "unchecked":
      return { favour: "", title: "Some calendars couldn’t be checked",
        reason: "One won’t call this time free until every connected calendar has been read." };
    case "expired":
      return { favour: "", title: hold ? "Your offer has expired" : "The requested time has passed",
        reason: hold ? `${organizerFirst} didn’t confirm before the start time.` : `${organizerFirst} still needs a reply.` };
    case "waiting": {
      const interval = hold ? { start: Date.parse(hold.startAt), end: Date.parse(hold.endAt) } : null;
      const label = interval && Number.isFinite(interval.start) && Number.isFinite(interval.end)
        ? `${dayLabel(interval.start, zone, { weekday: "short", day: "numeric", month: "short" })} · ${offerRange(interval, zone)}` : "Your offered time";
      return { favour: "", title: `${label} is on hold`, reason: `Kept free on your calendar until ${organizerFirst} replies.` };
    }
    default:
      return null;
  }
}

/** Compare times: the request, the meetings that overlap it, and the soonest opening, in time order. */
export type CompareBlock = { key: string; tone: "request" | "clear" | "busy" | "free"; label: string; range: string };
export type CompareDay = { heading: string; blocks: CompareBlock[]; later: { label: string } | null; overlapCount: number };

export function compareDay(input: { interval: ScheduleInterval; clashes: InvitationClash[]; opening: InvitationOpening | null; zone: string; pendingOffer?: boolean }): CompareDay {
  const { interval, zone } = input;
  const items: { key: string; slot: ScheduleInterval; label: string; tone: CompareBlock["tone"] }[] = [
    // Conflict styling is for a real conflict only: a requested time nothing overlaps stays plain.
    { key: "request", slot: interval, label: input.pendingOffer ? "Offered time" : "Requested time", tone: input.clashes.length ? "request" : "clear" },
  ];
  input.clashes.slice(0, 2).forEach((clash, index) => {
    const slot = intervalOf(clash.start, clash.end);
    if (slot) items.push({ key: `busy-${index}`, slot, label: clash.title, tone: "busy" });
  });
  const open = input.opening ? intervalOf({ dateTime: input.opening.start_at }, { dateTime: input.opening.end_at }) : null;
  const sameDay = open ? sameCivilDay(open.start, interval.start, zone) : false;
  // A later-day opening is a dated line, outside today's list.
  if (open && sameDay) items.push({ key: "free", slot: open, label: "Suggested opening", tone: "free" });
  items.sort((a, b) => a.slot.start - b.slot.start);
  return {
    heading: dayLabel(interval.start, zone, { weekday: "long", day: "numeric", month: "short" }),
    blocks: items.map(item => ({ key: item.key, tone: item.tone, label: item.label, range: compactRange(item.slot, zone) })),
    later: open && !sameDay ? { label: `${dayLabel(open.start, zone, { weekday: "short", day: "numeric", month: "short" })} · ${compactRange(open, zone)}` } : null,
    overlapCount: input.clashes.length,
  };
}
