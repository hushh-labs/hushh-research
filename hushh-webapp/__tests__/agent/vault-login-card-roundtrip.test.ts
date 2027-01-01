import { describe, expect, it } from "vitest";

import {
  agentMessagesToStoredMessages,
  storedMessagesToAgentMessages,
  type AgentMessage,
} from "@/components/agent/workspace/agent-message-transforms";

/**
 * One's secure login cards must survive the turn settling, a save and a restore:
 * a card offered a moment ago stays usable, every turn keeps its own card, and
 * only a card from an old chat reads as earlier.
 */
const NOW = Date.now();
const OFFER_A = "a".repeat(32);
const OFFER_B = "b".repeat(32);

function assistantWithCard(id: string, toolCallId: string, offerId: string, sentAtMs: number): AgentMessage {
  return {
    id,
    role: "assistant",
    text: "Fill in your login in the secure card below.",
    timestamp: "now",
    sentAtMs,
    status: "done",
    structuredExperiences: [
      { id: toolCallId, experience: { type: "one.vault_login_save.v1", offerId, website: "lenr.com" } },
    ],
  } as unknown as AgentMessage;
}

function userMessage(id: string, sentAtMs: number): AgentMessage {
  return { id, role: "user", text: "I want to save a login", timestamp: "now", sentAtMs, status: "done" } as unknown as AgentMessage;
}

function loginCards(messages: AgentMessage[]) {
  return messages.flatMap((message) =>
    (message.structuredExperiences ?? [])
      .map((entry) => entry.experience as { type: string; offerId?: string; historical?: boolean })
      .filter((experience) => experience.type === "one.vault_login_save.v1"),
  );
}

describe("One's Save a login card across a save and restore", () => {
  it("stays usable right after the turn, and each turn keeps its own card", () => {
    const stored = agentMessagesToStoredMessages(
      [
        userMessage("u1", NOW - 120_000),
        assistantWithCard("a1", "call-1", OFFER_A, NOW - 110_000),
        userMessage("u2", NOW - 20_000),
        assistantWithCard("a2", "call-2", OFFER_B, NOW - 10_000),
      ],
      "conversation-1",
    );
    const cards = loginCards(storedMessagesToAgentMessages(stored));
    expect(cards.map((card) => card.offerId)).toEqual([OFFER_A, OFFER_B]);
    expect(cards.map((card) => card.historical ?? false)).toEqual([false, false]);
  });

  it("reads as from an earlier chat once the offer is old", () => {
    const stored = agentMessagesToStoredMessages(
      [assistantWithCard("a1", "call-1", OFFER_A, NOW - 2 * 24 * 60 * 60_000)],
      "conversation-1",
    );
    expect(loginCards(storedMessagesToAgentMessages(stored))[0]?.historical).toBe(true);
  });

  it("treats a restored card with no known time as earlier", () => {
    const stored = agentMessagesToStoredMessages([assistantWithCard("a1", "call-1", OFFER_A, NOW)], "conversation-1");
    const withoutTime = stored.map((message) => ({ ...message, created_at: null }));
    expect(loginCards(storedMessagesToAgentMessages(withoutTime))[0]?.historical).toBe(true);
  });
});
