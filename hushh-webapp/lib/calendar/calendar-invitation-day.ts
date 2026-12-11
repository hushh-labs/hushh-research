import { dayBounds, shiftDate, type ScheduleInterval } from "./calendar-schedule-model";
import { calendarTimeZone } from "./calendar-time-zone";
import type { InvitationAccountRead } from "./calendar-invitation-model";

/**
 * One local day for proposing a new time, as plain facts. The server names who was read and who
 * could not be; this file only decides how to place it on a day and what to tell the owner. A
 * calendar that was not read is never drawn as free, and nothing here asks for more than times.
 */

export type InvitationDayColumn = {
  key: string; label: string; organizer: boolean;
  /** `unknown` is a calendar that could not be read: never free, and the reason is only a hint. */
  state: "known" | "unknown"; reason: "not_shared" | "unavailable" | null;
  busy: ScheduleInterval[];
};

export type InvitationDayView = {
  date: string;
  /** The owner's own day across every connected account. */
  you: { complete: boolean; accounts: InvitationAccountRead[]; busy: ScheduleInterval[] };
  people: InvitationDayColumn[];
  original: ScheduleInterval | null;
};

/** A proposal is a start and an end on one local day, typed or picked from the timeline. */
export type Proposal = { start: number; end: number };

export const MIN_PROPOSAL_MINUTES = 5;
export const MAX_PROPOSAL_MINUTES = 720;
/** What the private agent allows ahead; the shared owner is held to the same so both behave alike. */
export const PROPOSAL_HORIZON_DAYS = 60;
const MINUTE = 60_000;

/** An instant as the civil date and clock time it has in the owner's zone. */
export function wallParts(instant: number, zone: string): { date: string; time: string } {
  const read = new Intl.DateTimeFormat("en-CA", { timeZone: calendarTimeZone(zone), year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(instant));
  const part = (type: string) => read.find(item => item.type === type)?.value ?? "00";
  return { date: `${part("year")}-${part("month")}-${part("day")}`, time: `${part("hour")}:${part("minute")}` };
}

/** The instant a local clock time has on a local date, or null when that wall time does not exist (a clock change). */
export function instantAt(date: string, time: string, zone: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  if (!Number.isFinite(minutes) || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  let guess = dayBounds(date, zone).start + minutes * MINUTE;
  for (let attempt = 0; attempt < 3; attempt++) {
    const got = wallParts(guess, zone);
    if (got.date === date && got.time === time) return guess;
    const gotMinutes = Number(got.time.slice(0, 2)) * 60 + Number(got.time.slice(3));
    const days = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${got.date}T00:00:00Z`)) / 86_400_000);
    guess += (minutes - gotMinutes + days * 1440) * MINUTE;
  }
  return null;
}

/** Snap an instant to a whole step of minutes of the hour, as the timeline does when picking. */
export function snapMinutes(instant: number, step = 15): number {
  return Math.round(instant / (step * MINUTE)) * step * MINUTE;
}

/**
 * Why a proposal cannot be sent, in words for the owner, or null when it can. The server and the
 * review check this again; this only saves a round trip and says it plainly.
 */
export function proposalProblem(proposal: Proposal | null, input: { now: number; zone: string; today: string }): string | null {
  if (!proposal) return "Choose a start and an end.";
  const { start, end } = proposal;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "Choose a start and an end.";
  if (end <= start) return "The end has to be after the start.";
  // One local day; ending exactly at the next midnight still counts as ending that day.
  if (end > dayBounds(wallParts(start, input.zone).date, input.zone).end) return "A proposal starts and ends on the same day.";
  const minutes = Math.round((end - start) / MINUTE);
  if (minutes < MIN_PROPOSAL_MINUTES) return `Make it at least ${MIN_PROPOSAL_MINUTES} minutes.`;
  if (minutes > MAX_PROPOSAL_MINUTES) return "Make it 12 hours or shorter.";
  if (start <= input.now) return "Choose a time that hasn’t started yet.";
  if (wallParts(start, input.zone).date > shiftDate(input.today, PROPOSAL_HORIZON_DAYS)) return `Choose a day within ${PROPOSAL_HORIZON_DAYS} days.`;
  return null;
}

export function overlaps(proposal: Proposal, busy: ScheduleInterval[]): boolean {
  return busy.some(block => proposal.start < block.end && proposal.end > block.start);
}

/** What the owner is told when an account of theirs could not be read for the day, and whether signing in again fixes it. */
export function accountProblem(account: InvitationAccountRead): { text: string; reconnect: boolean } {
  const name = account.email || "One of your Google accounts";
  const calendars = account.uncheckedCalendars.length ? account.uncheckedCalendars.slice(0, 3).join(", ") : "";
  switch (account.reason) {
    case "calendar_reauthorization_required":
      return { text: `${name} needs you to sign in again.`, reconnect: account.accountId !== "*" };
    case "calendar_selection_empty":
      return { text: `${name} has no calendar chosen for availability. Choose one in Calendar settings.`, reconnect: false };
    case "calendar_selection_changed":
      return { text: `The calendars chosen for ${name} changed. Reopen Calendar settings.`, reconnect: false };
    case "calendar_unreadable":
      return { text: calendars ? `Google won’t show ${calendars} on ${name}.` : `Google won’t show a calendar on ${name}.`, reconnect: false };
    case "calendar_accounts_unavailable":
      return { text: "Your connected Google accounts couldn’t be listed right now.", reconnect: false };
    default:
      return { text: `Google couldn’t be reached for ${name} right now.`, reconnect: false };
  }
}

/** Every account that was not fully read, from whichever read of the day found it, once each. */
export function unreadAccounts(...reads: Array<InvitationAccountRead[] | undefined>): InvitationAccountRead[] {
  const seen = new Map<string, InvitationAccountRead>();
  for (const list of reads) for (const account of list ?? []) {
    if (account.status === "checked") continue;
    const key = `${account.accountId}:${account.reason ?? ""}`;
    if (!seen.has(key)) seen.set(key, account);
  }
  return [...seen.values()];
}
