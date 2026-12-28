/** Payments that keep coming back, found by fixed rules. Every shop and amount is made up. */
import { describe, expect, it } from "vitest";

import type { MonthReceipt } from "@/lib/mail/mail-receipt-month";
import { findRecurring, savedNames, whenCopy } from "@/lib/mail/mail-receipt-recurring";

const box = { account: "work", connection: "work", address: "work@example.test" };
const NOW = new Date(2026, 11, 24, 12);
let made = 0;
const paid = (shop: string, on: string, minor: number, over: Partial<MonthReceipt> = {}): MonthReceipt => ({
  source: `ms1.receipt-${String(++made).padStart(12, "0")}`, thread_ref: `t${made}`, shop, sender: shop, subject: "Your receipt", received_at: `${on}T15:00:00Z`,
  refund: false, money: { currency: "USD", minor }, emails: 1, not_counted: null, box, ...over,
});
const monthly = (shop: string, amounts: readonly number[], date = "12") =>
  amounts.map((minor, index) => paid(shop, `2026-${String(12 - amounts.length + index + 1).padStart(2, "0")}-${date}`, minor));
const find = (...rows: MonthReceipt[]) => findRecurring({ rows }, NOW);

describe("a payment that repeats", () => {
  it("is found after three, with its rhythm and next day", () => {
    const [one, ...rest] = find(...monthly("Notely", [999, 999, 999]));
    expect(rest).toEqual([]);
    expect(one).toMatchObject({ shop: "Notely", every: "monthly", last: { currency: "USD", minor: 999 }, up: null, rise: null, nextOn: "2027-01-12" });
    expect(whenCopy(one!, NOW)).toBe("Monthly · next Jan 12");
    expect(one!.payments.map((row) => row.received_at.slice(0, 10))).toEqual(["2026-12-12", "2026-11-12", "2026-10-12"]);
  });

  it("says how much it went up, and when that is more than 20% over the usual", () => {
    expect(find(...monthly("Streambox", [1599, 1599, 1599, 1999]))[0]).toMatchObject({ up: { minor: 400 }, rise: { percent: "25.0", baselineMinor: 1599 } });
    const small = find(...monthly("Streambox", [1599, 1599, 1599, 1699]))[0]!;
    expect(small.up).toEqual({ currency: "USD", minor: 100 });
    expect(small.rise).toBeNull();
    expect(find(...monthly("Streambox", [1999, 1999, 1999, 1599]))[0]!.up).toBeNull();
  });

  it("may cost a little more or less each time, like electricity", () => {
    expect(find(...monthly("Metro Power", [8410, 9125, 7630, 8890])).map(({ shop }) => shop)).toEqual(["Metro Power"]);
  });

  it("lists what went up first, then what is due soonest", () => {
    const rows = [...monthly("Late", [500, 500, 500], "20"), ...monthly("Early", [500, 500, 500], "02"), ...monthly("Up", [500, 500, 600], "22")];
    expect(find(...rows).map(({ shop }) => shop)).toEqual(["Up", "Early", "Late"]);
  });

  it("tells two plans at one shop apart, beside ordinary purchases there", () => {
    const rows = [...monthly("Cloudbase", [1000, 1000, 1000]), ...monthly("Cloudbase", [299, 299, 299]), paid("Cloudbase", "2026-11-03", 4500)];
    expect(find(...rows).map(({ last }) => last.minor).sort((a, b) => a - b)).toEqual([299, 1000]);
  });

  it("reads one shop written two ways as one", () => {
    const rows = monthly("Notely", [999, 999, 999]);
    rows[1] = { ...rows[1]!, shop: "Notely, Inc." };
    expect(find(...rows)).toHaveLength(1);
  });
});

describe("a payment with little to go on", () => {
  it("is still monthly when one receipt is missing and the price never changed", () => {
    const on = (dates: string[], amounts: number[]) => dates.map((day, index) => paid(index ? "Google" : "Google Play", day, amounts[index]!));
    const dates = ["2026-08-12", "2026-09-12", "2026-11-12", "2026-12-12"];
    expect(find(...on(dates, [199, 199, 199, 199]))[0]).toMatchObject({ every: "monthly", nextOn: "2027-01-12" });
    expect(find(...on(["2026-09-12", "2026-11-12", "2026-12-12"], [199, 299, 249]))).toEqual([]);
  });
});

describe("three app store payments with a month missing", () => {
  it("may repeat when the price is the same, and not when it differs or two months are missing", () => {
    const on = (months: string[], amounts = [299, 299, 299], shop = "Apple") => find(...months.map((month, index) => paid(shop, `2026-${month}-12`, amounts[index]!))).map(({ maybe }) => maybe);
    expect(on(["09", "11", "12"])).toEqual([true]);
    expect(on(["09", "11", "12"], [290, 299, 299])).toEqual([]);
    expect(on(["08", "11", "12"])).toEqual([]);
    expect(on(["09", "11", "12"], undefined, "Oak Barber")).toEqual([]);
  });
});

describe("Google and Google Play", () => {
  it("find a plan billed under both names beside a Google plan in another currency", () => {
    const mixed = ["2026-08-12", "2026-09-12", "2026-11-12", "2026-12-12"].map((on, index) => paid(index ? "Google" : "Google Play", on, 199));
    const euro = ["2026-10-03", "2026-11-03", "2026-12-03"].map((on) => paid("Google", on, 499, { money: { currency: "EUR", minor: 499 } }));
    for (const rows of [[...mixed, ...euro], [...euro, ...mixed]]) {
      expect(find(...rows).map(({ key }) => key).sort()).toEqual(["pattern:google play|USD", "pattern:google|EUR"]);
    }
  });

  it("find a plan billed under both names beside another Google plan, and count no payment twice", () => {
    const mixed = ["2026-08-12", "2026-09-12", "2026-11-12", "2026-12-12"].map((on, index) => paid(index ? "Google" : "Google Play", on, 199));
    for (const shop of ["Google", "Google Play"]) {
      const other = ["2026-10-03", "2026-11-03", "2026-12-03"].map((on) => paid(shop, on, 499));
      for (const rows of [[...mixed, ...other], [...other, ...mixed]]) {
        const plans = find(...rows);
        expect(plans.map(({ last }) => last.minor).sort()).toEqual([199, 499]);
        expect(new Set(plans.map(({ key }) => key)).size).toBe(2);
        const used = plans.flatMap(({ payments }) => payments);
        expect([used.length, new Set(used).size]).toEqual([7, 7]);
      }
    }
  });

  it.each([["Google Play", "Google"], ["Google", "Google Play"]])("keep the key of a plan begun as %s for as long as %s bills it", (first, then) => {
    const months = ["04", "05", "06", "07", "08", "09", "10", "11", "12"];
    const plans = find(...months.map((month, index) => paid(index < 3 ? first : then, `2026-${month}-12`, 199)));
    expect(plans.map(({ key, payments }) => [key, payments.length])).toEqual([[`pattern:${first.toLowerCase()}|USD`, 9]]);
  });

  it.each([["Google Play", "03", "pattern:google play|USD|199"], ["Google", "07", "pattern:google play|USD"]])(
    "keep the key of a split plan every day beside a %s plan", (shop, from, key) => {
      const months = ["03", "04", "05", "06", "07", "08", "09", "10", "11", "12"];
      const rows = [
        ...months.map((month, index) => paid(index < 3 ? "Google Play" : "Google", `2026-${month}-12`, 199)),
        ...months.filter((month) => month >= from).map((month) => paid(shop, `2026-${month}-03`, 499)),
      ];
      const keys = new Set<string | undefined>();
      for (let now = new Date(2026, 5, 5, 12); now <= NOW; now = new Date(now.getTime() + 86_400_000)) {
        const plans = findRecurring({ rows: rows.filter((row) => Date.parse(row.received_at) <= now.getTime()) }, now);
        keys.add(plans.find(({ payments }) => payments.some(({ money }) => money.minor === 199))?.key);
      }
      expect([...keys]).toEqual([key]);
    });

  it("keep the key a plan was saved with, alone or when Google bills it later", () => {
    const play = ["2026-08-12", "2026-09-12", "2026-10-12"].map((on) => paid("Google Play", on, 199));
    const later = ["2026-11-12", "2026-12-12"].map((on) => paid("Google", on, 199));
    expect(find(...play, ...later).map(({ key }) => key)).toEqual(["pattern:google play|USD"]);
    expect(find(...monthly("Google Play", [199, 199, 199])).map(({ key }) => key)).toEqual(["pattern:google play|USD"]);
  });

  it("are two plans, each under the name it was saved with, when each repeats by itself", () => {
    const on = (shop: string, day: string) => ["09", "10", "11", "12"].map((month) => paid(shop, `2026-${month}-${day}`, 199));
    expect(find(...on("Google", "05"), ...on("Google Play", "20")).map(({ key }) => key).sort())
      .toEqual(["pattern:google play|USD", "pattern:google|USD"]);
  });
});

describe("what is not a repeating payment", () => {
  it.each([
    ["purchases on no rhythm", ["2026-09-01", "2026-09-19", "2026-11-30", "2026-12-04"].map((on) => paid("Oak Lane", on, 2500))],
    ["a weekly shop that costs something else each time", ["2026-12-01", "2026-12-08", "2026-12-15", "2026-12-22"].map((on, index) => paid("Green Basket", on, 5000 + index * 731))],
    ["amounts that have nothing in common", monthly("Oak Lane", [500, 18_900, 2400, 700])],
    ["three visits with a longer wait", ["2026-09-20", "2026-10-20", "2026-12-20"].map((on) => paid("Oak Barber", on, 3000))],
    ["three visits far apart", ["2026-10-01", "2026-11-25", "2026-12-22"].map((on) => paid("Red Cinema", on, 1500))],
    ["one that stopped", ["2026-06-12", "2026-07-12", "2026-08-12", "2026-09-12"].map((on) => paid("Old Gym", on, 3000))],
    ["refunds", monthly("Notely", [999, 999, 999]).map((row) => ({ ...row, refund: true, money: { currency: "USD", minor: -999 } }))],
    ["emails that do not say they were paid", monthly("Notely", [999, 999, 999]).map((row) => ({ ...row, not_counted: "amount" as const }))],
  ])("%s", (_, rows) => expect(find(...rows)).toEqual([]));

  it("a price in one currency is never compared with another", () => {
    const rows = monthly("Notely", [999, 999, 999]);
    rows[2] = { ...rows[2]!, money: { currency: "EUR", minor: 999 } };
    expect(find(...rows).filter(({ maybe }) => !maybe)).toEqual([]);
  });
});

describe("a payment that may repeat", () => {
  const on = (shop: string, dates: readonly string[], amounts: readonly number[]) => dates.map((date, index) => paid(shop, date, amounts[index]!, { money: { currency: "INR", minor: amounts[index]! } }));
  const plan = () => on("Alder Gold", ["2026-11-05", "2026-12-07"], [500_000, 500_000]);

  it("is asked about after two, and never told as certain", () => {
    const [one, ...rest] = find(...plan());
    expect(rest).toEqual([]);
    expect(one).toMatchObject({ shop: "Alder Gold", maybe: true, last: { currency: "INR", minor: 500_000 } });
    expect(whenCopy(one!, NOW)).toBe("Paid Nov 5 and Dec 7");
  });

  it.each([
    ["nearly the same amount", on("Alder Gold", ["2026-11-05", "2026-12-07"], [500_000, 510_000])],
    ["paid by hand on other days each month", on("Alder Gold", ["2026-10-01", "2026-11-07", "2026-12-14"], [500_000, 500_000, 500_000])],
    ["beside one other purchase at the shop", [...plan(), ...on("Alder Gold", ["2026-11-20"], [1_250_000])]],
  ])("%s", (_, rows) => expect(find(...rows)).toMatchObject([{ maybe: true }]));

  it.each([
    ["another amount", on("Oak Lane", ["2026-11-05", "2026-12-07"], [500_000, 590_000])],
    ["two on one day", on("Oak Lane", ["2026-12-07", "2026-12-07"], [500, 500])],
    ["two weeks apart", on("Oak Lane", ["2026-11-20", "2026-12-07"], [500, 500])],
    ["a habit of every week", on("Oak Cafe", ["2026-11-09", "2026-11-17", "2026-11-25", "2026-12-07"], [450, 450, 450, 450])],
    ["the same price again in a month of visits", on("Oak Cafe", ["2026-11-07", "2026-11-19", "2026-12-07"], [450, 450, 450])],
    ["a shop that mostly sells other things", on("Green Basket", ["2026-11-03", "2026-11-07", "2026-11-21", "2026-11-29", "2026-12-07"], [3100, 2500, 7800, 4120, 2500])],
    ["one that has lapsed", on("Old Gym", ["2026-10-01", "2026-11-01"], [3000, 3000])],
    ["a shop that gave money back", [...plan(), paid("Alder Gold", "2026-12-09", -500_000, { refund: true })]],
    ["emails that do not say they were paid", plan().map((row) => ({ ...row, not_counted: "amount" as const }))],
  ])("is not %s", (_, rows) => expect(find(...rows)).toEqual([]));

  it("keeps the owner's answer when more payments come and the shop sells something else", () => {
    const [asked] = find(...plan());
    const third = on("Alder Gold", ["2027-01-06"], [500_000]);
    const january = new Date(2027, 0, 10, 12);
    const more = findRecurring({ rows: [...plan(), ...third] }, january);
    const beside = findRecurring({ rows: [...plan(), ...third, ...on("Alder Gold", ["2026-12-20"], [90_000])] }, january);
    for (const [now] of [more, beside]) {
      expect(now!.maybe).toBeUndefined();
      expect(savedNames(now!)).toContain(asked!.key);
    }
  });
});
