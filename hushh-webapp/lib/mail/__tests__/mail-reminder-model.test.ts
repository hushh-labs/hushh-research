import { describe, expect, it } from "vitest";

import type { AttentionItem, BriefReminder, UpdateItem } from "@/lib/mail/mail-brief-client";
import {
  dismissalsByPerson,
  dueReminderTime,
  localDay,
  localInstant,
  mailItemTaskId,
  rankAttention,
  CARD_DUE_ITEM,
  reconcileMailItems,
  reminderRows,
  snoozeEnds,
  snoozedCards,
  suggestedReminderTime,
  updateStamp,
  visibleAttention,
  visibleUpdates,
  type MailReminder,
} from "@/lib/mail/mail-reminder-model";
import { mailboxTasks, needsOwner, splitAttention } from "@/lib/mail/mail-followup-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";

const box = { account: "acct", connection: "cred" };
const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
// Saturday 5 December 2026, 10:00 in whatever time zone the tests run in.
const NOW = new Date(2026, 11, 5, 10, 0, 0, 0);

const card = (id: string, over: Partial<AttentionItem> = {}): AttentionItem => ({
  id,
  kind: "reply",
  title: `Card ${id}`,
  reason: "They asked.",
  context: null,
  person: "Maya Rao",
  due: null,
  term: null,
  action: { kind: "draft_reply", sourceId: sid(id), draft: null },
  evidence: [],
  obligations: [],
  ...over,
});

const suggestion = (id: string, eventDate: string, over: Partial<BriefReminder> = {}): BriefReminder => ({
  id,
  kind: "expiry",
  title: `Passport expires`,
  reason: "The mail says it expires.",
  person: "Passport Office",
  eventDate,
  dateText: eventDate,
  remindOn: eventDate,
  evidence: [{ sourceId: sid(id), from: "Passport Office", on: "2026-11-01", direction: "received", quote: "expires" }],
  ...over,
});

function task(meta: Partial<MailReminder> & Pick<MailReminder, "subject" | "item" | "state">, over: Partial<TodoItem> = {}): TodoItem {
  const full: MailReminder = { account: box.account, connection: box.connection, stamp: null, source: null, ...meta };
  return {
    id: mailItemTaskId(full),
    title: `Task ${meta.item}`,
    type: "automatic",
    date: null,
    time: null,
    status: "pending",
    sourceAgent: "gmail",
    sourceId: `mail_item:${meta.subject}:${meta.item}`,
    link: null,
    notes: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    completedAt: null,
    deletedAt: null,
    mailReminder: full,
    ...over,
  };
}
const remindAt = (when: Date, state: "pending" | "delivered" = "pending") => ({
  personalReminder: { id: "r1", dueAt: when.toISOString(), state },
});

describe("times", () => {
  it("ends Later today a few hours on, rounded to a quarter hour, and never into the night", () => {
    expect(snoozeEnds("later_today", NOW)).toEqual(new Date(2026, 11, 5, 13, 0));
    expect(snoozeEnds("later_today", new Date(2026, 11, 5, 10, 10))).toEqual(new Date(2026, 11, 5, 13, 15));
    // 20:00 + 3h would be 23:00: tomorrow morning instead.
    expect(snoozeEnds("later_today", new Date(2026, 11, 5, 20, 0))).toEqual(new Date(2026, 11, 6, 9, 0));
  });

  it("ends Tomorrow at 9:00 and Next week on Monday at 9:00, from any day", () => {
    expect(snoozeEnds("tomorrow", NOW)).toEqual(new Date(2026, 11, 6, 9, 0));
    expect(snoozeEnds("next_week", NOW)).toEqual(new Date(2026, 11, 7, 9, 0)); // Saturday -> Monday
    expect(snoozeEnds("next_week", new Date(2026, 11, 7, 8, 0))).toEqual(new Date(2026, 11, 14, 9, 0)); // Monday -> next Monday
    expect(snoozeEnds("next_week", new Date(2026, 11, 6, 8, 0))).toEqual(new Date(2026, 11, 7, 9, 0)); // Sunday -> Monday
  });

  it("reads only real dates and times", () => {
    expect(localInstant("2026-12-24")).toEqual(new Date(2026, 11, 24, 9, 0));
    expect(localInstant("2026-12-24", "17:30")).toEqual(new Date(2026, 11, 24, 17, 30));
    for (const day of ["2026-02-30", "2026-13-01", "24 December", "2026-12-4", ""]) expect(localInstant(day)).toBeNull();
    for (const time of ["24:00", "9:00", "09:60", ""]) expect(localInstant("2026-12-24", time)).toBeNull();
    expect(localDay(new Date(2026, 0, 3))).toBe("2026-01-03");
  });

  it("suggests the stated day at 9:00, a little later today when that has passed, and nothing once the date is over", () => {
    expect(suggestedReminderTime({ remindOn: "2026-12-20", eventDate: "2026-12-24" }, NOW)).toEqual(new Date(2026, 11, 20, 9, 0));
    // Today's 9:00 has passed: later today, before the date ends.
    expect(suggestedReminderTime({ remindOn: "2026-12-05", eventDate: "2026-12-05" }, NOW)).toEqual(new Date(2026, 11, 5, 13, 0));
    // The date is today but too late for "later today": soon, never after the day.
    const late = new Date(2026, 11, 5, 23, 50);
    const soon = suggestedReminderTime({ remindOn: "2026-12-05", eventDate: "2026-12-05" }, late);
    expect(soon!.getTime()).toBeGreaterThan(late.getTime());
    expect(soon!.getTime()).toBeLessThanOrEqual(new Date(2026, 11, 5, 23, 59).getTime() + 15 * 60_000);
    expect(suggestedReminderTime({ remindOn: "2026-12-01", eventDate: "2026-12-04" }, NOW)).toBeNull();
    expect(suggestedReminderTime({ remindOn: "bad", eventDate: "2026-12-24" }, NOW)).toBeNull();
  });

  it("reminds about a due date the morning before, else the morning of, else not at all", () => {
    expect(dueReminderTime("2026-12-10", NOW)).toEqual(new Date(2026, 11, 9, 9, 0));
    // Due tomorrow: the morning before is today 9:00, already gone: the morning of.
    expect(dueReminderTime("2026-12-06", NOW)).toEqual(new Date(2026, 11, 6, 9, 0));
    expect(dueReminderTime("2026-12-05", new Date(2026, 11, 5, 8, 0))).toEqual(new Date(2026, 11, 5, 9, 0));
    expect(dueReminderTime("2026-12-05", NOW)).toBeNull();
    expect(dueReminderTime("2026-12-01", NOW)).toBeNull();
  });
});

describe("what the Overview shows of the cards", () => {
  const a = card("a");
  const b = card("b");
  const later = new Date(2026, 11, 6, 9, 0);

  it("hides a snoozed card until its time, then brings it back by itself", () => {
    const tasks = [task({ subject: "attention", item: "a", state: "snoozed", stamp: sid("a") }, remindAt(later))];
    expect(visibleAttention([a, b], tasks, box, NOW).map((x) => x.id)).toEqual(["b"]);
    expect(visibleAttention([a, b], tasks, box, new Date(2026, 11, 6, 9, 1)).map((x) => x.id)).toEqual(["a", "b"]);
    expect(snoozedCards([a, b], tasks, box, NOW).map((x) => [x.card.id, x.until])).toEqual([["a", later]]);
    expect(snoozedCards([a, b], tasks, box, new Date(2026, 11, 6, 9, 1))).toEqual([]);
  });

  it("hides a dismissed card, and shows it again when the conversation has a new message to answer", () => {
    const tasks = [task({ subject: "attention", item: "a", state: "dismissed", stamp: sid("a") }, { status: "deleted" })];
    expect(visibleAttention([a, b], tasks, box, NOW).map((x) => x.id)).toEqual(["b"]);
    const answered = card("a", { action: { kind: "draft_reply", sourceId: sid("newer"), draft: null } });
    expect(visibleAttention([answered, b], tasks, box, NOW).map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("never lets one mailbox's decisions hide another mailbox's cards", () => {
    const other = task({ account: "other", subject: "attention", item: "a", state: "dismissed", stamp: sid("a") }, { status: "deleted" });
    expect(visibleAttention([a, b], [other], box, NOW).map((x) => x.id)).toEqual(["a", "b"]);
    expect(visibleAttention([a, b], [other], { account: "other", connection: "cred" }, NOW).map((x) => x.id)).toEqual(["b"]);
  });

  it("does not treat a cancelled snooze as hiding anything", () => {
    const tasks = [task({ subject: "attention", item: "a", state: "snoozed", stamp: sid("a") }, { status: "deleted", ...remindAt(later) })];
    expect(visibleAttention([a], tasks, box, NOW)).toHaveLength(1);
  });
});

/** A Follow-up the owner started from a card: the Task that holds it, tied to the message the draft answers. */
function followup(source: string, over: Partial<TodoItem> = {}, mail: Record<string, unknown> = {}): TodoItem {
  return {
    id: `followup:${source}`,
    title: "Reply",
    type: "automatic",
    date: null,
    time: null,
    status: "pending",
    sourceAgent: "gmail",
    sourceId: source,
    link: null,
    notes: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    completedAt: null,
    deletedAt: null,
    mailFollowup: { account: box.account, connection: box.connection, source, ...mail } as never,
    ...over,
  };
}

describe("a card that moved to Follow-ups", () => {
  const a = card("a");
  const b = card("b");

  it("is no longer listed under Needs your attention, in any column", () => {
    expect(visibleAttention([a, b], [followup(sid("a"))], box, NOW).map((x) => x.id)).toEqual(["b"]);
    const finished = followup(sid("a"), { status: "done", completedAt: "2026-12-04T00:00:00.000Z" });
    expect(visibleAttention([a, b], [finished], box, NOW).map((x) => x.id)).toEqual(["b"]);
  });

  it("comes back when the Follow-up was removed, or when there is a newer message to answer", () => {
    expect(visibleAttention([a, b], [followup(sid("a"), { status: "deleted" })], box, NOW).map((x) => x.id)).toEqual(["a", "b"]);
    const newer = card("a", { action: { kind: "draft_reply", sourceId: sid("newer"), draft: null } });
    expect(visibleAttention([newer, b], [followup(sid("a"))], box, NOW).map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("never hides another mailbox's card", () => {
    const other = followup(sid("a"), {}, { account: "other" });
    expect(visibleAttention([a, b], [other], box, NOW).map((x) => x.id)).toEqual(["a", "b"]);
  });
});

describe("what Recent updates shows", () => {
  const news = (id: string, title: string, line: string): UpdateItem => ({
    id,
    kind: "confirmation",
    title,
    line,
    person: "Google",
    on: "2026-12-09",
    action: { kind: "none", sourceId: null, draft: null },
    evidence: [{ sourceId: sid(id), from: "Google", on: "2026-12-09", direction: "received", quote: `quote ${id}` }],
  });
  const g1 = news("g1", "Google Account access granted to Hushh", "Google reports that Hushh was allowed access to some of your Google Account data.");
  const g2 = news("g2", "Google Account access granted", "Google reports that Muse and Hushh were allowed access to some of your Google Account data.");
  const sbi = { ...news("s1", "SBI debit card cash withdrawal", "SBI reports an ATM cash withdrawal of INR 15000.00 on Dec 09, 2026."), person: "SBI" };

  it("folds a notice that came several times into one row", () => {
    const rows = visibleUpdates([g1, sbi, g2], [], box);
    expect(rows.map((row) => row.id)).toEqual(["g1", "s1"]);
    expect(rows[0]!.repeatCount).toBe(2);
  });

  it("hides a removed update, and shows it again when another copy of the notice arrives", () => {
    const removed = [task({ subject: "update", item: "s1", state: "dismissed", stamp: updateStamp(sbi) }, { status: "deleted" })];
    expect(visibleUpdates([g1, sbi], removed, box).map((row) => row.id)).toEqual(["g1"]);
    const again = { ...sbi, evidence: [{ ...sbi.evidence[0]!, sourceId: sid("again") }] };
    expect(visibleUpdates([g1, again], removed, box).map((row) => row.id)).toEqual(["g1", "s1"]);
  });

  it("keeping an update, or another mailbox's removal, hides nothing", () => {
    const kept = [task({ subject: "update", item: "s1", state: "dismissed", stamp: updateStamp(sbi) }, { status: "pending" })];
    expect(visibleUpdates([sbi], kept, box)).toHaveLength(1);
    const other = [task({ account: "other", subject: "update", item: "s1", state: "dismissed", stamp: updateStamp(sbi) }, { status: "deleted" })];
    expect(visibleUpdates([sbi], other, box)).toHaveLength(1);
  });
});

describe("ordering", () => {
  const urgent = { level: "urgent", why: "A payment is due tomorrow." } as const;
  const important = { level: "important", why: "A decision waits on this reply." } as const;

  it("keeps the order the product gave, with the level first, and never lets a date or a star outrank a level", () => {
    const routineOld = card("routineOld", { due: { date: "2026-11-01", role: "due", label: "Due 1 November" } });
    const starred = card("starred", { signals: { starred: true } });
    const important1 = card("important1", { priority: important });
    const urgent1 = card("urgent1", { priority: urgent, due: { date: "2026-12-20", role: "due", label: "Due 20 December" } });
    // The product sends them in its own order; only the level is enforced on top of it.
    expect(rankAttention([routineOld, starred, important1, urgent1]).map((x) => x.id)).toEqual(["urgent1", "important1", "routineOld", "starred"]);
    // No score: reordering never drops or invents a card.
    expect(rankAttention([routineOld, starred]).map((x) => x.id)).toEqual(["routineOld", "starred"]);
  });

  it("only breaks a tie by who the owner keeps dismissing, and a level still wins", () => {
    const dismissed = (id: string) => task({ subject: "attention", item: id, state: "dismissed", stamp: sid(id) }, { status: "deleted" });
    const noisy = card("x1", { person: "Noisy Sender" });
    const noisy2 = card("x2", { person: "Noisy Sender" });
    const noisy3 = card("x3", { person: "Noisy Sender" });
    const quiet = card("q1", { person: "Quiet Person" });
    const once = dismissalsByPerson([noisy, noisy2, quiet], [dismissed("x1")], box);
    expect(once.get("Noisy Sender")).toBe(1);
    // One dismissal is not a verdict.
    expect(rankAttention([noisy2, quiet], once).map((x) => x.id)).toEqual(["x2", "q1"]);
    const twice = dismissalsByPerson([noisy, noisy2, noisy3, quiet], [dismissed("x1"), dismissed("x3")], box);
    expect(twice.get("Noisy Sender")).toBe(2);
    expect(rankAttention([noisy2, quiet], twice).map((x) => x.id)).toEqual(["q1", "x2"]);
    // A card the product rated more important is not sunk below one it rated lower.
    const noisyUrgent = card("x4", { person: "Noisy Sender", priority: urgent });
    expect(rankAttention([quiet, noisyUrgent], twice).map((x) => x.id)).toEqual(["x4", "q1"]);
  });
});

describe("reminders", () => {
  const s1 = suggestion("rem_a", "2026-12-20");
  const s2 = suggestion("rem_b", "2026-12-10", { title: "Offer reply due", kind: "deadline" });

  it("lists suggestions nearest first and skips a date that has passed", () => {
    const old = suggestion("rem_old", "2026-12-04");
    expect(reminderRows([s1, old, s2], [], box, NOW).map((row) => [row.key, row.remindAt])).toEqual([["rem_b", null], ["rem_a", null]]);
  });

  it("orders by when the owner is reminded, not by the date of the event", () => {
    const earlyEventLateReminder = suggestion("rem_x", "2026-12-09", { remindOn: "2026-12-08" });
    const lateEventEarlyReminder = suggestion("rem_y", "2026-12-20", { remindOn: "2026-12-07" });
    const rows = reminderRows([earlyEventLateReminder, lateEventEarlyReminder], [], box, NOW);
    expect(rows.map((row) => row.key)).toEqual(["rem_y", "rem_x"]);
    // The tile is the reminder's day; the event's own date stays on the row.
    expect(rows[0]!.effectiveAt.getDate()).toBe(7);
    expect(rows[0]!.date).toBe("2026-12-20");
    // A time the owner chose wins over the one that was suggested.
    const set = task({ subject: "reminder", item: "rem_x", state: "set", stamp: "2026-12-09" }, remindAt(new Date(2026, 11, 6, 9, 0)));
    expect(reminderRows([earlyEventLateReminder, lateEventEarlyReminder], [set], box, NOW).map((row) => row.key)).toEqual(["rem_x", "rem_y"]);
  });

  it("shows when the owner asked to be reminded, and that it fired", () => {
    const at = new Date(2026, 11, 19, 9, 0);
    const set = task({ subject: "reminder", item: "rem_a", state: "set", stamp: "2026-12-20" }, remindAt(at));
    const [row] = reminderRows([s1], [set], box, NOW);
    expect(row!.remindAt).toEqual(at);
    expect(row!.delivered).toBe(false);
    expect(row!.task?.id).toBe(set.id);
    const fired = task({ subject: "reminder", item: "rem_a", state: "set", stamp: "2026-12-20" }, remindAt(at, "delivered"));
    expect(reminderRows([s1], [fired], box, NOW)[0]!.delivered).toBe(true);
  });

  it("hides a dismissed suggestion, and offers it again when the mail moves its date", () => {
    const dismissed = task({ subject: "reminder", item: "rem_a", state: "dismissed", stamp: "2026-12-20" }, { status: "deleted" });
    expect(reminderRows([s1], [dismissed], box, NOW)).toEqual([]);
    const moved = suggestion("rem_a", "2026-12-28");
    expect(reminderRows([moved], [dismissed], box, NOW).map((row) => row.key)).toEqual(["rem_a"]);
  });

  it("includes the reminders the owner wrote, in date order with the suggestions, and not a deleted one", () => {
    const mine = task({ subject: "reminder", item: "own_1", state: "set", stamp: "2026-12-15", manual: true }, { title: "Call the bank", date: "2026-12-15", ...remindAt(new Date(2026, 11, 15, 9)) });
    const gone = task({ subject: "reminder", item: "own_2", state: "set", stamp: "2026-12-16", manual: true }, { title: "Gone", date: "2026-12-16", status: "deleted" });
    const rows = reminderRows([s1, s2], [mine, gone], box, NOW);
    expect(rows.map((row) => row.key)).toEqual(["rem_b", "own_1", "rem_a"]);
    expect(rows[1]).toMatchObject({ manual: true, title: "Call the bank", suggestion: null });
  });

  it("keeps every mailbox's reminders to itself", () => {
    const mine = task({ account: "other", subject: "reminder", item: "own_1", state: "set", manual: true }, { date: "2026-12-15" });
    expect(reminderRows([], [mine], box, NOW)).toEqual([]);
  });
});

describe("keeping decisions true to the mail", () => {
  it("lifts a snooze when its conversation has moved on or is gone", () => {
    const a = card("a");
    const snoozed = task({ subject: "attention", item: "a", state: "snoozed", stamp: sid("a") }, remindAt(new Date(2026, 11, 8, 9)));
    expect(reconcileMailItems({ attention: [a], reminders: [] }, [snoozed], box, NOW)).toEqual([]);
    expect(reconcileMailItems({ attention: [], reminders: [] }, [snoozed], box, NOW)).toEqual([{ kind: "clear", task: snoozed }]);
    const moved = card("a", { action: { kind: "draft_reply", sourceId: sid("newer"), draft: null } });
    expect(reconcileMailItems({ attention: [moved], reminders: [] }, [snoozed], box, NOW)).toEqual([{ kind: "clear", task: snoozed }]);
  });

  it("moves a reminder when the mail moved its date, and leaves one the mail no longer mentions", () => {
    const set = task({ subject: "reminder", item: "rem_a", state: "set", stamp: "2026-12-20" }, remindAt(new Date(2026, 11, 19, 9)));
    const moved = suggestion("rem_a", "2026-12-28", { remindOn: "2026-12-26" });
    const [change] = reconcileMailItems({ attention: [], reminders: [moved] }, [set], box, NOW);
    expect(change).toMatchObject({ kind: "revise", remindAt: new Date(2026, 11, 26, 9, 0) });
    expect(reconcileMailItems({ attention: [], reminders: [] }, [set], box, NOW)).toEqual([]);
    expect(reconcileMailItems({ attention: [], reminders: [suggestion("rem_a", "2026-12-20")] }, [set], box, NOW)).toEqual([]);
  });

  it("lifts a reminder set from a request's due date when that request is no longer open, and moves it when the mail moved the date", () => {
    const set = (id: string, stamp: string) =>
      task({ subject: "reminder", item: `${CARD_DUE_ITEM}${id}`, state: "set", stamp, manual: true }, { title: "Pay the invoice", date: stamp, ...remindAt(new Date(2026, 11, 9, 9)) });
    const open = card("pay", { due: { date: "2026-12-10", role: "due", label: "Due 10 December" } });
    const reminder = set("pay", "2026-12-10");
    // The request is still open and its date is the same: nothing to do.
    expect(reconcileMailItems({ attention: [open], reminders: [] }, [reminder], box, NOW)).toEqual([]);
    // The request is gone from a complete brief (settled, or its conversation moved on): the reminder is lifted.
    expect(reconcileMailItems({ attention: [], reminders: [] }, [reminder], box, NOW)).toEqual([{ kind: "clear", task: reminder }]);
    // The mail moved the due date: the reminder moves with it, to the morning before the new date.
    const moved = card("pay", { due: { date: "2026-12-18", role: "due", label: "Due 18 December" } });
    const [change] = reconcileMailItems({ attention: [moved], reminders: [] }, [reminder], box, NOW);
    expect(change).toMatchObject({ kind: "move", remindAt: new Date(2026, 11, 17, 9, 0) });
    // One the owner wrote from scratch is never lifted.
    const own = task({ subject: "reminder", item: "own_9", state: "set", manual: true }, { date: "2026-12-15" });
    expect(reconcileMailItems({ attention: [], reminders: [] }, [own], box, NOW)).toEqual([]);
  });

  it("lifts a reminder a later email closed, and only one the brief names as closed", () => {
    const set = task({ subject: "reminder", item: "rem_a", state: "set", stamp: "2026-12-20" }, remindAt(new Date(2026, 11, 19, 9)));
    // Missing from a brief that does not say it was closed (a partial read): the reminder stays.
    expect(reconcileMailItems({ attention: [], reminders: [] }, [set], box, NOW)).toEqual([]);
    expect(
      reconcileMailItems({ attention: [], reminders: [], closedReminders: [{ id: "rem_other" }] }, [set], box, NOW),
    ).toEqual([]);
    // The delivery arrived or the request was withdrawn, said by another email: the reminder is lifted.
    expect(
      reconcileMailItems({ attention: [], reminders: [], closedReminders: [{ id: "rem_a" }] }, [set], box, NOW),
    ).toEqual([{ kind: "clear", task: set }]);
    // A reminder still suggested is never lifted by a stale closed list.
    expect(
      reconcileMailItems(
        { attention: [], reminders: [suggestion("rem_a", "2026-12-20")], closedReminders: [{ id: "rem_a" }] },
        [set],
        box,
        NOW,
      ),
    ).toEqual([]);
  });

  it("never touches a reminder the owner wrote or a decision already finished", () => {
    const mine = task({ subject: "reminder", item: "own_1", state: "set", manual: true }, { date: "2026-12-15" });
    const finished = task({ subject: "attention", item: "a", state: "snoozed", stamp: sid("a") }, { status: "deleted" });
    expect(reconcileMailItems({ attention: [], reminders: [] }, [mine, finished], box, NOW)).toEqual([]);
  });
});

describe("Follow-ups and the Overview hold the same open requests", () => {
  const ask = (id: string) => ({ id, kind: "reply", title: id, reason: id, due: null, term: null, status: "open", resolution: null,
    evidence: [{ sourceId: sid(id), from: "Maya", on: "2026-12-04", direction: "received", quote: `Please ${id}.` }] });
  const asking = (...ids: string[]) => card(ids[0]!, { obligations: ids.map(ask) as never });
  const auto = (id: string, over: Partial<TodoItem> = {}, item: object = {}): TodoItem => ({
    ...task({ subject: "attention", item: id, state: "set" }), id: `auto-${id}`, mailReminder: undefined,
    mailFollowup: { account: box.account, connection: box.connection, source_kind: "mail_thread", key: id.padEnd(64, "a"), thread: sid(id), source: sid(id),
      title: id, participant: "Maya", debtor: "maya@example.test", waiting_on: "owner", fulfilment: id, quote: `Please ${id}.`, document: null,
      promised_wording: null, automatic: true, ...item } as TodoItem["mailFollowup"], ...over,
  });
  const mailbox = { ...box, address: "me@example.test" };

  it("takes a card off the Overview once every request on it was finished, dismissed or snoozed in Follow-ups", () => {
    const shown = (...tasks: TodoItem[]) => visibleAttention([asking("a", "b"), asking("c")], tasks, box, NOW).map((x) => x.id);
    expect(shown(auto("a"), auto("b"), auto("c"))).toEqual(["a", "c"]);
    expect(shown(auto("a", { status: "done" }), auto("b"), auto("c", { status: "deleted" }))).toEqual(["a"]);
    expect(shown(auto("a", { status: "done" }), auto("b", { status: "deleted" }))).toEqual(["c"]);
    const later = auto("c", {}, { snoozedUntil: new Date(2026, 11, 6, 9).toISOString() });
    expect(shown(later)).toEqual(["a"]);
    expect(visibleAttention([asking("c")], [later], box, new Date(2026, 11, 6, 9, 1))).toHaveLength(1);
    // The same person asking for something new is a new request.
    expect(visibleAttention([asking("c", "new")], [auto("c", { status: "done" })], box, NOW)).toHaveLength(1);
  });

  it("takes a request out of Follow-ups while its card is dismissed or snoozed on the Overview", () => {
    const rows = (...tasks: TodoItem[]) => mailboxTasks(tasks, [mailbox], undefined, NOW).map((x) => x.item.title);
    const decided = (state: MailReminder["state"], over: Partial<TodoItem> = {}) => task({ subject: "attention", item: "a", state, stamp: sid("a"), source: sid("a") }, over);
    expect(rows(auto("a"), auto("b"))).toEqual(["a", "b"]);
    expect(rows(auto("a"), auto("b"), decided("dismissed", { status: "deleted" }))).toEqual(["b"]);
    expect(rows(auto("a"), decided("snoozed", { personalReminder: { id: "r", dueAt: new Date(2026, 11, 6, 9).toISOString(), state: "pending" } }))).toEqual([]);
    // Undo, a newer message, a follow-up the owner tracks, and one with an email on its way all stay.
    expect(rows(auto("a"), decided("set"))).toEqual(["a"]);
    const dismissed = decided("dismissed", { status: "deleted" });
    expect(rows(auto("a", {}, { next: { source: sid("newer"), quote: "And?", waiting_on: "owner", title: "newer" } }), dismissed)).toEqual(["newer"]);
    expect(rows(auto("a", {}, { automatic: undefined }), dismissed)).toEqual(["a"]);
    expect(rows(auto("a", {}, { scheduleId: `schedule_${"a".repeat(32)}` }), dismissed)).toEqual(["a"]);
  });

  it("counts only what the owner owes, tracked or not", () => {
    const count = (cards: AttentionItem[], ...tasks: TodoItem[]) => needsOwner(cards, tasks, mailbox, NOW);
    const waits = card("w", { kind: "follow_up", obligations: [{ ...ask("w"), kind: "follow_up" }] as never });
    const cards = [asking("a"), asking("b"), waits];
    expect(count(cards)).toBe(2);
    // Tracking what is already on the Overview changes nothing, whoever owes it.
    expect(count(cards, auto("a"), auto("w", {}, { waiting_on: "participant" }))).toBe(2);
    expect(count(cards, auto("a", { status: "done" }))).toBe(1);
    expect(count(cards, auto("a", {}, { manualColumn: "In Progress" }))).toBe(1);
    // One conversation where both owe something still needs the owner.
    expect(count([card("m", { kind: "follow_up", obligations: [{ ...ask("w"), kind: "follow_up" }, ask("m")] as never })])).toBe(1);
    // A conversation the owner tracks by hand is theirs to answer too.
    expect(count([waits], auto("mine", {}, { automatic: undefined }))).toBe(1);
  });

  it("lists each request once: as its card, or as the follow-up when only that holds the file or the draft", () => {
    const split = (cards: AttentionItem[], ...tasks: TodoItem[]) => {
      const { mine, owed, waiting, moving } = splitAttention(cards, tasks, mailboxTasks(tasks, [mailbox], undefined, NOW), [mailbox]);
      return [mine.map(({ id }) => id), owed.map(({ task }) => task.id), waiting.map(({ id }) => id), moving.map(({ task }) => task.id)];
    };
    const waits = card("w", { kind: "follow_up", obligations: [{ ...ask("w"), kind: "follow_up" }] as never });
    const a = asking("a"), task = auto("a");
    expect(split([a, waits], task)).toEqual([[a.id], [], [waits.id], []]);
    expect(split([a], auto("a", {}, { draft: { subject: "Re", body: "Hello", to: "x@example.test" } }))).toEqual([[], [task.id], [], []]);
    expect(split([a], auto("a", {}, { arrived: { source: sid("file"), filename: "a.pdf" } }))).toEqual([[], [task.id], [], []]);
    expect(split([waits], auto("w", {}, { waiting_on: "participant" }))).toEqual([[], [], [], [auto("w").id]]);
    // Tracked before the mailbox was connected again: the board has no row for it, so the card stays.
    expect(split([waits], auto("w", {}, { waiting_on: "participant", connection: "earlier" }))).toEqual([[], [], [waits.id], []]);
    expect(split([a], auto("a", {}, { connection: "earlier" }))).toEqual([[a.id], [], [], []]);
    // A second request that nothing tracks is only on the card, so the card stays beside the draft for the first.
    const both = asking("a", "b"), drafted = auto("a", {}, { draft: { subject: "Re", body: "Hello", to: "x@example.test" } });
    expect(split([both], drafted)).toEqual([[both.id], [task.id], [], []]);
    expect(split([both], drafted, auto("b"))).toEqual([[], [task.id, auto("b").id], [], []]);
    // Tracked by hand and taken off again: it is on no board, so the card is listed again.
    const undone = { status: "deleted" } as const;
    expect(split([a], auto("a", undone, { automatic: undefined }))).toEqual([[a.id], [], [], []]);
    expect(split([waits], auto("w", undone, { waiting_on: "participant", automatic: undefined }))).toEqual([[], [], [waits.id], []]);
    // A send that is approved is on its way.
    expect(split([], auto("a", {}, { scheduleId: `schedule_${"a".repeat(32)}` }))).toEqual([[], [], [], [task.id]]);
  });
});
