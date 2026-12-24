// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import {
  aliasPersistedChatGoalCardServerId,
  clearAllPersistedChatGoalCards,
  clearPersistedChatGoalCardsForOwner,
  findLatestPreparedChatGoalCard,
  findLatestPreparedChatGoalCardAsync,
  persistChatGoalCard,
  readPersistedChatGoalCards,
  resetChatGoalCardMemoryForTests,
  updatePersistedChatGoalCardState,
} from "@/lib/goals/chat-goal-card-persistence";
import type { GoalChatProposal } from "@/lib/goals/goal-plan-proposal";
import {
  flushEncryptedOwnerUiWritesForTests,
  resetEncryptedOwnerUiCacheForTests,
} from "@/lib/storage/encrypted-owner-ui-cache";

const SAMPLE_PROPOSAL: GoalChatProposal = {
  title: "Save for a new iPhone",
  outcome: "Buy an iPhone 16 Pro on budget by December",
  category: "Money",
  taskIds: [],
  steps: ["Compare prices", "Set monthly savings target"],
};

const TEST_VAULT_KEY = "a".repeat(64);

describe("chat goal card persistence (BUG-009)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearAllPersistedChatGoalCards();
    resetEncryptedOwnerUiCacheForTests();
    window.sessionStorage.clear();
  });

  it("keeps plaintext out of sessionStorage and restores prepared goal cards for the same owner and conversation", () => {
    persistChatGoalCard(
      {
        ownerId: "user-1",
        conversationId: "conv-1",
        assistantId: "msg-1",
        draftId: "draft-1",
        proposal: SAMPLE_PROPOSAL,
        state: "prepared",
      },
      { vaultKey: TEST_VAULT_KEY },
    );

    expect(window.sessionStorage.length).toBe(0);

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

  it("returns null when validAssistantIds is empty and rejects malformed proposals or non-finite updatedAt", () => {
    persistChatGoalCard({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "msg-1",
      draftId: "draft-1",
      proposal: SAMPLE_PROPOSAL,
      state: "prepared",
    });

    // Must never bypass filtering when validAssistantIds is an empty Set
    expect(findLatestPreparedChatGoalCard("user-1", "conv-1", new Set())).toBeNull();

    // Malformed proposal shapes and workspace offers are rejected
    persistChatGoalCard({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "msg-bad",
      draftId: "draft-bad",
      proposal: {} as GoalChatProposal,
      state: "prepared",
    });
    persistChatGoalCard({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "msg-workspace",
      draftId: "draft-workspace",
      proposal: {
        workspace: { target: "goal", intent: "view", query: "Save" },
      },
      state: "prepared",
    });
    const afterBad = readPersistedChatGoalCards("user-1", "conv-1");
    expect(afterBad.some((c) => c.assistantId === "msg-bad")).toBe(false);
    expect(afterBad.some((c) => c.assistantId === "msg-workspace")).toBe(false);

    // Non-finite updatedAt is rejected on read
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Number.NaN);
    persistChatGoalCard({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "msg-nan",
      draftId: "draft-nan",
      proposal: SAMPLE_PROPOSAL,
      state: "prepared",
    });
    nowSpy.mockRestore();
    expect(
      readPersistedChatGoalCards("user-1", "conv-1").some((c) => c.assistantId === "msg-nan"),
    ).toBe(false);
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

  it("aliases ephemeral assistant IDs to serverMessageId for reload restore", async () => {
    persistChatGoalCard(
      {
        ownerId: "user-1",
        conversationId: "conv-1",
        assistantId: "local-msg-1",
        draftId: "draft-1",
        proposal: SAMPLE_PROPOSAL,
        state: "prepared",
      },
      { vaultKey: TEST_VAULT_KEY },
    );

    aliasPersistedChatGoalCardServerId({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "local-msg-1",
      serverMessageId: "srv-uuid-1",
      vaultKey: TEST_VAULT_KEY,
    });

    expect(
      findLatestPreparedChatGoalCard("user-1", "conv-1", new Set(["local-msg-1"])),
    ).toBeNull();
    expect(
      findLatestPreparedChatGoalCard("user-1", "conv-1", new Set(["srv-uuid-1"]))?.draftId,
    ).toBe("draft-1");
    expect(
      await findLatestPreparedChatGoalCardAsync(
        "user-1",
        "conv-1",
        null,
        new Set(["srv-uuid-1"]),
      ),
    ).toBeNull();
    expect(
      await findLatestPreparedChatGoalCardAsync(
        "user-1",
        "conv-1",
        TEST_VAULT_KEY,
        new Set(),
      ),
    ).toBeNull();
  });

  it.each(["confirmed", "dismissed"] as const)(
    "settles server-aliased card by draftId so a %s card never resurrects after reload",
    async (settledState) => {
      persistChatGoalCard(
        {
          ownerId: "user-1",
          conversationId: "conv-1",
          assistantId: "local-1",
          draftId: "d-1",
          proposal: SAMPLE_PROPOSAL,
          state: "prepared",
        },
        { vaultKey: TEST_VAULT_KEY },
      );

      aliasPersistedChatGoalCardServerId({
        ownerId: "user-1",
        conversationId: "conv-1",
        assistantId: "local-1",
        serverMessageId: "srv-1",
        vaultKey: TEST_VAULT_KEY,
      });

      // Live-turn onSettled passes the original ephemeral assistantId + draftId.
      updatePersistedChatGoalCardState({
        ownerId: "user-1",
        conversationId: "conv-1",
        assistantId: "local-1",
        draftId: "d-1",
        state: settledState,
        vaultKey: TEST_VAULT_KEY,
      });
      await flushEncryptedOwnerUiWritesForTests();

      // Clear RAM to simulate a full page reload (encrypted cache retained).
      resetChatGoalCardMemoryForTests();
      expect(
        await findLatestPreparedChatGoalCardAsync(
          "user-1",
          "conv-1",
          TEST_VAULT_KEY,
          new Set(["srv-1"]),
        ),
      ).toBeNull();
    },
  );

  it("preserves conv-A persisted cards when conv-B writes after a simulated reload", async () => {
    persistChatGoalCard(
      {
        ownerId: "user-1",
        conversationId: "conv-A",
        assistantId: "msg-a",
        draftId: "draft-a",
        proposal: SAMPLE_PROPOSAL,
        state: "prepared",
      },
      { vaultKey: TEST_VAULT_KEY },
    );
    await flushEncryptedOwnerUiWritesForTests();

    // Simulate reload: RAM is empty before conv-B writes.
    resetChatGoalCardMemoryForTests();
    persistChatGoalCard(
      {
        ownerId: "user-1",
        conversationId: "conv-B",
        assistantId: "msg-b",
        draftId: "draft-b",
        proposal: SAMPLE_PROPOSAL,
        state: "prepared",
      },
      { vaultKey: TEST_VAULT_KEY },
    );
    await flushEncryptedOwnerUiWritesForTests();

    // conv-A must still hydrate cleanly from encrypted cache.
    const convA = await findLatestPreparedChatGoalCardAsync(
      "user-1",
      "conv-A",
      TEST_VAULT_KEY,
      new Set(["msg-a"]),
    );
    expect(convA?.draftId).toBe("draft-a");
  });

  it("updates persisted card state even when RAM cache is cold", async () => {
    persistChatGoalCard(
      {
        ownerId: "user-1",
        conversationId: "conv-cold",
        assistantId: "msg-cold",
        draftId: "draft-cold",
        proposal: SAMPLE_PROPOSAL,
        state: "prepared",
      },
      { vaultKey: TEST_VAULT_KEY },
    );
    await flushEncryptedOwnerUiWritesForTests();

    resetChatGoalCardMemoryForTests();
    updatePersistedChatGoalCardState({
      ownerId: "user-1",
      conversationId: "conv-cold",
      assistantId: "msg-cold",
      draftId: "draft-cold",
      state: "confirmed",
      receiptGoalId: "goal-cold-1",
      vaultKey: TEST_VAULT_KEY,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await flushEncryptedOwnerUiWritesForTests();

    resetChatGoalCardMemoryForTests();
    expect(
      await findLatestPreparedChatGoalCardAsync(
        "user-1",
        "conv-cold",
        TEST_VAULT_KEY,
        new Set(["msg-cold"]),
      ),
    ).toBeNull();
  });

  it("purges encrypted IndexedDB records on lock so pre-lock cards do not resurrect across epochs", async () => {
    persistChatGoalCard(
      {
        ownerId: "user-lock",
        conversationId: "conv-lock",
        assistantId: "msg-lock",
        draftId: "draft-lock",
        proposal: SAMPLE_PROPOSAL,
        state: "prepared",
      },
      { vaultKey: TEST_VAULT_KEY },
    );
    await flushEncryptedOwnerUiWritesForTests();

    clearPersistedChatGoalCardsForOwner("user-lock");
    await flushEncryptedOwnerUiWritesForTests();

    resetChatGoalCardMemoryForTests();
    expect(
      await findLatestPreparedChatGoalCardAsync(
        "user-lock",
        "conv-lock",
        TEST_VAULT_KEY,
        new Set(["msg-lock"]),
      ),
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

  it("clears owner-scoped cards and sweeps legacy sessionStorage keys on sign-out without userId", () => {
    window.sessionStorage.setItem("hushh:one:chat-goal-cards:v1:user-1", "legacy-plaintext");
    window.sessionStorage.setItem("hushh:one:chat-goal-cards:v1:user-2", "legacy-plaintext-2");

    persistChatGoalCard({
      ownerId: "user-1",
      conversationId: "conv-1",
      assistantId: "msg-1",
      draftId: "draft-1",
      proposal: SAMPLE_PROPOSAL,
      state: "prepared",
    });
    persistChatGoalCard({
      ownerId: "user-2",
      conversationId: "conv-1",
      assistantId: "msg-2",
      draftId: "draft-2",
      proposal: SAMPLE_PROPOSAL,
      state: "prepared",
    });

    clearPersistedChatGoalCardsForOwner("user-1");
    expect(readPersistedChatGoalCards("user-1", "conv-1")).toEqual([]);
    expect(window.sessionStorage.getItem("hushh:one:chat-goal-cards:v1:user-1")).toBeNull();
    expect(readPersistedChatGoalCards("user-2", "conv-1")).toHaveLength(1);

    // Fallback sign-out without userId clears all owners and legacy keys
    CacheSyncService.onAuthSignedOut();
    expect(readPersistedChatGoalCards("user-2", "conv-1")).toEqual([]);
    expect(window.sessionStorage.getItem("hushh:one:chat-goal-cards:v1:user-2")).toBeNull();
  });

  it("does not throw when sessionStorage getter is restricted", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(window, "sessionStorage");
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: sessionStorage denied");
      },
    });
    try {
      expect(() => clearPersistedChatGoalCardsForOwner("user-1")).not.toThrow();
      expect(() => clearAllPersistedChatGoalCards()).not.toThrow();
      expect(() =>
        persistChatGoalCard({
          ownerId: "user-1",
          conversationId: "conv-1",
          assistantId: "msg-1",
          draftId: "draft-1",
          proposal: SAMPLE_PROPOSAL,
          state: "prepared",
        }),
      ).not.toThrow();
      expect(readPersistedChatGoalCards("user-1", "conv-1")).toHaveLength(1);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window, "sessionStorage", originalDescriptor);
      }
    }
  });
});
