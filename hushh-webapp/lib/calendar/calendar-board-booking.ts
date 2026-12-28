import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { ApiService } from "@/lib/services/api-service";
import { calendarError, scheduleRequest } from "@/lib/services/google-calendar-transport";

export type CalendarExecution = {
  action: "create" | "reschedule" | "cancel";
  gmail_reply?: { status: "sent" | "not_sent" | "outcome_unknown"; message_id?: string };
  /** The way back, prepared by the server. Read it with `readCalendarUndo`. */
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

/**
 * A private owner's agent prepares the same reviewed create on its own Google login. The reply is
 * shaped like the shared review, so one dialog confirms either: a live overlap is a board conflict.
 */
async function reviewPrivateBooking(params: CalendarBoardBookingInput): Promise<CalendarBoardBookingReview> {
  const change = params.change;
  const modern = change || params.reviewFirst || params.checkedAccountIds.length > 1 || params.accountId !== "default";
  const response = await ApiService.ownerPodRequest("actions/calendar/proposals", {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...(modern ? { action: change?.kind ?? "create", account_id: params.accountId } : {}),
      time_zone: params.timeZone,
      ...(change ? {
        event_ref: change.id, event_date: change.date,
        ...(change.kind === "cancel" ? { cancel_reason: params.cancelReason }
          : { ...(params.keepTime ? {} : { start_at: params.startAt, end_at: params.endAt }), ...params.edits }),
      } : {
        title: params.title, start_at: params.startAt, end_at: params.endAt, attendees: params.attendees,
        description: params.description, meeting_type: params.meetingType, meeting_link: params.meetingLink, location: params.location,
      }),
    }),
  });
  if (!response.ok) throw await calendarError(response, "Your private agent could not prepare this booking.");
  const value = await response.json() as { proposal_id?: string; expires_at?: string; review_contract?: 1; plan?: Record<string, unknown>; overlaps?: CalendarBoardBookingReview["plan"]["board_conflicts"]; alternatives?: CalendarBoardBookingReview["alternatives"] };
  const plan = value.plan;
  if (!/^gcal_[A-Za-z0-9_-]{16,64}$/.test(String(value.proposal_id)) || !plan || plan.account_id !== params.accountId || typeof value.expires_at !== "string" || !Array.isArray(value.overlaps))
    throw new Error("Your private agent returned an incomplete booking review.");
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
