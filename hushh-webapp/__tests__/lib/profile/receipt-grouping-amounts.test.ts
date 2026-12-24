/**
 * One transaction can reach Mail as an invoice that states no amount and a payment receipt that
 * does. The grouped row keeps the verified payment amount and says which source it came from,
 * and only a confirmed payment counts toward what the owner paid.
 */

import { settledReceipt } from "@/__tests__/fixtures/receipt-proof";
import { describe, expect, it } from "vitest";

import { buildRecentReceiptRows } from "@/lib/profile/gmail-receipt-presentation";
import { summarizeMonth } from "@/lib/mail/receipt-month-summary";
import { captureReceiptSnapshot, receiptSnapshotRows } from "@/lib/mail/receipt-snapshot";
import type { ReceiptListItem } from "@/lib/services/gmail-receipts-service";

function receipt(id: number, overrides: Partial<ReceiptListItem> = {}): ReceiptListItem {
  return {
    ...settledReceipt(overrides.amount == null ? null : `${overrides.currency} ${overrides.amount}`, overrides.status),
    id,
    source_id: `gmail_live_source_${id}`,
    source_kind: "gmail_live",
    gmail_message_id: `message-${id}`,
    from_email: "billing@example.test",
    merchant_name: "Lakeview Print",
    merchant_domain: "example.test",
    order_id: null,
    subject: "Statement",
    event_type: "purchase",
    amount: null,
    currency: null,
    identifiers: [{ kind: "order", value: "LP-5301" }],
    ...overrides,
  } as ReceiptListItem;
}

describe("a transaction known by an amount-less invoice and a payment receipt", () => {
  it("keeps the verified payment amount and names its source", () => {
    const [row] = buildRecentReceiptRows([
      receipt(1, { document_kind: "invoice", amount: null, currency: null, status: null }),
      receipt(2, { document_kind: "receipt", amount: 3200, currency: "INR", status: "paid", gmail_internal_date: "2026-12-01T10:00:00Z" }),
    ], "owner");
    expect(row.primaryReceiptKey).toBe("gmail_live_source_1");
    expect(row.amount).toBe(3200);
    expect(row.currency).toBe("INR");
    expect(row.amountSourceKey).toBe("gmail_live_source_2");
    expect(row.paymentConfirmed).toBe(true);
  });

  it("prefers the amount that was paid over the amount an invoice asked for", () => {
    const [row] = buildRecentReceiptRows([
      receipt(1, { document_kind: "invoice", amount: 3200, currency: "INR", status: null }),
      receipt(2, { document_kind: "receipt", amount: 3000, currency: "INR", status: "paid" }),
    ], "owner");
    expect(row.amount).toBe(3000);
    expect(row.amountSourceKey).toBe("gmail_live_source_2");
  });

  it("never mixes one source's amount with another source's currency", () => {
    const [row] = buildRecentReceiptRows([
      receipt(1, { document_kind: "invoice", amount: 3200, currency: null, status: null }),
      receipt(2, { document_kind: "receipt", amount: null, currency: "INR", status: "paid" }),
    ], "owner");
    // Neither source has a verified amount with its own currency, so none is claimed or traced.
    expect(row.currency).toBeNull();
    expect(row.amountSourceKey).toBeNull();
  });

  it("shows an invoice's own amount when no payment is known, without calling it paid", () => {
    const [row] = buildRecentReceiptRows([
      receipt(1, { document_kind: "invoice", amount: 3200, currency: "INR", status: null }),
    ], "owner");
    expect(row.amount).toBe(3200);
    expect(row.paymentConfirmed).toBe(false);
  });

  it("leaves a single receipt exactly as it was", () => {
    const [row] = buildRecentReceiptRows([
      receipt(1, { document_kind: "receipt", amount: 49.99, currency: "INR", status: "paid", identifiers: [{ kind: "order", value: "Z" }] }),
    ], "owner");
    expect(row.amount).toBe(49.99);
    expect(row.amountSourceKey).toBe("gmail_live_source_1");
  });
});

describe("what counts toward paid totals", () => {
  const rows = buildRecentReceiptRows([
    receipt(1, { document_kind: "receipt", amount: 100, currency: "INR", status: "paid", identifiers: [{ kind: "order", value: "A" }] }),
    receipt(2, { document_kind: "invoice", amount: 3200, currency: "INR", status: null, identifiers: [{ kind: "invoice", value: "B" }] }),
    receipt(3, { document_kind: "receipt", amount: null, currency: null, status: "paid", identifiers: [{ kind: "order", value: "C" }] }),
    receipt(4, { document_kind: "receipt", amount: 40, currency: null, status: "paid", identifiers: [{ kind: "order", value: "D" }] }),
  ], "owner");

  it("adds only confirmed payments with a verified amount and currency", () => {
    const summary = summarizeMonth(rows);
    expect(summary.net).toEqual([{ currency: "INR", minor: 10000 }]);
  });

  it("counts a confirmed payment of unknown amount as a payment, and keeps it out of the sum", () => {
    const summary = summarizeMonth(rows);
    expect(summary.paymentCount).toBe(3);
    expect(summary.unknownAmountCount).toBe(2);
  });

  it("reports what is not confirmed instead of adding it", () => {
    const summary = summarizeMonth(rows);
    expect(summary.unconfirmedCount).toBe(1);
  });
});

describe("the saved snapshot of that group", () => {
  const coverage = { partial: false, truncated: false, source_count: 2, window_from: null, window_to: null, source: "gmail_live" as const };

  it("saves the exact amount and currency of the source they came from, and restores the same row", async () => {
    const items = [
      receipt(1, { document_kind: "invoice", amount: null, currency: null, status: null }),
      receipt(2, { document_kind: "receipt", amount: 3200, currency: "INR", amount_decimal: "3200.00", status: "paid" }),
    ];
    const [live] = buildRecentReceiptRows(items, "owner");
    const snapshot = await captureReceiptSnapshot(items, "owner", coverage);
    expect(snapshot.rows[0]).toMatchObject({ amount: "3200.00", currency: "INR" });
    const [restored] = receiptSnapshotRows(snapshot);
    expect(restored).toMatchObject({ amount: 3200, currency: "INR", paymentConfirmed: true });
    expect(restored.amountSourceKey).toBe(snapshot.rows[0]!.events.find(event => event.amount === "3200.00")!.ref);
    expect(live.amount).toBe(restored.amount);
  });

  it("never borrows an invoice amount for a payment with no verified price", async () => {
    const items = [
      receipt(1, { document_kind: "invoice", amount: 450, currency: "INR", status: null }),
      receipt(2, { document_kind: "receipt", amount: null, currency: null, status: "paid" }),
    ];
    const saved = await captureReceiptSnapshot(items, "owner", coverage);
    for (const rows of [buildRecentReceiptRows(items, "owner"), receiptSnapshotRows(saved)]) {
      expect(rows[0]).toMatchObject({ amount: 450, paymentConfirmed: true, amountConfirmed: false });
      expect(summarizeMonth(rows)).toMatchObject({ paymentCount: 1, unknownAmountCount: 1, net: [] });
    }
  });

  it.each([
    { owner_settlement: null },
    { source_evidence: [] },
    { amount_provenance: "thread" as const },
    { attention_state: "needs_review" as const },
    { owner_settlement: "refunded" as const },
  ])("excludes unsupported payments before and after saving %o", async (extra) => {
    const items = [receipt(1, { document_kind: "receipt", amount: 15, currency: "USD", status: "paid", ...extra })];
    const saved = await captureReceiptSnapshot(items, "owner", coverage);
    for (const rows of [buildRecentReceiptRows(items, "owner"), receiptSnapshotRows(saved)]) {
      expect(rows).toHaveLength(1);
      expect(summarizeMonth(rows).net).toEqual([]);
    }
  });

  it("counts equal amounts with distinct order IDs separately and a duplicate order only once", async () => {
    const items = ["first", "first", "second"].map((value, index) => receipt(index + 1, {
      amount: 15, currency: "USD", status: "paid", identifiers: [{ kind: "order", value }],
    }));
    const saved = await captureReceiptSnapshot(items, "owner", coverage);
    for (const rows of [buildRecentReceiptRows(items, "owner"), receiptSnapshotRows(saved)]) {
      expect(summarizeMonth(rows)).toMatchObject({ paymentCount: 2, net: [{ currency: "USD", minor: 3000 }] });
    }
  });

  it("restores an unconfirmed group as unconfirmed", async () => {
    const items = [receipt(1, { document_kind: "invoice", amount: 3200, currency: "INR", amount_decimal: "3200.00", status: null })];
    const [restored] = receiptSnapshotRows(await captureReceiptSnapshot(items, "owner", coverage));
    expect(restored).toMatchObject({ amount: 3200, paymentConfirmed: false });
  });
});
