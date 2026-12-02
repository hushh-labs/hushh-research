import { describe, expect, it } from "vitest";
import { cadenceLabel } from "@/components/calendar/calendar-meeting-workspace";
import { fileStateCopy } from "@/components/calendar/calendar-meeting-files";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";

const on = (date: string): CalendarEventSummary => ({ id: date, calendar_id: "primary", title: "Stand-up", start: { dateTime: `${date}T09:30:00Z` }, end: { dateTime: `${date}T10:00:00Z` } });

describe("How often a series repeats is read from its own occurrences", () => {
  it("names weekdays, weekly and daily only when the real dates show it, and nothing otherwise", () => {
    expect(cadenceLabel(["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30"].map(on), "UTC")).toBe("Weekdays");
    expect(cadenceLabel(["2026-11-04", "2026-11-11", "2026-11-18", "2026-11-25"].map(on), "UTC")).toBe("Weekly");
    expect(cadenceLabel(["2026-11-24", "2026-11-25", "2026-11-26"].map(on), "UTC")).toBe("Daily");
    expect(cadenceLabel(["2026-11-24", "2026-11-25"].map(on), "UTC")).toBeNull();
    expect(cadenceLabel(["2026-11-02", "2026-11-11", "2026-11-25"].map(on), "UTC")).toBeNull();
  });
});

describe("A file that is not offered says what is actually known", () => {
  it("never calls a file missing when it is only unchecked or restricted, and offers nothing before the meeting ends", () => {
    expect(fileStateCopy("notes", "available", false)).toBe("The notes appear after the meeting.");
    expect(fileStateCopy("recording", "processing", true)).toBe("Preparing the recording.");
    expect(fileStateCopy("recording", "access_required", true)).toBe("The recording hasn't been shared with you.");
    expect(fileStateCopy("notes", "temporarily_unavailable", true)).toBe("The notes could not be checked right now.");
    expect(fileStateCopy("notes", "not_generated", true)).toBe("No notes were generated for this meeting.");
    expect(fileStateCopy("recording", "permission_required", true)).toContain("Allow recording and notes access");
  });
});
