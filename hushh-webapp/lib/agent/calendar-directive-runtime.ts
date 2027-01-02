import { calendarProposalReviewError } from "@/lib/agent/calendar-proposal-review";
import { readCalendarUndo, type CalendarUndo } from "@/lib/agent/calendar-undo";
import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import type { CalendarExecution } from "@/lib/calendar/calendar-board-booking";
import type {
  DelegateResult,
  SpecialistDirective,
} from "@/lib/agent/specialist-directive-runtime";
import { GoogleCalendarService } from "@/lib/services/google-calendar-service";
import {
  CALENDAR_WRITE_FAILURE_BY_REASON as WRITE_FAILURE_BY_REASON,
  GoogleCalendarError,
} from "@/lib/services/google-calendar-transport";
import { readPrivateCalendarReplyStatus } from "@/lib/services/private-google-connections";
import {
  calendarTodoInput,
  createTodo,
} from "@/lib/services/todo-list-pkm-service";

function gmailReplyDetail(status?: string): string {
  if (status === "sent") return " The threaded Gmail reply was sent.";
  if (status === "not_sent") return " The Gmail reply was not sent.";
  return " Gmail delivery could not be confirmed. Check the thread before sending another reply.";
}

export const CALENDAR_PENDING_TEXT: Readonly<Record<string, string>> = {
  create: "Scheduling",
  reschedule: "Updating",
  cancel: "Cancelling",
};

/**
 * The plain cause shown when "Add to Calendar" fails (R207-12). Reason codes
 * and HTTP statuses choose the sentence and are never shown themselves.
 */
export function calendarFailureText(error: unknown): string {
  if (error instanceof GoogleCalendarError) {
    const known = error.reasonCode ? WRITE_FAILURE_BY_REASON[error.reasonCode] : undefined;
    if (known) return known;
    if (error.status === 401) return WRITE_FAILURE_BY_REASON.calendar_reauthorization_required!;
    if (error.status === 403) return WRITE_FAILURE_BY_REASON.calendar_permission_required!;
    if (error.status === 404) return WRITE_FAILURE_BY_REASON.calendar_not_found!;
    if (error.status === 409) return "Your Calendar changed after this review, so nothing was added. Ask One to prepare the meeting again.";
    if (error.status === 429) return WRITE_FAILURE_BY_REASON.calendar_rate_limited!;
    if (error.status === 422) return WRITE_FAILURE_BY_REASON.calendar_invalid_request!;
    // A server or provider failure on a write may still have landed.
    return WRITE_FAILURE_BY_REASON.calendar_mutation_unconfirmed!;
  }
  if (error instanceof TypeError) {
    return "The connection dropped before Google Calendar answered. Check Calendar before trying again.";
  }
  // The private agent's own refusals travel as codes (POD_OWNER_CHANGED), never as sentences.
  if (error instanceof Error && /^[A-Z0-9]+(?:_[A-Z0-9]+)+(?::\S*)?$/.test(error.message.trim())) {
    return "Your agent didn’t confirm the change. Check Calendar before trying again.";
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return "The Calendar change could not be completed.";
}

function guestDispatchConfirmed(result: CalendarExecution): boolean {
  return result.dispatch_state === undefined
    ? result.guests_notified === true
    : result.dispatch_state === "sent";
}

function isUndoAllowedForExecution(result: CalendarExecution, undo: CalendarUndo | null): boolean {
  if (!undo) return false;
  // Once external guest mail leaves (or guest presence is unknown), Undo is never offered.
  if (undo.tellsGuests) return false;
  if (result.affordances?.allow_undo === false) return false;
  if (
    guestDispatchConfirmed(result) ||
    result.dispatch_state === "unknown" ||
    result.dispatch_state === "not_attempted"
  ) {
    return false;
  }
  const event = result.event;
  if (event?.attendees_omitted === true) return false;
  if (Array.isArray(event?.attendees) && event.attendees.some((attendee) => attendee && attendee.self !== true)) {
    return false;
  }
  if (result.action !== "cancel" && event?.is_organizer === false) return false;
  return true;
}

/**
 * Execute the exact, server-persisted Calendar proposal shown in the chat card.
 *
 * Calendar remains the event source of truth. Once it confirms a new booking,
 * this client-side seam mirrors its safe presentation fields into the owner's
 * encrypted To-do domain. The private key is never sent to Calendar or the
 * backend, and a To-do write failure cannot make an already-booked event fail.
 */
export async function runCalendarDirective(
  directive: SpecialistDirective,
  vaultOwnerToken: string,
  userId: string,
  vaultKey?: string | null,
): Promise<DelegateResult> {
  const payload = directive.payload as Record<string, unknown>;
  const proposalId = String(payload.proposalId ?? "");
  const reviewError = calendarProposalReviewError(payload);
  if (reviewError) throw new Error(reviewError);

  const linkedReply = payload.gmailReply != null;
  const result = await GoogleCalendarService.executeProposal({
    vaultOwnerToken, userId, proposalId, accountId: String(payload.accountId),
    ...(payload.reviewContract === 1 ? { reviewContract: 1 as const } : {}),
  })
    .catch(async (error: unknown): Promise<CalendarExecution> => {
      if (!linkedReply) throw error;
      const receipt = await readPrivateCalendarReplyStatus(proposalId).catch(() => null);
      if (receipt?.calendar === "created") {
        return { action: "create" as const, event: {}, gmail_reply: { status: receipt.gmail } };
      }
      if (receipt?.calendar === "prepared" || receipt?.calendar === "expired") throw error;
      throw new Error(`The Calendar outcome could not be confirmed. Check Calendar before scheduling again.${gmailReplyDetail(receipt?.gmail)}`);
    });

  notifyCalendarChanged(userId);

  const { conference_status: status, conference_url: url } = result.event;
  const hasMeetLink =
    (status == null || status === "success") &&
    typeof url === "string" &&
    /^https:\/\/meet\.google\.com(?::443)?\/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[A-Za-z0-9_-]+)\/?(?:[?#][^\s]*)?$/.test(url);
  let addedToTodoList = false;
  if (result.action === "create" && vaultKey) {
    const todo = calendarTodoInput(
      hasMeetLink ? result.event : { ...result.event, conference_url: null, conferenceUrl: null },
    );
    if (todo) {
      try {
        const saved = await createTodo(todo, {
          userId,
          vaultKey,
          vaultOwnerToken,
        });
        addedToTodoList = saved.result.success;
      } catch {
        // The booking already succeeded. The Calendar projection still shows it
        // on the list after refresh, so never report the booking as failed.
      }
    }
  }

  const eventTitle = result.event.title || "the event";
  const guestsNotified = guestDispatchConfirmed(result);
  const replyDetail = (guestsNotified ? " Guests notified." : "")
    + (linkedReply ? gmailReplyDetail(result.gmail_reply?.status) : "");
  const bookingDetail =
    result.action === "cancel"
      ? payload.title ? `Cancelled ${String(payload.title)}.` : "The event was cancelled."
      : result.action === "create"
        ? result.event.conference_status === "failure"
          ? `Scheduled ${eventTitle}, but Google Meet could not be added. Check Calendar permissions before trying again.`
          : hasMeetLink
            ? `Scheduled ${eventTitle} with a Google Meet link. It is ready in the Calendar invite.`
            : `Scheduled ${eventTitle}.`
        : payload.metadataOnly === true ? `Updated ${eventTitle}.` : `Rescheduled ${eventTitle}.`;

  const rawCalendarUndo = readCalendarUndo(result.undo, {
    accountId: String(payload.accountId),
    title: String(payload.title || result.event.title || "the event"),
  });
  const calendarUndo = isUndoAllowedForExecution(result, rawCalendarUndo) ? rawCalendarUndo : null;

  return {
    ...(calendarUndo ? { calendarUndo } : {}),
    ...(guestsNotified && result.action !== "cancel" ? { guestChange: true } : {}),
    delegate_agent_id: "agent_calendar",
    kind: "action",
    id: proposalId,
    type: `calendar.${result.action}`,
    status: "completed",
    detail:
      result.action === "create" && addedToTodoList
        ? `${bookingDetail}${replyDetail} It is also in your To-do list.`
        : `${bookingDetail}${replyDetail}`,
  };
}
