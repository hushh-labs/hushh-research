import {
  hasPrivateConnectorCustody,
  ownerUsesPrivateConnectorCustody,
  rememberPrivateConnectorCustody,
} from '@/lib/one/connector-custody';
import { notifyMailGrantsChanged, privateGoogleStatus, disconnectPrivateGoogle, PrivateGoogleUnsupportedError } from './private-google-connections';
import { privateMailTasks, PrivateMailConnectionRequiredError } from './private-google-task-sources';
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { trackEvent } from "@/lib/observability/client";
import { ApiService } from "@/lib/services/api-service";
import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { CACHE_TTL, CacheService } from "@/lib/services/cache-service";
import { clearCachedGmailReceipts } from "@/lib/profile/gmail-receipts-cache";
import { type NoticeCheck, type NoticeSource, parseNoticeResponse, parseNoticeSource } from "@/lib/mail/receipt-notice";
import { OWNER_SETTLEMENTS, type OwnerSettlement } from "@/lib/mail/receipt-settlement";
import { DECIMAL_AMOUNT_PATTERN, isValidIso4217Currency } from "@/lib/mail/receipt-money";
import {
  isReceiptIconHint,
  isValidDynamicCategory,
  type ReceiptIconHint,
} from "@/lib/mail/receipt-category-contract";

export type { ReceiptIconHint };
import {
  type GmailConnectStartResponse,
  type GmailNativeConnectStartResponse,
  parseGmailConnectStartPayload,
  parseGmailNativeConnectStartPayload,
} from "@/lib/services/gmail-oauth-contract";
export type {
  GmailConnectStartResponse,
  GmailNativeConnectStartResponse,
} from "@/lib/services/gmail-oauth-contract";
import {
  buildGmailNudgesPath,
  buildGmailReceiptsPath,
  buildGmailStatusPath,
  buildGmailSyncRunPath,
  GMAIL_RECEIPTS_API_TEMPLATES,
} from "@/lib/services/finance-profile-api-paths";

const MAX_LIVE_RECEIPTS_PER_PAGE = 24;
const DEFAULT_LIVE_RECEIPTS_PER_PAGE = 18;

// SHORT (1 min) TTL: fast enough to still reflect a just-completed OAuth
// connect (callers that need guaranteed-fresh data, like the OAuth return
// page, pass `force: true` to bypass this cache), but long enough that
// repeated mounts of the same screen (e.g. `/one/setup`) within a few
// seconds don't each trigger their own network round trip.
const gmailStatusCacheKey = (userId: string) =>
  `gmail_connection_status_${userId}`;
const gmailStatusCacheGenerations = new Map<string, number>();

function trackGmailEventForOwner(
  userId: string,
  eventName: Parameters<typeof trackEvent>[0],
  payload: Parameters<typeof trackEvent>[1],
): void {
  // Only the current owner's events count. After start fresh the retired owner
  // still equals the Firebase UID, so the UID cannot stand in for the owner.
  if (!userId || userId !== snapshotValidatedAuthSessionOwner()?.userId) return;
  trackEvent(eventName, payload as never);
}

export type GmailConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "syncing"
  | "connected_initial_scan_running"
  | "connected_backfill_running"
  | "needs_reauthentication"
  | "sync_failed"
  | "error";

export interface GmailSyncRun {
  run_id: string;
  user_id: string;
  trigger_source: string;
  status: "queued" | "running" | "completed" | "failed" | "canceled";
  sync_mode?:
    "bootstrap" | "incremental" | "manual" | "recovery" | "backfill" | null;
  start_history_id?: string | null;
  end_history_id?: string | null;
  requested_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  listed_count: number;
  filtered_count: number;
  synced_count: number;
  extracted_count: number;
  duplicates_dropped: number;
  extraction_success_rate: number;
  error_message?: string | null;
  metrics?: Record<string, unknown>;
}

export interface GmailConnectionStatus {
  configured: boolean;
  connected: boolean;
  status: "connected" | "disconnected" | "error";
  connection_state?:
    | "not_configured"
    | "not_connected"
    | "connected"
    | "needs_reauth"
    | "error"
    | null;
  sync_state?:
    | "idle"
    | "syncing"
    | "incremental_running"
    | "bootstrap_running"
    | "backfill_running"
    | "failed"
    | null;
  bootstrap_state?:
    "idle" | "queued" | "running" | "completed" | "failed" | null;
  watch_status?:
    | "unknown"
    | "active"
    | "expiring"
    | "expired"
    | "failed"
    | "not_configured"
    | null;
  watch_expires_at?: string | null;
  status_refreshed_at?: string | null;
  needs_reauth?: boolean | null;
  receipt_counts?: Record<string, number | null> | null;
  /** Legacy server receipt rows remain readable while new receipt writes are cut over. */
  receipt_storage_mode?: "legacy_read_only";
  receipt_sync_available?: boolean;
  /** Owner history has unknown Google-account provenance; never merge into live receipts. */
  receipt_history_available?: boolean;
  receipt_storage_message?: string;
  google_email?: string | null;
  google_sub?: string | null;
  mailbox_grant_revision?: string | null;
  scope_csv: string;
  /** Provider-side draft creation is separate from local composition and sending. */
  compose_permission_granted?: boolean;
  modify_permission_granted?: boolean;
  settings_permission_granted?: boolean;
  /** Google granted the Gmail send provider scope during the shared connection. */
  private_agent_required?: boolean;
  send_permission_granted?: boolean;
  last_sync_at?: string | null;
  last_sync_status:
    "idle" | "queued" | "running" | "completed" | "failed" | "canceled";
  last_sync_error?: string | null;
  auto_sync_enabled: boolean;
  revoked: boolean;
  connected_at?: string | null;
  disconnected_at?: string | null;
  latest_run?: GmailSyncRun | null;
}

export interface GmailSyncQueueResponse {
  accepted: boolean;
  reason?: string;
  run?: GmailSyncRun | null;
}

export interface ReceiptLineItem {
  description: string;
  quantity?: number | null;
  amount_decimal?: string | null;
}

export type ReceiptExtractionTier = "tier0_structured" | "tier1_adk_fast" | "tier2_adk_deep";
export type SavedReceiptAmountProvenance =
  | "structured_jsonld"
  | "pdf_attachment"
  | "email_body"
  | "subject"
  | "thread"
  | "attachment_ocr";
/** Live sources include attachment formats outside the closed v3 snapshot enum. */
export type ReceiptAmountProvenance =
  | SavedReceiptAmountProvenance
  | "docx_attachment"
  | "txt_attachment";
export type ReceiptResolvableSignal =
  | "thread_context"
  | "attachment_ocr"
  | "merchant_peers";
export type ReceiptEnrichmentState = "none" | "resolved" | "unavailable";

export interface ReceiptListItem {
  id: number;
  /** Stable owner/account-bound event identity, never authorization. */
  event_id?: string;
  /** Encrypted normalized grouping feature, never source prose. */
  grouping_detail_ref?: string;
  durable_source_ref?: string;
  amount_decimal?: string | null;
  line_items?: ReceiptLineItem[];
  extraction_tier?: ReceiptExtractionTier | null;
  amount_provenance?: ReceiptAmountProvenance | null;
  resolvable_signals?: ReceiptResolvableSignal[];
  enrichment_state?: ReceiptEnrichmentState | null;
  /** Stable, account-bound identity used for backend detail selection. */
  source_id?: string;
  receipt_key?: string;
  owner_settlement?: OwnerSettlement | null;
  invoice_pdf_count?: number;
  source_kind?: "gmail_live" | "gmail_device" | "legacy_read_only";
  sender_domain?: string | null;
  gmail_message_id: string;
  gmail_thread_id?: string | null;
  gmail_internal_date?: string | null;
  subject?: string | null;
  snippet?: string | null;
  from_name?: string | null;
  from_email?: string | null;
  merchant_name?: string | null;
  status?: ReceiptLifecycleStatus | null;
  recurrence?: ReceiptRecurrence;
  attention_state?: ReceiptAttentionState;
  attention_reason?: ReceiptAttentionReason | null;
  attention_is_prediction?: boolean;
  attention_date?: string | null;
  identifier_kind?: "order" | "invoice" | "receipt" | "pnr" | null;
  identifier_value?: string | null;
  short_detail?: string | null;
  cleaned_preview?: string | null;
  transaction_date?: string | null;
  document_kind?: "invoice" | "receipt" | "payment_confirmation" | "order_confirmation" | "booking" | "fulfillment" | null;
  identifiers?: Array<{ kind: "order" | "invoice" | "receipt" | "pnr" | "payment"; value: string }>;
  /** Validated passages from the scan's single extraction, reused by detail. */
  source_evidence?: GmailReceiptSourceEvidence[];
  category?: ReceiptCategory | null;
  icon_hint?: ReceiptIconHint | null;
  category_confidence?: number | null;
  merchant_domain?: string | null;
  order_id?: string | null;
  currency?: string | null;
  amount?: number | null;
  receipt_date?: string | null;
  preview?: string | null;
  classification_confidence?: number | null;
  classification_source?: "agent" | "deterministic" | "llm";
  event_type?:
    "purchase" | "fulfillment" | "refund" | "cancellation" | "unknown";
  created_at?: string;
  updated_at?: string;
}

export type ReceiptCategory = string;

export type ReceiptLifecycleStatus =
  | "paid"
  | "overdue"
  | "refunded"
  | "cancelled"
  | "trial"
  | "delivered"
  | "payment_failed"
  | "suspended"
  | "renewal_due";

export type ReceiptRecurrence = "recurring" | "one_time" | "unknown";
export type ReceiptAttentionState =
  | "none"
  | "needs_attention"
  | "coming_up"
  | "needs_review";
export type ReceiptAttentionReason =
  | "overdue"
  | "payment_failed"
  | "suspended"
  | "renewal_due"
  | "low_confidence";

export interface ReceiptListResponse {
  items: ReceiptListItem[];
  page: number;
  per_page: number;
  total: number;
  has_more: boolean;
  provenance?: { source: "legacy_server_read_only"; account_binding: "unknown" };
}

export interface GmailLiveReceiptItem extends ReceiptListItem {
  source_id: string;
  receipt_key: string;
  source_kind: "gmail_live";
  gmail_thread_id: string | null;
  merchant_name: string | null;
  merchant_domain: string | null;
  sender_domain: string | null;
  from_name: string | null;
  from_email: string | null;
  order_id: string | null;
  amount: number | null;
  currency: string | null;
  receipt_date: string | null;
  gmail_internal_date: string | null;
  subject: string | null;
  preview: string | null;
  snippet: string | null;
  classification_confidence: number;
  classification_source: "agent";
  event_type:
    "purchase" | "fulfillment" | "refund" | "cancellation" | "unknown";
}

export interface GmailLiveReceiptScanCoverage {
  source: "gmail_live";
  listed_count: number;
  candidate_count: number;
  matched_count: number;
  pages_scanned: number;
  max_messages: number;
  max_pages: number;
  reached_limit: boolean;
  window_start?: string | null;
  window_end?: string | null;
  query_scope: "receipt_signals_all_mail_except_spam_trash";
  rejection_counts: {
    missing_receipt_signal: number;
    extractor_not_receipt: number;
  };
  evidence_counts: {
    gmail_category: number;
    subject_signal: number;
    body_signal: number;
    verified_merchant: number;
    order_candidate: number;
    total_candidate: number;
  };
}

export interface GmailLiveReceiptScanResponse {
  sync_mode?: "bootstrap" | "delta";
  checkpoint?: string | null;
  unavailable_events?: string[];
  next_cursor?: string | null;
  items: GmailLiveReceiptItem[];
  page: number;
  per_page: number;
  returned_count: number;
  has_more: boolean;
  coverage: GmailLiveReceiptScanCoverage;
}

export interface GmailReceiptEmailExcerpt {
  kind: "email_excerpt";
  label: "Email preview";
  text: string;
  truncated: boolean;
}

export interface GmailReceiptSourceEvidence {
  kind:
    | "merchant"
    | "category"
    | "amount"
    | "document"
    | "status"
    | "recurrence"
    | "attention";
  text: string;
}

export interface GmailLiveReceiptDetailResponse {
  invoice_pdf?: { index: number; base64: string };
  item: GmailLiveReceiptItem;
  email_excerpt: GmailReceiptEmailExcerpt | null;
  source_evidence: GmailReceiptSourceEvidence[];
}

export interface ReceiptResolveResponse {
  status: "resolved" | "unchanged" | "unavailable";
  item: GmailLiveReceiptItem | null;
  tools_used?: string[];
  reason_code?: string;
}

export interface ReceiptSyncHint {
  pending_count: number;
  latest_history_id: string | null;
  watch_active: boolean;
  watch_expires_ms: number | null;
  recovery_required: boolean;
  watch_scope?: "all_mail" | "inbox";
}

export type GmailNudgeType = "needs_reply" | "upcoming_meeting";

export interface GmailNudge {
  type: GmailNudgeType;
  thread_id: string;
  message_id: string;
  title: string;
  sender: string;
  sender_email: string;
  received_at: string | null;
  /** Meeting start time for upcoming_meeting nudges; null otherwise. */
  starts_at?: string | null;
  /** Conferencing "join" link for upcoming_meeting nudges; null when unavailable. */
  meeting_url?: string | null;
}

export interface GmailNudgesResponse {
  user_id: string;
  account_email: string | null;
  nudges: GmailNudge[];
}

interface ErrorEnvelope {
  detail?:
    | string
    | {
        message?: string;
        code?: string;
        retryable?: boolean;
      };
  message?: string;
  error?: string;
}

export class GmailReceiptRequestError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly retryable: boolean;

  constructor(message: string, status: number, code: string | null, retryable?: boolean) {
    super(message);
    this.name = "GmailReceiptRequestError";
    this.status = status;
    this.code = code;
    this.retryable = retryable ?? (code === "GMAIL_RECEIPT_SCAN_IN_PROGRESS" ||
      RETRYABLE_RECEIPT_SCAN_CODES.has(String(code)));
  }
}

export function isReceiptScanInProgressError(
  error: unknown,
): error is GmailReceiptRequestError {
  return (
    error instanceof GmailReceiptRequestError &&
    error.retryable &&
    error.status === 409 &&
    error.code === "GMAIL_RECEIPT_SCAN_IN_PROGRESS"
  );
}

export function isReceiptScanContinuationExpiredError(error: unknown): error is GmailReceiptRequestError {
  return error instanceof GmailReceiptRequestError && error.code === "GMAIL_RECEIPT_CURSOR_EXPIRED";
}

// A page that failed for one of these reasons can be read again with the same
// signed cursor; every value is still fully validated. Authority, vault,
// connection-required and continuation errors are never retried here.
const RETRYABLE_RECEIPT_SCAN_CODES = new Set([
  "GMAIL_CONNECTION_CHANGED",
  "GMAIL_PROVIDER_UNAVAILABLE",
  "GMAIL_RECEIPT_SCAN_TIMEOUT",
  "GMAIL_RECEIPT_EXTRACTION_TIMEOUT",
  "GMAIL_RECEIPT_EXTRACTION_UNAVAILABLE",
]);

export function isRetryableReceiptScanPageError(
  error: unknown,
): error is GmailReceiptRequestError {
  return (
    error instanceof GmailReceiptRequestError &&
    error.retryable &&
    RETRYABLE_RECEIPT_SCAN_CODES.has(String(error.code))
  );
}

// The saved Mail login was rejected (revoked, expired or removed), or reading
// was never granted. Reading again can never succeed, so these are never
// retried: the owner has to reconnect Mail first.
const RECONNECT_RECEIPT_SCAN_CODES = new Set([
  "GMAIL_REAUTH_REQUIRED",
  "GMAIL_NOT_CONNECTED",
  "GMAIL_READ_PERMISSION_REQUIRED",
]);

export function isReceiptConnectionLostError(
  error: unknown,
): error is GmailReceiptRequestError {
  return (
    error instanceof GmailReceiptRequestError &&
    RECONNECT_RECEIPT_SCAN_CODES.has(String(error.code))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIntegerInRange(
  value: unknown,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= maximum
  );
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function invalidLiveReceiptResponse(): GmailReceiptRequestError {
  return new GmailReceiptRequestError(
    "Mail receipt scan returned an invalid response.",
    500,
    "GMAIL_RECEIPT_INVALID_RESPONSE",
    false,
  );
}

function isSourceEvidenceList(value: unknown): value is GmailReceiptSourceEvidence[] {
  return (
    Array.isArray(value) &&
    value.length <= 8 &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        [
          "merchant",
          "category",
          "amount",
          "document",
          "status",
          "recurrence",
          "attention",
        ].includes(String(entry.kind)) &&
        typeof entry.text === "string" &&
        entry.text.trim().length >= 3 &&
        entry.text.length <= 240 &&
        !/https?:\/\/|www\.|mailto:/i.test(entry.text),
    )
  );
}

const EXTRACTION_TIERS = new Set(["tier0_structured", "tier1_adk_fast", "tier2_adk_deep"]);
const AMOUNT_PROVENANCES = new Set([
  "structured_jsonld",
  "pdf_attachment",
  "email_body",
  "subject",
  "thread",
  "attachment_ocr",
]);
const RESOLVABLE_SIGNALS = new Set([
  "thread_context",
  "attachment_ocr",
  "merchant_peers",
]);
const ENRICHMENT_STATES = new Set(["none", "resolved", "unavailable"]);

function isResolvableSignalList(value: unknown): value is ReceiptResolvableSignal[] {
  return (
    Array.isArray(value) &&
    value.length <= 3 &&
    value.every((entry) => typeof entry === "string" && RESOLVABLE_SIGNALS.has(entry))
  );
}

function isReceiptLineItemList(value: unknown): value is ReceiptLineItem[] {
  return (
    Array.isArray(value) &&
    value.length <= 25 &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.description === "string" &&
        entry.description.trim().length >= 1 &&
        entry.description.length <= 120 &&
        !/[\r\n\x00-\x1f]|https?:\/\/|www\.|mailto:|@/i.test(entry.description) &&
        (entry.quantity == null ||
          (typeof entry.quantity === "number" &&
            Number.isFinite(entry.quantity) &&
            entry.quantity > 0 &&
            entry.quantity <= 10_000)) &&
        (entry.amount_decimal == null ||
          (typeof entry.amount_decimal === "string" &&
            DECIMAL_AMOUNT_PATTERN.test(entry.amount_decimal))),
    )
  );
}

function parseLiveReceiptItem(value: unknown): GmailLiveReceiptItem {
  if (!isRecord(value)) throw invalidLiveReceiptResponse();
  if (
    (value.event_id != null &&
      (typeof value.event_id !== "string" || !/^[a-f0-9]{64}$/.test(value.event_id))) ||
    (value.durable_source_ref != null &&
      (typeof value.durable_source_ref !== "string" ||
        !/^grs1_[A-Za-z0-9_-]{39,310}$/.test(value.durable_source_ref))) ||
    (value.amount_decimal != null &&
      (typeof value.amount_decimal !== "string" ||
        !DECIMAL_AMOUNT_PATTERN.test(value.amount_decimal))) ||
    (value.line_items != null && !isReceiptLineItemList(value.line_items)) ||
    (value.extraction_tier != null &&
      (typeof value.extraction_tier !== "string" ||
        !EXTRACTION_TIERS.has(value.extraction_tier))) ||
    (value.amount_provenance != null &&
      (typeof value.amount_provenance !== "string" ||
        !AMOUNT_PROVENANCES.has(value.amount_provenance))) ||
    (value.resolvable_signals != null && !isResolvableSignalList(value.resolvable_signals)) ||
    (value.enrichment_state != null &&
      (typeof value.enrichment_state !== "string" ||
        !ENRICHMENT_STATES.has(value.enrichment_state)))
  ) {
    throw invalidLiveReceiptResponse();
  }
  if (value.source_evidence != null && !isSourceEvidenceList(value.source_evidence)) {
    throw invalidLiveReceiptResponse();
  }
  if (
    (value.document_kind != null && !["invoice", "receipt", "payment_confirmation", "order_confirmation", "booking", "fulfillment"].includes(String(value.document_kind))) ||
    (value.identifiers != null && (!Array.isArray(value.identifiers) || value.identifiers.length > 9 || value.identifiers.some(
      (item: unknown) => !isRecord(item) || !["order", "invoice", "receipt", "pnr", "payment"].includes(String(item.kind)) || typeof item.value !== "string" || !item.value.trim() || item.value.length > 100,
    )))
  ) throw invalidLiveReceiptResponse();
  if (
    (value.status != null && !["paid", "overdue", "refunded", "cancelled", "trial", "delivered", "payment_failed", "suspended", "renewal_due"].includes(String(value.status))) ||
    (value.recurrence != null && !["recurring", "one_time", "unknown"].includes(String(value.recurrence))) ||
    (value.attention_state != null && !["none", "needs_attention", "coming_up", "needs_review"].includes(String(value.attention_state))) ||
    (value.attention_reason != null && !["overdue", "payment_failed", "suspended", "renewal_due", "low_confidence"].includes(String(value.attention_reason))) ||
    (value.attention_is_prediction != null && typeof value.attention_is_prediction !== "boolean") ||
    (value.identifier_kind != null && !["order", "invoice", "receipt", "pnr"].includes(String(value.identifier_kind))) ||
    ["identifier_value", "short_detail", "cleaned_preview", "transaction_date", "attention_date"].some(
      (key) => value[key] != null && typeof value[key] !== "string",
    )
  ) throw invalidLiveReceiptResponse();
  const amount = value.amount;
  const confidence = value.classification_confidence;
  const eventType = value.event_type;
  if (
    value.category != null &&
    (!isValidDynamicCategory(value.category) ||
      typeof value.category_confidence !== "number" ||
      !Number.isFinite(value.category_confidence) ||
      value.category_confidence < 0.70 ||
      value.category_confidence > 1)
  )
    throw invalidLiveReceiptResponse();
  if (value.icon_hint != null && !isReceiptIconHint(value.icon_hint)) {
    throw invalidLiveReceiptResponse();
  }
  if (
    !isIntegerInRange(value.id, Number.MIN_SAFE_INTEGER) ||
    typeof value.source_id !== "string" ||
    value.source_id.trim().length === 0 ||
    value.source_id.length > 340 ||
    value.receipt_key !== value.source_id ||
    value.source_kind !== "gmail_live" ||
    (value.owner_settlement != null &&
      (!OWNER_SETTLEMENTS.includes(value.owner_settlement as OwnerSettlement) ||
       (value.owner_settlement !== value.status && value.owner_settlement !== `${value.status}_unpriced`))) ||
    "invoice_pdf" in value ||
    (value.invoice_pdf_count !== undefined && !isIntegerInRange(value.invoice_pdf_count, 0, 2)) ||
    typeof value.gmail_message_id !== "string" ||
    value.gmail_message_id.trim().length === 0 ||
    !isNullableString(value.gmail_thread_id) ||
    !isNullableString(value.merchant_name) ||
    !isNullableString(value.merchant_domain) ||
    !isNullableString(value.sender_domain) ||
    !isNullableString(value.from_name) ||
    !isNullableString(value.from_email) ||
    !isNullableString(value.order_id) ||
    !isNullableString(value.currency) ||
    (value.currency !== null &&
      !isValidIso4217Currency(value.currency, { allowAmbiguousDollar: true })) ||
    !isNullableString(value.receipt_date) ||
    !isNullableString(value.gmail_internal_date) ||
    !isNullableString(value.subject) ||
    !isNullableString(value.preview) ||
    !isNullableString(value.snippet) ||
    (amount !== null &&
      (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0)) ||
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 1 ||
    value.classification_source !== "agent" ||
    !["purchase", "fulfillment", "refund", "cancellation", "unknown"].includes(
      String(eventType),
    )
  ) {
    throw invalidLiveReceiptResponse();
  }
  // The wire keeps the legacy enum closed for older clients. Normalize once
  // so scan, detail and resolution use the same source and settlement checks.
  const { amount_document_format: format, ...item } = value;
  if (format != null) {
    if ((format !== "docx" && format !== "txt") || item.amount_provenance != null) {
      throw invalidLiveReceiptResponse();
    }
    item.amount_provenance = `${format}_attachment`;
  }
  return item as unknown as GmailLiveReceiptItem;
}

function parseLiveReceiptScanResponse(
  payload: unknown,
  expected: { page: number; perPage: number },
): GmailLiveReceiptScanResponse {
  if (!isRecord(payload) || !Array.isArray(payload.items)) {
    throw invalidLiveReceiptResponse();
  }
  // Rolling-deploy skew safety: accept a narrower server page cap (e.g. older
  // pods capped at 6 when the client requests 18) without allowing widening.
  if (!isIntegerInRange(payload.per_page, 1, Math.min(expected.perPage, MAX_LIVE_RECEIPTS_PER_PAGE))) {
    throw invalidLiveReceiptResponse();
  }
  const effectivePerPage = payload.per_page as number;
  if ((payload.checkpoint != null && (typeof payload.checkpoint !== "string" || !/^grc1_[A-Za-z0-9_-]{39,8100}$/.test(payload.checkpoint))) ||
      (payload.sync_mode != null && !["bootstrap", "delta"].includes(String(payload.sync_mode))) ||
      (payload.unavailable_events != null && (!Array.isArray(payload.unavailable_events) || payload.unavailable_events.length > effectivePerPage || !payload.unavailable_events.every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))))) throw invalidLiveReceiptResponse();
  const rollover = ["bootstrap", "delta"].includes(String(payload.sync_mode)) && payload.page === 50 &&
    payload.has_more === true && typeof payload.next_cursor === "string" && payload.next_cursor.length > 0 && payload.checkpoint == null;
  const items = payload.items.map(parseLiveReceiptItem);
  const coverage = payload.coverage;
  const rejectionCounts = isRecord(coverage) ? coverage.rejection_counts : null;
  const evidenceCounts = isRecord(coverage) ? coverage.evidence_counts : null;
  if (
    payload.page !== expected.page ||
    payload.returned_count !== items.length ||
    items.length > effectivePerPage ||
    typeof payload.has_more !== "boolean" ||
    !isRecord(coverage) ||
    coverage.source !== "gmail_live" ||
    !isIntegerInRange(coverage.listed_count, 0, effectivePerPage) ||
    !isIntegerInRange(
      coverage.candidate_count,
      0,
      effectivePerPage,
    ) ||
    !isIntegerInRange(coverage.matched_count, 0, effectivePerPage) ||
    !isIntegerInRange(coverage.pages_scanned, 1, expected.page) ||
    !isIntegerInRange(coverage.max_messages, 1, effectivePerPage) ||
    coverage.max_messages !== effectivePerPage ||
    !isIntegerInRange(coverage.max_pages, 1, 50) ||
    (coverage.max_pages === 50 && payload.has_more && !payload.next_cursor) ||
    (payload.next_cursor != null && (typeof payload.next_cursor !== "string" || payload.next_cursor.length > 8192)) ||
    typeof coverage.reached_limit !== "boolean" ||
    (coverage.reached_limit &&
      (expected.page !== coverage.max_pages || (payload.has_more && !rollover))) ||
    (expected.page === coverage.max_pages && payload.has_more && !rollover) ||
    coverage.query_scope !== "receipt_signals_all_mail_except_spam_trash" ||
    coverage.matched_count !== items.length ||
    !isRecord(rejectionCounts) ||
    !isIntegerInRange(
      rejectionCounts.missing_receipt_signal,
      0,
      effectivePerPage,
    ) ||
    !isIntegerInRange(
      rejectionCounts.extractor_not_receipt,
      0,
      effectivePerPage,
    ) ||
    rejectionCounts.missing_receipt_signal +
      rejectionCounts.extractor_not_receipt +
      coverage.matched_count !==
      coverage.candidate_count ||
    !isRecord(evidenceCounts) ||
    ![
      evidenceCounts.gmail_category,
      evidenceCounts.subject_signal,
      evidenceCounts.body_signal,
      evidenceCounts.verified_merchant,
      evidenceCounts.order_candidate,
      evidenceCounts.total_candidate,
    ].every((value) =>
      isIntegerInRange(value, 0, coverage.candidate_count as number),
    )
  ) {
    throw invalidLiveReceiptResponse();
  }
  return {
    items,
    sync_mode: payload.sync_mode as "bootstrap" | "delta" | undefined,
    checkpoint: (payload.checkpoint ?? null) as string | null,
    unavailable_events: (payload.unavailable_events ?? []) as string[],
    page: expected.page,
    per_page: effectivePerPage,
    returned_count: items.length,
    has_more: payload.has_more,
    coverage: coverage as unknown as GmailLiveReceiptScanCoverage,
    next_cursor: typeof payload.next_cursor === "string" ? payload.next_cursor : null,
  };
}

async function extractLiveReceiptError(
  response: Response,
  fallback: string,
): Promise<GmailReceiptRequestError> {
  const raw = await response.text().catch(() => "");
  let message = fallback;
  let code: string | null = null;
  let retryable: boolean | undefined;
  try {
    const payload = (raw ? JSON.parse(raw) : null) as ErrorEnvelope | null;
    const detail =
      payload?.detail &&
      typeof payload.detail === "object" &&
      !Array.isArray(payload.detail)
        ? payload.detail
        : null;
    message = String(
      (typeof detail?.message === "string" ? detail.message : null) ||
        (typeof payload?.detail === "string" ? payload.detail : null) ||
        (typeof payload?.message === "string" ? payload.message : null) ||
        (typeof payload?.error === "string" ? payload.error : null) ||
        fallback,
    ).trim();
    code =
      typeof detail?.code === "string" && detail.code.length <= 100
        ? detail.code
        : null;
    retryable = typeof detail?.retryable === "boolean" ? detail.retryable : undefined;
  } catch {
    message = raw.trim() || fallback;
  }
  return new GmailReceiptRequestError(message, response.status, code, retryable);
}

function parseLiveReceiptDetailResponse(
  payload: unknown,
  expectedSourceId: string,
  invoiceIndex?: number,
): GmailLiveReceiptDetailResponse {
  if (!isRecord(payload)) throw invalidLiveReceiptResponse();
  const item = parseLiveReceiptItem(payload.item);
  if (item.source_id !== expectedSourceId) throw invalidLiveReceiptResponse();
  const invoice = payload.invoice_pdf;
  let attachment: GmailLiveReceiptDetailResponse["invoice_pdf"];
  if (invoice != null) {
    if (
      !isRecord(invoice) || invoiceIndex === undefined || invoice.index !== invoiceIndex ||
      invoiceIndex >= (item.invoice_pdf_count ?? 0) ||
      typeof invoice.base64 !== "string" || invoice.base64.length > 2_796_204 ||
      invoice.base64.length % 4 !== 0 || (invoice.base64.length === 2_796_204 && !invoice.base64.endsWith("=")) ||
      !invoice.base64.startsWith("JVBERi0") || !/^[A-Za-z0-9+/]+={0,2}$/.test(invoice.base64)
    ) throw invalidLiveReceiptResponse();
    attachment = { index: invoiceIndex, base64: invoice.base64 };
  }
  const sourceEvidence = payload.source_evidence ?? [];
  if (!isSourceEvidenceList(sourceEvidence)) {
    throw invalidLiveReceiptResponse();
  }
  const excerpt = payload.email_excerpt;
  if (excerpt === null) {
    return {
      item,
      ...(attachment ? { invoice_pdf: attachment } : {}),
      email_excerpt: null,
      source_evidence: sourceEvidence,
    };
  }
  if (
    !isRecord(excerpt) ||
    excerpt.kind !== "email_excerpt" ||
    excerpt.label !== "Email preview" ||
    typeof excerpt.text !== "string" ||
    excerpt.text.length === 0 ||
    typeof excerpt.truncated !== "boolean"
  ) {
    throw invalidLiveReceiptResponse();
  }
  return {
    item,
    ...(attachment ? { invoice_pdf: attachment } : {}),
    email_excerpt: excerpt as unknown as GmailReceiptEmailExcerpt,
    source_evidence: sourceEvidence,
  };
}

function parseReceiptResolveResponse(payload: unknown): ReceiptResolveResponse {
  if (!isRecord(payload)) throw invalidLiveReceiptResponse();
  if (
    payload.status !== "resolved" &&
    payload.status !== "unchanged" &&
    payload.status !== "unavailable"
  ) {
    throw invalidLiveReceiptResponse();
  }
  const item =
    payload.item === null || payload.item === undefined
      ? null
      : parseLiveReceiptItem(payload.item);
  if (payload.status === "resolved" && !item) {
    throw invalidLiveReceiptResponse();
  }
  if (
    payload.tools_used != null &&
    (!Array.isArray(payload.tools_used) ||
      payload.tools_used.length > 10 ||
      payload.tools_used.some(
        (entry) => typeof entry !== "string" || entry.trim().length === 0 || entry.length > 64,
      ))
  ) {
    throw invalidLiveReceiptResponse();
  }
  if (
    payload.reason_code != null &&
    (typeof payload.reason_code !== "string" || payload.reason_code.length > 100)
  ) {
    throw invalidLiveReceiptResponse();
  }
  return {
    status: payload.status,
    item,
    ...(payload.tools_used ? { tools_used: payload.tools_used as string[] } : {}),
    ...(typeof payload.reason_code === "string" ? { reason_code: payload.reason_code } : {}),
  };
}

function parseReceiptSyncHint(payload: unknown): ReceiptSyncHint | null {
  if (!isRecord(payload)) return null;
  if (
    !isIntegerInRange(payload.pending_count, 0) ||
    (payload.latest_history_id !== undefined && !isNullableString(payload.latest_history_id)) ||
    typeof payload.watch_active !== "boolean" ||
    (payload.watch_expires_ms !== undefined &&
      payload.watch_expires_ms !== null &&
      (typeof payload.watch_expires_ms !== "number" || !Number.isFinite(payload.watch_expires_ms))) ||
    typeof payload.recovery_required !== "boolean" ||
    (payload.watch_scope != null &&
      payload.watch_scope !== "all_mail" &&
      payload.watch_scope !== "inbox")
  ) {
    return null;
  }
  return {
    pending_count: payload.pending_count,
    latest_history_id: (payload.latest_history_id ?? null) as string | null,
    watch_active: payload.watch_active,
    watch_expires_ms: (payload.watch_expires_ms ?? null) as number | null,
    recovery_required: payload.recovery_required,
    ...(payload.watch_scope ? { watch_scope: payload.watch_scope } : {}),
  };
}

async function parseNativeConnectStartResponse(
  response: Response,
): Promise<GmailNativeConnectStartResponse> {
  return parseGmailNativeConnectStartPayload(await response.json());
}

async function parseConnectStartResponse(
  response: Response,
): Promise<GmailConnectStartResponse> {
  return parseGmailConnectStartPayload(await response.json());
}

async function parseConnectionStatus(
  response: Response,
): Promise<GmailConnectionStatus> {
  const payload: unknown = await response.json();
  if (
    !isRecord(payload) ||
    typeof payload.configured !== "boolean" ||
    payload.connected !== true ||
    payload.status !== "connected"
  ) {
    throw new Error("Mail OAuth completion returned an invalid response.");
  }
  return payload as unknown as GmailConnectionStatus;
}

async function extractError(
  response: Response,
  fallback: string,
): Promise<string> {
  const raw = await response.text().catch(() => "");
  try {
    const payload = (raw ? JSON.parse(raw) : null) as ErrorEnvelope | null;
    const detailObj =
      payload?.detail &&
      typeof payload.detail === "object" &&
      !Array.isArray(payload.detail)
        ? payload.detail
        : null;
    const message =
      (typeof detailObj?.message === "string" ? detailObj.message : null) ||
      (typeof payload?.detail === "string" ? payload.detail : null) ||
      (typeof payload?.message === "string" ? payload.message : null) ||
      (typeof payload?.error === "string" ? payload.error : null);
    return (message || fallback).trim();
  } catch {
    return raw.trim() || fallback;
  }
}

function buildSealedHeaders(
  idToken: string,
  vaultOwnerToken: string,
): HeadersInit {
  return {
    Authorization: `Bearer ${idToken}`,
    "X-Hushh-Consent": `Bearer ${vaultOwnerToken}`,
  };
}

export type PrivateReceiptMailbox = { accountId: string; credentialId: string };

async function privateReceiptRead(mailbox: PrivateReceiptMailbox, owner: string, operation: "scan" | "detail" | "notice" | "notice-source" | "resolve",
  body: object, signal?: AbortSignal) {
  const { snapshotValidatedAuthSessionPrincipal } = await import("@/lib/auth/session-owner");
  const current = () => snapshotValidatedAuthSessionPrincipal()?.ownerId === owner && !signal?.aborted;
  if (!current()) throw new Error("Mail session changed.");
  const response = await ApiService.ownerPodRequest(`connectors/gmail/accounts/${mailbox.accountId}/receipts/${operation}`, {
    method: "POST", cache: "no-store", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, credential_id: mailbox.credentialId }),
  }, false, undefined, undefined, current);
  if (!response.ok) {
    const error = await extractLiveReceiptError(response, "Your private agent could not read the selected mailbox.");
    if (current() && (error.code === "GMAIL_CONNECTION_CHANGED" || isReceiptConnectionLostError(error))) notifyMailGrantsChanged("recheck");
    throw error;
  }
  const result: unknown = await response.json();
  if (!current()) throw new Error("Mail session changed.");
  return result;
}

export class GmailReceiptsService {
  /**
   * Ask One what the saved receipts and the providers' other mail call for. Read-only: the answer is findings
   * the server has already checked against the emails; nothing is cancelled, paid, sent or stored there.
   */
  static async checkReceiptNotice(params: {
    idToken: string;
    vaultOwnerToken: string;
    userId: string;
    accountId?: string;
    privateMailbox?: PrivateReceiptMailbox;
    accountKey: string;
    receiptKeys: string[];
    prior: Array<{ id: string; kind: string; provider: string; headline: string }>;
    signal?: AbortSignal;
  }): Promise<NoticeCheck> {
    if (params.privateMailbox) return parseNoticeResponse(await privateReceiptRead(params.privateMailbox, params.userId, "notice", { receipt_keys: params.receiptKeys.slice(0,40), prior: params.prior.slice(0,12) }, params.signal), params.accountKey);
    if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Mail receipt insights');
    const response = await ApiService.apiFetch(GMAIL_RECEIPTS_API_TEMPLATES.receiptNotice, {
      method: "POST",
      cache: "no-store",
      signal: params.signal,
      headers: { ...buildSealedHeaders(params.idToken, params.vaultOwnerToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        user_id: params.userId,
        ...(params.accountId ? { account_id: params.accountId } : {}),
        account_key: params.accountKey,
        receipt_keys: params.receiptKeys.slice(0, 40),
        prior: params.prior.slice(0, 12),
      }),
    });
    if (!response.ok) throw await extractLiveReceiptError(response, "One couldn't check your receipts.");
    const payload: unknown = await response.json().catch(() => { throw invalidLiveReceiptResponse(); });
    try {
      return parseNoticeResponse(payload, params.accountKey);
    } catch {
      throw invalidLiveReceiptResponse();
    }
  }

  /** The one email behind a finding, read fresh from the owner's own mailbox. */
  static async openNoticeSource(params: {
    idToken: string;
    vaultOwnerToken: string;
    userId: string;
    accountId?: string;
    privateMailbox?: PrivateReceiptMailbox;
    accountKey: string;
    openKey: string;
    signal?: AbortSignal;
  }): Promise<NoticeSource> {
    if (params.privateMailbox) return parseNoticeSource(await privateReceiptRead(params.privateMailbox, params.userId, "notice-source", { source_id: params.openKey }, params.signal));
    if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Mail receipt insights');
    const response = await ApiService.apiFetch(GMAIL_RECEIPTS_API_TEMPLATES.receiptNoticeSource, {
      method: "POST",
      cache: "no-store",
      signal: params.signal,
      headers: { ...buildSealedHeaders(params.idToken, params.vaultOwnerToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        user_id: params.userId,
        ...(params.accountId ? { account_id: params.accountId } : {}),
        account_key: params.accountKey,
        open_key: params.openKey,
      }),
    });
    if (!response.ok) throw await extractLiveReceiptError(response, "That email isn't available.");
    const payload: unknown = await response.json().catch(() => { throw invalidLiveReceiptResponse(); });
    try {
      return parseNoticeSource(payload);
    } catch {
      throw invalidLiveReceiptResponse();
    }
  }

  static async getStatus(params: {
    idToken: string;
    userId: string;
    /** Bypass the short-TTL cache when the caller needs guaranteed-fresh data. */
    force?: boolean;
  }): Promise<GmailConnectionStatus> {
    const privateGmailStatus = async (): Promise<GmailConnectionStatus> => {
      const value = await privateGoogleStatus('gmail');
      const manage = value.capabilities.manage;
      const connected = value.status === 'connected' && value.capabilities.read;
      return {
        configured: true,
        connected,
        status: connected ? 'connected' : 'disconnected',
        connection_state: value.status === 'needs_reauth' || (value.status === 'connected' && !connected) ? 'needs_reauth' : connected ? 'connected' : 'not_connected',
        needs_reauth: value.status === 'needs_reauth' || (value.status === 'connected' && !connected),
        scope_csv: '',
        compose_permission_granted: manage,
        modify_permission_granted: manage,
        send_permission_granted: manage,
        last_sync_status: 'idle',
        auto_sync_enabled: false,
        revoked: false,
        receipt_sync_available: false,
        receipt_history_available: false,
        receipt_storage_message: 'Receipt sync is not available for your private agent yet.',
      };
    };
    if (await ownerUsesPrivateConnectorCustody(params.userId)) {
      const own = await privateGmailStatus();
      return hasPrivateConnectorCustody(params.userId)
        ? { ...own, private_agent_required: true }
        : own;
    }
    const cache = CacheService.getInstance();
    const cacheKey = gmailStatusCacheKey(params.userId);
    const cacheGeneration = gmailStatusCacheGenerations.get(cacheKey) || 0;
    if (!params.force) {
      const cached = cache.get<GmailConnectionStatus>(cacheKey);
      if (cached) return cached;
    }

    const response = await ApiService.apiFetch(
      buildGmailStatusPath(params.userId),
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${params.idToken}`,
        },
      },
    );

    if (!response.ok) {
      throw new Error(
        await extractError(response, "Failed to load Gmail connector status."),
      );
    }

    const status = (await response.json()) as GmailConnectionStatus;
    if (status.private_agent_required === true) {
      rememberPrivateConnectorCustody(params.userId);
      return { ...(await privateGmailStatus()), private_agent_required: true };
    }
    if ((gmailStatusCacheGenerations.get(cacheKey) || 0) === cacheGeneration) {
      cache.set(cacheKey, status, CACHE_TTL.SHORT);
    }
    return status;
  }

  static async startConnect(params: {
    idToken: string;
    userId: string;
    loginHint?: string | null;
    includeGrantedScopes: boolean;
    purpose?: "read" | "send" | "compose" | "modify" | "settings" | "full";
  }): Promise<GmailConnectStartResponse> {
    if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Shared Gmail exchange');
    trackGmailEventForOwner(params.userId, "gmail_connect_started", {
      action: params.includeGrantedScopes ? "incremental" : "full",
      result: "success",
    });

    try {
      const response = await ApiService.apiFetch(
        GMAIL_RECEIPTS_API_TEMPLATES.connectStart,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${params.idToken}`,
          },
          body: JSON.stringify({
            user_id: params.userId,
            login_hint: params.loginHint || null,
            include_granted_scopes: params.includeGrantedScopes,
            purpose: params.purpose || "read",
            redirect_uri: typeof window === "undefined" ? undefined
              : `${window.location.origin}/one/profile/gmail/oauth/return`,
          }),
        },
      );
      if (!response.ok) {
        throw await extractLiveReceiptError(response, "Failed to start Mail OAuth.");
      }
      const payload = await parseConnectStartResponse(response);
      trackGmailEventForOwner(params.userId, "gmail_connect_result", {
        action: "start",
        result: "success",
      });
      return payload;
    } catch (error) {
      trackGmailEventForOwner(params.userId, "gmail_connect_result", {
        action: "start",
        result: "error",
      });
      throw error;
    }
  }

  static async startNativeConnect(params: {
    idToken: string;
    userId: string;
    purpose?: "read" | "send" | "compose";
  }): Promise<GmailNativeConnectStartResponse> {
    if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Shared Gmail exchange');
    trackGmailEventForOwner(params.userId, "gmail_connect_started", {
      action: params.purpose === "send" ? "incremental" : "full",
      result: "success",
    });
    try {
      const response = await ApiService.apiFetch(
        GMAIL_RECEIPTS_API_TEMPLATES.connectNativeStart,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${params.idToken}`,
          },
          body: JSON.stringify({ purpose: params.purpose || "read" }),
        },
      );
      if (!response.ok) {
        throw await extractLiveReceiptError(response, "Failed to start native Mail OAuth.");
      }
      const payload = await parseNativeConnectStartResponse(response);
      trackGmailEventForOwner(params.userId, "gmail_connect_result", {
        action: "start",
        result: "success",
      });
      return payload;
    } catch (error) {
      trackGmailEventForOwner(params.userId, "gmail_connect_result", {
        action: "start",
        result: "error",
      });
      throw error;
    }
  }

  static async completeNativeConnect(params: {
    idToken: string;
    userId: string;
    serverAuthCode: string;
    purpose?: "read" | "send";
  }): Promise<GmailConnectionStatus> {
    if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Shared Gmail exchange');
    try {
      const response = await ApiService.apiFetch(
        GMAIL_RECEIPTS_API_TEMPLATES.connectNativeComplete,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${params.idToken}`,
          },
          body: JSON.stringify({
            user_id: params.userId,
            server_auth_code: params.serverAuthCode,
          }),
        },
      );
      if (!response.ok) {
        throw await extractLiveReceiptError(response, "Failed to complete native Mail OAuth.");
      }
      const status = await parseConnectionStatus(response);
      if (params.purpose === "send" && status.send_permission_granted !== true) {
        throw new Error("Mail authorization did not grant sending permission.");
      }
      trackGmailEventForOwner(params.userId, "gmail_connect_result", {
        action: "complete",
        result: "success",
      });
      return status;
    } catch (error) {
      trackGmailEventForOwner(params.userId, "gmail_connect_result", {
        action: "complete",
        result: "error",
      });
      throw error;
    }
  }

  static recordConsentFailure(error: unknown, userId?: string): void {
    const code =
      error && typeof error === "object" && "code" in error
        ? String(error.code || "").trim().toUpperCase()
        : "";
    const payload = {
      action: "complete",
      result: code === "USER_CANCELLED" ? "expected_error" : "error",
    } as const;
    if (userId) {
      trackGmailEventForOwner(userId, "gmail_connect_result", payload);
    } else {
      trackEvent("gmail_connect_result", payload);
    }
  }

  static recordConnectCompletion(result: "success" | "error"): void {
    trackEvent("gmail_connect_result", {
      action: "complete",
      result,
    });
  }

  static async completeConnect(params: {
    idToken: string;
    userId: string;
    code: string;
    state: string;
  }, options: { recordTelemetry?: boolean } = {}): Promise<GmailConnectionStatus> {
    if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Shared Gmail exchange');
    const recordTelemetry = options.recordTelemetry !== false;
    try {
      const response = await ApiService.apiFetch(
        GMAIL_RECEIPTS_API_TEMPLATES.connectComplete,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${params.idToken}`,
          },
          body: JSON.stringify({
            user_id: params.userId,
            code: params.code,
            state: params.state,
            redirect_uri: typeof window === "undefined" ? undefined
              : `${window.location.origin}/one/profile/gmail/oauth/return`,
          }),
        },
      );
      if (!response.ok) {
        throw await extractLiveReceiptError(response, "Failed to complete Mail OAuth.");
      }
      const status = await parseConnectionStatus(response);
      if (recordTelemetry) {
        trackGmailEventForOwner(params.userId, "gmail_connect_result", {
          action: "complete",
          result: "success",
        });
      }
      return status;
    } catch (error) {
      if (recordTelemetry) {
        trackGmailEventForOwner(params.userId, "gmail_connect_result", {
          action: "complete",
          result: "error",
        });
      }
      throw error;
    }
  }

  static async disconnect(params: {
    idToken: string;
    userId: string;
  }): Promise<GmailConnectionStatus> {
    if (await ownerUsesPrivateConnectorCustody()) {
      await disconnectPrivateGoogle('gmail');
      return this.getStatus({ ...params, force: true });
    }
    const response = await ApiService.apiFetch(
      GMAIL_RECEIPTS_API_TEMPLATES.disconnect,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.idToken}`,
        },
        body: JSON.stringify({ user_id: params.userId }),
      },
    );

    if (!response.ok) {
      trackGmailEventForOwner(params.userId, "gmail_disconnect_result", { result: "error" });
      throw new Error(
        await extractError(response, "Failed to disconnect Gmail."),
      );
    }

    const status = (await response.json()) as GmailConnectionStatus;
    if (status.connected !== false) {
      trackGmailEventForOwner(params.userId, "gmail_disconnect_result", { result: "error" });
      throw new Error("Mail could not be disconnected. Check and retry.");
    }

    // Every disconnect entry point uses this service. Clear both caches only
    // after the backend confirms it removed the connection and receipt rows.
    const cacheKey = gmailStatusCacheKey(params.userId);
    gmailStatusCacheGenerations.set(
      cacheKey,
      (gmailStatusCacheGenerations.get(cacheKey) || 0) + 1,
    );
    CacheService.getInstance().invalidate(cacheKey);
    clearCachedGmailReceipts(params.userId);
    trackGmailEventForOwner(params.userId, "gmail_disconnect_result", { result: "success" });
    return status;
  }

  static async reconcile(params: {
    idToken: string;
    userId: string;
  }): Promise<GmailConnectionStatus> {
    if (await ownerUsesPrivateConnectorCustody()) {
      return this.getStatus({ ...params, force: true });
    }
    const response = await ApiService.apiFetch(
      GMAIL_RECEIPTS_API_TEMPLATES.reconcile,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.idToken}`,
        },
        body: JSON.stringify({ user_id: params.userId }),
      },
    );

    if (!response.ok) {
      throw new Error(
        await extractError(
          response,
          "Failed to refresh Gmail connector status.",
        ),
      );
    }

    const status = (await response.json()) as GmailConnectionStatus;
    CacheService.getInstance().set(
      gmailStatusCacheKey(params.userId),
      status,
      CACHE_TTL.SHORT,
    );
    return status;
  }

  static async syncNow(params: {
    idToken: string;
    userId: string;
  }): Promise<GmailSyncQueueResponse> {
    if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Mail receipt sync');
    trackEvent("gmail_sync_requested", {
      action: "manual",
      result: "success",
    });

    const response = await ApiService.apiFetch(
      GMAIL_RECEIPTS_API_TEMPLATES.sync,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.idToken}`,
        },
        body: JSON.stringify({ user_id: params.userId }),
      },
    );

    if (!response.ok) {
      trackGmailEventForOwner(params.userId, "gmail_sync_result", {
        action: "queue",
        result: "error",
      });
      throw new Error(
        await extractError(response, "Failed to queue Mail receipt sync."),
      );
    }

    const payload = (await response.json()) as GmailSyncQueueResponse;
    trackGmailEventForOwner(params.userId, "gmail_sync_result", {
      action: payload.accepted ? "queue" : "already_running",
      result: payload.accepted ? "success" : "expected_error",
    });
    return payload;
  }

  static async getSyncRun(params: {
    idToken: string;
    userId: string;
    runId: string;
  }): Promise<{ run: GmailSyncRun }> {
    if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Mail receipt sync');
    const query = new URLSearchParams({ user_id: params.userId }).toString();
    const response = await ApiService.apiFetch(
      `${buildGmailSyncRunPath(params.runId)}?${query}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${params.idToken}`,
        },
      },
    );

    if (!response.ok) {
      throw new Error(
        await extractError(response, "Failed to load Mail sync run status."),
      );
    }

    return (await response.json()) as { run: GmailSyncRun };
  }

  static async scanReceipts(params: {
    idToken: string;
    vaultOwnerToken: string;
    userId: string;
    accountId?: string;
    privateMailbox?: PrivateReceiptMailbox;
    page?: number;
    cursor?: string | null;
    checkpoint?: string | null;
    incremental?: boolean;
    accountKey?: string;
    perPage?: number;
    ownerCategoryVocabulary?: readonly string[];
    ownerMerchantOverrides?: ReadonlyArray<{
      merchant: string;
      category: string;
      icon_hint?: ReceiptIconHint;
    }>;
    signal?: AbortSignal;
  }): Promise<GmailLiveReceiptScanResponse> {
    if (!params.privateMailbox && await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Mail receipt sync');
    const page = Math.max(1, Math.min(50, Math.trunc(params.page ?? 1)));
    const perPage = Math.max(
      1,
      Math.min(
        MAX_LIVE_RECEIPTS_PER_PAGE,
        Math.trunc(params.perPage ?? DEFAULT_LIVE_RECEIPTS_PER_PAGE),
      ),
    );
    const ownerHintsPayload = {
      ...(params.ownerCategoryVocabulary?.length
        ? { owner_category_vocabulary: [...params.ownerCategoryVocabulary].slice(0, 40) }
        : {}),
      ...(params.ownerMerchantOverrides?.length
        ? { owner_merchant_overrides: [...params.ownerMerchantOverrides].slice(0, 60) }
        : {}),
    };
    try {
      if (params.privateMailbox) {
        const data = await privateReceiptRead(params.privateMailbox, params.userId, "scan",
          {
            page,
            per_page: perPage,
            incremental: params.incremental ?? false,
            cursor: params.cursor,
            checkpoint: params.checkpoint,
            ...ownerHintsPayload,
          }, params.signal);
        const parsed = parseLiveReceiptScanResponse(data, { page, perPage });
        trackGmailEventForOwner(params.userId, "gmail_receipts_loaded", { result: "success" });
        return parsed;
      }
      const response = await ApiService.apiFetch(
        GMAIL_RECEIPTS_API_TEMPLATES.receiptsScan,
        {
          method: "POST",
          cache: "no-store",
          signal: params.signal,
          headers: {
            ...buildSealedHeaders(params.idToken, params.vaultOwnerToken),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            user_id: params.userId,
            ...(params.accountId ? { account_id: params.accountId } : {}),
            page,
            per_page: perPage,
            ...(params.accountKey ? { account_key: params.accountKey } : {}),
            ...(params.incremental ? { incremental: true } : {}),
            ...(params.checkpoint ? { checkpoint: params.checkpoint } : {}),
            ...(params.cursor ? { cursor: params.cursor } : {}),
            ...ownerHintsPayload,
          }),
        },
      );
      if (!response.ok) {
        throw await extractLiveReceiptError(
          response,
          "Failed to scan Mail for receipts.",
        );
      }
      const payload: unknown = await response.json().catch(() => {
        throw invalidLiveReceiptResponse();
      });
      const parsed = parseLiveReceiptScanResponse(payload, { page, perPage });
      trackGmailEventForOwner(params.userId, "gmail_receipts_loaded", {
        result: "success",
      });
      return parsed;
    } catch (error) {
      trackGmailEventForOwner(params.userId, "gmail_receipts_loaded", {
        result: "error",
      });
      throw error;
    }
  }

  static async getReceiptDetail(params: {
    idToken: string;
    vaultOwnerToken: string;
    userId: string;
    accountId?: string;
    privateMailbox?: PrivateReceiptMailbox;
    sourceId: string;
    invoiceIndex?: number;
    signal?: AbortSignal;
  }): Promise<GmailLiveReceiptDetailResponse> {
    if (params.invoiceIndex !== undefined && !isIntegerInRange(params.invoiceIndex, 0, 1))
      throw invalidLiveReceiptResponse();
    const invoice = params.invoiceIndex === undefined ? {} : { invoice_index: params.invoiceIndex };
    if (params.privateMailbox)
      return parseLiveReceiptDetailResponse(
        await privateReceiptRead(params.privateMailbox, params.userId, "detail", { source_id: params.sourceId, ...invoice }, params.signal),
        params.sourceId, params.invoiceIndex,
      );
    if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Mail receipt details');
    const sourceId = params.sourceId.trim();
    if (!sourceId || sourceId.length > 340) {
      throw new Error("The selected Mail receipt is not available.");
    }
    const response = await ApiService.apiFetch(
      GMAIL_RECEIPTS_API_TEMPLATES.receiptDetail,
      {
        method: "POST",
        cache: "no-store",
        signal: params.signal,
        headers: {
          ...buildSealedHeaders(params.idToken, params.vaultOwnerToken),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          user_id: params.userId,
          ...(params.accountId ? { account_id: params.accountId } : {}),
          source_id: sourceId,
          ...invoice,
        }),
      },
    );
    if (!response.ok) {
      throw new Error(
        await extractError(
          response,
          "Failed to load the selected Mail receipt.",
        ),
      );
    }
    const payload: unknown = await response.json();
    return parseLiveReceiptDetailResponse(payload, sourceId, params.invoiceIndex);
  }

  /**
   * Zero-plaintext doorbell check on the owner's private pod. Returns `null`
   * gracefully on older pods (404) or transient transport failures so scans
   * seamlessly fall back without breaking compatibility.
   */
  static async getReceiptSyncHint(params: {
    privateMailbox: PrivateReceiptMailbox;
    userId?: string;
    signal?: AbortSignal;
  }): Promise<ReceiptSyncHint | null> {
    try {
      const { snapshotValidatedAuthSessionPrincipal } = await import("@/lib/auth/session-owner");
      const principal = snapshotValidatedAuthSessionPrincipal();
      if (!principal || (params.userId && principal.ownerId !== params.userId) || params.signal?.aborted) {
        return null;
      }
      const ownerId = principal.ownerId;
      const current = () =>
        snapshotValidatedAuthSessionPrincipal()?.ownerId === ownerId && !params.signal?.aborted;
      const query = new URLSearchParams({ credential_id: params.privateMailbox.credentialId }).toString();
      const response = await ApiService.ownerPodRequest(
        `connectors/gmail/accounts/${params.privateMailbox.accountId}/receipts/sync-hint?${query}`,
        { method: "GET", cache: "no-store", signal: params.signal },
        false,
        undefined,
        undefined,
        current,
      );
      if (!response.ok || !current()) return null;
      const payload: unknown = await response.json().catch(() => null);
      if (!current()) return null;
      return parseReceiptSyncHint(payload);
    } catch {
      return null;
    }
  }

  /** On-demand Tier-2 deep resolution for a single receipt with resolvable signals. */
  static async resolveReceipt(params: {
    idToken: string;
    vaultOwnerToken: string;
    userId: string;
    accountId?: string;
    privateMailbox?: PrivateReceiptMailbox;
    sourceId: string;
    ownerCategoryVocabulary?: readonly string[];
    ownerMerchantOverrides?: ReadonlyArray<{
      merchant: string;
      category: string;
      icon_hint?: ReceiptIconHint;
    }>;
    signal?: AbortSignal;
  }): Promise<ReceiptResolveResponse> {
    const sourceId = params.sourceId.trim();
    if (!sourceId || sourceId.length > 340) {
      throw new Error("The selected Mail receipt is not available.");
    }
    const owner_category_vocabulary = [...(params.ownerCategoryVocabulary ?? [])].slice(0, 40);
    const owner_merchant_overrides = [...(params.ownerMerchantOverrides ?? [])].slice(0, 60);
    if (params.privateMailbox) {
      const data = await privateReceiptRead(
        params.privateMailbox,
        params.userId,
        "resolve",
        {
          source_id: sourceId,
          owner_category_vocabulary,
          owner_merchant_overrides,
        },
        params.signal,
      );
      return parseReceiptResolveResponse(data);
    }
    if (await ownerUsesPrivateConnectorCustody()) {
      throw new PrivateGoogleUnsupportedError("Mail receipt details");
    }
    const response = await ApiService.apiFetch(GMAIL_RECEIPTS_API_TEMPLATES.receiptResolve, {
      method: "POST",
      cache: "no-store",
      signal: params.signal,
      headers: {
        ...buildSealedHeaders(params.idToken, params.vaultOwnerToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        user_id: params.userId,
        ...(params.accountId ? { account_id: params.accountId } : {}),
        source_id: sourceId,
        owner_category_vocabulary,
        owner_merchant_overrides,
      }),
    });
    if (!response.ok) {
      throw await extractLiveReceiptError(
        response,
        "Couldn't check receipt details right now.",
      );
    }
    const payload: unknown = await response.json().catch(() => {
      throw invalidLiveReceiptResponse();
    });
    return parseReceiptResolveResponse(payload);
  }

  static async listReceipts(params: {
    idToken: string;
    vaultOwnerToken: string;
    userId: string;
    page?: number;
    perPage?: number;
    signal?: AbortSignal;
  }): Promise<ReceiptListResponse> {
    if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('Mail receipt sync');
    const query = new URLSearchParams({
      page: String(params.page ?? 1),
      per_page: String(params.perPage ?? 25),
    }).toString();
    const response = await ApiService.apiFetch(
      `${buildGmailReceiptsPath(params.userId)}?${query}`,
      {
        method: "GET",
        headers: buildSealedHeaders(params.idToken, params.vaultOwnerToken),
        signal: params.signal,
      },
    );

    if (!response.ok) {
      trackGmailEventForOwner(params.userId, "gmail_receipts_loaded", {
        result: "error",
      });
      throw new Error(
        await extractError(response, "Failed to load synced Mail receipts."),
      );
    }

    trackGmailEventForOwner(params.userId, "gmail_receipts_loaded", {
      result: "success",
    });
    return (await response.json()) as ReceiptListResponse;
  }

  /** The existing owner-only archive endpoint; it grants no live account identity. */
  static async getSavedHistory(params: {
    idToken: string; vaultOwnerToken: string; userId: string; page: number; perPage: number; signal: AbortSignal;
  }): Promise<ReceiptListResponse> {
    const page = await this.listReceipts(params);
    if (page.provenance?.source !== "legacy_server_read_only" || page.provenance.account_binding !== "unknown" || Object.keys(page.provenance).length !== 2 ||
        page.page !== params.page || page.per_page !== params.perPage || !Array.isArray(page.items) || page.items.length > params.perPage ||
        !Number.isSafeInteger(page.total) || page.total < page.items.length || typeof page.has_more !== "boolean")
      throw new Error("Saved receipt history could not be verified.");
    return page;
  }

  static async listNudges(params: {
    idToken: string;
    vaultOwnerToken: string;
    userId: string;
    limit?: number;
    isCurrent?: () => boolean;
    signal?: AbortSignal;
  }): Promise<GmailNudgesResponse> {
    if (await ownerUsesPrivateConnectorCustody(params.userId)) {
      const epoch = snapshotVaultSessionEpoch();
      const isCurrent = () => (params.isCurrent?.() ?? true) && isVaultSessionEpochCurrent(epoch);
      try {
        const result = await privateMailTasks({ signal: params.signal, isCurrent });
        const cap = Math.max(0, Math.trunc(params.limit ?? 10));
        return {
          user_id: params.userId,
          account_email: null,
          nudges: result.items.slice(0, cap).map((item): GmailNudge => {
            let sender = "";
            let title = item.title.trim();
            if (title.startsWith("Reply to ")) {
              const rest = title.slice("Reply to ".length);
              const split = rest.indexOf(": ");
              if (split > 0) {
                sender = rest.slice(0, split).trim();
                title = rest.slice(split + 2).trim() || "(no subject)";
              }
            } else if (title.startsWith("Reply: ")) {
              title = title.slice("Reply: ".length).trim() || "(no subject)";
            }
            return {
              type: "needs_reply",
              thread_id: item.key,
              message_id: item.key,
              title: title || "(no subject)",
              sender,
              sender_email: "",
              received_at: null,
            };
          }),
        };
      } catch (error) {
        if (
          error instanceof PrivateMailConnectionRequiredError ||
          (typeof (error as { code?: unknown })?.code === "string" &&
            (error as { code: string }).code === "MAIL_CONNECTION_REQUIRED")
        ) {
          return { user_id: params.userId, account_email: null, nudges: [] };
        }
        throw error;
      }
    }
    const query = new URLSearchParams({
      limit: String(params.limit ?? 10),
    }).toString();
    const response = await ApiService.apiFetch(
      `${buildGmailNudgesPath(params.userId)}?${query}`,
      {
        method: "GET",
        headers: buildSealedHeaders(params.idToken, params.vaultOwnerToken),
      },
    );

    if (!response.ok) {
      throw new Error(
        await extractError(response, "Failed to load Mail nudges."),
      );
    }

    return (await response.json()) as GmailNudgesResponse;
  }
}
