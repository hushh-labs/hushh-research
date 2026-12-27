import { afterEach, describe, expect, it, vi } from "vitest";
import { inboxReceiptChatRunner } from "@/lib/services/inbox-receipt-chat";
import { newCost, repeatsBill } from "@/lib/mail/mail-receipt-added";
import { type ReceiptMonth, monthStart } from "@/lib/mail/mail-receipt-month";

const mocks = vi.hoisted(() => ({ inventory: vi.fn(), read: vi.fn(), answers: vi.fn(), notes: vi.fn(), guard: vi.fn() }));
vi.mock("@/lib/services/private-google-connections", () => ({ privateMailAccounts: mocks.inventory }));
vi.mock("@/lib/services/mail-inbox-service", () => ({ MailInboxService: { receiptsSince: mocks.read } }));
vi.mock("@/lib/mail/receipt-store", () => ({ receiptStoreGuard: () => mocks.guard }));
vi.mock("@/lib/mail/mail-receipt-answers", async original => ({
  ...await original<typeof import("@/lib/mail/mail-receipt-answers")>(),
  receiptAnswerStore: () => ({ read: mocks.answers }),
}));

vi.mock("@/lib/mail/mail-receipt-notes", () => ({ receiptNoteStore: () => ({ read: mocks.notes }) }));

const account = { accountId: "account", credentialId: "credential", email: "private@example.com", status: "connected", capabilities: { read: true } };
const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const query = { from_date: "2026-12-01", to_date: "2027-01-01", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, group_by: "merchant" as const, limit: 1 };
const row = (source: string, amount: string, not_counted: "amount" | null = null, currency = "USD") => ({
  source, thread_ref: "sealed-thread", shop: "Shop", sender: "secret@example.com", subject: "private email body",
  received_at: "2026-12-06T12:00:00Z", refund: amount.startsWith("-"),
  amount, currency, emails: 1, not_counted,
});
const month: ReceiptMonth = { counted: 3, not_counted: 3, partial: false,
  net: [{ currency: "USD", amount: "90.00" }, { currency: "EUR", amount: "7.00" }],
  rows: [row("purchase", "100.00"), row("refund", "-10.00"), row("foreign", "7.00", null, "EUR"),
    row("confirmed", "12.00", "amount"), row("excluded", "500.00", "amount"), row("unclear", "99.00", "amount")],
};

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });
function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-23T12:00:00Z"));
  mocks.guard.mockReturnValue(true);
  mocks.inventory.mockResolvedValue([account]);
  mocks.read.mockResolvedValue(month);
  mocks.answers.mockResolvedValue({
    confirmed: { paid: true, money: { currency: "USD", minor: 1500 }, at: "2026-12-06" },
    excluded: { paid: false, money: null, at: "2026-12-06" },
  });
  mocks.notes.mockResolvedValue({ hidden: [], filed: [], categories: null, bills: [] });
  return inboxReceiptChatRunner(session, new AbortController().signal);
}

describe("Inbox receipt chat", () => {
  it("shares one deterministic read, matches owner decisions and refund math, and sends no raw mail", async () => {
    const run = setup();
    const [spending, recent] = await Promise.all([
      run("receipt_spending", query),
      run("list_recent_receipts", { ...query, group_by: undefined, limit: 10 }),
    ]);
    expect(mocks.read).toHaveBeenCalledOnce();
    expect(mocks.read).toHaveBeenCalledWith({ account: "account", connection: "credential", address: account.email }, monthStart(new Date()), expect.any(AbortSignal), undefined);
    expect(mocks.answers).toHaveBeenCalledOnce();
    expect(spending).toMatchObject({ status: "ok", counted: 4, unclear: 1, excluded: 1, currency_totals: [
      { currency: "USD", paid_amount: "115.00", refund_amount: "10.00", net_amount: "105.00", transaction_count: 3 },
      { currency: "EUR", paid_amount: "7.00", refund_amount: "0.00", net_amount: "7.00", transaction_count: 1 },
    ] });
    expect(recent).toMatchObject({ results: expect.arrayContaining([
      expect.objectContaining({ amount: "-10.00", status: "refunded" }),
      expect.objectContaining({ amount: "15.00", status: "paid" }),
      expect.objectContaining({ amount: null, status: "excluded" }),
      expect.objectContaining({ amount: null, status: "unclear" }),
    ]) });
    for (const secret of ["secret@example.com", "private email body", "sealed-thread", "credential", "purchase"]) {
      expect(JSON.stringify([spending, recent])).not.toContain(secret);
    }
  });

  it("asks for a whole range at once, so the agent matches emails across a month end", async () => {
    const run = setup();
    const payment = { ...row("old", "2.00", null, "$"), shop: "Cafe", received_at: new Date(2026, 2, 1, 12).toISOString() };
    mocks.read.mockResolvedValue({ ...month, counted: 4, rows: [...month.rows, payment], net: [...month.net, { currency: "$", amount: "2.00" }] });
    const year = { ...query, from_date: "2026-01-15" };
    const [spending, again] = await Promise.all([run("receipt_spending", year), run("highest_receipt_spend", { ...year, group_by: undefined })]);
    expect(mocks.read).toHaveBeenCalledOnce();
    expect(mocks.read).toHaveBeenCalledWith(expect.anything(), new Date(2026, 0, 1), expect.any(AbortSignal), undefined);
    // A bare "$" in one month and US dollars in another are one total.
    expect(spending).toMatchObject({ counted: 5, partial: false, still_reading: false, truncated: true, currency_totals: [
      { currency: "USD", net_amount: "107.00" }, { currency: "EUR", net_amount: "7.00" },
    ] });
    expect(again).toMatchObject({ status: "ok" });
    await run("receipt_spending", { ...query, from_date: "2026-02-10", to_date: "2026-03-05" });
    expect(mocks.read).toHaveBeenLastCalledWith(expect.anything(), new Date(2026, 1, 1), expect.any(AbortSignal), new Date(2026, 3, 1));
  });

  it("starts the oldest month on the first day that can be asked for, and refuses a failed read", async () => {
    const run = setup();
    const payment = { ...row("prior", "2.00"), received_at: new Date(2025, 11, 23, 12).toISOString() };
    const earlier = { ...payment, received_at: new Date(2025, 11, 22, 12).toISOString() };
    mocks.read.mockResolvedValueOnce({ counted: 2, not_counted: 0, rows: [earlier, payment], net: [{ currency: "USD", amount: "4.00" }], partial: false });
    expect(await run("receipt_spending", { ...query, from_date: "2025-12-23", to_date: "2026-01-01" }))
      .toMatchObject({ counted: 1, currency_totals: [{ net_amount: "2.00" }] });
    expect(mocks.read).toHaveBeenCalledWith(expect.anything(), new Date(2025, 11, 23), expect.any(AbortSignal), new Date(2026, 0, 1));
    mocks.read.mockRejectedValueOnce(new Error("Gmail failed"));
    expect(await run("receipt_spending", { ...query, from_date: "2026-11-01" })).toMatchObject({ status: "unavailable" });
  });

  it("says when older receipts are still being read, and reads on until done or locked", async () => {
    const run = setup();
    const left = (pending: number) => ({ ...month, partial: pending > 0, pending });
    mocks.read.mockResolvedValueOnce(left(110)).mockResolvedValueOnce(left(20)).mockResolvedValueOnce(left(0));
    expect(await run("receipt_spending", { ...query, from_date: "2026-01-01" })).toMatchObject({ status: "ok", partial: true, still_reading: true });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(mocks.read).toHaveBeenCalledTimes(3);

    // It stops when nothing more can be read, and when the vault is locked.
    for (const [stop, reads] of [[() => undefined, 5], [() => mocks.guard.mockReturnValue(false), 1]] as const) {
      const next = setup();
      mocks.read.mockReset().mockResolvedValue(left(40));
      await next("receipt_spending", { ...query, from_date: "2026-01-01" });
      stop();
      await vi.advanceTimersByTimeAsync(1_200_000);
      expect(mocks.read).toHaveBeenCalledTimes(reads);
    }
  });

  it("reads on over the widest range asked for, past a busy Gmail", async () => {
    const run = setup();
    mocks.read.mockResolvedValue({ ...month, partial: true, pending: 30 });
    await run("receipt_spending", query);
    await run("receipt_spending", { ...query, from_date: "2026-01-01" });
    mocks.read.mockClear().mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce({ ...month, pending: 20 }).mockResolvedValueOnce(month);
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(mocks.read).toHaveBeenCalledTimes(3);
    expect(mocks.read).toHaveBeenLastCalledWith(expect.anything(), new Date(2026, 0, 1), expect.any(AbortSignal), undefined);
  });

  it("reports unsupported ranges and failed answer storage without a scanner", async () => {
    const run = setup();
    expect(await run("receipt_spending", { ...query, from_date: "2025-12-01" })).toMatchObject({ status: "unsupported", reason: "range_unavailable" });
    expect(mocks.read).not.toHaveBeenCalled();
    mocks.answers.mockRejectedValue(new Error("vault read failed"));
    expect(await run("receipt_spending", query)).toMatchObject({ status: "unavailable", reason: "mail_unavailable" });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("preserves partial coverage and refuses inconsistent Inbox totals", async () => {
    const run = setup();
    mocks.read.mockResolvedValue({ ...month, partial: true });
    expect(await run("receipt_spending", query)).toMatchObject({ status: "ok", partial: true });
    const broken = setup();
    mocks.read.mockResolvedValue({ ...month, net: [] });
    expect(await broken("receipt_spending", query)).toMatchObject({ status: "unavailable" });
  });

  it("lists what repeats as Receipts does, over the past year whatever range was asked, without what the owner took off", async () => {
    const run = setup();
    mocks.notes.mockResolvedValue({ hidden: ["pattern:notely|USD"], filed: [], categories: null, bills: [] });
    const paid = (shop: string, amounts: string[]) => amounts.map((amount, index) => ({ ...row(`${shop}-${index}`, amount), shop, received_at: new Date(2026, 12 - amounts.length + index, 9, 12).toISOString() }));
    const rows = [...paid("Streambox", ["15.99", "15.99", "15.99", "19.99"]), ...paid("Notely", ["9.99", "9.99", "9.99"]), ...paid("Hill Gym", ["30.00", "30.00", "30.00"]), ...paid("Cafe", ["4.00"])];
    mocks.read.mockResolvedValue({ counted: rows.length, not_counted: 0, partial: false, rows, net: [{ currency: "USD", amount: "191.93" }] });
    const recurring = { ...query, group_by: "recurring" as const, limit: 25 };
    const result = await run("receipt_spending", recurring);
    expect(result).toMatchObject({ status: "ok", group_by: "recurring", partial: false, still_reading: false, through: "2026-12-23", truncated: false });
    expect((result as { results: unknown }).results).toEqual([
      { merchant: "Streambox", every: "monthly", currency: "USD", amount: "19.99", last_date: "2026-12-09", next_date: "2027-01-09", previous_amount: "15.99", went_up: true, percent_above_usual: "25.0" },
      { merchant: "Hill Gym", every: "monthly", currency: "USD", amount: "30.00", last_date: "2026-12-09", next_date: "2027-01-09", previous_amount: "30.00", went_up: false, percent_above_usual: null },
    ]);
    expect(mocks.read).toHaveBeenCalledWith(expect.anything(), new Date(2026, 0, 1), expect.any(AbortSignal), undefined);
    expect(await run("receipt_spending", { ...recurring, limit: 1 })).toMatchObject({ truncated: true, results: [{ merchant: "Streambox" }] });
    for (const secret of ["secret@example.com", "private email body", "sealed-thread"]) expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("keeps a Google Play plan off the list after the owner took it off", async () => {
    const run = setup();
    const rows = ["Google Play", "Google Play", "Google Play", "Google"].map((shop, index) => ({ ...row(`plan-${index}`, "1.99"), shop, received_at: new Date(2026, 8 + index, 9, 12).toISOString() }));
    mocks.read.mockResolvedValue({ counted: 4, not_counted: 0, partial: false, rows, net: [{ currency: "USD", amount: "7.96" }] });
    const recurring = { ...query, group_by: "recurring" as const, limit: 25 };
    expect(await run("receipt_spending", recurring)).toMatchObject({ results: [{ every: "monthly" }] });
    mocks.notes.mockResolvedValue({ hidden: ["pattern:google play|USD"], filed: [], categories: null, bills: [] });
    expect(await inboxReceiptChatRunner(session, new AbortController().signal)("receipt_spending", recurring)).toMatchObject({ results: [] });
  });

  it("does not name a payment that only may repeat until the owner said it does", async () => {
    const run = setup();
    const rows = [10, 11].map((at) => ({ ...row(`plan-${at}`, "50.00"), shop: "Alder Gold", received_at: new Date(2026, at, 9, 12).toISOString() }));
    mocks.read.mockResolvedValue({ counted: 2, not_counted: 0, partial: false, rows, net: [{ currency: "USD", amount: "100.00" }] });
    const recurring = { ...query, group_by: "recurring" as const, limit: 25 };
    expect(await run("receipt_spending", recurring)).toMatchObject({ status: "ok", results: [] });
    const asked = { key: "pattern:alder gold|USD|5000", shop: "Alder Gold", every: "monthly" as const, last: { currency: "USD", minor: 5000 }, up: null, rise: null, nextOn: "2027-01-09", payments: [], maybe: true as const };
    mocks.notes.mockResolvedValue({ hidden: [], filed: [], categories: null, bills: [repeatsBill(asked, new Date(), "yes")] });
    expect(await inboxReceiptChatRunner(session, new AbortController().signal)("receipt_spending", recurring)).toMatchObject({ results: [{ merchant: "Alder Gold", every: "monthly", amount: "50.00" }] });
  });

  it("counts and lists a cost the owner added, as the screen does", async () => {
    const run = setup();
    const rent = newCost({ name: "Rent", money: { currency: "USD", minor: 120000 }, every: "monthly", on: "2026-12-01" }, new Date(), "rent");
    mocks.notes.mockResolvedValue({ hidden: [], filed: [], categories: null, bills: [rent] });
    expect(await run("receipt_spending", { ...query, limit: 10 })).toMatchObject({ counted: 5, currency_totals: [{ currency: "USD", net_amount: "1305.00" }, { currency: "EUR" }], results: expect.arrayContaining([expect.objectContaining({ merchant: "Rent", paid_amount: "1200.00" })]) });
    expect(await run("receipt_spending", { ...query, group_by: "recurring", limit: 10 })).toMatchObject({ results: [{ merchant: "Rent", amount: "1200.00", last_date: null, next_date: "2027-01-01", previous_amount: null, went_up: false }] });
  });

  it("does not release results after owner authority changes", async () => {
    const run = setup();
    mocks.answers.mockImplementation(async () => { mocks.guard.mockReturnValue(false); return {}; });
    expect(await run("receipt_spending", query)).toMatchObject({ status: "unavailable" });
  });

  it("names the mailbox of each receipt and what each adds up to, when there are several", async () => {
    const run = setup();
    mocks.inventory.mockResolvedValue([
      account,
      { ...account, accountId: "home", credentialId: "home", email: "home@example.com" },
      { ...account, accountId: "old", credentialId: "old", email: "old@example.com", status: "needs_reauth" },
    ]);
    const only = (source: string, amount: string, shop: string) => ({ ...month, counted: 1, not_counted: 0, net: [{ currency: "USD", amount }], rows: [{ ...row(source, amount), shop }] });
    mocks.read.mockImplementation(async (box: { connection: string }) => box.connection === "home" ? only("b", "31.00", "Lyft") : only("a", "20.00", "Uber"));
    expect(await run("receipt_spending", { ...query, limit: 10 })).toMatchObject({ partial: true, currency_totals: [{ net_amount: "51.00" }], mailboxes: [
      { mailbox: "private@example.com", read: true, currency_totals: [{ net_amount: "20.00" }] },
      { mailbox: "home@example.com", read: true, currency_totals: [{ net_amount: "31.00" }] },
      { mailbox: "old@example.com", read: false, currency_totals: [] },
    ] });
    expect(await run("list_recent_receipts", { ...query, group_by: undefined, limit: 10 })).toMatchObject({ results: expect.arrayContaining([
      expect.objectContaining({ merchant: "Uber", mailbox: "private@example.com" }),
      expect.objectContaining({ merchant: "Lyft", mailbox: "home@example.com" }),
    ]) });

    // One address connected twice cannot be told apart. The total still stands.
    const twice = setup();
    mocks.inventory.mockResolvedValue([account, { ...account, accountId: "again", credentialId: "again" }]);
    mocks.read.mockImplementation(async () => only("a", "20.00", "Uber"));
    const result = await twice("receipt_spending", query);
    expect(result).toMatchObject({ status: "ok" });
    expect(result).not.toHaveProperty("mailboxes");
  });
});
