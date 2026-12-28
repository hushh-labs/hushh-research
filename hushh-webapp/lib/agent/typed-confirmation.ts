// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { approvalPolicy, approvalTier, locationApprovalTier } from "@/lib/agent/approval-policy";
import { calendarProposalReviewError } from "@/lib/agent/calendar-proposal-review";
import { requiresHardTapConfirmation } from "@/lib/agent/confirmation-tap-policy";
import { readVoicePreferences } from "@/lib/agent/voice-preferences";
import { getKaiActionById } from "@/lib/finance/actions/finance-action-gateway";

/**
 * Whether the person's own words may approve a waiting card. That comes from the action's tier
 * in `approval-policy.ts`: a tap-only action, and any action not listed there, needs a tap.
 * What the words mean is read by One (`waiting-card.ts`), never here.
 */

/** True only for an action that a typed yes may approve. */
export function typedYesAllowed(
  actionId: string,
  options: { trustedActivationRequired: boolean; requireTapConfirmation: boolean },
  slots: Readonly<Record<string, unknown>> = {},
): boolean {
  const id = actionId.trim();
  if (!id || options.trustedActivationRequired) return false;
  const action = getKaiActionById(id);
  // The person's own "tap to confirm" preference and trusted activation win.
  if (requiresHardTapConfirmation(action, options.requireTapConfirmation)) return false;
  if (approvalTier(id, slots) !== "strict_tap_only") {
    // Chat's own actions have no contract entry, so the preference is applied here too.
    return !(options.requireTapConfirmation && approvalPolicy(id).tier === "smart_approval");
  }
  // Plain navigation, by the same rule Chat uses to stage a navigation card.
  return Boolean(
    action &&
      action.execution_policy !== "confirm_required" &&
      action.execution_target.status === "wired" &&
      (id.startsWith("route.") || action.execution_target.path === "route"),
  );
}

/** The same rule for a Location card. No owner means no preference to read, so it needs a tap. */
export function locationYesNeedsTap(
  ownerId: string | null | undefined,
  ...terms: Parameters<typeof locationApprovalTier>
): boolean {
  const tier = locationApprovalTier(...terms);
  return tier === "strict_tap_only" ||
    (tier === "smart_approval" && (!ownerId || readVoicePreferences(ownerId).requireTapConfirmation));
}

/** A Calendar proposal that emails anyone (a reply or guest updates) stays tap only, like Mail Send. */
export function calendarProposalNeedsTap(payload: Record<string, unknown>): boolean {
  return payload.type !== "calendar.execute_proposal" ||
    (payload.gmailReply !== undefined && payload.gmailReply !== null) ||
    payload.sendUpdates === true;
}

/**
 * A change to an event with no guests, which the server cleared as the owner's own request.
 * Everything that would tell or affect someone else is checked again here.
 */
export function calendarRunsWhenAsked(payload: Record<string, unknown>, ownerId: string | null | undefined): boolean {
  return payload.autoExecute === true && ["create", "reschedule", "cancel"].includes(String(payload.action)) &&
    !calendarProposalNeedsTap(payload) &&
    payload.sendUpdates === false &&
    (payload.attendees === undefined || (Array.isArray(payload.attendees) && !payload.attendees.length)) &&
    !(Array.isArray(payload.conflicts) && payload.conflicts.length) &&
    Boolean(ownerId) && !readVoicePreferences(ownerId).requireTapConfirmation;
}

/**
 * Every change of this message that runs without a card. The server lists them all beside the
 * last one (`also`), so asking for two never loses the first.
 */
export function calendarChangesToRun(payload: Record<string, unknown>, ownerId: string | null | undefined): Record<string, unknown>[] {
  const rows = [...(Array.isArray(payload.also) ? payload.also : []), payload]
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row));
  return rows.filter((row, at) => rows.findIndex(other => other.proposalId === row.proposalId) === at &&
    calendarRunsWhenAsked(row, ownerId) && !calendarProposalReviewError(row));
}

/** How long a card can be approved in words after it appeared, when it names no time itself. */
export const TYPED_APPROVAL_WINDOW_MS = 15 * 60_000;

/** One card waiting for an answer, whichever part of Chat drew it. */
export type PendingApproval = {
  proposalId: string;
  ownerId: string | null;
  conversationId: string | null;
  /** Null when the card's own service decides, as Calendar and the person reference do. */
  expiresAtMs: number | null;
  answer: "typed_ok" | "tap_only";
  /** The words on its button. */
  label: string;
};

export type ApprovalScope = { ownerId: string | null; conversationId: string | null; nowMs: number };

export type TypedYesDecision =
  | { kind: "none" }
  | { kind: "ask_which" }
  | { kind: "expired" | "tap_only" | "confirm"; card: PendingApproval };

/**
 * What a typed yes means for the cards on screen. It approves only when exactly one card is
 * waiting in this chat for this owner, and that card can be approved in words. Two cards are
 * never guessed between.
 */
export function typedYesDecision(cards: readonly PendingApproval[], scope: ApprovalScope): TypedYesDecision {
  const here = cards.filter((card) =>
    Boolean(scope.ownerId) && card.ownerId === scope.ownerId && card.conversationId === scope.conversationId);
  const [card] = here;
  if (!card) return { kind: "none" };
  if (here.length > 1) return { kind: "ask_which" };
  if (card.expiresAtMs !== null && card.expiresAtMs <= scope.nowMs) return { kind: "expired", card };
  return { kind: card.answer === "typed_ok" ? "confirm" : "tap_only", card };
}

/** What One says when a card needs a tap. The label is the one on the button. */
export function tapToConfirm(label: string): string {
  return `Tap ${label} to confirm.`;
}

export type ConfirmedAnswer = {
  conversationId: string | null;
  /** Null while the confirmed action is still running. */
  settledAtMs: number | null;
  result: Promise<string>;
  /** The echoed yes and the result reply; anything else in the chat is new. */
  ownMessageIds: Set<string>;
};

/** Upper bound on how long a repeated "yes" can be read as the same answer. */
export const REPEAT_YES_WINDOW_MS = 120_000;

/**
 * A second yes repeats the first result only while the action runs, or after
 * it settled with nothing new said since. Otherwise the yes answers whatever
 * One asked next, so it must reach One.
 */
export function repeatedConfirmation(
  last: ConfirmedAnswer | null,
  conversationId: string | null,
  nowMs: number,
): Promise<string> | null {
  if (!last || last.conversationId !== conversationId) return null;
  if (last.settledAtMs !== null && nowMs - last.settledAtMs > REPEAT_YES_WINDOW_MS) return null;
  return last.result;
}

export type ChatActivity =
  | { kind: "turn" }
  | { kind: "chat" }
  | { kind: "card" }
  | { kind: "message"; id: string };

/**
 * Whether new chat activity ends the repeat window. A new turn (typed, queued,
 * voice or hidden continuation) or a chat change always does. A new message or
 * card does once the action settled; during the run, the action's own status
 * messages must not let a double yes run it twice.
 */
export function forgetsConfirmation(last: ConfirmedAnswer | null, activity: ChatActivity): boolean {
  if (!last) return false;
  if (activity.kind === "turn" || activity.kind === "chat") return true;
  if (last.settledAtMs === null) return false;
  return activity.kind === "card" || !last.ownMessageIds.has(activity.id);
}
