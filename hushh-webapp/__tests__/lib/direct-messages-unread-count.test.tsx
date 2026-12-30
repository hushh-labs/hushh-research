import { act, renderHook, waitFor } from "@testing-library/react";
import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  unreadCount: vi.fn(),
  registerPeriodicTask: vi.fn(),
  unregister: vi.fn(),
  subscribeLifecycle: vi.fn(),
  unsubscribeLifecycle: vi.fn(),
  lifecycleState: "active" as "active" | "background",
}));
vi.mock("@/lib/services/direct-messages-service", () => ({ DirectMessagesService: { unreadCount: mocks.unreadCount } }));
vi.mock("@/lib/perf/idle-scheduler", () => ({ registerPeriodicTask: mocks.registerPeriodicTask, markPeriodicTaskRan: vi.fn() }));
vi.mock("@/lib/interaction/interaction-intent-coordinator", () => ({ appInteractionCoordinator: { subscribeLifecycle: mocks.subscribeLifecycle, getLifecycleSnapshot: () => ({ state: mocks.lifecycleState }) } }));

import { dispatchDirectMessagesUpdated } from "@/lib/direct-messages/direct-message-events";
import { useDirectMessagesUnreadCount } from "@/lib/direct-messages/use-direct-messages-unread-count";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import { CacheService } from "@/lib/services/cache-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const owner = (uid: string) => ({ uid, getIdToken: vi.fn(async () => `${uid}-token`) });

describe("Messages action count", () => {
  beforeEach(() => {
    CacheService.getInstance().clear();
    vi.resetAllMocks();
    mocks.lifecycleState = "active";
    vi.stubGlobal("BroadcastChannel", undefined);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    mocks.registerPeriodicTask.mockReturnValue(mocks.unregister);
    mocks.subscribeLifecycle.mockReturnValue(mocks.unsubscribeLifecycle);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });

  it("shows zero immediately on return, refreshes, and clears after sign-out", async () => {
    const user = owner("viewer");
    const next = deferred<number>();
    mocks.unreadCount.mockResolvedValueOnce(0).mockReturnValueOnce(next.promise).mockReturnValueOnce(new Promise(() => {}));
    const mount = () => renderHook(() => useDirectMessagesUnreadCount(user, user.uid));
    const first = mount();
    await waitFor(() => expect(first.result.current).toBe(0));
    first.unmount();
    advanceVaultSessionEpoch({ renewal: true });
    const second = mount();
    expect(second.result.current).toBe(0);
    await act(async () => next.resolve(5));
    expect(second.result.current).toBe(5);
    second.unmount();
    CacheService.getInstance().invalidateUser(user.uid);
    expect(mount().result.current).toBeNull();
  });

  it("holds only changed passive replies over a verified count and releases the newest", async () => {
    const user = owner("owner");
    const initial = deferred<number>();
    mocks.unreadCount.mockReturnValueOnce(initial.promise);
    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      return useDirectMessagesUnreadCount(user, user.uid);
    });
    const task = mocks.registerPeriodicTask.mock.calls[0][0];
    const end = beginMotion();
    try {
      await act(async () => { initial.resolve(0); });
      expect(result.current).toBe(0);
      const count = renders;
      for (const next of [0, 2, 3]) {
        mocks.unreadCount.mockResolvedValue(next);
        await act(async () => { await task.run(); });
        expect(result.current).toBe(0);
      }
      expect(renders).toBe(count);
    } finally {
      act(end);
    }
    await waitFor(() => expect(result.current).toBe(3));
    const settled = renders;
    await act(async () => { await task.run(); });
    expect(renders).toBe(settled);
  });

  it("shows the first count when the vault unlocks while it loads", async () => {
    const first = deferred<number>();
    mocks.unreadCount.mockReturnValueOnce(first.promise);
    const user = owner("owner");
    const { result } = renderHook(() => useDirectMessagesUnreadCount(user, user.uid));
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledOnce());
    act(() => advanceVaultSessionEpoch());
    await act(async () => { first.resolve(3); });
    expect(result.current).toBe(3);
  });

  it.each(["feed", "vault", "owner"])("drops a deferred poll on %s change", async (change) => {
    const user = owner("owner");
    const replacement = deferred<number>();
    mocks.unreadCount.mockResolvedValueOnce(1).mockResolvedValueOnce(2)
      .mockReturnValue(change === "owner" ? replacement.promise : Promise.resolve(4));
    const { result, rerender } = renderHook(
      (id: string) => useDirectMessagesUnreadCount(user, id), { initialProps: user.uid },
    );
    await waitFor(() => expect(result.current).toBe(1));
    const end = beginMotion();
    try {
      await act(async () => { await mocks.registerPeriodicTask.mock.calls[0][0].run(); });
      expect(result.current).toBe(1);
      if (change === "feed") await act(async () => { dispatchFeedStateChanged("arrived"); });
      if (change === "vault") act(() => advanceVaultSessionEpoch());
      if (change === "owner") {
        rerender("other");
        expect(result.current).toBeNull();
        await act(async () => { replacement.resolve(4); });
      }
      expect(result.current).toBe(change === "vault" ? 1 : 4);
    } finally {
      act(end);
    }
    expect(result.current).toBe(change === "vault" ? 1 : 4);
  });

  it("recounts every arrival/read, including 100+ messages and repeated read cycles", async () => {
    const user = owner("owner");
    mocks.unreadCount.mockResolvedValue(0);
    const { result } = renderHook(() => useDirectMessagesUnreadCount(user, user.uid));
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toBe(0));
    expect(mocks.unreadCount).toHaveBeenCalledWith({ idToken: "owner-token" });

    for (const count of [1, 2, 100, 137, 1, 0, 1, 0]) {
      mocks.unreadCount.mockResolvedValue(count);
      act(() => {
        if (count <= 1) dispatchDirectMessagesUpdated({ userId: user.uid, conversationId: "conversation", messageId: null, source: "read" });
        else dispatchFeedStateChanged("arrived");
      });
      await waitFor(() => expect(result.current).toBe(count));
    }
  });

  it("ignores an older response and follows up once when read events arrive during a request", async () => {
    const user = owner("owner");
    const oldRequest = deferred<number>();
    const afterRead = deferred<number>();
    mocks.unreadCount.mockResolvedValueOnce(1).mockReturnValueOnce(oldRequest.promise).mockReturnValueOnce(afterRead.promise);
    const { result } = renderHook(() => useDirectMessagesUnreadCount(user, user.uid));
    await waitFor(() => expect(result.current).toBe(1));
    act(() => dispatchFeedStateChanged("arrived"));
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledTimes(2));
    act(() => {
      dispatchFeedStateChanged("read");
      dispatchFeedStateChanged("read");
    });
    await act(async () => { oldRequest.resolve(137); });
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledTimes(3));
    expect(result.current).toBe(1);
    const end = beginMotion();
    try {
      await act(async () => { afterRead.resolve(0); });
      expect(result.current).toBe(0);
    } finally {
      act(end);
    }
  });

  it("fences late requests across A to B to A, even when the same A user object returns", async () => {
    const a = owner("a");
    const b = owner("b");
    const oldA = deferred<number>();
    const pendingB = deferred<number>();
    const newA = deferred<number>();
    mocks.unreadCount.mockReturnValueOnce(oldA.promise).mockReturnValueOnce(pendingB.promise).mockReturnValueOnce(newA.promise);
    const { result, rerender } = renderHook(({ user }) => useDirectMessagesUnreadCount(user, user.uid), { initialProps: { user: a } });
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledTimes(1));
    rerender({ user: b });
    expect(result.current).toBeNull();
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledTimes(2));
    rerender({ user: a });
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledTimes(3));
    await act(async () => { oldA.resolve(137); pendingB.resolve(25); });
    expect(result.current).toBeNull();
    await act(async () => { newA.resolve(2); });
    expect(result.current).toBe(2);
  });

  it("does not report failures as zero and recovers on focus, online and the shared clock", async () => {
    const user = owner("owner");
    mocks.unreadCount.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(2).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(0);
    const { result } = renderHook(() => useDirectMessagesUnreadCount(user, user.uid));
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledTimes(1));
    expect(result.current).toBeNull();
    act(() => window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(result.current).toBe(2));
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledTimes(3));
    expect(result.current).toBe(2);
    const task = mocks.registerPeriodicTask.mock.calls[0][0];
    expect(task.intervalMs).toBe(45_000);
    await act(async () => { await task.run(); });
    expect(result.current).toBe(0);
  });

  it("pauses in a native background before document visibility catches up and recounts on resume", async () => {
    const user = owner("owner");
    mocks.unreadCount.mockResolvedValueOnce(2).mockResolvedValueOnce(5);
    const { result } = renderHook(() => useDirectMessagesUnreadCount(user, user.uid));
    await waitFor(() => expect(result.current).toBe(2));
    mocks.lifecycleState = "background";
    act(() => dispatchFeedStateChanged("arrived"));
    expect(mocks.unreadCount).toHaveBeenCalledTimes(1);
    mocks.lifecycleState = "active";
    await act(async () => { await mocks.subscribeLifecycle.mock.calls[0][0](); });
    await waitFor(() => expect(result.current).toBe(5));
  });

  it("pauses hidden reads, ignores another owner and cleans up on unmount", async () => {
    const user = owner("owner");
    mocks.unreadCount.mockResolvedValue(2);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    const { result, unmount } = renderHook(() => useDirectMessagesUnreadCount(user, user.uid));
    act(() => dispatchFeedStateChanged("arrived"));
    expect(mocks.unreadCount).not.toHaveBeenCalled();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(result.current).toBe(2));
    act(() => dispatchDirectMessagesUpdated({ userId: "someone-else", conversationId: null, messageId: null, source: "fcm" }));
    expect(mocks.unreadCount).toHaveBeenCalledTimes(1);
    unmount();
    expect(mocks.unregister).toHaveBeenCalledOnce();
    expect(mocks.unsubscribeLifecycle).toHaveBeenCalledOnce();
    act(() => { dispatchFeedStateChanged("arrived"); window.dispatchEvent(new Event("online")); });
    expect(mocks.unreadCount).toHaveBeenCalledTimes(1);
  });

  it("coalesces passive wake bursts while still invalidating on live message mutations", async () => {
    const user = owner("owner");
    const firstWake = deferred<number>();
    const secondWake = deferred<number>();
    const afterMutation = deferred<number>();
    mocks.unreadCount
      .mockReturnValueOnce(firstWake.promise)
      .mockReturnValueOnce(secondWake.promise)
      .mockReturnValueOnce(afterMutation.promise);

    const { result } = renderHook(() => useDirectMessagesUnreadCount(user, user.uid));
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledTimes(1));

    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      mocks.subscribeLifecycle.mock.calls[0][0]();
    });
    const task = mocks.registerPeriodicTask.mock.calls[0][0];
    await act(async () => { await task.run(); });
    expect(mocks.unreadCount).toHaveBeenCalledTimes(1);

    await act(async () => { firstWake.resolve(4); });
    expect(result.current).toBe(4);
    expect(mocks.unreadCount).toHaveBeenCalledTimes(1);

    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledTimes(2));
    act(() => {
      dispatchDirectMessagesUpdated({
        userId: user.uid,
        conversationId: "chat",
        messageId: "m1",
        source: "sse",
      });
    });
    await act(async () => { secondWake.resolve(4); });
    await waitFor(() => expect(mocks.unreadCount).toHaveBeenCalledTimes(3));
    expect(result.current).toBe(4);
    await act(async () => { afterMutation.resolve(5); });
    expect(result.current).toBe(5);
  });
});
