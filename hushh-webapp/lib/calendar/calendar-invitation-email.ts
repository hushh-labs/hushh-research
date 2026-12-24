import { readMonitor } from "./calendar-followup-sync";
import { CalendarFollowupsService, type FollowupRequest } from "@/lib/services/calendar-followups-service";
import { sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";

/**
 * Meetings an email suggests, found by the account's own Mail follow-ups and shown beside the
 * invitations, never mixed into them. Reading is free of side effects and asks for nothing: when
 * Mail follow-ups are not on for the account the row is simply not there. Adding one to the
 * Schedule goes through the existing reviewed booking, which checks every connected calendar.
 *
 * Private accounts reuse verified Mail overview items in the board. They never use this hub reader.
 */

export type EmailProposal = {
  key: string; request: FollowupRequest; subject: string; sender: string;
  /** The suggested start, as an instant. */
  startAt: string | null; timeZone: string;
  /** Null when the email did not say how long. The owner chooses before it is booked. */
  durationMinutes: number | null;
};

export type EmailMeeting = EmailProposal & { startAt: string };

const CLOSED = ["done", "dismissed", "cancelled", "source_unavailable"];
const PARALLEL_DETAILS = 3;

function openProposal(request: FollowupRequest) {
  return request.meeting_state === "proposed" && !CLOSED.includes(request.state)
    && (!request.bucket || request.bucket === "upcoming")
    && (request.state !== "snoozed" || request.bucket === "upcoming")
    && request.booking_state !== "booked" && !request.linked_event;
}

/** True only for a meeting an email proposed, with a clear future start and nothing already on the Calendar. */
export function isFindable(request: FollowupRequest, now: number): boolean {
  if (!openProposal(request)) return false;
  if (!request.proposed_at || request.ambiguities.some(item => item === "time" || item === "date" || item === "time_zone")) return false;
  const start = Date.parse(request.proposed_at);
  return Number.isFinite(start) && start > now;
}

type ReadOptions = {
  userId: string; accountId: string; idToken: string; zone: string; now: number;
  signal?: AbortSignal; onMissingMail?: () => void; onPartial?: () => void;
};

/** Invitations only has a place for definite times. Schedule can also ask the owner. */
export async function readEmailMeetings(params: ReadOptions): Promise<EmailMeeting[]> {
  return (await readScheduleProposals(params)).filter((row): row is EmailMeeting => row.startAt !== null);
}

export async function readScheduleProposals(params: ReadOptions): Promise<EmailProposal[]> {
  if (await sessionUsesPrivateConnectorCustody()) return [];
  const { userId, accountId, idToken, signal, now, zone } = params;
  const status = await readMonitor(userId, accountId, idToken, signal);
  if (!status.mail_connected) { params.onMissingMail?.(); return []; }
  if (!status.monitoring_enabled) return [];
  if (status.monitor_current === false) { params.onPartial?.(); return []; }
  const found = new Map<string, EmailProposal>();
  let offset: number | null = 0;
  // Bound work on very large inboxes. An overflow in a preview can hide a fourth ask.
  for (let page = 0; page < 3 && offset !== null && !signal?.aborted; page++) {
    const list = await CalendarFollowupsService.list(userId, accountId, idToken, signal, offset, "upcoming");
    offset = list.next_offset ?? null;
    const candidates = list.conversations.filter(conversation =>
      conversation.active_count > conversation.preview_requests.length ||
      conversation.preview_requests.some(request => request.meeting_state === "proposed" && !CLOSED.includes(request.state)));
    for (let i = 0; i < candidates.length && !signal?.aborted; i += PARALLEL_DETAILS) {
      const batch = candidates.slice(i, i + PARALLEL_DETAILS);
      const details = await Promise.allSettled(batch.map(row =>
        CalendarFollowupsService.detail(userId, accountId, row.id, idToken, signal)));
      for (const result of details) {
        if (result.status === "rejected") { params.onPartial?.(); continue; }
        const { requests, subject, sender } = result.value;
        for (const request of requests) {
          if (!openProposal(request)) continue;
          if (request.proposed_at && !(Date.parse(request.proposed_at) > now)) continue;
          found.set(request.id, {
            key: request.id, request, subject, sender,
            startAt: isFindable(request, now) ? request.proposed_at : null,
            timeZone: request.time_zone || zone,
            durationMinutes: request.ambiguities.includes("duration") ? null : 30,
          });
        }
      }
    }
  }
  if (offset !== null) params.onPartial?.();
  return [...found.values()].sort((a, b) => a.startAt && b.startAt
    ? Date.parse(a.startAt) - Date.parse(b.startAt)
    : a.startAt ? 1 : b.startAt ? -1 : b.request.source_internal_date_ms - a.request.source_internal_date_ms);
}

/** Not a meeting to add: the owner dismisses it. It stays dismissed and does not come back. */
export async function dismissEmailMeeting(params: { userId: string; accountId: string; idToken: string; meeting: EmailProposal }): Promise<void> {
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
