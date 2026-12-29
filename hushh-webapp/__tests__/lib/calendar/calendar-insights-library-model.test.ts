import { describe, expect, it } from "vitest";
import type { InsightEvent } from "@/lib/calendar/calendar-insights-model";
import {
  buildPastRows, dayGroupLabel, dueWithin, fileKey, filterRows, groupByDay, libraryEntries, meetingActions, organisationName,
  hoursLabel, rowsWith, upperMeridiem, weekSummary, zoneAbbreviation, type FileKind, type MeetingAction,
} from "@/lib/calendar/calendar-insights-library-model";
import { meetingLinks } from "@/lib/calendar/calendar-meeting-links";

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

const manish = [{ email: "manish@hushh.ai", display_name: "Manish" }];
const standup = [
  meeting("s1", "Team standup", "2026-12-17T09:00:00Z", { recurring_event_id: "standup", attendees: manish }),
  meeting("s2", "Team standup", "2026-12-16T09:00:00Z", { recurring_event_id: "standup", outcome: "Launch moves to Friday", attendees: manish }),
  meeting("s3", "Team standup", "2026-12-15T09:00:00Z", { recurring_event_id: "standup", attendees: manish }),
];
const mentor = meeting("m1", "Mentors", "2026-12-04T10:00:00Z", {
  attendees: [{ email: "vibhas@iitkgp.ac.in", display_name: "Vibhas Rao" }, { email: "owner@hushh.ai", self: true }],
});
const mentor2 = meeting("m2", "Mentors", "2026-11-20T10:00:00Z", { attendees: [{ email: "vibhas@iitkgp.ac.in", display_name: "Vibhas Rao" }] });
const personal = meeting("p1", "Coffee", "2026-12-10T08:00:00Z", { attendees: [{ email: "friend@gmail.com", display_name: "Sam" }] });
const solo = meeting("o1", "Planning", "2026-12-12T08:00:00Z", { attendees: [{ email: "lin@hushh.ai", display_name: "Lin" }] });
const cancelled = meeting("c1", "Review", "2026-12-14T08:00:00Z", { status: "cancelled", cancel_reason: "Moved to async", attendees: manish });
const upcoming = meeting("u1", "Tomorrow sync", "2026-12-19T09:00:00Z");

function files(entries: [InsightEvent, FileKind[]][]) {
  return new Map(entries.map(([event, kinds]) => [fileKey(event), kinds] as const));
}

describe("past meetings", () => {
  const rows = buildPastRows([...standup, mentor, mentor2, personal, solo, cancelled, upcoming], { now, zone });

  it("leaves a cancelled meeting out of the past until its time has gone by", () => {
    const ahead = meeting("c-ahead", "Offsite", new Date(now + 2 * 86_400_000).toISOString(), { status: "cancelled", attendees: manish });
    const later = (at: number) => buildPastRows([cancelled, ahead], { now: at, zone }).map(row => row.event.id);
    expect(later(now)).toEqual(["c1"]);
    expect(later(now + 4 * 86_400_000)).toEqual(["c-ahead", "c1"]);
    const allDay = { ...ahead, id: "c-day", start: { date: "2026-12-14" }, end: { date: "2026-12-15" } };
    expect(buildPastRows([allDay], { now, zone })).toHaveLength(1);
  });

  it("lists only meetings that ended or were cancelled, newest first", () => {
    expect(rows.map(row => row.event.id)).toEqual(["s1", "s2", "s3", "c1", "o1", "p1", "m1", "m2"]);
    expect(rows.find(row => row.event.id === "u1")).toBeUndefined();
  });

  it("leaves out holidays, birthdays and time the owner blocked for themselves", () => {
    const allDay = (id: string, title: string) => ({ ...meeting(id, title, "2026-12-16T09:00:00Z"), start: { date: "2026-12-16" }, end: { date: "2026-12-17" } });
    const kept = buildPastRows([
      allDay("h1", "Christmas Eve"),
      allDay("b1", "Hazarat Ali's Birthday"),
      meeting("f1", "Deep work", "2026-12-16T10:00:00Z"),
      meeting("v1", "Call with a link", "2026-12-16T11:00:00Z", { conference_url: "https://meet.google.com/abc-defg-hij" }),
      meeting("n1", "Recorded talk", "2026-12-16T12:00:00Z", { attachments: [{ kind: "recording", title: "Talk", file_url: "https://drive.google.com/file/d/abc/view" }] }),
    ], { now, zone });
    expect(kept.map(row => row.event.id).sort()).toEqual(["n1", "v1"]);
    expect(rowsWith(kept, "recording").map(row => row.event.id)).toEqual(["n1"]);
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
    files: files([[standup[0]!, ["notes", "recording"]], [standup[1]!, ["notes"]], [mentor, ["notes"]], [mentor2, ["notes", "recording"]], [personal, ["notes"]], [solo, ["notes"]], [cancelled, ["notes"]]]),
  });

  it("counts a meeting for notes only when it has a file, never when cancelled", () => {
    expect(rowsWith(rows, "notes").map(row => row.event.id).sort()).toEqual(["m1", "m2", "o1", "p1", "s1", "s2"]);
    expect(rowsWith(rows, "recording").map(row => row.event.id).sort()).toEqual(["m2", "s1"]);
    expect(rowsWith(buildPastRows(standup, { now, zone }), "notes")).toEqual([]);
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

  it("totals the open steps across a series", () => {
    const action: MeetingAction = { id: "a", title: "x", done: false, series: ["default", "primary", "standup"].join("\u001f"), occurrenceRef: "", meetingDate: "2026-12-16", due: null, completedAt: null };
    const withAction = buildPastRows(standup, { now, zone, actions: [action], files: files([[standup[0]!, ["notes"]], [standup[1]!, ["notes"]]]) });
    const [entry] = libraryEntries(withAction, "notes");
    expect(entry).toMatchObject({ openActions: 1, topic: null });
    expect(libraryEntries(withAction, "notes")[0]!.rows.map(row => row.event.id)).toEqual(["s1", "s2"]);
  });

  it("returns nothing for recordings without a recording file", () => {
    expect(libraryEntries(buildPastRows(standup, { now, zone }), "recording")).toEqual([]);
  });
});

describe("helpers", () => {
  it("counts a task in the chosen period, keeping overdue ones in view", () => {
    expect(dueWithin("2026-12-10", "today", today)).toBe(true);
    expect(dueWithin("2026-12-20", "week", today)).toBe(true);
    expect(dueWithin("2026-12-21", "week", today)).toBe(false);
    expect(dueWithin("2026-12-31", "month", today)).toBe(true);
    expect(dueWithin("2027-01-01", "month", today)).toBe(false);
    expect(dueWithin(null, "today", today)).toBe(false);
    expect(dueWithin(null, "week", today)).toBe(true);
    expect(dueWithin("2027-05-01", "all", today)).toBe(true);
  });

  it("offers only Google's own files, opened in the account that has the meeting", () => {
    const links = meetingLinks({ attachments: [
      { kind: "notes", title: "Notes by Gemini", file_url: "https://docs.google.com/document/d/abc123/edit" },
      { kind: "recording", title: "Recording", file_url: "https://drive.google.com/file/d/vid456/view" },
      { kind: "transcript", title: "Transcript", file_url: "https://docs.google.com/document/d/tr789/edit" },
      { kind: "notes", title: "Broken redirect", file_url: "https://docs.google.com/open?id=abc123" },
      { kind: "notes", title: "Unsupported", file_url: "https://docs.google.com/document/d/abc123/invalid" },
      { kind: "recording", title: "Empty ID", file_url: "https://drive.google.com/open?id=" },
      { kind: "notes", title: "Elsewhere", file_url: "https://docs.google.com.example.net/document/d/x/edit" },
      { kind: "notes", title: "Script", file_url: "javascript:alert(1)" },
    ] }, "owner@hushh.ai");
    expect(links.map(link => link.title)).toEqual(["Notes by Gemini", "Recording"]);
    expect(links[0]!.open).toBe("https://docs.google.com/document/d/abc123/edit?authuser=owner%40hushh.ai");
    expect(links[0]!.download).toContain("/document/d/abc123/export?format=pdf");
    expect(links[1]!.download).toContain("https://drive.google.com/uc?export=download&id=vid456");
  });

  it("names organisations and lengths in plain words", () => {
    expect(organisationName("ibm.com")).toBe("IBM");
    expect(organisationName("mail.acme.co.uk")).toBe("Acme");
    expect(organisationName("iitkgp.ac.in")).toBe("Iitkgp");
    expect(hoursLabel(0)).toBe("0 min");
    expect(hoursLabel(25)).toBe("25 min");
    expect(hoursLabel(60)).toBe("1 hour");
    expect(hoursLabel(240)).toBe("4 hours");
    expect(hoursLabel(90)).toBe("1.5 hours");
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

  it("lists this week's meetings and the ones not answered, leaving out declined, cancelled and other weeks", () => {
    const week = weekSummary(events, [], today, zone);
    expect(week.range).toBe("14–20 Dec");
    expect(week.unanswered.map(row => row.title)).toEqual(["Ignored invite", "Later invite"]);
    expect(week.meetings.map(row => row.title)).toEqual(["Planning", "Design", "Ignored invite", "Maybe", "Later invite"]);
  });

  it("counts follow-ups closed this week", () => {
    const closed = (id: string, completedAt: string | null): MeetingAction => ({ id, title: id, done: Boolean(completedAt), series: "s", occurrenceRef: "", meetingDate: "2026-12-15", due: null, completedAt });
    const week = weekSummary([], [closed("a", "2026-12-16T10:00:00Z"), closed("b", "2026-12-09T10:00:00Z"), closed("c", null)], today, zone);
    expect(week.closed.map(item => item.id)).toEqual(["a"]);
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
