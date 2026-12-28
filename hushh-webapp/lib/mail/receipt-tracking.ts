/**
 * Recurring bills the owner tracks, and the choices made on spending insights.
 *
 * Tracking records what the owner decided about their own receipts. It never
 * moves money and never talks to a bank. It is encrypted with the vault key,
 * stored through the private agent when connected, and bound to the owner and
 * the connected mailbox, so another account's choices can never show here.
 */
import { PrivateMailStateService } from "@/lib/services/private-mail-state-service";
import type { PrivateReceiptMailbox } from "@/lib/services/gmail-receipts-service";
import { DurableResourceError } from "@/lib/services/durable-resource-error";
import { SecureDurableResourceService, type DurableVersion } from "@/lib/services/secure-durable-resource-service";

import { type Cadence, isoDate, nextCycle, rollForward } from "./receipt-cadence";
import { receiptStoreGuard, type ReceiptStoreSession } from "./receipt-store";
import { receiptAccountBinding } from "./receipt-snapshot";
import { type NoticeState, emptyNotice, parseNoticeState } from "./receipt-notice";

export const TRACKING_PREFIX = "mail_receipt_tracking.v1:";
const MAX = { bills: 60, events: 200, reviews: 60, dismissed: 200, hidden: 200, skipped: 24, evidence: 12, history: 24, bytes: 256 * 1024 };

export interface TrackedBill {
  id: string;
  /** Dedupes a detected pattern; a manual bill has its own key. */
  patternKey: string;
  source: "detected" | "manual";
  name: string;
  icon: string;
  kind: "fixed" | "variable";
  currency: string;
  frequency: Cadence;
  agreedMinor: number | null;
  anchorDay: number;
  /** Next known or estimated date, as stored when the bill was tracked or its date changed. */
  nextOn: string | null;
  nextOnSource: "estimated" | "yours";
  /** Occurrence dates the owner skipped. */
  skippedOn: string[];
  reason: string;
  evidence: Array<{ ref: string; label: string; amountMinor: number | null; on: string | null }>;
  history: Array<{ paidOn: string; amountMinor: number; ref: string }>;
  status: "tracking" | "stopped";
  createdAt: string;
}

export type TrackingEventKind =
  | "bill_added" | "date_changed" | "occurrence_skipped" | "tracking_stopped" | "tracking_resumed"
  | "pattern_hidden" | "review_saved" | "cancellation_confirmed" | "insight_reviewed";

export interface TrackingEvent {
  id: string;
  at: string;
  kind: TrackingEventKind;
  billId: string | null;
  /** Names and dates only; the screen composes the sentence. */
  detail: Record<string, string | number | null>;
}

export interface PlanChoice { key: string; label: string; monthlyMinor: number | null; currency: string }

export interface PlanReview {
  insightId: string;
  reason: string;
  plans: PlanChoice[];
  choices: Record<string, "keep" | "cancel">;
  requestedAt: string;
  /** plan key → the provider's own cancellation receipt that confirmed it. */
  confirmed: Record<string, { evidenceRef: string; at: string }>;
}

export interface ReceiptTrackingDoc {
  schema: "mail_receipt_tracking.v1";
  account_binding: string;
  /** Filing records the owner’s choice, separate from payment status and category. */
  filed?: string[];
  bills: TrackedBill[];
  events: TrackingEvent[];
  reviews: PlanReview[];
  /** Insights the owner looked at and answered: kept the plan, or marked it not an issue. */
  dismissed: Array<{ id: string; title: string; at: string; choice?: "keep" | "not_an_issue" }>;
  /** Detected patterns the owner said are not recurring bills. */
  hiddenPatterns: string[];
  /** What One's last mailbox check noticed for this mailbox. */
  notice: NoticeState;
}

export function emptyTrackingDoc(accountBinding: string): ReceiptTrackingDoc {
  return { schema: "mail_receipt_tracking.v1", account_binding: accountBinding, bills: [], events: [], reviews: [], dismissed: [], hiddenPatterns: [], notice: emptyNotice() };
}

// ---- validation -------------------------------------------------------------

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const bad = (): never => { throw new DurableResourceError("schema_invalid", "schema", "Saved tracking choices have an unexpected shape."); };
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max: number): string => (typeof v === "string" && v.length <= max ? v : bad());
const iso = (v: unknown): string | null => (v === null ? null : typeof v === "string" && ISO.test(v) ? v : bad());
const int = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 1e12 ? v : bad());
const arr = (v: unknown, max: number): unknown[] => (Array.isArray(v) && v.length <= max ? v : bad());
const oneOf = <T extends string>(v: unknown, values: readonly T[]): T => (typeof v === "string" && (values as readonly string[]).includes(v) ? (v as T) : bad());

/** Strict on purpose: unknown fields or shapes are refused instead of trusted. */
export function validateTrackingDoc(value: unknown): ReceiptTrackingDoc {
  if (new TextEncoder().encode(JSON.stringify(value)).length > MAX.bytes) throw new DurableResourceError("capacity_exceeded", "schema", "Saved tracking choices are too large.");
  if (!isObj(value) || value.schema !== "mail_receipt_tracking.v1") return bad();
  const bills = arr(value.bills, MAX.bills).map((raw): TrackedBill => {
    if (!isObj(raw)) return bad();
    return {
      id: str(raw.id, 80), patternKey: str(raw.patternKey, 200), source: oneOf(raw.source, ["detected", "manual"]),
      name: str(raw.name, 80), icon: str(raw.icon, 24), kind: oneOf(raw.kind, ["fixed", "variable"]), currency: str(raw.currency, 3),
      frequency: oneOf(raw.frequency, ["weekly", "monthly", "quarterly", "yearly"]), agreedMinor: raw.agreedMinor === null ? null : int(raw.agreedMinor),
      anchorDay: int(raw.anchorDay), nextOn: iso(raw.nextOn), nextOnSource: oneOf(raw.nextOnSource, ["estimated", "yours"]),
      skippedOn: arr(raw.skippedOn, MAX.skipped).map((d) => iso(d) ?? bad()), reason: str(raw.reason, 240),
      evidence: arr(raw.evidence, MAX.evidence).map((e) => isObj(e) ? { ref: str(e.ref, 200), label: str(e.label, 120), amountMinor: e.amountMinor === null ? null : int(e.amountMinor), on: iso(e.on) } : bad()),
      history: arr(raw.history, MAX.history).map((h) => isObj(h) ? { paidOn: iso(h.paidOn) ?? bad(), amountMinor: int(h.amountMinor), ref: str(h.ref, 200) } : bad()),
      status: oneOf(raw.status, ["tracking", "stopped"]), createdAt: str(raw.createdAt, 40),
    };
  });
  const events = arr(value.events, MAX.events).map((raw): TrackingEvent => {
    if (!isObj(raw) || !isObj(raw.detail)) return bad();
    const detail: Record<string, string | number | null> = {};
    for (const [key, item] of Object.entries(raw.detail)) detail[str(key, 40)] = item === null ? null : typeof item === "number" ? item : str(item, 240);
    return {
      id: str(raw.id, 80), at: str(raw.at, 40), billId: raw.billId === null ? null : str(raw.billId, 80), detail,
      kind: oneOf(raw.kind, ["bill_added", "date_changed", "occurrence_skipped", "tracking_stopped", "tracking_resumed", "pattern_hidden", "review_saved", "cancellation_confirmed", "insight_reviewed"]),
    };
  });
  const reviews = arr(value.reviews, MAX.reviews).map((raw): PlanReview => {
    if (!isObj(raw) || !isObj(raw.choices) || !isObj(raw.confirmed)) return bad();
    return {
      insightId: str(raw.insightId, 200), reason: str(raw.reason, 240), requestedAt: str(raw.requestedAt, 40),
      plans: arr(raw.plans, 24).map((p) => isObj(p) ? { key: str(p.key, 200), label: str(p.label, 80), monthlyMinor: p.monthlyMinor === null ? null : int(p.monthlyMinor), currency: str(p.currency, 3) } : bad()),
      choices: Object.fromEntries(Object.entries(raw.choices).map(([k, v]) => [str(k, 200), oneOf(v, ["keep", "cancel"])])),
      confirmed: Object.fromEntries(Object.entries(raw.confirmed).map(([k, v]) => isObj(v) ? [str(k, 200), { evidenceRef: str(v.evidenceRef, 200), at: str(v.at, 40) }] : bad())),
    };
  });
  return {
    schema: "mail_receipt_tracking.v1", account_binding: str(value.account_binding, 64), bills, events, reviews,
    ...(value.filed === undefined ? {} : { filed: arr(value.filed, 2_000).map(key => str(key, 340)) }),
    dismissed: arr(value.dismissed, MAX.dismissed).map((d) => isObj(d)
      ? { id: str(d.id, 200), title: str(d.title, 120), at: str(d.at, 40), ...(d.choice === undefined ? {} : { choice: oneOf(d.choice, ["keep", "not_an_issue"] as const) }) }
      : bad()),
    hiddenPatterns: arr(value.hiddenPatterns, MAX.hidden).map((p) => str(p, 200)),
    notice: parseNoticeState(value.notice),
  };
}

// ---- pure changes -------------------------------------------------------------

/** A consolidated receipt can gain a newer primary source during the next sync. */
export function setReceiptFiled(
  doc: ReceiptTrackingDoc,
  row: { primaryReceiptKey: string; sourceReceiptKeys: readonly string[] },
  filed: boolean,
): ReceiptTrackingDoc {
  const keys = new Set(doc.filed);
  if (filed === row.sourceReceiptKeys.some(key => keys.has(key))) return doc;
  if (filed) keys.add(row.primaryReceiptKey);
  else for (const key of row.sourceReceiptKeys) keys.delete(key);
  return { ...doc, filed: Array.from(keys) };
}

/** The date to show: the owner's own date while it still lies ahead, otherwise the estimate. Skipped dates are passed over. */
export function nextDateFor(bill: TrackedBill, estimatedOn: string | null, today: Date): { on: string | null; basis: "estimated" | "yours" } {
  const floor = isoDate(today);
  let basis: "estimated" | "yours" = "estimated";
  let on: string | null;
  if (bill.nextOnSource === "yours" && bill.nextOn && bill.nextOn >= floor) { on = bill.nextOn; basis = "yours"; }
  else if (estimatedOn) on = estimatedOn;
  else on = bill.nextOn ? rollForward(bill.nextOn, bill.frequency, bill.anchorDay, today) : null;
  for (let guard = 0; on && bill.skippedOn.includes(on) && guard < MAX.skipped + 1; guard += 1) on = nextCycle(on, bill.frequency, bill.anchorDay);
  return { on, basis };
}

// ---- encrypted device persistence ----------------------------------------------

export interface LoadedTracking { doc: ReceiptTrackingDoc; version: DurableVersion }

async function resourceKey(account: string): Promise<{ key: string; binding: string }> {
  const binding = await receiptAccountBinding(`tracking\0${account}`);
  return { key: TRACKING_PREFIX + binding, binding };
}

export async function loadTracking(session: ReceiptStoreSession, account: string, privateMailbox?: PrivateReceiptMailbox): Promise<LoadedTracking> {
  const isCurrent = receiptStoreGuard(session);
  if (!isCurrent()) throw new DurableResourceError("authority_changed", "authority", "Unlock your vault to see tracked bills.");
  const { key, binding } = await resourceKey(account);
  if (privateMailbox) {
    const remote = await PrivateMailStateService.read(session, privateMailbox, "tracking");
    if (remote) {
      const doc = validateTrackingDoc(remote.value);
      if (doc.account_binding !== binding) throw new DurableResourceError("binding_invalid", "readback", "Saved tracking choices belong to another mailbox.");
      return { doc, version: { generation: 0, revision: remote.revision } };
    }
    const legacy = await SecureDurableResourceService.read<unknown>(session.userId, key, session.vaultKey, isCurrent).catch((failure: unknown) => {
      if (failure instanceof DurableResourceError && failure.code === "storage_unavailable") return null;
      throw failure;
    });
    if (!legacy) return { doc: emptyTrackingDoc(binding), version: { generation: 0, revision: 0 } };
    const doc = validateTrackingDoc(legacy.value);
    if (doc.account_binding !== binding) throw new DurableResourceError("binding_invalid", "readback", "Saved tracking choices belong to another mailbox.");
    try {
      const revision = await PrivateMailStateService.write(session, privateMailbox, "tracking", doc, 0);
      return { doc, version: { generation: 0, revision } };
    } catch (failure) {
      if (!(failure instanceof DurableResourceError) || failure.code !== "stale_version") throw failure;
      const committed = await PrivateMailStateService.read(session, privateMailbox, "tracking");
      if (!committed) throw failure;
      const current = validateTrackingDoc(committed.value);
      if (current.account_binding !== binding) throw new DurableResourceError("binding_invalid", "readback", "Saved tracking choices belong to another mailbox.");
      return { doc: current, version: { generation: 0, revision: committed.revision } };
    }
  }
  const stored = await SecureDurableResourceService.read<unknown>(session.userId, key, session.vaultKey, isCurrent);
  if (!stored) return { doc: emptyTrackingDoc(binding), version: await SecureDurableResourceService.version(session.userId, key) };
  const doc = validateTrackingDoc(stored.value);
  // The stored mailbox binding must be this mailbox's; anything else is another account's data.
  if (doc.account_binding !== binding) throw new DurableResourceError("binding_invalid", "readback", "Saved tracking choices belong to another mailbox.");
  return { doc, version: { generation: stored.generation, revision: stored.revision } };
}

export async function saveTracking(session: ReceiptStoreSession, account: string, doc: ReceiptTrackingDoc, expected: DurableVersion, privateMailbox?: PrivateReceiptMailbox): Promise<DurableVersion> {
  const isCurrent = receiptStoreGuard(session);
  if (!isCurrent()) throw new DurableResourceError("authority_changed", "authority", "Unlock your vault to save your choices.");
  const { key, binding } = await resourceKey(account);
  if (doc.account_binding !== binding) throw new DurableResourceError("binding_invalid", "schema", "Tracking choices belong to another mailbox.");
  const value = validateTrackingDoc(doc);
  if (privateMailbox) {
    const revision = await PrivateMailStateService.write(session, privateMailbox, "tracking", value, expected.revision);
    return { generation: 0, revision };
  }
  return SecureDurableResourceService.write({ ...session, resourceKey: key, value, expected, isCurrent, validateReadback: validateTrackingDoc });
}
