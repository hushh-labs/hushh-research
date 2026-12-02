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
export type ScheduleAccountHint = { accountId?: string; accountEmail?: string | null };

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
  const accountId = params.accountId || "default", accountEmail = params.accountEmail || "";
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
  const openings: CalendarOpening[] = free.windows.map(({ start_at, end_at }) => ({ start_at, end_at }));
  const account: CalendarBoardAccount = {
    account_id: accountId, google_email: accountEmail, connection_status: "connected", status: "complete",
    events: tag(day.events, accountId, accountEmail), calendars: day.calendars,
    calendar_options: day.calendar_options || free.calendar_options,
    unreadable_calendars: day.unreadable_calendars, free_windows: openings, checked_at: new Date().toISOString(),
  };
  return {
    date: params.date, time_zone: params.timeZone, duration_minutes: params.durationMinutes, accounts: [account],
    complete: true, conflicts_complete: day.unreadable_calendars.length === 0, conflicts: [],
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
    return result;
  }
  const accountId = params.accountId || "default", accountEmail = params.accountEmail || "";
  const day = await privateScheduleRead<CalendarDailyResponse & { through?: string }>("calendar/schedule/today",
    { date: params.startDate, through: params.endDate, time_zone: params.timeZone }, params);
  if (!day || day.date !== params.startDate || day.through !== params.endDate || day.time_zone !== params.timeZone || !Array.isArray(day.events) || !Array.isArray(day.unreadable_calendars)) {
    throw invalid("Calendar range could not be checked.");
  }
  return {
    start_date: params.startDate, end_date: params.endDate, time_zone: params.timeZone, complete: true, checked_at: new Date().toISOString(),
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
