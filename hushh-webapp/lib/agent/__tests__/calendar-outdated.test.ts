import { expect, it } from "vitest";
import { markOutdatedSchedules } from "@/lib/agent/calendar-outdated";

const message = (id: string, surfaceKind?: string, change: object = {}) => ({
  id, role: "assistant", text: "", status: "done",
  ...(surfaceKind ? { nativeSurfaces: new Map([["s", { dataModel: { surfaceKind } }]]) } : {}), ...change,
}) as never;

it("marks every schedule read before the change, and nothing else", () => {
  const saved = message("saved", undefined, { structuredExperiences: [{ id: "x", experience: {
    type: "one.a2ui_surface.v1", surfaceId: "s", surface: { dataModel: { surfaceKind: "calendar_schedule" } } } }] });
  const before = [message("text"), message("live", "calendar_schedule"),
    message("next", "calendar_next_meeting"), message("mail", "mail_brief"), saved];
  const after = markOutdatedSchedules(before);
  expect(after.filter(one => one.calendarOutdated).map(one => one.id)).toEqual(["live", "next", "saved"]);
  // Nothing new to mark means nothing to redraw.
  expect(markOutdatedSchedules(after)).toBe(after);
});
