import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ get: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/services/pod-feed-for-you", () => ({ getPodForYou: mocks.get, refreshPodForYou: mocks.refresh }));

import {
  podForYouCacheSizeForTests,
  resetPodForYouForTests,
  usePodForYou,
} from "@/lib/feed/use-pod-for-you";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const card = { id: "c1", kind: "idea", title: "Old idea", summary: "", why: "", topic: "", url: null, source: null };
const stored = { status: "ready", generatedAt: "2026-12-27T07:00:00.000Z", running: false, cards: [card] };

describe("usePodForYou", () => {
  beforeEach(() => {
    resetPodForYouForTests();
    mocks.get.mockReset();
    mocks.refresh.mockReset().mockResolvedValue("started");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows stored cards before the refresh, and a failed read never clears them", async () => {
    let finishRefresh: (value: string) => void = () => undefined;
    mocks.refresh.mockReturnValue(new Promise((resolve) => { finishRefresh = resolve; }));
    mocks.get.mockResolvedValueOnce(stored).mockResolvedValueOnce(null);
    const { result } = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    await waitFor(() => expect(result.current.data?.cards[0]?.title).toBe("Old idea"));
    expect(mocks.get).toHaveBeenCalledTimes(1);
    await act(async () => finishRefresh("started"));
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
    expect(result.current.data?.cards[0]?.title).toBe("Old idea");
    expect(result.current.loaded).toBe(true);
  });

  it("waits for the read after the refresh when the sandbox is asleep", async () => {
    mocks.get.mockResolvedValueOnce(null).mockResolvedValueOnce(stored);
    const { result } = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    expect(result.current.preparing).toBe(true);
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(result.current.data?.cards).toHaveLength(1);
  });

  // Guards that locking the vault drops visible and remembered For you cards immediately.
  it("clears all remembered and visible cards when the vault locks", async () => {
    mocks.get.mockResolvedValueOnce(stored).mockResolvedValueOnce(stored).mockReturnValue(new Promise(() => undefined));
    const { result, rerender, unmount } = renderHook(
      ({ enabled }) => usePodForYou({ userId: "owner-1", enabled }),
      { initialProps: { enabled: true } },
    );
    await waitFor(() => expect(result.current.data?.cards[0]?.title).toBe("Old idea"));

    act(() => advanceVaultSessionEpoch());
    expect(result.current.data).toBeNull();
    expect(podForYouCacheSizeForTests()).toBe(0);

    rerender({ enabled: false });
    expect(result.current.data).toBeNull();
    unmount();

    const reopened = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    expect(reopened.result.current.data).toBeNull();
  });

  // Guards that silent token renewal keeps visible and remembered For you cards without hiding them.
  it("keeps visible and remembered cards across silent token renewal", async () => {
    mocks.get.mockResolvedValueOnce(stored).mockResolvedValueOnce(stored);
    const { result, unmount } = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    await waitFor(() => expect(result.current.data?.cards[0]?.title).toBe("Old idea"));

    act(() => advanceVaultSessionEpoch({ renewal: true }));
    expect(result.current.data?.cards[0]?.title).toBe("Old idea");
    unmount();

    mocks.get.mockReturnValue(new Promise(() => undefined));
    const reopened = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    expect(reopened.result.current.data?.cards[0]?.title).toBe("Old idea");
    expect(reopened.result.current.loaded).toBe(true);
    expect(podForYouCacheSizeForTests()).toBe(1);
  });

  // Guards that the card never offers a retry the sandbox would refuse.
  it("offers no retry while the sandbox waits after a failed run", async () => {
    mocks.get.mockResolvedValue({ ...stored, status: "failed" });
    mocks.refresh.mockResolvedValue("cooldown");
    const { result } = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    await waitFor(() => expect(result.current.retry).toBeNull());
    expect(result.current.failed).toBe(true);
    expect(result.current.preparing).toBe(false);
  });

  // Guards that a failed read while cards are being made retries up to the bound, recovers on success, and settles to failed when retries run out.
  it("retries failed polls while making cards and settles to failed after bounded retries", async () => {
    vi.useFakeTimers();
    const making = { status: "none", generatedAt: null, running: true, cards: [] };
    const ready = { status: "ready", generatedAt: "2026-12-28T07:00:00.000Z", running: false, cards: [card] };
    mocks.get
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(making)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(ready);

    const first = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(first.result.current.preparing).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(first.result.current.preparing).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(first.result.current.preparing).toBe(false);
    expect(first.result.current.data?.cards[0]?.title).toBe("Old idea");
    expect(first.result.current.failed).toBe(false);
    first.unmount();

    resetPodForYouForTests();
    mocks.get.mockReset();
    mocks.refresh.mockReset().mockResolvedValue("started");
    const makingWithEarlier = { status: "ready", generatedAt: "2026-12-27T07:00:00.000Z", running: true, cards: [card] };
    mocks.get
      .mockResolvedValueOnce(stored)
      .mockResolvedValueOnce(makingWithEarlier)
      .mockResolvedValue(null);

    const second = renderHook(() => usePodForYou({ userId: "owner-2", enabled: true }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(second.result.current.preparing).toBe(true);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    }
    expect(second.result.current.preparing).toBe(false);
    expect(second.result.current.failed).toBe(true);
    expect(second.result.current.data?.cards[0]?.title).toBe("Old idea");
    const callsAtStop = mocks.get.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mocks.get).toHaveBeenCalledTimes(callsAtStop);
  });
});
