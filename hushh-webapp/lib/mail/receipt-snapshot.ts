/** Mail owns canonical transactions. PKM receives only an aggregate projection. */
import { buildRecentReceiptRows, receiptDocumentLabel, receiptAttentionLabel, receiptStatusLabel, type RecentReceiptRow } from "@/lib/profile/gmail-receipt-presentation";
import { DurableResourceError } from "@/lib/services/durable-resource-error";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import type {
  SavedReceiptAmountProvenance,
  ReceiptEnrichmentState,
  ReceiptExtractionTier,
  ReceiptLineItem,
  ReceiptListItem,
  ReceiptResolvableSignal,
} from "@/lib/services/gmail-receipts-service";
import { resolveSavedReceiptMerchantBrand, isVerifiedReceiptMerchantKey, type VerifiedReceiptMerchantKey } from "@/lib/mail/receipt-merchant-registry";
import { groupSettlement, OWNER_SETTLEMENTS, sourceSettlement, type OwnerSettlement } from "./receipt-settlement";
import { currencyExponent, DECIMAL_AMOUNT_PATTERN, isValidIso4217Currency } from "@/lib/mail/receipt-money";
import {
  isReceiptIconHint,
  isValidDynamicCategory,
  resolveReceiptIconHint,
  type ReceiptIconHint,
} from "@/lib/mail/receipt-category-contract";

export const RECEIPT_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;
export const RECEIPT_MEMORY_MAX_BYTES = 16 * 1024;
export const RECEIPT_SNAPSHOT_PREFIX = "mail_receipts.v3:";
export const RECEIPT_SNAPSHOT_V2_PREFIX = "mail_receipts.v2:";
export const LEGACY_RECEIPT_SNAPSHOT_PREFIX = "mail_receipts.v1:";
export type Event = {
  owner_settlement?: OwnerSettlement;
  ref: string; locator: string | null; document_kind: ReceiptListItem["document_kind"];
  status: RecentReceiptRow["status"]; kind: NonNullable<ReceiptListItem["event_type"]>;
  date: string | null; amount: string | null; currency: string | null;
};
export type SnapshotRow = {
  ref: string; display_id: string; primary_event_ref: string; merchant: string; category: RecentReceiptRow["category"];
  display_kind: RecentReceiptRow["displayKind"]; brand: VerifiedReceiptMerchantKey | null;
  amount: string | null; currency: string | null; transaction_date: string | null;
  identifiers: RecentReceiptRow["identifiers"]; status: RecentReceiptRow["status"];
  recurrence: RecentReceiptRow["recurrence"]; attention_state: RecentReceiptRow["attentionState"];
  attention_reason: RecentReceiptRow["attentionReason"]; attention_is_prediction: boolean;
  attention_date: string | null; document_kind: ReceiptListItem["document_kind"];
  confidence: number | null; events: Event[];
  line_items?: ReceiptLineItem[];
  extraction_tier?: ReceiptExtractionTier | null;
  amount_provenance?: SavedReceiptAmountProvenance | null;
  icon_hint?: ReceiptIconHint | null;
  resolvable_signals?: ReceiptResolvableSignal[];
  enrichment_state?: ReceiptEnrichmentState;
};
export type ReceiptSyncRecord = { row: SnapshotRow; source_time: string | null; detail_ref: string | null };
export type ReceiptSnapshot = {
  schema: "mail_receipt_snapshot.v1" | "mail_receipt_snapshot.v2" | "mail_receipt_snapshot.v3";
  sync?: { settlement_version?: 1; checkpoint: string | null; aliases: Record<string, string>; unavailable: string[]; archive_refs: string[]; records: ReceiptSyncRecord[]; pending: { cursor: string; page: number; started_at: number; prior_partial: boolean } | null }; account_binding: string; freshness: string;
  coverage: { partial: boolean; truncated: boolean; source_count: number; window_from: string | null; window_to: string | null; source: "gmail_live" | "legacy_pkm" };
  rows: SnapshotRow[];
};
const LEGACY_DECIMAL = /^\d{1,12}(?:\.\d{1,2})?$/;
const LEGACY_CURRENCIES = ["USD", "INR", "EUR", "GBP", "$"] as const;
const REF = /^[a-f0-9]{48,64}$/;
const LEGACY_CATEGORIES = ["Shopping", "Food", "Travel", "Transport", "Software & Subscriptions", "Cloud & Infra", "Bills", "Uncategorized", "Subscription", "Other"];
const STATUSES = ["paid", "overdue", "refunded", "cancelled", "trial", "delivered", "payment_failed", "suspended", "renewal_due"];
const DOCS = ["invoice", "receipt", "payment_confirmation", "order_confirmation", "booking", "fulfillment"];
const EXTRACTION_TIERS = ["tier0_structured", "tier1_adk_fast", "tier2_adk_deep"];
const AMOUNT_PROVENANCES = ["structured_jsonld", "pdf_attachment", "email_body", "subject", "thread", "attachment_ocr"];
const RESOLVABLE_SIGNALS = ["thread_context", "attachment_ocr", "merchant_peers"] as const;
const ENRICHMENT_STATES = ["none", "resolved", "unavailable"] as const;
const BASE_ROW_KEYS = ["ref", "display_id", "primary_event_ref", "merchant", "category", "display_kind", "brand", "amount", "currency", "transaction_date", "identifiers", "status", "recurrence", "attention_state", "attention_reason", "attention_is_prediction", "attention_date", "document_kind", "confidence", "events"];
const V3_ROW_KEYS = [...BASE_ROW_KEYS, "line_items", "extraction_tier", "amount_provenance"];
const BIDI_OR_CONTROL = /[\r\n\x00-\x1f\x7f\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u200B-\u200D\uFEFF]/;
const INVISIBLE_BIDI_GLOBAL = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u200B-\u200D\uFEFF]/g;
const CONTROL_CHARS_GLOBAL = /[\r\n\x00-\x1f\x7f]/g;
const stripBidiAndControl = (raw: string) =>
  raw.replace(INVISIBLE_BIDI_GLOBAL, "").replace(CONTROL_CHARS_GLOBAL, " ");
const URL_PREFIX = /https?:|www\./i;
const EMAIL_ADDRESS = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const text = (v: unknown, max: number) =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= max &&
  !BIDI_OR_CONTROL.test(v) &&
  !URL_PREFIX.test(v) &&
  !EMAIL_ADDRESS.test(v);
const validatedSnapshots = new WeakSet<ReceiptSnapshot>();
const projectedSnapshots = new WeakMap<
  ReceiptSnapshot,
  { base: ReceiptSnapshot; categoryByRowRef: ReadonlyMap<string, string> }
>();

export function registerProjectedReceiptSnapshot(
  projected: ReceiptSnapshot,
  base: ReceiptSnapshot,
  categoryByRowRef: ReadonlyMap<string, string>,
): ReceiptSnapshot {
  projectedSnapshots.set(projected, { base, categoryByRowRef });
  return projected;
}

export function getProjectedReceiptSnapshot(
  snapshot: ReceiptSnapshot,
): { base: ReceiptSnapshot; categoryByRowRef: ReadonlyMap<string, string> } | null {
  return projectedSnapshots.get(snapshot) ?? null;
}
const date = (v: unknown) => v === null || (typeof v === "string" && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v.slice(0, 10)).toISOString().slice(0, 10) === v.slice(0, 10));
// Document dates are verbatim evidence from the reviewed extraction contract.
// Preserve the displayed value; never infer a year or change canonical grouping.
const documentDate = (v: unknown) => v === null || text(v, 64);
const oneOf = (v: unknown, values: readonly string[]) => typeof v === "string" && values.includes(v);
const member = (v: unknown, values: readonly string[]) => v === null || (typeof v === "string" && values.includes(v));
function record(v: unknown, keys: string[]): asserts v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some(k => !keys.includes(k)) || keys.some(k => !(k in v))) throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt snapshot shape.");
}
function identifiers(v: unknown): boolean {
  return Array.isArray(v) && v.length <= 30 && v.every(i => {
    record(i, ["kind", "value"]);
    return oneOf(i.kind, ["order", "invoice", "receipt", "pnr", "payment"]) && text(i.value, 100);
  });
}
function validateLineItems(v: unknown): boolean {
  return Array.isArray(v) && v.length <= 25 && v.every(item => {
    record(item, ["description", "quantity", "amount_decimal"]);
    return text(item.description, 120) &&
      (item.quantity === null || (typeof item.quantity === "number" && Number.isFinite(item.quantity) && item.quantity > 0 && item.quantity <= 10_000)) &&
      (item.amount_decimal === null || (typeof item.amount_decimal === "string" && DECIMAL_AMOUNT_PATTERN.test(item.amount_decimal)));
  });
}
function validateResolvableSignals(v: unknown): boolean {
  return (
    Array.isArray(v) &&
    v.length <= 3 &&
    v.every((entry) => oneOf(entry, RESOLVABLE_SIGNALS)) &&
    new Set(v).size === v.length
  );
}
function validCurrency(v: unknown, isV3: boolean): boolean {
  if (v === null) return true;
  return isV3 ? isValidIso4217Currency(v, { allowAmbiguousDollar: true }) : member(v, LEGACY_CURRENCIES);
}
function validDecimal(v: unknown, isV3: boolean): boolean {
  if (v === null) return true;
  return typeof v === "string" && (isV3 ? DECIMAL_AMOUNT_PATTERN.test(v) : LEGACY_DECIMAL.test(v));
}
function validCategory(v: unknown, isV3: boolean): boolean {
  if (v === null) return true;
  return isV3 ? isValidDynamicCategory(v) : member(v, LEGACY_CATEGORIES);
}
function validateSnapshotRow(
  r: unknown,
  rowRefs: Set<string>,
  eventRefs: Set<string>,
  isV3: boolean,
  archiveRefs?: ReadonlySet<string>,
): SnapshotRow {
  const hasV3Base = isV3 && r && typeof r === "object" && !Array.isArray(r) && "line_items" in r;
  const rowKeys = hasV3Base
    ? [
        ...V3_ROW_KEYS,
        ...("icon_hint" in r ? ["icon_hint"] : []),
        ...("resolvable_signals" in r ? ["resolvable_signals"] : []),
        ...("enrichment_state" in r ? ["enrichment_state"] : []),
      ]
    : BASE_ROW_KEYS;
  record(r, rowKeys);
  if ((typeof r.ref !== "string" || !REF.test(r.ref)) || rowRefs.has(String(r.ref)) || typeof r.display_id !== "string" || !/^group-[a-z0-9]{1,64}$/.test(r.display_id) || !text(r.merchant, 100) || !validCategory(r.category, isV3) || !oneOf(r.display_kind, ["merchant", "category", "generic"]) || (r.brand !== null && !isVerifiedReceiptMerchantKey(r.brand)) ||
    !validDecimal(r.amount, isV3) || !validCurrency(r.currency, isV3) || !documentDate(r.transaction_date) || !documentDate(r.attention_date) || !identifiers(r.identifiers) || !member(r.status, STATUSES) || !oneOf(r.recurrence, ["recurring", "one_time", "unknown"]) ||
    !oneOf(r.attention_state, ["none", "needs_attention", "coming_up", "needs_review"]) || !member(r.attention_reason, ["overdue", "payment_failed", "suspended", "renewal_due", "low_confidence"]) || typeof r.attention_is_prediction !== "boolean" || !member(r.document_kind, DOCS) ||
    (r.confidence !== null && (typeof r.confidence !== "number" || !Number.isFinite(r.confidence) || r.confidence < 0 || r.confidence > 1)) || !Array.isArray(r.events) || !r.events.length || r.events.length > 300) throw new DurableResourceError("schema_invalid", "schema", "Invalid canonical receipt.");
  if (hasV3Base) {
    if (
      !validateLineItems(r.line_items) ||
      !member(r.extraction_tier, EXTRACTION_TIERS) ||
      !member(r.amount_provenance, AMOUNT_PROVENANCES) ||
      ("icon_hint" in r && r.icon_hint !== null && !isReceiptIconHint(r.icon_hint)) ||
      ("resolvable_signals" in r && !validateResolvableSignals(r.resolvable_signals)) ||
      ("enrichment_state" in r && !oneOf(r.enrichment_state, ENRICHMENT_STATES))
    ) {
      throw new DurableResourceError("schema_invalid", "schema", "Invalid canonical receipt details.");
    }
  }
  rowRefs.add(String(r.ref));
  const archived = archiveRefs?.has(String(r.ref)) ?? false;
  for (const e of r.events) {
    const withProof = isV3 && e && typeof e === "object" && "owner_settlement" in e;
    record(e, ["ref", "locator", "document_kind", "status", "kind", "date", "amount", "currency",
      ...(withProof ? ["owner_settlement"] : [])]);
    if (withProof && (!oneOf(e.owner_settlement, OWNER_SETTLEMENTS) ||
      (e.owner_settlement !== e.status && e.owner_settlement !== `${e.status}_unpriced`)))
      throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt settlement.");
    const eventKey = archived ? `${r.ref}:${e.ref}` : String(e.ref);
    if ((typeof e.ref !== "string" || !REF.test(e.ref)) || eventRefs.has(eventKey) || (e.locator !== null && (typeof e.locator !== "string" || !/^grs1_[A-Za-z0-9_-]{39,310}$/.test(e.locator))) || !member(e.document_kind, DOCS) || !member(e.status, STATUSES) || !oneOf(e.kind, ["purchase", "fulfillment", "refund", "cancellation", "unknown"]) || !documentDate(e.date) || !validDecimal(e.amount, isV3) || !validCurrency(e.currency, isV3)) throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt event.");
    eventRefs.add(eventKey);
  }
  if (!r.events.some(e => e.ref === r.primary_event_ref)) throw new DurableResourceError("schema_invalid", "schema", "Receipt representative is missing.");
  return r as unknown as SnapshotRow;
}

/** Reject unknown nested fields, even in authenticated old envelopes. Never spread a live DTO. */
export function validateReceiptSnapshot(v: unknown): ReceiptSnapshot {
  if (new TextEncoder().encode(JSON.stringify(v)).length > RECEIPT_SNAPSHOT_MAX_BYTES) throw new DurableResourceError("capacity_exceeded", "schema", "Receipt snapshot exceeds device capacity. Existing saved receipts were kept.");
  const schema = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>).schema : null;
  const v2 = schema === "mail_receipt_snapshot.v2";
  const v3 = schema === "mail_receipt_snapshot.v3";
  const hasSync = v2 || (v3 && v !== null && typeof v === "object" && "sync" in v);
  record(v, ["schema", "account_binding", "freshness", "coverage", "rows", ...(hasSync ? ["sync"] : [])]);
  const normalizedRefs = new Set<string>();
  let archiveSet: Set<string> | undefined;
  if (hasSync) {
    const withVersion = v3 && v.sync && typeof v.sync === "object" && "settlement_version" in v.sync;
    record(v.sync, ["checkpoint", "aliases", "unavailable", "archive_refs", "records", "pending",
      ...(withVersion ? ["settlement_version"] : [])]);
    if (withVersion && v.sync.settlement_version !== 1)
      throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt evidence version.");
    const sync = v.sync;
    if (!Array.isArray(sync.records) || sync.records.length > 10000) throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt events.");
    for (const event of sync.records) {
      record(event, ["row", "source_time", "detail_ref"]);
      if (!date(event.source_time) || (event.detail_ref !== null && (typeof event.detail_ref !== "string" || !REF.test(event.detail_ref)))) throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt event chronology.");
      const validatedRow = validateSnapshotRow(event.row, new Set(), new Set(), v3);
      if (validatedRow.events.length !== 1 || normalizedRefs.has(validatedRow.events[0]?.ref ?? "")) throw new DurableResourceError("schema_invalid", "schema", "Expected one normalized receipt event.");
      normalizedRefs.add(validatedRow.events[0]!.ref);
    }
    if (sync.pending !== null) {
      record(sync.pending, ["cursor", "page", "started_at", "prior_partial"]);
      if (typeof sync.pending.prior_partial !== "boolean" || typeof sync.pending.cursor !== "string" || sync.pending.cursor.length > 8192 || !Number.isInteger(sync.pending.page) || Number(sync.pending.page) < 1 || Number(sync.pending.page) > 50 || !Number.isFinite(sync.pending.started_at)) throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt continuation.");
    }
    if ((sync.checkpoint !== null && (typeof sync.checkpoint !== "string" || !/^grc1_[A-Za-z0-9_-]{39,8100}$/.test(sync.checkpoint))) ||
        !sync.aliases || typeof sync.aliases !== "object" || Array.isArray(sync.aliases) || Object.entries(sync.aliases).length > 10000 ||
        !Object.entries(sync.aliases).every(([key, value]) => REF.test(key) && typeof value === "string" && REF.test(value)) ||
        ![sync.unavailable, sync.archive_refs].every(values => Array.isArray(values) && values.length <= 10000 && values.every(value => typeof value === "string" && REF.test(value))))
      throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt continuity.");
    archiveSet = new Set(sync.archive_refs as string[]);
  }
  record(v.coverage, ["partial", "truncated", "source_count", "window_from", "window_to", "source"]);
  if ((!v2 && !v3 && v.schema !== "mail_receipt_snapshot.v1") || (typeof v.account_binding !== "string" || !REF.test(v.account_binding)) || !date(v.freshness) || !v.freshness ||
    typeof v.coverage.partial !== "boolean" || typeof v.coverage.truncated !== "boolean" || !Number.isSafeInteger(v.coverage.source_count) || Number(v.coverage.source_count) < 0 || Number(v.coverage.source_count) > 10000 ||
    !date(v.coverage.window_from) || !date(v.coverage.window_to) || !oneOf(v.coverage.source, ["gmail_live", "legacy_pkm"]) || !Array.isArray(v.rows) || v.rows.length > 10000) throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt snapshot.");
  const rowRefs = new Set<string>(); const eventRefs = new Set<string>();
  for (const r of v.rows) {
    validateSnapshotRow(r, rowRefs, eventRefs, v3, archiveSet);
  }
  if (hasSync) {
    const sync = (v as unknown as ReceiptSnapshot).sync!;
    const archives = archiveSet!;
    const active = new Set((v as unknown as ReceiptSnapshot).rows.filter(row => !archives.has(row.ref)).flatMap(row => row.events.map(event => event.ref)));
    if (archives.size !== sync.archive_refs.length || [...archives].some(ref => !rowRefs.has(ref)) ||
        [...active].some(ref => !normalizedRefs.has(ref)) || [...normalizedRefs].some(ref => !active.has(ref)))
      throw new DurableResourceError("schema_invalid", "schema", "Receipt continuity identities do not match.");
  }
  const result = v as unknown as ReceiptSnapshot;
  validatedSnapshots.add(result);
  return result;
}
export async function receiptAccountBinding(account: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`mail_receipts.v1\0${account}`));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

function decimal(item: ReceiptListItem): string | null {
  if (item.amount_decimal && DECIMAL_AMOUNT_PATTERN.test(item.amount_decimal)) {
    return item.amount_decimal;
  }
  if (typeof item.amount !== "number" || !Number.isFinite(item.amount) || item.amount < 0) {
    return null;
  }
  const raw = String(item.amount);
  if (DECIMAL_AMOUNT_PATTERN.test(raw)) {
    return raw;
  }
  const exponent = currencyExponent(item.currency) ?? 2;
  const quantized = item.amount.toFixed(exponent);
  return DECIMAL_AMOUNT_PATTERN.test(quantized) ? quantized : null;
}

function sanitizeMerchant(raw: string | null | undefined): string {
  const cleaned = stripBidiAndControl(String(raw || ""))
    .replace(/\bhttps?:\/\/\S*/gi, (match) => match.replace(/^https?:\/\//i, ""))
    .replace(/\bwww\./gi, "")
    .replace(new RegExp(EMAIL_ADDRESS.source, "g"), " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100)
    .trim();
  if (!cleaned || URL_PREFIX.test(cleaned) || EMAIL_ADDRESS.test(cleaned)) {
    return "Receipt";
  }
  return cleaned;
}

function sanitizeDocumentDate(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const cleaned = stripBidiAndControl(String(raw))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64)
    .trim();
  if (!cleaned || URL_PREFIX.test(cleaned) || EMAIL_ADDRESS.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function sanitizeIdentifiers(
  items: RecentReceiptRow["identifiers"],
): RecentReceiptRow["identifiers"] {
  const clean: Array<{ kind: RecentReceiptRow["identifiers"][number]["kind"]; value: string }> = [];
  for (const item of items) {
    const value = stripBidiAndControl(String(item.value || ""))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100)
      .trim();
    if (!value || URL_PREFIX.test(value) || EMAIL_ADDRESS.test(value)) continue;
    clean.push({ kind: item.kind, value });
    if (clean.length >= 30) break;
  }
  return clean;
}

function sanitizeLineItems(items: readonly ReceiptLineItem[] | undefined): ReceiptLineItem[] {
  if (!items?.length) return [];
  const clean: ReceiptLineItem[] = [];
  for (const item of items.slice(0, 25)) {
    const desc = stripBidiAndControl(String(item.description || "")).replace(/\s+/g, " ").trim().slice(0, 120).trim();
    if (!desc || URL_PREFIX.test(desc) || EMAIL_ADDRESS.test(desc)) continue;
    const qty = typeof item.quantity === "number" && Number.isFinite(item.quantity) && item.quantity > 0 && item.quantity <= 10_000 ? item.quantity : null;
    const amt = typeof item.amount_decimal === "string" && DECIMAL_AMOUNT_PATTERN.test(item.amount_decimal) ? item.amount_decimal : null;
    clean.push({ description: desc, quantity: qty, amount_decimal: amt });
  }
  return clean;
}

function sanitizeResolvableSignals(
  signals: readonly ReceiptResolvableSignal[] | undefined,
): ReceiptResolvableSignal[] {
  if (!signals?.length) return [];
  const seen = new Set<ReceiptResolvableSignal>();
  for (const signal of signals) {
    if ((RESOLVABLE_SIGNALS as readonly string[]).includes(signal)) {
      seen.add(signal);
      if (seen.size >= 3) break;
    }
  }
  return [...seen];
}

export async function buildSnapshotRows(
  items: readonly ReceiptListItem[],
  account: string,
  options?: { includeV3Fields?: boolean },
): Promise<SnapshotRow[]> {
  const byKey = new Map<string, ReceiptListItem>();
  const itemKeys = items.map((item) => {
    const key = item.source_id || item.receipt_key || String(item.id);
    byKey.set(key, item);
    return { key, item };
  });
  const computedEventRefs = await Promise.all(
    itemKeys.map(async ({ key, item }) => [key, item.event_id ?? (await receiptAccountBinding(`event:${key}`))] as const),
  );
  const refs = new Map<string, string>(computedEventRefs);
  const recentRows = buildRecentReceiptRows(items, account);
  const groupRefs = await Promise.all(
    recentRows.map((row) => receiptAccountBinding(`group:${row.id}`)),
  );
  const rows: SnapshotRow[] = recentRows.map((row, index) => {
    const primary = byKey.get(row.primaryReceiptKey)!;
    // The saved amount is the exact amount of the source the row's amount and currency came from.
    const priced = (row.amountSourceKey && byKey.get(row.amountSourceKey)) || primary;
    const baseRow: SnapshotRow = {
      ref: groupRefs[index]!, display_id: row.id, primary_event_ref: refs.get(row.primaryReceiptKey)!,
      merchant: sanitizeMerchant(row.merchantName), category: row.category, display_kind: row.displayKind,
      brand: row.brandKey ?? null,
      amount: decimal(priced), currency: row.currency, transaction_date: sanitizeDocumentDate(row.receiptDate),
      identifiers: sanitizeIdentifiers(row.identifiers), status: row.status, recurrence: row.recurrence,
      attention_state: row.attentionState, attention_reason: row.attentionReason, attention_is_prediction: row.attentionIsPrediction,
      attention_date: sanitizeDocumentDate(row.attentionDate), document_kind: row.documentKind ?? null, confidence: row.confidence,
      events: row.eventTimeline.map(timeline => { const i = byKey.get(timeline.sourceReceiptKey)!;
        const proof = sourceSettlement(i);
        return ({ ...(proof ? { owner_settlement: proof } : {}), ref: refs.get(timeline.sourceReceiptKey)!,
        locator: i.durable_source_ref ?? null, document_kind: i.document_kind ?? null, status: i.status ?? null,
        kind: timeline.eventKind, date: sanitizeDocumentDate(timeline.date),
        amount: decimal(i), currency: i.currency ?? null }); }),
    };
    if (options?.includeV3Fields) {
      baseRow.line_items = sanitizeLineItems(row.lineItems);
      baseRow.extraction_tier = row.extractionTier ?? null;
      // Keep the verified payment on the event without expanding the v3 source enum.
      const source = row.amountProvenance;
      baseRow.amount_provenance = source === "docx_attachment" || source === "txt_attachment"
        ? null : source ?? null;
      baseRow.icon_hint = row.iconHint ?? resolveReceiptIconHint(null, row.category);
      const signals = sanitizeResolvableSignals(row.resolvableSignals);
      if (signals.length) baseRow.resolvable_signals = signals;
      if (row.enrichmentState && row.enrichmentState !== "none") {
        baseRow.enrichment_state = row.enrichmentState;
      }
    }
    return baseRow;
  });
  return rows;
}

function requiresV3Snapshot(items: readonly ReceiptListItem[]): boolean {
  return items.some((item) =>
    (item.currency != null && !LEGACY_CURRENCIES.includes(item.currency as (typeof LEGACY_CURRENCIES)[number])) ||
    (item.amount_decimal != null && !LEGACY_DECIMAL.test(item.amount_decimal)) ||
    (item.category != null && !LEGACY_CATEGORIES.includes(item.category)) ||
    item.icon_hint != null ||
    Boolean(item.line_items?.length) ||
    item.extraction_tier != null ||
    item.amount_provenance != null ||
    item.owner_settlement != null ||
    Boolean(item.resolvable_signals?.length) ||
    item.enrichment_state != null,
  );
}

export async function captureReceiptSnapshot(items: readonly ReceiptListItem[], account: string, coverage: ReceiptSnapshot["coverage"], now = new Date()): Promise<ReceiptSnapshot> {
  const account_binding = await receiptAccountBinding(account);
  const useV3 = requiresV3Snapshot(items);
  const rows = await buildSnapshotRows(items, account, { includeV3Fields: useV3 });
  return validateReceiptSnapshot({
    schema: useV3 ? "mail_receipt_snapshot.v3" : "mail_receipt_snapshot.v1",
    account_binding,
    freshness: now.toISOString(),
    coverage,
    rows,
  });
}
/** Restore the already-decided groups. No new grouping, inference or provider read. */
export function receiptSnapshotRows(snapshot: ReceiptSnapshot): RecentReceiptRow[] {
  const validated = validatedSnapshots.has(snapshot) ? snapshot : validateReceiptSnapshot(snapshot);
  const archiveRefs = new Set(validated.sync?.archive_refs ?? []);
  const unavailableRefs = new Set(validated.sync?.unavailable ?? []);
  return validated.rows.map((r, index) => {
    const brand = resolveSavedReceiptMerchantBrand(r.brand, r.merchant);
    const secondaryText = [r.display_kind === "merchant" ? r.category === "Other" ? "Uncategorized" : r.category : r.category === "Other" || r.category === "Uncategorized" ? "Uncategorized" : null,
      receiptAttentionLabel(r.attention_state, r.attention_reason, r.attention_is_prediction) || receiptStatusLabel(r.status),
      formatLocalDateTime(r.transaction_date, { month: "short", day: "numeric" })].filter(Boolean).join(" · ");
    const allUnavailable = r.events.every(e => unavailableRefs.has(e.ref));
    return { id: r.display_id, archived: archiveRefs.has(r.ref), sourceUnavailable: allUnavailable, primaryReceiptId: index, primaryReceiptKey: r.primary_event_ref,
      merchantName: r.merchant, category: r.category, iconHint: r.icon_hint ?? resolveReceiptIconHint(null, r.category), displayKind: r.display_kind, brandKey: brand?.merchantId ?? null, logoDomain: brand?.logoDomain ?? null,
      amount: r.amount === null ? null : Number(r.amount), amountDecimal: r.amount, currency: r.currency,
      lineItems: r.line_items ?? [], extractionTier: r.extraction_tier ?? null, amountProvenance: r.amount_provenance ?? null,
      resolvableSignals: r.resolvable_signals ?? [], enrichmentState: r.enrichment_state ?? "none",
      // Preserve the source of the display price independently from settlement.
      amountSourceKey: r.amount === null || !r.currency ? null
        : (r.events.find(e => e.status === "paid" && e.amount === r.amount && e.currency === r.currency) ?? r.events.find(e => e.amount === r.amount && e.currency === r.currency))?.ref ?? null,
      ...groupSettlement(validated.coverage.source === "gmail_live" ?
        r.events.filter(e => !unavailableRefs.has(e.ref)) : [], r),
      searchText: [r.merchant, r.category, r.status, r.recurrence, r.document_kind, r.attention_state, r.attention_reason, ...r.events.flatMap(e => [e.status, e.document_kind]), ...r.identifiers.map(i => i.value)].filter(Boolean).join(" "),
      secondaryText: allUnavailable ? "Source unavailable · " + secondaryText : secondaryText, secondaryDetail: r.display_kind === "merchant" && r.category !== "Other" && r.category !== "Uncategorized" ? r.category : null,
      secondaryMeta: secondaryText, sourceReceiptIds: r.events.map((_, j) => j), sourceReceiptKeys: r.events.map(e => e.ref), identifiers: r.identifiers,
      status: r.status, recurrence: r.recurrence, attentionState: r.attention_state, attentionReason: r.attention_reason,
      attentionIsPrediction: r.attention_is_prediction, attentionDate: r.attention_date, documentKind: r.document_kind,
      receiptDate: r.transaction_date, confidence: r.confidence,
      eventTimeline: r.events.map(e => ({ sourceReceiptKey: e.ref, sourceUnavailable: unavailableRefs.has(e.ref), documentKind: e.document_kind, eventKind: e.kind,
        status: e.status, attentionState: "none", date: e.date, merchantName: r.merchant, subject: null, detail: receiptDocumentLabel(e.document_kind) })),
    };
  });
}
