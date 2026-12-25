import {
  archiveDay, insightAttendees, insightKey, isArchiveMeeting, matchesArchive, type InsightEvent,
} from "./calendar-insights-model";
import { meetingLinks } from "./calendar-meeting-links";
import {
  dayBounds, eventInterval, isBusyMeeting, occurrenceKey, seriesKey, shiftDate, todayIn, weekDays,
  type ScheduleInterval,
} from "./calendar-schedule-model";

/**
 * Pure arithmetic for the Insights page: past meetings, the Notes and Recordings libraries,
 * and the This week summary. Every figure is read from real Calendar events, the owner's saved
 * outcomes and follow-ups, and files the owner's own account already exposes. Nothing here guesses:
 * a figure the data cannot support is zero or absent, never a sample.
 */

export type FileKind = "notes" | "recording";

/** A next step the owner's notes assigned to them, as kept in their private To-do store. */
export type MeetingAction = {
  mail?: { accountId: string; requestId: string; waiting: boolean };
  id: string; title: string; done: boolean; series: string; occurrenceRef: string;
  /** The day of the meeting the step came from. */
  meetingDate: string; due: string | null; completedAt: string | null;
};

/** The part of a kept follow-up task this model reads. The real task type satisfies it. */
type FollowupSource = {
  id: string; title: string; done: boolean; series: string;
  item: { date: string | null; completedAt: string | null; meetingFollowup?: { occurrenceRef: string; date: string } };
};

export function meetingActions(followups: readonly FollowupSource[]): MeetingAction[] {
  return followups.flatMap(task => task.item.meetingFollowup ? [{
    id: task.id, title: task.title, done: task.done, series: task.series,
    occurrenceRef: task.item.meetingFollowup.occurrenceRef, meetingDate: task.item.meetingFollowup.date,
    due: task.item.date, completedAt: task.item.completedAt,
  }] : []);
}

type PastSource = {
  key: string; event: InsightEvent; day: string; series: string | null;
  files: FileKind[]; actions: MeetingAction[]; openActions: number; cancelled: boolean;
};

/** Keep account-specific copies separate so each file opens with the grant that found it. */
export type PastRow = PastSource & { copies?: PastSource[] };

/** How far ahead the Insights banner looks. Anything already overdue always counts. */
export type TaskPeriod = "today" | "week" | "month" | "all";
export function dueWithin(due: string | null, period: TaskPeriod, today: string): boolean {
  if (period === "all") return true;
  // A step with no date is still open this week and this month, but it is not due today.
  if (due === null) return period !== "today";
  const limit = period === "today" ? today : period === "week" ? weekDays(today).at(-1)!
    : new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).toISOString().slice(0, 10);
  return due <= limit;
}

/**
 * A meeting has someone else in it, a way to join it, or notes left from it. Holidays, birthdays,
 * reminders and time the owner blocked for themselves have none of these, so they are not meetings.
 */
export function isProperMeeting(event: InsightEvent): boolean {
  if (insightAttendees(event).length) return true;
  if (event.start?.date) return false;
  return Boolean(event.conference_url) || meetingLinks(event).length > 0;
}

/** The key under which a meeting's files are remembered: its account, calendar and event. */
export function fileKey(event: Pick<InsightEvent, "account_id" | "calendar_id" | "id">): string {
  return JSON.stringify([event.account_id, event.calendar_id, event.id]);
}

const normalized = (value: string) => value.toLocaleLowerCase().replace(/\s+/g, " ").trim();

function actionsFor(event: InsightEvent, day: string, series: string | null, actions: readonly MeetingAction[]) {
  return actions.filter(action => event.occurrence_ref && action.occurrenceRef
    ? action.occurrenceRef === event.occurrence_ref
    : action.series === (series ?? occurrenceKey(event)) && action.meetingDate === day);
}

/**
 * Meetings that already happened or were cancelled, newest first, once each. A meeting carried by
 * two connected calendars shows once, with the account that can open its files.
 */
export function buildPastRows(events: readonly InsightEvent[], options: {
  now: number; zone: string; privateOwner?: boolean; files?: ReadonlyMap<string, readonly FileKind[]>; actions?: readonly MeetingAction[];
}): PastRow[] {
  const { now, zone } = options;
  const selected = new Map<string, PastSource[]>();
  for (const event of events) {
    if (!isArchiveMeeting(event, now, zone) || !isProperMeeting(event)) continue;
    const day = archiveDay(event, zone);
    if (!day) continue;
    const start = event.start?.dateTime ?? event.start?.date ?? "";
    const identity = event.ical_uid ? JSON.stringify([event.ical_uid, event.original_start_time ?? event.start]) : insightKey(event) + start;
    const files = [...new Set([
      ...(options.files?.get(fileKey(options.privateOwner ? { ...event, calendar_id: "" } : event)) ?? []),
      ...meetingLinks(event).map(link => link.kind),
    ])];
    const sources = selected.get(identity) ?? [];
    const key = insightKey(event);
    if (sources.some(source => source.key === key)) continue;
    const series = seriesKey(event);
    const own = actionsFor(event, day, series, options.actions ?? []);
    sources.push({
      key, event, day, series,
      files, actions: own,
      openActions: own.filter(action => !action.done).length, cancelled: event.status === "cancelled",
    });
    selected.set(identity, sources);
  }
  return [...selected.values()].map(sources => {
    const [primary, ...copies] = sources.sort((a, b) => b.files.length - a.files.length);
    return { ...primary!, copies };
  }).sort((a, b) => b.day.localeCompare(a.day) || (eventInterval(b.event)?.start ?? 0) - (eventInterval(a.event)?.start ?? 0));
}

export function filterRows(rows: readonly PastRow[], query: string, zone: string): PastRow[] {
  return query.trim() ? rows.filter(row => matchesArchive(row.event, query, zone)) : [...rows];
}

const MONTH = (day: string) => new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));

/** `Today`, `Yesterday`, `Earlier this month`, then one heading per month, in the order the rows arrive. */
export function dayGroupLabel(day: string, today: string): string {
  if (day === today) return "Today";
  if (day === shiftDate(today, -1)) return "Yesterday";
  return day.slice(0, 7) === today.slice(0, 7) ? "Earlier this month" : MONTH(day);
}

export function groupByDay(rows: readonly PastRow[], today: string): { label: string; rows: PastRow[] }[] {
  const groups: { label: string; rows: PastRow[] }[] = [];
  for (const row of rows) {
    const label = dayGroupLabel(row.day, today);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.rows.push(row); else groups.push({ label, rows: [row] });
  }
  return groups;
}

const CONSUMER = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com", "proton.me", "protonmail.com", "aol.com"]);
const domainOf = (email: string) => email.split("@")[1]?.toLocaleLowerCase() ?? "";

/** The name of an organisation, read from its domain: `acme.com` is Acme, `ibm.com` is IBM. */
export function organisationName(domain: string): string {
  const labels = domain.split(".").filter(Boolean);
  const second = ["co", "com", "ac", "edu", "org", "gov", "net"];
  const root = labels.length > 2 && second.includes(labels[labels.length - 2]!) ? labels[labels.length - 3]! : labels[Math.max(0, labels.length - 2)] ?? domain;
  return root.length <= 3 ? root.toLocaleUpperCase() : root[0]!.toLocaleUpperCase() + root.slice(1);
}

export function firstName(label: string): string {
  const base = label.includes("@") ? label.split("@")[0]!.replace(/[._-]+/g, " ") : label;
  const first = base.trim().split(/\s+/)[0] ?? "";
  return first ? first[0]!.toLocaleUpperCase() + first.slice(1) : label;
}

/** Guests who are not on the owner's own domain. A personal mailbox is one person, not an organisation. */
function outsiders(event: InsightEvent) {
  const own = domainOf(event.account_email ?? "");
  return insightAttendees(event).flatMap(person => {
    const domain = domainOf(person.key);
    return domain && domain !== own ? [{ ...person, domain }] : [];
  });
}

export type LibraryGroup = "pinned" | "outside" | "other";
export type LibraryEntry = {
  key: string; group: LibraryGroup; title: string; day: string; topic: string | null;
  count: number; openActions: number; rows: PastRow[];
};

const countsFor = (kind: FileKind) => (row: PastRow) => !row.cancelled && row.files.includes(kind);

/** The meetings that have this kind of file. */
export function rowsWith(rows: readonly PastRow[], kind: FileKind): PastRow[] {
  const qualifies = countsFor(kind);
  return rows.flatMap(row => qualifies(row) ? row : row.copies?.find(qualifies) ?? []);
}

/**
 * Meetings with notes or recordings, kept as a recurring series, as one organisation outside the
 * owner's own, or as a one-off. A series is read from the provider's recurring id; an organisation
 * from its guests' email domain. Personal mailboxes stay one person each.
 */
export function libraryEntries(rows: readonly PastRow[], kind: FileKind): LibraryEntry[] {
  type Bucket = { group: LibraryGroup; title: string; rows: PastRow[]; people: Map<string, { label: string; count: number }> };
  const groups = new Map<string, Bucket>();
  for (const row of rowsWith(rows, kind)) {
    const guests = outsiders(row.event);
    let key: string, group: LibraryGroup, title: string;
    if (row.series) { key = `series:${row.series}`; group = "pinned"; title = row.event.title; }
    else if (guests.length) {
      const corporate = guests.find(guest => !CONSUMER.has(guest.domain));
      const lead = corporate ?? guests[0]!;
      key = corporate ? `org:${corporate.domain}` : `person:${lead.key}`;
      group = "outside"; title = corporate ? organisationName(corporate.domain) : lead.label;
    } else { key = `one:${row.key}`; group = "other"; title = row.event.title; }
    const entry: Bucket = groups.get(key) ?? { group, title, rows: [], people: new Map() };
    entry.rows.push(row);
    if (group === "outside") for (const guest of guests.filter(item => !CONSUMER.has(item.domain) || key.startsWith("person:"))) {
      const known = entry.people.get(guest.key);
      entry.people.set(guest.key, { label: guest.label, count: (known?.count ?? 0) + 1 });
    }
    groups.set(key, entry);
  }
  return [...groups.entries()].map(([key, entry]) => {
    const sorted = [...entry.rows].sort((a, b) => b.day.localeCompare(a.day));
    const people = [...entry.people.values()].sort((a, b) => b.count - a.count);
    const lead = sorted[0]!;
    const title = entry.group === "outside" && people.length === 1 && key.startsWith("org:")
      ? `${firstName(people[0]!.label)} · ${entry.title}` : entry.title;
    return {
      key, group: entry.group, title, day: lead.day, topic: lead.event.outcome?.trim() || null,
      count: sorted.length, openActions: sorted.reduce((sum, row) => sum + row.openActions, 0), rows: sorted,
    };
  }).sort((a, b) => b.day.localeCompare(a.day) || a.title.localeCompare(b.title));
}

export function filterEntries(entries: readonly LibraryEntry[], query: string, zone: string): LibraryEntry[] {
  const text = normalized(query);
  if (!text) return [...entries];
  return entries.filter(entry => normalized(entry.title).includes(text) || entry.rows.some(row => matchesArchive(row.event, query, zone)));
}

export const noun = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** `7–13 Dec` when the week stays in one month, `28 Dec–3 Jan` when it does not. */
export function weekRangeLabel(first: string, last: string): string {
  const month = (value: string) => new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" }).format(new Date(`${value}T12:00:00Z`));
  const day = (value: string) => String(Number(value.slice(8)));
  return month(first) === month(last) ? `${day(first)}–${day(last)} ${month(last)}` : `${day(first)} ${month(first)}–${day(last)} ${month(last)}`;
}

export type AttendanceBucket = "confirmed" | "unknown" | "missed";
export type AttendanceRow = { key: string; title: string; day: string; start: number; end: number; bucket: AttendanceBucket; accountEmail: string | undefined };

/** Minutes of back-and-forth scheduling one closed follow-up is counted as saving. */
export const MINUTES_PER_CLOSED = 5;

export type WeekSummary = {
  first: string; last: string; range: string;
  confirmed: number; unknown: number; missed: number;
  attendance: AttendanceRow[];
  closed: MeetingAction[]; minutesSaved: number;
};

function response(event: InsightEvent): string | undefined {
  if (event.organizer?.self) return "accepted";
  return event.attendees?.find(person => person.self)?.response_status ?? event.self_response ?? undefined;
}

/**
 * This week from the owner's own Calendar: meetings they are attending, those they never answered
 * or cannot be confirmed, and the follow-ups they closed. Calendar cannot say who attended, so a
 * meeting that ended unanswered is called missed and one still unanswered or tentative is unknown.
 */
export function weekSummary(events: readonly InsightEvent[], actions: readonly MeetingAction[], today: string, zone: string, now: number): WeekSummary {
  const days = weekDays(today);
  const first = days[0]!, last = days[6]!;
  const bounds: ScheduleInterval = { start: dayBounds(first, zone).start, end: dayBounds(last, zone).end };
  const seen = new Set<string>();
  const attendance: AttendanceRow[] = [];
  for (const event of events) {
    if (event.is_focus_block || event.status === "cancelled" || !isBusyMeeting(event)) continue;
    const interval = eventInterval(event);
    if (!interval || interval.start >= bounds.end || interval.end <= bounds.start) continue;
    const identity = event.occurrence_ref || (event.ical_uid ? JSON.stringify([event.ical_uid, event.original_start_time ?? event.start]) : insightKey(event));
    if (seen.has(identity)) continue;
    seen.add(identity);
    const answer = response(event);
    const ended = interval.end <= now;
    const bucket: AttendanceBucket = answer === undefined || answer === "accepted" ? "confirmed"
      : answer === "needsAction" && ended ? "missed" : "unknown";
    attendance.push({ key: insightKey(event), title: event.title, day: todayIn(interval.start, zone), start: interval.start, end: interval.end, bucket, accountEmail: event.account_email });
  }
  attendance.sort((a, b) => a.start - b.start);
  const closed = actions.filter(action => action.done && action.completedAt && Number.isFinite(Date.parse(action.completedAt))
    && days.includes(todayIn(Date.parse(action.completedAt), zone)));
  return {
    first, last, range: weekRangeLabel(first, last),
    confirmed: attendance.filter(row => row.bucket === "confirmed").length,
    unknown: attendance.filter(row => row.bucket === "unknown").length,
    missed: attendance.filter(row => row.bucket === "missed").length,
    attendance, closed, minutesSaved: closed.length * MINUTES_PER_CLOSED,
  };
}

/** `0 min`, `25 min`, `1 hour`, `1.5 hours`: time saved in the units a person would say. */
export function savedLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 6) / 10;
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}


/** "2:00–2:30 pm" as the reference writes it: "2:00–2:30 PM". */
export const upperMeridiem = (text: string) => text.replace(/\b([ap])m\b/gi, match => match.toLocaleUpperCase());

/** A zone's short name in the words people use: IST, PST, UTC. Falls back to the offset when no locale names it. */
export function zoneAbbreviation(zone: string, at: number): string {
  let offset = "";
  for (const locale of ["en-US", "en-IN", "en-GB", "en-AU"]) {
    const name = new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "short" }).formatToParts(at).find(part => part.type === "timeZoneName")?.value;
    if (!name) continue;
    if (!/^(GMT|UTC)[+-−]/.test(name)) return name;
    offset ||= name;
  }
  return offset || zone;
}
