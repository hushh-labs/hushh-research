/**
 * A stand-in for the private mailbox session, for the Overview layout spec only. The scenario is chosen
 * per page with data-scenario; nothing here is a real mailbox. The Overview components are the real ones.
 */
import { useSyncExternalStore } from "react";

import type { AttentionItem, BriefEvidence, BriefReminder, MailBrief } from "@/lib/mail/mail-brief-client";
import { needsOwner } from "@/lib/mail/mail-followup-model";
import { localDay } from "@/lib/mail/mail-reminder-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";

const id = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const day = (offset: number) => localDay(new Date(Date.now() + offset * 86_400_000));
const label = (date: string) =>
  new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric" }).format(new Date(`${date}T12:00:00`));
const scenario = () => document.documentElement.dataset.scenario || "full";

const evidence = (name: string, from: string, quote: string) => ({
  sourceId: id(name),
  from,
  on: day(-2),
  direction: "received" as const,
  quote,
});

function card(name: string, over: Partial<AttentionItem>): AttentionItem {
  const base: AttentionItem = {
    id: `att_${name}`,
    kind: "reply",
    title: `Card ${name}`,
    reason: "They are waiting on you.",
    context: null,
    person: "Maya Rao",
    due: null,
    term: null,
    action: { kind: "draft_reply", sourceId: id(name), draft: null },
    evidence: [evidence(name, over.person ?? "Maya Rao", "Could you confirm this by Friday?")],
    obligations: [],
    ...over,
  };
  return {
    ...base,
    obligations: base.obligations.length
      ? base.obligations
      : [{ id: `obl_${name}`, kind: base.kind, title: base.title, reason: base.reason, due: base.due, term: base.term, status: "open", evidence: base.evidence, resolution: null }],
  };
}

function cards(): AttentionItem[] {
  const due = (offset: number, role: "promised" | "needed_by" | "due") => {
    const date = day(offset);
    return { date, role, label: `${role === "promised" ? "Promised" : role === "needed_by" ? "Needed by" : "Due"} ${label(date)}` };
  };
  return [
    card("sen", { kind: "follow_up", title: "Get the signed document", context: "IIT KGP", person: "Prof. Sen", due: due(-1, "promised"), signals: { starred: true },
      priority: { level: "important", why: "A signed document is overdue." },
      evidence: [
        { ...evidence("other", "Earlier sender", "I can help with the document."), senderAddress: "other@example.test" },
        { ...evidence("sen", "Prof. Sen", "I will send you the signed document."), at: new Date(`${day(-2)}T07:57:00`).toISOString(), senderAddress: "prof.sen@example.test" },
      ],
      action: { kind: "draft_followup", sourceId: id("sen"), draft: null } }),
    // The order the product sends them: what is due soonest first, then what has no date.
    card("sam", {
      title: "Confirm the venue booking and send the revised floor plan to the whole events team before Friday",
      person: "Sam Iyer, International Events and Conference Operations Team <events-coordination@example.com>",
      due: due(-1, "needed_by"),
      summary: "Sam asked you to confirm the booking and send the revised floor plan. The venue deposit was INR 7,500.",
      priority: { level: "important", why: "The venue is awaiting confirmation." },
      obligations: [
        { id: "obl_venue", kind: "reply", title: "Confirm the venue booking", reason: "The venue is awaiting confirmation.", due: due(-1, "needed_by"), term: null, status: "open", evidence: [evidence("sam", "Sam Iyer", "Please confirm the venue booking")], resolution: null },
        { id: "obl_plan", kind: "reply", title: "Send the revised floor plan", reason: "The events team needs the revised plan.", due: due(2, "needed_by"), term: null, status: "open", evidence: [evidence("sam", "Sam Iyer", "Please send the revised floor plan")], resolution: null },
        { id: "obl_deposit", kind: "reply", title: "Confirm the venue deposit", reason: "Sam confirmed receipt of the deposit.", due: null, term: "within sixty business days after the signed contract arrives", status: "resolved", evidence: [evidence("sam", "Sam Iyer", "Please confirm the venue deposit")], resolution: evidence("deposit", "Sam Iyer", "The deposit is confirmed") },
      ],
    }),
    card("offer", { title: "Reply to the offer letter", person: "People Operations", due: due(4, "due"), signals: { important: true } }),
    card("morgan", { title: "Choose the payment term", person: "Morgan Lee", term: "30 to 45 days", signals: { reaction: { emoji: "👍", by: "Sam Iyer" } } }),
    card("e5", { title: "Reply to request 5", person: "Asha Nair" }),
    card("e6", { title: "Reply to request 6", person: "Ravi Menon" }),
  ];
}

function reminders(): BriefReminder[] {
  const make = (key: string, kind: BriefReminder["kind"], title: string, reason: string, offset: number, before: number): BriefReminder => ({
    id: `rem_${key}`,
    kind,
    title,
    reason,
    person: "Sender",
    eventDate: day(offset),
    dateText: label(day(offset)),
    remindOn: day(Math.max(offset - before, 1)),
    evidence: [evidence(`rem${key}`, "Sender", `This is dated ${label(day(offset))}`)],
  });
  return [
    make("parcel", "delivery", "Parcel from Cedar Kits arrives", "Delivery was moved to this date.", 2, 1),
    make("offer", "deadline", "Offer reply deadline", "The offer needs an answer by this date.", 4, 1),
    make("vendor", "expected", "Vendor sends the signed lease", "They promised the document by this date.", 9, 2),
    make("passport", "expiry", "Passport expires", "Renewal takes several weeks, so start early.", 80, 30),
    make("conf", "event", "Design conference starts", "Your registration is confirmed.", 31, 7),
    make("insurance", "expiry", "Car insurance renews", "The policy ends on this date.", 45, 14),
  ];
}

function briefFor(name: string): MailBrief {
  const empty = name === "empty";
  const few = name === "few";
  const dense = name === "dense";
  const all = cards();
  return {
    account: "synthetic-account",
    generatedAt: new Date().toISOString(),
    ...(name === "waiting" ? { pending: { count: 29, nextAt: new Date(Date.now() + 1_800_000).toISOString(), failed: false } } : {}),
    lastSyncedAt: Math.floor(Date.now() / 1000),
    coverage: { messages: 18, windowDays: 7, mayBePartial: false, syncComplete: true },
    attention: empty ? [] : few ? all.slice(0, 1) : name === "three" ? all.slice(0, 3) : dense ? [...all, card("e7", { title: "Reply to request 7", person: "Leah Stone", due: { date: day(12), role: "needed_by", label: `Needed by ${label(day(12))}` } }), card("e8", { title: "Reply to request 8", person: "Omar Diaz" })] : all,
    updates: empty ? [] : [
      { id: "upd_priya", kind: "approval", title: "Proposal approved", line: "Scope and the budget are confirmed.", person: "Priya Nair", on: day(-1),
        action: { kind: "thank", sourceId: id("priya"), draft: "Thank you, Priya." }, evidence: [evidence("priya", "Priya Nair", "Approved. Scope and budget confirmed.")] },
      { id: "upd_rent", kind: "change", title: "Rent due date changed", line: "The landlord moved the due date to the 3rd.", person: "Maple Homes", on: day(-2),
        priority: { level: "important", why: "Rent is now due sooner." },
        action: { kind: "none", sourceId: null, draft: null }, evidence: [evidence("rent", "Maple Homes", "The due date is now the 3rd.")] },
    ],
    reminders: empty || few ? [] : dense ? [...reminders(), ...reminders().slice(0, 2).map((item) => ({ ...item, id: `${item.id}_b`, title: `${item.title} (second)` }))] : reminders(),
  };
}

/** Thirty finds from a slow check: newest first, with a sign-in warning and a few older than a week. */
const NEWS: [string, string, string][] = [
  ["Account locked after sign-in attempts", "Northwind Bank", "Sign-in is blocked until you reset your password."],
  ["Parcel out for delivery", "Cedar Kits", "Your parcel arrives today between 2 and 6."],
  ["Workshop moved to Thursday", "Dana Cole", "The workshop is now on Thursday at the same place."],
  ["Invoice received for October printing", "Lakeview Print", "Invoice LP-5301 is attached."],
  ["Your subscription renews next month", "Example Music", "The plan renews on its usual day."],
  ["Refund on its way to your card", "Harbor Shoes", "The refund takes about five days."],
  ["Seat assignment changed for the evening train to Lakeside", "Lakeside Rail", "Your seat is now 14C."],
  ["Library books due", "City Library", "Two books are due."],
  ["Password changed", "Example Cloud", "Your password was changed."],
  ["Meeting notes shared", "Asha Nair", "The notes from Monday are ready."],
];
function burst(count: number): MailBrief["updates"] {
  return Array.from({ length: count }, (_, index) => {
    const [title, person, line] = NEWS[index % NEWS.length]!;
    const sent = new Date(Date.now() - (index * 5 + (index >= 26 ? 120 : 0)) * 3_600_000 - 30 * 60_000);
    const on = localDay(sent);
    const lap = Math.floor(index / NEWS.length);
    return {
      id: `upd_burst_${index}`, kind: index % NEWS.length === 2 || index % NEWS.length === 6 ? "change" as const : "confirmation" as const,
      title: lap ? `${title}, notice ${lap + 1}` : title, line: lap ? `${line} Notice ${lap + 1}.` : line, person, on,
      ...(index === 0 ? { priority: { level: "urgent" as const, why: "Sign-in is blocked." } } : {}),
      action: { kind: "none" as const, sourceId: null, draft: null },
      evidence: [{ ...evidence(`burst${index}`, person, line), on, at: sent.toISOString() }],
    };
  });
}

/** The mailboxes All Mail reads together: two that read fine, one that could not be read. */
const MAILBOXES = [
  { accountId: "synthetic-account", credentialId: "synthetic-grant", email: "neha@hushh.ai" },
  { accountId: "personal-account", credentialId: "personal-grant", email: "neha.personal@example.com" },
  { accountId: "old-account", credentialId: "old-grant", email: "neha@old-company.example" },
].map((row) => ({ ...row, status: "connected", capabilities: { read: true } }));
function prefixed(brief: MailBrief, prefix: string): MailBrief {
  const source = (value: string) => `ms1.${prefix}_${value.slice(4)}`;
  const proof = (row: BriefEvidence) => ({ ...row, sourceId: source(row.sourceId) });
  return {
    ...brief,
    account: prefix,
    attention: brief.attention.map(item => ({
      ...item, id: `${prefix}_${item.id}`,
      action: { ...item.action, sourceId: source(item.action.sourceId) },
      evidence: item.evidence.map(proof),
      obligations: item.obligations.map(obligation => ({
        ...obligation,
        evidence: obligation.evidence.map(proof),
        resolution: obligation.resolution && proof(obligation.resolution),
      })),
    })),
    updates: brief.updates.map((item) => ({ ...item, id: `${prefix}_${item.id}` })),
    reminders: brief.reminders.map((item) => ({ ...item, id: `${prefix}_${item.id}` })),
  };
}

export type FixtureLane = { mailbox: (typeof MAILBOXES)[number]; brief?: MailBrief; updating: boolean; error: boolean };
export type FixtureSession = {
  viewAll: boolean;
  lanes: FixtureLane[];
  choose: (id: string) => void;
  brief?: MailBrief;
  briefUpdating: boolean;
  briefError: boolean;
  retryBrief: () => void;
  extendHistory: (choice: { days: number } | { since: number }) => void;
  mailItems: TodoItem[];
  /** False until the owner's own decisions were read. */
  decisionsReady: boolean;
  decisionsFailed: boolean;
  /** Set by the spec: the mailbox the owner opened alone from the status row. */
  chosenMailbox: string | null;
};

/**
 * A first load, one step at a time, each step sent by the spec: cards out of order, then reminders and updates,
 * the owner's own decisions, the end of the check, and at last a check that fails. "today" adds a reminder due today
 * and has the owner's decisions from the start.
 */
function stage(step: number, today: boolean): Partial<FixtureSession> {
  const full = briefFor("full");
  const [sen, sam, offer, morgan, e5, e6] = full.attention as [AttentionItem, AttentionItem, AttentionItem, AttentionItem, AttentionItem, AttentionItem];
  const due = full.reminders.slice(0, 1).map((item) => ({ ...item, id: "rem_today", title: "Pay the deposit", eventDate: day(0), remindOn: day(0) }));
  const partial = (attention: AttentionItem[], reminders: number, updates: number): Partial<FixtureSession> => ({ brief: {
    ...full, attention, reminders: [...(today ? due : []), ...full.reminders.slice(6 - reminders)], updates: burst(12).slice(12 - updates),
    scanInProgress: true, scanProgress: { checked: 40 * step, total: null },
  } });
  switch (step) {
    case 1: return { ...partial([], 0, 0), decisionsReady: today };
    case 2: return partial([e5], 1, 1);
    case 3: return { decisionsReady: true };
    case 4: return partial([sam, e5], 2, 3);
    case 5: return partial([sam, morgan, e5], 3, 6);
    case 6: return partial([sen, sam, offer, morgan, e5, e6], 6, 9);
    case 7: return { briefUpdating: false, brief: { ...partial([sen, sam, offer, morgan, e5, e6], 6, 12).brief!, scanInProgress: false } };
    default: return { briefError: true };
  }
}

let state: FixtureSession | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

function create(): FixtureSession {
  const name = scenario();
  const everyMailbox = name === "allmail";
  // A mailbox that was just connected: the board is there at once, the first read is under way, and
  // what it finds arrives on the same board a moment later.
  const firstScan = name === "firstscan";
  if (firstScan) {
    window.setTimeout(() => {
      state = { ...state!, briefUpdating: false, brief: briefFor("full") };
      emit();
    }, 600);
  }
  // A slow check that delivers thirty updates in bursts, newest last, and then finishes.
  const slow = name === "slow";
  const staged = name === "stages" || name === "today";
  if (staged) window.addEventListener("stage", (event) => {
    state = { ...state!, ...stage((event as CustomEvent<number>).detail, name === "today") };
    emit();
  });
  if (slow) {
    const all = burst(30);
    [3, 8, 15, 22, 30].forEach((count, step) => window.setTimeout(() => {
      const done = count === 30;
      state = { ...state!, briefUpdating: !done, brief: {
        ...briefFor("full"), updates: all.slice(30 - count), scanInProgress: !done,
      } };
      emit();
    }, 700 * (step + 1)));
  }
  return {
    viewAll: everyMailbox,
    lanes: everyMailbox
      ? [
          { mailbox: MAILBOXES[0]!, brief: briefFor("full"), updating: false, error: false },
          { mailbox: MAILBOXES[1]!, brief: prefixed(briefFor("few"), "personal"), updating: false, error: false },
          { mailbox: MAILBOXES[2]!, brief: undefined, updating: false, error: true },
        ]
      : [],
    choose: (accountId) => {
      state = { ...state!, viewAll: false, chosenMailbox: accountId };
      emit();
    },
    chosenMailbox: null,
    brief: staged ? undefined : firstScan || slow
      ? { ...briefFor("empty"), scanInProgress: true, scanProgress: { checked: 0, total: null } }
      : name === "busy" ? { ...briefFor("full"), updates: burst(30) } : briefFor(name),
    briefUpdating: firstScan || slow || staged,
    briefError: false,
    retryBrief: () => undefined,
    extendHistory: choice => {
      if ("days" in choice && state?.brief) {
        state = { ...state, brief: {
          ...state.brief, coverage: { ...state.brief.coverage, windowDays: choice.days },
        } };
        emit();
      }
    },
    mailItems: [],
    decisionsReady: !staged,
    decisionsFailed: false,
  };
}

export function setItems(update: (items: TodoItem[]) => TodoItem[]) {
  state = { ...(state ?? create()), mailItems: update((state ?? create()).mailItems) };
  emit();
}

export const currentItems = () => snapshot().mailItems;
const snapshot = () => (state ??= create());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Counted by the app's own rule, as the real session does. */
export function usePrivateMailSession() {
  const session = useSyncExternalStore(subscribe, snapshot, snapshot);
  const lanes = session.viewAll ? session.lanes : [{ mailbox: MAILBOXES[0]!, brief: session.brief }];
  return { ...session, attentionCounts: Object.fromEntries(lanes.map(({ mailbox, brief }) => [mailbox.accountId,
    needsOwner(brief?.attention ?? [], session.mailItems, { account: mailbox.accountId, connection: mailbox.credentialId }, new Date())])) };
}
