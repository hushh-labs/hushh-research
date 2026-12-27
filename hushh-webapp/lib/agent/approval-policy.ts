// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import type { MainLocationAction, MainLocationProposal } from "@/lib/agent/main-chat-location-contract";

/**
 * How much approval each chat action needs. This is the one list; the server's copy in
 * `consent-protocol/hushh_mcp/one_adk/approval_policy.py` is held to it by a backend test.
 *
 * - auto_execute: runs when the owner asks for it, with a receipt and no question.
 * - smart_approval: one tap or the owner's own words, read by One, and some kinds can be allowed every time.
 * - strict_tap_only: only a tap. Never typed, never automatic, never allowed every time.
 *
 * An action that is not listed is strict_tap_only.
 */
export type ApprovalTier = "auto_execute" | "smart_approval" | "strict_tap_only";

export type ApprovalCategory =
  | "connect_requests"
  | "connection_accepts"
  | "direct_messages"
  | "circle_messages"
  | "advisor_messages"
  | "support_messages"
  | "location_requests"
  | "info_requests"
  | "emergency_contacts";

type Slots = Readonly<Record<string, unknown>>;

export type ApprovalPolicy = {
  tier: ApprovalTier;
  /** The group "Always allow" covers. Only smart_approval actions have one. */
  category?: ApprovalCategory;
  /** Several of these asked for in one turn share one card and one answer. */
  supportsBatch: boolean;
  supportsAlwaysAllow: boolean;
  /** For settings that can go either way: true when this change only reduces access. */
  directionRule?: (slots: Slots) => boolean;
};

const auto: ApprovalPolicy = { tier: "auto_execute", supportsBatch: false, supportsAlwaysAllow: false };
const strict: ApprovalPolicy = { tier: "strict_tap_only", supportsBatch: false, supportsAlwaysAllow: false };
const smart = (category: ApprovalCategory, can: { batch?: boolean; always?: boolean } = {}): ApprovalPolicy => ({
  tier: "smart_approval", category, supportsBatch: can.batch === true, supportsAlwaysAllow: can.always === true,
});
const directional = (directionRule: (slots: Slots) => boolean): ApprovalPolicy => ({ ...strict, directionRule });

const isOff = (value: unknown) => value === false || value === "off" || value === "false";
const sharingOff = (slots: Slots) => isOff(slots.enabled);
const autoApprovalOff = (slots: Slots) => isOff(slots.enabled);
const precisionDown = (slots: Slots) => slots.precision === "approximate" || slots.precision === "city";
/** The time left now has to be known. Without it, a "shorter" share may be a longer one. */
const durationShorter = (slots: Slots) => {
  const { duration_hours: next, current_hours: current } = slots;
  return typeof next === "number" && typeof current === "number" && next > 0 && next < current;
};

export const APPROVAL_POLICY: Readonly<Record<string, ApprovalPolicy>> = {
  // Chat and app preferences, each with its own Undo or a one-tap way back.
  "chat.start_new": auto,
  "chat.switch_conversation": auto,
  "chat.rename_conversation": auto,
  "preferences.set_theme": auto,
  "preferences.set_accent_color": auto,
  "preferences.set_agent_name": auto,
  "preferences.set_reasoning_trace": auto,
  "preferences.set_queue_while_replying": auto,
  // The owner's own records.
  "pkm.add": auto,
  "core_files.apply_edit": auto,
  "tasks.create": auto,
  "tasks.complete": auto,
  "tasks.reschedule": auto,
  "tasks.remove": auto,
  "feed.dismiss_item": auto,
  "finance.review_portfolio_import": auto,
  "finance.commit_portfolio_artifact": auto,
  "analysis.confirm_preview": auto,
  "profile.gmail.sync_now": auto,
  "profile.update_display_name": auto,
  "profile.payouts.test_redeem": auto,
  // Location records and check-outs that only the owner sees.
  "location.set_circle_kind": auto,
  "location.rename_circle": auto,
  "location.save_current_location": auto,
  "location.delete_saved_location": auto,
  "location.checkout_nearby": auto,
  // Ends or withdraws access. Nobody learns anything new.
  "location.stop_share": auto,
  "location.decline_request": auto,
  "location.remove_from_circle": auto,
  "location.leave_circle": auto,
  "location.decline_circle_invite": auto,
  "location.revoke_public_link": auto,
  "connect.cancel_request": auto,
  "connect.reject_request": auto,
  "connect.remove_connection": auto,
  "people.profile.cancel_connection_request": auto,
  "people.profile.remove_connection": auto,
  "consent.deny": auto,
  "consent.revoke": auto,
  "consent.cancel_request": auto,
  // Reversible, or only a request the other person answers.
  "connect.send_request": smart("connect_requests", { batch: true, always: true }),
  "people.profile.connect": smart("connect_requests", { batch: true, always: true }),
  "connect.accept_request": smart("connection_accepts"),
  "messages.send_direct": smart("direct_messages", { always: true }),
  "circle_chat.send": smart("circle_messages"),
  "advisor_reviews.create": smart("advisor_messages"),
  "profile.support.submit_message": smart("support_messages"),
  "location.send_request": smart("location_requests", { batch: true, always: true }),
  "consent.request": smart("info_requests", { always: true }),
  "ria.client_workspace.request_access": smart("info_requests", { always: true }),
  "location.add_emergency_contact": smart("emergency_contacts"),
  // Location or privacy exposure.
  "location.share_selected": strict,
  "location.approve_request": strict,
  "location.add_to_circle": strict,
  "location.accept_circle_invite": strict,
  "location.send_check_in": strict,
  "location.confirm_nearby_check_in": strict,
  "location.create_public_link": strict,
  "profile.set_contact_discoverable": strict,
  "profile.marketplace_visibility.toggle": strict,
  // Safety.
  "location.stop_sos": strict,
  "location.remove_emergency_contact": strict,
  // Legal consent, sign-in, connections to providers and OS prompts.
  "location.setup.accept_consent": strict,
  "auth.sign_in_google": strict,
  "auth.sign_in_apple": strict,
  "auth.sign_in_microsoft": strict,
  "setup.connect_calendar": strict,
  "setup.connect_gmail": strict,
  "profile.gmail.connect": strict,
  "preferences.enable_notifications": strict,
  "phone_mandate.submit_code": strict,
  "careers.apply": strict,
  // Money and sensitive credentials.
  "wallet.reveal": strict,
  "profile.payouts.redeem": strict,
  "earnings.update_request_pricing": strict,
  // Permanent removal.
  "profile.delete_account": strict,
  "profile.reset_account": strict,
  "chat.clear_main": strict,
  "chat.delete_conversation": strict,
  "chat.clear_conversation": strict,
  "location.delete_circle": strict,
  // A delegated turn whose writes are not known here.
  "connections.chat.turn": strict,
  // Needs a tap unless the change gives less away than now.
  "location.set_sharing_enabled": directional(sharingOff),
  "location.set_auto_share": directional(autoApprovalOff),
  "location.set_precision": directional(precisionDown),
  "location.change_share_duration": directional(durationShorter),
};

export function approvalPolicy(actionId: string | null | undefined): ApprovalPolicy {
  const id = (actionId ?? "").trim();
  return Object.hasOwn(APPROVAL_POLICY, id) ? APPROVAL_POLICY[id]! : strict;
}

/** The tier of this exact request. A setting that can go either way is judged by its slots. */
export function approvalTier(actionId: string | null | undefined, slots: Slots = {}): ApprovalTier {
  const policy = approvalPolicy(actionId);
  return policy.directionRule?.(slots) ? "auto_execute" : policy.tier;
}

export const ALWAYS_ALLOW_LABELS = {
  connect_requests: "connection requests",
  info_requests: "information requests",
  location_requests: "location requests",
  direct_messages: "direct messages",
} as const satisfies Partial<Record<ApprovalCategory, string>>;

export type AlwaysAllowCategory = keyof typeof ALWAYS_ALLOW_LABELS;

/** The kind of request "Always allow" would cover, or null when this action never can be. */
export function alwaysAllowCategory(actionId: string | null | undefined): AlwaysAllowCategory | null {
  const { tier, category, supportsAlwaysAllow } = approvalPolicy(actionId);
  return tier === "smart_approval" && supportsAlwaysAllow && category && category in ALWAYS_ALLOW_LABELS
    ? category as AlwaysAllowCategory : null;
}

/** Location card actions that only end or reduce what others can see. */
const LOCATION_AUTO: ReadonlySet<MainLocationAction> = new Set([
  "stop", "decline", "withdraw_request", "disable_auto_approve", "pause_updates", "checkout_nearby",
]);
const LOCATION_SMART: ReadonlySet<MainLocationAction> = new Set(["ask", "ask_extension"]);

type LocationTerms = Pick<MainLocationProposal, "action"> & Partial<MainLocationProposal>;

export type LocationApprovalFacts = {
  /** The end times the server prepared. */
  changes?: readonly { currentExpiresAt?: string | null; nextExpiresAt?: string | null }[];
  /** This would also end a running SMS alert, which always needs a tap. */
  endsSmsAlert?: boolean;
};

/**
 * The same three tiers for a Location card, which carries its own action names.
 * A new end time is only automatic when every share would end sooner than it does now.
 */
export function locationApprovalTier(
  proposal: LocationTerms,
  { changes = [], endsSmsAlert = false }: LocationApprovalFacts = {},
): ApprovalTier {
  const { action } = proposal;
  if (endsSmsAlert) return "strict_tap_only";
  if (LOCATION_AUTO.has(action)) return "auto_execute";
  if (LOCATION_SMART.has(action)) return "smart_approval";
  const reduces =
    action === "set_duration" ? changes.length > 0 && changes.every(endsSooner)
      : action === "manage_links" ? proposal.stopAll === true
        : action === "manage_places" ? proposal.placeOp === "delete"
          : action === "manage_circles" ? proposal.circleMemberOp === "remove" || proposal.circleMemberOp === "rename" ||
              // A new circle is only the owner's own record until someone is put in it.
              (proposal.circleMemberOp === "create" && !proposal.people?.length)
            : action === "manage_settings" ? !proposal.neverShareHistory &&
                (proposal.precision === undefined ? proposal.sharingState === "off" : precisionDown({ precision: proposal.precision }))
              : false;
  if (reduces) return "auto_execute";
  return action === "sms_contacts" && proposal.smsContactOp === "add" ? "smart_approval" : "strict_tap_only";
}

function endsSooner({ currentExpiresAt, nextExpiresAt }: { currentExpiresAt?: string | null; nextExpiresAt?: string | null }) {
  const next = Date.parse(nextExpiresAt ?? "");
  const current = Date.parse(currentExpiresAt ?? "");
  return Number.isFinite(next) && Number.isFinite(current) && next < current;
}
