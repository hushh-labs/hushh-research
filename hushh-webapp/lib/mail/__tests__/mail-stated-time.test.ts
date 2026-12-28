import { describe, expect, it } from "vitest";

import type { ReminderKind } from "@/lib/mail/mail-brief-client";
import { statedTime } from "@/lib/mail/mail-stated-time";

/** What the words give for Wednesday 3 March 2027 in New York, as "start-end" in UTC. New York is five hours behind. */
function read(quote: string, kind: ReminderKind = "event", dateText = "March 3") {
  const time = statedTime(
    { eventDate: "2027-03-03", dateText, kind, evidence: [{ sourceId: "ms1.x", from: "Maya", on: "2027-02-20", direction: "received", quote }] },
    "America/New_York",
  );
  const show = (when: Date) => when.toISOString().slice(when.getUTCDate() === 3 ? 11 : 8, 16);
  return time ? `${show(time.start)}-${show(time.end)}` : null;
}

describe("the time an email states", () => {
  it.each([
    ["Your appointment is on March 3 at 3pm.", "20:00-20:30"],
    ["Your appointment is on Wednesday, March 3, 2027 at 3:15 p.m.", "20:15-20:45"],
    ["Lunch on March 3 at 12 noon", "17:00-17:30"],
    ["Flight on March 3 (Wednesday) at 15:40, gate 12", "20:40-21:10"],
    ["Call at 9 AM on March 3 for 10 people", "14:00-14:30"],
    ["Interview March 3, 2-3pm", "19:00-20:00"],
    ["Workshop March 3, 11 – 1 PM", "16:00-18:00"],
    ["Workshop March 3 from 9:30 a.m. to noon", "14:30-17:00"],
    ["Standup March 3 09:00 - 10:30", "14:00-15:30"],
    ["Delivery March 3 between 1 and 5 PM", "18:00-22:00"],
    ["Appointment: Wed March 3 2027 7:40:00 AM", "12:40-13:10"],
    ["Date: Wednesday, March 3 Time: 11:30 AM - 11:45 AM", "16:30-16:45"],
    ["See you Wednesday, March 3, 2027 at 12:00 PM EST. March 3, 2027 12:00 PM - 12:35 PM EST", "17:00-17:35"],
    ["Party March 3, 10pm to 1am", "04T03:00-04T06:00"],
  ])("reads %s", (quote, expected) => expect(read(quote)).toBe(expected));

  it.each([
    ["Call March 3 at 3 PM PT", "23:00-23:30"],
    ["Call March 3 at 3 PM (Pacific Time)", "23:00-23:30"],
    ["Accepted: Sync @ Wed March 3, 2027 8pm - 8:30pm (IST)", "14:30-15:00"],
    ["Call March 3 at 3pm ET / 2pm CT / 12pm PT", "20:00-20:30"],
    ["Date & time: Wed, March 3, 2027 4:00pm - 4:30pm (America/Los_Angeles)", "04T00:00-04T00:30"],
    ["on Wednesday March 3, 2027 \u22c5 8am \u2013 8:30am (Eastern Time - New York)", "13:00-13:30"],
    ["Call March 3 at 15:00 UTC", "15:00-15:30"],
  ])("reads the zone in %s", (quote, expected) => expect(read(quote)).toBe(expected));

  it("ends at the time something is due", () => {
    expect(read("Send it by 5pm on March 3")).toBe("21:30-22:00");
    expect(read("Send it by March 3, 2027 at 5pm")).toBe("21:30-22:00");
    expect(read("Applications close March 3 at 11:59 PM", "deadline")).toBe("04T04:29-04T04:59");
  });

  it.each([
    ["no time", "Your passport expires on March 3"],
    ["morning or evening", "Meet on March 3 at 3:00"],
    ["two times", "March 3: doors open 6pm, show starts 8pm"],
    ["one certain time and one that is not", "March 3: doors 6:30, show 8pm"],
    ["another day", "The form is due March 3 and the call is March 5 at 3pm"],
    ["another weekday", "Reply by March 3. The call is Friday at 3pm"],
    ["a time that was replaced", "The March 3 call moved from 3pm to 4pm"],
    ["a refusal", "I am not free at 3pm on March 3"],
    ["hours that are off", "We will not hold office hours from 1:30 to 2:30 PM on Wednesday, March 3"],
    ["a contraction", "I can't do 3pm on March 3"],
    ["a zone nobody can place", "Call March 3 at 3pm AEST"],
    ["an offset", "Call March 3 at 3pm GMT+5"],
    ["European time", "Call March 3 at 3pm Central European Time"],
    ["midnight", "Closes at midnight on March 3"],
    ["days or hours", "Fair on March 3-5pm"],
    ["a price", "Pay $15.30 by March 3"],
    ["a quote without the date", "Join us at 3pm"],
  ])("leaves %s alone", (_why, quote) => expect(read(quote)).toBeNull());

  it("leaves a time daylight saving skips alone", () => {
    expect(statedTime({ eventDate: "2027-03-14", dateText: "March 14", kind: "event",
      evidence: [{ sourceId: "ms1.x", from: "Maya", on: "2027-02-20", direction: "received", quote: "Maintenance March 14 at 2:30 AM" }] }, "America/New_York")).toBeNull();
  });
});
