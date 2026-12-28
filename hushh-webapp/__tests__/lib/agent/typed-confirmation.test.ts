// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { describe, expect, it } from "vitest";
import {
  REPEAT_YES_WINDOW_MS,
  calendarProposalNeedsTap,
  calendarChangesToRun,
  calendarRunsWhenAsked,
  forgetsConfirmation,
  repeatedConfirmation,
  typedYesAllowed,
  typedYesDecision,
  type ConfirmedAnswer,
  type PendingApproval,
} from "@/lib/agent/typed-confirmation";
import { APPROVAL_POLICY, alwaysAllowCategory, approvalTier } from "@/lib/agent/approval-policy";
import { listKaiActions } from "@/lib/finance/actions/finance-action-gateway";
import { LOCAL_CHAT_CLIENT_ACTION_IDS } from "@/lib/services/agent-chat-client";

const open = { trustedActivationRequired: false, requireTapConfirmation: false };

/** Every action that can arrive as a review card in Chat. */
function cardProducingActions(): string[] {
  const governed = listKaiActions()
    .filter(action => action.execution_policy === "confirm_required" ||
      action.activation_policy === "trusted_activation_required")
    .map(action => action.action_id);
  return [...new Set([...governed, ...LOCAL_CHAT_CLIENT_ACTION_IDS])].sort();
}

const STRICT = Object.keys(APPROVAL_POLICY).filter(id => APPROVAL_POLICY[id]!.tier === "strict_tap_only");

describe("typed yes policy", () => {
  it("gives every action that can show a card exactly one tier, and lists none that does not exist", () => {
    const listed = new Set(Object.keys(APPROVAL_POLICY));
    // Opening a page has no entry: the contract marks it as something that runs directly.
    expect(cardProducingActions().filter(id => !listed.has(id) && !typedYesAllowed(id, open))).toEqual([]);
    const known = new Set([...listKaiActions().map(action => action.action_id), ...LOCAL_CHAT_CLIENT_ACTION_IDS]);
    expect([...listed].filter(id => !known.has(id))).toEqual([]);
    const count = (tier: string) => Object.values(APPROVAL_POLICY).filter(policy => policy.tier === tier).length;
    expect([listed.size, count("auto_execute"), count("smart_approval"), count("strict_tap_only")]).toEqual([86, 40, 11, 35]);
  });

  it("needs a tap for anything unknown, and allows plain navigation from the contract", () => {
    for (const id of ["brand.new_action", "", "constructor", "__proto__"]) {
      expect(approvalTier(id), id).toBe("strict_tap_only");
      expect(typedYesAllowed(id, open), id).toBe(false);
      expect(alwaysAllowCategory(id), id).toBeNull();
    }
    expect(typedYesAllowed("route.profile", open)).toBe(true);
    expect(typedYesAllowed("chat.switch_conversation", open)).toBe(true);
  });

  it.each(STRICT)("keeps %s tap only, and out of Always allow even when storage says otherwise", (actionId) => {
    expect(typedYesAllowed(actionId, open)).toBe(false);
    expect(alwaysAllowCategory(actionId)).toBeNull();
    expect(APPROVAL_POLICY[actionId]!.supportsAlwaysAllow).toBe(false);
  });

  it.each([
    ["location.set_sharing_enabled", { enabled: false }, { enabled: true }],
    ["location.set_auto_share", { enabled: "off" }, { enabled: "on" }],
    ["location.set_precision", { precision: "approximate" }, { precision: "precise" }],
    ["location.change_share_duration", { duration_hours: 1, current_hours: 4 }, { duration_hours: 8, current_hours: 4 }],
  ])("runs %s when it gives less away, and needs a tap otherwise", (id, less, more) => {
    expect(approvalTier(id, less)).toBe("auto_execute");
    expect(approvalTier(id, more)).toBe("strict_tap_only");
    expect(approvalTier(id)).toBe("strict_tap_only");
  });

  it("honours trusted activation and the person's tap preference", () => {
    expect(typedYesAllowed("connect.send_request", open)).toBe(true);
    expect(typedYesAllowed("connect.send_request", { ...open, trustedActivationRequired: true })).toBe(false);
    expect(typedYesAllowed("connect.send_request", { ...open, requireTapConfirmation: true })).toBe(false);
  });

  it("keeps Calendar proposals that email anyone tap only", () => {
    const proposal = { type: "calendar.execute_proposal", title: "Focus" };
    expect(calendarProposalNeedsTap(proposal)).toBe(false);
    expect(calendarProposalNeedsTap({ ...proposal, attendees: ["a@example.com"] })).toBe(false);
    expect(calendarProposalNeedsTap({ ...proposal, gmailReply: { to: ["a@example.com"] } })).toBe(true);
    expect(calendarProposalNeedsTap({ ...proposal, attendees: ["a@example.com"], sendUpdates: true })).toBe(true);
    expect(calendarProposalNeedsTap({ type: "calendar.connect" })).toBe(true);
  });

  it("changes an event by itself only when nobody else is told or affected", () => {
    const event = { type: "calendar.execute_proposal", action: "create", autoExecute: true, sendUpdates: false, attendees: [], conflicts: [] };
    expect(calendarRunsWhenAsked(event, "owner")).toBe(true);
    for (const change of [
      { autoExecute: undefined }, { action: "respond" }, { sendUpdates: true }, { sendUpdates: undefined },
      { attendees: ["a@example.com"] }, { gmailReply: { to: ["a@example.com"] } }, { conflicts: [{}] },
    ]) expect(calendarRunsWhenAsked({ ...event, ...change }, "owner"), JSON.stringify(change)).toBe(false);
    expect(calendarRunsWhenAsked(event, null)).toBe(false);
    for (const action of ["reschedule", "cancel"]) expect(calendarRunsWhenAsked({ ...event, action }, "owner")).toBe(true);
  });

  it("runs every change one message asked for, each once, and never one that needs its card", () => {
    const gym = { type: "calendar.execute_proposal", proposalId: "gym", action: "cancel", autoExecute: true, sendUpdates: false,
      attendees: [], conflicts: [], title: "Gym", eventId: "e1", accountId: "default", calendarId: "primary", timeZone: "UTC",
      startAt: "2099-10-01T16:00:00Z", endAt: "2099-10-01T17:00:00Z", expiresAt: "2099-10-01T00:00:00Z" };
    const lunch = { ...gym, proposalId: "lunch", eventId: "e2", title: "Lunch" };
    const ids = (payload: Record<string, unknown>) => calendarChangesToRun(payload, "owner").map(row => row.proposalId);
    expect(ids({ ...lunch, also: [gym, lunch] })).toEqual(["gym", "lunch"]);
    expect(ids({ ...lunch, autoExecute: undefined, also: [gym] })).toEqual(["gym"]);
    expect(ids({ ...lunch, also: [null, "x", { ...gym, attendees: ["a@example.com"] }, { ...gym, expiresAt: "2001-01-01T00:00:00Z" }] })).toEqual(["lunch"]);
  });

  it("confirms only a single, current card in this chat for this owner", () => {
    const scope = { ownerId: "owner", conversationId: "c1", nowMs: 1_000 };
    const card = (change: Partial<PendingApproval> = {}): PendingApproval => ({
      proposalId: "p1", ownerId: "owner", conversationId: "c1", expiresAtMs: 2_000, answer: "typed_ok", label: "Send", ...change,
    });
    const kind = (...cards: PendingApproval[]) => typedYesDecision(cards, scope).kind;
    expect(kind()).toBe("none");
    expect(kind(card())).toBe("confirm");
    expect(kind(card({ answer: "tap_only" }))).toBe("tap_only");
    expect(kind(card({ expiresAtMs: 1_000 }))).toBe("expired");
    expect(kind(card({ ownerId: "someone-else" }))).toBe("none");
    expect(kind(card({ conversationId: "c2" }))).toBe("none");
    expect(kind(card(), card({ proposalId: "p2" }))).toBe("ask_which");
    expect(kind(card(), card({ proposalId: "p2", answer: "tap_only" }))).toBe("ask_which");
    expect(typedYesDecision([card({ ownerId: null })], { ...scope, ownerId: null }).kind).toBe("none");
  });
});

describe("a repeated yes", () => {
  const record = (settledAtMs: number | null): ConfirmedAnswer => ({
    conversationId: "c1",
    settledAtMs,
    result: Promise.resolve("Opened Profile."),
    ownMessageIds: new Set(["yes-1", "summary-1"]),
  });

  /** Simulates the workspace: clear the record when activity forgets it. */
  const after = (last: ConfirmedAnswer, ...activity: Parameters<typeof forgetsConfirmation>[1][]) =>
    activity.reduce<ConfirmedAnswer | null>((current, event) => forgetsConfirmation(current, event) ? null : current, last);

  it("reaches One after One asks something new", () => {
    const last = after(record(1_000), { kind: "message", id: "summary-1" }, { kind: "message", id: "one-asks-reminder" });
    expect(repeatedConfirmation(last, "c1", 2_000)).toBeNull();
  });

  it("gives one result for a double yes during the run, despite the action's own status messages", async () => {
    const last = after(record(null), { kind: "message", id: "status-while-running" });
    expect(last).not.toBeNull();
    await expect(repeatedConfirmation(last, "c1", 10_000_000)).resolves.toBe("Opened Profile.");
  });

  it("repeats right after it settled when nothing new was said", async () => {
    const last = after(record(1_000), { kind: "message", id: "summary-1" });
    await expect(repeatedConfirmation(last, "c1", 2_000)).resolves.toBe("Opened Profile.");
    expect(repeatedConfirmation(last, "c1", 1_000 + REPEAT_YES_WINDOW_MS + 1)).toBeNull();
    expect(repeatedConfirmation(last, "c2", 2_000)).toBeNull();
  });

  it.each([
    [{ kind: "turn" } as const, null],
    [{ kind: "chat" } as const, null],
    [{ kind: "card" } as const, 1_000],
  ])("forgets on %o", (activity, settledAtMs) => {
    expect(after(record(settledAtMs), activity)).toBeNull();
  });

  it("keeps an in-flight answer across a new card, but not across a new turn", () => {
    expect(after(record(null), { kind: "card" })).not.toBeNull();
    expect(after(record(null), { kind: "turn" })).toBeNull();
  });
});
