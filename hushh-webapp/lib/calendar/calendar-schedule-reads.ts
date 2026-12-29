import { MAX_CALENDAR_ACCOUNTS } from "./calendar-account-status";
import {
  GoogleCalendarError, GoogleCalendarService, privateScheduleRead,
  type CalendarAvailability, type CalendarBoardConflict, type CalendarBoardAccount, type CalendarBoardDay, type CalendarBoardRange, type CalendarBoardRangeAccount,
  type CalendarDailyResponse, type CalendarEventSummary, type CalendarOpening, type GoogleCalendarAccount,
} from "@/lib/services/google-calendar-service";
import { scheduleRead } from "@/lib/services/google-calendar-transport";
import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { eventInterval, isBusyMeeting, isCivilDate, shiftDate } from "./calendar-schedule-model";

/**
 * One typed read per Schedule question, whichever cloud holds the owner's Google
 * login. The shared hub answers from its multi-account board; a private agent
 * answers from its own pod. Both return the same shapes, so the Schedule never
 * branches on hosting, and neither path asks a hosting-status question before
 * a read: the settled custody decision for this session is reused.
 */

type ReadAuth = { firebaseIdToken: string; signal?: AbortSignal; isEffectCurrent?: () => boolean };
type Duration = 15 | 30 | 60;
/**
 * The accounts a private agent holds, primary first. Each is read on its own login by the agent and an
 * account that cannot be read is named instead of hiding the others. Absent, the primary account alone.
 */
export type ScheduleAccountHint = { unsupportedAccountCount?: number; accounts?: Pick<GoogleCalendarAccount, "account_id" | "google_email" | "connected">[] };

export const MAX_RANGE_DAYS = 41;

function invalid(message: string): GoogleCalendarError {
  return new GoogleCalendarError(message, "calendar_invalid_response", 502);
}

function tag(events: CalendarEventSummary[], accountId: string, accountEmail: string): CalendarEventSummary[] {
  return events.map(event => ({ ...event, account_id: accountId, account_email: accountEmail }));
}

type Target = Pick<GoogleCalendarAccount, "account_id" | "google_email" | "connected">;

/** The accounts a private read covers: at most the supported number, primary first. */
function privateTargets(params: ScheduleAccountHint): Target[] {
  return (params.accounts?.length ? params.accounts : [{ account_id: "default", google_email: null, connected: true }]).slice(0, MAX_CALENDAR_ACCOUNTS);
}

/** The primary account is the pod's own default, so an older agent is never sent a field it does not know. */
const accountField = (accountId: string) => accountId === "default" ? {} : { account_id: accountId };

const superseded = (failure: unknown, auth: ReadAuth) =>
  auth.signal?.aborted === true || auth.isEffectCurrent?.() === false || (failure instanceof DOMException && failure.name === "AbortError");

type Read = { account_id: string; google_email: string; status: "complete" | "incomplete" | "needs_reauth" };

/**
 * One read per connected account, together. An account that cannot be read is returned as its own
 * incomplete entry, named, so the others stay on the board. When no account could be read at all the
 * first failure is thrown, as the single account always did.
 */
async function readEach<T extends Read>(
  targets: Target[], auth: ReadAuth, read: (target: Target) => Promise<T>,
  unavailable: (target: Target, failure: unknown | null) => T,
): Promise<T[]> {
  const results = await Promise.all(targets.map(async (target): Promise<{ value: T } | { failure: unknown } | { lapsed: T }> => {
    if (!target.connected) return { lapsed: unavailable(target, null) };
    try { return { value: await read(target) }; } catch (failure) {
      if (superseded(failure, auth)) throw failure;
      return { failure };
    }
  }));
  const failed = results.find((result): result is { failure: unknown } => "failure" in result);
  if (failed && !results.some(result => "value" in result)) throw failed.failure;
  return results.map((result, index) => "value" in result ? result.value : "lapsed" in result ? result.lapsed : unavailable(targets[index]!, (result as { failure: unknown }).failure));
}

/** Why one account could not be read, in words that name it. Reconnecting is offered only when that is the fix. */
function unreadable(target: Target, failure: unknown | null): Pick<CalendarBoardRangeAccount, "connection_status" | "status" | "events" | "unreadable_calendars" | "error" | "reason_code"> {
  const reauth = failure === null || (failure instanceof GoogleCalendarError && (failure.recovery === "reconnect" || failure.recovery === "connect"));
  const reason = failure instanceof GoogleCalendarError ? failure.reasonCode : null;
  const name = target.google_email || "This calendar";
  return {
    connection_status: reauth ? "needs_reauth" : "connected", status: reauth ? "needs_reauth" : "incomplete", events: [], unreadable_calendars: [],
    error: reauth ? `${name} needs you to sign in again.` : `${name} could not be checked.`,
    ...(reason ? { reason_code: reason } : {}),
  };
}

const unreadableDay = (target: Target, failure: unknown | null): CalendarBoardAccount =>
  ({ account_id: target.account_id, google_email: target.google_email || "", free_windows: [], ...unreadable(target, failure) });
const unreadableRange = (target: Target, failure: unknown | null): CalendarBoardRangeAccount =>
  ({ account_id: target.account_id, google_email: target.google_email || "", ...unreadable(target, failure) });

/** Time every account is free for at least `minutes`: the one account's own openings, or their overlap. */
function sharedOpenings(lists: CalendarOpening[][], minutes: number): CalendarOpening[] {
  const [first, ...rest] = lists;
  if (!first || !rest.length) return first ?? [];
  const spans = (list: CalendarOpening[]) => list.map(({ start_at, end_at }) => [Date.parse(start_at), Date.parse(end_at)] as const).sort((a, b) => a[0] - b[0]);
  let common = spans(first);
  for (const list of rest) {
    const next: (readonly [number, number])[] = [];
    for (const [aStart, aEnd] of common) for (const [bStart, bEnd] of spans(list)) {
      const start = Math.max(aStart, bStart), end = Math.min(aEnd, bEnd);
      if (end - start >= minutes * 60_000) next.push([start, end]);
    }
    common = next;
  }
  return common.map(([start, end]) => ({ start_at: new Date(start).toISOString(), end_at: new Date(end).toISOString() }));
}

/** Compare the verified meeting rows returned by each pod account. */
function crossAccountConflicts(accounts: CalendarBoardAccount[]): CalendarBoardConflict[] {
  const events = accounts.flatMap(account => account.events.flatMap(event => {
    const range = eventInterval(event);
    return range && event.id && event.self_response !== "declined" && isBusyMeeting(event)
      ? [{ event, range, ref: { account_id: account.account_id, calendar_id: event.calendar_id ?? "primary", event_id: event.id } }] : [];
  })).sort((left, right) => left.range.start - right.range.start);
  const conflicts: CalendarBoardConflict[] = [];
  for (const [index, left] of events.entries()) {
    for (let next = index + 1; next < events.length; next++) {
      const right = events[next]!;
      if (right.range.start >= left.range.end) break;
      if (left.ref.account_id === right.ref.account_id || (left.event.occurrence_ref &&
          left.event.occurrence_ref === right.event.occurrence_ref &&
          left.range.start === right.range.start && left.range.end === right.range.end)) continue;
      conflicts.push({
        left: left.ref, right: right.ref,
        start_at: new Date(right.range.start).toISOString(),
        end_at: new Date(Math.min(left.range.end, right.range.end)).toISOString(),
      });
    }
  }
  return conflicts;
}

export async function readScheduleDay(params: ReadAuth & ScheduleAccountHint & {
  date: string; timeZone: string; durationMinutes: Duration;
  calendarOverridesByAccount?: Record<string, Record<string, boolean>>;
}): Promise<CalendarBoardDay> {
  if (!isCivilDate(params.date)) throw invalid("Calendar day is invalid.");
  if (!(await sessionUsesPrivateConnectorCustody())) return GoogleCalendarService.boardDay(params);
  const targets = privateTargets(params);
  if (Object.keys(params.calendarOverridesByAccount ?? {}).some(id => !targets.some(target => target.account_id === id)))
    throw new GoogleCalendarError("This Calendar selection is unavailable.", "calendar_account_unavailable", 422);
  const overLimit = (params.accounts?.length ?? 0) > MAX_CALENDAR_ACCOUNTS;
  const read = await readEach(targets, params, async target => {
    const accountId = target.account_id, accountEmail = target.google_email || "";
    const overrides = params.calendarOverridesByAccount?.[accountId];
    const [day, free] = await Promise.all([
      privateScheduleRead<CalendarDailyResponse>("calendar/schedule/today", { date: params.date, time_zone: params.timeZone, ...accountField(accountId) }, params),
      privateScheduleRead<CalendarAvailability>("calendar/schedule/availability", {
        date: params.date, time_zone: params.timeZone, duration_minutes: params.durationMinutes, all_windows: true, ...accountField(accountId),
        ...(overrides && Object.keys(overrides).length ? { calendar_overrides: overrides } : {}),
      }, params),
    ]);
    if (!day || day.date !== params.date || day.time_zone !== params.timeZone || !Array.isArray(day.events) || !Array.isArray(day.calendars) || !Array.isArray(day.unreadable_calendars)
      || !free || free.date !== params.date || (free.time_zone && free.time_zone !== params.timeZone) || !Array.isArray(free.windows) || !Number.isInteger(free.full_count)) {
      throw invalid("Calendar day could not be checked.");
    }
    const account: CalendarBoardAccount = {
      account_id: accountId, google_email: accountEmail, connection_status: "connected", status: "complete",
      events: tag(day.events, accountId, accountEmail), calendars: day.calendars,
      calendar_options: day.calendar_options || free.calendar_options,
      unreadable_calendars: day.unreadable_calendars, free_windows: free.windows.map(({ start_at, end_at }) => ({ start_at, end_at })), checked_at: new Date().toISOString(),
    };
    return account;
  }, unreadableDay);
  const complete = !params.unsupportedAccountCount && !overLimit && read.every(account => account.status === "complete" && !account.unreadable_calendars.length);
  // One account's free time is the shared free time; several are shared only where every one is free for long enough.
  const openings = complete ? sharedOpenings(read.map(account => account.free_windows), params.durationMinutes) : [];
  const accounts = complete ? read : read.map(account => ({ ...account, free_windows: [] }));
  return {
    date: params.date, time_zone: params.timeZone, duration_minutes: params.durationMinutes, accounts,
    complete, ...(overLimit ? { over_limit: true, reason_code: "account_cap_exceeded" as const } : {}),
    conflicts_complete: complete, conflicts: crossAccountConflicts(accounts),
    shared_free_windows: openings, checked_at: new Date().toISOString(),
  };
}

/** Events for the Week and Month views. Free time, overlaps and portraits stay with the day read. */
export async function readScheduleRange(params: ReadAuth & ScheduleAccountHint & {
  startDate: string; endDate: string; timeZone: string;
}): Promise<CalendarBoardRange> {
  if (!isCivilDate(params.startDate) || !isCivilDate(params.endDate) || params.endDate < params.startDate
    || params.endDate > shiftDate(params.startDate, MAX_RANGE_DAYS)) throw invalid("Calendar range is invalid.");
  if (!(await sessionUsesPrivateConnectorCustody())) {
    const result = await scheduleRead<CalendarBoardRange>("board/range", { start_date: params.startDate, end_date: params.endDate, time_zone: params.timeZone }, params);
    if (!result || result.start_date !== params.startDate || result.end_date !== params.endDate || result.time_zone !== params.timeZone
      || !Array.isArray(result.accounts) || result.accounts.some(account => !account.account_id || !Array.isArray(account.events))) throw invalid("Calendar range could not be checked.");
    if (result.accounts.length > MAX_CALENDAR_ACCOUNTS || result.over_limit) {
      return { ...result, complete: false, over_limit: true, reason_code: "account_cap_exceeded" };
    }
    return result;
  }
  const overLimit = (params.accounts?.length ?? 0) > MAX_CALENDAR_ACCOUNTS;
  const accounts = await readEach(privateTargets(params), params, async (target): Promise<CalendarBoardRangeAccount> => {
    const accountId = target.account_id, accountEmail = target.google_email || "";
    const day = await privateScheduleRead<CalendarDailyResponse & { through?: string }>("calendar/schedule/today",
      { date: params.startDate, through: params.endDate, time_zone: params.timeZone, ...accountField(accountId) }, params);
    if (!day || day.date !== params.startDate || day.through !== params.endDate || day.time_zone !== params.timeZone || !Array.isArray(day.events) || !Array.isArray(day.unreadable_calendars)) {
      throw invalid("Calendar range could not be checked.");
    }
    return { account_id: accountId, google_email: accountEmail, connection_status: "connected", status: "complete",
      events: tag(day.events, accountId, accountEmail), unreadable_calendars: day.unreadable_calendars };
  }, unreadableRange);
  return {
    start_date: params.startDate, end_date: params.endDate, time_zone: params.timeZone, checked_at: new Date().toISOString(), accounts,
    complete: !params.unsupportedAccountCount && !overLimit && accounts.every(account => account.status === "complete" && !account.unreadable_calendars.length),
    ...(overLimit ? { over_limit: true, reason_code: "account_cap_exceeded" as const } : {}),
  };
}

export type CalendarEventPerson = { email: string; display_name?: string; response_status?: string; self?: true };
export type CalendarEventDetail = {
  event: CalendarEventSummary;
  detail: {
    description: string | null; location: string | null; organizer: CalendarEventPerson | null; attendees: CalendarEventPerson[];
    attendees_omitted: boolean; html_link: string | null; conference_url: string | null; conference_name: string | null; is_recurring: boolean;
  };
};

/**
 * One meeting's guests and notes from a private pod. A shared owner's event already arrives
 * with these fields on the day read, so this exists only for the private route.
 */
export async function readPrivateEventDetail(params: ReadAuth & { id: string; date: string; timeZone: string; accountId?: string }): Promise<CalendarEventDetail> {
  const result = await privateScheduleRead<CalendarEventDetail>("calendar/schedule/event", { id: params.id, date: params.date, time_zone: params.timeZone, ...accountField(params.accountId || "default") }, params);
  if (!result?.event || !result.detail || !Array.isArray(result.detail.attendees) || result.event.id !== params.id) throw invalid("Meeting could not be opened.");
  return result;
}

/* ---------------------------------------------------------------------------------------------
 * One's Schedule brief, meeting files and the meeting workspace.
 * The same shapes come back from the shared hub and from a private agent's pod.
 * ------------------------------------------------------------------------------------------- */

export type BriefMeetingFact = { ref: string; title: string; phase: "upcoming" | "live" };
export type BriefSlotFact = { slot_ref: string; start_at: string; end_at: string };
export type BriefTaskFact = { ref: string; title: string; due_date: string; due_time: string | null; slots: BriefSlotFact[] };
/** An earlier occurrence whose notes might prepare the owner. The server reads them; the browser never does. */
export type BriefPrepFact = { meeting_ref: string; source_date: string; source_id?: string; account_id?: string; calendar_id?: string; event_id?: string };
export type BriefFacts = {
  date: string; time_zone: string; meetings: BriefMeetingFact[]; overlaps: string[][]; tasks: BriefTaskFact[]; prep_sources: BriefPrepFact[];
};
export type BriefReply = {
  model_ran: boolean;
  items: {
    kind: "focus" | "overlap" | "prep"; headline: string; detail: string;
    task_ref?: string; slot?: { start_at: string; end_at: string }; meeting_refs?: string[]; quote?: string; passage_id?: string; source_date?: string;
  }[];
};

export async function readScheduleBrief(params: ReadAuth & { facts: BriefFacts }): Promise<BriefReply> {
  const result = await ((await sessionUsesPrivateConnectorCustody())
    ? privateScheduleRead<BriefReply>("calendar/schedule/brief", params.facts, params)
    : scheduleRead<BriefReply>("schedule/brief", params.facts, params));
  if (!result || !Array.isArray(result.items) || result.items.length > 3 || result.items.some(item => !["focus", "overlap", "prep"].includes(item.kind) || typeof item.headline !== "string")) {
    throw invalid("One's suggestions could not be checked.");
  }
  return result;
}

/** A finding One verified against the exact notes, with where in them it came from. */
export type NotesSource = { occurrence_ref: string; artifact_ref: string; revision: string | null; passage_id: string; start: number; end: number; date: string };
export type WorkspaceFollowup = { ref: string; known: boolean; text: string; quote: string; due_wording: string | null; owner_quote: string; source: NotesSource };
export type WorkspaceChange = { text: string; quote: string; source: NotesSource; earlier: { quote: string; source: NotesSource } };
export type WorkspaceDevelopments = {
  lead: { text: string; quote: string; source: NotesSource } | null;
  changes: WorkspaceChange[]; followups: WorkspaceFollowup[]; model_ran: boolean;
};
export type MeetingWorkspace = {
  event: { title?: string; start?: unknown; end?: unknown; recurring_event_id?: string | null };
  availability: Partial<Record<"recording" | "notes" | "transcript", string>> | null;
  discovery: string | null; complete: boolean; has_notes: boolean; occurrence_ref: string | null; earlier_dates: string[];
  original: { text: string } | null;
  /** Null means One could not read the notes into findings; an empty result means it did and found none. */
  developments: WorkspaceDevelopments | null;
};
export type WorkspaceOccurrence = {
  /** The shared hub names a meeting by its exact calendar, event, occurrence and grant; a private agent by a keyed digest. */
  event: CalendarEventSummary; date: string; timeZone: string; accountId: string;
  /** Shared only: the library row's exact occurrence and grant identity. */
  occurrenceId?: string; expectedGrant?: string;
};

export async function readMeetingWorkspace(params: ReadAuth & {
  current: WorkspaceOccurrence; earlier: WorkspaceOccurrence[]; known: { ref: string; text: string }[];
}): Promise<MeetingWorkspace> {
  const { current } = params;
  if (!current.event.id) throw invalid("Meeting could not be opened.");
  let result: MeetingWorkspace;
  if (await sessionUsesPrivateConnectorCustody()) {
    result = await privateScheduleRead<MeetingWorkspace>("calendar/meetings/workspace", {
      id: current.event.id, date: current.date, time_zone: current.timeZone, ...accountField(current.accountId),
      earlier: params.earlier.flatMap(item => item.event.id ? [{ id: item.event.id, date: item.date }] : []).slice(0, 2), known: params.known.slice(0, 20),
    }, params);
  } else {
    if (!current.occurrenceId || !current.expectedGrant || !current.event.calendar_id) throw invalid("Meeting could not be opened.");
    const target = (item: WorkspaceOccurrence) => ({
      account_id: item.accountId, calendar_id: item.event.calendar_id, event_id: item.event.id, date: item.date, time_zone: item.timeZone,
      ...(item.occurrenceId ? { occurrence_id: item.occurrenceId } : {}), ...(item.expectedGrant ? { expected_grant: item.expectedGrant } : {}),
    });
    result = await scheduleRead<MeetingWorkspace>("meetings/workspace", {
      ...target(current), earlier: params.earlier.filter(item => item.event.calendar_id && item.event.id).map(target).slice(0, 2), known: params.known.slice(0, 20),
    }, params);
  }
  if (!result || typeof result.has_notes !== "boolean" || !Array.isArray(result.earlier_dates)) throw invalid("Meeting notes could not be checked.");
  return result;
}

/* A private agent's meeting files: the same shapes the shared Insights library and detail return. */

export type PrivateMeetingRow = {
  id: string; ids: string[]; occurrence_id: string; file_state: string; artifact_kinds: ("recording" | "notes")[];
  availability: Partial<Record<"recording" | "notes", string>>; discovery: string;
};
export type PrivateMeetingLibrary = { meetings: PrivateMeetingRow[]; complete: boolean; next_cursor: string | null; limitations: string[]; meeting_file_access: string; date: string; time_zone: string };
export type PrivateMeetingArtifact = {
  artifact_ref: string; kind: "recording" | "notes"; state: string; title?: string; url: string | null; mime_type?: string; can_download?: boolean; download_reason?: string;
};
export type PrivateMeetingFiles = { event: { id: string }; availability: Partial<Record<"recording" | "notes", string>>; discovery: string | null; complete: boolean; artifacts: PrivateMeetingArtifact[] };

export async function readPrivateMeetingLibrary(params: ReadAuth & { date: string; timeZone: string; accountId?: string; cursor?: string | null; days?: number }): Promise<PrivateMeetingLibrary> {
  const result = await privateScheduleRead<PrivateMeetingLibrary>("calendar/meetings/library", {
    date: params.date, time_zone: params.timeZone, ...accountField(params.accountId || "default"),
    ...(params.cursor ? { cursor: params.cursor } : {}),
    ...(params.days && params.days > 1 ? { days: params.days } : {}),
  }, params);
  if (!result || result.date !== params.date || result.time_zone !== params.timeZone || !Array.isArray(result.meetings)) throw invalid("Meeting files could not be checked.");
  return result;
}

export async function readPrivateMeetingFiles(params: ReadAuth & { accountId?: string; id: string; date: string; timeZone: string }): Promise<PrivateMeetingFiles> {
  const result = await privateScheduleRead<PrivateMeetingFiles>("calendar/meetings/files", { id: params.id, date: params.date, time_zone: params.timeZone, ...accountField(params.accountId || "default") }, params);
  if (!result || result.event?.id !== params.id || !Array.isArray(result.artifacts)) throw invalid("Meeting files could not be checked.");
  return result;
}

/** The Google link for one file, checked against the account again at the moment it is opened. */
export async function privateMeetingFileLink(params: ReadAuth & { accountId?: string; id: string; date: string; timeZone: string; artifactRef: string; download: boolean }): Promise<string> {
  const result = await privateScheduleRead<{ url?: string }>("calendar/meetings/file-link", {
    id: params.id, date: params.date, time_zone: params.timeZone, ...accountField(params.accountId || "default"), artifact_ref: params.artifactRef, download: params.download,
  }, params);
  if (typeof result?.url !== "string") throw invalid("Google did not provide a link for this file.");
  return result.url;
}
