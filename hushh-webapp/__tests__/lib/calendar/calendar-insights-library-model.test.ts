import { describe, expect, it } from "vitest";
import type { InsightEvent } from "@/lib/calendar/calendar-insights-model";
import {
  buildPastRows, dayGroupLabel, fileKey, filterRows, groupByDay, libraryEntries, meetingActions, organisationName,
  rowsWith, savedLabel, seriesCadence, upperMeridiem, weekSummary, zoneAbbreviation, type FileKind, type MeetingAction,
} from "@/lib/calendar/calendar-insights-library-model";

const zone = "UTC";
const today = "2026-12-18";
const now = Date.parse("2026-12-18T09:00:00Z");

function meeting(id: string, title: string, start: string, extra: Partial<InsightEvent> = {}): InsightEvent {
  const end = new Date(Date.parse(start) + 30 * 60_000).toISOString();
  return {
    id, title, account_id: "default", calendar_id: "primary", account_email: "owner@hushh.ai",
    start: { dateTime: start }, end: { dateTime: end }, status: "confirmed", ...extra,
  };
}

const standup = [
  meeting("s1", "Team standup", "2026-12-17T09:00:00Z", { recurring_event_id: "standup", attendees: [{ email: "manish@hushh.ai", display_name: "Manish" }] }),
  meeting("s2", "Team standup", "2026-12-16T09:00:00Z", { recurring_event_id: "standup", outcome: "Launch moves to Friday" }),
  meeting("s3", "Team standup", "2026-12-15T09:00:00Z", { recurring_event_id: "standup" }),
];
const mentor = meeting("m1", "Mentors", "2026-12-04T10:00:00Z", {
  attendees: [{ email: "vibhas@iitkgp.ac.in", display_name: "Vibhas Rao" }, { email: "owner@hushh.ai", self: true }],
});
const mentor2 = meeting("m2", "Mentors", "2026-11-20T10:00:00Z", { attendees: [{ email: "vibhas@iitkgp.ac.in", display_name: "Vibhas Rao" }] });
const personal = meeting("p1", "Coffee", "2026-12-10T08:00:00Z", { attendees: [{ email: "friend@gmail.com", display_name: "Sam" }] });
const solo = meeting("o1", "Planning", "2026-12-12T08:00:00Z", { attendees: [{ email: "lin@hushh.ai", display_name: "Lin" }] });
const cancelled = meeting("c1", "Review", "2026-12-14T08:00:00Z", { status: "cancelled", cancel_reason: "Moved to async" });
const upcoming = meeting("u1", "Tomorrow sync", "2026-12-19T09:00:00Z");

function files(entries: [InsightEvent, FileKind[]][]) {
  return new Map(entries.map(([event, kinds]) => [fileKey(event), kinds] as const));
}

describe("past meetings", () => {
  const rows = buildPastRows([...standup, mentor, mentor2, personal, solo, cancelled, upcoming], { now, zone });

  it("lists only meetings that ended or were cancelled, newest first", () => {
    expect(rows.map(row => row.event.id)).toEqual(["s1", "s2", "s3", "c1", "o1", "p1", "m1", "m2"]);
    expect(rows.find(row => row.event.id === "u1")).toBeUndefined();
  });

  it("shows a meeting once when two calendars carry it", () => {
    const copy = { ...standup[0]!, account_id: "second", ical_uid: "u" };
    const twin = { ...standup[0]!, ical_uid: "u" };
    expect(buildPastRows([twin, copy], { now, zone })).toHaveLength(1);
  });

  it("opens each file through the account that can see it without counting a shared meeting twice", () => {
    const work = { ...standup[0]!, ical_uid: "shared" };
    const team = { ...work, account_id: "team" };
    const shared = buildPastRows([work, team, work], {
      now, zone, files: files([[work, ["notes"]], [team, ["recording"]]]),
    });
    expect(shared).toHaveLength(1);
    expect(rowsWith(shared, "notes").map(row => row.event.account_id)).toEqual(["default"]);
    expect(rowsWith(shared, "recording").map(row => row.event.account_id)).toEqual(["team"]);
  });

  it("groups by Yesterday, Earlier this month and month headings", () => {
    expect(dayGroupLabel("2026-12-18", today)).toBe("Today");
    expect(groupByDay(rows, today).map(group => group.label)).toEqual(["Yesterday", "Earlier this month", "November 2026"]);
    expect(groupByDay(rows, today)[0]!.rows.map(row => row.event.id)).toEqual(["s1"]);
  });

  it("searches by title, person, saved outcome and cancel reason", () => {
    expect(filterRows(rows, "vibhas", zone).map(row => row.event.id)).toEqual(["m1", "m2"]);
    expect(filterRows(rows, "friday", zone).map(row => row.event.id)).toEqual(["s2"]);
    expect(filterRows(rows, "async", zone).map(row => row.event.id)).toEqual(["c1"]);
    expect(filterRows(rows, "  ", zone)).toHaveLength(rows.length);
  });

  it("counts open next steps per meeting from the kept follow-ups", () => {
    const actions: MeetingAction[] = [
      { id: "a", title: "Send Manish the results", done: false, series: "", occurrenceRef: "", meetingDate: "2026-12-17", due: "2026-12-18", completedAt: null },
      { id: "b", title: "Done already", done: true, series: "", occurrenceRef: "", meetingDate: "2026-12-17", due: null, completedAt: "2026-12-17T10:00:00Z" },
    ];
    const seriesKey = ["default", "primary", "standup"].join("\u001f");
    const withSeries = actions.map(action => ({ ...action, series: seriesKey }));
    const result = buildPastRows(standup, { now, zone, actions: withSeries });
    expect(result[0]!.openActions).toBe(1);
    expect(result[0]!.actions).toHaveLength(2);
    expect(result[1]!.openActions).toBe(0);
  });
});

describe("Notes and Recordings libraries", () => {
  const rows = buildPastRows([...standup, mentor, mentor2, personal, solo, cancelled], {
    now, zone,
    files: files([[standup[0]!, ["notes", "recording"]], [mentor, ["notes"]], [mentor2, ["notes", "recording"]], [personal, ["notes"]], [solo, ["notes"]], [cancelled, ["notes"]]]),
  });

  it("counts a meeting for notes when a file exists or an outcome was saved, never when cancelled", () => {
    expect(rowsWith(rows, "notes").map(row => row.event.id).sort()).toEqual(["m1", "m2", "o1", "p1", "s1", "s2"]);
    expect(rowsWith(rows, "recording").map(row => row.event.id).sort()).toEqual(["m2", "s1"]);
  });

  it("pins a recurring series and names an outside organisation from its guests' domain", () => {
    const entries = libraryEntries(rows, "notes");
    const pinned = entries.filter(entry => entry.group === "pinned");
    expect(pinned).toHaveLength(1);
    expect(pinned[0]).toMatchObject({ title: "Team standup", count: 2, day: "2026-12-17" });
    const outside = entries.filter(entry => entry.group === "outside");
    expect(outside.map(entry => entry.title).sort()).toEqual(["Sam", "Vibhas · Iitkgp"]);
    expect(outside.find(entry => entry.title.startsWith("Vibhas"))).toMatchObject({ count: 2, day: "2026-12-04" });
  });

  it("keeps a one-off internal meeting visible instead of dropping it", () => {
    expect(libraryEntries(rows, "notes").filter(entry => entry.group === "other").map(entry => entry.title)).toEqual(["Planning"]);
  });

  it("carries the saved outcome as the topic and totals the open steps", () => {
    const action: MeetingAction = { id: "a", title: "x", done: false, series: ["default", "primary", "standup"].join("\u001f"), occurrenceRef: "", meetingDate: "2026-12-16", due: null, completedAt: null };
    const withAction = buildPastRows(standup, { now, zone, actions: [action], files: files([[standup[0]!, ["notes"]]]) });
    const [entry] = libraryEntries(withAction, "notes");
    expect(entry).toMatchObject({ openActions: 1, topic: null });
    expect(libraryEntries(withAction, "notes")[0]!.rows.map(row => row.event.id)).toEqual(["s1", "s2"]);
  });

  it("returns nothing for recordings without a recording file", () => {
    expect(libraryEntries(buildPastRows(standup, { now, zone }), "recording")).toEqual([]);
  });
});

describe("helpers", () => {
  it("reads a cadence only from enough real days", () => {
    expect(seriesCadence(["2026-12-15", "2026-12-16", "2026-12-17"])).toBe("Daily");
    expect(seriesCadence(["2026-12-01", "2026-12-08", "2026-12-15"])).toBe("Weekly");
    expect(seriesCadence(["2026-12-01", "2026-12-15"])).toBeNull();
    expect(seriesCadence(["2026-12-01", "2026-12-04", "2026-12-20"])).toBeNull();
  });

  it("names organisations and saved time in plain words", () => {
    expect(organisationName("ibm.com")).toBe("IBM");
    expect(organisationName("mail.acme.co.uk")).toBe("Acme");
    expect(organisationName("iitkgp.ac.in")).toBe("Iitkgp");
    expect(savedLabel(0)).toBe("0 min");
    expect(savedLabel(25)).toBe("25 min");
    expect(savedLabel(60)).toBe("1 hour");
    expect(savedLabel(240)).toBe("4 hours");
    expect(savedLabel(90)).toBe("1.5 hours");
  });
});

describe("This week", () => {
  const response = (status: string) => ({ attendees: [{ email: "owner@hushh.ai", self: true, response_status: status }] });
  const events = [
    meeting("w1", "Planning", "2026-12-14T09:00:00Z", response("accepted")),
    meeting("w2", "Design", "2026-12-15T09:00:00Z", { organizer: { email: "owner@hushh.ai", self: true } }),
    meeting("w3", "Ignored invite", "2026-12-16T09:00:00Z", response("needsAction")),
    meeting("w4", "Later invite", "2026-12-20T09:00:00Z", response("needsAction")),
    meeting("w5", "Maybe", "2026-12-17T09:00:00Z", response("tentative")),
    meeting("w6", "Declined", "2026-12-17T11:00:00Z", response("declined")),
    meeting("w7", "Cancelled", "2026-12-17T12:00:00Z", { status: "cancelled" }),
    meeting("w8", "Last week", "2026-12-10T09:00:00Z"),
  ];

  it("sorts this week's meetings into confirmed, unknown and missed, leaving out declined, cancelled and other weeks", () => {
    const week = weekSummary(events, [], today, zone, now);
    expect(week.range).toBe("14–20 Dec");
    expect(week).toMatchObject({ confirmed: 2, missed: 1, unknown: 2 });
    expect(week.attendance.map(row => row.title)).toEqual(["Planning", "Design", "Ignored invite", "Maybe", "Later invite"]);
  });

  it("counts follow-ups closed this week and what they saved", () => {
    const closed = (id: string, completedAt: string | null): MeetingAction => ({ id, title: id, done: Boolean(completedAt), series: "s", occurrenceRef: "", meetingDate: "2026-12-15", due: null, completedAt });
    const week = weekSummary([], [closed("a", "2026-12-16T10:00:00Z"), closed("b", "2026-12-09T10:00:00Z"), closed("c", null)], today, zone, now);
    expect(week.closed.map(item => item.id)).toEqual(["a"]);
    expect(week.minutesSaved).toBe(5);
  });

  it("turns kept follow-up tasks into actions and ignores tasks without a meeting", () => {
    const task = (meetingFollowup: { occurrenceRef: string; date: string } | undefined) => ({
      id: "t", title: "Send it", done: false, series: "s", item: { date: "2026-12-19", completedAt: null, ...(meetingFollowup ? { meetingFollowup } : {}) },
    });
    expect(meetingActions([task({ occurrenceRef: "r", date: "2026-12-17" }), task(undefined)])).toEqual([
      { id: "t", title: "Send it", done: false, series: "s", occurrenceRef: "r", meetingDate: "2026-12-17", due: "2026-12-19", completedAt: null },
    ]);
  });
});

describe("time wording", () => {
  it("writes AM and PM in capitals", () => {
    expect(upperMeridiem("2:00–2:30 pm")).toBe("2:00–2:30 PM");
    expect(upperMeridiem("11:30 am–12:00 pm")).toBe("11:30 AM–12:00 PM");
    expect(upperMeridiem("Planning meeting")).toBe("Planning meeting");
  });

  it("names a zone the way people say it", () => {
    const winter = Date.parse("2026-12-18T09:00:00Z");
    expect(zoneAbbreviation("Asia/Kolkata", winter)).toBe("IST");
    expect(zoneAbbreviation("America/Los_Angeles", winter)).toBe("PST");
    expect(zoneAbbreviation("UTC", winter)).toBe("UTC");
    expect(zoneAbbreviation("Europe/Paris", winter)).toMatch(/^(CET|GMT\+1)$/);
  });
});
