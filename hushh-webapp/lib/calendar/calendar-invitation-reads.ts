import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import {
  GoogleCalendarError, GoogleCalendarService, privateScheduleRead,
  type CalendarHold, type CalendarInvitation, type CalendarInvitationAvailability, type CalendarInvitationsResponse,
} from "@/lib/services/google-calendar-service";
import { ApiService } from "@/lib/services/api-service";
import { calendarError, scheduleRead } from "@/lib/services/google-calendar-transport";
import type { CalendarEventTime } from "@/lib/calendar/calendar-event-types";
import type { InvitationCheck, InvitationClash, InvitationDayOpenings, InvitationHold } from "./calendar-invitation-model";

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

export async function readInvitations(params: ReadAuth & InvitationWindow & { timeZone: string; accountId?: string; accountEmail?: string | null }): Promise<CalendarInvitationsResponse & { custody: "private" | "shared" }> {
  if (!(await sessionUsesPrivateConnectorCustody())) {
    const result = await GoogleCalendarService.invitations({ ...params, startAt: params.startAt, endAt: params.endAt });
    return { ...result, custody: "shared" };
  }
  const result = await privateScheduleRead<PrivateInvitationsResponse>("calendar/invitations", { time_zone: params.timeZone, start_at: params.startAt, end_at: params.endAt }, params);
  if (!result || !Array.isArray(result.events) || !Array.isArray(result.unreadable_calendars)
    || result.events.some(event => typeof event.id !== "string" || !PRIVATE_ID.test(event.id) || !REPLIES.includes(event.response_status) || !Array.isArray(event.conflicts))) {
    throw invalid("Invitations could not be checked.");
  }
  if (params.accountEmail && result.account_email && params.accountEmail.toLowerCase() !== result.account_email.toLowerCase()) {
    throw new GoogleCalendarError("The connected Calendar account changed. Load this invitation again.", "calendar_connection_changed", 409);
  }
  const events: CalendarInvitation[] = result.events.map(event => ({
    ...event, calendar_id: PRIVATE_CALENDAR_ID,
    organizer: event.organizer?.email ? { email: event.organizer.email, ...(event.organizer.display_name ? { displayName: event.organizer.display_name } : {}) } : undefined,
    conflicts: event.conflicts,
  }));
  return { ...result, events, complete: result.unreadable_calendars.length === 0, custody: "private" };
}

type DecisionConflict = { title?: string; start?: CalendarEventTime; end?: CalendarEventTime; account_email?: string | null };
type DecisionResponse = {
  account_email?: string | null; conflicts: DecisionConflict[];
  availability: CalendarInvitationAvailability & { openings_date?: string; openings_complete?: boolean; openings_limited?: boolean };
};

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
    ? await privateScheduleRead<DecisionResponse>("calendar/invitations/decision", { id: event.id, time_zone: params.timeZone, start_at: params.startAt, end_at: params.endAt, opening_date: date }, params)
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
  };
}

/** The whole requested interval, read on every connected calendar. Unreadable is never free. */
export async function readInvitationCheck(params: ReadAuth & InvitationWindow & {
  event: CalendarInvitation; timeZone: string; custody: "private" | "shared"; accountId?: string; expectedAccountEmail?: string | null;
}): Promise<InvitationCheck> {
  const { event } = params;
  const result = params.custody === "private"
    ? await privateScheduleRead<DecisionResponse>("calendar/invitations/decision", { id: event.id, time_zone: params.timeZone, start_at: params.startAt, end_at: params.endAt }, params)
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
    method: "POST", cache: "no-store", signal: params.signal, headers: { "Content-Type": "application/json" }, body: "{}",
  }, false, undefined, undefined, params.isEffectCurrent);
  if (!response.ok) throw await calendarError(response, "Holds could not be checked.");
  const result = await response.json() as { holds?: CalendarHold[]; hold_hours?: number; enabled?: boolean };
  if (!result || !Array.isArray(result.holds) || result.holds.some(hold => typeof hold?.state !== "string")) throw invalid("Holds could not be checked.");
  return { holds: result.holds, hold_hours: Number(result.hold_hours) || 24, enabled: result.enabled };
}

export function invitationKey(calendarId: string, eventId: string): string {
  return `${calendarId}:${eventId}`;
}
