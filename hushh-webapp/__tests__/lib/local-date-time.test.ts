import { afterEach, describe, expect, it, vi } from "vitest";

import { formatLocalDateTime } from "@/lib/utils/local-date-time";

describe("formatLocalDateTime", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("renders valid instants in the runtime locale without a zone label", () => {
    const formatted = formatLocalDateTime("2026-07-30T03:33:00Z", {
      dateStyle: "medium",
      timeStyle: "short",
    });

    expect(formatted).toBe(
      new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date("2026-07-30T03:33:00Z")),
    );
    expect(formatted).not.toMatch(/\b(?:UTC|GMT)\b/i);
  });

  it("returns null for an invalid instant", () => {
    expect(formatLocalDateTime("not-a-date")).toBeNull();
  });

  it("builds one formatter for a whole list, and a fresh one within a minute of travelling", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2031-01-01T00:00:00Z"));
    const built = vi.spyOn(Intl, "DateTimeFormat");
    for (let row = 0; row < 50; row += 1) formatLocalDateTime(row * 1000, { hour: "2-digit" });
    expect(built).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(61_000);
    formatLocalDateTime(0, { hour: "2-digit" });
    expect(built).toHaveBeenCalledTimes(2);
  });
});
