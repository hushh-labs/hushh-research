import { afterEach, describe, expect, it, vi } from "vitest";
import { inboxReceiptChatRunner } from "@/lib/services/inbox-receipt-chat";
import { type ReceiptMonth, monthStart } from "@/lib/mail/mail-receipt-month";

const mocks = vi.hoisted(() => ({ inventory: vi.fn(), read: vi.fn(), answers: vi.fn(), guard: vi.fn() }));
vi.mock("@/lib/services/private-google-connections", () => ({ privateMailAccounts: mocks.inventory }));
vi.mock("@/lib/services/mail-inbox-service", () => ({ MailInboxService: { receiptsSince: mocks.read } }));
vi.mock("@/lib/mail/receipt-store", () => ({ receiptStoreGuard: () => mocks.guard }));
vi.mock("@/lib/mail/mail-receipt-answers", async original => ({
  ...await original<typeof import("@/lib/mail/mail-receipt-answers")>(),
  receiptAnswerStore: () => ({ read: mocks.answers }),
}));

const account = { accountId: "account", credentialId: "credential", email: "private@example.com", status: "connected", capabilities: { read: true } };
const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const query = { from_date: "2026-12-01", to_date: "2027-01-01", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, group_by: "merchant" as const, limit: 1 };
const row = (source: string, amount: string, not_counted: "amount" | null = null, currency = "USD") => ({
  source, thread_ref: "sealed-thread", shop: "Shop", sender: "secret@example.com", subject: "private email body",
  received_at: "2026-12-06T12:00:00Z", unread: false, starred: false, refund: amount.startsWith("-"),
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
    expect(mocks.read).toHaveBeenCalledWith({ account: "account", connection: "credential", address: account.email }, monthStart(new Date()), expect.any(AbortSignal));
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

  it("reads 12 calendar months once across overlapping requests and totals before truncation", async () => {
    const run = setup();
    mocks.read.mockImplementation(async (_box, first: Date) => {
      if (first.getMonth() === 11) return month;
      const payment = { ...row("old", "2.00"), shop: "Cafe", received_at: new Date(2026, first.getMonth(), 1, 12).toISOString() };
      return { counted: 1, not_counted: 0, rows: [payment], net: [{ currency: "USD", amount: "2.00" }], partial: first.getMonth() === 4 };
    });
    const [year, march] = await Promise.all([
      run("receipt_spending", { ...query, from_date: "2026-01-01" }),
      run("receipt_spending", { ...query, from_date: "2026-03-01", to_date: "2026-04-01" }),
    ]);
    expect(mocks.read).toHaveBeenCalledTimes(12);
    expect(mocks.answers).toHaveBeenCalledOnce();
    expect(mocks.read).toHaveBeenCalledWith(expect.anything(), new Date(2026, 2, 1), expect.any(AbortSignal), new Date(2026, 3, 1));
    expect(year).toMatchObject({ counted: 15, partial: true, truncated: true, currency_totals: [
      { currency: "USD", net_amount: "127.00" }, { currency: "EUR", net_amount: "7.00" },
    ] });
    expect(march).toMatchObject({ counted: 1, partial: false, currency_totals: [{ net_amount: "2.00" }] });
  });

  it("filters the oldest month to the requested days and refuses a failed month", async () => {
    const run = setup();
    const payment = { ...row("prior", "2.00"), received_at: new Date(2025, 11, 23, 12).toISOString() };
    const earlier = { ...payment, received_at: new Date(2025, 11, 22, 12).toISOString() };
    mocks.read.mockResolvedValueOnce({ counted: 2, not_counted: 0, rows: [earlier, payment], net: [{ currency: "USD", amount: "4.00" }], partial: false });
    expect(await run("receipt_spending", { ...query, from_date: "2025-12-23", to_date: "2026-01-01" }))
      .toMatchObject({ counted: 1, currency_totals: [{ net_amount: "2.00" }] });
    mocks.read.mockResolvedValueOnce(month).mockRejectedValueOnce(new Error("Gmail failed"));
    expect(await run("receipt_spending", { ...query, from_date: "2026-11-01" })).toMatchObject({ status: "unavailable" });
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

  it("does not release results after owner authority changes", async () => {
    const run = setup();
    mocks.answers.mockImplementation(async () => { mocks.guard.mockReturnValue(false); return {}; });
    expect(await run("receipt_spending", query)).toMatchObject({ status: "unavailable" });
  });
});
