import { describe, expect, it } from "vitest";
import { wholeDayProblem } from "@/lib/calendar/calendar-invitation-day";
import { offerMode, offerRange } from "@/lib/calendar/calendar-invitation-model";
import { dayBounds } from "@/lib/calendar/calendar-schedule-model";

describe("whole-day offers", () => {
  it("names a whole local day, through a clock change, and never a stretch that only looks like one", () => {
    for (const date of ["2030-07-01", "2030-03-10", "2030-11-03"]) {
      expect(offerRange(dayBounds(date, "America/New_York"), "America/New_York")).toBe("All day");
    }
    const utc = dayBounds("2030-07-01", "UTC");
    expect(offerRange(utc, "America/New_York")).not.toBe("All day");
    expect(offerRange({ start: utc.start, end: utc.end - 3_600_000 }, "UTC")).not.toBe("All day");
  });

  it("matches the offer to what was asked", () => {
    expect(offerMode({ start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" } })).toBe("time");
    expect(offerMode({ start: { date: "2030-10-16" }, end: { date: "2030-10-17" } })).toBe("day");
    expect(offerMode({ start: { date: "2030-10-16" } })).toBe("day");
    expect(offerMode({ start: { date: "2030-10-16" }, end: { date: "2030-10-18" } })).toBeNull();
  });

  it("says why a day cannot be offered", () => {
    const input = { today: "2030-10-14", requested: "2030-10-16" };
    expect(wholeDayProblem("2030-10-15", input)).toBeNull();
    expect(wholeDayProblem("", input)).toBe("Choose a day.");
    expect(wholeDayProblem("2030-10-14", input)).toBe("Choose a day after today.");
    expect(wholeDayProblem("2030-10-16", input)).toBe("That is the day they asked for. Choose another day.");
    expect(wholeDayProblem("2030-12-20", input)).toBe("Choose a day within 60 days.");
  });
});
