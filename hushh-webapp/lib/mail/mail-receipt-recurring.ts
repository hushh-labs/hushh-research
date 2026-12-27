import type { Money, MonthReceipt, ReceiptMonthTotal } from "./mail-receipt-month";
import { type Cadence, detectCadence, isoDate, nextCycle } from "./receipt-cadence";
import type { FollowupMailbox } from "./mail-followup-model";
import type { TrackedBill } from "./receipt-tracking";
import { type PriceRise, evaluatePriceRise } from "./receipt-price-rise";

/**
 * Payments that keep coming back, found in the receipts themselves by fixed rules: the same shop, at a
 * regular rhythm, for about the same amount. Nothing is asked of a model. Receipts and One's chat both use this,
 * so they always name the same ones.
 */
export type RecurringPayment = {
  /** Names it in the owner's saved choices. The same one the earlier Recurring tab used. */
  key: string;
  shop: string;
  every: Cadence;
  last: Money;
  /** How much more the newest one was than the one before it. Null when it did not go up. */
  up: Money | null;
  /** Set when it is also more than 20% above its usual amount. */
  rise: PriceRise | null;
  /** The day the next one is expected, as YYYY-MM-DD. It is a guess from the days so far. */
  nextOn: string;
  /** Too little to be sure, so the owner is asked. Never counted among, or told as, what repeats. */
  maybe?: true;
  /** The owner's own cost, or the one its receipts stand for. */
  added?: { bill: TrackedBill; box: FollowupMailbox };
  /** The next date is the owner's, not a guess. */
  ownDate?: boolean;
  /** Newest first. None for a cost the owner added. */
  payments: readonly PaidReceipt[];
};
export type PaidReceipt = MonthReceipt & { money: Money };

/** How far back repeats are looked for, inside the year the agent reads. Receipts and chat look equally far. */
export const RECURRING_MONTHS_BACK = -11;
const DAY = 86_400_000;
/** A payment this many days late has probably been cancelled, so it is no longer listed. */
const LATE_DAYS: Record<Cadence, number> = { weekly: 4, monthly: 15, quarterly: 30, yearly: 45 };

/** "Notely, Inc." and "Notely" are one shop. */
export const shopName = (shop: string) =>
  shop.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\b(?:inc|llc|ltd|limited|corp|gmbh|pvt)\b/g, " ").replace(/\s+/g, " ").trim().slice(0, 150);

const day = (row: PaidReceipt) => isoDate(new Date(row.received_at));
const middle = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** Monthly with one receipt missing in the middle. Only for a price that never changed. */
function missesOne(rows: readonly PaidReceipt[]): boolean {
  if (rows.length < 4 || rows.some(({ money }) => money.minor !== rows[0]!.money.minor)) return false;
  const gaps = rows.slice(1).map((row, index) => (Date.parse(row.received_at) - Date.parse(rows[index]!.received_at)) / DAY);
  const odd = gaps.filter((gap) => gap < 26 || gap > 35);
  return odd.length === 1 && odd[0]! >= 52 && odd[0]! <= 70;
}

/** The rhythm of these payments, oldest first, or null when they are not one repeating payment. */
function rhythm(rows: readonly PaidReceipt[], strict: boolean): Cadence | null {
  // Two on one day are two purchases, or two plans. They are looked at by amount instead.
  if (new Set(rows.map(day)).size !== rows.length) return null;
  if (missesOne(rows)) return "monthly";
  const points = rows.map((row) => ({ at: new Date(row.received_at) }));
  const every = detectCadence(points);
  if (!every) return null;
  if (strict && points.some((_, index) => index > 1 && detectCadence(points.slice(index - 2, index + 1)) !== every)) return null;
  const amounts = rows.map(({ money }) => money.minor);
  // A weekly shop is a habit, not a bill, unless it always costs the same.
  if (every === "weekly") return new Set(amounts).size === 1 ? every : null;
  // The newest may have jumped. The ones before it have to be alike.
  const before = amounts.slice(0, -1);
  const usual = middle(before);
  return before.every((amount) => amount * 2 >= usual && amount <= usual * 2) ? every : null;
}

function describe(rows: readonly PaidReceipt[], every: Cadence, key: string, now: Date): RecurringPayment | null {
  const last = rows.at(-1)!, before = rows.at(-2)!;
  const on = day(last);
  const nextOn = nextCycle(on, every, Number(on.slice(8)));
  if (now.getTime() - new Date(`${nextOn}T00:00:00`).getTime() > LATE_DAYS[every] * DAY) return null;
  const more = last.money.minor - before.money.minor;
  const { currency } = last.money;
  return {
    key, shop: last.shop || last.sender, every, last: last.money, nextOn,
    up: more > 0 ? { currency, minor: more } : null,
    rise: evaluatePriceRise(rows.map((row) => ({ at: new Date(row.received_at), minor: row.money.minor, receiptKey: row.thread_ref, label: row.shop })), currency, now),
    payments: [...rows].reverse(),
  };
}

const urgency = ({ up, rise }: RecurringPayment) => (rise ? 2 : up ? 1 : 0);

const inOrder = (rows: readonly PaidReceipt[]) => [...rows].sort((a, b) => Date.parse(a.received_at) - Date.parse(b.received_at));

function plansOf(shop: string, paid: readonly PaidReceipt[], now: Date): RecurringPayment[] {
  const all = inOrder(paid);
  const every = rhythm(all, false);
  if (every) return [describe(all, every, `pattern:${shop}`, now)].filter((one) => one !== null);
  // One shop can hold several plans, or a plan beside ordinary purchases. Each plan keeps its own amount.
  return [...new Set(all.map(({ money }) => money.minor))].flatMap((minor) => {
    const same = all.filter((row, index) => row.money.minor === minor && all.findIndex((other) => other.money.minor === minor && day(other) === day(row)) === index);
    const each = rhythm(same, true);
    return (each && describe(same, each, `pattern:${shop}|${minor}`, now)) || [];
  });
}

/** About a month apart: a payment made by hand each month moves by a few days. */
const aboutAMonth = (a: PaidReceipt, b: PaidReceipt) => {
  const days = (Date.parse(b.received_at) - Date.parse(a.received_at)) / DAY;
  return days >= 24 && days <= 38;
};

/**
 * What may be a monthly payment, though there is too little to say so: every payment of about this amount at
 * the shop came a month after the last. A shop the owner mostly buys other things from is left out, and so is
 * one that gave money back.
 */
function maybeMonthly(shop: string, free: readonly PaidReceipt[], refunds: readonly MonthReceipt[], now: Date): RecurringPayment[] {
  const all = inOrder(free);
  return [...new Set(all.map(({ money }) => money.minor))].flatMap((minor) => {
    const alike = all.filter(({ money }) => Math.abs(money.minor - minor) * 20 <= minor);
    const same = alike.every(({ money }) => money.minor === minor);
    if (alike.length < 2 || alike.at(-1)!.money.minor !== minor) return [];
    if (!alike.every((row, index) => !index || aboutAMonth(alike[index - 1]!, row))) return [];
    if (alike.length !== all.length && (!same || alike.length * 2 < all.length)) return [];
    if (refunds.some((row) => Date.parse(row.received_at) >= Date.parse(alike[0]!.received_at))) return [];
    const one = describe(alike, "monthly", `pattern:${shop}|${minor}`, now);
    return one ? [{ ...one, maybe: true as const }] : [];
  });
}

/**
 * The names the owner's choice about a payment may be saved under. A plan is known by its amount while it is new
 * or its shop sells other things too, and by the shop alone after that.
 */
export function savedNames({ key, payments, maybe }: Pick<RecurringPayment, "key" | "payments" | "maybe">): string[] {
  const shop = key.split("|").slice(0, 2).join("|");
  return [...new Set([key, ...(maybe ? [shop] : []), ...payments.map(({ money }) => `${shop}|${money.minor}`)])];
}

/** Every repeating payment in these receipts, and the ones that only may repeat: what went up most over its usual first, then what is due soonest. */
export function findRecurring({ rows }: Pick<ReceiptMonthTotal, "rows">, now: Date): RecurringPayment[] {
  const shops = new Map<string, PaidReceipt[]>();
  const refunds = new Map<string, MonthReceipt[]>();
  for (const row of rows) {
    const name = shopName(row.shop || row.sender);
    if (row.refund) refunds.set(name, [...(refunds.get(name) ?? []), row]);
    if (row.added || row.not_counted || row.refund || !row.money || row.money.minor <= 0 || !name) continue;
    const key = `${name}|${row.money.currency === "$" ? "USD" : row.money.currency}`;
    shops.set(key, [...(shops.get(key) ?? []), row as PaidReceipt]);
  }
  const found = [...shops].flatMap(([shop, paid]) => plansOf(shop, paid, now));
  // Google bills one plan as Google in one month and as Google Play in another. The plan keeps the name it
  // started with, so what the owner saved about it, like taking it off the list, still finds it.
  for (const [google, paid] of shops) {
    const play = google.replace("google", "google play");
    const played = google.startsWith("google|") ? shops.get(play) : undefined;
    if (!played) continue;
    const free = (rows: readonly PaidReceipt[]) => rows.filter((row) => !found.some(({ payments }) => payments.includes(row)));
    // The key is the one the plan would have under its first name alone, so it stays as months pass.
    const together = (rows: readonly PaidReceipt[]) => plansOf(google, rows, now).map((plan) => {
      const [name, own] = played.includes(plan.payments.at(-1)!) ? [play, played] : [google, paid];
      const only = own.every((row) => plan.payments.includes(row)) || rhythm(inOrder(own), false);
      return { ...plan, key: only ? `pattern:${name}` : `pattern:${name}|${plan.last.minor}` };
    });
    // A plan already found under one name may have begun under the other, at the same price.
    for (const [index, plan] of found.entries()) {
      const others = plan.key.startsWith(`pattern:${google}`) ? played : plan.key.startsWith(`pattern:${play}`) ? paid : [];
      const earlier = free(others).filter(({ money }) => plan.payments.some((row) => row.money.minor === money.minor));
      const whole = earlier.length && together([...plan.payments, ...earlier]).find(({ payments }) =>
        payments.length > plan.payments.length && plan.payments.every((row) => payments.includes(row)));
      if (whole) found[index] = whole;
    }
    const left = [free(paid), free(played)];
    if (left.every((rows) => rows.length)) {
      found.push(...together(left.flat()).filter(({ key }) => !found.some((plan) => plan.key === key)));
    }
  }
  for (const [shop, paid] of shops) {
    const free = paid.filter((row) => !found.some(({ payments }) => payments.includes(row)));
    found.push(...maybeMonthly(shop, free, refunds.get(shop.split("|")[0]!) ?? [], now));
  }
  return found.sort((a, b) => urgency(b) - urgency(a) || a.nextOn.localeCompare(b.nextOn) || a.shop.localeCompare(b.shop));
}

export const everyLabel: Record<Cadence, string> = { weekly: "Weekly", monthly: "Monthly", quarterly: "Every 3 months", yearly: "Yearly" };

/** "Jan 12" */
export const shortDay = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** "Monthly · next Jan 12", or that it was expected when its day has passed. One that is not sure has no next day. */
export const whenCopy = ({ every, nextOn, maybe, payments }: RecurringPayment, now: Date) => maybe
  ? `Paid ${payments.slice(0, 2).map(({ received_at }) => shortDay(isoDate(new Date(received_at)))).reverse().join(" and ")}`
  : `${everyLabel[every]} · ${nextOn < isoDate(now) ? "expected" : "next"} ${shortDay(nextOn)}`;
