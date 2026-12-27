import { dayBounds, shiftDate, type ScheduleInterval } from "./calendar-schedule-model";
import { calendarTimeZone } from "./calendar-time-zone";
import type { InvitationAccountRead } from "./calendar-invitation-model";

/**
 * One local day for proposing a new time, as plain facts. The server names who was read and who
 * could not be; this file only decides how to place it on a day and what to tell the owner. A
 * calendar that was not read is never drawn as free, and a meeting's name only labels time already
 * known to be busy.
 */

/** A meeting behind busy time, named where one of the owner's own accounts may see it. */
export type NamedMeeting = ScheduleInterval & { title: string };

export type InvitationDayColumn = {
  key: string; label: string; organizer: boolean;
  /** `unknown` is a calendar that could not be read: never free, and the reason is only a hint. */
  state: "known" | "unknown"; reason: "not_shared" | "unavailable" | null;
  busy: ScheduleInterval[];
  events?: NamedMeeting[];
};

export type InvitationDayView = {
  date: string;
  /** The owner's own day across every connected account. */
  you: { complete: boolean; accounts: InvitationAccountRead[]; busy: ScheduleInterval[]; events?: NamedMeeting[] };
  people: InvitationDayColumn[];
  original: ScheduleInterval | null;
  /**
   * The one organisation (a domain such as `example.com`) whose calendars stayed hidden only because
   * none of the owner's connected accounts is on it, and another account could still be connected.
   * It lets the screen say which account to sign in with; absent means there is nothing to suggest.
   */
  workspaceDomain?: string | null;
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

/** Why a whole day cannot be proposed, in words for the owner, or null when it can. */
export function wholeDayProblem(date: string, input: { today: string; requested?: string }): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "Choose a day.";
  if (date === input.requested) return "That is the day they asked for. Choose another day.";
  if (date <= input.today) return "Choose a day after today.";
  if (date > shiftDate(input.today, PROPOSAL_HORIZON_DAYS)) return `Choose a day within ${PROPOSAL_HORIZON_DAYS} days.`;
  return null;
}

export function overlaps(proposal: Proposal, busy: ScheduleInterval[]): boolean {
  return busy.some(block => proposal.start < block.end && proposal.end > block.start);
}

/** One block on a person's day. Blocks that share time sit side by side in `lanes`. */
export type DayBlock = NamedMeeting & { lane: number; lanes: number };

/** A block is at least this tall in minutes when placed, so short meetings one after another never cover each other's names. */
const BLOCK_MINUTES = 22;

/**
 * Everything that takes up a person's day: each named meeting, and "Busy" for busy time no name covers,
 * so naming a meeting never hides time that is taken.
 */
export function dayBlocks(busy: ScheduleInterval[], events: NamedMeeting[] = []): DayBlock[] {
  const named = events.filter(event => busy.some(block => event.start < block.end && event.end > block.start)).sort((a, b) => a.start - b.start);
  const rest: NamedMeeting[] = busy.flatMap(block => {
    const left: NamedMeeting[] = [];
    let from = block.start;
    for (const event of named) {
      if (event.end <= from || event.start >= block.end) continue;
      if (event.start > from) left.push({ title: "Busy", start: from, end: event.start });
      from = Math.max(from, event.end);
    }
    if (from < block.end) left.push({ title: "Busy", start: from, end: block.end });
    return left.filter(item => item.end - item.start >= MINUTE);
  });
  const blocks = [...named, ...rest].sort((a, b) => a.start - b.start || b.end - a.end).map(item => ({ ...item, lane: 0, lanes: 1 }));
  let cluster: DayBlock[] = [], ends: number[] = [];
  const close = () => { for (const block of cluster) block.lanes = ends.length; cluster = []; ends = []; };
  for (const block of blocks) {
    if (cluster.length && block.start >= Math.max(...ends)) close();
    const free = ends.findIndex(end => end <= block.start);
    block.lane = free < 0 ? ends.length : free;
    ends[block.lane] = Math.max(block.end, block.start + BLOCK_MINUTES * MINUTE);
    cluster.push(block);
  }
  close();
  return blocks;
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

/** How many of the other people on the invitation could be read, and why the rest could not. */
export type PeopleRead = { known: number; notShared: number; unchecked: number };

export function peopleRead(people: InvitationDayColumn[]): PeopleRead {
  const read: PeopleRead = { known: 0, notShared: 0, unchecked: 0 };
  for (const person of people) {
    if (person.state === "known") read.known += 1;
    else if (person.reason === "not_shared") read.notShared += 1;
    else read.unchecked += 1;
  }
  return read;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * The single line under the proposed time: whether it suits the owner and everyone who could be read.
 * A person who could not be read is named as not shared or not checked, never counted as free, and
 * never blocks. Another person looking busy only warns; the owner's own busy time is an error.
 */
export function availabilityLine(input: { youBusy: boolean; busy: string[]; read: PeopleRead }): { tone: "ok" | "warn" | "error"; text: string } {
  const { youBusy, busy, read } = input;
  if (youBusy) return { tone: "error", text: `Overlaps with your calendar${busy.length ? ` and ${plural(busy.length, "teammate", "teammates")}` : ""}` };
  if (busy.length) return { tone: "warn", text: `Overlaps with ${busy.length === 1 ? `${busy[0]}’s calendar` : `${busy.length} teammates’ calendars`}` };
  const unread = [read.notShared ? `${plural(read.notShared, "calendar", "calendars")} not shared` : "", read.unchecked ? `${plural(read.unchecked, "calendar", "calendars")} couldn’t be checked` : ""].filter(Boolean);
  const who = read.known ? `Free for you and ${plural(read.known, "teammate", "teammates")}` : "Free for you";
  return { tone: "ok", text: [who, ...unread].join(" · ") };
}

/**
 * A plain message the owner can send by any other means when Mail cannot send the reviewed email. It
 * names the invitation, the requested time and the proposed one, and changes nothing on any calendar.
 */
export function proposalMessage(input: { first: string; title: string; requested: string; proposed: string; note: string }): string {
  const lines = [`Hi ${input.first}, I can’t make ${input.title.trim() || "our meeting"}${input.requested ? ` (${input.requested})` : ""}. Could we do ${input.proposed} instead?`];
  if (input.note.trim()) lines.push(input.note.trim());
  return lines.join("\n\n");
}

/** The one pill that stands for every calendar that could not be drawn, in the words for why. */
export function hiddenLabel(read: PeopleRead): string {
  const total = read.notShared + read.unchecked;
  const calendars = `${total} ${total === 1 ? "calendar" : "calendars"}`;
  if (!read.unchecked) return `${calendars} not shared`;
  if (!read.notShared) return `${calendars} couldn’t be checked`;
  return `${calendars} not visible`;
}
