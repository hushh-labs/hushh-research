import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetCalendarSyncFeed, runCalendarSync, SYNC_FAILURE_BACKOFF_CAP_MS, SYNC_FAILURE_BACKOFF_MS, SYNC_MIN_INTERVAL_MS,
} from "@/lib/calendar/calendar-sync-feed";
import type { CalendarSyncResult } from "@/lib/services/google-calendar-service";

const ready = (seq: number, extra: Partial<CalendarSyncResult> = {}): CalendarSyncResult => ({
  sync: { state: "ready", changed: 0, full: false }, change_seq: seq, changes: [], complete: true, ...extra,
});

function harness(results: Array<CalendarSyncResult | Error>) {
  let clock = 1_000_000;
  const calls: Array<{ sinceSeq: number; accountId?: string; run?: boolean }> = [];
  const queue = [...results];
  const sync = vi.fn(async (params: { sinceSeq: number; accountId?: string; run?: boolean }) => {
    calls.push({ sinceSeq: params.sinceSeq, accountId: params.accountId, run: params.run });
    const next = queue.shift() ?? ready(0);
    if (next instanceof Error) throw next;
    return next;
  });
  const onChanged = vi.fn();
  const run = (overrides: Record<string, unknown> = {}) => runCalendarSync({
    userId: "owner", accountId: "default", getIdToken: async () => "token", onChanged, now: () => clock,
    sync: sync as never, ...overrides,
  });
  return { run, calls, sync, onChanged, advance: (ms: number) => { clock += ms; } };
}

describe("Calendar change feed controller", () => {
  beforeEach(() => resetCalendarSyncFeed());

  it("learns the position on the first answer without refreshing a page that just loaded", async () => {
    const h = harness([ready(7, { changes: [{ event_id: "a", status: "confirmed", start_at: null, end_at: null, all_day: false, recurring_event_id: null, is_recurring_master: false, change_seq: 7 }] })]);
    expect(await h.run()).toBe("baseline");
    expect(h.calls[0]).toMatchObject({ sinceSeq: Number.MAX_SAFE_INTEGER, run: true });
    expect(h.onChanged).not.toHaveBeenCalled();
  });

  it("publishes one refresh when the position moved and none when it did not", async () => {
    const h = harness([ready(3), ready(3), ready(5)]);
    await h.run();
    h.advance(SYNC_MIN_INTERVAL_MS);
    expect(await h.run()).toBe("unchanged");
    expect(h.calls[1].sinceSeq).toBe(3);
    h.advance(SYNC_MIN_INTERVAL_MS);
    expect(await h.run()).toBe("changed");
    expect(h.calls[2].sinceSeq).toBe(3);
    expect(h.onChanged).toHaveBeenCalledTimes(1);
  });

  it("makes one request while another is in flight, however many surfaces ask", async () => {
    let finish!: (value: CalendarSyncResult) => void;
    const slow = vi.fn(() => new Promise<CalendarSyncResult>(resolve => { finish = resolve; }));
    const h = harness([]);
    const first = h.run({ sync: slow });
    const second = h.run({ sync: slow });
    const third = h.run({ sync: slow });
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
    finish(ready(1));
    expect(await first).toBe("baseline");
    expect(await second).toBe("baseline");
    expect(await third).toBe("baseline");
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("keeps a minimum gap between requests for one account and keeps accounts and owners apart", async () => {
    const h = harness([ready(1), ready(1), ready(1)]);
    await h.run();
    expect(await h.run()).toBe("skipped");
    h.advance(SYNC_MIN_INTERVAL_MS - 1);
    expect(await h.run()).toBe("skipped");
    expect(h.sync).toHaveBeenCalledTimes(1);
    await h.run({ accountId: "work" });
    await h.run({ userId: "someone-else" });
    expect(h.sync).toHaveBeenCalledTimes(3);
  });

  it("waits longer after each failure, up to a cap, and recovers on success", async () => {
    const h = harness([new Error("down"), new Error("down"), ready(2), ready(2)]);
    expect(await h.run()).toBe("failed");
    h.advance(SYNC_MIN_INTERVAL_MS);
    expect(await h.run()).toBe("skipped");
    h.advance(SYNC_FAILURE_BACKOFF_MS);
    expect(await h.run()).toBe("failed");
    h.advance(SYNC_FAILURE_BACKOFF_MS * 2 - 1);
    expect(await h.run()).toBe("skipped");
    h.advance(1);
    expect(await h.run()).toBe("baseline");
    h.advance(SYNC_MIN_INTERVAL_MS);
    expect(await h.run()).toBe("unchanged");
    expect(SYNC_FAILURE_BACKOFF_CAP_MS).toBeGreaterThan(SYNC_FAILURE_BACKOFF_MS);
  });

  it("re-learns the position when the feed restarts at a lower one, without refreshing", async () => {
    const h = harness([ready(40), ready(2), ready(3)]);
    await h.run();
    h.advance(SYNC_MIN_INTERVAL_MS);
    expect(await h.run()).toBe("baseline");
    expect(h.onChanged).not.toHaveBeenCalled();
    h.advance(SYNC_MIN_INTERVAL_MS);
    expect(await h.run()).toBe("changed");
    expect(h.calls[2].sinceSeq).toBe(2);
    expect(h.onChanged).toHaveBeenCalledTimes(1);
  });

  it("treats a reported sync failure as a failure, and a busy or gone feed as nothing to refresh", async () => {
    const h = harness([
      ready(0, { sync: { state: "failed", changed: 0, full: false, reason: "calendar_unavailable" } }),
      ready(4, { sync: { state: "busy", changed: 0, full: false } }),
    ]);
    expect(await h.run()).toBe("failed");
    h.advance(SYNC_FAILURE_BACKOFF_MS);
    expect(await h.run()).toBe("unchanged");
    expect(h.onChanged).not.toHaveBeenCalled();
  });

  it("publishes nothing for an answer that arrives after the owner or session changed", async () => {
    const h = harness([ready(1), ready(9)]);
    await h.run();
    h.advance(SYNC_MIN_INTERVAL_MS);
    let current = true;
    const pending = h.run({ isCurrent: () => current });
    current = false;
    expect(await pending).toBe("skipped");
    const controller = new AbortController();
    h.advance(SYNC_MIN_INTERVAL_MS * 2);
    controller.abort();
    expect(await h.run({ signal: controller.signal })).toBe("skipped");
    expect(h.onChanged).not.toHaveBeenCalled();
  });
});
