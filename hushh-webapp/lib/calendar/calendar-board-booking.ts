import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { ApiService } from "@/lib/services/api-service";
import { calendarError, GoogleCalendarError, scheduleRequest } from "@/lib/services/google-calendar-transport";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

export type CalendarExecution = {
  action: "create" | "reschedule" | "cancel";
  gmail_reply?: { status: "sent" | "not_sent" | "outcome_unknown"; message_id?: string };
  /** Server-settled dispatch state from the Core Capability Contract. */
  dispatch_state?: "held" | "sent" | "unknown" | "not_attempted";
  /** Server-settled card affordances computed from the Core Capability Contract. */
  affordances?: {
    allow_undo?: boolean;
    rendered_actions?: string[];
  };
  /** The way back, prepared by the server. Read it with `readCalendarUndo`. */
  guests_notified?: boolean;
  undo?: unknown;
  event: {
    id?: string | null;
    /** A private agent's keyed name for the created event, matching the one its later day reads carry. */
    event_ref?: string | null;
    title?: string | null;
    start?: { dateTime?: string; date?: string } | null;
    end?: { dateTime?: string; date?: string } | null;
    status?: string | null;
    conference_url?: string | null;
    conference_status?: string | null;
    attendees?: Array<{ email?: string | null; self?: boolean | null }> | null;
    attendees_omitted?: boolean | null;
    is_organizer?: boolean | null;
  };
};

export type CalendarBoardBookingInput = {
  vaultOwnerToken: string;
  userId: string;
  accountId: string;
  checkedAccountIds: string[];
  selectedDate: string;
  title: string;
  startAt: string;
  endAt: string;
  timeZone: string;
  attendees: string[];
  description: string;
  meetingType: "google_meet" | "external_link" | "in_person" | "phone";
  reviewFirst?: boolean;
  change?: { kind: "reschedule" | "cancel"; id: string; calendarId: string; date: string };
  /** The fields an edit changed besides the time. Anything left out stays as it is in Google. */
  edits?: { title?: string; description?: string; location?: string; add_attendees?: string[]; remove_attendees?: string[] };
  /** The time is unchanged: send only the edited fields, so an existing overlap never blocks a new title. */
  keepTime?: boolean;
  cancelReason?: string;
  meetingLink: string;
  location: string;
  /** Asked in the same step that sends the request. False means nothing is sent. */
  isEffectCurrent?: () => boolean;
};

export type CalendarBoardBookingReview = {
  proposal_id: string;
  expires_at: string;
  confirmation_required: true;
  review_contract?: 1;
  alternatives?: { start_at: string; end_at: string }[];
  plan: {
    account_id: string;
    title: string;
    start_at: string;
    end_at: string;
    time_zone: string;
    attendees: string[];
    description: string;
    location: string;
    meeting_type: CalendarBoardBookingInput["meetingType"];
    meeting_link: string;
    board_accounts: { account_id: string; account_email: string; binding: string[]; calendar_ids: string[] }[];
    review_contract?: 1 | 2;
    alternatives?: { start_at: string; end_at: string }[];
    /** Left out of a shared review that changes words only, since no time is being claimed. */
    board_conflicts?: { title?: string; account_id: string; account_email: string; start_at: string; end_at: string }[];
  };
};

/** What the owner reads when only a newer agent can do this. The window offers Agent updates beside it. */
export const AGENT_UPDATE_NEEDED = "Your private agent needs an update before it can do this. Nothing was changed.";

/** An agent names its refusal in `code`. The owner reads what it means and what to do next. */
async function privateRefusal(response: Response, needsUpdate: boolean): Promise<GoogleCalendarError> {
  if (response.status === 429) return calendarError(response, "");
  const body = await response.json().catch(() => null) as { detail?: { code?: unknown } | string } | null;
  const code = typeof body?.detail === "object" && typeof body.detail?.code === "string" ? body.detail.code : null;
  if (needsUpdate && (code === "CALENDAR_PROPOSAL_INVALID" || response.status === 404 && !code))
    return new GoogleCalendarError(AGENT_UPDATE_NEEDED, "calendar_agent_update_required", response.status);
  const message = code === "CALENDAR_PROPOSAL_INVALID" ? "Check the title, time and guests, then try again. Nothing was changed."
    : code === "CALENDAR_EVENT_NOT_FOUND" ? "This meeting is no longer on your calendar. Refresh Calendar."
    : code === "CALENDAR_EVENT_NOT_MANAGEABLE" ? "Only the organizer can change this meeting."
    : response.status === 401 || response.status === 403 ? "Reconnect this Google account, then try again. Nothing was changed."
    : response.status === 409 ? "Your calendar changed. Refresh it and try again. Nothing was changed."
    : "Couldn’t reach Google Calendar. Nothing was changed. Try again.";
  return new GoogleCalendarError(message, code, response.status);
}

/**
 * A private owner's agent prepares the same reviewed create on its own Google login. The reply is
 * shaped like the shared review, so one dialog confirms either: a live overlap is a board conflict.
 */
async function reviewPrivateBooking(params: CalendarBoardBookingInput): Promise<CalendarBoardBookingReview> {
  const change = params.change;
  const modern = change || params.reviewFirst || params.checkedAccountIds.length > 1 || params.accountId !== "default";
  const owner = snapshotValidatedAuthSessionOwner();
  const sameOwner = () => (owner ? isValidatedAuthSessionOwnerCurrent(owner) : snapshotValidatedAuthSessionOwner() === null)
    && (params.isEffectCurrent?.() ?? true);
  const prepare = (named: boolean, meetingType: string = params.meetingType) => ApiService.ownerPodRequest("actions/calendar/proposals", {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...(named ? { action: change?.kind ?? "create", account_id: params.accountId } : {}),
      time_zone: params.timeZone,
      ...(change ? {
        event_ref: change.id, event_date: change.date,
        ...(change.kind === "cancel" ? { cancel_reason: params.cancelReason }
          : { ...(params.keepTime ? {} : { start_at: params.startAt, end_at: params.endAt }), ...params.edits }),
      } : {
        title: params.title, start_at: params.startAt, end_at: params.endAt, attendees: params.attendees,
        description: params.description, meeting_type: meetingType, meeting_link: params.meetingLink, location: params.location,
      }),
    }),
  }, false, undefined, undefined, sameOwner);
  let response = await prepare(Boolean(modern));
  // An older agent refuses a request that names the action and the account. For a new meeting on the only
  // connected calendar it needs neither, so the same meeting is prepared the way that agent knows. Preparing
  // writes nothing. With more than one calendar an older agent cannot check the others, so it is not asked to.
  if (response.status === 422 && modern && !change && params.accountId === "default" && params.checkedAccountIds.length === 1)
    // It has no phone meetings either: the number is saved as the place, which is what Google stores for both.
    response = await prepare(false, params.meetingType === "phone" ? "in_person" : params.meetingType);
  if (!response.ok) {
    const guests = [params.attendees, params.edits?.add_attendees ?? [], params.edits?.remove_attendees ?? []];
    throw await privateRefusal(response, Boolean(change || params.checkedAccountIds.length > 1) && guests.every(list => list.length <= 50));
  }
  const value = await response.json() as { proposal_id?: string; expires_at?: string; review_contract?: 1; plan?: Record<string, unknown>; overlaps?: CalendarBoardBookingReview["plan"]["board_conflicts"]; alternatives?: CalendarBoardBookingReview["alternatives"] };
  const plan = value.plan;
  if (!/^gcal_[A-Za-z0-9_-]{16,64}$/.test(String(value.proposal_id)) || !plan || plan.account_id !== params.accountId || typeof value.expires_at !== "string" || !Array.isArray(value.overlaps))
    throw new Error("Couldn’t check this meeting. Nothing was changed. Try again.");
  return {
    proposal_id: value.proposal_id!, expires_at: value.expires_at, confirmation_required: true, review_contract: value.review_contract, alternatives: value.alternatives,
    plan: {
      account_id: params.accountId, title: String(plan.title), start_at: String(plan.start_at), end_at: String(plan.end_at), time_zone: String(plan.time_zone),
      attendees: Array.isArray(plan.attendees) ? plan.attendees.map(String) : [], description: String(plan.description ?? ""), location: String(plan.location ?? ""),
      meeting_type: params.meetingType, meeting_link: params.meetingLink, board_accounts: [],
      board_conflicts: value.overlaps.map(item => ({ ...item, account_id: item.account_id ?? params.accountId, account_email: item.account_email ?? "your calendar" })),
    },
  };
}

export async function reviewBoardBooking(params: CalendarBoardBookingInput): Promise<CalendarBoardBookingReview> {
    if (await sessionUsesPrivateConnectorCustody()) return reviewPrivateBooking(params);
    return scheduleRequest<CalendarBoardBookingReview>("proposals", params.vaultOwnerToken, boardBookingPayload(params));
}

export function boardBookingPayload(params: Omit<CalendarBoardBookingInput, "vaultOwnerToken">) {
    const change = params.change;
    if (change) {
      return {
        user_id: params.userId, account_id: params.accountId, action: change.kind,
        event_id: change.id, calendar_id: change.calendarId, time_zone: params.timeZone, send_updates: true,
        ...(change.kind === "cancel" ? { cancel_reason: params.cancelReason } : params.keepTime ? { ...params.edits } : {
          booking_source: "board", named_conflicts: true, checked_account_ids: params.checkedAccountIds,
          selected_date: params.selectedDate, start_at: params.startAt, end_at: params.endAt, ...params.edits,
        }),
      };
    }
    return {
      user_id: params.userId,
      action: "create",
      account_id: params.accountId,
      booking_source: "board",
      ...(params.reviewFirst ? { named_conflicts: true } : {}),
      checked_account_ids: params.checkedAccountIds,
      selected_date: params.selectedDate,
      title: params.title,
      start_at: params.startAt,
      end_at: params.endAt,
      time_zone: params.timeZone,
      attendees: params.attendees,
      description: params.description,
      meeting_type: params.meetingType,
      meeting_link: params.meetingLink,
      location: params.location,
      send_updates: params.attendees.length > 0,
    };
}
