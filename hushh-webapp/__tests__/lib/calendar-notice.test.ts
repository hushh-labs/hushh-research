import { describe, expect, it } from "vitest";

import { calendarNoticeLine } from "@/lib/mail/calendar-notice";
import { mailInboxPageSchema } from "@/lib/mail/mail-inbox-model";

const row = {
  source: "ms1.aaaaaaaaaaaaaaaaaaaa", thread_ref: "t", sender: "Priya Rao", received_at: "2026-12-27T05:46:00Z",
  subject: "Cancelled event from an unknown sender: Test meeting @ Mon 28 Dec", preview: "Test meeting This event has been cancelled",
  unread: true, starred: false, has_attachment: true, message_count: 1,
};
const notice = { change: "cancelled", title: "Test meeting", start: "2026-12-28T17:00:00", end: "2026-12-28T17:30:00" } as const;
const read = (item: object) => mailInboxPageSchema.parse({ items: [item], next_cursor: null, total: 1 }).items[0]!;

describe("a calendar email in the Inbox", () => {
  it("shows its event, then what happened to it and when", () => {
    const shown = read({ ...row, notice });
    expect(shown.subject).toBe("Test meeting");
    expect(shown.preview.replace(/\u202f/g, " ")).toBe("Cancelled · Mon, Dec 28, 5:00 PM to 5:30 PM");
    expect(shown.sender).toBe("Priya Rao");
  });

  it("stays as it was written when the agent does not say, or says something else", () => {
    expect(read(row).subject).toBe(row.subject);
    expect(read({ ...row, notice: { change: "exploded", title: "Test meeting" } })).toMatchObject({ subject: row.subject, preview: row.preview });
  });

  it("carries the name of an invitation that can be answered, and nothing that is not one", () => {
    const invitation = "a1".repeat(32);
    expect(read({ ...row, notice: { ...notice, change: "invited", invitation } }).invitation).toBe(invitation);
    for (const other of [undefined, null, "", "real@google.com", `${invitation}0`]) {
      const shown = read({ ...row, notice: { ...notice, change: "invited", invitation: other } });
      expect(shown).not.toHaveProperty("invitation");
      expect(shown.subject).toBe("Test meeting");
    }
  });

  it("names a day for an all-day event, both days for a long one, and no time it does not know", () => {
    expect(calendarNoticeLine({ change: "invited", title: "Offsite", start: "2026-12-28", end: "2026-12-29" }, "en-US")).toBe("Invitation · Mon, Dec 28");
    expect(calendarNoticeLine({ ...notice, change: "updated", end: "2026-12-29T09:00:00" }, "en-US").replace(/\u202f/g, " "))
      .toBe("Updated · Mon, Dec 28, 5:00 PM to Tue, Dec 29, 9:00 AM");
    expect(calendarNoticeLine({ change: "accepted", title: "Test" })).toBe("Accepted");
  });
});
