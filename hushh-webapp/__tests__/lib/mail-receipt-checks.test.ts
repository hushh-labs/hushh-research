/** What is due soon, paid for twice, or could cost less. Shops and amounts are made up, but for the services compared by name. */
import { describe, expect, it } from "vitest";

import { dueSoon, eachMonth, nextCost, recurringChecks, recurringHint, sumCopy } from "@/lib/mail/mail-receipt-checks";
import type { MonthReceipt } from "@/lib/mail/mail-receipt-month";
import { findRecurring } from "@/lib/mail/mail-receipt-recurring";

const box = { account: "work", connection: "work", address: "work@example.test" };
const NOW = new Date(2026, 11, 24, 12);
let made = 0;
const paid = (shop: string, on: string, minor: number, over: Partial<MonthReceipt> = {}): MonthReceipt => ({
  source: `ms1.receipt-${String(++made).padStart(12, "0")}`, thread_ref: `t${made}`, shop, sender: shop, subject: "Your receipt", received_at: `${on}T15:00:00Z`,
  refund: false, money: { currency: "USD", minor }, emails: 1, not_counted: null, box, ...over,
});
const each = (shop: string, minor: number, date: string, over: Partial<MonthReceipt> = {}) => ["09", "10", "11", "12"].map((month) => paid(shop, `2026-${month}-${date}`, minor, over));
const read = (rows: MonthReceipt[], now = NOW) => {
  const all = findRecurring({ rows }, now), found = all.filter(({ maybe }) => !maybe);
  return { all, found, due: dueSoon(found, rows, now), checks: recurringChecks(found, rows, now), month: sumCopy(eachMonth(found, rows)) };
};

describe("payments due soon", () => {
  it("are those in the next 14 days, soonest first, with one sum for each currency", () => {
    const { due } = read([...each("Late", 700, "20"), ...each("Notely", 999, "03"), ...each("Gridline", 2000, "01"), ...each("Baker", 500, "02", { money: { currency: "EUR", minor: 500 } })]);
    expect(due.map(({ payment, on }) => `${payment.shop} ${on}`)).toEqual(["Gridline 2027-01-01", "Baker 2027-01-02", "Notely 2027-01-03"]);
    expect(sumCopy(due.map(({ payment }) => payment.last))).toBe("$29.99, €5");
    expect([recurringHint(3, 2), recurringHint(1, 0), recurringHint(0, 1), recurringHint(0, 0)]).toEqual(["3 due soon, 2 to check", "1 due soon", "1 to check", null]);
  });

  it("count a weekly one each time, and leave out one whose day has passed", () => {
    const weekly = ["2026-12-01", "2026-12-08", "2026-12-15", "2026-12-22"].map((on) => paid("Paper", on, 300));
    expect(read(weekly).due.map(({ on }) => on)).toEqual(["2026-12-29", "2027-01-05"]);
    const passed = read(["09", "10", "11"].map((month) => paid("Notely", `2026-${month}-20`, 999)));
    expect([passed.found.length, passed.due.length]).toEqual([1, 0]);
  });
});

describe("one service paid for twice", () => {
  it("is found on two days of the month, listed once, and due and summed twice", () => {
    const { all, due, checks, month } = read([...each("Notely", 1000, "03"), ...each("Notely", 1000, "17")]);
    expect(all).toHaveLength(1);
    expect(checks).toMatchObject([{ title: "You pay Notely twice a month", reason: "$10 each time, last on Dec 3 and Dec 17. If you only need one, you’d save about $120 a year." }]);
    expect(due.map(({ on }) => on)).toEqual(["2027-01-03"]);
    expect(month).toBe("$20");
  });

  it("is found on the same day of the month", () => {
    const { all, checks, due } = read([...each("Notely", 1000, "03"), ...each("Notely", 1000, "03")]);
    expect(all).toHaveLength(1);
    expect(checks.map(({ title }) => title)).toEqual(["You pay Notely twice a month"]);
    expect(due).toHaveLength(2);
  });

  it("is not a payment every two or four weeks, nor one that moved to another day", () => {
    const every = (days: number, count: number) => Array.from({ length: count }, (_, index) => paid("Gym", new Date(Date.UTC(2026, 11, 22) - index * days * 86_400_000).toISOString().slice(0, 10), 1000));
    for (const rows of [every(14, 14), every(14, 9), every(28, 8)]) expect(read(rows).checks).toEqual([]);
    const moved = [...["04", "05", "06", "07"].map((month) => paid("Notely", `2026-${month}-03`, 1000)), ...each("Notely", 1000, "17")];
    expect(read(moved).checks).toEqual([]);
  });

  it("is found under a plan's longer name, not under a look-alike or a store's other name", () => {
    expect(read([...each("Notely", 1000, "03"), ...each("Notely Premium", 1500, "17")]).checks).toMatchObject([{ title: "Notely and Notely Premium may be one service", reason: "If you only need one, you’d save at least about $120 a year." }]);
    expect(read([...each("Oak Lane", 1000, "03"), ...each("Oak Lane Flowers", 1500, "17")]).checks).toEqual([]);
    expect(read([...each("Apple", 1000, "03"), ...each("Apple Premium", 1500, "17")]).checks).toEqual([]);
  });

  it("is not a plan that took the place of one that ended", () => {
    const ended = ["08", "09", "10", "11"].map((month) => paid("Notely", `2026-${month}-20`, 1000));
    expect(read([...ended, ...each("Notely Premium", 1500, "17")]).checks).toEqual([]);
  });
});

describe("one charge made twice", () => {
  const plan = () => each("Notely", 999, "12");
  it("is asked about, until the money comes back", () => {
    const again = [...plan(), paid("Notely", "2026-12-13", 999)];
    expect(read(again).checks).toMatchObject([{ title: "Notely may have charged you twice", reason: "$9.99 on Dec 12 and Dec 13. If one is a mistake, ask for it back." }]);
    expect(read([...again, paid("Notely", "2026-12-15", -999, { refund: true })]).checks).toEqual([]);
  });

  it("is not another amount, an unclear receipt, or one long ago", () => {
    expect(read([...plan(), paid("Notely", "2026-12-13", 500)]).checks).toEqual([]);
    expect(read([...plan(), paid("Notely", "2026-12-13", 999, { not_counted: "repeat" })]).checks).toEqual([]);
    expect(read([...plan(), paid("Notely", "2026-09-13", 999)]).checks).toEqual([]);
  });
});

describe("what could cost less", () => {
  it("says what a higher price adds up to in a year", () => {
    const rows = [1500, 1500, 1500, 2000].map((minor, index) => paid("Streambox", `2026-${String(index + 9).padStart(2, "0")}-12`, minor));
    expect(read(rows).checks).toMatchObject([{ title: "Streambox costs more than usual", reason: "Streambox is $20, up 33.3% from your usual $15. If it stays there, that’s about $60 more a year." }]);
  });

  it("is not a missed payment caught up on, and the next one costs the usual", () => {
    const on = (last: number) => ["07", "08", "09", "10", "12"].map((month, index) => paid("Streambox", `2026-${month}-03`, index === 4 ? last : 1500));
    const both = read(on(3000));
    expect([both.checks, both.found[0]!.up, both.month, nextCost(both.due[0]!.payment)]).toEqual([[], null, "$15", { currency: "USD", minor: 1500 }]);
    // Any other higher price is still one.
    expect(read(on(2900)).checks).toHaveLength(1);
  });

  it("asks about services that do the same job, by their whole names", () => {
    const { checks } = read([...each("Spotify", 1199, "03"), ...each("Tidal", 1099, "05"), ...each("Netflix", 1799, "09")]);
    expect(checks).toMatchObject([{ title: "You pay for 2 music services", reason: "Spotify and Tidal, about $22.98 a month together. Do you use them all?" }]);
    expect(read([...each("Spotify", 1199, "03"), ...each("Tidal Waves Pool", 1099, "05")]).checks).toEqual([]);
  });

  it("asks again only when the facts change", () => {
    const id = (rows: MonthReceipt[]) => read(rows).checks[0]!.id;
    const two = () => [...each("Spotify", 1199, "03"), ...each("Tidal", 1099, "05")];
    expect(id(two())).toBe(id(two().reverse()));
    expect(id([...two(), ...each("Deezer", 1099, "09")])).not.toBe(id(two()));
  });
});
