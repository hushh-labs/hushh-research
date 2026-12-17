// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

/**
 * A typed "yes" in the composer is the person's own answer to a waiting card.
 * It confirms that card through the same path as the tap, but only when there
 * is exactly one card and the card is not one that must stay tap only.
 */

/** Families that always need a tap: consent, sign-in, credentials, money, phone, SOS. */
const TAP_ONLY_ACTION_PREFIXES = [
  "consent.",
  "auth.",
  "wallet.",
  "plaid.",
  "credentials.",
  "phone_mandate.",
  "profile.payouts.",
  "earnings.",
] as const;

const TAP_ONLY_ACTION_IDS: ReadonlySet<string> = new Set([
  "profile.delete_account",
  "profile.reset_account",
  "profile.gmail.connect",
  "setup.connect_gmail",
  "setup.connect_calendar",
  "answer.request.pay",
  "document.hosted.pay",
  "document.hosted.share_link",
  "document.hosted.revoke_drive",
]);

const SOS_SEGMENT = /(^|[._])sos($|[._])/;

export function appActionNeedsTap(actionId: string, trustedActivationRequired: boolean): boolean {
  if (trustedActivationRequired) return true;
  const id = actionId.trim();
  if (!id) return true;
  if (TAP_ONLY_ACTION_IDS.has(id) || SOS_SEGMENT.test(id)) return true;
  return TAP_ONLY_ACTION_PREFIXES.some(prefix => id.startsWith(prefix));
}

/** A Calendar proposal that emails anyone (a reply or guest updates) stays tap only, like Mail Send. */
export function calendarProposalNeedsTap(payload: Record<string, unknown>): boolean {
  return payload.type !== "calendar.execute_proposal" ||
    (payload.gmailReply !== undefined && payload.gmailReply !== null) ||
    payload.sendUpdates === true;
}

export type PendingCardAnswer = "typed_ok" | "tap_only";

export type TypedYesDecision =
  | { kind: "none" }
  | { kind: "ask_which" }
  | { kind: "tap_only" }
  | { kind: "confirm"; index: number };

export function typedYesDecision(cards: readonly PendingCardAnswer[]): TypedYesDecision {
  if (cards.length === 0) return { kind: "none" };
  if (cards.length > 1) return { kind: "ask_which" };
  return cards[0] === "typed_ok" ? { kind: "confirm", index: 0 } : { kind: "tap_only" };
}

export type ConfirmedAnswer = {
  conversationId: string | null;
  settledAtMs: number | null;
  result: Promise<string>;
};

/** How long a repeated "yes" is read as the same answer, not a new request. */
export const REPEAT_YES_WINDOW_MS = 120_000;

/**
 * A second yes for a card that is already confirmed gets the first result,
 * never a second run or an error. Only in the same chat, and only shortly after.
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
