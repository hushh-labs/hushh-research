import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const routing = vi.hoisted(() => ({ value: false as boolean | undefined }));
const sync = vi.hoisted(() => vi.fn());
const notify = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/calendar-private-custody", () => ({ knownCalendarRouting: () => routing.value }));
vi.mock("@/lib/calendar/calendar-refresh", () => ({ notifyCalendarChanged: notify }));
vi.mock("@/lib/auth/session-owner", () => ({
  getAuthSessionGeneration: () => 1,
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner", generation: 1 }),
}));
vi.mock("@/lib/services/google-calendar-service", () => ({ GoogleCalendarService: { sync } }));

import { resetCalendarSyncFeed, SYNC_MIN_INTERVAL_MS } from "@/lib/calendar/calendar-sync-feed";
import { SYNC_START_DELAY_MS, useCalendarSyncFeed } from "@/lib/calendar/use-calendar-sync-feed";

const answer = (seq: number) => ({ sync: { state: "ready", changed: 0, full: false }, change_seq: seq, changes: [], complete: true });
const props = (accountIds = ["default"]) => ({ userId: "owner", accountIds, connectionRevision: 0, getIdToken: async () => "token" });

describe("useCalendarSyncFeed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetCalendarSyncFeed();
    sync.mockReset().mockResolvedValue(answer(1));
    notify.mockReset();
    routing.value = false;
  });
  afterEach(() => vi.useRealTimers());

  it("starts after first paint for an owner whose Google the hub holds", async () => {
    renderHook(() => useCalendarSyncFeed(props()));
    expect(sync).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_START_DELAY_MS + 10); });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync.mock.calls[0][0]).toMatchObject({ accountId: "default", run: true });
    expect(notify).not.toHaveBeenCalled();
  });

  it("also starts for a private agent owner, whose feed the service answers from their agent", async () => {
    routing.value = true;
    renderHook(() => useCalendarSyncFeed(props()));
    await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_START_DELAY_MS + 10); });
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it("does nothing for an owner whose routing is not known yet, or no connected account", async () => {
    routing.value = undefined;
    renderHook(() => useCalendarSyncFeed(props()));
    routing.value = false;
    renderHook(() => useCalendarSyncFeed(props([])));
    await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_START_DELAY_MS * 5); });
    expect(sync).not.toHaveBeenCalled();
  });

  it("publishes one refresh when a later check finds the feed moved, and asks each account once", async () => {
    sync.mockResolvedValueOnce(answer(1)).mockResolvedValueOnce(answer(1)).mockResolvedValueOnce(answer(2));
    renderHook(() => useCalendarSyncFeed(props(["default", "work"])));
    await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_START_DELAY_MS + 10); });
    expect(sync).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SYNC_MIN_INTERVAL_MS * 6);
    });
    expect(notify).toHaveBeenCalledWith("owner");
    expect(notify.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("stops checking when the workspace goes away", async () => {
    const view = renderHook(() => useCalendarSyncFeed(props()));
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_START_DELAY_MS * 10); });
    expect(sync).not.toHaveBeenCalled();
  });
});
