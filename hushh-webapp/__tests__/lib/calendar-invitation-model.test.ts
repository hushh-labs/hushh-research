import { describe, expect, it } from "vitest";
import {
  compareDay, formatList, friendlyName, intervalOf, invitationGuidance, invitationStatus, occursOnDay, organizerFirstName, overlapMinutes,
  type InvitationCheck, type InvitationHold,
} from "@/lib/calendar/calendar-invitation-model";

const at = (time: string) => `2030-10-14T${time}:00Z`;
const slot = (from: string, to: string) => ({ start: { dateTime: at(from) }, end: { dateTime: at(to) } });
const interval = intervalOf(slot("10:00", "10:30").start, slot("10:00", "10:30").end)!;
const NOW = Date.parse(at("09:00"));
const check = (over: Partial<InvitationCheck> = {}): InvitationCheck => ({
  state: "free", complete: true, clashes: [], calendars: [{ name: "Work", email: "me@example.test" }], unchecked: [], openings: [], ...over,
});
const hold: InvitationHold = { holdId: "h", startAt: at("15:00"), endAt: at("15:30"), expiresAt: at("23:00") };

describe("the invitation decision", () => {
  it("calls a time free only when every calendar was read, never when it could not be", () => {
    const base = { reply: "needsAction" as const, interval, now: NOW, hold: null };
    expect(invitationStatus({ ...base, check: check() })).toBe("free");
    expect(invitationStatus({ ...base, check: check({ state: "free", complete: false }) })).toBe("unchecked");
    expect(invitationStatus({ ...base, check: check({ state: "unknown", complete: false }) })).toBe("unchecked");
    expect(invitationStatus({ ...base, check: check({ state: "busy", clashes: [{ title: "Client call", ...slot("10:00", "10:30") }] }) })).toBe("conflict");
    expect(invitationStatus({ ...base, check: null })).toBeNull();
  });

  it("treats a started request as expired, an answered one as final, and a held offer as waiting", () => {
    const base = { interval, check: check(), hold: null };
    expect(invitationStatus({ ...base, reply: "needsAction", now: Date.parse(at("10:10")) })).toBe("expired");
    expect(invitationStatus({ ...base, reply: "accepted", now: NOW })).toBe("accepted");
    expect(invitationStatus({ ...base, reply: "declined", now: NOW })).toBe("declined");
    // An offer is a decline plus a held time: the hold, not the decline, says it is waiting.
    expect(invitationStatus({ ...base, reply: "declined", now: NOW, hold })).toBe("waiting");
    expect(invitationStatus({ ...base, reply: "declined", now: Date.parse(at("15:05")), hold })).toBe("expired");
  });

  it("counts the minutes a request is really booked once, even when meetings overlap each other", () => {
    const clashes = [{ title: "A", ...slot("10:00", "10:20") }, { title: "B", ...slot("10:10", "10:45") }];
    expect(overlapMinutes(interval, clashes)).toBe(30);
    expect(overlapMinutes(interval, [{ title: "A", ...slot("10:20", "10:50") }])).toBe(10);
  });

  it("recommends accepting a free time and names what overlaps a busy one", () => {
    const free = invitationGuidance({ status: "free", organizerFirst: "Maya", interval, zone: "UTC", check: check(), hold: null, canOffer: true });
    // The length is the invitation's own, and the number of calendars read is never part of the wording.
    expect(free).toEqual({ favour: "accept", title: "This time works for you", reason: "You’re free for all 30 minutes." });
    const hour = intervalOf({ dateTime: at("10:00") }, { dateTime: at("11:00") })!;
    expect(invitationGuidance({ status: "free", organizerFirst: "Maya", interval: hour, zone: "UTC", check: check({ calendars: [{ name: "A", email: null }, { name: "B", email: null }] }), hold: null, canOffer: true })?.reason)
      .toBe("You’re free for all 60 minutes.");
    const clashes = [{ title: "Client call", ...slot("10:00", "10:30") }];
    const busy = invitationGuidance({ status: "conflict", organizerFirst: "Maya", interval, zone: "UTC", canOffer: true, hold: null,
      check: check({ state: "busy", clashes, openings: [{ start_at: at("11:00"), end_at: at("11:30") }] }) });
    expect(busy).toEqual({ favour: "offer", title: "You’re booked for all 30 minutes", reason: "Client call overlaps this request." });
  });

  it("recommends nothing it cannot do, and says so when no opening fits", () => {
    const clashes = [{ title: "A", ...slot("10:00", "10:15") }, { title: "B", ...slot("10:15", "10:30") }, { title: "C", ...slot("10:00", "10:30") }];
    const none = invitationGuidance({ status: "conflict", organizerFirst: "Maya", interval, zone: "UTC", canOffer: true, hold: null, check: check({ state: "busy", clashes }) });
    expect(none?.favour).toBe("");
    expect(none?.reason).toBe("A, B and 1 more overlap this request. No other opening found.");
    // A private agent cannot offer a time, so it is never recommended one.
    const priv = invitationGuidance({ status: "conflict", organizerFirst: "Maya", interval, zone: "UTC", canOffer: false, hold: null,
      check: check({ state: "busy", clashes: clashes.slice(0, 1), openings: [{ start_at: at("11:00"), end_at: at("11:30") }] }) });
    expect(priv?.favour).toBe("");
    expect(invitationGuidance({ status: "unchecked", organizerFirst: "Maya", interval, zone: "UTC", check: check({ state: "unknown", complete: false }), hold: null, canOffer: true })?.title)
      .toBe("Some calendars couldn’t be checked");
    expect(invitationGuidance({ status: "accepted", organizerFirst: "Maya", interval, zone: "UTC", check: null, hold: null, canOffer: true })).toBeNull();
  });

  it("lays out the request, what overlaps it and the soonest opening in time order", () => {
    const day = compareDay({ interval, zone: "UTC", clashes: [{ title: "Client call", ...slot("10:15", "10:45") }], opening: { start_at: at("11:00"), end_at: at("11:30") } });
    expect(day.blocks.map(block => [block.tone, block.label])).toEqual([["request", "Requested time"], ["busy", "Client call"], ["free", "Suggested opening"]]);
    expect(day.blocks[1]!.range).toBe("10:15–10:45 am");
    expect(day.overlapCount).toBe(1);
    const next = compareDay({ interval, zone: "UTC", clashes: [], opening: { start_at: "2030-10-15T09:00:00Z", end_at: "2030-10-15T09:30:00Z" } });
    // Conflict styling is for a real conflict: with nothing overlapping, the request stays plain.
    expect(next.blocks.map(block => block.tone)).toEqual(["clear"]);
    expect(day.blocks[0]!.tone).toBe("request");
    expect(next.later?.label).toContain("15 Oct");
    expect(next.later?.label).toContain("9:00–9:30 am");
  });

  it("places an invitation on the days it really occupies, in the owner's zone", () => {
    const meeting = { start: { dateTime: "2030-10-14T23:30:00Z" }, end: { dateTime: "2030-10-15T00:00:00Z" } };
    // In UTC it is the evening of the 14th; in Kolkata it is the early morning of the 15th.
    expect([occursOnDay(meeting, "2030-10-14", "UTC"), occursOnDay(meeting, "2030-10-15", "UTC")]).toEqual([true, false]);
    expect([occursOnDay(meeting, "2030-10-14", "Asia/Kolkata"), occursOnDay(meeting, "2030-10-15", "Asia/Kolkata")]).toEqual([false, true]);
    // A meeting across midnight belongs to both days; one that merely ends at midnight does not belong to the next.
    const overnight = { start: { dateTime: "2030-10-14T23:00:00Z" }, end: { dateTime: "2030-10-15T01:00:00Z" } };
    expect([occursOnDay(overnight, "2030-10-14", "UTC"), occursOnDay(overnight, "2030-10-15", "UTC")]).toEqual([true, true]);
    // An all-day invitation carries calendar dates, the end being the day after the last one.
    const allDay = { start: { date: "2030-10-14" }, end: { date: "2030-10-16" } };
    expect(["2030-10-13", "2030-10-14", "2030-10-15", "2030-10-16"].map(day => occursOnDay(allDay, day, "Asia/Kolkata"))).toEqual([false, true, true, false]);
    expect(occursOnDay({ start: null, end: null }, "2030-10-14", "UTC")).toBe(false);
  });

  it("names people the way the owner would", () => {
    expect(formatList(["A", "B", "C"])).toBe("A, B and C");
    expect(organizerFirstName({ email: "maya@example.test", displayName: "Maya Desai" })).toBe("Maya");
    expect(organizerFirstName({ email: "maya@example.test" })).toBe("maya");
  });

  it("shows a person by name, never by address", () => {
    expect(friendlyName("jhumma@hushh.ai", "Jhumma Rao")).toBe("Jhumma Rao");
    expect(friendlyName("jhumma@hushh.ai", "Jhumma Rao", true)).toBe("Jhumma");
    // A display name that is only an address is no name: the part before the "@", capitalised, without trailing digits.
    expect(friendlyName("jhumma@hushh.ai", "jhumma@hushh.ai")).toBe("Jhumma");
    expect(friendlyName("kushal.shah42@gmail.com")).toBe("Kushal");
    expect(friendlyName(null, "  ")).toBe("");
  });
});
