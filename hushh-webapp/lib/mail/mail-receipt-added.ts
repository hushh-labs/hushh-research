import type { FollowupMailbox } from "./mail-followup-model";
import { monthStart, type Money, type MonthReceipt, type ReceiptMonthTotal } from "./mail-receipt-month";
import { savedNames, shopName, type RecurringPayment } from "./mail-receipt-recurring";
import { type Cadence, isoDate, nextCycle, rollForward } from "./receipt-cadence";
import { nextDateFor, type TrackedBill } from "./receipt-tracking";

/**
 * Costs the owner adds by hand, such as rent that sends no receipt. Each is one saved bill. It counts in a
 * month once its day has come, and a receipt for the same payment is counted instead of it, never as well.
 */
export type AddedCost = { bill: TrackedBill; box: FollowupMailbox };
export type CostInput = { name: string; money: Money; every: Cadence; on: string };

const DAY = 86_400_000;
/** How far from its day a receipt can come and still be the same payment. */
const NEAR_DAYS: Record<Cadence, number> = { weekly: 3, monthly: 10, quarterly: 15, yearly: 20 };
const noon = (iso: string) => new Date(`${iso}T12:00:00`);
const plain = (currency: string) => (currency === "$" ? "USD" : currency);
const thisMonth = (now: Date) => isoDate(monthStart(now));

export const newCost = ({ name, money, every, on }: CostInput, now: Date, id: string): TrackedBill => ({
  id: `bill_${id}`, patternKey: `added:${id}`, source: "manual", name: name.trim().slice(0, 80), icon: "receipt", kind: "fixed",
  currency: plain(money.currency), frequency: every, agreedMinor: money.minor, anchorDay: Number(on.slice(8)), nextOn: on, nextOnSource: "yours",
  skippedOn: [], reason: "", evidence: [], history: [], status: "tracking", createdAt: now.toISOString(),
});

/** Every day it was or will be paid before `end`, with what it cost then. */
export function costDays(bill: TrackedBill, end: string): { on: string; minor: number }[] {
  const days = new Map(bill.history.map(({ paidOn, amountMinor }) => [paidOn, amountMinor]));
  const kept = bill.history.at(-1)?.paidOn;
  // Months that were kept as they were are finished: nothing new is added to them.
  const from = kept ? isoDate(monthStart(noon(kept), 1)) : "";
  if (bill.status === "tracking" && bill.nextOn && bill.agreedMinor) {
    for (let on = bill.nextOn, guard = 0; on < end && guard < 600; on = nextCycle(on, bill.frequency, bill.anchorDay), guard++) {
      if (on >= from) days.set(on, bill.agreedMinor);
    }
  }
  return [...days].map(([on, minor]) => ({ on, minor })).filter(({ on }) => on < end).sort((a, b) => a.on.localeCompare(b.on));
}

/** Earlier months stay as they were. One added this month is still being set up, so all of it changes. */
const keepEarlier = (bill: TrackedBill, now: Date): TrackedBill => isoDate(new Date(bill.createdAt)) >= thisMonth(now) ? bill
  : { ...bill, history: costDays(bill, thisMonth(now)).slice(-24).map(({ on, minor }) => ({ paidOn: on, amountMinor: minor, ref: "added" })) };

export const editCost = (bill: TrackedBill, { name, money, every, on }: CostInput, now: Date): TrackedBill => ({
  ...keepEarlier(bill, now), name: name.trim().slice(0, 80), currency: plain(money.currency), agreedMinor: money.minor, frequency: every, nextOn: on, anchorDay: Number(on.slice(8)),
});
export const removeCost = (bill: TrackedBill, now: Date): TrackedBill => ({ ...keepEarlier(bill, now), status: "stopped" });

/** The owner's answer about a receipt with another name: it is this payment, or it is another one. */
export const answerSame = (bill: TrackedBill, shop: string, same: boolean): TrackedBill => ({
  ...bill, evidence: [...bill.evidence.filter(({ label }) => label !== shopName(shop)), { ref: same ? "same" : "other", label: shopName(shop).slice(0, 120), amountMinor: null, on: null }].slice(-12),
});

/** Whether a receipt's shop is this cost: "Notely" and "Notely Pro", or a name the owner said is the same. */
function sameShop(bill: TrackedBill, shop: string): boolean {
  const [a, b] = [shopName(bill.name), shopName(shop)];
  const told = bill.evidence.find(({ label }) => label === b);
  if (told) return told.ref === "same";
  return Boolean(a && b) && (a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `));
}
const saidOther = (bill: TrackedBill, shop: string) => bill.evidence.some(({ label, ref }) => ref === "other" && label === shopName(shop));

/** The month with the owner's own costs in it. `nearby` are receipts of the months around, which can be the same payment. */
export function applyAdded(month: ReceiptMonthTotal, costs: readonly AddedCost[], start: Date, end: Date, now: Date, nearby: readonly MonthReceipt[] = []): ReceiptMonthTotal {
  const until = [isoDate(end), isoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))].sort()[0]!;
  const seen = new Set(month.rows.map(({ source }) => source));
  const receipts = [...month.rows, ...nearby.filter(({ source }) => !seen.has(source))].filter((row) => !row.not_counted && !row.refund && !row.added && row.money);
  const used = new Set<string>();
  const added: MonthReceipt[] = [];
  const days = costs.flatMap(({ bill, box }) => costDays(bill, until).filter(({ on }) => on >= isoDate(start)).map((day) => ({ ...day, bill, box })));
  const near = (each: (typeof days)[number], fits: (row: MonthReceipt) => boolean) => receipts
    .filter((row) => !used.has(row.source) && plain(row.money!.currency) === each.bill.currency && Math.abs(Date.parse(row.received_at) - noon(each.on).getTime()) <= (NEAR_DAYS[each.bill.frequency] + 0.5) * DAY && fits(row))
    .sort((a, b) => Math.abs(Date.parse(a.received_at) - noon(each.on).getTime()) - Math.abs(Date.parse(b.received_at) - noon(each.on).getTime()))[0];
  // Names first, so a receipt that is surely one cost is never offered as a guess for another.
  const open = days.filter((each) => {
    const receipt = near(each, (row) => sameShop(each.bill, row.shop || row.sender));
    if (receipt) used.add(receipt.source);
    return !receipt;
  });
  for (const each of open) {
    const { bill, box, on, minor } = each;
    const maybe = near(each, (row) => row.money!.minor === minor && !saidOther(bill, row.shop || row.sender));
    const source = `${bill.patternKey}:${on}`;
    added.push({
      source, thread_ref: source, shop: bill.name, sender: bill.name, subject: "", received_at: noon(on).toISOString(), refund: false, emails: 1, box,
      money: { currency: bill.currency, minor }, not_counted: maybe ? "same" : null, added: { key: bill.patternKey, ...(maybe && { maybe: maybe.shop || maybe.sender }) },
    });
  }
  if (!added.length) return month;
  const net = month.net.map((sum) => ({ ...sum }));
  for (const row of added) {
    if (row.not_counted) continue;
    const held = net.find(({ currency }) => plain(currency) === row.money!.currency);
    if (held) { held.minor += row.money!.minor; row.money = { ...row.money!, currency: held.currency }; } else net.push({ ...row.money! });
  }
  const counted = added.filter((row) => !row.not_counted).length;
  return { ...month, net, rows: [...month.rows, ...added], counted: month.counted + counted, not_counted: month.not_counted + added.length - counted };
}

/** What the owner saved about a payment found in receipts: its date, or that it does repeat. */
export const detectedBill = (payment: RecurringPayment, bills: readonly AddedCost[]) => {
  const names = savedNames(payment);
  return bills.find(({ bill }) => bill.source === "detected" && bill.status === "tracking" && names.includes(bill.patternKey));
};

/** What repeats, with the owner's costs and dates in it. A cost whose receipts were found is listed once, as those receipts. */
export function withAdded(found: readonly RecurringPayment[], bills: readonly AddedCost[], now: Date): RecurringPayment[] {
  const costs = bills.filter(({ bill }) => bill.source === "manual");
  const taken = new Set<string>();
  const own = found.map((payment): RecurringPayment => {
    const cost = costs.find(({ bill }) => bill.status === "tracking" && !taken.has(bill.id) && bill.currency === plain(payment.last.currency) && sameShop(bill, payment.shop));
    if (cost) taken.add(cost.bill.id);
    const known = detectedBill(payment, bills);
    const dated = known?.bill.nextOnSource === "yours" ? known : undefined;
    const next = dated && nextDateFor(dated.bill, payment.nextOn, now);
    const { maybe, ...sure } = payment;
    return { ...(cost || known ? sure : payment), ...(maybe && known && { key: known.bill.patternKey }), ...(next?.basis === "yours" && next.on && { nextOn: next.on, ownDate: true }), ...(cost && { added: cost }) };
  });
  const rest = costs.filter(({ bill }) => !taken.has(bill.id) && bill.nextOn && bill.agreedMinor).map((cost): RecurringPayment => {
    const { bill } = cost;
    return { key: bill.patternKey, shop: bill.name, every: bill.frequency, last: { currency: bill.currency, minor: bill.agreedMinor! }, up: null, rise: null, payments: [], added: cost, ownDate: true,
      nextOn: rollForward(bill.nextOn!, bill.frequency, bill.anchorDay, now) };
  });
  const urgency = ({ up, rise }: RecurringPayment) => (rise ? 2 : up ? 1 : 0);
  return [...own, ...rest].sort((a, b) => urgency(b) - urgency(a) || a.nextOn.localeCompare(b.nextOn) || a.shop.localeCompare(b.shop));
}

/** The owner says that a payment which may repeat does. */
export const repeatsBill = (payment: RecurringPayment, now: Date, id: string): TrackedBill => ({ ...datedBill(payment, payment.nextOn, undefined, now, id), nextOnSource: "estimated" });

/** The owner's own next date for a payment found in receipts. After that day the estimate is used again. */
export function datedBill(payment: RecurringPayment, on: string, held: TrackedBill | undefined, now: Date, id: string): TrackedBill {
  const base = held ?? { ...newCost({ name: payment.shop, money: payment.last, every: payment.every, on }, now, id), patternKey: payment.key.slice(0, 200), source: "detected" as const, agreedMinor: null };
  return { ...base, frequency: payment.every, nextOn: on, nextOnSource: "yours", anchorDay: Number(on.slice(8)) };
}

// -- reminders ------------------------------------------------------------------------------------

/** One reminder for each payment, whichever device sets it. */
export function reminderItem(key: string): string {
  let [a, b] = [0x811c9dc5, 0x1b873593];
  for (const char of key) { a = Math.imul(a ^ char.codePointAt(0)!, 0x01000193) >>> 0; b = Math.imul(b ^ char.codePointAt(0)!, 0x85ebca6b) >>> 0; }
  return `recurring_${a.toString(16)}${b.toString(16)}`;
}

/** When to remind: at 9 in the morning, on the day or before it. For the payment after next, once it is too late for this one. */
export function reminderChoices({ nextOn, every }: Pick<RecurringPayment, "nextOn" | "every">, now: Date): { on: string; choices: { label: string; at: Date }[] } {
  let on = nextOn;
  for (let guard = 0; guard < 60; guard++) {
    const day = new Date(`${on}T09:00:00`);
    const choices = ([["On the day", 0], ["1 day before", 1], ["3 days before", 3]] as const)
      .map(([label, before]) => ({ label, at: new Date(day.getFullYear(), day.getMonth(), day.getDate() - before, 9) }))
      .filter(({ at }) => at.getTime() > now.getTime() + 60_000);
    if (choices.length) return { on, choices };
    on = nextCycle(on, every, Number(nextOn.slice(8)));
  }
  return { on, choices: [] };
}
