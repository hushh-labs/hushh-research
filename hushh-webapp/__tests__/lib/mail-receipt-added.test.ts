import { describe, expect, it } from "vitest";

import { answerSame, applyAdded, costDays, datedBill, editCost, newCost, reminderChoices, reminderItem, removeCost, withAdded } from "@/lib/mail/mail-receipt-added";
import type { MonthReceipt, ReceiptMonthTotal } from "@/lib/mail/mail-receipt-month";
import { receiptMath } from "@/lib/mail/mail-receipt-month";
import { findRecurring } from "@/lib/mail/mail-receipt-recurring";
import type { TrackedBill } from "@/lib/mail/receipt-tracking";

const box = { account: "work", connection: "work", address: "work@example.com" };
const now = new Date(2026, 11, 24, 12);
const usd = (minor: number) => ({ currency: "USD", minor });
const receipt = (shop: string, minor: number, on: Date, more: Partial<MonthReceipt> = {}): MonthReceipt => ({ source: `${shop} ${on.getTime()}`, thread_ref: shop, shop, sender: shop, subject: "Receipt", received_at: on.toISOString(), refund: false, emails: 1, not_counted: null, money: usd(minor), box, ...more });
const month = (rows: MonthReceipt[]): ReceiptMonthTotal => ({ rows, counted: rows.length, not_counted: 0, partial: false, net: rows.length ? [usd(rows.reduce((sum, row) => sum + row.money!.minor, 0))] : [] });
const cost = (name: string, minor: number, on: string, every: TrackedBill["frequency"] = "monthly", added = now) => newCost({ name, money: usd(minor), every, on }, added, name);
const december = (rows: MonthReceipt[], bills: TrackedBill[], nearby: MonthReceipt[] = []) => applyAdded(month(rows), bills.map((bill) => ({ bill, box })), new Date(2026, 11, 1), new Date(2027, 0, 1), now, nearby);

describe("costs the owner adds", () => {
  it("counts once its day has come, and says so in the math", () => {
    expect(december([], [cost("Rent", 120000, "2026-12-25")]).net).toEqual([]);
    const total = december([receipt("Cafe", 500, new Date(2026, 11, 3))], [cost("Rent", 120000, "2026-12-24"), cost("Paper", 300, "2026-12-01", "weekly")]);
    // The 1st, 8th, 15th and 22nd.
    expect(total).toMatchObject({ net: [usd(120000 + 1200 + 500)], counted: 6 });
    expect(receiptMath(total).map(({ label }) => label)).toEqual(["1 purchase", "5 added by you", "Total"]);
  });

  it("never counts a payment twice when its receipt comes, even in the month before", () => {
    const rent = cost("Notely", 999, "2026-12-01");
    for (const shop of ["Notely", "Notely, Inc.", "Notely Pro"]) expect(december([receipt(shop, 1099, new Date(2026, 11, 2))], [rent]).net).toEqual([usd(1099)]);
    expect(december([], [rent], [receipt("Notely", 999, new Date(2026, 10, 30))]).net).toEqual([]);
    // One receipt stands for one cost, and a far one for none.
    expect(december([receipt("Notely", 999, new Date(2026, 11, 2))], [rent, cost("Notely", 999, "2026-12-03")]).net).toEqual([usd(1998)]);
    expect(december([receipt("Notely", 999, new Date(2026, 11, 20))], [rent]).net).toEqual([usd(1998)]);
  });

  it("asks about the same amount under another name, and keeps the answer", () => {
    const rent = cost("Rent", 120000, "2026-12-01"), paid = receipt("Northfold Homes", 120000, new Date(2026, 11, 2));
    const asked = december([paid], [rent]);
    expect(asked).toMatchObject({ net: [usd(120000)], not_counted: 1 });
    expect(asked.rows.at(-1)).toMatchObject({ not_counted: "same", added: { maybe: "Northfold Homes" } });
    expect(december([paid], [answerSame(rent, "Northfold Homes", true)])).toMatchObject({ net: [usd(120000)], not_counted: 0 });
    expect(december([paid], [answerSame(rent, "Northfold Homes", false)])).toMatchObject({ net: [usd(240000)], not_counted: 0 });
  });

  it("keeps earlier months as they were after a change or a removal", () => {
    const rent = cost("Rent", 100000, "2026-10-05", "monthly", new Date(2026, 9, 5));
    const higher = editCost(rent, { name: "Rent", money: usd(130000), every: "monthly", on: "2026-12-07" }, now);
    expect(costDays(higher, "2027-02-01").map(({ on, minor }) => `${on} ${minor}`)).toEqual(["2026-10-05 100000", "2026-11-05 100000", "2026-12-07 130000", "2027-01-07 130000"]);
    const gone = removeCost(rent, now);
    expect(costDays(gone, "2027-02-01").map(({ on }) => on)).toEqual(["2026-10-05", "2026-11-05"]);
    expect(costDays({ ...gone, status: "tracking" }, "2027-01-01")).toHaveLength(3);
    // One added this month is still being set up.
    expect(costDays(editCost(cost("Gym", 100, "2026-11-02"), { name: "Gym", money: usd(200), every: "monthly", on: "2026-11-02" }, now), "2026-12-24").map(({ minor }) => minor)).toEqual([200, 200]);
  });

  it("is due at the end of a short month, and keeps its own day after it", () => {
    expect(costDays(cost("Rent", 100, "2026-01-31"), "2026-04-30").map(({ on }) => on)).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
  });

  it("is in the list once, with its receipts when there are some, and takes the owner's date", () => {
    const rows = [9, 10, 11].map((at) => receipt("Notely", 999, new Date(2026, at, 18)));
    const found = findRecurring({ rows }, now);
    const listed = withAdded(found, [cost("Notely", 999, "2026-12-01"), cost("Rent", 120000, "2026-12-01")].map((bill) => ({ bill, box })), now);
    expect(listed.map(({ shop, nextOn, payments }) => [shop, nextOn, payments.length])).toEqual([["Rent", "2027-01-01", 0], ["Notely", "2027-01-18", 3]]);
    const moved = datedBill(found[0]!, "2027-01-22", undefined, now, "x");
    expect(withAdded(found, [{ bill: moved, box }], now)[0]).toMatchObject({ nextOn: "2027-01-22", ownDate: true });
    expect(withAdded(found, [{ bill: moved, box }], new Date(2027, 0, 23))[0]).toMatchObject({ nextOn: found[0]!.nextOn });
  });

  it("offers only reminders that are still ahead", () => {
    expect(reminderChoices({ nextOn: "2026-12-27", every: "monthly" }, now)).toMatchObject({ on: "2026-12-27", choices: [{ label: "On the day" }, { label: "1 day before" }] });
    expect(reminderChoices({ nextOn: "2026-12-24", every: "monthly" }, now)).toMatchObject({ on: "2027-01-24", choices: [{}, {}, {}] });
    expect(reminderItem("pattern:notely|USD")).not.toBe(reminderItem("pattern:notely|EUR"));
    expect(reminderItem("x".repeat(200)).length).toBeLessThan(64);
  });
});
