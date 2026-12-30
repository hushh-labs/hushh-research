/**
 * The Overview brief's two reads: what needs the owner and what changed
 * (`/brief`, model-assisted and server-verified), and what is confirmed done
 * (`/completed`, no model).
 *
 * Every message a card points at is an opaque `sourceId`: the same account-bound
 * identity Recent mail uses, so "Why this?", "Draft reply" and "View sent email"
 * all open the exact message in the connected mailbox and never another. Nothing
 * is defaulted into existence. A 200 that does not describe the brief is a
 * failure, never an empty brief.
 */

import {
  accountField,
  malformed,
  MailOverviewError,
  mailOverviewReason,
  nullableText,
  overviewPost,
  record,
  type Auth,
} from "@/lib/mail/mail-overview-client";
import { ownerActs } from "./mail-followup-model";
import { ApiService } from "@/lib/services/api-service";
import { nativeStreamFetch } from "@/lib/services/native-sse-fetch";
import { parseSSEBlocks } from "@/lib/streaming/sse-parser";

/** The brief waits on a model; the server's own limit is 40 seconds. */
const BRIEF_TIMEOUT_MS = 60_000;
const SOURCE_ID = /^ms1\.[A-Za-z0-9_-]{16,2044}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export type BriefEvidence = {
  sourceId: string;
  /** "You" for the owner's own message, otherwise the sender as the mail names them. */
  from: string;
  /** Exact received From address projected from the mail header, when available. */
  senderAddress?: string;
  /** The day the message was sent, `YYYY-MM-DD`. */
  on: string;
  /** The moment it was sent. Absent on a finding saved before agents sent it. */
  at?: string;
  direction: "sent" | "received";
  /** Words copied from that message; the server checked they are really in it. */
  quote: string;
  /**
   * Set when a later email in another conversation changed what an earlier one said: the email that
   * first said it is the `original`, the one that changed it is the `update`. Absent otherwise.
   */
  role?: "original" | "update";
};

/**
 * What the owner's own mailbox says about a conversation: a star, Gmail's important mark, the newest
 * emoji reaction. These only help the owner see what to look at first. They are never a request, an
 * approval or a completion.
 */
export type BriefSignals = {
  starred?: true;
  important?: true;
  reaction?: { emoji: string; by: string };
};

/**
 * Which mailbox an item belongs to. Set only when several mailboxes are shown together (All Mail); an
 * item shown from one mailbox carries none, because every item there is that mailbox's.
 */
export type MailOrigin = { account: string; connection: string; address: string };

export type AttentionKind = "reply" | "follow_up";
export type DueRole = "promised" | "needed_by" | "due";

/** The verified meeting interval in the sender’s stated time zone. */
export type MeetingProposal = { date: string; start: string; end: string; timeZone: string };

/** One independent request or promise inside a conversation. */
export type Obligation = {
  meetingProposal?: MeetingProposal;
  autoTrack?: boolean;
  rescheduleMissed?: boolean;
  requestType?: "meeting_request" | "document_or_information" | "other";
  id: string;
  kind: AttentionKind;
  title: string;
  reason: string;
  /** One line: who asked, what is owed, the stated amount and date. Absent on a finding saved before it existed. */
  summary?: string;
  due: { date: string; role: DueRole; label: string; revisedFrom?: string } | null;
  term: string | null;
  /** `resolved` only when a later message that really does the thing is quoted in `resolution`. */
  status: "open" | "resolved";
  /** The mail that shows the request or promise. */
  evidence: BriefEvidence[];
  /** The mail that settled it, when it is settled. */
  resolution: BriefEvidence | null;
  /** Set when a later email in another conversation closed it: done, or withdrawn by the sender. */
  closedBy?: { outcome: "completed" | "cancelled" };
};

/**
 * How much a conversation matters to the owner, as One read it from the whole conversation. Only a level
 * above routine carries a reason, and only those are labelled on the screen.
 */
export type PriorityLevel = "urgent" | "important" | "routine" | "low";
export type BriefPriority = { level: PriorityLevel; why: string | null };

/** The owner's part in the message that made the card, read from its headers by the product, never guessed. */
export type AskedRole = "direct" | "cc_only";

export type AttentionItem = {
  repeatsVerified?: boolean;
  id: string;
  kind: AttentionKind;
  title: string;
  reason: string;
  /** One line: who asked, what is owed, the stated amount and date. Absent on a finding saved before it existed. */
  summary?: string;
  /** Whether the owner was written to or only copied. Absent when the headers do not say. */
  askedRole?: AskedRole;
  /** Absent on a finding saved before levels existed: it counts as routine. */
  priority?: BriefPriority;
  context: string | null;
  /** Who it is with, from the message header. */
  person: string;
  due: { date: string; role: DueRole; label: string; revisedFrom?: string } | null;
  /** A term the message states exactly, e.g. "30 to 45 days". */
  term: string | null;
  action: {
    kind: "draft_reply" | "draft_followup";
    /** The message the draft is written on. */
    sourceId: string;
    /** An optional starting text. The person reviews and edits it. */
    draft: string | null;
  };
  evidence: BriefEvidence[];
  /** Every obligation of this conversation, open ones first. At least the one this card leads with. */
  obligations: Obligation[];
  signals?: BriefSignals;
  /** How many times the same ask came (a resend, a forwarded copy, a new conversation). Only set when it is more than once. */
  repeatCount?: number;
  origin?: MailOrigin;
};

export type UpdateKind = "approval" | "confirmation" | "change" | "received";
const TOPICS = ["order", "delivery", "payment"];
/** What a shop's or carrier's own email is about. Left out for any other update. */
export type UpdateTopic = "order" | "delivery" | "payment";

export type UpdateItem = {
  id: string;
  kind: UpdateKind;
  topic?: UpdateTopic;
  title: string;
  line: string;
  priority?: BriefPriority;
  person: string;
  on: string;
  action:
    | { kind: "none"; sourceId: null; draft: null }
    | { kind: "thank"; sourceId: string; draft: string | null };
  evidence: BriefEvidence[];
  signals?: BriefSignals;
  /** How many times the same notice came. Only set when it is more than once. */
  repeatCount?: number;
  origin?: MailOrigin;
};

export type ReminderKind = "deadline" | "expiry" | "event" | "expected" | "delivery";

/**
 * A date the mail itself states that is still ahead (a passport that expires, an offer to return, a
 * document a vendor promised, a delivery). The quote in `evidence` says the date. `remindOn` is the
 * day One suggests bringing it back, set by the product from what the date is.
 */
export type BriefReminder = {
  id: string;
  kind: ReminderKind;
  title: string;
  reason: string;
  person: string;
  /** The day the mail says, `YYYY-MM-DD`. */
  eventDate: string;
  /** The words the mail used for that day, e.g. "14 March 2027". */
  dateText: string;
  /** `YYYY-MM-DD`: the day to bring this back. Never before today. */
  remindOn: string;
  evidence: BriefEvidence[];
  signals?: BriefSignals;
  /** Set when a later email moved the date: the day it said before, and the words that gave it. */
  revised?: { from: string; fromText: string | null };
};

export type SharedMailHistoryDays = 7 | 30 | 90;
/** One day is Today: since midnight where the owner is. */
export type MailHistoryChoice = { days: 1 | 3 | SharedMailHistoryDays | 180 | 365 } | { since: number };

export type MailBrief = {
  account: string;
  generatedAt: string;
  scanInProgress?: boolean;
  /**
   * The private agent used its time and saved its place. Ask again to carry on: nothing is
   * wrong, and nothing read so far needs reading again.
   */
  scanPaused?: boolean;
  /** Conversations read so far, and about how many the mailbox holds when that is known. */
  scanProgress?: { checked: number; total: number | null };
  lastSyncedAt?: number | null;
  coverage: {
    messages: number; windowDays: number; mayBePartial: boolean;
    syncComplete?: boolean;
    historySince?: number | null;
    /** Set when the choice is Today: the time zone whose midnight it starts at. */
    historyZone?: string | null;
    /** The days the agent can keep. Absent from agents that know only the first five. */
    historyChoices?: readonly number[];
    mixedWindows?: boolean;
    initialBootstrapCompleted?: boolean;
    coveredSince?: number | null;
    extendingSince?: number | null;
    uncoveredGaps?: Array<{from: number; to: number}>;
  };
  attention: AttentionItem[];
  updates: UpdateItem[];
  /** Upcoming dates the mail states. Empty from a source that does not offer them. */
  reminders: BriefReminder[];
  incomplete?: ("attention" | "updates" | "reminders")[];
  /**
   * Reminders a later email closed (the delivery arrived, the request was withdrawn). A reminder the
   * owner set for one is lifted: it must not ring for something that is over.
   */
  closedReminders?: { id: string; outcome: "completed" | "cancelled" }[];
  /**
   * What could not be verified and whether One is still looking at it again. While it is, the screen
   * says so; only once the attempts are used does it say that something could not be verified.
   */
  verification?: { threads: number; recovering: boolean };
  /**
   * Mail One has listed and not read yet. `nextAt` is when it will next be read without being asked,
   * and `failed` says the last read did not finish. Absent from a source that reads everything.
   */
  pending?: {
    count: number; nextAt: string | null; failed: boolean;
    /** Which conversations wait, by a sealed name, and how many of the counted emails each holds. Bounded, so
     * it can name fewer than `count`. Absent from older agents. */
    conversations?: { source: string; emails: number }[];
  };
};

export type DisplayMailBrief = {
  account: string;
  attention: Pick<AttentionItem, "id" | "kind" | "title">[];
  updates: Pick<UpdateItem, "id" | "title">[];
};

export function displayMailBrief(brief: MailBrief | DisplayMailBrief): DisplayMailBrief {
  return {
    account: brief.account,
    attention: (brief.attention ?? []).map(item => ({
      id: item.id, title: item.title,
      kind: "obligations" in item ? (ownerActs(item) ? "reply" : "follow_up") : item.kind,
    })),
    updates: (brief.updates ?? []).map(({ id, title }) => ({ id, title })),
  };
}

/** Older copies may carry evidence or actions. Only restore headings, with no usable source. */
export function restoreMailBrief(copy: DisplayMailBrief): MailBrief {
  return {
    account: copy.account,
    generatedAt: "",
    coverage: { messages: 0, windowDays: 0, mayBePartial: true },
    attention: (copy.attention ?? []).map(({ id, title, kind }) => ({
      id, title, kind, reason: "", person: "", context: null, due: null, term: null,
      action: { kind: kind === "reply" ? "draft_reply" : "draft_followup", sourceId: "", draft: null },
      evidence: [], obligations: [],
    })),
    updates: (copy.updates ?? []).map(({ id, title }) => ({
      id, title, kind: "received", person: "", on: "", line: "",
      action: { kind: "none", sourceId: null, draft: null }, evidence: [],
    })),
    reminders: [],
  };
}

export type CompletedItem = {
  id: string;
  title: string;
  /** Present only when the sent message itself has the attachment. */
  line: string | null;
  sentAt: string;
  to: string | null;
  /** Opens the exact message behind the row: the sent email, or the reply that arrived. */
  sourceId: string;
  /** Link text for `sourceId`. A confirmed send says "View sent email", which is the default. */
  viewLabel?: string;
};

export type MailCompleted = { account: string; items: CompletedItem[] };

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean && clean.length <= max ? clean : null;
}

function parseEvidence(value: unknown): BriefEvidence {
  const row = record(value);
  const sourceId = typeof row?.source_id === "string" ? row.source_id : "";
  const from = text(row?.from, 160);
  const quote = text(row?.quote, 400);
  const on = typeof row?.on === "string" ? row.on : "";
  if (
    !row ||
    !SOURCE_ID.test(sourceId) ||
    !from ||
    !quote ||
    !DAY.test(on) ||
    (row.direction !== "sent" && row.direction !== "received")
  ) {
    throw malformed();
  }
  const role = row.role === "original" || row.role === "update" ? row.role : undefined;
  const senderAddress = row.direction === "received" ? nullableText(row.sender_address) : null;
  return {
    sourceId, from, on, direction: row.direction, quote,
    ...(senderAddress && senderAddress.length <= 254 && { senderAddress }),
    ...(role && { role }),
    ...(typeof row.at === "string" && !Number.isNaN(Date.parse(row.at)) && { at: row.at }),
  };
}

function parseEvidenceList(value: unknown): BriefEvidence[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) throw malformed();
  return value.map(parseEvidence);
}

function parseDue(value: unknown): Obligation["due"] {
  if (value === null || value === undefined) return null;
  const due = record(value);
  const label = text(due?.label, 60);
  if (
    !due ||
    typeof due.date !== "string" ||
    !DAY.test(due.date) ||
    (due.role !== "promised" && due.role !== "needed_by" && due.role !== "due") ||
    !label
  ) {
    throw malformed();
  }
  return { date: due.date, role: due.role, label, ...revisedFromOf(due) };
}

/** How a later email closed something: it was done, or the sender withdrew it. Anything else is not a closing. */
function outcomeOf(value: unknown): "completed" | "cancelled" | null {
  return value === "completed" || value === "cancelled" ? value : null;
}

/** The day a later email moved a request away from. Decoration: anything else is left out, never an error. */
function revisedFromOf(due: Record<string, unknown>): { revisedFrom?: string } {
  return typeof due.revised_from === "string" && DAY.test(due.revised_from) ? { revisedFrom: due.revised_from } : {};
}

function proposalOf(value: unknown): { meetingProposal?: MeetingProposal } {
  const slot = record(value);
  if (!slot) return {};
  const { date, start, end, time_zone: timeZone } = slot;
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (typeof date !== "string" || !DAY.test(date) || typeof timeZone !== "string"
    || typeof start !== "string" || !clock.test(start) || typeof end !== "string" || !clock.test(end) || end <= start) return {};
  try {
    if (new Date(date).toISOString().slice(0, 10) !== date) return {};
    new Intl.DateTimeFormat("en", { timeZone });
    return { meetingProposal: { date, start, end, timeZone } };
  } catch { return {}; }
}

function parseObligation(value: unknown): Obligation {
  const item = record(value);
  const id = text(item?.id, 64);
  const title = text(item?.title, 120);
  const reason = text(item?.reason, 240);
  const term = nullableText(item?.term);
  if (
    !item ||
    !id ||
    !title ||
    !reason ||
    term === undefined ||
    (item.kind !== "reply" && item.kind !== "follow_up") ||
    (item.status !== "open" && item.status !== "resolved")
  ) {
    throw malformed();
  }
  const resolution = item.resolution === null || item.resolution === undefined ? null : parseEvidence(item.resolution);
  if (item.status === "resolved" && !resolution) throw malformed();
  const outcome = item.status === "resolved" ? outcomeOf(record(item.closed_by)?.outcome) : null;
  const closedBy = outcome ? { outcome } : undefined;
  return {
    id,
    kind: item.kind,
    title,
    reason,
    due: parseDue(item.due),
    term,
    status: item.status,
    ...(item.auto_track === true && item.status === "open" && { autoTrack: true }),
    ...(item.request_type === "meeting_request" || item.request_type === "document_or_information" || item.request_type === "other"
      ? { requestType: item.request_type } : {}),
    ...(item.request_type === "meeting_request" && item.reschedule_missed !== true ? proposalOf(item.meeting_proposal) : {}),
    ...(item.reschedule_missed === true && { rescheduleMissed: true }),
    evidence: parseEvidenceList(item.evidence),
    resolution,
    ...summaryOf(item),
    ...(closedBy && { closedBy }),
  };
}

function parseAttention(value: unknown): AttentionItem {
  const item = record(value);
  const action = record(item?.action);
  const due = item?.due === null ? null : record(item?.due);
  const id = text(item?.id, 64);
  const title = text(item?.title, 120);
  const reason = text(item?.reason, 240);
  const person = text(item?.person, 160);
  const context = nullableText(item?.context);
  const term = nullableText(item?.term);
  const draft = action ? nullableText(action.draft) : undefined;
  const sourceId = typeof action?.source_id === "string" ? action.source_id : "";
  if (
    !item ||
    !id ||
    !title ||
    !reason ||
    !person ||
    (item.kind !== "reply" && item.kind !== "follow_up") ||
    context === undefined ||
    term === undefined ||
    draft === undefined ||
    !action ||
    (action.kind !== "draft_reply" && action.kind !== "draft_followup") ||
    !SOURCE_ID.test(sourceId) ||
    due === undefined
  ) {
    throw malformed();
  }
  let parsedDue: AttentionItem["due"] = null;
  if (due) {
    const label = text(due.label, 60);
    if (
      typeof due.date !== "string" ||
      !DAY.test(due.date) ||
      (due.role !== "promised" && due.role !== "needed_by" && due.role !== "due") ||
      !label
    ) {
      throw malformed();
    }
    parsedDue = { date: due.date, role: due.role, label, ...revisedFromOf(due) };
  }
  const evidence = parseEvidenceList(item.evidence);
  const kind: AttentionKind = item.kind;
  // An older answer names no obligations: the card is its one.
  const obligations: Obligation[] = Array.isArray(item.obligations) && item.obligations.length
    ? item.obligations.map(parseObligation)
    : [{ id, kind, title, reason, due: parsedDue, term, status: "open", evidence, resolution: null }];
  return {
    id,
    kind: item.kind,
    title,
    reason,
    context,
    person,
    due: parsedDue,
    term,
    action: { kind: action.kind, sourceId, draft },
    evidence,
    obligations,
    ...(item.repeats_verified === true && { repeatsVerified: true }),
    ...summaryOf(item),
    ...askedRoleOf(item),
    ...priorityOf(item),
    ...signalsOf(item),
    ...repeatOf(item),
  };
}

/** The finishing line, when the product sent one. A missing or unusable line is left out, never an error. */
function summaryOf(item: Record<string, unknown>): { summary?: string } {
  const summary = text(item.summary, 200);
  return summary ? { summary } : {};
}

function askedRoleOf(item: Record<string, unknown>): { askedRole?: AskedRole } {
  return item.asked_role === "direct" || item.asked_role === "cc_only" ? { askedRole: item.asked_role } : {};
}

/** A count the product sent only when the same ask came more than once. Anything else is left out, never an error. */
function repeatOf(item: Record<string, unknown>): { repeatCount?: number } {
  const count = item.repeat_count;
  return typeof count === "number" && Number.isInteger(count) && count >= 2 && count <= 99 ? { repeatCount: count } : {};
}

function parseUpdate(value: unknown): UpdateItem {
  const item = record(value);
  const action = record(item?.action);
  const id = text(item?.id, 64);
  const title = text(item?.title, 120);
  const line = text(item?.line, 240);
  const person = text(item?.person, 160);
  const on = typeof item?.on === "string" ? item.on : "";
  if (
    !item ||
    !id ||
    !title ||
    !line ||
    !person ||
    !DAY.test(on) ||
    !["approval", "confirmation", "change", "received"].includes(String(item.kind)) ||
    !action
  ) {
    throw malformed();
  }
  let parsedAction: UpdateItem["action"] = { kind: "none", sourceId: null, draft: null };
  if (action.kind === "thank") {
    const sourceId = typeof action.source_id === "string" ? action.source_id : "";
    const draft = nullableText(action.draft);
    if (!SOURCE_ID.test(sourceId) || draft === undefined) throw malformed();
    parsedAction = { kind: "thank", sourceId, draft };
  } else if (action.kind !== "none") {
    throw malformed();
  }
  return {
    id,
    kind: item.kind as UpdateKind,
    title,
    line,
    person,
    on,
    action: parsedAction,
    evidence: parseEvidenceList(item.evidence),
    ...(TOPICS.includes(String(item.topic)) ? { topic: item.topic as UpdateTopic } : {}),
    ...priorityOf(item),
    ...signalsOf(item),
    ...repeatOf(item),
  };
}

const PRIORITY_LEVELS: readonly string[] = ["urgent", "important", "routine", "low"];

/** A level the product did not send is left out (the item counts as routine), never an error. */
function priorityOf(item: Record<string, unknown>): { priority?: BriefPriority } {
  const row = record(item.priority);
  const level = typeof row?.level === "string" && PRIORITY_LEVELS.includes(row.level) ? (row.level as PriorityLevel) : null;
  if (!level) return {};
  const why = typeof row?.why === "string" && row.why.trim() ? text(row.why, 140) : null;
  // A level above routine is only believed with its reason.
  if ((level === "urgent" || level === "important") && !why) return {};
  return { priority: { level, why: level === "urgent" || level === "important" ? why : null } };
}

function signalsOf(item: Record<string, unknown>): { signals?: BriefSignals } {
  const signals = parseSignals(item.signals);
  return signals ? { signals } : {};
}

/** Marks are decoration: a value that is not exactly what the product sends is left out, never an error. */
function parseSignals(value: unknown): BriefSignals | undefined {
  const row = record(value);
  if (!row) return undefined;
  const out: BriefSignals = {};
  if (row.starred === true) out.starred = true;
  if (row.important === true) out.important = true;
  const reaction = record(row.reaction);
  const emoji = text(reaction?.emoji, 32);
  const by = text(reaction?.by, 160);
  if (emoji && by) out.reaction = { emoji, by };
  return Object.keys(out).length ? out : undefined;
}

const REMINDER_KINDS: readonly string[] = ["deadline", "expiry", "event", "expected", "delivery"];

/** One reminder, or nothing. A reminder the product could not have verified is not shown. */
function parseReminder(value: unknown): BriefReminder | null {
  const item = record(value);
  const id = text(item?.id, 64);
  const title = text(item?.title, 120);
  const reason = text(item?.reason, 240);
  const person = text(item?.person, 160);
  const dateText = text(item?.date_text, 60);
  const eventDate = typeof item?.event_date === "string" ? item.event_date : "";
  const remindOn = typeof item?.remind_on === "string" ? item.remind_on : "";
  if (
    !item ||
    !id ||
    !title ||
    !reason ||
    !person ||
    !dateText ||
    !DAY.test(eventDate) ||
    !DAY.test(remindOn) ||
    !REMINDER_KINDS.includes(String(item.kind))
  ) {
    return null;
  }
  let evidence: BriefEvidence[];
  try {
    evidence = parseEvidenceList(item.evidence);
  } catch {
    return null;
  }
  const signals = parseSignals(item.signals);
  const moved = record(item.revised);
  const revised =
    moved && typeof moved.from === "string" && DAY.test(moved.from)
      ? { from: moved.from, fromText: nullableText(moved.from_text) ?? null }
      : undefined;
  return {
    id,
    kind: item.kind as ReminderKind,
    title,
    reason,
    person,
    eventDate,
    dateText,
    remindOn,
    evidence,
    ...(signals && { signals }),
    ...(revised && { revised }),
  };
}

function unique<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)));
}

function scanProgress(scan: Record<string, unknown> | null): { scanProgress?: MailBrief["scanProgress"] } {
  if (!scan || scan.complete !== false || typeof scan.checked !== "number" || !Number.isFinite(scan.checked)) return {};
  const total = typeof scan.total === "number" && Number.isFinite(scan.total) && scan.total >= scan.checked ? scan.total : null;
  return { scanProgress: { checked: scan.checked, total } };
}

// Remove once supported hubs and owner pods no longer return the first-scan choice gate.
export const LEGACY_BRIEF_WINDOW = { scan_window_days: 7 } as const;

export function legacyBriefNeedsWindow(wire: unknown): boolean {
  return record(record(wire)?.window)?.needed === true;
}

type BriefResponse = { brief: MailBrief; needsLegacyWindow: boolean };

function briefResponse(wire: unknown, expectedAccount?: string | null): BriefResponse {
  const brief = parseMailBrief(wire);
  if (expectedAccount && brief.account !== expectedAccount) {
    throw new MailOverviewError("account_changed");
  }
  return { brief, needsLegacyWindow: legacyBriefNeedsWindow(wire) };
}

export function parseMailBrief(body: unknown): MailBrief {
  const root = record(body);
  const coverage = record(root?.coverage);
  const account = typeof root?.account === "string" ? root.account : "";
  const generatedAt = typeof root?.generated_at === "string" ? root.generated_at : "";
  if (
    !root ||
    !account ||
    !generatedAt ||
    Number.isNaN(Date.parse(generatedAt)) ||
    !coverage ||
    typeof coverage.messages !== "number" ||
    typeof coverage.window_days !== "number" ||
    typeof coverage.may_be_partial !== "boolean" ||
    !Array.isArray(root.attention) ||
    !Array.isArray(root.updates)
  ) {
    throw malformed();
  }
  return {
    account,
    generatedAt,
    ...(record(root.scan)?.complete === false && {scanInProgress: true}),
    ...(record(root.scan)?.paused === true && record(root.scan)?.complete === false && {scanPaused: true}),
    ...scanProgress(record(root.scan)),
    ...(root.last_synced_at === null || typeof root.last_synced_at === "number"
      ? { lastSyncedAt: root.last_synced_at } : {}),
    coverage: {
      messages: coverage.messages,
      windowDays: coverage.window_days,
      mayBePartial: coverage.may_be_partial,
      ...(record(root.scan)?.stored === false ? { syncComplete: false }
        : typeof coverage.sync_complete === "boolean" && {
            syncComplete: coverage.sync_complete && record(root.scan)?.complete !== false,
          }),
      ...(typeof coverage.history_since === "number" && { historySince: coverage.history_since }),
      ...(typeof coverage.history_zone === "string" && { historyZone: coverage.history_zone }),
      ...(Array.isArray(coverage.history_choices) && {
        historyChoices: coverage.history_choices.filter((days): days is number => typeof days === "number"),
      }),
      ...(typeof coverage.initial_bootstrap_completed === "boolean" && {
        initialBootstrapCompleted: coverage.initial_bootstrap_completed,
        coveredSince: typeof coverage.covered_since === "number" ? coverage.covered_since : null,
        extendingSince: typeof coverage.extending_since === "number" ? coverage.extending_since : null,
        uncoveredGaps: Array.isArray(coverage.uncovered_gaps) ? coverage.uncovered_gaps.flatMap(value => {
          const gap = record(value);
          return typeof gap?.from === "number" && typeof gap.to === "number" && gap.to > gap.from
            ? [{from: gap.from, to: gap.to}] : [];
        }) : [],
      }),
    },
    incomplete: Array.isArray(root.incomplete)
      ? root.incomplete.filter((key): key is "attention" | "updates" | "reminders" => key === "attention" || key === "updates" || key === "reminders")
      : [],
    attention: unique(root.attention.map(parseAttention)),
    updates: unique(root.updates.map(parseUpdate)),
    reminders: unique(
      (Array.isArray(root.reminders) ? root.reminders : []).flatMap((value) => {
        const reminder = parseReminder(value);
        return reminder ? [reminder] : [];
      }),
    ),
    ...closedRemindersOf(root),
    ...verificationOf(root),
    ...pendingOf(root),
  };
}

function pendingOf(root: Record<string, unknown>): Pick<MailBrief, "pending"> {
  const row = record(root.pending);
  if (!row || typeof row.count !== "number" || !Number.isInteger(row.count) || row.count < 0) return {};
  const nextAt = typeof row.next_at === "string" && !Number.isNaN(Date.parse(row.next_at)) ? row.next_at : null;
  const conversations = Array.isArray(row.conversations) ? row.conversations.flatMap(value => {
    const item = record(value);
    return typeof item?.source === "string" && SOURCE_ID.test(item.source) && Number.isInteger(item.emails) && Number(item.emails) > 0
      ? [{ source: item.source, emails: Number(item.emails) }] : [];
  }) : undefined;
  return { pending: { count: row.count, nextAt, failed: row.failed === true, ...(conversations && { conversations }) } };
}

function closedRemindersOf(root: Record<string, unknown>): Pick<MailBrief, "closedReminders"> {
  if (!Array.isArray(root.closed)) return {};
  const items = root.closed.flatMap((value) => {
    const row = record(value);
    const id = text(row?.id, 64);
    const outcome = outcomeOf(row?.outcome);
    return id && outcome ? [{ id, outcome }] : [];
  });
  return items.length ? { closedReminders: items } : {};
}

function verificationOf(root: Record<string, unknown>): { verification?: { threads: number; recovering: boolean } } {
  const row = record(root.verification);
  if (!row || typeof row.recovering !== "boolean" || typeof row.threads !== "number" || row.threads < 0) return {};
  return { verification: { threads: Math.floor(row.threads), recovering: row.recovering } };
}

export function parseMailCompleted(body: unknown): MailCompleted {
  const root = record(body);
  const account = typeof root?.account === "string" ? root.account : "";
  if (!root || !account || !Array.isArray(root.items)) throw malformed();
  const items = root.items.map((value): CompletedItem => {
    const row = record(value);
    const id = text(row?.id, 64);
    const title = text(row?.title, 160);
    const line = nullableText(row?.line);
    const to = nullableText(row?.to);
    const sentAt = typeof row?.sent_at === "string" ? row.sent_at : "";
    const sourceId = typeof row?.source_id === "string" ? row.source_id : "";
    if (
      !row ||
      !id ||
      !title ||
      line === undefined ||
      to === undefined ||
      Number.isNaN(Date.parse(sentAt)) ||
      !SOURCE_ID.test(sourceId)
    ) {
      throw malformed();
    }
    return { id, title, line, to, sentAt, sourceId };
  });
  return { account, items: unique(items) };
}

/** The step the hub is on while it builds the brief: a name and at most a count, never mail content. */
export type BriefStage = { stage: "connecting" | "reading" | "assessing"; messages: number | null };

const BRIEF_STAGES: ReadonlySet<string> = new Set(["connecting", "reading", "assessing"]);

/**
 * What needs the owner and what changed. Reads mail; changes nothing.
 *
 * With `onStage`, the hub narrates the wait (connecting, reading, assessing N messages) over its stream
 * route and the answer is the same verified brief. A hub without the stream, or an answer that is not
 * a stream, falls back to the plain read; a stream that breaks after it began is a failure, never a
 * second model run.
 */
export async function fetchMailBrief(
  input: Auth & { onStage?: (stage: BriefStage) => void; historyDays?: SharedMailHistoryDays },
): Promise<MailBrief> {
  if (input.historyDays !== undefined && !input.expectedAccount) throw new MailOverviewError("account_changed");
  const body = { ...accountField(input), ...(input.historyDays !== undefined && { history_days: input.historyDays }) };
  const onStage = input.onStage;
  const plainBrief = async (fields: Record<string, unknown>, auth: Auth) =>
    briefResponse(
      await overviewPost("/brief", fields, { ...auth, timeoutMs: BRIEF_TIMEOUT_MS }),
      auth.expectedAccount,
    );
  const streamed = onStage ? await streamBrief(body, input, onStage) : null;
  const first = streamed ?? await plainBrief(body, input);
  if (input.historyDays !== undefined && (first.needsLegacyWindow || first.brief.coverage.windowDays !== input.historyDays)) {
    throw malformed();
  }
  if (!first.needsLegacyWindow) return first.brief;

  // The older hub has read nothing. Retry once on the same transport and mailbox.
  if (input.signal?.aborted) throw new MailOverviewError("aborted");
  const auth = { ...input, expectedAccount: first.brief.account };
  const fields = { ...accountField(auth), ...LEGACY_BRIEF_WINDOW };
  const retried = streamed && onStage
    ? await streamBrief(fields, auth, onStage)
    : await plainBrief(fields, auth);
  if (!retried || retried.needsLegacyWindow) throw malformed();
  return retried.brief;
}

/** The brief over the hub's stream, or `null` when this hub has none (the caller then reads it plainly). */
async function streamBrief(
  body: Record<string, unknown>,
  input: Auth,
  onStage: (stage: BriefStage) => void,
): Promise<BriefResponse | null> {
  const vaultOwnerToken = String(input.vaultOwnerToken || "").trim();
  if (!vaultOwnerToken) throw new MailOverviewError("auth_missing");
  // The plain read gives up after BRIEF_TIMEOUT_MS; a stream that keeps its heartbeat but never answers must too.
  const controller = new AbortController();
  const leave = () => controller.abort();
  input.signal?.addEventListener("abort", leave, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, BRIEF_TIMEOUT_MS);
  const stop = () => {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", leave);
  };
  // The owner leaving is "aborted"; the deadline passing is a failure to read.
  const aborted = () => !timedOut && (input.signal?.aborted || false);
  const failed = (error: unknown) =>
    aborted() || (!timedOut && (error as Error)?.name === "AbortError")
      ? new MailOverviewError("aborted", { cause: error })
      : new MailOverviewError("network", { cause: error });
  let response: Response;
  try {
    response = await nativeStreamFetch("/api/one/mail/overview/brief/stream", {
      method: "POST",
      headers: { ...ApiService.getAuthHeaders(vaultOwnerToken), "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    stop();
    throw failed(error);
  }
  // A hub without the route answers 404 or 405; a proxy that does not stream answers something that is not one.
  if (response.status === 404 || response.status === 405) {
    stop();
    return null;
  }
  if (!response.ok) {
    stop();
    const parsed = await response.json().catch(() => null);
    const detail = record(record(parsed)?.detail);
    const code = typeof detail?.code === "string" ? detail.code : null;
    throw new MailOverviewError(mailOverviewReason(response.status, code), {
      status: response.status,
      code,
      serverMessage: nullableText(detail?.message) ?? null,
    });
  }
  if (!(response.headers.get("content-type") || "").includes("text/event-stream") || !response.body) {
    stop();
    return null;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // Held in an object: the closure below assigns it, which control-flow analysis does not follow.
  const got: { brief: BriefResponse | null } = { brief: null };
  const dispatch = (frame: { event: string; data: string }) => {
    let payload: Record<string, unknown> | null;
    try {
      payload = record(JSON.parse(frame.data));
    } catch {
      return;
    }
    if (!payload || payload.event !== frame.event) return;
    if (frame.event === "stage") {
      const stage = typeof payload.stage === "string" ? payload.stage : "";
      if (!BRIEF_STAGES.has(stage)) return;
      const count = payload.messages;
      onStage({
        stage: stage as BriefStage["stage"],
        messages: typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : null,
      });
    } else if (frame.event === "result") {
      got.brief = briefResponse(payload.brief, input.expectedAccount);
    } else if (frame.event === "error") {
      const code = typeof payload.code === "string" ? payload.code : null;
      const status = typeof payload.status === "number" ? payload.status : 0;
      throw new MailOverviewError(mailOverviewReason(status, code), {
        status,
        code,
        serverMessage: nullableText(payload.message) ?? null,
      });
    }
  };
  try {
    while (!got.brief) {
      const { done, value } = await reader.read();
      if (done) break;
      const parsed = parseSSEBlocks(decoder.decode(value, { stream: true }), buffer);
      buffer = parsed.remainder;
      for (const frame of parsed.events) dispatch(frame);
    }
    if (!got.brief && buffer.trim()) {
      for (const frame of parseSSEBlocks("\n\n", buffer).events) dispatch(frame);
    }
  } catch (error) {
    if (error instanceof MailOverviewError) throw error;
    throw failed(error);
  } finally {
    stop();
    // Done reading: release the connection (a no-op once the stream has ended).
    void reader.cancel().catch(() => undefined);
  }
  if (!got.brief) throw aborted() ? new MailOverviewError("aborted") : new MailOverviewError("network");
  return got.brief;
}

/** Confirmed sends only. */
export async function fetchMailCompleted(input: Auth): Promise<MailCompleted> {
  return parseMailCompleted(await overviewPost("/completed", { ...accountField(input) }, input));
}
