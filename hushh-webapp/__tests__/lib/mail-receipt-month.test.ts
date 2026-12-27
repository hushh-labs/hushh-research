/** Several mailboxes added up as one: a purchase that reached two of them counts once. */
import { describe, expect, it } from "vitest";

import { applyAnswers } from "@/lib/mail/mail-receipt-answers";
import { addMailboxes, countedCopy, monthTotalCopy, receiptMath, type ReceiptMonth } from "@/lib/mail/mail-receipt-month";

type Row = ReceiptMonth["rows"][number];
const work = { account: "work", connection: "work", address: "work@example.test" };
const home = { account: "home", connection: "home", address: "home@example.test" };
let made = 0;
const row = (over: Partial<Row> = {}): Row => ({
  source: `ms1.receipt-${String(++made).padStart(12, "0")}`, thread_ref: `t${made}`, shop: "Fernbank Books", sender: "Fernbank Books", subject: `Receipt ${made}`,
  received_at: "2026-12-20T12:00:00Z", refund: false, amount: "28.23", currency: "USD", emails: 1, numbers: [], not_counted: null, ...over,
});
/** What an agent answers for these rows. */
function month(...rows: Row[]): ReceiptMonth {
  const counted = rows.filter((each) => !each.not_counted);
  const net = new Map<string, number>();
  for (const each of counted) net.set(each.currency!, (net.get(each.currency!) ?? 0) + Number(each.amount));
  return { net: [...net].map(([currency, amount]) => ({ currency, amount: amount.toFixed(2) })), counted: counted.length, not_counted: rows.length - counted.length, partial: false, rows };
}
function add(atWork: Row[], atHome: Row[]) {
  const total = addMailboxes([{ box: work, month: month(...atWork) }, { box: home, month: month(...atHome) }]);
  // The rows shown always add up to the total, and the counts are theirs.
  const counted = total.rows.filter((each) => !each.not_counted);
  expect(counted.reduce((sum, each) => sum + each.money!.minor, 0)).toBe(total.net.reduce((sum, each) => sum + each.minor, 0));
  expect([total.counted, total.not_counted]).toEqual([counted.length, total.rows.length - counted.length]);
  return total;
}

describe("a purchase told of in two mailboxes", () => {
  it("counts once when both name the same order, and says how many emails told of it", () => {
    const total = add([row({ subject: "You paid Fernbank Books", numbers: ["FE20481", "PW91000"] })], [row({ subject: "We are packing your books", numbers: ["FE20481"] })]);
    expect(total.net).toEqual([{ currency: "USD", minor: 2823 }]);
    expect(total.rows.map((each) => each.emails)).toEqual([2]);
    expect(receiptMath(total)[0]).toEqual({ label: "1 purchase", amount: "$28.23" });
  });

  it("counts once when one email was sent on, though it has no number", () => {
    const email = { subject: "Your receipt" };
    expect(add([row(email)], [row({ ...email, received_at: "2026-12-20T12:01:00Z" })]).counted).toBe(1);
    expect(add([row(email)], [row({ ...email, received_at: "2026-12-20T15:00:00Z" })]).counted).toBe(2);
  });

  it("does the same for a refund, and never takes a refund for its purchase", () => {
    const back = { refund: true, amount: "-28.23", numbers: ["R1"] };
    expect(add([row(back)], [row(back)]).net).toEqual([{ currency: "USD", minor: -2823 }]);
    expect(add([row({ numbers: ["R1"] })], [row(back)])).toMatchObject({ counted: 2, net: [{ currency: "USD", minor: 0 }] });
  });

  it("asks once about an unclear email that reached both, so one answer cannot count twice", () => {
    const unclear = { subject: "Invoice", not_counted: "amount", amount: null, currency: null } as const;
    const total = add([row(unclear)], [row(unclear)]);
    expect(total).toMatchObject({ counted: 0, not_counted: 1 });
    const answers = Object.fromEntries(total.rows.map(({ source }) => [source, { paid: true, money: { currency: "USD", minor: 4500 }, at: "2026-12-20T12:00:00Z" }]));
    expect(applyAnswers(total, answers)).toMatchObject({ counted: 1, not_counted: 0, net: [{ currency: "USD", minor: 4500 }] });
  });

  it("asks nothing about an unclear email of a counted purchase, and still says one was cancelled", () => {
    const paid = row({ numbers: ["FE1"] });
    expect(add([row({ numbers: ["FE1"], not_counted: "repeat" })], [paid])).toMatchObject({ counted: 1, not_counted: 0 });
    expect(add([row({ numbers: ["FE1"], not_counted: "cancelled" })], [paid])).toMatchObject({ counted: 1, not_counted: 1 });
  });
});

describe("a cost the owner removes", () => {
  const removed = { paid: false, money: null, at: "2026-12-20T12:00:00Z" };

  it("leaves the sum, keeps its amount on screen, and comes back when that is undone", () => {
    const total = add([row({ subject: "Books", numbers: ["B1"] }), row({ source: "another-sealed-source", subject: "Lamp", numbers: ["L1"], amount: "10.00" })], []);
    const lamp = total.rows.find((each) => each.subject === "Lamp")!;
    const without = applyAnswers(total, { [lamp.source]: removed });
    expect(without).toMatchObject({ counted: 1, not_counted: 0, net: [{ currency: "USD", minor: 2823 }] });
    expect(without.rows.find((each) => each.subject === "Lamp")).toMatchObject({ answer: "left_out", not_counted: "removed", money: { minor: 1000 } });
    expect(applyAnswers(total, {})).toEqual(total);
  });

  it("does not change a counted cost for an old answer that said it was paid", () => {
    const total = add([row({})], []);
    expect(applyAnswers(total, { [total.rows[0]!.source]: { paid: true, money: { currency: "USD", minor: 1 }, at: removed.at } })).toEqual(total);
  });
});

describe("an answer given while only one mailbox was shown", () => {
  const at = "2026-12-20T12:00:00Z";
  it("still speaks for the purchase when both are, and is the one that Undo takes back", () => {
    const unclear = { subject: "Invoice", not_counted: "amount" } as const;
    const total = add([row(unclear)], [row({ ...unclear, source: "ms1.receipt-seen-at-home" })]);
    const answered = applyAnswers(total, { "ms1.receipt-seen-at-home": { paid: true, money: { currency: "USD", minor: 2823 }, at } });
    expect(answered).toMatchObject({ counted: 1, not_counted: 0, net: [{ currency: "USD", minor: 2823 }], rows: [{ source: "ms1.receipt-seen-at-home", box: home, answer: "paid", emails: 2 }] });
    expect(applyAnswers(total, {})).toEqual(total);
  });

  it("leaves a purchase out of both when the owner removed it in one", () => {
    const paid = { numbers: ["FE1"] };
    const total = add([row(paid)], [row({ ...paid, source: "ms1.receipt-seen-at-home" })]);
    expect(applyAnswers(total, { "ms1.receipt-seen-at-home": { paid: false, money: null, at } })).toMatchObject({ counted: 0, net: [{ minor: 0 }], rows: [{ source: "ms1.receipt-seen-at-home", box: home, answer: "left_out" }] });
  });
});

describe("two purchases stay two", () => {
  it.each([
    ["other numbers", { numbers: ["FE1"] }, { numbers: ["FE2"] }],
    ["other numbers in emails that look the same", { subject: "Your receipt", numbers: ["FE1"] }, { subject: "Your receipt", numbers: ["FE2"] }],
    ["another amount", { numbers: ["FE1"] }, { numbers: ["FE1"], amount: "30.00" }],
    ["another currency", { numbers: ["FE1"] }, { numbers: ["FE1"], currency: "EUR" }],
    ["an agent that gives no numbers", { numbers: undefined }, { numbers: undefined }],
  ])("with %s", (_, a, b) => {
    const total = addMailboxes([{ box: work, month: month(row(a)) }, { box: home, month: month(row(b)) }]);
    expect(total.counted).toBe(2);
  });

  it("when one mailbox has both, whatever the other one has", () => {
    const part = { numbers: ["FE1"] };
    expect(add([row(part), row(part)], []).counted).toBe(2);
    expect(add([row(part), row(part)], [row(part), row(part)]).counted).toBe(2);
    expect(add([row(part)], [row(part), row(part)]).counted).toBe(2);
  });
});

it("says how many receipts are there when none of them is counted", () => {
  const unclear = () => row({ not_counted: "amount" });
  expect(monthTotalCopy(add([], []))).toBe("No payments");
  expect(monthTotalCopy(add([unclear()], []))).toBe("1 receipt, not counted");
  const two = add([unclear(), unclear()], []);
  expect([monthTotalCopy(two), countedCopy(two)]).toEqual(["2 receipts, none counted", "See why 2 aren’t counted"]);
  const paid = add([row(), unclear()], []);
  expect([monthTotalCopy(paid), countedCopy(paid)]).toEqual(["$28.23", "See why 1 isn’t counted"]);
  expect(countedCopy(add([row()], []))).toBe("See what’s counted");
});

it("says there were no payments only when the whole month was read", () => {
  const empty = add([], []);
  expect(monthTotalCopy(empty)).toBe("No payments");
  expect(monthTotalCopy({ ...empty, pending: 3 })).toBe("None counted yet");
  expect(monthTotalCopy({ ...empty, partial: true })).toBe("None counted yet");
  // The costs the owner added are part of the month too.
  expect(monthTotalCopy(empty, false)).toBe("None counted yet");
  expect(monthTotalCopy({ ...empty, not_counted: 1, pending: 3 })).toBe("1 receipt, not counted");
});
