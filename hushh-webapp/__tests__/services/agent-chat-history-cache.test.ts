import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  history: vi.fn(),
  resourceEvent: vi.fn(),
  warmupEvent: vi.fn(),
}));

vi.mock("@/lib/services/agent-chat-client", () => ({
  listAgentChatConversations: mocks.list,
  getAgentChatHistory: mocks.history,
}));

vi.mock("@/lib/observability/client", () => ({
  trackCacheResourceResolved: mocks.resourceEvent,
  trackWarmupCompleted: mocks.warmupEvent,
}));

import {
  publishPendingAuthSessionIdentity,
  publishValidatedAuthSessionPrincipal,
} from "@/lib/auth/session-owner";
import {
  clearAgentChatHistoryCache,
  evictInMemoryAgentChatHistoryForTests,
  hydrateAgentChatHistoryFromEncryptedCache,
  loadAgentChatConversationHistory,
  loadOlderAgentChatConversationHistory,
  patchAgentChatHistoryConversation,
  peekAgentChatConversationMessages,
  peekAgentChatHistoryCache,
  pendingAgentChatHistoryWarmup,
  upsertAgentChatHistoryConversation,
  warmAgentChatHistoryCache,
  isAgentChatHistorySnapshotCurrent,
} from "@/lib/agent/agent-chat-history-cache";
import { AGENT_CHAT_HISTORY_INVALIDATED_EVENT } from "@/lib/agent/agent-chat-history-events";
import { ownsLocationTranscript } from "@/lib/agent/main-chat-location-conversation";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import {
  deleteEncryptedOwnerUiRecords,
  flushEncryptedOwnerUiWritesForTests,
  inspectRawMemoryUiCacheForTests,
  readEncryptedOwnerUiRecord,
  writeEncryptedOwnerUiRecord,
} from "@/lib/storage/encrypted-owner-ui-cache";

const conversation = {
  id: "conversation-1",
  title: "Portfolio review",
  status: "active",
  message_count: 2,
  created_at: "2026-07-20T00:00:00Z",
  updated_at: "2026-07-20T00:00:00Z",
  last_message_at: "2026-07-20T00:00:00Z",
};

const messages = [
  {
    id: "message-1",
    conversation_id: "conversation-1",
    role: "user",
    status: "complete",
    content: "Review my portfolio",
    created_at: "2026-07-20T00:00:00Z",
  },
];

describe("agent chat history memory cache", () => {
  it("retains device-confirmed replies only for a Location origin still present in this owner's server history", async () => {
    const input = { userId: "owner", conversationId: conversation.id, vaultOwnerToken: "owner-token", vaultKey: "c2".repeat(32), force: true };
    const proposal = { id: "origin", action: "share_live" as const, conversation: true as const };
    const review = { id: "review", conversation_id: conversation.id, role: "assistant" as const, status: "complete" as const,
      content: "Share with Maya for 30 min?", metadata: { locationChatProposal: proposal, locationConversationText: true } };
    const receipt = { ...review, id: "receipt", content: "Shared with Maya for 30 min.", metadata: { locationReplyFor: proposal.id, locationConversationText: true } };
    upsertAgentChatHistoryConversation({ ...input, messages: [review, receipt] });
    const remote = { ...review, content: "Review Location.", metadata: { locationChatProposal: proposal } };
    mocks.history.mockResolvedValueOnce([remote]);
    expect(await loadAgentChatConversationHistory(input)).toEqual([review, receipt]);
    const page = Object.assign([...messages], { _pageMeta: { hasMore: true, oldestCursor: "next" } });
    mocks.history.mockResolvedValueOnce(page);
    expect(await loadAgentChatConversationHistory(input)).toEqual([...page]);
    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests();
    await hydrateAgentChatHistoryFromEncryptedCache(input);
    mocks.history.mockResolvedValueOnce([remote]);
    expect(await loadOlderAgentChatConversationHistory(input)).toEqual([review, receipt]);
    mocks.history.mockResolvedValueOnce(page);
    await loadAgentChatConversationHistory(input);
    const redacted = { ...remote, content: "", metadata: { ...remote.metadata, consentAccessEnded: true } };
    mocks.history.mockResolvedValueOnce([redacted]);
    expect(await loadOlderAgentChatConversationHistory(input)).toEqual([redacted]);
    mocks.history.mockResolvedValueOnce([]);
    expect(await loadAgentChatConversationHistory(input)).toEqual([]);
    const authored = { ownerId: "owner", vaultEpoch: 7, conversationId: input.conversationId };
    expect(ownsLocationTranscript(authored, "other-owner", 7, input.conversationId)).toBe(false);
    expect(ownsLocationTranscript(authored, "owner", 8, input.conversationId)).toBe(false);
    expect(ownsLocationTranscript(authored, "owner", 7, "other-chat")).toBe(false);
  });

  beforeEach(() => {
    clearAgentChatHistoryCache();
    vi.clearAllMocks();
    mocks.list.mockReset().mockResolvedValue([conversation]);
    mocks.history.mockResolvedValue(messages);
  });

  it.each(["idle", "locked first", "page hidden first"])("saves an opened chat to the device after it shows: %s", async (when) => {
    const vaultKey = "ab".repeat(32);
    const input = { userId: "user-idle", vaultOwnerToken: "token", vaultKey, conversationId: conversation.id };
    let idle = () => {};
    vi.stubGlobal("requestIdleCallback", (run: () => void) => { idle = run; return 1; });
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      expect(await loadAgentChatConversationHistory(input)).toEqual(messages);
      expect(encode).not.toHaveBeenCalled();
      if (when === "locked first") clearAgentChatHistoryCache(input.userId, { includeDevice: false });
      if (when === "page hidden first") window.dispatchEvent(new Event("pagehide"));
      else idle();
      await flushEncryptedOwnerUiWritesForTests();
      evictInMemoryAgentChatHistoryForTests();
      await hydrateAgentChatHistoryFromEncryptedCache(input);
      expect(peekAgentChatConversationMessages(input.userId, conversation.id))
        .toEqual(when === "locked first" ? null : messages);
    } finally {
      encode.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("does not treat a transcript-only cache as a fresh empty conversation list", async () => {
    const input = { userId: "direct-open", vaultOwnerToken: "token", vaultKey: "", conversationId: conversation.id };
    await loadAgentChatConversationHistory(input);
    expect(peekAgentChatHistoryCache(input.userId)?.isFresh).toBe(false);
    expect((await warmAgentChatHistoryCache(input)).conversations).toEqual([conversation]);
    expect(mocks.list).toHaveBeenCalledOnce();
    expect(mocks.history).toHaveBeenCalledOnce();
  });

  it("preserves the encrypted list when a direct transcript opens first after reload", async () => {
    const input = { userId: "reload-open", vaultOwnerToken: "token", vaultKey: "ce".repeat(32), conversationId: conversation.id };
    const rows = [conversation, { ...conversation, id: "another-chat" }];
    mocks.list.mockResolvedValueOnce(rows);
    await warmAgentChatHistoryCache(input);
    await loadAgentChatConversationHistory(input);
    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests(input.userId);

    await loadAgentChatConversationHistory(input);
    expect(peekAgentChatHistoryCache(input.userId)?.conversations).toEqual(rows);
    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests(input.userId);
    expect((await hydrateAgentChatHistoryFromEncryptedCache(input))?.conversations).toEqual(rows);
  });

  it("lets unlock paint before encrypted restore and shares its list request with workspace revalidation", async () => {
    const input = { userId: "resume", vaultOwnerToken: "token", vaultKey: "ae".repeat(32) };
    await warmAgentChatHistoryCache(input);
    await loadAgentChatConversationHistory({ ...input, conversationId: conversation.id });
    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests(input.userId);
    mocks.list.mockClear();
    mocks.history.mockClear();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    try {
      const restore = hydrateAgentChatHistoryFromEncryptedCache(input);
      const warm = warmAgentChatHistoryCache(input);
      expect(hydrateAgentChatHistoryFromEncryptedCache(input)).toBe(restore);
      expect(frames).toHaveLength(1);
      expect(mocks.list).not.toHaveBeenCalled();
      frames.shift()!(0);
      expect((await restore)?.latestMessages).toEqual(messages);
      expect(warmAgentChatHistoryCache({ ...input, force: true })).toBe(warm);
      expect(mocks.list).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      frames.shift()!(16);
      expect((await warm).conversations).toEqual([conversation]);
      expect(mocks.list).toHaveBeenCalledTimes(1);
      expect(mocks.history).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])("gives a cold thread switch a paint before fetching (locked=%s)", async (locked) => {
    const input = { userId: "switch", vaultOwnerToken: "token", vaultKey: "synthetic-key",
      conversationId: conversation.id, force: true };
    let paint!: FrameRequestCallback;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { paint = callback; return 1; });
    try {
      const pending = Promise.all([loadAgentChatConversationHistory(input), loadAgentChatConversationHistory(input)]);
      await Promise.resolve();
      expect(mocks.history).not.toHaveBeenCalled();
      if (locked) clearAgentChatHistoryCache(input.userId);
      paint(0);
      if (locked) {
        await expect(pending).rejects.toThrow("cache was invalidated");
        expect(mocks.history).not.toHaveBeenCalled();
      } else {
        await expect(pending).resolves.toEqual([messages, messages]);
        expect(mocks.history).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("single-flights list warming and warms the latest history independently", async () => {
    const input = { userId: "user-1", vaultOwnerToken: "token" };
    const warming = warmAgentChatHistoryCache(input);
    expect(pendingAgentChatHistoryWarmup(input.userId)).toBe(warming);
    expect(pendingAgentChatHistoryWarmup("other-owner")).toBeUndefined();
    const [first, joined] = await Promise.all([warming, warmAgentChatHistoryCache(input)]);
    expect(pendingAgentChatHistoryWarmup(input.userId)).toBeUndefined();

    expect(first.conversations).toEqual([conversation]);
    expect(joined).toEqual(first);
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.history).toHaveBeenCalledTimes(1);
    await loadAgentChatConversationHistory({ ...input, conversationId: conversation.id });

    await warmAgentChatHistoryCache(input);
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(peekAgentChatHistoryCache("user-1")?.latestConversationId).toBe(
      "conversation-1",
    );
  });

  it("shows the conversation list while the newest transcript is still pending", async () => {
    let resolveHistory: ((value: typeof messages) => void) | undefined;
    mocks.history.mockImplementationOnce(() => new Promise<typeof messages>((resolve) => {
      resolveHistory = resolve;
    }));
    const input = { userId: "user-1", vaultOwnerToken: "token" };
    const result = await warmAgentChatHistoryCache(input);
    expect(result.conversations).toEqual([conversation]);
    expect(result.latestMessages).toEqual([]);
    expect(peekAgentChatHistoryCache(input.userId)?.conversations).toEqual([conversation]);
    resolveHistory?.(messages);
    await loadAgentChatConversationHistory({ ...input, conversationId: conversation.id });
    expect(peekAgentChatHistoryCache(input.userId)?.latestMessages).toEqual(messages);
  });

  it("cannot restore a late transcript after vault lock", async () => {
    let resolveHistory: ((value: typeof messages) => void) | undefined;
    mocks.history.mockImplementationOnce(() => new Promise<typeof messages>((resolve) => {
      resolveHistory = resolve;
    }));
    await warmAgentChatHistoryCache({ userId: "user-1", vaultOwnerToken: "token" });
    clearAgentChatHistoryCache("user-1");
    resolveHistory?.(messages);
    await vi.waitFor(() => expect(peekAgentChatHistoryCache("user-1")).toBeNull());
  });

  it("loads non-latest conversations lazily and clears protected history on lock", async () => {
    await warmAgentChatHistoryCache({ userId: "user-1", vaultOwnerToken: "token" });
    mocks.history.mockClear();
    mocks.history.mockResolvedValue([{ ...messages[0], id: "message-2" }]);

    const loaded = await loadAgentChatConversationHistory({
      userId: "user-1",
      conversationId: "conversation-2",
      vaultOwnerToken: "token",
    });
    expect(loaded[0]?.id).toBe("message-2");
    expect(mocks.history).toHaveBeenCalledTimes(1);

    clearAgentChatHistoryCache("user-1");
    expect(peekAgentChatHistoryCache("user-1")).toBeNull();
  });

  it("does not let a late unlock warmup repopulate history after vault lock", async () => {
    let resolveList: ((value: (typeof conversation)[]) => void) | null = null;
    mocks.list.mockImplementationOnce(
      () =>
        new Promise<(typeof conversation)[]>((resolve) => {
          resolveList = resolve;
        }),
    );

    const warming = warmAgentChatHistoryCache({
      userId: "user-1",
      vaultOwnerToken: "token",
    });
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    clearAgentChatHistoryCache("user-1");
    resolveList?.([conversation]);

    await expect(warming).rejects.toThrow("cache was invalidated");
    expect(peekAgentChatHistoryCache("user-1")).toBeNull();
    expect(mocks.history).not.toHaveBeenCalled();
  });

  it("clears a protected snapshot when a consent mutation invalidates Chat history", async () => {
    await warmAgentChatHistoryCache({ userId: "user-1", vaultOwnerToken: "token" });
    expect(peekAgentChatHistoryCache("user-1")).not.toBeNull();

    window.dispatchEvent(new CustomEvent(AGENT_CHAT_HISTORY_INVALIDATED_EVENT, {
      detail: { userId: "user-1" },
    }));

    expect(peekAgentChatHistoryCache("user-1")).toBeNull();
  });

  it("retains expired presentation while one refresh waits, and fences captured snapshots on invalidation", async () => {
    const input = { userId: "user-1", vaultOwnerToken: "token", vaultKey: "synthetic-key" };
    await warmAgentChatHistoryCache(input);
    await loadAgentChatConversationHistory({ ...input, conversationId: conversation.id });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 1000);
    try {
      const retained = peekAgentChatHistoryCache(input.userId)!;
      expect(retained.isFresh).toBe(false);
      expect(retained.latestMessages).toEqual(messages);
      expect(isAgentChatHistorySnapshotCurrent(input.userId, retained)).toBe(true);
      expect(isAgentChatHistorySnapshotCurrent("other-owner", retained)).toBe(false);
      let settle!: (value: typeof conversation[]) => void;
      mocks.list.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
      const refresh = warmAgentChatHistoryCache({ ...input, force: true });
      const joined = warmAgentChatHistoryCache({ ...input, force: true });
      expect(refresh).toBe(joined);
      expect(peekAgentChatHistoryCache(input.userId)?.latestMessages).toEqual(messages);
      clearAgentChatHistoryCache(input.userId);
      expect(isAgentChatHistorySnapshotCurrent(input.userId, retained)).toBe(false);
      settle([conversation]);
      await expect(refresh).rejects.toThrow("cache was invalidated");
      expect(peekAgentChatHistoryCache(input.userId)).toBeNull();
    } finally { clock.mockRestore(); }
  });

  it.each([false, true])("reads back a rename once behind a pending list (forced=%s)", async (force) => {
    const input = { userId: "rename-owner", vaultOwnerToken: "token", vaultKey: "ac".repeat(32) };
    const renamed = { ...conversation, title: "Renamed" };
    let stale!: (value: typeof conversation[]) => void;
    let fresh!: (value: typeof conversation[]) => void;
    mocks.list.mockImplementationOnce(() => new Promise(resolve => { stale = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { fresh = resolve; }));
    const earlier = warmAgentChatHistoryCache({ ...input, force });
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    const readers = Array.from({ length: 8 }, () => warmAgentChatHistoryCache({ ...input, force: true }));
    expect(mocks.list).toHaveBeenCalledTimes(1);
    stale([conversation]);
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2), { timeout: 500 });
    expect(peekAgentChatHistoryCache(input.userId)).toBeNull();
    expect(mocks.history).not.toHaveBeenCalled();
    fresh([renamed]);
    for (const result of await Promise.all([earlier, ...readers])) {
      expect(result.conversations).toEqual([renamed]);
    }
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.history).toHaveBeenCalledTimes(1);
    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests(input.userId);
    expect((await hydrateAgentChatHistoryFromEncryptedCache(input))?.conversations).toEqual([renamed]);
  });

  it("uses the newer readback after an obsolete request fails and propagates readback errors", async () => {
    const input = { userId: "rename-failure", vaultOwnerToken: "token", vaultKey: "synthetic-key" };
    let rejectFirst!: (error: Error) => void;
    mocks.list.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
      .mockRejectedValueOnce(new Error("readback failed"));
    const earlier = warmAgentChatHistoryCache(input);
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    const refresh = warmAgentChatHistoryCache({ ...input, force: true });
    rejectFirst(new Error("obsolete request"));
    await expect(Promise.all([earlier, refresh])).rejects.toThrow("readback failed");
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(peekAgentChatHistoryCache(input.userId)).toBeNull();
    expect(mocks.history).not.toHaveBeenCalled();
    await expect(warmAgentChatHistoryCache(input)).resolves.toMatchObject({ conversations: [conversation] });
  });

  it("cancels queued rename readback on lock without borrowing the next session", async () => {
    const input = { userId: "locked", vaultOwnerToken: "token", vaultKey: "synthetic-key" };
    let stale!: (value: typeof conversation[]) => void;
    mocks.list.mockImplementationOnce(() => new Promise(resolve => { stale = resolve; }));
    const earlier = warmAgentChatHistoryCache(input);
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    const refresh = warmAgentChatHistoryCache({ ...input, force: true });
    clearAgentChatHistoryCache(input.userId);
    stale([conversation]);
    await expect(Promise.all([earlier, refresh])).rejects.toThrow("cache was invalidated");
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(peekAgentChatHistoryCache(input.userId)).toBeNull();
  });

  it("prefetches only Main and restores its transcript from RAM and encrypted storage ahead of a newer chat", async () => {
    const mainChat = { ...conversation, id: "conv-main", title: "Home", is_main_chat: true };
    const side1 = { ...conversation, id: "conv-side-1", title: "  oNe ", is_main_chat: false };
    const side2 = { ...conversation, id: "conv-side-2", title: "Tax planning" };
    mocks.list.mockResolvedValue([side1, mainChat, side2]);
    const mainMessages = [{ ...messages[0], conversation_id: mainChat.id }];
    mocks.history.mockResolvedValue(mainMessages);

    const input = { userId: "user-main", vaultOwnerToken: "token", vaultKey: "ac".repeat(32) };
    const cold = await warmAgentChatHistoryCache(input);
    expect(cold.latestConversationId).toBe(mainChat.id);
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(mocks.history).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv-main" }),
    );

    await loadAgentChatConversationHistory({ ...input, conversationId: mainChat.id });
    mocks.history.mockClear();
    await warmAgentChatHistoryCache({ ...input, force: true });
    upsertAgentChatHistoryConversation({
      ...input,
      conversationId: side1.id,
      messages: [{
        id: "side-message",
        conversation_id: side1.id,
        role: "user",
        status: "complete",
        content: "Newer chat",
      }],
    });
    const expected = { latestConversationId: mainChat.id, latestMessages: mainMessages };
    const warm = await warmAgentChatHistoryCache(input);
    expect(warm.conversations[0].id).toBe(side1.id);
    expect(warm).toMatchObject(expected);

    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests(input.userId);
    const restored = await hydrateAgentChatHistoryFromEncryptedCache(input);
    expect(restored?.conversations[0].id).toBe(side1.id);
    expect(restored).toMatchObject(expected);
    // Main chat is already cached; force-refreshing the sidebar list must not
    // fan out parallel GET /history calls across conversations.
    expect(mocks.history).not.toHaveBeenCalled();
  });

  it("seals chat history into encrypted owner UI storage with zero plaintext on disk and hydrates across reload", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "a1".repeat(32);
    const wrongVaultKey = "b2".repeat(32);
    const input = { userId: "user-enc-1", vaultOwnerToken: "token", vaultKey: realVaultKey };

    await warmAgentChatHistoryCache(input);
    await loadAgentChatConversationHistory({ ...input, conversationId: conversation.id });
    await flushEncryptedOwnerUiWritesForTests();
    expect(inspectRawMemoryUiCacheForTests().has("user-enc-1::chat-history:v1")).toBe(true);

    const rawRecord = inspectRawMemoryUiCacheForTests().get("user-enc-1::chat-history:v1")!;
    const serializedRaw = JSON.stringify(rawRecord);
    expect(serializedRaw).not.toContain("Portfolio review");
    expect(serializedRaw).not.toContain("Review my portfolio");

    // Simulate browser reload: RAM map is empty, encrypted replica remains.
    evictInMemoryAgentChatHistoryForTests("user-enc-1");
    expect(peekAgentChatHistoryCache("user-enc-1")).toBeNull();

    // Negative control: wrong vault key refuses authenticated decryption.
    const refusedWrongKey = await hydrateAgentChatHistoryFromEncryptedCache({
      userId: "user-enc-1",
      vaultKey: wrongVaultKey,
    });
    expect(refusedWrongKey).toBeNull();

    // Positive hydration: restores conversations + latest messages with isFresh=false for background sync.
    const hydrated = await hydrateAgentChatHistoryFromEncryptedCache({
      userId: "user-enc-1",
      vaultKey: realVaultKey,
    });
    expect(hydrated).not.toBeNull();
    expect(hydrated!.isFresh).toBe(false);
    expect(hydrated!.conversations).toEqual([conversation]);
    expect(hydrated!.latestMessages).toEqual(messages);

    // Idle/vault lock (includeDevice: false) drops RAM while preserving encrypted IDB replica.
    clearAgentChatHistoryCache("user-enc-1", { includeDevice: false });
    expect(peekAgentChatHistoryCache("user-enc-1")).toBeNull();
    expect(inspectRawMemoryUiCacheForTests().has("user-enc-1::chat-history:v1")).toBe(true);
    const restoredAfterLock = await hydrateAgentChatHistoryFromEncryptedCache({
      userId: "user-enc-1",
      vaultKey: realVaultKey,
    });
    expect(restoredAfterLock?.conversations).toEqual([conversation]);

    // Explicit sign-out (includeDevice: true) wipes encrypted replica.
    clearAgentChatHistoryCache("user-enc-1", { includeDevice: true });
    await vi.waitFor(() => {
      expect(inspectRawMemoryUiCacheForTests().has("user-enc-1::chat-history:v1")).toBe(false);
    });
  });

  it("retains encrypted chat history across pending auth reload and wipes on confirmed owner switch", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "d4".repeat(32);
    publishValidatedAuthSessionPrincipal({
      firebaseUid: "firebase-a",
      ownerId: "owner-a",
      accountGeneration: 1,
    });
    const input = { userId: "owner-a", vaultOwnerToken: "token", vaultKey: realVaultKey };
    await warmAgentChatHistoryCache(input);
    await loadAgentChatConversationHistory({ ...input, conversationId: conversation.id });
    await flushEncryptedOwnerUiWritesForTests();
    expect(inspectRawMemoryUiCacheForTests().has("owner-a::chat-history:v1")).toBe(true);

    // Reload: RAM is empty and auth enters pending state before principal validation.
    evictInMemoryAgentChatHistoryForTests("owner-a");
    publishPendingAuthSessionIdentity("firebase-a");
    expect(inspectRawMemoryUiCacheForTests().has("owner-a::chat-history:v1")).toBe(true);

    publishValidatedAuthSessionPrincipal({
      firebaseUid: "firebase-a",
      ownerId: "owner-a",
      accountGeneration: 1,
    });
    const hydrated = await hydrateAgentChatHistoryFromEncryptedCache({
      userId: "owner-a",
      vaultKey: realVaultKey,
    });
    expect(hydrated).not.toBeNull();
    expect(hydrated!.isFresh).toBe(false);
    expect(hydrated!.conversations).toEqual([conversation]);
    expect(hydrated!.latestMessages).toEqual(messages);

    // Confirmed switch to a different validated owner wipes prior owner encrypted IDB.
    publishValidatedAuthSessionPrincipal({
      firebaseUid: "firebase-b",
      ownerId: "owner-b",
      accountGeneration: 1,
    });
    await vi.waitFor(() => {
      expect(inspectRawMemoryUiCacheForTests().has("owner-a::chat-history:v1")).toBe(false);
    });
    publishValidatedAuthSessionPrincipal(null);
  });

  it("fences encrypted owner UI records against cross-owner or cross-namespace AAD substitution", async () => {
    await deleteEncryptedOwnerUiRecords();
    const vaultKey = "c3".repeat(32);
    await writeEncryptedOwnerUiRecord({
      ownerId: "owner-a",
      vaultKey,
      namespace: "files:list:root:live",
      value: { entries: [{ id: "file-secret", name: "tax-return.pdf" }], cursor: "", chunkBytes: 65536 },
    });

    const raw = inspectRawMemoryUiCacheForTests().get("owner-a::files:list:root:live")!;
    expect(JSON.stringify(raw)).not.toContain("tax-return.pdf");

    // Attempt to read under another owner or namespace fails AEAD authentication even if copied.
    const forged = await readEncryptedOwnerUiRecord({
      ownerId: "owner-b",
      vaultKey,
      namespace: "files:list:root:live",
    });
    expect(forged).toBeNull();

    const genuine = await readEncryptedOwnerUiRecord<{ entries: Array<{ name: string }> }>({
      ownerId: "owner-a",
      vaultKey,
      namespace: "files:list:root:live",
    });
    expect(genuine?.value.entries[0]?.name).toBe("tax-return.pdf");
  });

  it("purges stale non-current owner IDB records after a cold reload when a different owner validates", async () => {
    await deleteEncryptedOwnerUiRecords();
    const vaultKeyA = "a9".repeat(32);
    publishValidatedAuthSessionPrincipal({
      firebaseUid: "firebase-a",
      ownerId: "owner-a",
      accountGeneration: 1,
    });
    await warmAgentChatHistoryCache({
      userId: "owner-a",
      vaultOwnerToken: "token-a",
      vaultKey: vaultKeyA,
    });
    await flushEncryptedOwnerUiWritesForTests();
    expect(inspectRawMemoryUiCacheForTests().has("owner-a::chat-history:v1")).toBe(true);

    // Simulate cold reload where RAM maps are cleared without calling sign-out.
    evictInMemoryAgentChatHistoryForTests("owner-a");
    publishPendingAuthSessionIdentity("firebase-b");
    expect(inspectRawMemoryUiCacheForTests().has("owner-a::chat-history:v1")).toBe(true);

    // Validating owner-b must still purge owner-a::chat-history:v1 from encrypted IDB.
    publishValidatedAuthSessionPrincipal({
      firebaseUid: "firebase-b",
      ownerId: "owner-b",
      accountGeneration: 2,
    });
    await vi.waitFor(() => {
      expect(inspectRawMemoryUiCacheForTests().has("owner-a::chat-history:v1")).toBe(false);
    });
    publishValidatedAuthSessionPrincipal(null);
  });

  it("preserves encrypted IDB chat-history:v1 across invalidation events and CacheSyncService.onConsentMutated", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "e6".repeat(32);
    const userId = "user-invalidate-preserve";
    const input = { userId, vaultOwnerToken: "token", vaultKey: realVaultKey };

    await warmAgentChatHistoryCache(input);
    await loadAgentChatConversationHistory({ ...input, conversationId: conversation.id });
    await flushEncryptedOwnerUiWritesForTests();
    expect(inspectRawMemoryUiCacheForTests().has(`${userId}::chat-history:v1`)).toBe(true);

    window.dispatchEvent(
      new CustomEvent(AGENT_CHAT_HISTORY_INVALIDATED_EVENT, {
        detail: { userId },
      }),
    );
    expect(peekAgentChatHistoryCache(userId)).toBeNull();
    expect(inspectRawMemoryUiCacheForTests().has(`${userId}::chat-history:v1`)).toBe(true);

    CacheSyncService.onConsentMutated(userId);
    await flushEncryptedOwnerUiWritesForTests();
    expect(peekAgentChatHistoryCache(userId)).toBeNull();
    expect(inspectRawMemoryUiCacheForTests().has(`${userId}::chat-history:v1`)).toBe(true);

    const hydrated = await hydrateAgentChatHistoryFromEncryptedCache({
      userId,
      vaultKey: realVaultKey,
    });
    expect(hydrated).not.toBeNull();
    expect(hydrated!.isFresh).toBe(false);
    expect(hydrated!.conversations).toEqual([conversation]);
    expect(hydrated!.latestMessages).toEqual(messages);
  });

  it("preserves persisted messagesByConversation in RAM and IDB when warmAgentChatHistoryCache races with hydration", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "f7".repeat(32);
    const userId = "user-warm-hydrate-race";
    const input = { userId, vaultOwnerToken: "token", vaultKey: realVaultKey };

    await warmAgentChatHistoryCache(input);
    await loadAgentChatConversationHistory({ ...input, conversationId: conversation.id });
    await flushEncryptedOwnerUiWritesForTests();

    evictInMemoryAgentChatHistoryForTests(userId);
    mocks.list.mockResolvedValueOnce([conversation]);
    // Do not pre-resolve history during warm; force any message retention to come from IDB.
    mocks.history.mockResolvedValueOnce([]);

    const [warmResult, hydratedResult] = await Promise.all([
      warmAgentChatHistoryCache(input),
      hydrateAgentChatHistoryFromEncryptedCache({ userId, vaultKey: realVaultKey }),
    ]);
    await flushEncryptedOwnerUiWritesForTests();

    expect(hydratedResult).not.toBeNull();
    expect(warmResult.conversations).toEqual([conversation]);
    expect(warmResult.latestMessages).toEqual(messages);
    expect(peekAgentChatHistoryCache(userId)?.latestMessages).toEqual(messages);

    // Re-evict RAM and verify IDB still holds the full transcript.
    evictInMemoryAgentChatHistoryForTests(userId);
    const reloaded = await hydrateAgentChatHistoryFromEncryptedCache({
      userId,
      vaultKey: realVaultKey,
    });
    expect(reloaded?.conversations).toEqual([conversation]);
    expect(reloaded?.latestMessages).toEqual(messages);
  });

  it("keeps the private opening out of the optimistic title and restores a refined title", async () => {
    const userId = "title-owner";
    const vaultKey = "e1".repeat(32);
    await deleteEncryptedOwnerUiRecords();
    await warmAgentChatHistoryCache({ userId, vaultOwnerToken: "token", vaultKey });
    const thread = { ...conversation, id: "conv-titles", is_main_chat: false };
    const opening = { ...messages[0], role: "user" as const, content: "Hello, How can you help me today?" };
    const upsert = () => upsertAgentChatHistoryConversation({
      userId, vaultKey, conversationId: thread.id, messages: [opening],
    });
    upsert();
    expect(peekAgentChatHistoryCache(userId)?.conversations.find(row => row.id === thread.id)?.title)
      .toBe("New chat");
    mocks.list.mockResolvedValueOnce([{ ...thread, title: "Day Brief Preferences" }]);
    await warmAgentChatHistoryCache({ userId, vaultOwnerToken: "token", vaultKey, force: true });
    upsert();
    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests(userId);
    const reloaded = await hydrateAgentChatHistoryFromEncryptedCache({ userId, vaultKey });
    expect(reloaded?.conversations.find(row => row.id === thread.id)?.title)
      .toBe("Day Brief Preferences");
  });

  it("propagates server focused_count beyond the 20-row cap and increments optimistically on new separate chats", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "c3".repeat(32);
    const userId = "user-focused-count";
    const rows = [conversation] as (typeof conversation)[] & {
      _countMeta?: { totalCount: number; focusedCount: number };
    };
    rows._countMeta = { totalCount: 25, focusedCount: 24 };
    mocks.list.mockResolvedValueOnce(rows);

    const warmed = await warmAgentChatHistoryCache({
      userId,
      vaultOwnerToken: "token",
      vaultKey: realVaultKey,
    });
    expect(warmed.totalFocusedCount).toBe(24);

    upsertAgentChatHistoryConversation({
      userId,
      conversationId: "conv-brand-new",
      messages: [],
      title: "Brand new chat",
      vaultKey: realVaultKey,
    });
    expect(peekAgentChatHistoryCache(userId)?.totalFocusedCount).toBe(25);

    // Updating an existing chat must not double-increment the count.
    upsertAgentChatHistoryConversation({
      userId,
      conversationId: "conv-brand-new",
      messages: [],
      title: "Brand new chat updated",
      vaultKey: realVaultKey,
    });
    expect(peekAgentChatHistoryCache(userId)?.totalFocusedCount).toBe(25);

    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests(userId);
    const reloaded = await hydrateAgentChatHistoryFromEncryptedCache({
      userId,
      vaultKey: realVaultKey,
    });
    expect(reloaded?.totalFocusedCount).toBe(25);
  });

  it("never reverts a saved non-placeholder title back to New chat across upserts, stale list refreshes, or reloads", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "d4".repeat(32);
    const userId = "user-title-persistence";
    const sideRow = {
      id: "side-chat-1",
      is_main_chat: false,
      title: "New chat",
      status: "active",
      message_count: 2,
      created_at: "2026-12-28T00:00:00Z",
      updated_at: "2026-12-28T00:00:00Z",
      last_message_at: "2026-12-28T00:00:00Z",
    };

    mocks.list.mockResolvedValueOnce([sideRow]);
    await warmAgentChatHistoryCache({
      userId,
      vaultOwnerToken: "token",
      vaultKey: realVaultKey,
    });

    // Start a list refresh that will resolve late with stale "New chat".
    let resolveStaleList!: (rows: (typeof sideRow)[]) => void;
    mocks.list.mockImplementationOnce(
      () => new Promise<(typeof sideRow)[]>((resolve) => { resolveStaleList = resolve; }),
    );
    const staleRefresh = warmAgentChatHistoryCache({
      userId,
      vaultOwnerToken: "token",
      vaultKey: realVaultKey,
      force: true,
    });

    // While the stale list refresh is in flight, a real title lands.
    patchAgentChatHistoryConversation({
      userId,
      conversation: {
        ...sideRow,
        title: "Austin Weekend Itinerary",
        title_revision: "rev-1",
        undoable: true,
      },
      vaultKey: realVaultKey,
    });
    expect(peekAgentChatHistoryCache(userId)?.conversations[0]?.title).toBe(
      "Austin Weekend Itinerary",
    );

    // The in-flight stale list refresh resolves with "New chat" and must NOT revert the title.
    resolveStaleList([sideRow]);
    const refreshed = await staleRefresh;
    expect(refreshed.conversations[0]?.title).toBe("Austin Weekend Itinerary");
    expect(refreshed.conversations[0]?.title_revision).toBe("rev-1");

    // Subsequent upserts without a title or with placeholder "New chat" must keep the saved title.
    upsertAgentChatHistoryConversation({
      userId,
      conversationId: sideRow.id,
      messages,
      title: "New chat",
      isMainChat: false,
      vaultKey: realVaultKey,
    });
    expect(peekAgentChatHistoryCache(userId)?.conversations[0]?.title).toBe(
      "Austin Weekend Itinerary",
    );

    // Reload from encrypted storage preserves the real title.
    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests(userId);
    const reloaded = await hydrateAgentChatHistoryFromEncryptedCache({
      userId,
      vaultKey: realVaultKey,
    });
    expect(reloaded?.conversations[0]?.title).toBe("Austin Weekend Itinerary");

    // Explicit owner undo may intentionally restore "New chat".
    patchAgentChatHistoryConversation({
      userId,
      conversation: {
        ...sideRow,
        title: "New chat",
        title_revision: null,
        undoable: false,
      },
      vaultKey: realVaultKey,
      allowPlaceholderTitle: true,
    });
    expect(peekAgentChatHistoryCache(userId)?.conversations[0]?.title).toBe("New chat");
  });

  it("keeps a confirmed reset of A when B changes during a list read", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "e5".repeat(32);
    const userId = "user-two-chat-title-merge";
    const chatA = {
      id: "chat-a",
      is_main_chat: false,
      title: "Old Title A",
      title_revision: "rev-a1",
      undoable: true,
      status: "active",
      message_count: 2,
      created_at: "2026-12-28T00:00:00Z",
      updated_at: "2026-12-28T00:00:00Z",
      last_message_at: "2026-12-28T00:00:00Z",
    };
    const chatB = {
      id: "chat-b",
      is_main_chat: false,
      title: "Old Title B",
      title_revision: "rev-b1",
      undoable: false,
      status: "active",
      message_count: 2,
      created_at: "2026-12-28T00:01:00Z",
      updated_at: "2026-12-28T00:01:00Z",
      last_message_at: "2026-12-28T00:01:00Z",
    };

    mocks.list.mockResolvedValueOnce([chatA, chatB]);
    await warmAgentChatHistoryCache({
      userId,
      vaultOwnerToken: "token",
      vaultKey: realVaultKey,
    });

    // Start a forced list read while A and B are both cached.
    let resolveInFlightList!: (rows: (typeof chatA)[]) => void;
    mocks.list.mockImplementationOnce(
      () => new Promise<(typeof chatA)[]>((resolve) => { resolveInFlightList = resolve; }),
    );
    const listRead = warmAgentChatHistoryCache({
      userId,
      vaultOwnerToken: "token",
      vaultKey: realVaultKey,
      force: true,
    });

    // Mutate only chat B while the list read is in flight.
    patchAgentChatHistoryConversation({
      userId,
      conversation: {
        ...chatB,
        title: "Updated Title B",
        title_revision: "rev-b2",
        undoable: true,
      },
      vaultKey: realVaultKey,
      allowPlaceholderTitle: true,
    });

    // Older list resolves with an authoritative reset to "New chat" for untouched A
    // and B's pre-mutation non-placeholder label.
    resolveInFlightList([
      {
        ...chatA,
        title: "New chat",
        title_revision: null,
        undoable: false,
      },
      chatB,
    ]);
    const settled = await listRead;

    const settledA = settled.conversations.find((row) => row.id === "chat-a");
    const settledB = settled.conversations.find((row) => row.id === "chat-b");
    expect(settledA).toMatchObject({
      title: "New chat",
      title_revision: null,
      undoable: false,
    });
    expect(settledB).toMatchObject({
      title: "Updated Title B",
      title_revision: "rev-b2",
      undoable: true,
    });

    // Verify both memory cache and hydrated encrypted cache preserve the exact reconciled tuples.
    expect(peekAgentChatHistoryCache(userId)?.conversations.find((row) => row.id === "chat-a"))
      .toMatchObject({ title: "New chat", title_revision: null, undoable: false });
    expect(peekAgentChatHistoryCache(userId)?.conversations.find((row) => row.id === "chat-b"))
      .toMatchObject({ title: "Updated Title B", title_revision: "rev-b2", undoable: true });

    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests(userId);
    const reloaded = await hydrateAgentChatHistoryFromEncryptedCache({
      userId,
      vaultKey: realVaultKey,
    });
    expect(reloaded?.conversations.find((row) => row.id === "chat-a"))
      .toMatchObject({ title: "New chat", title_revision: null, undoable: false });
    expect(reloaded?.conversations.find((row) => row.id === "chat-b"))
      .toMatchObject({ title: "Updated Title B", title_revision: "rev-b2", undoable: true });
  });

  it("preserves an in-flight placeholder Undo or manual New chat rename against a stale list response", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "f6".repeat(32);
    const userId = "user-placeholder-undo-race";
    const chatA = {
      id: "chat-a",
      is_main_chat: false,
      title: "Old Title A",
      title_revision: "rev-a1",
      undoable: false,
      status: "active",
      message_count: 2,
      created_at: "2026-12-28T00:00:00Z",
      updated_at: "2026-12-28T00:00:00Z",
      last_message_at: "2026-12-28T00:00:00Z",
    };
    const chatB = {
      id: "chat-b",
      is_main_chat: false,
      title: "Custom Title B",
      title_revision: "rev-b1",
      undoable: true,
      status: "active",
      message_count: 2,
      created_at: "2026-12-28T00:01:00Z",
      updated_at: "2026-12-28T00:01:00Z",
      last_message_at: "2026-12-28T00:01:00Z",
    };

    mocks.list.mockResolvedValueOnce([chatA, chatB]);
    await warmAgentChatHistoryCache({
      userId,
      vaultOwnerToken: "token",
      vaultKey: realVaultKey,
    });

    let resolveStaleList!: (rows: (typeof chatA)[]) => void;
    mocks.list.mockImplementationOnce(
      () => new Promise<(typeof chatA)[]>((resolve) => { resolveStaleList = resolve; }),
    );
    const listRead = warmAgentChatHistoryCache({
      userId,
      vaultOwnerToken: "token",
      vaultKey: realVaultKey,
      force: true,
    });

    // Owner explicitly renames or undoes B back to "New chat" while list read is in flight.
    patchAgentChatHistoryConversation({
      userId,
      conversation: {
        ...chatB,
        title: "New chat",
        title_revision: null,
        undoable: false,
      },
      vaultKey: realVaultKey,
      allowPlaceholderTitle: true,
    });

    // Stale list returns a newer server title for untouched A and pre-undo title for B.
    resolveStaleList([
      { ...chatA, title: "Server Title A", title_revision: "rev-a2", undoable: false },
      chatB,
    ]);
    await listRead;

    expect(peekAgentChatHistoryCache(userId)?.conversations.find((row) => row.id === "chat-a"))
      .toMatchObject({ title: "Server Title A", title_revision: "rev-a2", undoable: false });
    expect(peekAgentChatHistoryCache(userId)?.conversations.find((row) => row.id === "chat-b"))
      .toMatchObject({ title: "New chat", title_revision: null, undoable: false });

    await flushEncryptedOwnerUiWritesForTests();
    evictInMemoryAgentChatHistoryForTests(userId);
    const reloaded = await hydrateAgentChatHistoryFromEncryptedCache({
      userId,
      vaultKey: realVaultKey,
    });
    expect(reloaded?.conversations.find((row) => row.id === "chat-a"))
      .toMatchObject({ title: "Server Title A", title_revision: "rev-a2", undoable: false });
    expect(reloaded?.conversations.find((row) => row.id === "chat-b"))
      .toMatchObject({ title: "New chat", title_revision: null, undoable: false });
  });
});
