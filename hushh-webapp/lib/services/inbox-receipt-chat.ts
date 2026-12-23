import { applyAnswers, receiptAnswerStore } from "@/lib/mail/mail-receipt-answers";
import { addMailboxes, monthStart, type ReceiptMonthTotal } from "@/lib/mail/mail-receipt-month";
import { formatMinorBigInt } from "@/lib/mail/receipt-money";
import type { ReceiptAnalysisRequest, ReceiptFunction } from "@/lib/mail/receipt-analysis";
import { receiptStoreGuard, type ReceiptStoreSession } from "@/lib/mail/receipt-store";
import { combineAbortSignals, createTimeoutSignal } from "@/lib/utils/abort-signal";
import { MailInboxService } from "./mail-inbox-service";
import { privateMailAccounts } from "./private-google-connections";

const dayIn = (zone: string, date: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
const label = (shop: string) => shop && !/https?:|www\.|@|[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/i.test(shop) ? shop.slice(0, 100) : "Unknown merchant";
const range = (r: ReceiptAnalysisRequest) => ({ from: r.from_date, to: r.to_date, timezone: r.timezone, end_exclusive: true });
const base = (operation: ReceiptFunction, request: ReceiptAnalysisRequest) => ({
  schema: "inbox_receipt_analysis.v1", operation, requested_range: range(request),
});

export function inboxReceiptResult(operation: ReceiptFunction, request: ReceiptAnalysisRequest, month: ReceiptMonthTotal, today: string) {
  const rows = month.rows.map(row => ({ row, day: dayIn(request.timezone, new Date(row.received_at)) }))
    .filter(({ day }) => day >= request.from_date && day < request.to_date && day <= today);
  const counted = rows.filter(({ row }) => !row.not_counted && row.money);
  const sum = (items: typeof counted) => {
    const totals = new Map<string, { paid: bigint; refund: bigint; count: number }>();
    for (const { row } of items) {
      const { currency, minor } = row.money!;
      const entry = totals.get(currency) ?? { paid: 0n, refund: 0n, count: 0 };
      if (!Number.isSafeInteger(minor)) throw new Error("Receipt amount is out of range.");
      const amount = BigInt(minor);
      if (amount < 0n) entry.refund -= amount; else entry.paid += amount;
      entry.count++;
      totals.set(currency, entry);
    }
    return [...totals].map(([currency, { paid, refund, count }]) => ({
      currency, paid_amount: formatMinorBigInt(paid, currency), refund_amount: formatMinorBigInt(refund, currency),
      net_amount: formatMinorBigInt(paid - refund, currency), transaction_count: count,
    }));
  };
  const limit = request.limit ?? 10;
  const totals = sum(counted);
  // When the requested dates cover the whole read, enforce exact parity with Inbox.
  if (rows.length === month.rows.length && (totals.length !== month.net.length || month.net.some(({ currency, minor }) =>
    !Number.isSafeInteger(minor) || totals.find(item => item.currency === currency)?.net_amount !== formatMinorBigInt(BigInt(minor), currency)))) {
    throw new Error("Inbox receipt total does not match its rows.");
  }
  const common = { ...base(operation, request), status: "ok", partial: month.partial, through: today,
    counted: counted.length, unclear: rows.filter(({ row }) => row.not_counted && row.answer !== "left_out").length,
    excluded: rows.filter(({ row }) => row.answer === "left_out").length, currency_totals: totals };
  if (operation === "list_recent_receipts") {
    const ordered = [...rows].sort((a, b) => b.day.localeCompare(a.day));
    return { ...common, truncated: ordered.length > limit, results: ordered.slice(0, limit).map(({ row, day }) => ({
      merchant: label(row.shop), date: day, status: row.answer === "left_out" ? "excluded" : row.not_counted || !row.money ? "unclear" : row.money.minor < 0 ? "refunded" : "paid",
      currency: !row.not_counted && row.money ? row.money.currency : null,
      amount: !row.not_counted && row.money ? formatMinorBigInt(BigInt(row.money.minor), row.money.currency) : null,
    })) };
  }
  const groups = new Map<string, typeof counted>();
  for (const item of counted) {
    const key = label(item.row.shop);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  const ranked = [...groups].flatMap(([merchant, items]) => sum(items).map(total => ({ merchant, ...total })));
  let truncated = false;
  const results = totals.flatMap(({ currency }) => {
    const entries = ranked.filter(item => item.currency === currency).sort((a, b) => {
      const diff = BigInt(b.paid_amount.replace(".", "")) - BigInt(a.paid_amount.replace(".", ""));
      return diff > 0n ? 1 : diff < 0n ? -1 : a.merchant.localeCompare(b.merchant);
    });
    truncated ||= entries.length > limit;
    return entries.slice(0, limit);
  });
  return { ...common, truncated, results };
}

/** Read the same bounded, rule-based Inbox month once per private chat turn. No snapshot sync. */
export function inboxReceiptChatRunner(session: ReceiptStoreSession, signal: AbortSignal) {
  const guard = receiptStoreGuard(session);
  const current = () => !signal.aborted && guard();
  const now = new Date();
  const start = monthStart(now);
  const end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
  let pending: Promise<ReceiptMonthTotal> | undefined;
  const load = async () => {
    const timeout = createTimeoutSignal(45_000);
    const stop = new AbortController();
    const budget = combineAbortSignals([signal, timeout.signal, stop.signal]);
    try {
      if (!current()) throw new Error("Receipt authority changed.");
      const accounts = await privateMailAccounts(budget.signal);
      const boxes = accounts.filter(a => a.status === "connected" && a.capabilities.read)
        .map(a => ({ account: a.accountId, connection: a.credentialId, address: a.email ?? "" }));
      if (!current() || !boxes.length) throw new Error("No readable mailbox.");
      const store = receiptAnswerStore({ ...session, isCurrent: current });
      // The pod serializes these reads. Never fan out more scans after the turn ends.
      const read = [];
      for (const box of boxes) {
        budget.signal.throwIfAborted();
        if (!current()) throw new Error("Receipt authority changed.");
        const [month, answers] = await Promise.all([
          MailInboxService.receiptsSince(box, start, budget.signal), store.read(box, budget.signal),
        ]);
        read.push({ box, month, answers });
      }
      if (!current()) throw new Error("Receipt authority changed.");
      budget.signal.throwIfAborted();
      const month = applyAnswers(addMailboxes(read), Object.assign({}, ...read.map(item => item.answers)));
      return { ...month, partial: month.partial || boxes.length !== accounts.length };
    } finally {
      stop.abort();
      budget.cleanup();
      timeout.cleanup();
    }
  };
  return async (operation: ReceiptFunction, request: ReceiptAnalysisRequest) => {
    const unsupported = (reason: string) => ({ ...base(operation, request), status: "unsupported", reason });
    if (request.group_by === "category" || request.group_by === "product" || request.attention || operation === "most_frequently_purchased_products") return unsupported("detail_unavailable");
    // The Inbox read covers the device's current month, not an arbitrary historical period.
    const zone = request.timezone;
    if (new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone ||
        request.from_date < dayIn(zone, start) || request.to_date > dayIn(zone, end)) return unsupported("range_unavailable");
    try {
      const month = await (pending ??= load());
      if (!current()) throw new Error("Receipt authority changed.");
      return inboxReceiptResult(operation, request, month, dayIn(zone, now));
    } catch {
      return { ...base(operation, request), status: "unavailable", reason: "mail_unavailable" };
    }
  };
}
