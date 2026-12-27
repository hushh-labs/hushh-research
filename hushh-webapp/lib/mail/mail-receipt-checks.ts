import { reminderItem } from "./mail-receipt-added";
import { signedMoney, type Money, type MonthReceipt } from "./mail-receipt-month";
import { beside, shopName, shortDay, type PaidReceipt, type RecurringPayment } from "./mail-receipt-recurring";
import { type Cadence, isoDate, nextCycle } from "./receipt-cadence";
import { priceRiseSentence } from "./receipt-price-rise";

/**
 * What the owner may want to act on among the payments that repeat: what is due soon, what is paid for twice,
 * and what could cost less. Found by fixed rules in the receipts already read. No model is asked. Each is a
 * question for the owner, so none of them changes a total.
 */
export type RecurringCheck = {
  /** Names it in the owner's saved choices. New facts, like another price, make another one. */
  id: string;
  title: string;
  reason: string;
  /** The payments it is about. */
  payments: readonly RecurringPayment[];
};
export type DuePayment = { payment: RecurringPayment; on: string };

export const DUE_DAYS = 14;
const DAY = 86_400_000;
/** The same charge again this soon is more likely a mistake than the next payment. */
const AGAIN_DAYS = 3;
/** A charge longer ago than this is no longer worth asking about. */
const RECENT_DAYS = 60;
const A_YEAR: Record<Cadence, number> = { weekly: 52, monthly: 12, quarterly: 4, yearly: 1 };

/** Shops that bill for other companies. Two payments there are seldom one plan. */
const SELLS_FOR_OTHERS = new Set(["amazon", "apple", "google", "google play", "microsoft", "paypal"]);
/** Services where one mostly does the job of another. Only whole names count, so a look-alike is never taken for one. */
const KINDS: readonly { name: string; shops: ReadonlySet<string> }[] = [
  { name: "music", shops: new Set(["spotify", "apple music", "youtube music", "amazon music", "tidal", "deezer", "pandora", "qobuz"]) },
  { name: "video", shops: new Set(["netflix", "hulu", "disney", "hbo max", "paramount", "peacock", "amazon prime video", "prime video", "apple tv", "crunchyroll", "youtube"]) },
  { name: "cloud storage", shops: new Set(["dropbox", "google one", "icloud", "onedrive", "pcloud"]) },
  { name: "password manager", shops: new Set(["1password", "lastpass", "dashlane", "bitwarden", "nordpass"]) },
  { name: "VPN", shops: new Set(["nordvpn", "expressvpn", "surfshark", "proton vpn", "mullvad"]) },
];
const plain = (currency: string) => (currency === "$" ? "USD" : currency);
/** "Paramount+ Premium" is Paramount. */
const serviceName = (shop: string) => shopName(shop).replace(/ (?:premium|plus|pro|basic|standard|family|individual|subscription|membership)\b/g, "").replace(/ com$/, "").trim();
const at = (row: PaidReceipt) => Date.parse(row.received_at);
const dayOf = (row: PaidReceipt) => isoDate(new Date(row.received_at));
/** What the next one should cost. */
export const nextCost = ({ last, usual }: RecurringPayment): Money => usual ?? last;
const yearly = (payment: RecurringPayment): Money => ({ ...nextCost(payment), minor: nextCost(payment).minor * A_YEAR[payment.every] });
/** Mostly for the same thing: one name, or the longer name of a plan. */
function onePlan(a: RecurringPayment, b: RecurringPayment): boolean {
  const [x, y] = [shopName(a.shop), shopName(b.shop)];
  if (!x || !y || x === y || SELLS_FOR_OTHERS.has(x) || SELLS_FOR_OTHERS.has(y)) return false;
  return plain(a.last.currency) === plain(b.last.currency) && serviceName(a.shop) === serviceName(b.shop);
}
const idOf = (kind: string, ...parts: readonly (string | number)[]) => `check:${kind}:${reminderItem([...parts].sort().join("\n"))}`;
const listed = (words: readonly string[]) => (words.length < 3 ? words.join(" and ") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);

/** Every payment expected from today on in the next days, soonest first. One paid for twice is due twice. */
export function dueSoon(found: readonly RecurringPayment[], rows: readonly MonthReceipt[], now: Date, days = DUE_DAYS): DuePayment[] {
  const from = isoDate(now), end = isoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
  return found.flatMap((payment) => {
    const starts = [payment.nextOn];
    const twin = beside(payment, rows)?.at(-1);
    if (twin) starts.push(nextCycle(dayOf(twin), payment.every, Number(dayOf(twin).slice(8))));
    return starts.flatMap((first) => {
      const due: DuePayment[] = [];
      // A weekly one comes more than once.
      for (let on = first; on <= end; on = nextCycle(on, payment.every, Number(first.slice(8)))) if (on >= from) due.push({ payment, on });
      return due;
    });
  }).sort((a, b) => a.on.localeCompare(b.on) || a.payment.shop.localeCompare(b.payment.shop));
}

/** One sum for each currency. Currencies are never added together. */
export function addMoney(sums: readonly Money[]): Money[] {
  const net = new Map<string, number>();
  for (const { currency, minor } of sums) net.set(plain(currency), (net.get(plain(currency)) ?? 0) + minor);
  return [...net].map(([currency, minor]) => ({ currency, minor }));
}
export const sumCopy = (sums: readonly Money[]) => addMoney(sums).map(signedMoney).join(", ");

/** What it all costs in a month. A yearly payment is a twelfth of itself. */
export const eachMonth = (found: readonly RecurringPayment[], rows: readonly MonthReceipt[]): Money[] =>
  addMoney(found.flatMap((payment) => (beside(payment, rows) ? [yearly(payment), yearly(payment)] : [yearly(payment)])))
    .map(({ currency, minor }) => ({ currency, minor: Math.round(minor / 12) }));

function chargedAgain(payment: RecurringPayment, rows: readonly MonthReceipt[], now: Date): RecurringCheck | null {
  if (!payment.payments.length) return null;
  const name = shopName(payment.shop);
  const same = rows.filter((row): row is PaidReceipt => Boolean(row.money) && !row.not_counted && !row.refund && !row.added
    && row.money!.minor === payment.last.minor && plain(row.money!.currency) === plain(payment.last.currency) && shopName(row.shop || row.sender) === name)
    .sort((a, b) => at(a) - at(b));
  const second = same.findLastIndex((row, index) => index > 0 && at(row) - at(same[index - 1]!) <= AGAIN_DAYS * DAY && now.getTime() - at(row) <= RECENT_DAYS * DAY);
  if (second < 0) return null;
  const [one, two] = [same[second - 1]!, same[second]!];
  // Money that came back since then settles it.
  if (rows.some((row) => row.refund && Date.parse(row.received_at) >= at(one) && shopName(row.shop || row.sender) === name)) return null;
  const days = [...new Set([dayOf(one), dayOf(two)])].map(shortDay);
  return {
    id: idOf("again", one.source, two.source), title: `${payment.shop} may have charged you twice`,
    reason: `${signedMoney(payment.last)} ${days.length === 1 ? `two times on ${days[0]}` : `on ${listed(days)}`}. If one is a mistake, ask for it back.`, payments: [payment],
  };
}

/** Paid for twice first, then what went up, then services that do the same job. */
export function recurringChecks(found: readonly RecurringPayment[], rows: readonly MonthReceipt[], now: Date): RecurringCheck[] {
  const twice: RecurringCheck[] = [], up: RecurringCheck[] = [], alike: RecurringCheck[] = [];
  const paired = new Set<RecurringPayment>();
  // One whose day has passed may have ended, or been replaced by the other.
  const live = found.filter(({ nextOn }) => nextOn >= isoDate(now));
  for (const payment of found) {
    const { key, shop, last, rise } = payment;
    const twin = beside(payment, rows);
    if (twin) {
      const days = [...new Set([payment.payments[0]!, twin.at(-1)!].sort((a, b) => at(a) - at(b)).map(dayOf))].map(shortDay);
      twice.push({ id: idOf("twice", key, last.minor), title: `You pay ${shop} twice a month`, payments: [payment],
        reason: `${signedMoney(last)} each time, last ${days.length === 1 ? `two times on ${days[0]}` : `on ${listed(days)}`}. If you only need one, you’d save about ${signedMoney(yearly(payment))} a year.` });
    } else {
      const again = chargedAgain(payment, rows, now);
      if (again) twice.push(again);
    }
    if (rise) {
      const more = (rise.latestMinor - rise.baselineMinor) * A_YEAR[payment.every];
      up.push({ id: idOf("up", key, rise.latestMinor), title: `${shop} costs more than usual`, payments: [payment],
        reason: `${priceRiseSentence(shop, rise)}${payment.every === "yearly" ? "" : ` If it stays there, that’s about ${signedMoney({ currency: rise.currency, minor: more })} more a year.`}` });
    }
  }
  live.forEach((one, index) => {
    if (paired.has(one)) return;
    const other = live.slice(index + 1).find((each) => !paired.has(each) && onePlan(one, each));
    if (!other) return;
    paired.add(one).add(other);
    const least = [yearly(one), yearly(other)].sort((a, b) => a.minor - b.minor)[0]!;
    twice.push({ id: idOf("same", one.key, other.key), title: `${one.shop} and ${other.shop} may be one service`, payments: [one, other],
      reason: `If you only need one, you’d save at least about ${signedMoney(least)} a year.` });
  });
  for (const { name, shops } of KINDS) {
    // Two for one service are asked about above.
    const some = live.filter((payment, index) => shops.has(serviceName(payment.shop)) && live.findIndex((other) => serviceName(other.shop) === serviceName(payment.shop)) === index);
    if (some.length < 2) continue;
    const cost = addMoney(some.map(yearly)).map(({ currency, minor }) => ({ currency, minor: Math.round(minor / 12) }));
    alike.push({ id: idOf("kind", name, ...some.map(({ shop }) => serviceName(shop))), title: `You pay for ${some.length} ${name} services`, payments: some,
      reason: `${listed(some.map(({ shop }) => shop))}, about ${sumCopy(cost)} a month together. Do you use them all?` });
  }
  return [...twice, ...up, ...alike];
}

/** Said beside the button that opens them: "3 due soon, 1 to check". */
export const recurringHint = (due: number, checks: number): string | null =>
  [due ? `${due} due soon` : null, checks ? `${checks} to check` : null].filter(Boolean).join(", ") || null;
