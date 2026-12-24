import type { RecentReceiptRow } from "@/lib/profile/gmail-receipt-presentation";
import { isValidIso4217Currency, toMinorPreferDecimal } from "./receipt-money";

/**
 * What a saved receipt means for money, decided from its confirmed lifecycle only. A receipt whose
 * payment status is not known is "unconfirmed": it is listed, but never counted as paid.
 */
export type ReceiptMoneyKind = "payment" | "refund" | "failed" | "cancelled" | "unpaid" | "unconfirmed";

type Lifecycle = Pick<RecentReceiptRow, "status" | "attentionReason"> & {
  paymentConfirmed?: boolean;
  refundConfirmed?: boolean;
  amountConfirmed?: boolean;
  sourceUnavailable?: boolean;
  eventTimeline: ReadonlyArray<Pick<RecentReceiptRow["eventTimeline"][number], "eventKind">>;
};
export function receiptMoneyKind(
  row: Lifecycle,
): ReceiptMoneyKind {
  const event = row.eventTimeline[0]?.eventKind;
  if (row.sourceUnavailable) return "unconfirmed";
  if (row.status === "refunded" || event === "refund")
    return row.refundConfirmed ? "refund" : "unconfirmed";
  if (row.status === "payment_failed" || row.attentionReason === "payment_failed") return "failed";
  if (row.status === "cancelled" || event === "cancellation") return "cancelled";
  if (row.status === "overdue" || row.status === "renewal_due" || row.status === "suspended" || row.status === "trial") return "unpaid";
  return row.paymentConfirmed ? "payment" : "unconfirmed";
}

export interface MonthSummary {
  /** Receipts that are payments: a failed, cancelled or unpaid receipt is not one. */
  paymentCount: number;
  refundCount: number;
  /** Net per currency in minor units; currencies are never added together. */
  net: Array<{ currency: string; minor: number }>;
  /** Payments or refunds whose amount or currency is unknown; they stay out of the net. */
  unknownAmountCount: number;
  /** Receipts whose payment status is not known; they stay out of the count and the net. */
  unconfirmedCount: number;
}

export type MonthReceipt = Lifecycle & Pick<RecentReceiptRow, "amount" | "amountDecimal" | "currency" | "archived">;

export function summarizeMonth(rows: readonly MonthReceipt[]): MonthSummary {
  const totals = new Map<string, number>();
  let paymentCount = 0;
  let refundCount = 0;
  let unknownAmountCount = 0;
  let unconfirmedCount = 0;
  for (const row of rows) {
    if (row.archived) continue;
    const kind = receiptMoneyKind(row);
    if (kind === "unconfirmed") {
      unconfirmedCount += 1;
      continue;
    }
    if (kind !== "payment" && kind !== "refund") continue;
    if (kind === "payment") paymentCount += 1;
    else refundCount += 1;
    const minor = row.amountConfirmed
      ? toMinorPreferDecimal(row.amount, row.amountDecimal, row.currency)
      : null;
    if (minor === null || minor < 0 || !Number.isSafeInteger(minor) || !isValidIso4217Currency(row.currency)) {
      unknownAmountCount += 1;
      continue;
    }
    const currency = row.currency.trim().toUpperCase();
    const sum = (totals.get(currency) ?? 0) + (kind === "refund" ? -minor : minor);
    if (!Number.isSafeInteger(sum)) {
      unknownAmountCount += 1;
      totals.set(currency, Number.NaN);
      continue;
    }
    totals.set(currency, sum);
  }
  const net = [...totals].filter(([, minor]) => Number.isSafeInteger(minor)).map(([currency, minor]) => ({ currency, minor })).sort((a, b) => Math.abs(b.minor) - Math.abs(a.minor));
  return { paymentCount, refundCount, net, unknownAmountCount, unconfirmedCount };
}
