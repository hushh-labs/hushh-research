import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { ApiService } from "@/lib/services/api-service";
import { GoogleCalendarError, calendarError, scheduleRequest } from "@/lib/services/google-calendar-transport";

export type CalendarExecution = {
  action: "create" | "reschedule" | "cancel";
  gmail_reply?: { status: "sent" | "not_sent" | "outcome_unknown"; message_id?: string };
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
  meetingType: "google_meet" | "external_link" | "in_person";
  meetingLink: string;
  location: string;
};

export type CalendarBoardBookingReview = {
  proposal_id: string;
  expires_at: string;
  confirmation_required: true;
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
    board_conflicts: { account_id: string; account_email: string; start_at: string; end_at: string }[];
  };
};

/**
 * A private owner's agent prepares the same reviewed create on its own Google login. The reply is
 * shaped like the shared review, so one dialog confirms either: a live overlap is a board conflict.
 */
async function reviewPrivateBooking(params: CalendarBoardBookingInput): Promise<CalendarBoardBookingReview> {
  if (params.accountId !== "default" || params.checkedAccountIds.length !== 1 || params.checkedAccountIds[0] !== "default")
    throw new GoogleCalendarError("Only the default Calendar account can be reviewed here.", "calendar_account_unavailable", 422);
  const response = await ApiService.ownerPodRequest("actions/calendar/proposals", {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: params.title, start_at: params.startAt, end_at: params.endAt, time_zone: params.timeZone,
      attendees: params.attendees, description: params.description, meeting_type: params.meetingType,
      meeting_link: params.meetingLink, location: params.location,
    }),
  });
  if (!response.ok) throw await calendarError(response, "Your private agent could not prepare this booking.");
  const value = await response.json() as { proposal_id?: string; expires_at?: string; plan?: Record<string, unknown>; overlaps?: { start_at: string }[] };
  const plan = value.plan;
  if (!/^gcal_[A-Za-z0-9_-]{16,64}$/.test(String(value.proposal_id)) || !plan || plan.account_id !== params.accountId || typeof value.expires_at !== "string" || !Array.isArray(value.overlaps))
    throw new Error("Your private agent returned an incomplete booking review.");
  return {
    proposal_id: value.proposal_id!, expires_at: value.expires_at, confirmation_required: true,
    plan: {
      account_id: params.accountId, title: String(plan.title), start_at: String(plan.start_at), end_at: String(plan.end_at), time_zone: String(plan.time_zone),
      attendees: Array.isArray(plan.attendees) ? plan.attendees.map(String) : [], description: String(plan.description ?? ""), location: String(plan.location ?? ""),
      meeting_type: params.meetingType, meeting_link: params.meetingLink, board_accounts: [],
      board_conflicts: value.overlaps.map(overlap => ({ account_id: params.accountId, account_email: "your calendar", start_at: overlap.start_at, end_at: overlap.start_at })),
    },
  };
}

export async function reviewBoardBooking(params: CalendarBoardBookingInput): Promise<CalendarBoardBookingReview> {
    if (await sessionUsesPrivateConnectorCustody()) return reviewPrivateBooking(params);
    return scheduleRequest<CalendarBoardBookingReview>("proposals", params.vaultOwnerToken, boardBookingPayload(params));
}

export function boardBookingPayload(params: Omit<CalendarBoardBookingInput, "vaultOwnerToken">) {
    return {
      user_id: params.userId,
      action: "create",
      account_id: params.accountId,
      booking_source: "board",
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
