import { applyAnswers, receiptAnswerStore } from "@/lib/mail/mail-receipt-answers";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { addMailboxes, monthStart, type ReceiptMonthTotal } from "@/lib/mail/mail-receipt-month";
import { applyAdded, withAdded, type AddedCost } from "@/lib/mail/mail-receipt-added";
import { receiptNoteStore } from "@/lib/mail/mail-receipt-notes";
import { findRecurring, RECURRING_MONTHS_BACK, savedNames } from "@/lib/mail/mail-receipt-recurring";
import { formatMinorBigInt } from "@/lib/mail/receipt-money";
import type { ReceiptAnalysisRequest, ReceiptFunction } from "@/lib/mail/receipt-analysis";
import { receiptStoreGuard, type ReceiptStoreSession } from "@/lib/mail/receipt-store";
import { combineAbortSignals, createTimeoutSignal } from "@/lib/utils/abort-signal";
import { MailInboxService } from "./mail-inbox-service";
import { privateMailAccounts } from "./private-google-connections";

const calendar = (timeZone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
const label = (shop: string) => shop && !/https?:|www\.|@|[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/i.test(shop) ? shop.slice(0, 100) : "Unknown merchant";
const range = (r: ReceiptAnalysisRequest) => ({ from: r.from_date, to: r.to_date, timezone: r.timezone, end_exclusive: true });
const base = (operation: ReceiptFunction, request: ReceiptAnalysisRequest) => ({
  schema: "inbox_receipt_analysis.v1", operation, requested_range: range(request),
});

/** One of the owner's mailboxes. One that could not be read has no connection. */
export type ReceiptMailbox = { address: string; connection: string | null };

export function inboxReceiptResult(operation: ReceiptFunction, request: ReceiptAnalysisRequest, month: ReceiptMonthTotal, today: string, mailboxes: readonly ReceiptMailbox[] = []) {
  const date = calendar(request.timezone);
  const rows = month.rows.map(row => ({ row, day: date.format(new Date(row.received_at)) }))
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
  const common = { ...base(operation, request), status: "ok", partial: month.partial, still_reading: Boolean(month.pending), through: today,
    counted: counted.length, unclear: rows.filter(({ row }) => row.not_counted && row.answer !== "left_out").length,
    excluded: rows.filter(({ row }) => row.answer === "left_out").length, currency_totals: totals,
    // Said only when there are several. A purchase that reached two of them is in the first one's sum.
    ...(mailboxes.length > 1 && { mailboxes: mailboxes.map(({ address, connection }) => ({
      mailbox: address, read: connection !== null, currency_totals: sum(counted.filter(({ row }) => row.box.connection === connection)),
    })) }) };
  if (operation === "list_recent_receipts") {
    const ordered = [...rows].sort((a, b) => Date.parse(b.row.received_at) - Date.parse(a.row.received_at));
    return { ...common, truncated: ordered.length > limit, results: ordered.slice(0, limit).map(({ row, day }) => ({
      merchant: label(row.shop), date: day, status: row.answer === "left_out" ? "excluded" : row.not_counted || !row.money ? "unclear" : row.money.minor < 0 ? "refunded" : "paid",
      currency: !row.not_counted && row.money ? row.money.currency : null,
      amount: !row.not_counted && row.money ? formatMinorBigInt(BigInt(row.money.minor), row.money.currency) : null,
      ...(mailboxes.length > 1 && { mailbox: row.box.address }),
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

/** The same payments, in the same order, as the Recurring list in Receipts. The range asked for does not narrow it. */
export function recurringReceiptResult(request: ReceiptAnalysisRequest, month: ReceiptMonthTotal, hidden: readonly string[], bills: readonly AddedCost[], now: Date) {
  const date = calendar(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const found = withAdded(findRecurring(month, now), bills, now)
    // One that only may repeat is asked about in Receipts. Until the owner says yes, One does not name it.
    .filter((payment) => !payment.maybe && (payment.key === payment.added?.bill.patternKey ? payment.added.bill.status === "tracking" : !savedNames(payment).some((name) => hidden.includes(name))));
  const limit = request.limit ?? 10;
  return { ...base("receipt_spending", request), status: "ok", group_by: "recurring", partial: month.partial, still_reading: Boolean(month.pending),
    through: date.format(now), truncated: found.length > limit, results: found.slice(0, limit).map(({ shop, every, last, usual, up, rise, nextOn, payments }) => ({
      // A payment that covered missed ones is not what it costs each time.
      merchant: label(shop), every, currency: last.currency, amount: formatMinorBigInt(BigInt((usual ?? last).minor), last.currency),
      last_date: payments[0] ? date.format(new Date(payments[0].received_at)) : null, next_date: nextOn,
      previous_amount: payments[1] ? formatMinorBigInt(BigInt(payments[1].money.minor), payments[1].money.currency) : null, went_up: up !== null,
      percent_above_usual: rise ? rise.percent : null,
    })) };
}

/** Month boundaries follow the device calendar, including DST and February 29. */

/** Two minutes apart, so Gmail's limit still leaves room for the Inbox. */
const FILL_EVERY_MS = 120_000;
type Fill = { first: Date; end?: Date; allowed: () => boolean };
const filling = new Map<string, Fill>();

/** Keep reading older receipts while the app is open and the vault unlocked. The agent keeps what it read. */
async function fill(box: FollowupMailbox, asked: Fill) {
  const held = filling.get(box.connection);
  // One loop per mailbox, over everything asked for so far.
  filling.set(box.connection, held ? {
    first: held.first < asked.first ? held.first : asked.first,
    end: held.end && asked.end && (held.end > asked.end ? held.end : asked.end),
    allowed: asked.allowed,
  } : asked);
  if (held) return;
  let want: Fill | undefined;
  // New mail, a wider range or a busy Gmail can stop it from shrinking for a while.
  for (let left = Infinity, stalled = 0; stalled < 3 && (left > 0 || want !== filling.get(box.connection));) {
    await new Promise(resolve => setTimeout(resolve, FILL_EVERY_MS));
    want = filling.get(box.connection)!;
    if (!want.allowed()) break;
    const before = left;
    left = await MailInboxService.receiptsSince(box, want.first, new AbortController().signal, want.end)
      .then(month => month.pending ?? 0, () => before);
    stalled = left < before ? 0 : stalled + 1;
  }
  filling.delete(box.connection);
}

/** Each range is read once in this private turn, and matched as a whole by the agent. */
export function inboxReceiptChatRunner(session: ReceiptStoreSession, signal: AbortSignal) {
  const guard = receiptStoreGuard(session);
  const unlocked = receiptStoreGuard({ ...session, isCurrent: undefined });
  const now = new Date();
  const start = monthStart(now);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const date = calendar(zone);
  const oldest = monthStart(start, -12);
  oldest.setDate(Math.min(now.getDate(), new Date(now.getFullYear() - 1, now.getMonth() + 1, 0).getDate()));
  const cache = new Map<string, Promise<ReceiptMonthTotal & { mailboxes: ReceiptMailbox[] }>>();
  let deadline = 0;
  let notes: ReturnType<typeof ownerNotes> | undefined;

  async function inventory(abort: AbortSignal) {
    const accounts = await privateMailAccounts(abort);
    const boxes = accounts.filter(a => a.status === "connected" && a.capabilities.read)
      .map(a => ({ account: a.accountId, connection: a.credentialId, address: a.email ?? "" }));
    if (!guard() || !boxes.length) throw new Error("No readable mailbox.");
    const store = receiptAnswerStore({ ...session, isCurrent: guard });
    const answers = await Promise.all(boxes.map(box => store.read(box, abort)));
    const mailboxes = accounts.flatMap(({ email, credentialId }) => email
      ? [{ address: email, connection: boxes.some(box => box.connection === credentialId) ? credentialId : null }] : []);
    // Mailboxes without a name of their own cannot be told apart, so then none is named.
    const named = new Set(mailboxes.map(({ address }) => address)).size === accounts.length;
    return { boxes, answers: Object.assign({}, ...answers), partial: boxes.length !== accounts.length,
      mailboxes: named ? mailboxes : [] };
  }
  let mail: ReturnType<typeof inventory> | undefined;

  /** What the owner marked as not recurring in Receipts, and the costs they added. */
  async function ownerNotes() {
    const { boxes } = await mail!;
    const store = receiptNoteStore({ ...session, isCurrent: guard });
    const held = await Promise.all(boxes.map(async box => ({ box, notes: await store.read(box) })));
    return { hidden: held.flatMap(({ notes }) => notes.hidden), bills: held.flatMap(({ box, notes }) => notes.bills.map((bill): AddedCost => ({ bill, box }))) };
  }

  async function load(first: Date, before?: Date) {
    const timeout = createTimeoutSignal(deadline - Date.now());
    const budget = combineAbortSignals([signal, timeout.signal]);
    try {
      const { boxes, answers, partial, mailboxes } = await (mail ??= inventory(budget.signal));
      const read = [];
      for (const box of boxes) {
        budget.signal.throwIfAborted();
        if (!guard()) throw new Error("Receipt authority changed.");
        const month = await MailInboxService.receiptsSince(box, first, budget.signal, before);
        if (month.pending) void fill(box, { first, end: before, allowed: unlocked });
        read.push({ box, month });
      }
      budget.signal.throwIfAborted();
      if (!guard()) throw new Error("Receipt authority changed.");
      const month = applyAnswers(addMailboxes(read), answers);
      return { ...month, partial: month.partial || partial, mailboxes };
    } finally {
      budget.cleanup();
      timeout.cleanup();
    }
  }

  return async (operation: ReceiptFunction, request: ReceiptAnalysisRequest) => {
    const unsupported = (reason: string) => ({ ...base(operation, request), status: "unsupported", reason });
    if (request.group_by === "category" || request.group_by === "product" || request.attention || operation === "most_frequently_purchased_products") return unsupported("detail_unavailable");
    const recurring = request.group_by === "recurring";
    if (calendar(request.timezone).resolvedOptions().timeZone !== zone || !recurring && (
        request.from_date < date.format(oldest) || request.from_date > date.format(now) ||
        request.to_date > date.format(monthStart(start, 1)))) return unsupported("range_unavailable");
    try {
      deadline ||= Date.now() + 45_000;
      // Whole months, so this month's total is the one the Inbox shows.
      let first = recurring ? monthStart(start, RECURRING_MONTHS_BACK) : start;
      while (!recurring && date.format(first) > request.from_date) first = monthStart(first, -1);
      let end = monthStart(start, 1);
      while (!recurring && date.format(monthStart(end, -1)) >= request.to_date) end = monthStart(end, -1);
      const key = `${first.getTime()}:${end.getTime()}`;
      const month = cache.get(key) ?? load(first < oldest ? oldest : first, end > start ? undefined : end);
      cache.set(key, month);
      const total = await month;
      const { hidden, bills } = await (notes ??= ownerNotes());
      if (!guard() || signal.aborted) throw new Error("Receipt authority changed.");
      if (recurring) return recurringReceiptResult(request, total, hidden, bills, now);
      const costs = bills.filter(({ bill }) => bill.source === "manual");
      return inboxReceiptResult(operation, request, { ...total, ...applyAdded(total, costs, first < oldest ? oldest : first, end, now) }, date.format(now), total.mailboxes);
    } catch {
      return { ...base(operation, request), status: "unavailable", reason: "mail_unavailable" };
    }
  };
}
