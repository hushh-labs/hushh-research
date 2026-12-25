import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAgentChatHistoryCache,
  loadAgentChatConversationHistory,
  upsertAgentChatHistoryConversation,
} from "@/lib/agent/agent-chat-history-cache";
import {
  agentMessagesToStoredMessages,
  storedMessagesToAgentMessages,
  type AgentMessage,
} from "@/components/agent/workspace/agent-message-transforms";
import {
  isResumableWaitingLocationProposal,
  preserveLiveLocationMessages,
  sanitizeHistoricalLocationText,
} from "@/lib/agent/main-chat-location-conversation";
import {
  discardAllLocationChatDirectories,
  discardLocationChatDirectory,
  markLocationProposalDismissed,
  markLocationProposalSettled,
  isLocationProposalDismissed,
  readLocationProposalSettlement,
} from "@/lib/agent/location-chat-cache-store";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import type { AgentChatMessage } from "@/lib/services/agent-chat-client";

const mockEncryptedStore = vi.hoisted(() => ({
  records: new Map<string, { value: unknown; updatedAt: number }>(),
  writeCalls: [] as Array<{ immediate: boolean; namespace: string }>,
}));

const mockChatClient = vi.hoisted(() => ({
  getAgentChatHistory: vi.fn(),
  listAgentChatConversations: vi.fn(),
}));

vi.mock("@/lib/storage/encrypted-owner-ui-cache", () => ({
  canSealOwnerUiCache: (vaultKey: string | null | undefined) => Boolean(vaultKey && vaultKey.length >= 8),
  writeEncryptedOwnerUiRecord: vi.fn(
    async (input: {
      ownerId: string;
      namespace: string;
      value?: unknown;
      buildValue?: () => unknown;
      updatedAt?: number;
    }) => {
      const immediate = !input.buildValue;
      mockEncryptedStore.writeCalls.push({ immediate, namespace: input.namespace });
      const resolved = input.buildValue ? input.buildValue() : input.value;
      if (resolved != null) {
        mockEncryptedStore.records.set(`${input.ownerId}::${input.namespace}`, {
          value: structuredClone(resolved),
          updatedAt: input.updatedAt ?? Date.now(),
        });
      }
    },
  ),
  readEncryptedOwnerUiRecord: vi.fn(
    async (input: { ownerId: string; namespace: string }) => {
      const found = mockEncryptedStore.records.get(`${input.ownerId}::${input.namespace}`);
      return found ? { value: structuredClone(found.value), updatedAt: found.updatedAt } : null;
    },
  ),
  deleteEncryptedOwnerUiRecords: vi.fn(async (ownerId: string) => {
    for (const key of [...mockEncryptedStore.records.keys()]) {
      if (key.startsWith(`${ownerId}::`)) mockEncryptedStore.records.delete(key);
    }
  }),
  deleteEncryptedOwnerUiRecordsExceptOwner: vi.fn(async () => undefined),
}));

vi.mock("@/lib/services/agent-chat-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/agent-chat-client")>()),
  getAgentChatHistory: mockChatClient.getAgentChatHistory,
  listAgentChatConversations: mockChatClient.listAgentChatConversations,
}));

const OWNER_ID = "owner-checkin-reload";
const VAULT_KEY = "a".repeat(64);
const CONV_ID = "conv-checkin-1";
const PROPOSAL_ID = "11111111-2222-4333-8444-555555555555";

describe("Location check-in reload persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEncryptedStore.records.clear();
    mockEncryptedStore.writeCalls.length = 0;
    clearAgentChatHistoryCache(OWNER_ID, { includeDevice: true });
  });

  it("retains local check-in composer turns and settled receipt across F5 reload when origin has no locationConversationText", async () => {
    const scope = { ownerId: OWNER_ID, vaultEpoch: 1, conversationId: CONV_ID };
    const proposal = {
      id: PROPOSAL_ID,
      action: "nearby_check_in" as const,
      conversation: true as const,
    };

    const liveMessages: AgentMessage[] = [
      {
        id: "srv-user-1",
        role: "user",
        text: "Check me in",
        timestamp: "10:00 AM",
        sentAtMs: 1_700_000_000_000,
        status: "done",
      },
      {
        id: "srv-asst-1",
        serverMessageId: "srv-asst-1",
        role: "assistant",
        text: "I've opened the nearby check-in card so you can pick a place.",
        timestamp: "10:00 AM",
        sentAtMs: 1_700_000_001_000,
        status: "done",
        locationChatProposal: proposal,
        locationSettlement: {
          title: "Checked in nearby",
          status: "Checked in at B-21, Sukhdham Enclave for 30 minutes.",
        },
        locationTextScope: scope,
      },
      {
        id: "local-u-1",
        role: "user",
        text: "2",
        locationReplyFor: PROPOSAL_ID,
        timestamp: "10:01 AM",
        sentAtMs: 1_700_000_002_000,
        status: "done",
      },
      {
        id: "local-a-1",
        role: "assistant",
        text: 'Selected Venue B for 1 hour. Reply "yes" or tap Check in here to confirm.',
        locationChatText: 'Selected Venue B for 1 hour. Reply "yes" or tap Check in here to confirm.',
        locationTextScope: scope,
        locationReplyFor: PROPOSAL_ID,
        timestamp: "10:01 AM",
        sentAtMs: 1_700_000_003_000,
        status: "done",
      },
      {
        id: "local-u-2",
        role: "user",
        text: "B-21, Sukhdham Enclave?",
        locationReplyFor: PROPOSAL_ID,
        timestamp: "10:01 AM",
        sentAtMs: 1_700_000_004_000,
        status: "done",
      },
      {
        id: "local-a-2",
        role: "assistant",
        text: 'Selected B-21, Sukhdham Enclave for 1 hour. Reply "yes" or tap Check in here to confirm.',
        locationChatText:
          'Selected B-21, Sukhdham Enclave for 1 hour. Reply "yes" or tap Check in here to confirm.',
        locationTextScope: scope,
        locationReplyFor: PROPOSAL_ID,
        timestamp: "10:01 AM",
        sentAtMs: 1_700_000_005_000,
        status: "done",
      },
      {
        id: "local-u-3",
        role: "user",
        text: "30 minutes",
        locationReplyFor: PROPOSAL_ID,
        timestamp: "10:02 AM",
        sentAtMs: 1_700_000_006_000,
        status: "done",
      },
      {
        id: "local-a-3",
        role: "assistant",
        text: 'Selected 30 minutes at B-21, Sukhdham Enclave. Reply "yes" or tap Check in here to confirm.',
        locationChatText:
          'Selected 30 minutes at B-21, Sukhdham Enclave. Reply "yes" or tap Check in here to confirm.',
        locationTextScope: scope,
        locationReplyFor: PROPOSAL_ID,
        timestamp: "10:02 AM",
        sentAtMs: 1_700_000_007_000,
        status: "done",
      },
      {
        id: "local-u-4",
        role: "user",
        text: "yes",
        locationReplyFor: PROPOSAL_ID,
        timestamp: "10:02 AM",
        sentAtMs: 1_700_000_008_000,
        status: "done",
      },
      {
        id: "local-a-4",
        role: "assistant",
        text: "Checked in at B-21, Sukhdham Enclave for 30 minutes.",
        locationChatText: "Checked in at B-21, Sukhdham Enclave for 30 minutes.",
        locationTextScope: scope,
        locationReplyFor: PROPOSAL_ID,
        timestamp: "10:02 AM",
        sentAtMs: 1_700_000_009_000,
        status: "done",
      },
    ];

    upsertAgentChatHistoryConversation({
      userId: OWNER_ID,
      conversationId: CONV_ID,
      vaultKey: VAULT_KEY,
      messages: agentMessagesToStoredMessages(liveMessages, CONV_ID),
    });

    // Local Location replies must flush immediately instead of waiting for idle.
    expect(mockEncryptedStore.writeCalls.at(-1)?.immediate).toBe(true);

    // Simulate full browser F5 reload: drop RAM cache while keeping encrypted IndexedDB replica.
    clearAgentChatHistoryCache(OWNER_ID, { includeDevice: false });

    // Server transcript only stores the initial turn and proposal metadata (no local composer turns).
    const serverHistory: AgentChatMessage[] = [
      {
        id: "srv-user-1",
        conversation_id: CONV_ID,
        role: "user",
        status: "complete",
        content: "Check me in",
      },
      {
        id: "srv-asst-1",
        conversation_id: CONV_ID,
        role: "assistant",
        status: "complete",
        content: "I've opened the nearby check-in card so you can pick a place.",
        metadata: {
          locationChatProposal: proposal,
        },
      },
    ];
    mockChatClient.getAgentChatHistory.mockResolvedValueOnce(serverHistory);

    const reloadedStored = await loadAgentChatConversationHistory({
      userId: OWNER_ID,
      conversationId: CONV_ID,
      vaultOwnerToken: "token-1",
      vaultKey: VAULT_KEY,
      force: true,
    });
    const restored = storedMessagesToAgentMessages(reloadedStored);

    expect(restored.map((item) => item.text)).toEqual([
      "Check me in",
      "I've opened the nearby check-in card so you can pick a place.",
      "2",
      'Selected Venue B for 1 hour. Reply "yes" or tap Check in here to confirm.',
      "B-21, Sukhdham Enclave?",
      'Selected B-21, Sukhdham Enclave for 1 hour. Reply "yes" or tap Check in here to confirm.',
      "30 minutes",
      'Selected 30 minutes at B-21, Sukhdham Enclave. Reply "yes" or tap Check in here to confirm.',
      "yes",
      "Checked in at B-21, Sukhdham Enclave for 30 minutes.",
    ]);
    expect(restored[1]?.locationSettlement).toEqual({
      title: "Checked in nearby",
      status: "Checked in at B-21, Sukhdham Enclave for 30 minutes.",
    });

    // Historical rendering strips stale interactive CTA suffixes while keeping receipts intact.
    expect(sanitizeHistoricalLocationText(restored[3]!.locationChatText!)).toBe(
      "Selected Venue B for 1 hour.",
    );
    expect(sanitizeHistoricalLocationText(restored[7]!.locationChatText!)).toBe(
      "Selected 30 minutes at B-21, Sukhdham Enclave.",
    );
    expect(sanitizeHistoricalLocationText(restored[9]!.locationChatText!)).toBe(
      "Checked in at B-21, Sukhdham Enclave for 30 minutes.",
    );
  });

  it("drops local check-in replies and settlement when the server marks the origin turn redacted", async () => {
    const proposal = {
      id: PROPOSAL_ID,
      action: "nearby_check_in" as const,
      conversation: true as const,
    };
    const scope = { ownerId: OWNER_ID, vaultEpoch: 1, conversationId: CONV_ID };
    upsertAgentChatHistoryConversation({
      userId: OWNER_ID,
      conversationId: CONV_ID,
      vaultKey: VAULT_KEY,
      messages: agentMessagesToStoredMessages(
        [
          {
            id: "srv-asst-1",
            serverMessageId: "srv-asst-1",
            role: "assistant",
            text: "",
            timestamp: "10:00 AM",
            status: "done",
            locationChatProposal: proposal,
            locationSettlement: {
              title: "Checked in nearby",
              status: "Checked in at Venue B for 30 minutes.",
            },
            locationTextScope: scope,
          },
          {
            id: "local-u-1",
            role: "user",
            text: "yes",
            locationReplyFor: PROPOSAL_ID,
            timestamp: "10:01 AM",
            status: "done",
          },
        ],
        CONV_ID,
      ),
    });

    clearAgentChatHistoryCache(OWNER_ID, { includeDevice: false });
    mockChatClient.getAgentChatHistory.mockResolvedValueOnce([
      {
        id: "srv-asst-1",
        conversation_id: CONV_ID,
        role: "assistant",
        status: "complete",
        content: "",
        metadata: {
          consentAccessEnded: true,
          locationChatProposal: proposal,
        },
      },
    ]);

    const reloaded = await loadAgentChatConversationHistory({
      userId: OWNER_ID,
      conversationId: CONV_ID,
      vaultOwnerToken: "token-1",
      vaultKey: VAULT_KEY,
      force: true,
    });
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]?.metadata?.locationSettlement).toBeUndefined();
  });

  it("preserveLiveLocationMessages retains locationSettlement during live reconciliation", () => {
    const merged = preserveLiveLocationMessages(
      [
        {
          id: "srv-asst-1",
          role: "assistant",
          locationChatProposal: { id: PROPOSAL_ID },
        },
      ],
      [
        {
          id: "srv-asst-1",
          role: "assistant",
          locationChatProposal: { id: PROPOSAL_ID },
          locationSettlement: {
            title: "Checked in nearby",
            status: "Checked in at Venue B for 30 minutes.",
          },
        },
      ],
      PROPOSAL_ID,
    );
    expect(merged[0]?.locationSettlement).toEqual({
      title: "Checked in nearby",
      status: "Checked in at Venue B for 30 minutes.",
    });
  });

  it("preserves prior origin locationConversationText content when merging a settlement-only update", async () => {
    const proposal = {
      id: PROPOSAL_ID,
      action: "nearby_check_in" as const,
      conversation: true as const,
    };
    upsertAgentChatHistoryConversation({
      userId: OWNER_ID,
      conversationId: CONV_ID,
      vaultKey: VAULT_KEY,
      messages: [
        {
          id: "srv-asst-1",
          conversation_id: CONV_ID,
          role: "assistant",
          status: "complete",
          content: "Checked in at Venue B for 30 minutes.",
          metadata: {
            locationChatProposal: proposal,
            locationConversationText: true,
          },
        },
      ],
    });
    upsertAgentChatHistoryConversation({
      userId: OWNER_ID,
      conversationId: CONV_ID,
      vaultKey: VAULT_KEY,
      messages: [
        {
          id: "srv-asst-1",
          conversation_id: CONV_ID,
          role: "assistant",
          status: "complete",
          content: "Original prose that must not overwrite local conversation text.",
          metadata: {
            locationChatProposal: proposal,
            locationSettlement: {
              title: "Checked in nearby",
              status: "Checked in at Venue B for 30 minutes.",
            },
          },
        },
      ],
    });

    clearAgentChatHistoryCache(OWNER_ID, { includeDevice: false });
    mockChatClient.getAgentChatHistory.mockResolvedValueOnce([
      {
        id: "srv-asst-1",
        conversation_id: CONV_ID,
        role: "assistant",
        status: "complete",
        content: "Original prose that must not overwrite local conversation text.",
        metadata: { locationChatProposal: proposal },
      },
    ]);

    const reloaded = await loadAgentChatConversationHistory({
      userId: OWNER_ID,
      conversationId: CONV_ID,
      vaultOwnerToken: "token-1",
      vaultKey: VAULT_KEY,
      force: true,
    });
    expect(reloaded[0]?.content).toBe("Checked in at Venue B for 30 minutes.");
    expect(reloaded[0]?.metadata?.locationConversationText).toBe(true);
    expect(reloaded[0]?.metadata?.locationSettlement).toEqual({
      title: "Checked in nearby",
      status: "Checked in at Venue B for 30 minutes.",
    });
  });

  it("preserves settled/dismissed proposals across CacheSyncService location mutations and strips Tap-to-confirm CTAs", () => {
    const owner = "owner-cache-sync-settlement";
    const propSettled = "prop-settled-mutation-1";
    const propDismissed = "prop-dismissed-mutation-1";
    discardLocationChatDirectory(owner);

    markLocationProposalSettled(owner, propSettled, {
      title: "Checked in nearby",
      status: "Checked in at Praveen Shiksha Niketan for 30 minutes.",
    });
    markLocationProposalDismissed(owner, propDismissed);

    // Normal location and connection mutations must invalidate the directory cache
    // without wiping active proposal settlement or dismissal receipts.
    CacheSyncService.onOneLocationStateMutated(owner, ["workspace"]);
    CacheSyncService.onConnectionGraphMutated(owner);

    expect(readLocationProposalSettlement(owner, propSettled)).toMatchObject({
      title: "Checked in nearby",
      status: "Checked in at Praveen Shiksha Niketan for 30 minutes.",
    });
    expect(isLocationProposalDismissed(owner, propDismissed)).toBe(true);

    // Security boundary (vault lock / explicit discard) still clears everything.
    discardLocationChatDirectory(owner);
    expect(readLocationProposalSettlement(owner, propSettled)).toBeNull();
    expect(isLocationProposalDismissed(owner, propDismissed)).toBe(false);

    // Tap-only approval tier CTAs without ", or Cancel" must strip cleanly on history restore.
    expect(
      sanitizeHistoricalLocationText(
        "Selected Praveen Shiksha Niketan for 1 hour. Tap Check in here to confirm.",
      ),
    ).toBe("Selected Praveen Shiksha Niketan for 1 hour.");
    expect(
      sanitizeHistoricalLocationText(
        "Selected 30 minutes at Praveen Shiksha Niketan. Tap Check in here to confirm.",
      ),
    ).toBe("Selected 30 minutes at Praveen Shiksha Niketan.");
    expect(sanitizeHistoricalLocationText("Tap Check in here to confirm.")).toBe("");
  });

  it("strips a whole compound confirmation without clipping ordinary prose", () => {
    expect(
      sanitizeHistoricalLocationText(
        "Next up: your nearby check-in. Tap Share & request to confirm both, or Cancel.",
      ),
    ).toBe("Next up: your nearby check-in.");
    expect(sanitizeHistoricalLocationText("Tap Share & request to confirm both, or Cancel.")).toBe("");
    const prose = "Tap the map to confirm your current position.";
    expect(sanitizeHistoricalLocationText(prose)).toBe(prose);
  });

  it("keeps venue details in memory and hydrates only a completion marker", () => {
    const owner = "settled-marker";
    const key = `hussh:loc-settled:v1:${owner}`;
    markLocationProposalSettled(owner, PROPOSAL_ID, {
      title: "Fixture venue",
      status: "Checked in for 37 minutes.",
    });
    const receipt = readLocationProposalSettlement(owner, PROPOSAL_ID);
    expect(receipt?.title).toBe("Fixture venue");
    const saved = sessionStorage.getItem(key);
    expect(JSON.parse(saved!)).toEqual({ [PROPOSAL_ID]: { settledAt: receipt?.settledAt } });
    discardLocationChatDirectory(owner);
    sessionStorage.setItem(key, saved!);
    expect(readLocationProposalSettlement(owner, PROPOSAL_ID)).toEqual({
      status: "Location action completed.",
      settledAt: receipt?.settledAt,
    });
    discardLocationChatDirectory(owner);
  });

  it("scrubs legacy detail on hydration and clears only the affected owner on lock or logout", () => {
    const owner = "legacy-location";
    const other = "other-location";
    const key = `hussh:loc-settled:v1:${owner}`;
    const otherKey = `hussh:loc-dismissed:v1:${other}`;
    sessionStorage.setItem(key, JSON.stringify({ [PROPOSAL_ID]: { status: "Venue", settledAt: 42 } }));
    sessionStorage.setItem(otherKey, JSON.stringify([PROPOSAL_ID]));
    expect(readLocationProposalSettlement(owner, PROPOSAL_ID)?.status).toBe("Location action completed.");
    expect(sessionStorage.getItem(key)).not.toContain("Venue");
    CacheSyncService.onVaultStateChanged(owner);
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(readLocationProposalSettlement(owner, PROPOSAL_ID)).toBeNull();
    expect(sessionStorage.getItem(otherKey)).not.toBeNull();
    CacheSyncService.onAuthSignedOut(other);
    expect(sessionStorage.getItem(otherKey)).toBeNull();
    expect(isLocationProposalDismissed(other, PROPOSAL_ID)).toBe(false);
  });

  it("sweeps unhydrated receipts across owners on global discard without clearing unrelated keys", () => {
    const keys = ["hussh:loc-settled:v1:cold-a", "hussh:loc-dismissed:v1:cold-b"];
    for (const key of keys) sessionStorage.setItem(key, "[]");
    sessionStorage.setItem("unrelated-location", "keep");
    discardAllLocationChatDirectories();
    for (const key of keys) expect(sessionStorage.getItem(key)).toBeNull();
    expect(sessionStorage.getItem("unrelated-location")).toBe("keep");
    sessionStorage.removeItem("unrelated-location");
  });

  it("never resumes proposals that ran by themselves while keeping waiting reviews resumable", async () => {
    expect(
      isResumableWaitingLocationProposal({ action: "manage_links", autoExecute: true }),
    ).toBe(false);
    expect(
      isResumableWaitingLocationProposal({ action: "withdraw_request", autoExecute: true }),
    ).toBe(false);
    expect(
      isResumableWaitingLocationProposal({ action: "manage_settings", autoExecute: true }),
    ).toBe(false);
    expect(
      isResumableWaitingLocationProposal({ action: "share_live", autoExecute: true }),
    ).toBe(false);
    for (const action of [
      "manage_links",
      "withdraw_request",
      "manage_settings",
      "sms_contacts",
      "manage_circles",
      "invite_to_one",
      "share_live",
      "ask",
      "share_public",
    ]) {
      expect(isResumableWaitingLocationProposal({ action })).toBe(true);
      expect(isResumableWaitingLocationProposal({ action, autoExecute: false })).toBe(true);
    }
    expect(
      isResumableWaitingLocationProposal({ action: "set_duration", autoExecute: true }),
    ).toBe(true);
    expect(
      isResumableWaitingLocationProposal({ action: "set_duration" }),
    ).toBe(true);

    // Round-trip a settled manage_links revoke turn through encrypted history cache & reload.
    const revokeProposalId = "22222222-3333-4444-8555-666666666666";
    const scope = { ownerId: OWNER_ID, vaultEpoch: 1, conversationId: CONV_ID };
    const revokeMessages: AgentMessage[] = [
      {
        id: "srv-user-revoke",
        role: "user",
        text: "Revoke my public location link",
        timestamp: "5:45 PM",
        sentAtMs: 1_700_000_010_000,
        status: "done",
      },
      {
        id: "srv-asst-revoke",
        serverMessageId: "srv-asst-revoke",
        role: "assistant",
        text: "Revoked 1 public location link. Your private shares remain active.",
        locationChatText: "Revoked 1 public location link. Your private shares remain active.",
        locationTextScope: scope,
        locationChatProposal: {
          id: revokeProposalId,
          action: "manage_links",
          autoExecute: true,
          stopAll: true,
        },
        locationSettlement: {
          title: "Public link revoked",
          status: "Revoked 1 public location link. Your private shares remain active.",
        },
        timestamp: "5:45 PM",
        sentAtMs: 1_700_000_011_000,
        status: "done",
      },
    ];
    const stored = agentMessagesToStoredMessages(revokeMessages, CONV_ID);
    upsertAgentChatHistoryConversation({
      userId: OWNER_ID,
      conversationId: CONV_ID,
      vaultKey: VAULT_KEY,
      messages: stored,
    });
    await vi.waitFor(() => {
      expect(mockEncryptedStore.records.size).toBeGreaterThan(0);
    });
    const serverRevokeHistory: AgentChatMessage[] = [
      {
        id: "srv-user-revoke",
        conversation_id: CONV_ID,
        role: "user",
        content: "Revoke my public location link",
        status: "complete",
        created_at: "2026-12-25T12:00:00Z",
      },
      {
        id: "srv-asst-revoke",
        conversation_id: CONV_ID,
        role: "assistant",
        content: "Checking your active public links…",
        status: "complete",
        created_at: "2026-12-25T12:00:01Z",
        metadata: {
          locationChatProposal: {
            id: revokeProposalId,
            action: "manage_links",
            autoExecute: true,
            stopAll: true,
          },
        },
      },
    ];
    mockChatClient.getAgentChatHistory.mockResolvedValueOnce(serverRevokeHistory);
    clearAgentChatHistoryCache(OWNER_ID, { includeDevice: false });
    const reloaded = await loadAgentChatConversationHistory({
      userId: OWNER_ID,
      conversationId: CONV_ID,
      vaultOwnerToken: "tok-reload",
      vaultKey: VAULT_KEY,
      force: true,
    });
    const hydrated = storedMessagesToAgentMessages(reloaded);
    const asst = hydrated.find((m) => m.id === "srv-asst-revoke");
    expect(asst?.text).toBe("Revoked 1 public location link. Your private shares remain active.");
    expect(asst?.locationSettlement?.status).toBe(
      "Revoked 1 public location link. Your private shares remain active.",
    );
    expect(isResumableWaitingLocationProposal(asst?.locationChatProposal)).toBe(false);
  });
});
