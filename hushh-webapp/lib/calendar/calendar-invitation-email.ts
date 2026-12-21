import { CalendarFollowupsService, type FollowupRequest } from "@/lib/services/calendar-followups-service";
import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";

/**
 * Meetings an email suggests, found by the account's own Mail follow-ups and shown beside the
 * invitations, never mixed into them. Reading is free of side effects and asks for nothing: when
 * Mail follow-ups are not on for the account the row is simply not there. Adding one to the
 * Schedule goes through the existing reviewed booking, which checks every connected calendar.
 *
 * A private agent has no source for these yet: its Mail follow-ups track the owner's own promises,
 * and reading mail for meeting suggestions there is a separate, reviewed capability.
 */

export type EmailMeeting = {
  key: string; request: FollowupRequest; subject: string; sender: string;
  /** The suggested start, as an instant. */
  startAt: string; timeZone: string;
  /** Null when the email did not say how long. The owner chooses before it is booked. */
  durationMinutes: number | null;
};

const CLOSED = ["done", "dismissed", "cancelled", "source_unavailable"];
const MAX_CONVERSATIONS = 6;

/** True only for a meeting an email proposed, with a clear future start and nothing already on the Calendar. */
export function isFindable(request: FollowupRequest, now: number): boolean {
  if (request.meeting_state !== "proposed" || CLOSED.includes(request.state)) return false;
  if (request.booking_state === "booked" || request.linked_event) return false;
  if (!request.proposed_at || request.ambiguities.some(item => item === "time" || item === "date" || item === "time_zone")) return false;
  const start = Date.parse(request.proposed_at);
  return Number.isFinite(start) && start > now;
}

export async function readEmailMeetings(params: { userId: string; accountId: string; idToken: string; zone: string; now: number; signal?: AbortSignal; onMissingMail?: () => void }): Promise<EmailMeeting[]> {
  if (await sessionUsesPrivateConnectorCustody()) return [];
  const status = await CalendarFollowupsService.status(params.userId, params.accountId, params.idToken, params.signal);
  // Follow-ups are an opt-in of the account. Off is not an error and not a request.
  if (!status.mail_connected) { params.onMissingMail?.(); return []; }
  if (!status.monitoring_enabled) return [];
  const list = await CalendarFollowupsService.list(params.userId, params.accountId, params.idToken, params.signal, 0, "upcoming");
  const candidates = list.conversations.filter(conversation => conversation.preview_requests.some(request => request.meeting_state === "proposed" && !CLOSED.includes(request.state))).slice(0, MAX_CONVERSATIONS);
  const found: EmailMeeting[] = [];
  for (const conversation of candidates) {
    const detail = await CalendarFollowupsService.detail(params.userId, params.accountId, conversation.id, params.idToken, params.signal);
    for (const request of detail.requests) {
      if (!isFindable(request, params.now)) continue;
      const lengthKnown = !request.ambiguities.includes("duration");
      found.push({
        key: request.id, request, subject: detail.subject, sender: detail.sender, startAt: request.proposed_at!, timeZone: request.time_zone || params.zone,
        durationMinutes: lengthKnown ? 30 : null,
      });
    }
  }
  return found.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
}

/** Not a meeting to add: the owner dismisses it. It stays dismissed and does not come back. */
export async function dismissEmailMeeting(params: { userId: string; accountId: string; idToken: string; meeting: EmailMeeting }): Promise<void> {
  await CalendarFollowupsService.change(params.userId, params.accountId, params.meeting.request, "dismiss", null, params.idToken);
}

/** The instants a reviewed booking needs, from the email's start and the length the owner confirmed. */
export function bookingWindow(meeting: EmailMeeting, minutes: number): { startAt: string; endAt: string; timeZone: string } {
  const start = Date.parse(meeting.startAt);
  return { startAt: new Date(start).toISOString(), endAt: new Date(start + minutes * 60_000).toISOString(), timeZone: meeting.timeZone };
}

/** "Maya Desai <maya@example.test>" is shown as "Maya Desai"; a bare address stays an address. */
export function senderName(sender: string): string {
  const named = sender.replace(/<[^>]*>/g, "").replace(/["']/g, "").trim();
  return named || sender.trim();
}
