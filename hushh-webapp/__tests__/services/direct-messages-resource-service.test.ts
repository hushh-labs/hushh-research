import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { DirectMessagesResourceService as resource, type DirectMessageThread } from "@/lib/services/direct-messages-resource-service";
import { dispatchDirectMessagesUpdated, subscribeToDirectMessagesUpdated } from "@/lib/direct-messages/direct-message-events";

const thread: DirectMessageThread = {
  conversation: { id: "chat", peerPersonRef: "person", peerDisplayName: "Synthetic Person", peerPhotoUrl: null,
    createdAt: "2026-10-01T10:00:00Z", lastMessageAt: null, latestMessage: null, unreadCount: 0 },
  peerPersonRef: "person", peerDisplayName: "Synthetic Person", peerPhotoUrl: null,
  canSend: true, disconnectedNotice: null, nextBefore: null,
};
const message = { id: "row", conversationId: "chat", content: "Synthetic history", senderIsViewer: true, createdAt: "2026-10-01T10:00:00Z", readAt: null };

describe("DirectMessagesResourceService", () => {
  beforeEach(() => CacheService.getInstance().clear());
  afterEach(() => vi.useRealTimers());

  it("isolates owners and restores aliases without caching send permission", () => {
    resource.writeThread("owner-a", resource.beginRequest("owner-a"), "person:person", thread, [message]);
    expect(resource.readThread("owner-a", "conversation:chat")).toMatchObject({ messages: [message], thread: { canSend: false } });
    expect(resource.readThread("owner-b", "person:person")).toBeNull();
  });

  it("distinguishes a confirmed empty transcript from a miss and expires individual entries", () => {
    vi.useFakeTimers();
    resource.writeThread("owner", resource.beginRequest("owner"), "person:person", thread, []);
    expect(resource.readThread("owner", "person:person")?.messages).toEqual([]);
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(resource.readThread("owner", "person:person")).toBeNull();
  });

  it("keeps a ten-minute presentation until lock without reviving route or read authority", () => {
    vi.useFakeTimers();
    const first = resource.beginRequest("owner");
    resource.writeInbox("owner", first, { items: [thread.conversation!], nextCursor: null });
    resource.writeThread("owner", first, "person:person", thread, [message]);
    resource.writeRoute("owner", first, { token: "dm1.saved", kind: "person", ref: "person" });
    vi.advanceTimersByTime(600_000);
    advanceVaultSessionEpoch({ renewal: true });
    expect(resource.readThread("owner", "person:person")).toBeNull();
    expect(resource.readAllThreads("owner")).toEqual([]);
    expect(resource.readRoute("owner", "dm1.saved")).toBeNull();
    expect(resource.peekRoute("owner", "dm1.saved")?.ref).toBe("person");
    expect(resource.readInbox("owner")?.items).toEqual([thread.conversation]);
    expect(resource.peekThread("owner", "person:person")?.thread.canSend).toBe(false);
    expect(resource.peekThread("other", "person:person")).toBeNull();
    const pending = resource.beginRequest("owner");
    advanceVaultSessionEpoch();
    resource.writeThread("owner", pending, "person:person", thread, [message]);
    expect(resource.peekThread("owner", "person:person")).toBeNull();
    expect(resource.peekRoute("owner", "dm1.saved")).toBeNull();
    expect(resource.readInbox("owner")).toBeNull();
  });

  it.each(["sign-out", "clear", "message-change"])("fences late writes after %s", (reason) => {
    const session = resource.beginRequest("owner");
    resource.writeThread("owner", session, "person:person", thread, [message]);
    resource.writeRoute("owner", session, { token: "dm1.test", kind: "person", ref: "person" });
    if (reason === "sign-out") CacheService.getInstance().invalidateUser("owner");
    else if (reason === "clear") CacheService.getInstance().clear();
    else CacheSyncService.onDirectMessagesMutated("owner");
    // A new session must not revive an old request's authority to populate memory.
    resource.beginRequest("owner");
    resource.writeThread("owner", session, "person:person", thread, [message]);
    expect(resource.readThread("owner", "person:person")).toBeNull();
    if (reason !== "message-change") expect(resource.readRoute("owner", "dm1.test")).toBeNull();
  });

  it("preserves in-flight route writes across message-change SSE invalidations while still fencing on sign-out", () => {
    const routeSession = resource.beginRouteRequest("owner");
    CacheSyncService.onDirectMessagesMutated("owner");
    resource.writeRoute("owner", routeSession, { token: "dm1.ok", kind: "conversation", ref: "chat" });
    expect(resource.readRoute("owner", "dm1.ok")).toEqual({ kind: "conversation", ref: "chat" });

    CacheService.getInstance().invalidateUser("owner");
    resource.writeRoute("owner", routeSession, { token: "dm1.out", kind: "conversation", ref: "chat" });
    expect(resource.readRoute("owner", "dm1.out")).toBeNull();
  });

  it("publishes eight distinct conversations of forty rows without reusing the untrimmed cursor", () => {
    const session = resource.beginRequest("owner");
    for (let index = 0; index < 9; index++) {
      const id = `chat-${index}`;
      const peerPersonRef = `peer-${index}`;
      const conversation = { ...thread.conversation!, id, peerPersonRef };
      const rows = Array.from({ length: 601 }, (_, n) => ({
        ...message, id: `row-${index}-${n}`, conversationId: id,
      }));
      resource.writeThread("owner", session, `person:${peerPersonRef}`, { ...thread, conversation, peerPersonRef, nextBefore: "server-cursor" }, rows);
    }
    const cache = CacheService.getInstance();
    const key = CACHE_KEYS.DIRECT_MESSAGE_THREADS("owner");
    const serialized = JSON.stringify(cache.peek(key)?.data);
    expect(serialized.match(/Synthetic history/g)).toHaveLength(8 * 40);
    cache.set(key, JSON.parse(serialized));
    expect(resource.readAllThreads("owner")).toHaveLength(8);
    expect(resource.peekThread("owner", "person:peer-0")).toBeNull();
    expect(resource.peekThread("owner", "conversation:chat-0")).toBeNull();
    const byPerson = resource.peekThread("owner", "person:peer-8");
    const byChat = resource.peekThread("owner", "conversation:chat-8");
    expect(byChat?.messages).toHaveLength(40);
    expect(byPerson?.messages).toBe(byChat?.messages);
    expect(byChat?.thread.nextBefore).toBeNull();
    expect(byChat?.messages[0]?.id).toBe("row-8-561");
    expect(byChat?.messages.at(-1)?.id).toBe("row-8-600");
    expect(byPerson?.thread.canSend).toBe(false);
  });

  it("refreshes only the live conversation in a recently restored stale window", () => {
    vi.useFakeTimers();
    const session = resource.beginRequest("owner");
    resource.writeThread("owner", session, "person:person", thread, [message]);
    const key = CACHE_KEYS.DIRECT_MESSAGE_THREADS("owner");
    const cache = CacheService.getInstance();
    // Restored resources are marked stale even before their original TTL.
    cache.set(key, cache.peek(key)!.data, 0);
    vi.advanceTimersByTime(1);
    const other = { ...thread, peerPersonRef: "two", conversation: { ...thread.conversation!, id: "other", peerPersonRef: "two" } };
    resource.writeThread("owner", session, "person:two", other, []);
    expect(resource.peekThread("owner", "person:person")?.messages).toEqual([message]);
    expect(resource.readThread("owner", "conversation:chat")).toBeNull();
    expect(resource.readAllThreads("owner").map(item => item.selection)).toEqual(["conversation:other"]);
    resource.writeThread("owner", session, "conversation:chat", thread, [message]);
    expect(resource.readAllThreads("owner")).toHaveLength(2);
  });

  it("replaces an alias in place and does not republish history on inbox or badge writes", () => {
    const session = resource.beginRequest("owner");
    resource.writeThread("owner", session, "person:person", thread, []);
    resource.writeThread("owner", session, "conversation:chat", thread, [message]);
    expect(resource.readAllThreads("owner")).toHaveLength(1);
    expect(resource.peekThread("owner", "person:person")?.messages).toEqual([message]);
    const cache = CacheService.getInstance();
    const published = vi.spyOn(cache, "set");
    try {
      resource.writeUnreadCount("owner", session, 2);
      resource.writeInbox("owner", session, { items: [thread.conversation!], nextCursor: null });
      resource.writeUnreadCount("owner", session, 0);
      expect(published.mock.calls.map(([key]) => key)).toEqual(Array(3).fill(CACHE_KEYS.DIRECT_MESSAGE_INBOX("owner")));
      expect(resource.peek("owner")).toMatchObject({ owner: "owner", unreadCount: 0, inbox: { items: [thread.conversation] } });
      expect(resource.peek("owner")).not.toHaveProperty("threads");
    } finally {
      published.mockRestore();
    }
    resource.revoke("owner");
    expect(resource.peekThread("owner", "conversation:chat")).toBeNull();
    expect(resource.peek("owner")).toBeNull();
  });

  it("clears both resources on lock and cannot revive them on a new unlock generation", () => {
    const old = resource.beginRequest("owner");
    resource.writeInbox("owner", old, { items: [thread.conversation!], nextCursor: null });
    resource.writeUnreadCount("owner", old, 3);
    resource.writeThread("owner", old, "person:person", thread, [message]);
    resource.writeRoute("owner", old, { token: "dm1.old", kind: "person", ref: "person" });
    const empty = () => {
      expect(CacheService.getInstance().peek(CACHE_KEYS.DIRECT_MESSAGE_INBOX("owner"))).toBeNull();
      expect(CacheService.getInstance().peek(CACHE_KEYS.DIRECT_MESSAGE_THREADS("owner"))).toBeNull();
      expect(resource.peekRoute("owner", "dm1.old")).toBeNull();
      expect(resource.peekThread("owner", "person:person")).toBeNull();
      expect(resource.readAllThreads("owner")).toEqual([]);
    };
    advanceVaultSessionEpoch(); // lock
    empty();
    advanceVaultSessionEpoch(); // unlock with a replacement key
    resource.beginRequest("owner");
    resource.writeUnreadCount("owner", old, 3);
    resource.writeThread("owner", old, "person:person", thread, [message]);
    resource.writeRoute("owner", old, { token: "dm1.old", kind: "person", ref: "person" });
    empty();
  });

  it("invalidates a message event once before multiple consumers start new requests", () => {
    const first = subscribeToDirectMessagesUpdated(() => {
      resource.writeThread("owner", resource.beginRequest("owner"), "person:person", thread, [message]);
    });
    const second = subscribeToDirectMessagesUpdated(() => undefined);
    try {
      dispatchDirectMessagesUpdated({ userId: "owner", conversationId: "chat", messageId: "event-once", source: "sse" });
      expect(resource.readThread("owner", "person:person")?.messages).toEqual([message]);
    } finally { first(); second(); }
  });

  it("delivers distinct sources in the same millisecond while deduplicating the same event", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-26T10:00:00Z"));
    const listener = vi.fn();
    const unsubscribe = subscribeToDirectMessagesUpdated(listener);
    const detail = { userId: "owner", conversationId: "chat", messageId: null };
    try {
      dispatchDirectMessagesUpdated({ ...detail, source: "read" });
      resource.writeThread("owner", resource.beginRequest("owner"), "person:person", thread, [message]);
      dispatchDirectMessagesUpdated({ ...detail, source: "sse" });
      dispatchDirectMessagesUpdated({ ...detail, source: "sse" });
      expect(listener.mock.calls.map(([event]) => event.source)).toEqual(["read", "sse"]);
      expect(resource.readThread("owner", "person:person")).toBeNull();
    } finally { unsubscribe(); }
  });
});
