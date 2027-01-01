import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import {
  GoogleCalendarError, GoogleCalendarService, privateScheduleRead,
  type CalendarHold, type CalendarInvitation, type CalendarInvitationAvailability, type CalendarInvitationsResponse,
} from "@/lib/services/google-calendar-service";
import { ApiService } from "@/lib/services/api-service";
import { calendarError, scheduleRead } from "@/lib/services/google-calendar-transport";
import type { CalendarEventTime } from "@/lib/calendar/calendar-event-types";
import { civilDate, uncheckedAccountNames } from "./calendar-invitation-model";
import type { InvitationAccountRead, InvitationCheck, InvitationClash, InvitationDayOpenings, InvitationHold } from "./calendar-invitation-model";
import type { InvitationDayColumn, InvitationDayView, NamedMeeting } from "./calendar-invitation-day";
import type { ScheduleInterval } from "./calendar-schedule-model";

/**
 * One typed read per Invitations question, whichever cloud holds the owner's Google login. The
 * shared hub answers from its own grant; a private agent answers from its pod. Both return the
 * same shapes, so the board never branches on hosting for what it shows.
 */

type ReadAuth = { firebaseIdToken: string; signal?: AbortSignal; isEffectCurrent?: () => boolean };
export type InvitationWindow = { startAt: string; endAt: string };

const REPLIES = ["needsAction", "accepted", "declined", "tentative"];
const PRIVATE_ID = /^[a-f0-9]{64}$/;

function invalid(message: string): GoogleCalendarError {
  return new GoogleCalendarError(message, "calendar_invalid_response", 502);
}

type PrivateInvitation = Omit<CalendarInvitation, "organizer" | "calendar_id"> & {
  organizer?: { email?: string; display_name?: string } | null;
};
type PrivateInvitationsResponse = Omit<CalendarInvitationsResponse, "events" | "complete"> & { events: PrivateInvitation[] };

/** A private agent names an invitation by a keyed digest only; there is no calendar id to carry. */
export const PRIVATE_CALENDAR_ID = "";

export const invitationAccountField = (accountId?: string) => accountId && accountId !== "default" ? { account_id: accountId } : {};

/**
 * A private agent knows an invitation by an id it only remembers for a few minutes, and a restart
 * clears it. An agent that forgot one refuses the call before it changes anything. Reading the
 * invitation's own day reminds it, so the call is tried once more.
 */
export async function rememberedInvitation<T>(params: Omit<ReadAuth, "firebaseIdToken"> & { event: CalendarInvitation; timeZone: string; accountId?: string }, call: () => Promise<T>): Promise<T> {
  const forgotten = (failure: unknown) => failure instanceof GoogleCalendarError && failure.status === 404 && failure.reasonCode === "calendar_event_not_found";
  try { return await call(); }
  catch (failure) {
    const { start } = params.event, instant = Date.parse(start?.dateTime ?? "");
    const date = start?.date ?? (Number.isFinite(instant) ? civilDate(instant, params.timeZone) : null);
    if (!forgotten(failure) || !date) throw failure;
    await privateScheduleRead("calendar/schedule/today", { date, time_zone: params.timeZone, ...invitationAccountField(params.accountId) }, params);
    try { return await call(); }
    catch (again) {
      if (!forgotten(again)) throw again;
      throw new GoogleCalendarError("This invitation couldn’t be found on your calendar, so nothing was changed. Refresh and try again.", "calendar_event_not_found", 404);
    }
  }
}

export async function readInvitations(
  params: ReadAuth & Partial<InvitationWindow> & {
    timeZone: string;
    accountId?: string;
    accountEmail?: string | null;
    selectedCalendarId?: string;
    selectedEventId?: string;
    review?:Pick<import("./invitation-review").Review, "chat"|"card">;
  },
): Promise<CalendarInvitationsResponse & { custody: "private" | "shared" }> {
  if (!(await sessionUsesPrivateConnectorCustody())) {
    const result = await GoogleCalendarService.invitations(params);
    return { ...result, custody: "shared" };
  }
  const hasWindow = Boolean(params.startAt && params.endAt);
  const result = await privateScheduleRead<PrivateInvitationsResponse>("calendar/invitations", {
    time_zone: params.timeZone,
    ...(hasWindow ? { start_at: params.startAt, end_at: params.endAt } : {}),
    ...(params.review ? {review_card:params.review.card,review_chat:params.review.chat} : {}),
    ...invitationAccountField(params.accountId),
  }, params).catch((error: unknown) => {
    if (params.accountId && params.accountId !== "default" &&
        error instanceof GoogleCalendarError && error.status === 422 && error.reasonCode === "calendar_window_invalid") {
      throw new GoogleCalendarError(
        "This private agent could not check the selected account. If the dates are correct, try again after the agent updates.",
        error.reasonCode, error.status,
      );
    }
    throw error;
  });
  if (!result || !Array.isArray(result.events) || !Array.isArray(result.unreadable_calendars)
    || result.events.some(event => typeof event.id !== "string" || !PRIVATE_ID.test(event.id) || !REPLIES.includes(event.response_status) || !Array.isArray(event.conflicts))) {
    throw invalid("Invitations could not be checked.");
  }
  if (params.accountEmail && result.account_email && params.accountEmail.toLowerCase() !== result.account_email.toLowerCase()) {
    throw new GoogleCalendarError("The connected Calendar account changed. Load this invitation again.", "calendar_connection_changed", 409);
  }
  const events: CalendarInvitation[] = result.events.map(event => ({
    ...event, calendar_id: PRIVATE_CALENDAR_ID,
    organizer: event.organizer?.email || event.organizer?.display_name ? { email: event.organizer.email, ...(event.organizer.display_name ? { displayName: event.organizer.display_name } : {}) } : undefined,
    conflicts: event.conflicts,
  }));
  return { ...result, events, complete: (!("complete" in result) || result.complete !== false) && result.unreadable_calendars.length === 0, custody: "private" };
}

type DecisionConflict = { title?: string; start?: CalendarEventTime; end?: CalendarEventTime; account_email?: string | null };
type WireAccount = { account_id?: string; account_email?: string | null; status?: string; reason_code?: string | null; unchecked_calendars?: { id?: string; name?: string }[] };
type DecisionResponse = {
  account_email?: string | null; conflicts: DecisionConflict[];
  availability: CalendarInvitationAvailability & { openings_date?: string; openings_complete?: boolean; openings_limited?: boolean; openings_accounts?: WireAccount[] };
};

/** Which of the owner's accounts a day was read on and why one was not. A status the screen does not know is "unavailable", never "checked". */
function accountsRead(items: WireAccount[] | undefined): InvitationAccountRead[] {
  return (Array.isArray(items) ? items : []).map(item => ({
    accountId: typeof item?.account_id === "string" ? item.account_id : "",
    email: typeof item?.account_email === "string" && item.account_email ? item.account_email : null,
    status: item?.status === "checked" || item?.status === "incomplete" ? item.status : "unavailable",
    reason: typeof item?.reason_code === "string" && item.reason_code ? item.reason_code : null,
    uncheckedCalendars: (Array.isArray(item?.unchecked_calendars) ? item.unchecked_calendars : []).flatMap(calendar => typeof calendar?.name === "string" && calendar.name ? [calendar.name] : []),
  }));
}

type WireBusy = { start_at?: string; end_at?: string };
type DayViewResponse = {
  date?: string;
  workspace_domain?: string | null;
  you?: { complete?: boolean; accounts?: WireAccount[]; busy?: WireBusy[]; events?: WireMeeting[]; original?: WireBusy };
  people?: { key?: string; label?: string; organizer?: boolean; status?: string; reason?: string | null; busy?: WireBusy[]; events?: WireMeeting[] }[];
};
type WireMeeting = WireBusy & { title?: string };

function spans(items: WireBusy[] | undefined): ScheduleInterval[] | null {
  if (!Array.isArray(items)) return null;
  const read: ScheduleInterval[] = [];
  for (const item of items) {
    const start = typeof item?.start_at === "string" ? Date.parse(item.start_at) : NaN, end = typeof item?.end_at === "string" ? Date.parse(item.end_at) : NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
    read.push({ start, end });
  }
  return read;
}

/** The names behind busy time. They only label it, so one that does not read well is dropped, never an error. */
function namedMeetings(items: WireMeeting[] | undefined): NamedMeeting[] {
  return (Array.isArray(items) ? items : []).flatMap(item => {
    const [span] = spans([item]) ?? [];
    const title = typeof item?.title === "string" ? item.title.trim().slice(0, 200) : "";
    return span ? [{ ...span, title: title || "Busy" }] : [];
  });
}

/**
 * One local day for proposing a new time: the owner's own busy time across every connected account
 * and the other people's, with the names of those meetings where the owner's own accounts may see
 * them. An older agent sends no names. It carries no place, guest or address of anyone's
 * calendar. A person who could not be read is `unknown` with a hint, never free; an owner's account
 * that could not be read is named. A malformed answer is an error, never an empty day.
 */
export async function readInvitationDayView(params: ReadAuth & InvitationWindow & {
  event: CalendarInvitation; timeZone: string; custody: "private" | "shared"; accountId?: string; expectedAccountEmail?: string | null; date: string;
}): Promise<InvitationDayView> {
  const { event, date } = params;
  const result = params.custody === "private"
    ? await rememberedInvitation(params, () => privateScheduleRead<DayViewResponse>("calendar/invitations/day-view", { id: event.id, time_zone: params.timeZone, start_at: params.startAt, end_at: params.endAt, date, ...invitationAccountField(params.accountId) }, params))
    : await scheduleRead<DayViewResponse>("invitations/day-view", {
      event_id: event.id, calendar_id: event.calendar_id, time_zone: params.timeZone, date,
      ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}),
      ...(params.expectedAccountEmail ? { expected_account_email: params.expectedAccountEmail } : {}),
    }, params);
  const you = spans(result?.you?.busy);
  if (!result || result.date !== date || !result.you || typeof result.you.complete !== "boolean" || !you || !Array.isArray(result.people)) throw invalid("This day could not be checked.");
  const original = result.you.original ? spans([result.you.original])?.[0] ?? null : null;
  const people: InvitationDayColumn[] = [];
  for (const person of result.people) {
    const busy = person?.status === "known" ? spans(person.busy) : [];
    if (!busy || typeof person?.key !== "string" || typeof person.label !== "string") throw invalid("This day could not be checked.");
    people.push({
      key: person.key, label: person.label, organizer: person.organizer === true, state: person.status === "known" ? "known" : "unknown",
      reason: person.reason === "not_shared" || person.reason === "unavailable" ? person.reason : person.status === "known" ? null : "unavailable", busy,
      ...(person.status === "known" ? { events: namedMeetings(person.events) } : {}),
    });
  }
  // Only a bare domain is ever shown; anything else is dropped rather than put in front of the owner.
  const domain = typeof result.workspace_domain === "string" && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(result.workspace_domain) ? result.workspace_domain.toLowerCase() : null;
  return { date, you: { complete: result.you.complete, accounts: accountsRead(result.you.accounts), busy: you, events: namedMeetings(result.you.events) }, people, original, workspaceDomain: domain };
}

/**
 * The times on one local day that fit the invitation's full length on every connected calendar. It
 * is answered by the same decision door as the card's check, for the day asked, so it does not
 * depend on whether the original request is free. A day that could not be fully read comes back
 * `complete: false`; the board never turns that into "no openings".
 */
export async function readInvitationOpenings(params: ReadAuth & InvitationWindow & {
  event: CalendarInvitation; timeZone: string; custody: "private" | "shared"; accountId?: string; expectedAccountEmail?: string | null; date: string;
}): Promise<InvitationDayOpenings> {
  const { event, date } = params;
  const result = params.custody === "private"
    ? await rememberedInvitation(params, () => privateScheduleRead<DecisionResponse>("calendar/invitations/decision", { id: event.id, time_zone: params.timeZone, start_at: params.startAt, end_at: params.endAt, opening_date: date, ...invitationAccountField(params.accountId) }, params))
    : await scheduleRead<DecisionResponse>("invitations/decision", {
      event_id: event.id, calendar_id: event.calendar_id, time_zone: params.timeZone, opening_date: date,
      ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}),
      ...(params.expectedAccountEmail ? { expected_account_email: params.expectedAccountEmail } : {}),
    }, params);
  const availability = result?.availability;
  // An answer that does not name this day was not computed for it (an older server): never read it as "none".
  if (!availability || availability.openings_date !== date || typeof availability.openings_complete !== "boolean" || !Array.isArray(availability.suggested_openings)
    || availability.suggested_openings.some(opening => typeof opening?.start_at !== "string" || typeof opening?.end_at !== "string")) {
    throw invalid("Availability for this day could not be checked.");
  }
  return {
    date, complete: availability.openings_complete, limited: availability.openings_limited === true,
    openings: availability.suggested_openings.map(opening => ({ start_at: opening.start_at, end_at: opening.end_at })),
    accounts: accountsRead(availability.openings_accounts),
  };
}

/** The whole requested interval, read on every connected calendar. Unreadable is never free. */
export async function readInvitationCheck(params: ReadAuth & InvitationWindow & {
  event: CalendarInvitation; timeZone: string; custody: "private" | "shared"; accountId?: string; expectedAccountEmail?: string | null;
}): Promise<InvitationCheck> {
  const { event } = params;
  const result = params.custody === "private"
    ? await rememberedInvitation(params, () => privateScheduleRead<DecisionResponse>("calendar/invitations/decision", { id: event.id, time_zone: params.timeZone, start_at: params.startAt, end_at: params.endAt, ...invitationAccountField(params.accountId) }, params))
    : await scheduleRead<DecisionResponse>("invitations/decision", {
      event_id: event.id, calendar_id: event.calendar_id, time_zone: params.timeZone,
      ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}),
      ...(params.expectedAccountEmail ? { expected_account_email: params.expectedAccountEmail } : {}),
    }, params);
  const availability = result?.availability;
  if (!result || !availability || !["free", "busy", "unknown"].includes(availability.state) || !Array.isArray(result.conflicts) || !Array.isArray(availability.accounts) || !Array.isArray(availability.suggested_openings)) {
    throw invalid("This time could not be checked.");
  }
  const clashes: InvitationClash[] = result.conflicts.map(clash => ({
    title: clash.title || "Busy", start: clash.start ?? null, end: clash.end ?? null, accountEmail: clash.account_email ?? null,
  }));
  const name = (calendar: { name: string }) => calendar.name || "Calendar";
  return {
    state: availability.state, complete: availability.complete === true, clashes,
    calendars: availability.accounts.flatMap(account => account.calendars.map(calendar => ({ name: name(calendar), email: account.account_email }))),
    unchecked: availability.accounts.flatMap(account => account.unchecked_calendars.map(calendar => ({ name: name(calendar), email: account.account_email }))),
    uncheckedNames: uncheckedAccountNames(availability.accounts),
    openings: availability.suggested_openings,
  };
}

/**
 * Open offers of an invitation's time, kept private on the owner's calendar until the organizer
 * answers. The hub reads its ledger; a private agent reads its own marked Calendar events. Either
 * way, holds that are over are removed first.
 */
export async function readInvitationHolds(params: ReadAuth & { accountId?: string }): Promise<{ open: Map<string, InvitationHold>; /** False while an operator has switched new holds off. */ offersEnabled: boolean }> {
  const holds = await readHoldList(params);
  const open = new Map<string, InvitationHold>();
  for (const hold of holds.holds) {
    if (hold.state !== "active" || !hold.invitation) continue;
    // A private agent names an invitation by its digest alone; the hub by calendar and event.
    const key = hold.invitation.id ? invitationKey(PRIVATE_CALENDAR_ID, hold.invitation.id) : invitationKey(hold.invitation.calendar_id ?? "", hold.invitation.event_id ?? "");
    open.set(key, { holdId: hold.hold_id, startAt: hold.start_at, endAt: hold.end_at, expiresAt: hold.expires_at });
  }
  return { open, offersEnabled: holds.enabled !== false };
}

async function readHoldList(params: ReadAuth & { accountId?: string }): Promise<{ holds: CalendarHold[]; hold_hours: number; enabled?: boolean }> {
  if (!(await sessionUsesPrivateConnectorCustody())) return GoogleCalendarService.holds(params);
  const response = await ApiService.ownerPodRequest("actions/calendar/holds", {
    method: "POST", cache: "no-store", signal: params.signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(invitationAccountField(params.accountId)),
  }, false, undefined, undefined, params.isEffectCurrent);
  if (!response.ok) throw await calendarError(response, "Holds could not be checked.");
  const result = await response.json() as { holds?: CalendarHold[]; hold_hours?: number; enabled?: boolean };
  if (!result || !Array.isArray(result.holds) || result.holds.some(hold => typeof hold?.state !== "string")) throw invalid("Holds could not be checked.");
  return { holds: result.holds, hold_hours: Number(result.hold_hours) || 24, enabled: result.enabled };
}

export function invitationKey(calendarId: string, eventId: string): string {
  return `${calendarId}:${eventId}`;
}
