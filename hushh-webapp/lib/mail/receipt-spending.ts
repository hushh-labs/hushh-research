import { groupSettlement } from "./receipt-settlement";
import { parseReceiptDate } from "./receipt-date";
import { formatMinor } from "./receipt-money";
import { summarizeMonth, type MonthReceipt, type MonthSummary } from "./receipt-month-summary";
import type { ReceiptSnapshot } from "./receipt-snapshot";

type Breakdown = {
  title: string;
  months: Array<{ label: string; summary: MonthSummary }>;
  partial: boolean;
};

// The immutable snapshot is already scoped to the unlocked mailbox. Hold no
// references to the underlying receipts beyond the lifetime of that snapshot.
const bySnapshot = new WeakMap<ReceiptSnapshot, Breakdown>();
const empty: Breakdown = { title: "Your receipts", months: [], partial: false };

/** Project only the confirmed financial fields, independently of filters and pagination. */
export function receiptSpending(snapshot: ReceiptSnapshot | null): Breakdown {
  if (!snapshot || snapshot.coverage.source !== "gmail_live") return empty;
  const existing = bySnapshot.get(snapshot);
  if (existing) return existing;
  const groups = new Map<number, MonthReceipt[]>();
  const archived = new Set(snapshot.sync?.archive_refs);
  const unavailable = new Set(snapshot.sync?.unavailable);
  let partial = Boolean(snapshot.coverage.partial || snapshot.coverage.truncated || snapshot.sync?.pending);
  for (const row of snapshot.rows) {
    if (archived.has(row.ref)) continue;
    const date = row.transaction_date ? parseReceiptDate(row.transaction_date) : null;
    if (!date || !Number.isFinite(date.getTime()) || row.events.every(e => unavailable.has(e.ref))) {
      partial = true;
      continue;
    }
    const month = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
    const rows = groups.get(month) ?? [];
    rows.push({
      status: row.status,
      attentionReason: row.attention_reason,
      eventTimeline: row.events.map(event => ({ eventKind: event.kind })),
      ...groupSettlement(row.events.filter(e => !unavailable.has(e.ref)), row),
      amount: null,
      amountDecimal: row.amount,
      currency: row.currency,
    });
    groups.set(month, rows);
  }
  const format = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric" });
  const months = [...groups].sort(([a], [b]) => b - a).map(([month, rows]) => ({
    label: format.format(month),
    summary: summarizeMonth(rows),
  }));
  const first = months[0];
  let title = empty.title;
  if (first) {
    const { paymentCount, unknownAmountCount, net } = first.summary;
    const amounts = net.map(({ currency, minor }) => formatMinor(minor, currency));
    const complete = !partial && !unknownAmountCount && paymentCount && amounts.length &&
      amounts.length <= 2 && net.every(amount => amount.minor >= 0);
    title = complete
      ? `${amounts.join(" and ")} spent`
      : empty.title;
  }
  const result = { title, months, partial };
  bySnapshot.set(snapshot, result);
  return result;
}
