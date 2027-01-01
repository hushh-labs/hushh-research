import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheService } from "@/lib/services/cache-service";
import {
  CONNECTOR_STATUS_FRESH_TTL_MS,
  fetchPrivateGoogleConnectorStatuses,
  invalidatePrivateGoogleConnectorStatus,
  peekPrivateGoogleConnectorStatuses,
  purgePrivateGoogleConnectorStatuses,
  prewarmPrivateGoogleConnectorStatuses,
} from "@/lib/cache/connector-status-cache";
import { privateGoogleStatus } from "@/lib/services/private-google-connections";
import {
  advanceVaultSessionEpoch,
  snapshotVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import {
  SCRIM_SAME_GESTURE_GUARD_MS,
  isOpeningScrimGhostClick,
  isOpeningScrimSameGesture,
} from "@/components/app-ui/side-pane-surface";

vi.mock("@/lib/services/private-google-connections", () => ({
  privateGoogleStatus: vi.fn(),
}));

describe("CacheService bounded O(1) LRU, dedupe, and setIfChanged", () => {
  const cache = CacheService.getInstance();
  const originalMax = cache.getMaxEntries();

  beforeEach(() => {
    cache.clear();
    cache.setMaxEntries(originalMax);
  });

  afterEach(() => {
    cache.clear();
    cache.setMaxEntries(originalMax);
    vi.useRealTimers();
  });

  it("enforces bounded LRU capacity and promotes reads on get()", () => {
    cache.setMaxEntries(3);
    cache.set("a", 1, 60_000);
    cache.set("b", 2, 60_000);
    cache.set("c", 3, 60_000);
    // Access "a" so "b" becomes least recently used.
    expect(cache.get<number>("a")).toBe(1);
    cache.set("d", 4, 60_000);
    expect(cache.peek("b")).toBeNull();
    expect(cache.peek("a")?.data).toBe(1);
    expect(cache.peek("c")?.data).toBe(3);
    expect(cache.peek("d")?.data).toBe(4);
    expect(cache.getStats().size).toBe(3);
  });

  it("coalesces concurrent async reads into a single in-flight promise", async () => {
    let resolve!: (value: string) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<string>((r) => {
          resolve = r;
        }),
    );
    const p1 = cache.dedupe("shared-key", fetcher);
    const p2 = cache.dedupe("shared-key", fetcher);
    const p3 = cache.dedupe("shared-key", fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cache.getStats().inflight).toBe(1);
    resolve("ok");
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual(["ok", "ok", "ok"]);
    expect(cache.getStats().inflight).toBe(0);
  });

  it("refreshes TTL without emitting subscriber events when fingerprint is unchanged", () => {
    const events: string[] = [];
    const unsubscribe = cache.subscribe((event) => events.push(event.type));
    try {
      expect(cache.setIfChanged("snap", { v: 1 }, 60_000, "fp-1")).toBe(true);
      expect(cache.setIfChanged("snap", { v: 1 }, 60_000, "fp-1")).toBe(false);
      expect(cache.setIfChanged("snap", { v: 2 }, 60_000, "fp-2")).toBe(true);
      expect(events).toEqual(["set", "set"]);
    } finally {
      unsubscribe();
    }
  });

  it("evicts expired entries on evictExpired()", () => {
    vi.useFakeTimers();
    cache.set("short", "bye", 1_000);
    cache.set("long", "stay", 60_000);
    vi.advanceTimersByTime(2_000);
    expect(cache.evictExpired()).toBe(1);
    expect(cache.peek("short")).toBeNull();
    expect(cache.peek("long")?.data).toBe("stay");
  });
});

describe("connector-status-cache vault-epoch SWR", () => {
  beforeEach(() => {
    purgePrivateGoogleConnectorStatuses();
    vi.mocked(privateGoogleStatus).mockReset().mockResolvedValue({
      status: "connected",
      capabilities: { read: true, manage: true },
    } as never);
  });

  afterEach(() => {
    purgePrivateGoogleConnectorStatuses();
    vi.useRealTimers();
  });

  it("coalesces concurrent opens into 1 batch of 4 probes and serves fresh peeks with 0 network calls", async () => {
    const epoch = snapshotVaultSessionEpoch();
    const [first, second] = await Promise.all([
      fetchPrivateGoogleConnectorStatuses("owner-1", epoch),
      fetchPrivateGoogleConnectorStatuses("owner-1", epoch),
    ]);
    expect(first?.statuses.gmail).toBe("connected");
    expect(second?.statuses.calendar).toBe("connected");
    expect(privateGoogleStatus).toHaveBeenCalledTimes(4);

    // Subsequent warm open hits L1 with zero network requests.
    const warm = peekPrivateGoogleConnectorStatuses("owner-1", epoch);
    expect(warm?.isFresh).toBe(true);
    await fetchPrivateGoogleConnectorStatuses("owner-1", epoch);
    expect(privateGoogleStatus).toHaveBeenCalledTimes(4);

    // Explicit force bypasses fresh TTL for manual "Check connection".
    await fetchPrivateGoogleConnectorStatuses("owner-1", epoch, { force: true });
    expect(privateGoogleStatus).toHaveBeenCalledTimes(8);
  });

  it("shares a pending prewarm and keeps an early Calendar recheck when Drive settles late", async () => {
    const epoch = snapshotVaultSessionEpoch();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let calendars = 0;
    vi.mocked(privateGoogleStatus).mockImplementation(async connector => {
      if (connector === "drive") await pending;
      return { status: "connected", connectorId: connector, accessLevel: "read",
        capabilities: { read: true, manage: connector === "calendar" && ++calendars === 1 } };
    });
    const prewarm = prewarmPrivateGoogleConnectorStatuses("owner-1", epoch);
    const calendar = (force = false) =>
      fetchPrivateGoogleConnectorStatuses("owner-1", epoch, { connector: "calendar", force });
    const first = await calendar();
    expect(first?.managed.calendar).toBe(true);
    expect(peekPrivateGoogleConnectorStatuses("owner-1", epoch)?.isFresh).toBe(false);
    await calendar();
    expect(privateGoogleStatus).toHaveBeenCalledTimes(4);
    await Promise.all([calendar(true), calendar(true)]);
    expect(privateGoogleStatus).toHaveBeenCalledTimes(5);
    finish();
    await prewarm;
    const warm = peekPrivateGoogleConnectorStatuses("owner-1", epoch);
    expect(warm?.isFresh).toBe(true);
    expect(warm?.data.managed.calendar).toBe(false);
  });

  it("isolates a pending read from a different owner's purge", async () => {
    const epoch = snapshotVaultSessionEpoch();
    const read = fetchPrivateGoogleConnectorStatuses("owner-2", epoch, { connector: "calendar" });
    purgePrivateGoogleConnectorStatuses("owner-1");
    expect((await read)?.statuses.calendar).toBe("connected");
    expect(peekPrivateGoogleConnectorStatuses("owner-1", epoch)).toBeNull();
  });

  it("drops a late save's fresh absent row without evicting another owner or connector", async () => {
    const epoch = snapshotVaultSessionEpoch();
    vi.mocked(privateGoogleStatus).mockResolvedValueOnce({
      connectorId: "gmail", status: "absent", accessLevel: null, capabilities: { read: false, manage: false },
    });
    const gmail = (owner: string) => fetchPrivateGoogleConnectorStatuses(owner, epoch, { connector: "gmail" });
    expect((await gmail("owner"))?.statuses.gmail).toBe("absent");
    await gmail("owner_other");
    await fetchPrivateGoogleConnectorStatuses("owner", epoch, { connector: "calendar" });

    invalidatePrivateGoogleConnectorStatus("owner", epoch, "gmail");
    expect(peekPrivateGoogleConnectorStatuses("owner", epoch)?.data.statuses).toEqual({ calendar: "connected" });
    expect((await gmail("owner_other"))?.statuses.gmail).toBe("connected");
    expect((await gmail("owner"))?.statuses.gmail).toBe("connected");
    expect(privateGoogleStatus).toHaveBeenCalledTimes(4);
  });

  it("retires old Gmail reads even in a shared prewarm and leaves sibling reads usable", async () => {
    const epoch = snapshotVaultSessionEpoch();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let gmailReads = 0;
    vi.mocked(privateGoogleStatus).mockImplementation(async connector => {
      const old = connector === "gmail" && ++gmailReads === 1;
      if (old || connector === "drive") await pending;
      return { connectorId: connector, status: old ? "absent" : "connected",
        accessLevel: old ? null : "read", capabilities: { read: !old, manage: false } };
    });
    const prewarm = prewarmPrivateGoogleConnectorStatuses("owner", epoch);
    const gmail = () => fetchPrivateGoogleConnectorStatuses("owner", epoch, { connector: "gmail" });
    const old = gmail();
    const drive = fetchPrivateGoogleConnectorStatuses("owner", epoch, { connector: "drive" });
    invalidatePrivateGoogleConnectorStatus("owner", epoch, "gmail");
    const fresh = gmail();
    finish();
    expect((await fresh)?.statuses.gmail).toBe("connected");
    expect(await prewarm).toBeNull();
    expect(await old).toBeNull();
    expect((await drive)?.statuses.drive).toBe("connected");
    expect(peekPrivateGoogleConnectorStatuses("owner", epoch)?.data.statuses.gmail).toBe("connected");
    expect(privateGoogleStatus).toHaveBeenCalledTimes(5);
  });

  it.each(["lock", "purge", "owner"])("drops late row results after %s", async reason => {
    const epoch = snapshotVaultSessionEpoch();
    let current = true;
    const read = fetchPrivateGoogleConnectorStatuses("owner-1", epoch, {
      connector: "calendar", isCurrent: () => current,
    });
    if (reason === "lock") advanceVaultSessionEpoch();
    if (reason === "purge") purgePrivateGoogleConnectorStatuses("owner-1");
    if (reason === "owner") current = false;
    await expect(read).resolves.toBeNull();
    expect(peekPrivateGoogleConnectorStatuses("owner-1", epoch)).toBeNull();
  });

  it("retains stale snapshot inside 10m SWR window and auto-purges immediately on vault lock", async () => {
    vi.useFakeTimers();
    const epoch = snapshotVaultSessionEpoch();
    await fetchPrivateGoogleConnectorStatuses("owner-1", epoch);
    vi.advanceTimersByTime(CONNECTOR_STATUS_FRESH_TTL_MS + 5_000);
    const stale = peekPrivateGoogleConnectorStatuses("owner-1", epoch);
    expect(stale).not.toBeNull();
    expect(stale?.isStale).toBe(true);

    advanceVaultSessionEpoch();
    expect(peekPrivateGoogleConnectorStatuses("owner-1", epoch)).toBeNull();
    expect(
      peekPrivateGoogleConnectorStatuses("owner-1", snapshotVaultSessionEpoch()),
    ).toBeNull();
  });
});

describe("side-pane mobile touch ghost-click scrim guard", () => {
  it("suppresses same-gesture pointerdown and trailing synthetic touch click without prior scrim pointerdown", () => {
    const now = performance.now();
    expect(isOpeningScrimSameGesture(now - 10, now)).toBe(true);
    expect(isOpeningScrimSameGesture(now - SCRIM_SAME_GESTURE_GUARD_MS - 10, now)).toBe(false);

    // Trailing mobile synthetic click (detail=1) at t=90ms with zero scrim pointerdown must be ignored.
    expect(isOpeningScrimGhostClick({ detail: 1 }, now - 90, 0, now)).toBe(true);
    // Real keyboard activation (detail=0) still works.
    expect(isOpeningScrimGhostClick({ detail: 0 }, now - 90, 0, now)).toBe(false);
    // Intentional tap on the scrim (has its own pointerdown after opening) is allowed.
    expect(isOpeningScrimGhostClick({ detail: 1 }, now - 90, now - 15, now)).toBe(false);
  });
});
