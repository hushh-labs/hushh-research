import { describe, expect, it } from "vitest";

import { formatAdkTraceSummary, parseSafeAdkTrace, traceWindowNote } from "@/lib/services/agent-chat-client";

describe("Tool trace period", () => {
  it("names the searched period in words", () => {
    expect(traceWindowNote({ days: 7 })).toBe(" over 7 days");
    expect(traceWindowNote({ days: 1 })).toBe(" over 1 day");
    expect(traceWindowNote({ start_date: "2026-12-01", end_date: "2026-12-07" })).toBe(" from Dec 1 to Dec 7");
    expect(traceWindowNote({ start_date: "2026-12-01", end_date: "2026-12-01" })).toBe(" on Dec 1");
  });

  it("never shows a shortform or a raw date", () => {
    expect(traceWindowNote({ start_date: "soon", end_date: "later" })).toBe("");
    const trace = parseSafeAdkTrace({
      tool: "calendar_events",
      provider: "calendar",
      status: "ok",
      item_count: 3,
      window: { days: 7 },
    });
    const summary = trace ? formatAdkTraceSummary(trace) : null;
    expect(summary).toBe("3 events found over 7 days.");
    expect(summary).not.toMatch(/\(\d+d\)|\d{4}-\d{2}-\d{2}/);
  });
});
