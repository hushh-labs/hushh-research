import { describe, expect, it } from "vitest";
import { repeatLabel, seriesSummary } from "@/lib/calendar/invitation-series";

describe("how often an invitation repeats", () => {
  it("never shows the calendar's own rule text, even from an agent that still sends it", () => {
    const shown: [string, string][] = [
      ["RRULE:FREQ=DAILY;UNTIL=20270111T182959Z", "Daily"],
      ["RRULE:FREQ=WEEKLY;WKST=MO;COUNT=8", "Weekly"],
      ["RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO", "Recurring"],
      ["EXDATE:20270101T000000Z · RRULE:FREQ=MONTHLY", "Monthly"],
      ["RDATE:20270101T000000Z", "Recurring"],
    ];
    for (const [sent, words] of shown) expect(repeatLabel(sent)).toBe(words);
    expect(seriesSummary({ recurrence_summary: "RRULE:FREQ=DAILY;UNTIL=20270111T182959Z", instance_count: 15 } as never)).toBe("Daily · 15 upcoming");
  });

  it("leaves plain words as they are", () => {
    for (const words of ["Weekdays", "Every 2 weeks on Mon", "Once", ""]) expect(repeatLabel(words)).toBe(words);
    expect(repeatLabel(undefined)).toBe("");
  });
});
