import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ get: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/services/pod-feed-for-you", () => ({ getPodForYou: mocks.get, refreshPodForYou: mocks.refresh }));

import { resetPodForYouForTests, usePodForYou } from "@/lib/feed/use-pod-for-you";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const card = { id: "c1", kind: "idea", title: "Old idea", summary: "", why: "", topic: "", url: null, source: null };
const stored = { status: "ready", generatedAt: "2026-12-27T07:00:00.000Z", running: false, cards: [card] };

describe("usePodForYou", () => {
  beforeEach(() => {
    resetPodForYouForTests();
    mocks.get.mockReset();
    mocks.refresh.mockReset().mockResolvedValue("started");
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

  it("keeps the cards through a silent token renewal", async () => {
    mocks.get.mockResolvedValue(stored);
    const { result, unmount } = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => advanceVaultSessionEpoch({ renewal: true }));
    expect(result.current.data?.cards[0]?.title).toBe("Old idea");
    unmount();
    // Reopening Feed after the renewal shows them at once, before any read lands.
    mocks.get.mockReturnValue(new Promise(() => undefined));
    const again = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    expect(again.result.current.data?.cards[0]?.title).toBe("Old idea");
    again.unmount();
  });

  it("keeps no cards after the vault locks", async () => {
    mocks.get.mockResolvedValue(stored);
    const { result, unmount } = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => advanceVaultSessionEpoch());
    expect(result.current.data).toBeNull();
    unmount();
    mocks.get.mockReturnValue(new Promise(() => undefined));
    const again = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    expect(again.result.current.data).toBeNull();
    expect(again.result.current.loaded).toBe(false);
    again.unmount();
  });

  it("clears the refresh cooldown when the vault locks so the next unlock refreshes immediately", async () => {
    mocks.get.mockResolvedValue(stored);
    const first = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
    act(() => advanceVaultSessionEpoch());
    first.unmount();

    const second = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(2));
    second.unmount();
  });

  it("keeps watching a run after one failed read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const making = { ...stored, running: true, cards: [] };
      mocks.get.mockResolvedValueOnce(making).mockResolvedValueOnce(null).mockResolvedValueOnce(stored);
      const { result } = renderHook(() => usePodForYou({ userId: "owner-1", enabled: true }));
      await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
      expect(result.current.preparing).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await waitFor(() => expect(result.current.data?.cards).toHaveLength(1));
      expect(result.current.preparing).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
