import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ONE_APP_OPENING_MS,
  ONE_DONE_HOLD_MS,
  resetAppOpeningForTests,
  useAppOpening,
  useCompletionHold,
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

  it("holds Done for a finished reply with output, then lets go", () => {
    const view = renderHook(({ streaming, output }) => useCompletionHold(streaming, output),
      { initialProps: { streaming: true, output: true } });
    expect(view.result.current).toBe(false);
    view.rerender({ streaming: false, output: true });
    expect(view.result.current).toBe(true);
    act(() => vi.advanceTimersByTime(ONE_DONE_HOLD_MS + 1));
    expect(view.result.current).toBe(false);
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
});
