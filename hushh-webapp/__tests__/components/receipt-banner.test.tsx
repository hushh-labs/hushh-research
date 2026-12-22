import { settledReceipt } from "@/__tests__/fixtures/receipt-proof";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { webcrypto } from "node:crypto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GmailRecentReceipts } from "@/components/gmail/gmail-recent-receipts";
import { ReceiptsHeader } from "@/components/gmail/receipts/receipts-chrome";
import { ReceiptTrackingProvider } from "@/components/gmail/receipts/receipt-tracking-context";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { captureReceiptSnapshot } from "@/lib/mail/receipt-snapshot";
import { receiptSpending } from "@/lib/mail/receipt-spending";
import { emptyTrackingDoc, loadTracking, setReceiptFiled } from "@/lib/mail/receipt-tracking";
import type { ReceiptListItem } from "@/lib/services/gmail-receipts-service";
import { PrivateMailStateService } from "@/lib/services/private-mail-state-service";

const session = { userId: "owner", vaultKey: "12".repeat(32), vaultOwnerToken: "token" };
const coverage = { partial: false, truncated: false, source_count: 4, window_from: null, window_to: null, source: "gmail_live" as const };
const receipt = (id: number, extra: Partial<ReceiptListItem> = {}): ReceiptListItem => ({
  ...settledReceipt(`${extra.currency ?? "USD"} ${extra.amount ?? 12.5}`, extra.status),
  id, source_id: `source-${id}`, source_kind: "gmail_live", gmail_message_id: `message-${id}`,
  merchant_name: `Merchant ${id}`, merchant_domain: `shop${id}.example`,
  category: "Shopping", category_confidence: 0.99, status: "paid", event_type: "purchase", document_kind: "receipt",
  amount: 12.5, amount_decimal: "12.50", currency: "USD", transaction_date: "2026-11-01",
  identifiers: [{ kind: "order", value: `ORDER-${id}` }], ...extra,
});

beforeEach(() => {
  publishValidatedAuthSessionOwner(session.userId);
  Object.defineProperty(window, "indexedDB", { value: new IDBFactory(), configurable: true });
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
});
afterEach(() => { vi.restoreAllMocks(); });

describe("the verified receipt banner", () => {
  it("renders synchronously from the saved account, separates currencies and shows every available month", async () => {
    const snapshot = await captureReceiptSnapshot([
      receipt(1), receipt(2, { amount: 2, amount_decimal: "2.00", status: "refunded", event_type: "refund" }),
      receipt(3, { currency: "INR" }), receipt(4, { transaction_date: "2026-10-01" }),
    ], "mail-a", coverage);
    const props = { headingId: "receipts", onViewChange: vi.fn(), onTrailing: vi.fn(), trailingLabel: "Activity", dockTabsInTopBar: false, view: "all" as const };
    const { rerender } = render(<ReceiptsHeader {...props} snapshot={snapshot} />);
    expect(screen.getByRole("heading", { name: "₹12.50 and $10.50 spent" })).toBeVisible();
    expect(screen.getByText("November 2026")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Breakdown" }));
    const detail = within(await screen.findByRole("dialog"));
    expect(detail.getByText("October 2026")).toBeVisible();
    expect(detail.getByText(/1 refund/)).toBeVisible();
    rerender(<ReceiptsHeader {...props} snapshot={null} />);
    expect(screen.queryByText(/spent/)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Your receipts")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(props.onViewChange).toHaveBeenCalledWith("history");
    rerender(<ReceiptsHeader {...props} view="history" />);
    expect(screen.getByTestId("history-sheet")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    expect(props.onTrailing).toHaveBeenCalledOnce();
  });

  it("never claims complete spending from a partial scan, an ambiguous dollar, missing amount, or failed charge", async () => {
    const snapshot = await captureReceiptSnapshot([receipt(1)], "mail-a", coverage);
    for (const item of [{ partial: true }, { truncated: true }, { source: "legacy_pkm" as const }]) {
      expect(receiptSpending({ ...snapshot, coverage: { ...coverage, ...item } }).title).not.toContain("spent");
    }
    for (const extra of [{ currency: "$" }, { amount: null, amount_decimal: null }, { status: "payment_failed" as const }]) {
      const unverified = await captureReceiptSnapshot([receipt(1, extra)], "mail-a", coverage);
      expect(receiptSpending(unverified).title).not.toContain("spent");
    }
  });
});

describe("filing a receipt", () => {
  it("restores filing only for this mailbox, and rolls back a rejected private write", async () => {
    const box = { accountId: "mail-a", credentialId: "grant-a" };
    const item = receipt(1, { event_id: "a".repeat(64) });
    const read = vi.spyOn(PrivateMailStateService, "read").mockResolvedValue(null);
    const write = vi.spyOn(PrivateMailStateService, "write").mockRejectedValueOnce(new Error("offline")).mockResolvedValue(1);
    const mount = (source = item) => render(
      <ReceiptTrackingProvider {...session} enabled accountKey="mail-a" privateMailbox={box}>
        <GmailRecentReceipts accountKey="mail-a" receipts={[source]} loadReceiptDetail={async () => ({ item, email_excerpt: null })} />
      </ReceiptTrackingProvider>,
    );
    const initial = mount();
    fireEvent.click(screen.getByTestId("receipt-row"));
    fireEvent.click(await screen.findByRole("button", { name: "File receipt" }));
    expect(await screen.findByText(/Couldn’t save filing/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "File receipt" }));
    expect(await screen.findByRole("button", { name: "Unfile receipt" })).toBeVisible();
    expect(write).toHaveBeenLastCalledWith(expect.anything(), box, "tracking", expect.objectContaining({ filed: [item.event_id] }), 0);
    initial.unmount();
    read.mockResolvedValueOnce({ revision: 1, value: write.mock.calls[1]![3] });
    mount({ ...item, source_id: "rotated-source" });
    await waitFor(() => expect(screen.getByTestId("receipt-row")).toHaveTextContent("Filed"));
    expect((await loadTracking(session, "mail-b")).doc.filed).toBeUndefined();
  });

  it("does not report empty history when the private mailbox read failed", async () => {
    vi.spyOn(PrivateMailStateService, "read").mockRejectedValue(new Error("offline"));
    render(
      <ReceiptTrackingProvider {...session} enabled accountKey="mail-a" privateMailbox={{ accountId: "mail-a", credentialId: "grant-a" }}>
        <ReceiptsHeader headingId="receipts" view="history" onViewChange={vi.fn()} onTrailing={vi.fn()} trailingLabel="Activity" dockTabsInTopBar={false} />
      </ReceiptTrackingProvider>,
    );
    expect(await screen.findByText(/tracked bills couldn’t be opened/)).toBeVisible();
    expect(screen.queryByText(/Nothing yet/)).toBeNull();
  });

  it("keeps filing stable on retries and can unfile after consolidation", () => {
    const row = { primaryReceiptKey: "source-1", sourceReceiptKeys: ["source-1"] };
    const filed = setReceiptFiled(emptyTrackingDoc("mail-a"), row, true);
    expect(setReceiptFiled(filed, row, true)).toBe(filed);
    expect(setReceiptFiled(filed, { primaryReceiptKey: "new", sourceReceiptKeys: ["new", "source-1"] }, false).filed).toEqual([]);
  });
});
