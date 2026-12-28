import { z } from "zod";

import type { FollowupMailbox } from "./mail-followup-model";
import { formatMinor, toMinor } from "./receipt-money";

const amountSchema = z.string().regex(/^-?\d{1,12}(\.\d{1,3})?$/);

/** One purchase or refund in the sum, or one email that is not in it. The amount of a refund is negative. */
const receiptRowSchema = z.object({
  /** Sealed references, the same as an Inbox row's. */
  source: z.string().min(16).max(2048),
  thread_ref: z.string().min(1),
  shop: z.string(),
  sender: z.string(),
  subject: z.string(),
  received_at: z.string(),
  refund: z.boolean(),
  amount: amountSchema.nullable(),
  currency: z.string().min(1).max(3).nullable(),
  /** How many emails told of it. They count once. */
  emails: z.number().int().positive(),
  /** The order, invoice, receipt and transaction numbers they give. An older agent sends none. */
  numbers: z.array(z.string()).optional(),
  /** Why it is not in the sum. Its amount is then only what the email says, not what was paid. */
  not_counted: z.enum(["amount", "repeat", "cancelled"]).nullable(),
});

/** What the owner's receipts add up to over some days, and the emails it is the sum of. Kept in memory only. */
export const receiptMonthSchema = z.object({
  /** Payments less refunds, one row per currency. "$" is a dollar no email named the country of. */
  net: z.array(z.object({ currency: z.string().min(1).max(3), amount: amountSchema })).max(200),
  counted: z.number().int().nonnegative(),
  /** Receipts that do not clearly say the owner paid. They are never in the sum. */
  not_counted: z.number().int().nonnegative(),
  /** There were more receipts than could be read. */
  partial: z.boolean(),
  /** Emails left for the next read, so Gmail is not asked for too much at once. */
  pending: z.number().int().nonnegative().optional(),
  rows: z.array(receiptRowSchema).max(2500),
});
export type ReceiptMonth = z.infer<typeof receiptMonthSchema>;

/** The first moment of this month, or of one so many months away. */
export const monthStart = (now: Date, away = 0) => new Date(now.getFullYear(), now.getMonth() + away, 1);
/** "November", with its year when that is not this year. */
export const monthName = (start: Date) => start.toLocaleDateString(undefined, { month: "long", ...(start.getFullYear() !== new Date().getFullYear() && { year: "numeric" }) });

export type Money = { currency: string; minor: number };
export type MonthReceipt = Omit<ReceiptMonth["rows"][number], "amount" | "currency" | "not_counted"> & {
  money: Money | null;
  /** "same": a cost the owner added that may be one of the receipts. "removed": the owner took it out of the sum. */
  not_counted: ReceiptMonth["rows"][number]["not_counted"] | "same" | "removed";
  /** Not an email: a cost the owner added, and the shop whose receipt may be the same payment. */
  added?: { key: string; maybe?: string };
  box: FollowupMailbox;
  /** Settled by the owner, not by the rules. */
  answer?: "paid" | "left_out";
  /** The same purchase as other mailboxes told it. An answer the owner gave there counts here. */
  twins?: readonly MonthReceipt[];
};

/** The owner's whole month, in whole cents. */
export type ReceiptMonthTotal = Omit<ReceiptMonth, "net" | "rows"> & { net: Money[]; rows: MonthReceipt[] };

/** One email sent on to another mailbox arrives there within this. */
const SENT_ON_MS = 10 * 60_000;

/** Two mailboxes were told of one purchase: the same amount, with the same number or in the same email. */
function samePurchase(a: MonthReceipt, b: MonthReceipt) {
  if (a.box.connection === b.box.connection || a.refund !== b.refund) return false;
  if (a.money?.minor !== b.money?.minor || a.money?.currency !== b.money?.currency) return false;
  // Two that both give numbers are told apart by them, however alike the emails look.
  if (a.numbers?.length && b.numbers?.length) return a.numbers.some((number) => b.numbers!.includes(number));
  return a.shop === b.shop && a.subject === b.subject && Math.abs(Date.parse(a.received_at) - Date.parse(b.received_at)) <= SENT_ON_MS;
}

/** The same rows with each purchase once. What another mailbox had already told of goes to `again`. */
function mergeRows(rows: readonly MonthReceipt[], again: MonthReceipt[]) {
  const kept: { row: MonthReceipt; boxes: Set<string> }[] = [];
  for (const row of rows) {
    // Two equal payments in one mailbox are two, so each of them stands for only one in another.
    const same = kept.find((each) => !each.boxes.has(row.box.connection) && each.row.not_counted === row.not_counted && samePurchase(each.row, row));
    if (!same) { kept.push({ row, boxes: new Set([row.box.connection]) }); continue; }
    same.boxes.add(row.box.connection);
    same.row = { ...same.row, emails: same.row.emails + row.emails, numbers: [...same.row.numbers ?? [], ...row.numbers ?? []], twins: [...same.row.twins ?? [], row] };
    again.push(row);
  }
  return kept.map(({ row }) => row);
}

function countOnce(rows: readonly MonthReceipt[]) {
  const again: MonthReceipt[] = [];
  const counted = mergeRows(rows.filter((row) => !row.not_counted), again);
  // An unclear email about a purchase that is counted needs no answer. One that was cancelled is still said.
  const unclear = rows.filter((row) => {
    if (!row.not_counted) return false;
    const told = row.not_counted !== "cancelled" && counted.some((each) => samePurchase(each, row));
    if (told) again.push(row);
    return !told;
  });
  return { rows: [...counted, ...mergeRows(unclear, again)], again };
}

/** One or several mailboxes as one. A purchase that reached two of them counts once. Currencies are never added together. */
export function addMailboxes(read: readonly { box: FollowupMailbox; month: ReceiptMonth }[]): ReceiptMonthTotal {
  const months = read.map(({ month }) => month);
  const sums = months.flatMap((month) => month.net);
  const net = new Map<string, number>();
  // A bare "$" beside US dollars is US dollars: on screen the two look the same.
  const american = sums.some((row) => row.currency === "USD");
  const inCents = (currency: string, amount: string): Money => {
    const code = currency === "$" && american ? "USD" : currency;
    return { currency: code, minor: toMinor(Number(amount), code) ?? 0 };
  };
  for (const row of sums) {
    const { currency, minor } = inCents(row.currency, row.amount);
    net.set(currency, (net.get(currency) ?? 0) + minor);
  }
  const { rows, again } = countOnce(read.flatMap(({ box, month }) => month.rows.map(({ amount, currency, ...row }) => ({ ...row, box, money: amount && currency ? inCents(currency, amount) : null }))));
  const repeated = again.filter((row) => !row.not_counted);
  for (const { money } of repeated) net.set(money!.currency, net.get(money!.currency)! - money!.minor);
  return {
    net: [...net].map(([currency, minor]) => ({ currency, minor })),
    counted: months.reduce((sum, month) => sum + month.counted, 0) - repeated.length,
    not_counted: months.reduce((sum, month) => sum + month.not_counted, 0) - (again.length - repeated.length),
    partial: months.some((month) => month.partial),
    pending: months.reduce((sum, month) => sum + (month.pending ?? 0), 0),
    rows,
  };
}

export const signedMoney = ({ currency, minor }: Money) => `${minor < 0 ? "−" : ""}${formatMinor(Math.abs(minor), currency)}`;
/**
 * The sum above the list. Without one, the receipts that are there but not counted are still said. That there were
 * no payments is said only when every email was read, and the costs the owner added.
 */
export const monthTotalCopy = ({ net, not_counted, partial, pending }: Pick<ReceiptMonthTotal, "net" | "not_counted" | "partial" | "pending">, addedRead = true) => net.map(signedMoney).join(", ")
  || (not_counted === 1 ? "1 receipt, not counted" : not_counted ? `${not_counted.toLocaleString()} receipts, none counted` : partial || pending || !addedRead ? "None counted yet" : "No payments");
/** The button that opens the receipts behind the sum. The ones not counted are first in there. */
export const countedCopy = ({ not_counted }: Pick<ReceiptMonthTotal, "not_counted">) =>
  not_counted ? `See why ${not_counted.toLocaleString()} ${not_counted === 1 ? "isn’t" : "aren’t"} counted` : "See what’s counted";

/** Purchases, less refunds, is the total. One set of lines per currency. */
export function receiptMath({ net, rows }: ReceiptMonthTotal): { label: string; amount: string; total?: true }[] {
  return net.flatMap(({ currency, minor }) => {
    const counted = rows.filter((row) => !row.not_counted && row.money?.currency === currency);
    const own = counted.filter((row) => row.added), bought = counted.filter((row) => !row.added);
    const part = (label: string, refund: boolean, those = bought.filter((row) => row.refund === refund)) => {
      return those.length ? [{ label: `${those.length.toLocaleString()} ${label}${those.length === 1 || those === own ? "" : "s"}`, amount: signedMoney({ currency, minor: those.reduce((sum, row) => sum + row.money!.minor, 0) }) }] : [];
    };
    return [...part("purchase", false), ...part("added by you", false, own), ...part("refund", true), { label: "Total", amount: signedMoney({ currency, minor }), total: true as const }];
  });
}

export const receiptSorts = [
  { key: "most", label: "Most expensive" },
  { key: "least", label: "Least expensive" },
  { key: "newest", label: "Newest" },
  { key: "oldest", label: "Oldest" },
] as const;
export type ReceiptSort = (typeof receiptSorts)[number]["key"];

const notCountedCopy: Record<NonNullable<MonthReceipt["not_counted"]>, string> = {
  amount: "Doesn’t say you paid",
  repeat: "May repeat another email",
  cancelled: "Cancelled or not paid",
  same: "May be a receipt you have",
  removed: "Removed by you",
};

export const whyNotCounted = ({ not_counted, money }: MonthReceipt) =>
  not_counted === "amount" && !money ? "Amount unclear" : not_counted ? notCountedCopy[not_counted] : null;

/** Amounts are compared inside one currency only. An email without an amount comes last, newest first. */
export function sortReceipts({ net, rows }: ReceiptMonthTotal, sort: ReceiptSort): MonthReceipt[] {
  const newest = (a: MonthReceipt, b: MonthReceipt) => Date.parse(b.received_at) - Date.parse(a.received_at);
  if (sort === "newest" || sort === "oldest") return [...rows].sort((a, b) => (sort === "newest" ? newest(a, b) : newest(b, a)));
  const place = (row: MonthReceipt) => (row.money ? (net.findIndex(({ currency }) => currency === row.money!.currency) + 1 || net.length + 1) : Infinity);
  return [...rows].sort((a, b) => {
    if (place(a) !== place(b)) return place(a) < place(b) ? -1 : 1;
    const more = (b.money?.minor ?? 0) - (a.money?.minor ?? 0);
    return (sort === "most" ? more : -more) || newest(a, b);
  });
}
