import { act, renderHook } from "@testing-library/react";
import { usePuppyLink } from "@/lib/services/use-puppy-link";
import { HEARTBEAT_FRESH_MS } from "@/lib/trusted-device/sync-display";
import { watchPuppyPairing } from "@/lib/services/puppy-link-store";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listTrustedDevices: vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner-1" }) }));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    listTrustedDevices: mocks.listTrustedDevices,
  },
}));

import {
  PUPPY_LINK_POLL_MS,
  getPuppyLinkSnapshot,
  refreshPuppyLink,
  resetPuppyLinkStoreForTests,
  subscribePuppyLink,
} from "@/lib/services/puppy-one-service";

/**
 * One reader of the link for the whole page.
 *
 * The chat panel and the machine strip used to poll One on their own
 * cadences, and disagreed on screen for up to five minutes after a heartbeat.
 * These pin the two things that stop that: every subscriber shares one poll,
 * and a page with no Puppy surface costs One nothing.
 */

function devices(rows: unknown[]) {
  return { ok: true, json: async () => ({ devices: rows }) } as Response;
}

beforeEach(() => {
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionOwner("owner-1");
  vi.useFakeTimers();
  resetPuppyLinkStoreForTests();
  mocks.listTrustedDevices.mockResolvedValue(devices([]));
});

afterEach(() => {
  resetPuppyLinkStoreForTests();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("the shared Puppy One link store", () => {
  it.each(["owner-2", "owner-1"])("retires pending device discovery across reauthentication as %s", async nextOwner => {
    let release!: (value: Response) => void;
    mocks.listTrustedDevices.mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve; }));
    const heard = vi.fn();
    const unsubscribe = subscribePuppyLink(heard);
    const previous = refreshPuppyLink();
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner(nextOwner);
    expect(getPuppyLinkSnapshot()).toBeNull();
    let finishCurrent!: (value: Response) => void;
    mocks.listTrustedDevices.mockReturnValueOnce(new Promise<Response>(resolve => { finishCurrent = resolve; }));
    const current = refreshPuppyLink();
    release(devices([{ device_id: "retired", status: "active", last_heartbeat_at: Date.now(), heartbeat: {} }]));
    expect((await previous).device).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    expect(refreshPuppyLink()).toBe(current);
    finishCurrent(devices([]));
    expect((await current).state).toBe("unlinked");
    expect(heard).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("releases a stalled read so a later refresh can recover", async () => {
    mocks.listTrustedDevices.mockReturnValueOnce(new Promise(() => {}));
    const stalled = refreshPuppyLink();

    await vi.advanceTimersByTimeAsync(20_000);
    expect((await stalled).state).toBe("unavailable");

    mocks.listTrustedDevices.mockResolvedValueOnce(devices([]));
    const recovered = refreshPuppyLink();
    expect(recovered).not.toBe(stalled);
    expect((await recovered).state).toBe("unlinked");
  });

  it("reads once for any number of subscribers, and tells all of them", async () => {
    const first = vi.fn();
    const second = vi.fn();
    subscribePuppyLink(first);
    subscribePuppyLink(second);

    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first.mock.calls[0][0]).toEqual(second.mock.calls[0][0]);
    expect(getPuppyLinkSnapshot()?.state).toBe("unlinked");
  });

  it.each(["unlinked", "revoked"])("pauses idle reads while %s and resumes after pairing", async state => {
    const mac = { platform: "macos", device_id: "mac" };
    mocks.listTrustedDevices.mockResolvedValue(devices(state === "revoked" ? [{ ...mac, status: "revoked" }] : []));
    subscribePuppyLink(vi.fn());
    await vi.advanceTimersByTimeAsync(PUPPY_LINK_POLL_MS * 3);
    expect(getPuppyLinkSnapshot()?.state).toBe(state);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(1);

    const closeMenu = watchPuppyPairing();
    const closeCard = watchPuppyPairing();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(2);
    closeMenu();
    await vi.advanceTimersByTimeAsync(PUPPY_LINK_POLL_MS);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(3);
    closeCard();
    await vi.advanceTimersByTimeAsync(PUPPY_LINK_POLL_MS * 2);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(3);

    mocks.listTrustedDevices.mockResolvedValue(devices([{ ...mac, status: "active" }]));
    expect((await refreshPuppyLink()).state).toBe("quiet");
    await vi.advanceTimersByTimeAsync(PUPPY_LINK_POLL_MS);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(5);
  });

  it("does not apply one owner's idle state to another owner", async () => {
    subscribePuppyLink(vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    publishValidatedAuthSessionOwner("owner-2");
    await vi.advanceTimersByTimeAsync(PUPPY_LINK_POLL_MS);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(2);
  });

  it("retains a settled badge on close without polling or exposing it after lock or owner change", async () => {
    mocks.listTrustedDevices.mockResolvedValue(devices([{
      platform: "macos", device_id: "mac", status: "active", last_heartbeat_at: Date.now(),
    }]));
    const view = renderHook(({ enabled, open }) => usePuppyLink(enabled, open),
      { initialProps: { enabled: true, open: false } });
    expect(mocks.listTrustedDevices).not.toHaveBeenCalled();
    view.rerender({ enabled: true, open: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const live = view.result.current;
    expect(live?.state).toBe("live");
    view.rerender({ enabled: true, open: false });
    expect(view.result.current).toBe(live);
    view.rerender({ enabled: true, open: true });
    expect(view.result.current).toBe(live);
    view.rerender({ enabled: true, open: false });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_FRESH_MS + 1);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(1);
    view.rerender({ enabled: true, open: true });
    expect(view.result.current?.state).toBe("quiet");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(2);
    view.rerender({ enabled: false, open: false });
    expect(view.result.current).toBeNull();
    publishValidatedAuthSessionOwner("owner-2");
    view.rerender({ enabled: true, open: false });
    expect(view.result.current).toBeNull();
    view.unmount();
  });

  // The shared scheduler polls on wall-clock minute boundaries. Exercise
  // expiry both between polls and just after a legitimate scheduled read.
  it.each([
    { startMs: 5000, reads: 1 },
    { startMs: PUPPY_LINK_POLL_MS - 500, reads: 2 },
  ])("expires a live badge locally at minute offset $startMs", async ({ startMs, reads }) => {
    vi.setSystemTime(Date.UTC(2026, 0, 1) + startMs);
    mocks.listTrustedDevices.mockResolvedValue(devices([{
      platform: "macos", device_id: "mac", status: "active",
      last_heartbeat_at: Date.now() - HEARTBEAT_FRESH_MS + 1000,
    }]));
    const heard = vi.fn();
    const stop = subscribePuppyLink(heard);
    await vi.advanceTimersByTimeAsync(1000);
    expect(getPuppyLinkSnapshot()?.state).toBe("live");
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(reads);
    await vi.advanceTimersByTimeAsync(1);
    expect(heard).toHaveBeenLastCalledWith(expect.objectContaining({ state: "quiet" }));
    expect(getPuppyLinkSnapshot()).toBe(getPuppyLinkSnapshot());
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(reads);
    stop();
  });

  it("polls on one interval, not one per subscriber", async () => {
    mocks.listTrustedDevices.mockResolvedValue(devices([{
      platform: "macos", device_id: "mac", status: "active", last_heartbeat_at: Date.now(),
    }]));
    subscribePuppyLink(() => {});
    subscribePuppyLink(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PUPPY_LINK_POLL_MS);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(PUPPY_LINK_POLL_MS);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(3);
  });

  it("stops polling when the last subscriber leaves", async () => {
    mocks.listTrustedDevices.mockResolvedValue({ ok: false });
    const stopFirst = subscribePuppyLink(() => {});
    const stopSecond = subscribePuppyLink(() => {});
    await vi.advanceTimersByTimeAsync(0);

    stopFirst();
    await vi.advanceTimersByTimeAsync(PUPPY_LINK_POLL_MS);
    // One subscriber is still listening, so the poll goes on.
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(2);

    stopSecond();
    await vi.advanceTimersByTimeAsync(PUPPY_LINK_POLL_MS * 3);
    // Nobody is listening: One is not asked again.
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(2);
  });

  it("shares an in-flight read rather than starting a second", async () => {
    let release: (value: Response) => void = () => {};
    mocks.listTrustedDevices.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );

    const a = refreshPuppyLink();
    const b = refreshPuppyLink();
    expect(a).toBe(b);
    expect(mocks.listTrustedDevices).toHaveBeenCalledTimes(1);

    release(
      devices([
        {
          device_id: "dev-1",
          device_name: "Kushal's Mac",
          platform: "macos",
          status: "active",
          created_at: Date.now(),
          last_heartbeat_at: Date.now(),
          heartbeat: { current_model: "gemma" },
        },
      ]),
    );
    const link = await a;
    expect(link.state).toBe("live");
    expect(getPuppyLinkSnapshot()).toBe(link);
  });

  it("turns a failed read into unavailable, never into install advice", async () => {
    mocks.listTrustedDevices.mockRejectedValueOnce(new Error("backend down"));
    const heard = vi.fn();
    subscribePuppyLink(heard);
    await vi.advanceTimersByTimeAsync(0);
    expect(heard.mock.calls[0][0].state).toBe("unavailable");
  });
});
