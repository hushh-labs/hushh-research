import { normalizeValidatedCalendarProposalId } from "@/lib/a2ui/intent-registry";
import { serverNow } from "./server-clock";
import { addressReview, type AddressReview } from "./address-review";
import { calendarProposalReviewError } from "./calendar-proposal-review";
import type { SpecialistDirectiveEvent } from "@/lib/services/agent-chat-client";

export type ActiveChatReviews = {
  address?: AddressReview;
  calendar?: SpecialistDirectiveEvent & { sourceAssistantMessageId: string };
};

/** Live owner response only. No queued directives, automatic changes or linked sends. */
export function activeChatReviews(raw: unknown, thread: string): ActiveChatReviews {
  const response = raw as {
    conversation_id?: unknown;
    turn?: { pending?: unknown };
    activeReviews?: { address?: unknown; calendar?: Record<string, unknown>; sourceId?: unknown };
  };
  const reviews = response?.activeReviews;
  if (!reviews || response.conversation_id !== thread || response.turn?.pending !== false) return {};
  const result: ActiveChatReviews = {};
  const address = addressReview(reviews.address);
  // The decoder allows clock drift. An old restore response cannot reopen an expired card.
  if (address && address.expires * 1000 > serverNow()) result.address = address;
  const card = reviews.calendar;
  const source = reviews.sourceId;
  if (card && typeof source === "string" && source && source.length <= 256 &&
      card.action === "create" && !("autoExecute" in card) && !("gmailReply" in card) &&
      !("also" in card) && !("stillOpen" in card) && !("alwaysAllowed" in card) &&
      Array.isArray(card.attendees) && card.attendees.length > 0 &&
      normalizeValidatedCalendarProposalId(card.proposalId) && !calendarProposalReviewError(card)) {
    result.calendar = {
      delegateAgentId: "agent_calendar",
      directive: { kind: "action", payload: card },
      sourceAssistantMessageId: source,
      message: typeof card.summary === "string" ? card.summary : "",
      stateChanged: false,
    };
  }
  return result;
}
