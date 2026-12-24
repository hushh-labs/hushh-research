// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { describe, expect, it } from "vitest";
import {
  REPEAT_YES_WINDOW_MS,
  TAP_ONLY_ACTIONS,
  TYPED_YES_ACTIONS,
  calendarProposalNeedsTap,
  forgetsConfirmation,
  repeatedConfirmation,
  typedYesAllowed,
  typedYesDecision,
  type ConfirmedAnswer,
} from "@/lib/agent/typed-confirmation";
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

describe("typed yes policy", () => {
  it("classifies every card-producing action as typed or tap, never both", () => {
    const unclassified = cardProducingActions().filter(id => !TYPED_YES_ACTIONS.has(id) && !TAP_ONLY_ACTIONS.has(id));
    expect(unclassified).toEqual([]);
    expect([...TYPED_YES_ACTIONS].filter(id => TAP_ONLY_ACTIONS.has(id))).toEqual([]);
  });

  it("lists no action that no longer exists", () => {
    const known = new Set([...listKaiActions().map(action => action.action_id), ...LOCAL_CHAT_CLIENT_ACTION_IDS]);
    expect([...TYPED_YES_ACTIONS, ...TAP_ONLY_ACTIONS].filter(id => !known.has(id))).toEqual([]);
  });

  it("needs a tap for anything unknown, and allows plain navigation from the contract", () => {
    expect(typedYesAllowed("brand.new_action", open)).toBe(false);
    expect(typedYesAllowed("", open)).toBe(false);
    expect(typedYesAllowed("route.profile", open)).toBe(true);
    expect(typedYesAllowed("chat.switch_conversation", open)).toBe(true);
  });

  it.each([...TAP_ONLY_ACTIONS])("keeps %s tap only", (actionId) => {
    expect(typedYesAllowed(actionId, open)).toBe(false);
  });

  it("honours trusted activation and the person's tap preference", () => {
    expect(typedYesAllowed("chat.start_new", { ...open, trustedActivationRequired: true })).toBe(false);
    const confirmRequiredTyped = [...TYPED_YES_ACTIONS].filter(id =>
      listKaiActions().some(action => action.action_id === id && action.execution_policy === "confirm_required"));
    expect(confirmRequiredTyped.length).toBeGreaterThan(0);
    for (const id of confirmRequiredTyped) {
      expect(typedYesAllowed(id, open), id).toBe(true);
      expect(typedYesAllowed(id, { ...open, requireTapConfirmation: true }), id).toBe(false);
    }
  });

  it("keeps Calendar proposals that email anyone tap only", () => {
    const proposal = { type: "calendar.execute_proposal", title: "Focus" };
    expect(calendarProposalNeedsTap(proposal)).toBe(false);
    expect(calendarProposalNeedsTap({ ...proposal, attendees: ["a@example.com"] })).toBe(false);
    expect(calendarProposalNeedsTap({ ...proposal, gmailReply: { to: ["a@example.com"] } })).toBe(true);
    expect(calendarProposalNeedsTap({ ...proposal, attendees: ["a@example.com"], sendUpdates: true })).toBe(true);
    expect(calendarProposalNeedsTap({ type: "calendar.connect" })).toBe(true);
  });

  it("confirms only a single card", () => {
    expect(typedYesDecision([])).toEqual({ kind: "none" });
    expect(typedYesDecision(["typed_ok"])).toEqual({ kind: "confirm", index: 0 });
    expect(typedYesDecision(["tap_only"])).toEqual({ kind: "tap_only" });
    expect(typedYesDecision(["typed_ok", "typed_ok"])).toEqual({ kind: "ask_which" });
    expect(typedYesDecision(["typed_ok", "tap_only"])).toEqual({ kind: "ask_which" });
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
