import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFilteredMessageInbox } from "@/lib/direct-messages/use-filtered-message-inbox";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const ports = vi.hoisted(() => ({ list: vi.fn(), listeners: new Set<(detail: { userId: string }) => void>() }));
vi.mock("@/lib/services/direct-messages-service", () => ({ DirectMessagesService: { listConversations: ports.list } }));
vi.mock("@/lib/direct-messages/direct-message-events", () => ({
  subscribeToDirectMessagesUpdated: (listener: (detail: { userId: string }) => void) => {
    ports.listeners.add(listener); return () => ports.listeners.delete(listener);
  },
}));
const item = (id: string) => ({ id, peerPersonRef: id, unreadCount: 1 });
const page = (id: string, nextCursor: string | null = null) => ({ items: [item(id)], nextCursor, unreadCount: 1 });
const credentialScope = {};
const props = { ownerId: "alice", credentialScope, filter: "unread" as const, enabled: true, getIdToken: async () => "token" };

beforeEach(() => { vi.resetAllMocks(); ports.listeners.clear(); publishValidatedAuthSessionOwner("alice"); ports.list.mockResolvedValue(page("first")); });
afterEach(() => { cleanup(); publishValidatedAuthSessionOwner(null); });

it("continues the server-filtered collection without duplicate rows", async () => {
  ports.list.mockResolvedValueOnce(page("first", "page2")).mockResolvedValueOnce({ items: [item("first"), item("second")], nextCursor: null, unreadCount: 2 });
  const { result } = renderHook(() => useFilteredMessageInbox(props));
  await waitFor(() => expect(result.current.items).toHaveLength(1));
  await act(async () => result.current.loadMore());
  expect(result.current.items.map(row => row.id)).toEqual(["first", "second"]);
  expect(ports.list).toHaveBeenLastCalledWith(expect.objectContaining({ filter: "unread", cursor: "page2", idToken: "token" }));
});

it("does not fetch when All owns the existing inbox", async () => {
  renderHook(() => useFilteredMessageInbox({ ...props, filter: "all" }));
  await act(async () => {});
  expect(ports.list).not.toHaveBeenCalled();
});

it("never admits the old collection after switching filters", async () => {
  let resolveOld!: (value: ReturnType<typeof page>) => void;
  ports.list.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
  const { result, rerender } = renderHook(({ filter }: { filter: "unread" | "favorites" }) => useFilteredMessageInbox({ ...props, filter }), { initialProps: { filter: "unread" } });
  await waitFor(() => expect(ports.list).toHaveBeenCalledTimes(1));
  ports.list.mockResolvedValueOnce(page("favorite"));
  rerender({ filter: "favorites" });
  await waitFor(() => expect(result.current.items[0]?.id).toBe("favorite"));
  await act(async () => resolveOld(page("old-unread")));
  expect(result.current.items.map(row => row.id)).toEqual(["favorite"]);
});

it.each(["account", "vault"])("retires a held token before an inbox fetch on %s change", async boundary => {
  let finish!: (value: string) => void;
  const getIdToken = vi.fn().mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const { result } = renderHook(() => useFilteredMessageInbox({ ...props, getIdToken }));
  await waitFor(() => expect(getIdToken).toHaveBeenCalledOnce());
  act(() => { if (boundary === "account") publishValidatedAuthSessionOwner("bob"); else advanceVaultSessionEpoch(); });
  await act(async () => finish("late-token"));
  expect(ports.list).not.toHaveBeenCalled();
  expect(result.current.items).toEqual([]);
  expect(result.current.error).toMatch(/unavailable/);
});

it("reconciles an owner event that arrives during a pending read without a foreign-owner fetch", async () => {
  let finish!: (value: ReturnType<typeof page>) => void;
  ports.list.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(page("latest"));
  const { result } = renderHook(() => useFilteredMessageInbox(props));
  await waitFor(() => expect(ports.list).toHaveBeenCalledOnce());
  act(() => { for (const listener of ports.listeners) listener({ userId: "bob" }); });
  expect(ports.list).toHaveBeenCalledOnce();
  act(() => { for (const listener of ports.listeners) listener({ userId: "alice" }); });
  await act(async () => finish(page("stale")));
  await waitFor(() => expect(result.current.items[0]?.id).toBe("latest"));
  expect(ports.list).toHaveBeenCalledTimes(2);
});

it("retains confirmed rows and reports a failed refresh rather than claiming an empty list", async () => {
  const { result } = renderHook(() => useFilteredMessageInbox(props));
  await waitFor(() => expect(result.current.items).toHaveLength(1));
  ports.list.mockRejectedValueOnce(new Error("offline"));
  await act(async () => result.current.refresh());
  expect(result.current.items[0]?.id).toBe("first");
  expect(result.current.error).toMatch(/could not be refreshed/);
});

it("cannot resurrect a removed favorite from a read started before its saved removal", async () => {
  const { result } = renderHook(() => useFilteredMessageInbox({ ...props, filter: "favorites" }));
  await waitFor(() => expect(result.current.items).toHaveLength(1));
  let finish!: (value: ReturnType<typeof page>) => void;
  ports.list.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  let oldRead!: Promise<void>;
  act(() => { oldRead = result.current.refresh(); });
  await waitFor(() => expect(ports.list).toHaveBeenCalledTimes(2));
  act(() => result.current.forget("first"));
  expect(result.current.items).toEqual([]);
  ports.list.mockResolvedValueOnce(page("remaining"));
  await act(async () => result.current.refresh());
  await act(async () => { finish(page("first")); await oldRead; });
  expect(result.current.items.map(row => row.id)).toEqual(["remaining"]);
});

it("retries a restored same-owner session with a new lease and rejects its old held reply", async () => {
  let finishOld!: (value: ReturnType<typeof page>) => void;
  ports.list.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }));
  const { result } = renderHook(() => useFilteredMessageInbox(props));
  await waitFor(() => expect(ports.list).toHaveBeenCalledOnce());
  act(() => publishValidatedAuthSessionOwner(null));
  expect(result.current.error).toMatch(/unavailable/);
  act(() => publishValidatedAuthSessionOwner("alice"));
  ports.list.mockResolvedValueOnce(page("fresh-session"));
  await act(async () => result.current.refresh());
  await waitFor(() => expect(result.current.items[0]?.id).toBe("fresh-session"));
  await act(async () => finishOld(page("retired-session")));
  expect(result.current.items.map(row => row.id)).toEqual(["fresh-session"]);
});

it("keeps a confirmed message removal private when an older preview read resolves late", async () => {
  const before = { ...item("chat"), latestMessage: { id: "removed", content: "Removed text" } };
  ports.list.mockResolvedValueOnce({ items: [before], nextCursor: null, unreadCount: 1 });
  const { result } = renderHook(() => useFilteredMessageInbox(props));
  await waitFor(() => expect(result.current.items).toHaveLength(1));
  let finish!: (value: { items: typeof before[]; nextCursor: null; unreadCount: number }) => void;
  ports.list.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  let oldRead!: Promise<void>;
  act(() => { oldRead = result.current.refresh(); });
  await waitFor(() => expect(ports.list).toHaveBeenCalledTimes(2));
  act(() => result.current.markRemoved("chat", "removed", null));
  await act(async () => { finish({ items: [before], nextCursor: null, unreadCount: 1 }); await oldRead; });
  expect(result.current.items[0]?.latestMessage).toBeNull();
  expect(result.current.items[0]?.latestMessageRemoval?.messageId).toBe("removed");
});

it("renders warm cached filter collections immediately when switching tabs", async () => {
  ports.list.mockResolvedValueOnce(page("unread-1")).mockResolvedValueOnce(page("fav-1"));
  const { result, rerender } = renderHook(
    ({ filter }: { filter: "unread" | "favorites" }) => useFilteredMessageInbox({ ...props, filter }),
    { initialProps: { filter: "unread" } },
  );
  await waitFor(() => expect(result.current.items.map(row => row.id)).toEqual(["unread-1"]));
  rerender({ filter: "favorites" });
  await waitFor(() => expect(result.current.items.map(row => row.id)).toEqual(["fav-1"]));
  ports.list.mockReturnValueOnce(new Promise(() => {}));
  rerender({ filter: "unread" });
  expect(result.current.hydrated).toBe(true);
  expect(result.current.items.map(row => row.id)).toEqual(["unread-1"]);
});
