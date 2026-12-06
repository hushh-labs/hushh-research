/** Closed reasons a device receipt read can't answer, mirrored by the hub's receipt_result_contract.py. */
import type { ReceiptAnalysisRequest, ReceiptFunction } from "./receipt-analysis";
import type { GmailConnectionStatus } from "@/lib/services/gmail-receipts-service";

// The hub accepts exactly these sentences, keyed by code. Keep them identical.
export const RECEIPT_UNAVAILABLE_LIMITATIONS = {
  gmail_not_connected: "Gmail isn't connected. Connect Gmail so One can read your receipts.",
  receipts_not_synced: "Receipts haven't synced to this device yet. Open Mail receipts to sync, then ask again.",
  receipt_snapshot_unavailable: "The owner receipt snapshot could not be read. Sync Mail Receipts and ask again.",
} as const;
export type ReceiptUnavailableCode = keyof typeof RECEIPT_UNAVAILABLE_LIMITATIONS;
/**
 * What the chat shows under the answer: Connect Gmail, a receipt sync this turn
 * started (`syncing`, then `synced` only once one finished and was saved, or
 * `sync_incomplete` when the answer used the pages saved before it stopped),
 * or a sync still needed.
 */
export type ReceiptSetupState = "connect_required" | "sync_required" | "syncing" | "synced" | "sync_incomplete";
type GmailConnection = Pick<GmailConnectionStatus, "configured" | "connected" | "revoked"> | null;

/** This device holds no saved receipts for the owner yet. Fixed text; no account or receipt detail. */
export class ReceiptSnapshotMissingError extends Error {
  readonly name = "ReceiptSnapshotMissingError";
  constructor() {
    super("No saved receipt snapshot is available. Open Mail Receipts and sync first.");
  }
}

/**
 * Only a missing snapshot is a setup state. It means "connect" only when the
 * connector store already knows Mail is disconnected; an unknown status never
 * claims that. Every other failure stays the generic unavailable code.
 */
export function receiptUnavailableCode(error: unknown, gmail: GmailConnection): ReceiptUnavailableCode {
  if (!(error instanceof ReceiptSnapshotMissingError)) return "receipt_snapshot_unavailable";
  return gmail?.configured && !(gmail.connected && !gmail.revoked) ? "gmail_not_connected" : "receipts_not_synced";
}

export function receiptSetupState(code: ReceiptUnavailableCode): "connect_required" | "sync_required" | null {
  if (code === "gmail_not_connected") return "connect_required";
  return code === "receipts_not_synced" ? "sync_required" : null;
}

export function unavailableReceiptAnalysis(operation: ReceiptFunction, request: ReceiptAnalysisRequest,
  code: ReceiptUnavailableCode = "receipt_snapshot_unavailable") {
  return { schema: "receipt_analysis.v1", operation, status: "unavailable", code,
    requested_range: { from: request.from_date, to: request.to_date, end_exclusive: true, timezone: request.timezone },
    source_freshness: null, snapshot_revision: null, canonical_transaction_count: null, matched_count: null, included_count: null,
    coverage: null, truncated: false, dedupe_policy: "Mail canonical groups; one transaction per saved group",
    refund_handling: { record_count: null, amount: null, net: null, policy: "Refund evidence unavailable." },
    cancellation_handling: "Unpaid, failed, cancelled and trial records are excluded from paid totals.",
    limitations: [RECEIPT_UNAVAILABLE_LIMITATIONS[code]], results: [] };
}

const LEGACY_V1_CURRENCIES = new Set(["USD", "INR", "EUR", "GBP"]);
const LEGACY_V1_DECIMAL = /^\d{1,18}(?:\.\d{1,2})?$/;
const LEGACY_CATEGORIES = new Set([
  "Shopping",
  "Food",
  "Travel",
  "Transport",
  "Software & Subscriptions",
  "Cloud & Infra",
  "Bills",
  "Uncategorized",
  "Subscription",
  "Other",
]);

function coerceLegacyCategories(value: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(value.results)) return value;
  let changed = false;
  const results = value.results.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const row = entry as Record<string, unknown>;
    if (typeof row.category === "string" && !LEGACY_CATEGORIES.has(row.category)) {
      changed = true;
      return { ...row, category: "Uncategorized" };
    }
    return entry;
  });
  return changed ? { ...value, results } : value;
}

function exceedsV1ReceiptBounds(value: Record<string, unknown>): boolean {
  const totals = Array.isArray(value.currency_totals) ? value.currency_totals : null;
  if (totals) {
    if (totals.length > 4) return true;
    for (const entry of totals) {
      const item = entry as Record<string, unknown> | null;
      if (!item || typeof item !== "object") continue;
      if (typeof item.currency === "string" && !LEGACY_V1_CURRENCIES.has(item.currency)) return true;
      if (typeof item.paid_amount === "string" && !LEGACY_V1_DECIMAL.test(item.paid_amount)) return true;
      if (typeof item.net_amount === "string" && !LEGACY_V1_DECIMAL.test(item.net_amount)) return true;
    }
  }
  const rows = Array.isArray(value.results) ? value.results : [];
  for (const entry of rows) {
    const row = entry as Record<string, unknown> | null;
    if (!row || typeof row !== "object") continue;
    const currency = row.currency;
    if (typeof currency === "string" && currency !== "$" && !LEGACY_V1_CURRENCIES.has(currency)) {
      return true;
    }
    for (const key of ["amount", "paid_amount", "net_amount"] as const) {
      const amount = row[key];
      if (typeof amount === "string" && !LEGACY_V1_DECIMAL.test(amount)) return true;
    }
  }
  return false;
}

/**
 * Expand phase: version 1 pods admit only legacy 4-currency / 2-decimal bounds
 * and generic unavailable codes; version 2 pods admit full ISO-4217 and 3
 * decimals but still validate the closed 10-category list; version 3 pods admit
 * dynamic categories directly.
 */
export function legacyReceiptResult(result: unknown, version: 1 | 2 = 1): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const value = result as Record<string, unknown>;
  if (version === 2) {
    return value.status === "ok" ? coerceLegacyCategories(value) : result;
  }
  const code = value.status === "unavailable" ? value.code : null;
  if (
    typeof code === "string" &&
    code !== "receipt_snapshot_unavailable" &&
    Object.hasOwn(RECEIPT_UNAVAILABLE_LIMITATIONS, code)
  ) {
    return {
      ...value,
      code: "receipt_snapshot_unavailable",
      limitations: [RECEIPT_UNAVAILABLE_LIMITATIONS.receipt_snapshot_unavailable],
    };
  }
  if (value.status === "ok" && exceedsV1ReceiptBounds(value)) {
    const operation = value.operation as ReceiptFunction;
    const range = value.requested_range as { from?: string; to?: string; timezone?: string } | undefined;
    if (operation && range?.from && range?.to && range?.timezone) {
      return unavailableReceiptAnalysis(
        operation,
        { from_date: range.from, to_date: range.to, timezone: range.timezone },
        "receipt_snapshot_unavailable",
      );
    }
  }
  return value.status === "ok" ? coerceLegacyCategories(value) : result;
}
