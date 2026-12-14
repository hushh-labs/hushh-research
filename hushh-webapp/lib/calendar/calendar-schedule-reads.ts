import { MAX_CALENDAR_ACCOUNTS } from "./calendar-account-status";
import {
  GoogleCalendarError, GoogleCalendarService, privateScheduleRead,
  type CalendarAvailability, type CalendarBoardAccount, type CalendarBoardDay, type CalendarBoardRange,
  type CalendarDailyResponse, type CalendarEventSummary, type CalendarOpening,
} from "@/lib/services/google-calendar-service";
import { scheduleRead } from "@/lib/services/google-calendar-transport";
import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { isCivilDate, shiftDate } from "./calendar-schedule-model";

/**
 * One typed read per Schedule question, whichever cloud holds the owner's Google
 * login. The shared hub answers from its multi-account board; a private agent
 * answers from its own pod. Both return the same shapes, so the Schedule never
 * branches on hosting, and neither path asks a hosting-status question before
 * a read: the settled custody decision for this session is reused.
 */

type ReadAuth = { firebaseIdToken: string; signal?: AbortSignal; isEffectCurrent?: () => boolean };
type Duration = 15 | 30 | 60;
export type ScheduleAccountHint = { unsupportedAccountCount?: number; accountId?: string; accountEmail?: string | null };

export const MAX_RANGE_DAYS = 41;

function invalid(message: string): GoogleCalendarError {
  return new GoogleCalendarError(message, "calendar_invalid_response", 502);
}

function tag(events: CalendarEventSummary[], accountId: string, accountEmail: string): CalendarEventSummary[] {
  return events.map(event => ({ ...event, account_id: accountId, account_email: accountEmail }));
}

/** The day, the openings that fit `durationMinutes`, and (shared only) cross-account overlaps. */
export async function readScheduleDay(params: ReadAuth & ScheduleAccountHint & {
  date: string; timeZone: string; durationMinutes: Duration;
  calendarOverridesByAccount?: Record<string, Record<string, boolean>>;
}): Promise<CalendarBoardDay> {
  if (!isCivilDate(params.date)) throw invalid("Calendar day is invalid.");
  if (!(await sessionUsesPrivateConnectorCustody())) return GoogleCalendarService.boardDay(params);
  if (params.accountId !== undefined && params.accountId !== "default")
    throw new GoogleCalendarError("Only the default Calendar account is available here.", "calendar_account_unavailable", 422);
  const accountId = "default", accountEmail = params.accountEmail || "";
  if (Object.keys(params.calendarOverridesByAccount ?? {}).some(id => id !== accountId))
    throw new GoogleCalendarError("This Calendar selection is unavailable.", "calendar_account_unavailable", 422);
  const overrides = params.calendarOverridesByAccount?.[accountId];
  const [day, free] = await Promise.all([
    privateScheduleRead<CalendarDailyResponse>("calendar/schedule/today", { date: params.date, time_zone: params.timeZone }, params),
    privateScheduleRead<CalendarAvailability>("calendar/schedule/availability", {
      date: params.date, time_zone: params.timeZone, duration_minutes: params.durationMinutes, all_windows: true,
      ...(overrides && Object.keys(overrides).length ? { calendar_overrides: overrides } : {}),
    }, params),
  ]);
  if (!day || day.date !== params.date || day.time_zone !== params.timeZone || !Array.isArray(day.events) || !Array.isArray(day.calendars) || !Array.isArray(day.unreadable_calendars)
    || !free || free.date !== params.date || !Array.isArray(free.windows) || !Number.isInteger(free.full_count)) {
    throw invalid("Calendar day could not be checked.");
  }
  const complete = !params.unsupportedAccountCount && !day.unreadable_calendars.length;
  const openings: CalendarOpening[] = (complete ? free.windows : []).map(({ start_at, end_at }) => ({ start_at, end_at }));
  const account: CalendarBoardAccount = {
    account_id: accountId, google_email: accountEmail, connection_status: "connected", status: "complete",
    events: tag(day.events, accountId, accountEmail), calendars: day.calendars,
    calendar_options: day.calendar_options || free.calendar_options,
    unreadable_calendars: day.unreadable_calendars, free_windows: openings, checked_at: new Date().toISOString(),
  };
  return {
    date: params.date, time_zone: params.timeZone, duration_minutes: params.durationMinutes, accounts: [account],
    complete, conflicts_complete: complete, conflicts: [],
    // One account has no cross-account overlap; its free time is the shared free time.
    shared_free_windows: openings, checked_at: account.checked_at!,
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
  if (params.accountId !== undefined && params.accountId !== "default")
    throw new GoogleCalendarError("Only the default Calendar account is available here.", "calendar_account_unavailable", 422);
  const accountId = "default", accountEmail = params.accountEmail || "";
  const day = await privateScheduleRead<CalendarDailyResponse & { through?: string }>("calendar/schedule/today",
    { date: params.startDate, through: params.endDate, time_zone: params.timeZone }, params);
  if (!day || day.date !== params.startDate || day.through !== params.endDate || day.time_zone !== params.timeZone || !Array.isArray(day.events) || !Array.isArray(day.unreadable_calendars)) {
    throw invalid("Calendar range could not be checked.");
  }
  return {
    start_date: params.startDate, end_date: params.endDate, time_zone: params.timeZone, complete: !params.unsupportedAccountCount && !day.unreadable_calendars.length, checked_at: new Date().toISOString(),
    accounts: [{ account_id: accountId, google_email: accountEmail, connection_status: "connected", status: "complete",
      events: tag(day.events, accountId, accountEmail), unreadable_calendars: day.unreadable_calendars }],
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
export async function readPrivateEventDetail(params: ReadAuth & { id: string; date: string; timeZone: string }): Promise<CalendarEventDetail> {
  const result = await privateScheduleRead<CalendarEventDetail>("calendar/schedule/event", { id: params.id, date: params.date, time_zone: params.timeZone }, params);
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
      id: current.event.id, date: current.date, time_zone: current.timeZone,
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

export async function readPrivateMeetingLibrary(params: ReadAuth & { date: string; timeZone: string }): Promise<PrivateMeetingLibrary> {
  const result = await privateScheduleRead<PrivateMeetingLibrary>("calendar/meetings/library", { date: params.date, time_zone: params.timeZone }, params);
  if (!result || result.date !== params.date || !Array.isArray(result.meetings)) throw invalid("Meeting files could not be checked.");
  return result;
}

export async function readPrivateMeetingFiles(params: ReadAuth & { id: string; date: string; timeZone: string }): Promise<PrivateMeetingFiles> {
  const result = await privateScheduleRead<PrivateMeetingFiles>("calendar/meetings/files", { id: params.id, date: params.date, time_zone: params.timeZone }, params);
  if (!result || result.event?.id !== params.id || !Array.isArray(result.artifacts)) throw invalid("Meeting files could not be checked.");
  return result;
}

/** The Google link for one file, checked against the account again at the moment it is opened. */
export async function privateMeetingFileLink(params: ReadAuth & { id: string; date: string; timeZone: string; artifactRef: string; download: boolean }): Promise<string> {
  const result = await privateScheduleRead<{ url?: string }>("calendar/meetings/file-link", {
    id: params.id, date: params.date, time_zone: params.timeZone, artifact_ref: params.artifactRef, download: params.download,
  }, params);
  if (typeof result?.url !== "string") throw invalid("Google did not provide a link for this file.");
  return result.url;
}
