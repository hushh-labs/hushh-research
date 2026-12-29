/**
 * Read-only compatibility parser for the retired detailed PKM receipt index.
 *
 * This shape exists only to validate historical encrypted revisions and move
 * permitted facts into an unattributed Mail archive. New saves use the Mail
 * snapshot and lightweight PKM projection. Chat never receives this index.
 */

import type {
  ReceiptCategory,
  ReceiptLifecycleStatus,
} from "@/lib/services/gmail-receipts-service";

export const RECEIPT_INDEX_SCHEMA = "receipt_canonical_index.v1" as const;

export type ReceiptIndexIdentifierKind = "order" | "invoice" | "receipt" | "pnr";

export type ReceiptIndexIdentifier = {
  kind: ReceiptIndexIdentifierKind;
  value: string;
};

export type ReceiptIndexTransaction = {
  /** Opaque and derived here; never a provider id. */
  ref: string;
  merchant: string | null;
  amount: number | null;
  currency: string | null;
  category: ReceiptCategory | null;
  status: ReceiptLifecycleStatus | null;
  /** `YYYY-MM-DD` for a calendar date, or an offset-aware ISO instant. */
  transaction_date: string | null;
  identifiers: ReceiptIndexIdentifier[];
  /** One short grounded detail the backend extractor already validated. */
  detail: string | null;
};

export type ReceiptCanonicalIndex = {
  schema: typeof RECEIPT_INDEX_SCHEMA;
  /** When the owner saved this memory; the reader treats an old save as not ready. */
  generated_at: string;
  /** Canonical rows at save time, which may exceed what is stored. */
  total_transactions: number;
  truncated: boolean;
  transactions: ReceiptIndexTransaction[];
};
