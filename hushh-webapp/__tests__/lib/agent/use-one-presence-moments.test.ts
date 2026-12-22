import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emitOneMilestone,
  ONE_APP_OPENING_MS,
  ONE_DONE_HOLD_MS,
  ONE_MILESTONE_COOLDOWN_MS,
  ONE_MILESTONE_HOLD_MS,
  oneMilestoneKindForOutcome,
  resetAppOpeningForTests,
  useAppOpening,
  useCompletionHold,
  useMilestoneMoment,
} from "@/lib/agent/use-one-presence-moments";

describe("One presence moments", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetAppOpeningForTests();
  });
  afterEach(() => vi.useRealTimers());

  it("opens once per page load for the length of the connecting clip", () => {
    const first = renderHook(() => useAppOpening());
    expect(first.result.current).toBe(true);
    act(() => vi.advanceTimersByTime(ONE_APP_OPENING_MS + 1));
    expect(first.result.current).toBe(false);
    first.unmount();
    // A remount after the opening finished never replays it.
    const second = renderHook(() => useAppOpening());
    expect(second.result.current).toBe(false);
  });

  it("does not reconnect after a real turn or wake verdict interrupts the opening clip", () => {
    const view = renderHook((active: boolean) => useAppOpening(active), { initialProps: false });
    expect(view.result.current).toBe(true);
    act(() => vi.advanceTimersByTime(150));
    view.rerender(true);
    expect(view.result.current).toBe(false);
    view.rerender(false);
    expect(view.result.current).toBe(false);
    view.unmount();
    expect(renderHook(() => useAppOpening()).result.current).toBe(false);
  });

  it("holds Done for a finished reply with output, then lets go", () => {
    const view = renderHook(({ streaming, output }) => useCompletionHold(streaming, output),
      { initialProps: { streaming: true, output: true } });
    expect(view.result.current).toBe(false);
    view.rerender({ streaming: false, output: true });
    expect(view.result.current).toBe(true);
    act(() => vi.advanceTimersByTime(ONE_DONE_HOLD_MS + 1));
    expect(view.result.current).toBe(false);
  });

  it("clears Done when output disappears during the hold and never revives it on restore", () => {
    const view = renderHook(({ streaming, output }) => useCompletionHold(streaming, output),
      { initialProps: { streaming: true, output: true } });
    view.rerender({ streaming: false, output: true });
    act(() => vi.advanceTimersByTime(ONE_DONE_HOLD_MS / 2));
    expect(view.result.current).toBe(true);

    view.rerender({ streaming: false, output: false });
    expect.soft(view.result.current).toBe(false);
    act(() => vi.advanceTimersByTime(ONE_DONE_HOLD_MS));
    expect.soft(view.result.current).toBe(false);
    view.rerender({ streaming: false, output: true });
    expect(view.result.current).toBe(false);
  });

  it("does not celebrate a failed partial reply or replay its hold on transcript recovery", () => {
    const view = renderHook(({ streaming, output }) => useCompletionHold(streaming, output),
      { initialProps: { streaming: true, output: true } });
    view.rerender({ streaming: false, output: false });
    expect(view.result.current).toBe(false);
    view.rerender({ streaming: false, output: true });
    expect(view.result.current).toBe(false);
    view.rerender({ streaming: true, output: true });
    view.rerender({ streaming: false, output: true });
    expect(view.result.current).toBe(true);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not read a stop, an error or a new turn as Done", () => {
    const view = renderHook(({ streaming, output }) => useCompletionHold(streaming, output),
      { initialProps: { streaming: true, output: false } });
    view.rerender({ streaming: false, output: false });
    expect(view.result.current).toBe(false);
    view.rerender({ streaming: true, output: true });
    view.rerender({ streaming: false, output: true });
    expect(view.result.current).toBe(true);
    // The next turn starting clears the hold at once.
    view.rerender({ streaming: true, output: false });
    expect(view.result.current).toBe(false);
  });

  describe("milestone", () => {
    it("counts only a built or finished outcome: never an ordinary answer, a plan in progress or an error", () => {
      expect(oneMilestoneKindForOutcome({ kind: "goal", state: "saved" })).toBe("created");
      expect(oneMilestoneKindForOutcome({ kind: "files", state: "completed" })).toBe("task_completed");
      expect(oneMilestoneKindForOutcome({ kind: "schedule", state: "completed" })).toBe("task_completed");
      for (const outcome of [
        { kind: "goal", state: "dismissed" }, { kind: "files", state: "dismissed" },
        { kind: "files", state: "scheduled" }, { kind: "files", state: "running" },
        { kind: "schedule", state: "scheduled" }, { kind: "schedule", state: "running" },
        { kind: "schedule_view" }, { kind: "schedule_control", state: "paused" },
        { kind: "answer" }, { kind: "error", state: "failed" },
      ]) expect(oneMilestoneKindForOutcome(outcome), JSON.stringify(outcome)).toBeNull();
    });

    it("never starts on its own: only a reported completion, and never with nothing listening", () => {
      expect(emitOneMilestone("nobody-listens")).toBe(false);
      const view = renderHook(() => useMilestoneMoment());
      act(() => vi.advanceTimersByTime(60_000));
      expect(view.result.current).toBe(false);
    });

    it("plays once for a completion, then lets go after the clip", () => {
      const view = renderHook(() => useMilestoneMoment());
      act(() => { expect(emitOneMilestone("goal-1")).toBe(true); });
      expect(view.result.current).toBe(true);
      act(() => vi.advanceTimersByTime(ONE_MILESTONE_HOLD_MS - 1));
      expect(view.result.current).toBe(true);
      act(() => vi.advanceTimersByTime(2));
      expect(view.result.current).toBe(false);
    });

    it("ignores a second completion while one is playing, and never stacks or replays it", () => {
      const view = renderHook(() => useMilestoneMoment());
      const started = Date.now();
      act(() => {
        // Two completions at once play once.
        expect(emitOneMilestone("task-a", started)).toBe(true);
        expect(emitOneMilestone("task-b", started)).toBe(false);
      });
      act(() => vi.advanceTimersByTime(ONE_MILESTONE_HOLD_MS + 1));
      expect(view.result.current).toBe(false);
      // Not back-to-back either, and the same event never plays twice.
      act(() => {
        expect(emitOneMilestone("task-c", started + ONE_MILESTONE_HOLD_MS + 100)).toBe(false);
        expect(emitOneMilestone("task-a", started + ONE_MILESTONE_COOLDOWN_MS + 1)).toBe(false);
      });
      expect(view.result.current).toBe(false);
      // A new event after the quiet period is a new milestone.
      act(() => { expect(emitOneMilestone("task-d", started + ONE_MILESTONE_COOLDOWN_MS + 1)).toBe(true); });
      expect(view.result.current).toBe(true);
    });
  });
});
