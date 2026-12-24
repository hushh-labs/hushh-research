import { expect, it } from "vitest";

import { remindChoices, snoozeOptions } from "@/components/gmail/mail-brief-menu";

// 6 December 2026 is a Sunday.
const week = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((day, index) => [day, 6 + index] as const);

it.each(week)("never offers the same time twice on a %s, at any hour", (day, date) => {
  for (let hour = 0; hour < 24; hour += 1) {
    const now = new Date(2026, 11, date, hour, 10);
    const options = snoozeOptions(now);
    expect(new Set(options.map(({ when }) => when.getTime())).size, `${hour}:10`).toBe(options.length);
    expect(options.every(({ when }) => when > now)).toBe(true);
    const labels = options.map(({ label }) => label);
    // Tomorrow is always there and keeps its name; "Later today" is only offered for a time that is today.
    expect(labels).toContain("Tomorrow");
    expect(labels.includes("Next week")).toBe(day !== "Sunday");
    expect(labels.includes("Later today")).toBe(options[0]!.when.getDate() === date);
    expect(remindChoices(now, null, null).map(({ label }) => label)).toEqual(labels);
  }
});
