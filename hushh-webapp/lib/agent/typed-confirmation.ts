// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { requiresHardTapConfirmation } from "@/lib/agent/confirmation-tap-policy";
import { getKaiActionById } from "@/lib/finance/actions/finance-action-gateway";

/**
 * A typed "yes" in the composer is the person's own answer to a waiting card.
 * It may confirm a card only for actions known to be safe to confirm in words.
 * Everything else, including any action added later and not classified here,
 * needs a tap. A test fails when a card-producing action is in neither list.
 */

/**
 * Owner-only, reversible actions: nothing reaches another person, no money,
 * consent, credentials, phone, SOS or permanent deletion. Plain navigation is
 * derived from the contract (a wired route) and needs no entry here.
 */
export const TYPED_YES_ACTIONS: ReadonlySet<string> = new Set([
  // Chat and app preferences, each with its own Undo or a one-tap way back.
  "chat.start_new",
  "chat.switch_conversation",
  "chat.rename_conversation",
  "preferences.set_theme",
  "preferences.set_accent_color",
  "preferences.set_agent_name",
  "preferences.set_reasoning_trace",
  "preferences.set_queue_while_replying",
  // The owner's own records.
  "pkm.add",
  "core_files.apply_edit",
  "tasks.create",
  "tasks.complete",
  "finance.review_portfolio_import",
  "finance.commit_portfolio_artifact",
  "analysis.confirm_preview",
  "profile.gmail.sync_now",
  "profile.update_display_name",
  // Location settings that only the owner sees, or that end the owner's own check-in.
  "location.set_circle_kind",
  "location.rename_circle",
  "location.save_current_location",
  "location.checkout_nearby",
]);

/** Consent, sign-in, credentials, money, phone, SOS, deletion, or reaching another person. */
export const TAP_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  // Consent and discoverability.
  "consent.request",
  "consent.deny",
  "consent.revoke",
  "consent.cancel_request",
  "ria.client_workspace.request_access",
  "location.setup.accept_consent",
  "profile.set_contact_discoverable",
  "profile.marketplace_visibility.toggle",
  // Sign-in, connections to providers and OS prompts.
  "auth.sign_in_google",
  "auth.sign_in_apple",
  "auth.sign_in_microsoft",
  "setup.connect_calendar",
  "setup.connect_gmail",
  "profile.gmail.connect",
  "preferences.enable_notifications",
  // Credentials, money and phone.
  "wallet.reveal",
  "profile.payouts.redeem",
  "profile.payouts.test_redeem",
  "earnings.update_request_pricing",
  "phone_mandate.submit_code",
  // SOS, account deletion and other permanent removal.
  "location.stop_sos",
  "location.add_emergency_contact",
  "location.remove_emergency_contact",
  "profile.delete_account",
  "profile.reset_account",
  "location.delete_circle",
  "location.delete_saved_location",
  "chat.clear_main",
  "chat.delete_conversation",
  "chat.clear_conversation",
  "tasks.remove",
  "feed.dismiss_item",
  // Reaches another person: sending, sharing, inviting, connections, live location.
  "messages.send_direct",
  "circle_chat.send",
  "advisor_reviews.create",
  "profile.support.submit_message",
  "careers.apply",
  "connect.send_request",
  "connect.cancel_request",
  "connect.accept_request",
  "connect.reject_request",
  "connect.remove_connection",
  "people.profile.connect",
  "people.profile.cancel_connection_request",
  "people.profile.remove_connection",
  "location.send_request",
  "location.share_selected",
  "location.stop_share",
  "location.approve_request",
  "location.decline_request",
  "location.change_share_duration",
  "location.set_auto_share",
  "location.set_sharing_enabled",
  // "Exact" reveals more to everyone already sharing.
  "location.set_precision",
  "location.add_to_circle",
  "location.remove_from_circle",
  "location.leave_circle",
  "location.accept_circle_invite",
  "location.decline_circle_invite",
  "location.send_check_in",
  "location.confirm_nearby_check_in",
  "location.create_public_link",
  "location.revoke_public_link",
  // Delegated turns whose writes are not known here.
  "connections.chat.turn",
]);

/** True only for an action known to be safe to confirm with a typed yes. */
export function typedYesAllowed(
  actionId: string,
  options: { trustedActivationRequired: boolean; requireTapConfirmation: boolean },
): boolean {
  const id = actionId.trim();
  if (!id || options.trustedActivationRequired || TAP_ONLY_ACTIONS.has(id)) return false;
  const action = getKaiActionById(id);
  // The person's own "tap to confirm" preference and trusted activation win.
  if (requiresHardTapConfirmation(action, options.requireTapConfirmation)) return false;
  if (TYPED_YES_ACTIONS.has(id)) return true;
  // Plain navigation, by the same rule Chat uses to stage a navigation card.
  return Boolean(
    action &&
      action.execution_policy !== "confirm_required" &&
      action.execution_target.status === "wired" &&
      (id.startsWith("route.") || action.execution_target.path === "route"),
  );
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
