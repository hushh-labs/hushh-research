import { describe, expect, it } from "vitest";
import {
  accountProblem, instantAt, overlaps, proposalProblem, snapMinutes, unreadAccounts, wallParts,
} from "@/lib/calendar/calendar-invitation-day";
import type { InvitationAccountRead } from "@/lib/calendar/calendar-invitation-model";

const account = (over: Partial<InvitationAccountRead> = {}): InvitationAccountRead => ({ accountId: "second", email: "second@example.test", status: "unavailable", reason: null, uncheckedCalendars: [], ...over });
const NOW = Date.parse("2030-10-14T09:00:00Z");
const input = { now: NOW, zone: "UTC", today: "2030-10-14" };
const at = (time: string, date = "2030-10-14") => Date.parse(`${date}T${time}:00Z`);

describe("typed and picked times", () => {
  it("turns a local date and clock time into the instant it has in the owner's zone, and back", () => {
    for (const zone of ["UTC", "Asia/Kolkata", "America/Los_Angeles", "Pacific/Auckland"]) {
      const instant = instantAt("2030-10-14", "15:45", zone)!;
      expect(wallParts(instant, zone)).toEqual({ date: "2030-10-14", time: "15:45" });
    }
    // 11 pm in Kolkata is 17:30 UTC the same day.
    expect(instantAt("2030-10-14", "23:00", "Asia/Kolkata")).toBe(Date.parse("2030-10-14T17:30:00Z"));
    expect(instantAt("2030-10-14", "24:00", "UTC")).toBeNull();
    expect(instantAt("2030-10-14", "", "UTC")).toBeNull();
    expect(instantAt("14/10/2030", "10:00", "UTC")).toBeNull();
  });

  it("finds the right instant across a clock change, and says so when the wall time does not exist", () => {
    // 10 March 2030 02:30 does not exist in New York; 3 November 01:30 happens twice.
    expect(instantAt("2030-03-10", "02:30", "America/New_York")).toBeNull();
    const evening = instantAt("2030-03-10", "20:00", "America/New_York")!;
    expect(wallParts(evening, "America/New_York")).toEqual({ date: "2030-03-10", time: "20:00" });
    const repeated = instantAt("2030-11-03", "01:30", "America/New_York")!;
    expect(wallParts(repeated, "America/New_York")).toEqual({ date: "2030-11-03", time: "01:30" });
  });

  it("snaps to the quarter hour", () => {
    expect(snapMinutes(at("10:07"))).toBe(at("10:00"));
    expect(snapMinutes(at("10:08"))).toBe(at("10:15"));
  });
});

describe("what makes a proposal sendable", () => {
  it("accepts a real time and says plainly why not otherwise", () => {
    expect(proposalProblem({ start: at("11:00"), end: at("11:30") }, input)).toBeNull();
    expect(proposalProblem(null, input)).toBe("Choose a start and an end.");
    expect(proposalProblem({ start: at("11:30"), end: at("11:00") }, input)).toBe("The end has to be after the start.");
    expect(proposalProblem({ start: at("11:00"), end: at("11:03") }, input)).toBe("Make it at least 5 minutes.");
    expect(proposalProblem({ start: at("00:00"), end: at("13:00") }, input)).toBe("Make it 12 hours or shorter.");
    expect(proposalProblem({ start: at("08:00"), end: at("08:30") }, input)).toBe("Choose a time that hasn’t started yet.");
    expect(proposalProblem({ start: at("09:00"), end: at("09:30") }, input)).toBe("Choose a time that hasn’t started yet.");
    expect(proposalProblem({ start: at("11:00", "2030-12-20"), end: at("11:30", "2030-12-20") }, input)).toBe("Choose a day within 60 days.");
  });

  it("keeps a proposal inside one local day: midnight ends it, going past does not", () => {
    expect(proposalProblem({ start: at("23:30"), end: at("00:00", "2030-10-15") }, input)).toBeNull();
    expect(proposalProblem({ start: at("23:30"), end: at("00:15", "2030-10-15") }, input)).toBe("A proposal starts and ends on the same day.");
    // The day is the owner's: 23:30 in Kolkata is 18:00 UTC, and midnight there is 18:30 UTC.
    const kolkata = { ...input, zone: "Asia/Kolkata" };
    expect(proposalProblem({ start: at("18:00"), end: at("18:30") }, kolkata)).toBeNull();
    expect(proposalProblem({ start: at("18:00"), end: at("19:00") }, kolkata)).toBe("A proposal starts and ends on the same day.");
  });

  it("finds the time taken by a busy block, and only by one that really overlaps it", () => {
    const busy = [{ start: at("10:00"), end: at("11:00") }];
    expect(overlaps({ start: at("10:30"), end: at("11:30") }, busy)).toBe(true);
    expect(overlaps({ start: at("11:00"), end: at("11:30") }, busy)).toBe(false);
    expect(overlaps({ start: at("09:30"), end: at("10:00") }, busy)).toBe(false);
  });
});

describe("what the owner is told about an account that could not be read", () => {
  it("names the account and says whether signing in again would fix it", () => {
    expect(accountProblem(account({ reason: "calendar_reauthorization_required" }))).toEqual({ text: "second@example.test needs you to sign in again.", reconnect: true });
    expect(accountProblem(account({ reason: "calendar_selection_empty" }))).toEqual({ text: "second@example.test has no calendar chosen for availability. Choose one in Calendar settings.", reconnect: false });
    expect(accountProblem(account({ reason: "calendar_selection_changed" })).reconnect).toBe(false);
    expect(accountProblem(account({ reason: "calendar_provider_unavailable" })).text).toBe("Google couldn’t be reached for second@example.test right now.");
    expect(accountProblem(account({ reason: "something_new" })).text).toBe("Google couldn’t be reached for second@example.test right now.");
    expect(accountProblem(account({ email: null, reason: "calendar_unavailable" })).text).toBe("Google couldn’t be reached for One of your Google accounts right now.");
  });

  it("names the calendars Google would not show, a few at a time", () => {
    expect(accountProblem(account({ status: "incomplete", reason: "calendar_unreadable", uncheckedCalendars: ["Holidays", "Birthdays"] })).text).toBe("Google won’t show Holidays, Birthdays on second@example.test.");
    expect(accountProblem(account({ status: "incomplete", reason: "calendar_unreadable" })).text).toBe("Google won’t show a calendar on second@example.test.");
    expect(accountProblem(account({ accountId: "*", reason: "calendar_accounts_unavailable" }))).toEqual({ text: "Your connected Google accounts couldn’t be listed right now.", reconnect: false });
    // An account list that could not be read has no account to sign in again.
    expect(accountProblem(account({ accountId: "*", reason: "calendar_reauthorization_required" })).reconnect).toBe(false);
  });

  it("lists each unread account once across the reads of a day, and none that were read", () => {
    const lapsed = account({ reason: "calendar_reauthorization_required" });
    const fine = account({ accountId: "default", status: "checked" });
    expect(unreadAccounts([fine, lapsed], [lapsed, fine], undefined)).toEqual([lapsed]);
    expect(unreadAccounts([fine])).toEqual([]);
    const other = account({ accountId: "third", reason: "calendar_selection_empty" });
    expect(unreadAccounts([lapsed], [other])).toEqual([lapsed, other]);
  });
});
