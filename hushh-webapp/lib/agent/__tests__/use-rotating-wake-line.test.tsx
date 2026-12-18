// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT_WAKE_MESSAGES } from "@/lib/boot/boot-sequence";
import {
  WAKE_LINE_FIRST,
  WAKE_LINE_ROTATE_MS,
  shuffledWakeLines,
  useRotatingWakeLine,
} from "@/lib/agent/use-rotating-wake-line";

describe("agent start line", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("uses every playful line once and never the boot title", () => {
    const lines = shuffledWakeLines(() => 0.42);
    expect([...lines].sort()).toEqual([...AGENT_WAKE_MESSAGES.slice(1)].sort());
    expect(lines).not.toContain(AGENT_WAKE_MESSAGES[0]);
  });

  it("opens plainly, then rotates only while a real start runs", () => {
    const { result, rerender } = renderHook(({ active }) => useRotatingWakeLine(active), {
      initialProps: { active: true },
    });
    expect(result.current).toBe(WAKE_LINE_FIRST);
    act(() => { vi.advanceTimersByTime(WAKE_LINE_ROTATE_MS); });
    expect(AGENT_WAKE_MESSAGES.slice(1)).toContain(result.current);
    rerender({ active: false });
    expect(result.current).toBe(WAKE_LINE_FIRST);
    act(() => { vi.advanceTimersByTime(WAKE_LINE_ROTATE_MS * 3); });
    expect(result.current).toBe(WAKE_LINE_FIRST);
  });
});
