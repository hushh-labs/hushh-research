// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  idleSchedulerTaskIds,
  registerPeriodicTask,
  resetIdleSchedulerForTests,
} from "@/lib/perf/idle-scheduler";
import { syncCoarseClock, useCoarseClock } from "@/lib/perf/use-periodic-task";

/**
 * One wake for everything that is due, aligned to the interval, after a frame, never
 * while hidden, caught up on return.
 */
describe("idle scheduler", () => {
  let visibility: DocumentVisibilityState = "visible";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-21T10:00:00.000Z"));
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      setTimeout(() => cb(performance.now()), 16);
      return 1;
    });
  });

  afterEach(() => {
    resetIdleSchedulerForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("runs two tasks with the same interval in one aligned wake", async () => {
    const order: string[] = [];
    registerPeriodicTask({ id: "a", intervalMs: 45_000, run: () => void order.push(`a@${Date.now()}`) });
    vi.advanceTimersByTime(700);
    registerPeriodicTask({ id: "b", intervalMs: 45_000, run: () => void order.push(`b@${Date.now()}`) });
    expect(idleSchedulerTaskIds()).toEqual(["a", "b"]);

    await vi.advanceTimersByTimeAsync(46_000);
    expect(order).toHaveLength(2);
    const [aAt, bAt] = order.map((entry) => Number(entry.split("@")[1]));
    expect(aAt).toBe(bAt);
    // Both ran at the 45 s multiple, not 45 s after their own registration.
    expect(aAt % 45_000).toBeLessThan(100);
  });

  it("runs the task after an animation frame and a macrotask, not inside the timer", async () => {
    const ran = vi.fn();
    registerPeriodicTask({ id: "t", intervalMs: 5_000, run: ran });
    await vi.advanceTimersByTimeAsync(5_000 - 1);
    expect(ran).not.toHaveBeenCalled();
    // The timer fires at the 5 s multiple; the run waits for rAF (16 ms) + setTimeout(0).
    await vi.advanceTimersByTimeAsync(10);
    expect(ran).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it("stays silent while hidden and catches up on return", async () => {
    const ran = vi.fn();
    registerPeriodicTask({ id: "h", intervalMs: 5_000, run: ran });
    visibility = "hidden";
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ran).not.toHaveBeenCalled();
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(50);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it("never overlaps a task with itself and unregisters cleanly", async () => {
    let release: (() => void) | null = null;
    const ran = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const unregister = registerPeriodicTask({ id: "slow", intervalMs: 5_000, run: ran });
    await vi.advanceTimersByTimeAsync(5_100);
    expect(ran).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(ran).toHaveBeenCalledTimes(1);
    release!();
    await vi.advanceTimersByTimeAsync(5_100);
    expect(ran).toHaveBeenCalledTimes(2);
    unregister();
    expect(idleSchedulerTaskIds()).toEqual([]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ran).toHaveBeenCalledTimes(2);
  });

  it("runs an immediate task once right away, then on its cadence", async () => {
    const ran = vi.fn();
    registerPeriodicTask({ id: "i", intervalMs: 5_000, run: ran, immediate: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(ran).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(ran).toHaveBeenCalledTimes(2);
  });

  it("useCoarseClock resyncs immediately on visibilitychange and skips timers while disabled", async () => {
    const { result, rerender, unmount } = renderHook(
      ({ enabled }) => useCoarseClock(30_000, { enabled }),
      { initialProps: { enabled: false } },
    );
    expect(idleSchedulerTaskIds()).toEqual([]);

    vi.advanceTimersByTime(10_000);
    const expectedOnEnable = Date.now();
    rerender({ enabled: true });
    expect(idleSchedulerTaskIds()).toEqual(["coarse-clock:30000"]);
    expect(result.current).toBe(expectedOnEnable);

    // Returning from background before the 30s tick must refresh immediately.
    visibility = "hidden";
    vi.advanceTimersByTime(4_000);
    visibility = "visible";
    const expectedOnReturn = Date.now();
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe(expectedOnReturn);

    // Explicit sync pushes an exact timestamp to all subscribers.
    act(() => {
      syncCoarseClock(30_000, expectedOnReturn + 1234);
    });
    expect(result.current).toBe(expectedOnReturn + 1234);

    unmount();
    expect(idleSchedulerTaskIds()).toEqual([]);
  });

  it("does not redraw useCoarseClock subscribers when one joins within a second", () => {
    const rendered = vi.fn();
    const first = renderHook(() => {
      rendered();
      return useCoarseClock(30_000);
    });
    const t0 = first.result.current;
    rendered.mockClear();

    vi.advanceTimersByTime(999);
    const second = renderHook(() => useCoarseClock(30_000));
    expect(second.result.current).toBe(t0);
    expect(rendered).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    const third = renderHook(() => useCoarseClock(30_000));
    expect(third.result.current).toBe(t0 + 1_000);
    expect(first.result.current).toBe(t0 + 1_000);

    first.unmount();
    second.unmount();
    third.unmount();
  });

  it("resyncs sibling useCoarseClock subscribers on join and avoids duplicate wake on resume", async () => {
    const first = renderHook(() => useCoarseClock(30_000));
    const t0 = first.result.current;

    vi.advanceTimersByTime(5_000);
    const second = renderHook(() => useCoarseClock(30_000));
    expect(second.result.current).toBe(Date.now());
    expect(first.result.current).toBe(second.result.current);
    expect(first.result.current).toBe(t0 + 5_000);

    // After returning from background beyond one interval, visibilitychange must
    // resync immediately without a duplicate afterFrame tick 16ms later.
    visibility = "hidden";
    vi.advanceTimersByTime(35_000);
    visibility = "visible";
    const expectedOnReturn = Date.now();
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(first.result.current).toBe(expectedOnReturn);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(first.result.current).toBe(expectedOnReturn);

    first.unmount();
    second.unmount();
  });
});
