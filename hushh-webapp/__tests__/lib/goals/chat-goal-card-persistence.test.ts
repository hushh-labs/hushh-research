// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearPersistedChatGoalCardsForOwner,
  findLatestPreparedChatGoalCard,
  persistChatGoalCard,
  readPersistedChatGoalCards,
  updatePersistedChatGoalCardState,
} from "@/lib/goals/chat-goal-card-persistence";
import type { GoalChatProposal } from "@/lib/goals/goal-plan-proposal";

const SAMPLE_PROPOSAL: GoalChatProposal = {
  plan: {
    type: "goals.plan",
    title: "Save for a new iPhone",
    outcome: "Buy an iPhone 16 Pro on budget by December",
    category: "Money",
    steps: ["Compare prices", "Set monthly savings target"],
  },
};

describe("chat goal card persistence (BUG-009)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearPersistedChatGoalCardsForOwner("user-1");
    clearPersistedChatGoalCardsForOwner("user-2");
    window.sessionStorage.clear();
  });

  it("persists and restores a prepared goal card across reload for the same owner and conversation", () => {
    persistChatGoalCard({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "msg-1",
      draftId: "draft-1",
      proposal: SAMPLE_PROPOSAL,
      state: "prepared",
    });

    const restored = findLatestPreparedChatGoalCard(
      "user-1",
      "conv-1",
      new Set(["msg-1", "msg-2"]),
    );
    expect(restored).not.toBeNull();
    expect(restored?.assistantId).toBe("msg-1");
    expect(restored?.draftId).toBe("draft-1");
    expect(restored?.state).toBe("prepared");
  });

  it("isolates persisted goal cards by owner and conversation", () => {
    persistChatGoalCard({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "msg-1",
      draftId: "draft-1",
      proposal: SAMPLE_PROPOSAL,
      state: "prepared",
    });

    expect(
      findLatestPreparedChatGoalCard("user-2", "conv-1", new Set(["msg-1"])),
    ).toBeNull();
    expect(
      findLatestPreparedChatGoalCard("user-1", "conv-2", new Set(["msg-1"])),
    ).toBeNull();
  });

  it("does not restore once confirmed or dismissed, or after 24h expiry", () => {
    const baseNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

    persistChatGoalCard({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "msg-1",
      draftId: "draft-1",
      proposal: SAMPLE_PROPOSAL,
      state: "prepared",
    });

    // Expired after 24h
    nowSpy.mockReturnValue(baseNow + 25 * 60 * 60 * 1000);
    expect(
      findLatestPreparedChatGoalCard("user-1", "conv-1", new Set(["msg-1"])),
    ).toBeNull();

    // Re-persist and settle as confirmed
    nowSpy.mockReturnValue(baseNow + 26 * 60 * 60 * 1000);
    persistChatGoalCard({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "msg-2",
      draftId: "draft-2",
      proposal: SAMPLE_PROPOSAL,
      state: "prepared",
    });
    updatePersistedChatGoalCardState({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "msg-2",
      state: "confirmed",
      receiptGoalId: "goal-42",
    });

    expect(
      findLatestPreparedChatGoalCard("user-1", "conv-1", new Set(["msg-2"])),
    ).toBeNull();

    const stored = readPersistedChatGoalCards("user-1", "conv-1");
    expect(stored.find((entry) => entry.assistantId === "msg-2")?.receiptGoalId).toBe("goal-42");
  });
});
