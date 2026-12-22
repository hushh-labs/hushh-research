import { settledReceipt } from "@/__tests__/fixtures/receipt-proof";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GmailRecentReceipts,
  ReceiptMerchantLogo,
} from "@/components/gmail/gmail-recent-receipts";
import {
  GmailReceiptRequestError,
  type ReceiptListItem,
} from "@/lib/services/gmail-receipts-service";
import { buildRecentReceiptRows } from "@/lib/profile/gmail-receipt-presentation";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { IDBFactory } from "fake-indexeddb";
import { webcrypto } from "node:crypto";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import * as ReceiptPreferencesModule from "@/lib/mail/receipt-preferences";
import { loadReceiptPreferences } from "@/lib/mail/receipt-preferences";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

function detailLoader(receipts: readonly ReceiptListItem[]) {
  return vi.fn(async (sourceId: string) => {
    const item = receipts.find((receipt) => receipt.source_id === sourceId);
    if (!item) throw new Error("Receipt not found.");
    return {
      item,
      email_excerpt: item.preview
        ? {
            kind: "preview",
            label: "Email preview",
            text: item.preview,
            truncated: false,
          }
        : null,
    };
  });
}

describe("receipt merchant logo", () => {
  it("keeps a short document detail without mislabelling it as email content", async () => {
    const item: ReceiptListItem = { id: 8, source_id: "short-source", gmail_message_id: "short-message", category: "Subscription", category_confidence: 0.95, short_detail: "Monthly membership" };
    render(<GmailRecentReceipts accountKey="test" receipts={[item]} loadReceiptDetail={async () => ({ item, email_excerpt: null })} />);
    fireEvent.click(screen.getByRole("button", {name: /Subscription/}));
    const detail = within(await screen.findByTestId("receipt-detail"));
    expect(detail.queryByText("Email preview")).not.toBeInTheDocument();
    expect(detail.getByText("Monthly membership")).toBeVisible();
    expect(detail.getByText("Details")).toBeVisible();
  });
  it("uses the selected backend detail identity instead of a stale generic list label", async () => {
    const item: ReceiptListItem = { id: 9, source_id: "identity-source", gmail_message_id: "identity-message", category: "Other", category_confidence: 0.95 };
    render(<GmailRecentReceipts accountKey="test" receipts={[item]} loadReceiptDetail={async () => ({ item: {...item, category: "Subscription"}, email_excerpt: null })} />);
    fireEvent.click(screen.getByRole("button", {name: /Receipt/}));
    await screen.findByTestId("receipt-detail");
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Subscription");
  });
  it.each([
    ["docx_attachment", "Word attachment"],
    ["txt_attachment", "Text attachment"],
    ["pdf_attachment", "PDF attachment"],
  ] as const)("shows the live %s source when saved provenance is absent", async (source, label) => {
    const item: ReceiptListItem = {
      id: 8, source_id: "document-source", gmail_message_id: "document-message",
      merchant_name: "Book Shop", amount: 20, currency: "USD", amount_provenance: null,
    };
    render(<GmailRecentReceipts accountKey="test" receipts={[item]}
      loadReceiptDetail={detailLoader([{ ...item, amount_provenance: source }])} />);
    fireEvent.click(screen.getByRole("button", { name: /Book Shop/ }));
    const detail = within(await screen.findByTestId("receipt-detail"));
    expect(await detail.findByText(label)).toBeVisible();
  });

  it("shows enriched metadata from the selected backend receipt", async () => {
    const receipts: ReceiptListItem[] = [{
      ...settledReceipt("USD 20"), source_kind: "gmail_live", id: 1, source_id: "rich-source", gmail_message_id: "rich-message",
      merchant_name: "Store", category: "Subscription", category_confidence: 0.95,
      short_detail: "Monthly membership", status: "paid", amount: 20, currency: "USD",
      identifier_kind: "invoice", identifier_value: "INV-20",
      receipt_date: "2026-09-18T12:00:00Z", preview: "Monthly membership. Amount paid USD 20.00",
    }];
    render(<GmailRecentReceipts accountKey="test" receipts={receipts} loadReceiptDetail={detailLoader(receipts)} />);
    expect(screen.queryByTitle(/Monthly membership · Paid ·/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Store/ }));
    const detail = within(await screen.findByTestId("receipt-detail"));
    expect(detail.getByText("Paid")).toBeVisible();
    expect(detail.getByText("Invoice")).toBeVisible();
    expect(detail.getByText("INV-20")).toBeVisible();
    expect(detail.getByText("Email preview")).toBeVisible();
  });
  it("filters only on backend status and groups newest receipts by month", () => {
    const receipts: ReceiptListItem[] = [
      {
        id: 1,
        source_id: "paid",
        ...settledReceipt("USD 10"), source_kind: "gmail_live", gmail_message_id: "paid-message",
        merchant_name: "Paid Store",
        category: "Shopping",
        category_confidence: 0.95,
        status: "paid",
        amount: 10,
        currency: "USD",
        receipt_date: "2026-09-18T12:00:00Z",
      },
      {
        id: 2,
        source_id: "overdue",
        gmail_message_id: "overdue-message",
        merchant_name: "Supabase",
        category: "Cloud & Infra",
        category_confidence: 0.95,
        status: "overdue",
        attention_state: "needs_attention",
        attention_reason: "overdue",
        amount: 124.01,
        currency: "USD",
        receipt_date: "2026-10-04T12:00:00Z",
        subject: "Your Supabase invoice is overdue",
      },
      {
        id: 3,
        source_id: "renewal",
        gmail_message_id: "renewal-message",
        merchant_name: "Software Store",
        category: "Software & Subscriptions",
        category_confidence: 0.95,
        status: "renewal_due",
        recurrence: "recurring",
        attention_state: "coming_up",
        attention_reason: "renewal_due",
        attention_is_prediction: true,
        amount: null,
        currency: null,
        receipt_date: "2026-10-01T00:00:00Z",
      },
      {
        id: 4,
        source_id: "trial",
        gmail_message_id: "trial-message",
        merchant_name: "Trial Store",
        category: "Subscription",
        category_confidence: 0.95,
        status: "trial",
        receipt_date: "2026-09-30T12:00:00Z",
      },
      {
        id: 5,
        source_id: "cancelled",
        gmail_message_id: "cancelled-message",
        merchant_name: "Cancelled Store",
        category: "Shopping",
        category_confidence: 0.95,
        status: "cancelled",
        receipt_date: "2026-09-20T12:00:00Z",
      },
      {
        id: 6,
        source_id: "refunded",
        ...settledReceipt(null, "refunded"), source_kind: "gmail_live", gmail_message_id: "refunded-message",
        merchant_name: "Refunded Store",
        category: "Shopping",
        category_confidence: 0.95,
        status: "refunded",
        receipt_date: "2026-09-19T12:00:00Z",
      },
    ];
    render(
      <GmailRecentReceipts
        accountKey="test"
        receipts={receipts}
        loadReceiptDetail={detailLoader(receipts)}
      />,
    );

    expect(screen.queryByTestId("receipt-summary")).not.toBeInTheDocument();
    const typeFilter = screen.getByTestId("receipt-type-filter") as HTMLButtonElement;
    const chooseType = (value: string) => fireEvent.change(typeFilter, { target: { value } });
    expect(typeFilter.value).toBe("all");
    fireEvent.click(typeFilter);
    const typeListbox = screen.getByRole("listbox");
    expect(within(typeListbox).queryByRole("option", { name: "Due" })).toBeNull();
    fireEvent.keyDown(typeListbox, { key: "Escape" });
    expect(
      screen.getAllByTestId("receipt-month-group").map(group => group.querySelector("h3")?.textContent),
    ).toEqual(["October 2026", "September 2026"]);
    expect(screen.getAllByTestId("receipt-row")[0]).toHaveAccessibleName(
      /Supabase.*Cloud & Infra.*Overdue.*124\.01/i,
    );
    for (const summary of screen.getAllByTestId("receipt-month-summary")) expect(summary).toHaveTextContent(/payments?/);

    chooseType("paid");
    expect(screen.getAllByTestId("receipt-row")).toHaveLength(1);
    expect(screen.getByText("Paid Store")).toBeVisible();
    expect(screen.queryByText("Supabase")).not.toBeInTheDocument();

    chooseType("overdue");
    expect(screen.getAllByTestId("receipt-row")).toHaveLength(1);
    expect(screen.getByText("Supabase")).toBeVisible();

    chooseType("all");
    expect(screen.getByText("Supabase")).toBeVisible();

    chooseType("upcoming");
    expect(screen.getAllByTestId("receipt-row")).toHaveLength(2);
    expect(screen.getByText("Software Store")).toBeVisible();
    expect(screen.getByText("Trial Store")).toBeVisible();

    chooseType("cancelled");
    expect(screen.getAllByTestId("receipt-row")).toHaveLength(1);
    expect(screen.getByText("Cancelled Store")).toBeVisible();

    chooseType("refunds");
    expect(screen.getAllByTestId("receipt-row")).toHaveLength(1);
    expect(screen.getByText("Refunded Store")).toBeVisible();
  });

  it("labels prediction and shows bounded backend source evidence in details", async () => {
    const item: ReceiptListItem = {
      id: 5,
      source_id: "predicted-source",
      gmail_message_id: "predicted-message",
      merchant_name: "Service",
      category: "Software & Subscriptions",
      category_confidence: 0.95,
      status: "renewal_due",
      recurrence: "recurring",
      attention_state: "coming_up",
      attention_reason: "renewal_due",
      attention_is_prediction: true,
      classification_confidence: 0.93,
    };
    render(
      <GmailRecentReceipts
        accountKey="test"
        receipts={[item]}
        loadReceiptDetail={async () => ({
          item,
          email_excerpt: null,
          source_evidence: [
            { kind: "attention", text: "Your subscription renews October 18" },
          ],
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Service/ }));
    const detail = within(await screen.findByTestId("receipt-detail"));
    expect(detail.getByText("Renewal due · Predicted")).toBeVisible();
    expect(detail.getByText("Recurring")).toBeVisible();
    expect(detail.getByText("93%")).toBeVisible();
    expect(detail.getByText("Source evidence")).toBeVisible();
    expect(detail.getByText(/subscription renews October 18/)).toBeVisible();
  });
  it("paginates ten filtered rows and preserves filter, page, and focus through details", async () => {
    const receipts = Array.from(
      { length: 23 },
      (_, index): ReceiptListItem => ({
        id: index + 1,
        source_id: `source-${index}`,
        gmail_message_id: `message-${index}`,
        source_kind: "gmail_live",
        merchant_name: `Store ${index}`,
        category: "Shopping",
        category_confidence: 0.95,
        ...(index < 12 ? settledReceipt(null) : {}),
        status: index < 12 ? "paid" : "overdue",
        amount: null,
        currency: null,
        receipt_date: `2026-10-${String(23 - index).padStart(2, "0")}T12:00:00Z`,
      }),
    );
    const loadReceiptDetail = detailLoader(receipts);
    render(
      <GmailRecentReceipts
        accountKey="test-account"
        receipts={receipts}
        loadReceiptDetail={loadReceiptDetail}
      />,
    );
    expect(screen.getAllByTestId("receipt-row")).toHaveLength(10);
    expect(screen.getByText("1 / 3")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("2 / 3")).toBeVisible();
    expect(loadReceiptDetail).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId("receipt-type-filter"), { target: { value: "paid" } });
    expect(screen.getByText("1 / 2")).toBeVisible();
    expect(screen.getAllByTestId("receipt-row")).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("2 / 2")).toBeVisible();
    expect(screen.getAllByTestId("receipt-row")).toHaveLength(2);
    expect(loadReceiptDetail).not.toHaveBeenCalled();

    const selectedRow = screen.getByRole("button", { name: /Store 11/ });
    fireEvent.click(selectedRow);
    await waitFor(() =>
      expect(loadReceiptDetail).toHaveBeenCalledWith(
        "source-11",
        expect.any(AbortSignal),
      ),
    );
    expect(
      within(await screen.findByRole("dialog")).getAllByText("Not available")
        .length,
    ).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Close detail panel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByTestId("receipt-type-filter") as HTMLButtonElement).value).toBe("paid");
    expect(screen.getByText("2 / 2")).toBeVisible();
    await waitFor(() => expect(selectedRow).toHaveFocus());

    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "Store" },
    });
    expect(screen.getByText("1 / 2")).toBeVisible();
  });
  it("uses the same category title and icon in a row and its selected detail", async () => {
    const receipts: ReceiptListItem[] = [
      {
        id: 901,
        source_id: "category-receipt",
        gmail_message_id: "category-message",
        source_kind: "gmail_live",
        merchant_name: null,
        category: "Food",
        category_confidence: 0.95,
        amount: null,
        currency: null,
      },
    ];
    const loadReceiptDetail = detailLoader(receipts);
    const { container } = render(
      <GmailRecentReceipts
        accountKey="test-account"
        receipts={receipts}
        loadReceiptDetail={loadReceiptDetail}
      />,
    );
    const row = screen.getByRole("button", { name: /Food —/ });
    expect(
      container.querySelector('[data-receipt-category="Food"]'),
    ).toHaveAttribute("data-logo-kind", "category");
    fireEvent.click(row);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Food" })).toBeVisible();
    await waitFor(() =>
      expect(loadReceiptDetail).toHaveBeenCalledWith(
        "category-receipt",
        expect.any(AbortSignal),
      ),
    );
    expect(screen.queryByText("Unknown merchant")).toBeNull();
  });
  afterEach(() => {
  window.sessionStorage.clear();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([undefined, ""])("keeps merchant domains private when the logo provider is unconfigured (%s)", (providerUrlTemplate) => {
    vi.stubEnv("NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE", undefined);
    const { container } = render(
      <ReceiptMerchantLogo
        merchantName="Myntra"
        logoDomain="myntra.com"
        providerUrlTemplate={providerUrlTemplate}
      />,
    );

    expect(container.querySelector("img")).toBeNull();
    expect(
      container.querySelector('[data-logo-kind="fallback"]'),
    ).toBeInTheDocument();
    expect(
      container.querySelectorAll('svg[data-canonical-icon="true"]'),
    ).toHaveLength(1);
    expect(container.querySelector('svg [opacity="0.2"]')).toBeNull();
  });

  it.each([
    ["Internshala Trainings", "trainings.internshala.com"],
    ["Udemy", "udemy.com"],
  ])("uses the reviewed category icon for %s without changing its receipt category", (merchantName, logoDomain) => {
    const { container } = render(
      <ReceiptMerchantLogo merchantName={merchantName} logoDomain={logoDomain} category="Other" providerUrlTemplate="" />,
    );
    const frame = container.querySelector('[data-slot="receipt-merchant-logo"]');
    expect(frame).toHaveAttribute("data-logo-kind", "category");
    expect(frame).toHaveAttribute("data-receipt-category", "Other");
    expect(frame).toHaveClass("size-9");
    expect(container.querySelector("svg")).toHaveClass("text-violet-500");
    expect(container.querySelector("img")).toBeNull();
  });

  it("keeps the generic fallback for an unreviewed new-brand domain", () => {
    const { container } = render(
      <ReceiptMerchantLogo merchantName="Udemy" logoDomain="udemy.com.example.test" category="Other" providerUrlTemplate="" />,
    );
    expect(container.querySelector('[data-slot="receipt-merchant-logo"]')).toHaveAttribute("data-logo-kind", "fallback");
    expect(container.querySelector("svg")).toHaveClass("text-slate-500");
  });

  it("uses only the canonical domain and falls back without a layout change after failure", () => {
    const { container } = render(
      <ReceiptMerchantLogo
        merchantName="Myntra"
        logoDomain="myntra.com"
        providerUrlTemplate="https://logos.example.test/{domain}"
      />,
    );

    const frame = container.querySelector(
      '[data-slot="receipt-merchant-logo"]',
    );
    const image = container.querySelector("img");
    expect(frame).toHaveClass("size-9");
    expect(image).toHaveAttribute(
      "src",
      "https://logos.example.test/myntra.com",
    );
    expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(image).not.toHaveAttribute("crossorigin");
    expect(image?.getAttribute("src")).not.toContain("ship-confirm");

    fireEvent.error(image!);

    expect(container.querySelector("img")).toBeNull();
    expect(frame).toHaveClass("size-9");
    expect(frame).toHaveAttribute("data-logo-kind", "fallback");
  });

  it("keeps the colorful fallback visible while a logo hangs, then drops the failed request", () => {
    vi.useFakeTimers();
    try {
      const { container } = render(
        <ReceiptMerchantLogo merchantName="Plaid" logoDomain="plaid.com" category="Cloud & Infra"
          providerUrlTemplate="https://logos.example.test/{domain}" />,
      );
      const frame = container.querySelector('[data-slot="receipt-merchant-logo"]');
      expect(frame).toHaveAttribute("data-logo-kind", "category");
      expect(container.querySelector("img")).toHaveClass("opacity-0");
      fireEvent.load(container.querySelector("img")!);
      expect(frame).toHaveAttribute("data-logo-kind", "brand");
      // A different request has its own bounded wait and the same fixed frame.
      const hanging = render(
        <ReceiptMerchantLogo merchantName="Plaid" logoDomain="plaid.com" category="Cloud & Infra"
          providerUrlTemplate="https://unavailable.example.test/{domain}" />,
      );
      act(() => vi.advanceTimersByTime(5000));
      expect(hanging.container.querySelector("img")).toBeNull();
      expect(hanging.container.querySelector('[data-slot="receipt-merchant-logo"]')).toHaveClass("size-9");
      expect(hanging.container.querySelector('[data-slot="receipt-merchant-logo"]')).toHaveAttribute("data-logo-kind", "category");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the Plaid row as one detail trigger and visits only its reviewed homepage at the bottom", async () => {
    vi.stubEnv("NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE", "https://logos.example.test/{domain}.ico");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const item: ReceiptListItem = {
      id: 12, source_id: "plaid-source", merchant_name: "Plaid", merchant_domain: "plaid.com",
      from_email: "billing@plaid.com", category: "Cloud & Infra", category_confidence: 0.95,
      status: "payment_failed", attention_state: "needs_attention", attention_reason: "payment_failed",
      document_kind: "invoice", recurrence: "recurring", identifier_kind: "invoice", identifier_value: "INV-12",
      short_detail: "Payment declined", receipt_date: "2026-10-11T12:00:00Z", preview: "Update your payment information.",
    };
    const { container } = render(<GmailRecentReceipts accountKey="test" receipts={[item]} loadReceiptDetail={detailLoader([item])} />);
    const row = screen.getByTestId("receipt-row");
    expect(row.querySelectorAll("a, button")).toHaveLength(0);
    expect(row.querySelector("img")?.getAttribute("src")).toContain("/plaid.com.ico");
    fireEvent.click(row.querySelector('[data-slot="receipt-merchant-logo"]')!);
    const detail = await screen.findByTestId("receipt-detail");
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog").querySelector("img")?.getAttribute("src")).toContain("/plaid.com.ico");
    expect(within(detail).getByText("INV-12")).toBeVisible();
    expect(within(detail).getByText("Email preview")).toBeVisible();
    expect([...detail.querySelectorAll("dt")].map(label => label.textContent)).toEqual([
      "Invoice total", "Status", "Attention", "Category", "Document", "Recurrence", "Invoice", "Details", "Date", "Sender",
    ]);
    const visit = within(detail).getByRole("button", { name: "Visit merchant" });
    expect(detail.lastElementChild).toContainElement(visit);
    expect(container).not.toHaveTextContent("https://plaid.com");
    fireEvent.click(visit);
    expect(open).toHaveBeenCalledWith("https://plaid.com", "_blank", "noopener,noreferrer");
    expect(detail).toBeVisible();
    open.mockImplementationOnce(() => { throw new Error("External browser unavailable"); });
    fireEvent.click(visit);
    expect(within(detail).getByRole("status")).toHaveTextContent("We couldn’t open the merchant website. Please try again.");
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("keeps an unknown seller's category fallback without a merchant website action", async () => {
    const item: ReceiptListItem = { id: 13, source_id: "unknown-seller", merchant_name: "Unknown Store",
      from_email: "ship-confirm@amazon.in", merchant_domain: "amazon.in", category: "Shopping", category_confidence: 0.95 };
    render(<GmailRecentReceipts accountKey="test" receipts={[item]} loadReceiptDetail={detailLoader([item])} />);
    const row = screen.getByTestId("receipt-row");
    expect(row.querySelector('[data-logo-kind="category"]')).not.toBeNull();
    expect(row.querySelector("img")).toBeNull();
    fireEvent.click(row);
    await screen.findByTestId("receipt-detail");
    expect(screen.queryByRole("button", { name: "Visit merchant" })).not.toBeInTheDocument();
  });

  it("does not promote a saved unverified key from a detail label without live evidence", async () => {
    const item: ReceiptListItem = { id: 14, source_id: "saved-unverified", merchant_name: "Plaid",
      category: "Cloud & Infra", category_confidence: 0.95 };
    const savedRows = buildRecentReceiptRows([item], "test").map(row => ({ ...row, brandKey: null, logoDomain: null }));
    render(<GmailRecentReceipts accountKey="test" receipts={[]} savedRows={savedRows}
      loadReceiptDetail={async () => ({ item, live_unavailable: "Live Mail evidence is unavailable." })} />);
    fireEvent.click(screen.getByTestId("receipt-row"));
    await screen.findByTestId("receipt-detail");
    expect(screen.getByRole("dialog").querySelector("img")).toBeNull();
    expect(screen.queryByRole("button", { name: "Visit merchant" })).not.toBeInTheDocument();
  });

  it("does not request a provider logo while the browser is offline", () => {
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);

    const { container } = render(
      <ReceiptMerchantLogo
        merchantName="Myntra"
        logoDomain="myntra.com"
        providerUrlTemplate="https://logos.example.test/{domain}"
      />,
    );

    expect(container.querySelector("img")).toBeNull();
    expect(
      container.querySelector('[data-logo-kind="fallback"]'),
    ).toBeInTheDocument();
  });

  it("opens only the selected stable receipt and restores row focus on close", async () => {
    const receipts: ReceiptListItem[] = [
      {
        id: 41,
        source_id: "gmail_live_source_41",
        source_kind: "gmail_live",
        gmail_message_id: "message-41",
        from_email: "orders@myntra.com",
        merchant_name: "Myntra",
        merchant_domain: "myntra.com",
        event_type: "purchase",
        order_id: "ORDER-ONE",
        subject: "First order",
        preview: "First receipt preview",
        amount: 100,
        currency: "INR",
      },
      {
        id: 42,
        source_id: "gmail_live_source_42",
        source_kind: "gmail_live",
        gmail_message_id: "message-42",
        from_email: "orders@myntra.com",
        merchant_name: "Myntra",
        merchant_domain: "myntra.com",
        event_type: "purchase",
        order_id: "ORDER-TWO",
        subject: "Second order",
        preview: "Second receipt preview",
        amount: 250,
        currency: "INR",
      },
    ];

    const loadReceiptDetail = detailLoader(receipts);
    render(
      <GmailRecentReceipts
        accountKey="google-account-1"
        loadReceiptDetail={loadReceiptDetail}
        receipts={receipts}
      />,
    );

    const receiptRows = screen.getAllByRole("button", { name: /Myntra/ });
    expect(receiptRows).toHaveLength(2);
    const selectedRow = receiptRows[1];
    fireEvent.click(selectedRow);

    const details = await screen.findByTestId("receipt-detail");
    expect(loadReceiptDetail).toHaveBeenCalledWith(
      "gmail_live_source_42",
      expect.any(AbortSignal),
    );
    expect(within(details).getByText("ORDER-TWO")).toBeVisible();
    expect(within(details).getByText("Second order")).toBeVisible();
    expect(within(details).getByText("Email preview")).toBeVisible();
    expect(within(details).getByText("Second receipt preview")).toBeVisible();
    expect(screen.queryByText("ORDER-ONE")).toBeNull();
    expect(screen.queryByText("First receipt preview")).toBeNull();
    expect(screen.queryByText(/full receipt|invoice/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Close detail panel" }));
    await waitFor(() =>
      expect(screen.queryByTestId("receipt-detail")).toBeNull(),
    );
    await waitFor(() => expect(selectedRow).toHaveFocus());
  });

  it("selects by source key when numeric compatibility IDs collide", async () => {
    const receipts: ReceiptListItem[] = [
      {
        id: 77,
        source_id: "gmail_live:source-one",
        receipt_key: "gmail_live:source-one",
        source_kind: "gmail_live",
        gmail_message_id: "source-one",
        merchant_name: "Myntra",
        merchant_domain: "myntra.com",
        event_type: "purchase",
        subject: "First source",
        order_id: "ORDER-ONE",
      },
      {
        id: 77,
        source_id: "gmail_live:source-two",
        receipt_key: "gmail_live:source-two",
        source_kind: "gmail_live",
        gmail_message_id: "source-two",
        merchant_name: "Myntra",
        merchant_domain: "myntra.com",
        event_type: "purchase",
        subject: "Second source",
        order_id: "ORDER-TWO",
      },
    ];

    const loadReceiptDetail = detailLoader(receipts);
    render(
      <GmailRecentReceipts
        accountKey="google-account-1"
        loadReceiptDetail={loadReceiptDetail}
        receipts={receipts}
      />,
    );
    fireEvent.click(screen.getAllByRole("button", { name: /Myntra/ })[1]);

    const details = await screen.findByTestId("receipt-detail");
    expect(loadReceiptDetail).toHaveBeenCalledWith(
      "gmail_live:source-two",
      expect.any(AbortSignal),
    );
    expect(within(details).getByText("ORDER-TWO")).toBeVisible();
    expect(within(details).getByText("Second source")).toBeVisible();
    expect(screen.queryByText("ORDER-ONE")).toBeNull();
  });

  it("keeps the selected source open when its same-order group gains a better representative", async () => {
    const initialReceipts: ReceiptListItem[] = [
      {
        id: 51,
        source_id: "gmail_live_source_51",
        source_kind: "gmail_live",
        gmail_message_id: "message-51",
        merchant_name: "Myntra",
        merchant_domain: "myntra.com",
        event_type: "purchase",
        order_id: "ORDER-GROUPED",
        subject: "Order confirmed",
        preview: "Original selected source",
        amount: null,
        currency: "INR",
      },
      {
        id: 52,
        source_id: "gmail_live_source_52",
        source_kind: "gmail_live",
        gmail_message_id: "message-52",
        merchant_name: "Myntra",
        merchant_domain: "myntra.com",
        event_type: "fulfillment",
        order_id: "ORDER-GROUPED",
        subject: "Your order has shipped",
        amount: null,
        currency: "INR",
      },
    ];
    const allReceipts = [
      {
        id: 53,
        source_id: "gmail_live_source_53",
        source_kind: "gmail_live" as const,
        gmail_message_id: "message-53",
        merchant_name: "Myntra",
        merchant_domain: "myntra.com",
        event_type: "purchase" as const,
        order_id: "ORDER-GROUPED",
        subject: "Order confirmed",
        preview: "Newer purchase source",
        amount: 899,
        currency: "INR",
      },
      ...initialReceipts,
    ];
    const loadReceiptDetail = detailLoader(allReceipts);
    const { rerender } = render(
      <GmailRecentReceipts
        accountKey="google-account-1"
        loadReceiptDetail={loadReceiptDetail}
        receipts={initialReceipts}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Myntra/ }));
    expect(await screen.findByTestId("receipt-detail")).toBeVisible();

    rerender(
      <GmailRecentReceipts
        accountKey="google-account-1"
        loadReceiptDetail={loadReceiptDetail}
        receipts={allReceipts}
      />,
    );

    expect(screen.getByTestId("receipt-detail")).toBeVisible();
    expect(screen.getByText("Original selected source")).toBeVisible();
    const openDetail = screen.getByRole("dialog");
    expect(within(openDetail).queryByText("Newer purchase source")).toBeNull();
    expect(within(openDetail).queryByText(/899/)).toBeNull();
    expect(
      within(openDetail).getAllByText("Not available").length,
    ).toBeGreaterThan(0);
  });

  it("shows every normalized same-transaction event in the existing detail sheet", async () => {
    const receipts: ReceiptListItem[] = [
      {
        id: 61,
        source_id: "gmail_live_source_61",
        source_kind: "gmail_live",
        gmail_message_id: "message-61",
        merchant_name: "Kyari.co",
        category: "Shopping",
        category_confidence: 0.95,
        document_kind: "order_confirmation",
        event_type: "purchase",
        identifiers: [{ kind: "order", value: "KYARI-1" }],
        amount: 374,
        currency: "INR",
        subject: "Your order is confirmed",
        gmail_internal_date: "2026-09-06T08:00:00Z",
      },
      {
        id: 62,
        source_id: "gmail_live_source_62",
        source_kind: "gmail_live",
        gmail_message_id: "message-62",
        merchant_name: "Kyari.co",
        category: "Shopping",
        category_confidence: 0.95,
        document_kind: "fulfillment",
        event_type: "fulfillment",
        identifiers: [{ kind: "order", value: "KYARI-1" }],
        status: "delivered",
        subject: "Your package was delivered",
        gmail_internal_date: "2026-09-12T08:00:00Z",
      },
    ];
    render(
      <GmailRecentReceipts
        accountKey="google-account-1"
        loadReceiptDetail={detailLoader(receipts)}
        receipts={receipts}
      />,
    );

    expect(screen.getAllByTestId("receipt-row")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /Kyari\.co/ }));
    const detail = within(await screen.findByTestId("receipt-detail"));
    expect(detail.getByText("Activity")).toBeVisible();
    expect(detail.getAllByText("Delivered")).toHaveLength(2);
    expect(detail.getAllByText("Order confirmation")).toHaveLength(2);
    expect(detail.getByText("Your package was delivered")).toBeVisible();
    expect(detail.getAllByText("Your order is confirmed")).toHaveLength(2);
  });

  it("renders exact 3-decimal KWD, Structured receipt provenance, and compact Items breakdown in detail", async () => {
    const receipts: ReceiptListItem[] = [
      {
        id: 70,
        source_id: "gmail_live_source_70",
        source_kind: "gmail_live",
        gmail_message_id: "message-70",
        merchant_name: "Kuwait Roasters",
        category: "Food",
        category_confidence: 0.96,
        status: "paid",
        event_type: "purchase",
        amount: 12.5,
        amount_decimal: "12.500",
        currency: "KWD",
        extraction_tier: "tier0_structured",
        amount_provenance: "structured_jsonld",
        line_items: [
          { description: "Whole Bean Blend", quantity: 2, amount_decimal: "10.000" },
          { description: "Filter Papers", quantity: 1, amount_decimal: "2.500" },
        ],
        receipt_date: "2026-10-15T10:00:00Z",
      },
    ];
    render(
      <GmailRecentReceipts
        accountKey="google-account-1"
        loadReceiptDetail={detailLoader(receipts)}
        receipts={receipts}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Kuwait Roasters/ }));
    const detail = within(await screen.findByTestId("receipt-detail"));
    expect(detail.getByText("Structured receipt")).toBeVisible();
    expect(detail.getByText(/12\.500/)).toBeVisible();
    const itemsCard = within(detail.getByTestId("receipt-line-items"));
    expect(itemsCard.getByText("Items")).toBeVisible();
    expect(itemsCard.getByText(/Whole Bean Blend/)).toBeVisible();
    expect(itemsCard.getByText("×2")).toBeVisible();
    expect(itemsCard.getByText(/Filter Papers/)).toBeVisible();
  });

  it("never leaks unreviewed merchant domains to external favicon hosts and renders zero-network monogram/icon fallback", () => {
    const { container } = render(
      <ReceiptMerchantLogo
        merchantName="LetsAimIt"
        logoDomain={null}
        category="SaaS"
        iconHint="software"
        displayKind="merchant"
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).not.toContain("duckduckgo");
    expect(container.querySelector('[data-logo-kind="category"]')).not.toBeNull();

    const { container: monogramContainer } = render(
      <ReceiptMerchantLogo
        merchantName="LetsAimIt"
        logoDomain={null}
        category={null}
        iconHint={null}
        displayKind="merchant"
      />,
    );
    expect(monogramContainer.querySelector("img")).toBeNull();
    expect(monogramContainer.querySelector('[data-logo-kind="monogram"]')?.textContent).toBe("LA");
  });

  it("populates dynamic category filters, self-heals when a category disappears, and saves 1-tap encrypted category overrides with Back layer unwinding", async () => {
    publishValidatedAuthSessionOwner("owner-phase3");
    Object.defineProperty(window, "indexedDB", { value: new IDBFactory(), configurable: true });
    Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
    const prefsSession = {
      userId: "owner-phase3",
      vaultKey: "34".repeat(32),
      vaultOwnerToken: "owner-token",
    };

    const receipts: ReceiptListItem[] = [
      {
        id: 81,
        source_id: "gmail_live_source_81",
        source_kind: "gmail_live",
        gmail_message_id: "message-81",
        merchant_name: "LetsAimIt",
        merchant_domain: "letsaimit.com",
        category: "Software & Subscriptions",
        icon_hint: "software",
        category_confidence: 0.92,
        status: "paid",
        event_type: "purchase",
        amount: 999,
        currency: "INR",
        receipt_date: "2026-10-15T10:00:00Z",
      },
      {
        id: 82,
        source_id: "gmail_live_source_82",
        source_kind: "gmail_live",
        gmail_message_id: "message-82",
        merchant_name: "Apollo Clinic",
        merchant_domain: "apolloclinic.in",
        category: "Healthcare",
        icon_hint: "health",
        category_confidence: 0.95,
        status: "paid",
        event_type: "purchase",
        amount: 1200,
        currency: "INR",
        receipt_date: "2026-10-16T10:00:00Z",
      },
    ];

    render(
      <GmailRecentReceipts
        accountKey="google-account-phase3"
        loadReceiptDetail={detailLoader(receipts)}
        receipts={receipts}
        prefsSession={prefsSession}
      />,
    );

    // Zero external logo leaks on unreviewed domains.
    expect(document.querySelector("img")).toBeNull();

    // Dynamic category filter includes Healthcare & Software & Subscriptions.
    const categorySelect = screen.getByTestId("receipt-category-filter") as HTMLButtonElement;
    fireEvent.click(categorySelect);
    const categoryListbox = await screen.findByRole("listbox");
    expect(
      within(categoryListbox)
        .getAllByRole("option")
        .map((o) => o.textContent ?? ""),
    ).toEqual(
      expect.arrayContaining([
        "All categories",
        expect.stringContaining("Healthcare"),
        expect.stringContaining("Software & Subscriptions"),
      ]),
    );
    fireEvent.keyDown(categoryListbox, { key: "Escape" });
    fireEvent.change(categorySelect, { target: { value: "Healthcare" } });
    expect(screen.getAllByTestId("receipt-row")).toHaveLength(1);
    expect(screen.getByText("Apollo Clinic")).toBeVisible();

    // Reset filter and open LetsAimIt detail -> tap Category -> create "AI Tools" -> unwind Back layer check.
    fireEvent.change(categorySelect, { target: { value: "all" } });
    fireEvent.click(screen.getByRole("button", { name: /LetsAimIt/ }));
    const detail = within(await screen.findByTestId("receipt-detail"));
    fireEvent.click(detail.getByTestId("receipt-category-edit-trigger"));
    expect(await screen.findByTestId("receipt-category-picker")).toBeVisible();

    // Back layer unwinds Category Picker before Receipt Detail.
    act(() => {
      expect(unwindBackLayer("/one/gmail")).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("receipt-category-picker")).toBeNull();
    });
    expect(screen.getByTestId("receipt-detail")).toBeVisible();

    // Re-open picker, select merchant-wide scope, and create a custom category "AI Tools" with Phosphor icon.
    fireEvent.click(within(screen.getByTestId("receipt-detail")).getByTestId("receipt-category-edit-trigger"));
    const picker = within(await screen.findByTestId("receipt-category-picker"));
    fireEvent.click(picker.getByTestId("category-scope-merchant"));
    fireEvent.click(picker.getByTestId("create-category-trigger"));
    fireEvent.change(picker.getByTestId("create-category-input"), { target: { value: "AI Tools" } });
    fireEvent.click(picker.getByTestId("category-icon-cloud"));
    fireEvent.click(picker.getByTestId("create-category-save"));

    await waitFor(() => {
      expect(screen.queryByTestId("receipt-category-picker")).toBeNull();
    });
    expect(within(screen.getByTestId("receipt-detail")).getByText("AI Tools")).toBeVisible();
    await waitFor(async () => {
      const persisted = await loadReceiptPreferences(prefsSession, "google-account-phase3");
      expect(persisted?.merchant_overrides.letsaimit).toMatchObject({
        category: "AI Tools",
        icon_hint: "cloud",
      });
    });
  });

  it("shows zero-shift Checking details indicator, supports manual Resolve details with error retry, offline disable, and Back abort", async () => {
    const receipts: ReceiptListItem[] = [
      {
        id: 91,
        source_id: "resolve-source-1",
        source_kind: "gmail_live",
        gmail_message_id: "resolve-msg-1",
        merchant_name: "Apollo Clinic",
        category: "Healthcare",
        category_confidence: 0.94,
        status: null,
        attention_state: "needs_review",
        attention_reason: "low_confidence",
        amount: null,
        currency: null,
        resolvable_signals: ["attachment_ocr", "thread_context"],
        receipt_date: "2026-10-18T10:00:00Z",
      },
    ];
    let resolveDeferred!: (value: { status: "resolved" | "unchanged" | "unavailable"; item: ReceiptListItem | null }) => void;
    let capturedSignal: AbortSignal | undefined;
    const onResolve = vi
      .fn()
      .mockRejectedValueOnce(new Error("Transient error"))
      .mockImplementationOnce((_key: string, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return new Promise((resolve) => {
          resolveDeferred = resolve;
        });
      });

    // External resolvingKeys replaces "Needs review" cleanly with "Checking details…".
    const { rerender } = render(
      <GmailRecentReceipts
        accountKey="resolve-account"
        receipts={receipts}
        loadReceiptDetail={detailLoader(receipts)}
        resolvingKeys={["resolve-source-1"]}
        onResolveReceipt={onResolve}
        autoEnrichActive={false}
      />,
    );
    expect(screen.getByTestId("receipt-row-resolving")).toHaveTextContent("Checking details…");
    expect(screen.queryByText("Needs review")).not.toBeInTheDocument();

    // Clear external resolvingKeys -> "Needs review" returns.
    rerender(
      <GmailRecentReceipts
        accountKey="resolve-account"
        receipts={receipts}
        loadReceiptDetail={detailLoader(receipts)}
        resolvingKeys={[]}
        onResolveReceipt={onResolve}
        autoEnrichActive={false}
      />,
    );
    expect(screen.getByText("Needs review")).toBeVisible();

    // Open Detail -> click Resolve details -> transient error shows calm inline error + Try again.
    fireEvent.click(screen.getByTestId("receipt-row"));
    const detail = within(await screen.findByTestId("receipt-detail"));
    const resolveButton = detail.getByTestId("receipt-resolve-button");
    expect(resolveButton).toHaveTextContent("Resolve details");
    fireEvent.click(resolveButton);
    await waitFor(() => {
      expect(detail.getByText(/Couldn’t check receipt details right now/i)).toBeVisible();
    });
    expect(detail.getByTestId("receipt-resolve-button")).toHaveTextContent("Try again");

    // Retry -> enters aria-busy="true", then updates amount & "Scanned attachment" provenance on success.
    fireEvent.click(detail.getByTestId("receipt-resolve-button"));
    await waitFor(() => {
      expect(detail.getByTestId("receipt-resolve-button")).toHaveAttribute("aria-busy", "true");
    });
    expect(capturedSignal?.aborted).toBe(false);
    act(() => {
      resolveDeferred({
        status: "resolved",
        item: {
          ...receipts[0]!,
          amount: 1450,
          amount_decimal: "1450.00",
          currency: "INR",
          attention_state: "none",
          attention_reason: null,
          extraction_tier: "tier2_adk_deep",
          amount_provenance: "attachment_ocr",
          resolvable_signals: [],
          enrichment_state: "resolved",
        },
      });
    });
    await waitFor(() => {
      expect(detail.queryByTestId("receipt-resolve-button")).not.toBeInTheDocument();
    });
    expect(detail.getByText("Scanned attachment")).toBeVisible();
    expect(detail.getByText(/1,450\.00/)).toBeVisible();

    // Offline disables the Resolve details button and shows calm offline note.
    fireEvent.click(screen.getByRole("button", { name: "Close detail panel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    const offlineItem: ReceiptListItem = {
      ...receipts[0]!,
      id: 92,
      source_id: "resolve-source-offline",
      gmail_message_id: "resolve-msg-offline",
    };
    rerender(
      <GmailRecentReceipts
        accountKey="resolve-account-offline"
        receipts={[offlineItem]}
        loadReceiptDetail={detailLoader([offlineItem])}
        onResolveReceipt={onResolve}
        autoEnrichActive={false}
      />,
    );
    fireEvent.click(screen.getByTestId("receipt-row"));
    const offlineDetail = within(await screen.findByTestId("receipt-detail"));
    expect(offlineDetail.getByTestId("receipt-resolve-button")).toBeDisabled();
    expect(
      offlineDetail.getByText("Connect to the internet to check attachments or thread details."),
    ).toBeVisible();

    // Pressing Back / closing Detail while resolving dismisses immediately and aborts the signal.
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(true);
    fireEvent(window, new Event("online"));
    let abortedSignal: AbortSignal | undefined;
    const hangingResolve = vi.fn((_key: string, opts?: { signal?: AbortSignal }) => {
      abortedSignal = opts?.signal;
      return new Promise<{ status: "resolved"; item: ReceiptListItem }>(() => undefined);
    });
    rerender(
      <GmailRecentReceipts
        accountKey="resolve-account-offline"
        receipts={[offlineItem]}
        loadReceiptDetail={detailLoader([offlineItem])}
        onResolveReceipt={hangingResolve}
        autoEnrichActive={false}
      />,
    );
    const activeDetail = within(await screen.findByTestId("receipt-detail"));
    fireEvent.click(activeDetail.getByTestId("receipt-resolve-button"));
    await waitFor(() => expect(hangingResolve).toHaveBeenCalledOnce());
    expect(abortedSignal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Close detail panel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(abortedSignal?.aborted).toBe(true);
  });

  it("frugally auto-enriches at most 2 visible needs_review rows strictly 1 at a time and never loops on unavailable", async () => {
    const receipts: ReceiptListItem[] = [
      {
        id: 101,
        source_id: "auto-1",
        source_kind: "gmail_live",
        gmail_message_id: "auto-msg-1",
        merchant_name: "Store One",
        category: "Shopping",
        category_confidence: 0.9,
        attention_state: "needs_review",
        attention_reason: "low_confidence",
        resolvable_signals: ["thread_context"],
        receipt_date: "2026-10-20T10:00:00Z",
      },
      {
        id: 102,
        source_id: "auto-2",
        source_kind: "gmail_live",
        gmail_message_id: "auto-msg-2",
        merchant_name: "Store Two",
        category: "Shopping",
        category_confidence: 0.9,
        attention_state: "needs_review",
        attention_reason: "low_confidence",
        resolvable_signals: ["attachment_ocr"],
        receipt_date: "2026-10-19T10:00:00Z",
      },
      {
        id: 103,
        source_id: "auto-3",
        source_kind: "gmail_live",
        gmail_message_id: "auto-msg-3",
        merchant_name: "Store Three",
        category: "Shopping",
        category_confidence: 0.9,
        attention_state: "needs_review",
        attention_reason: "low_confidence",
        resolvable_signals: ["merchant_peers"],
        receipt_date: "2026-10-18T10:00:00Z",
      },
      {
        id: 104,
        source_id: "auto-unavailable",
        source_kind: "gmail_live",
        gmail_message_id: "auto-msg-4",
        merchant_name: "Store Four",
        category: "Shopping",
        category_confidence: 0.9,
        attention_state: "needs_review",
        attention_reason: "low_confidence",
        resolvable_signals: ["thread_context"],
        enrichment_state: "unavailable",
        receipt_date: "2026-10-21T10:00:00Z",
      },
    ];

    let activeCount = 0;
    let maxConcurrency = 0;
    const calls: string[] = [];
    const resolvers: Array<() => void> = [];
    const onResolve = vi.fn(async (key: string, opts?: { signal?: AbortSignal; timeoutMs?: number }) => {
      expect(opts?.timeoutMs).toBe(20_000);
      calls.push(key);
      activeCount += 1;
      maxConcurrency = Math.max(maxConcurrency, activeCount);
      await new Promise<void>((resolve) => {
        resolvers.push(() => {
          activeCount -= 1;
          resolve();
        });
      });
      if (key === "auto-1") {
        return { status: "unavailable" as const, item: null };
      }
      return {
        status: "resolved" as const,
        item: { ...receipts[1]!, amount: 42, currency: "USD", enrichment_state: "resolved" as const, resolvable_signals: [] },
      };
    });

    const { rerender } = render(
      <GmailRecentReceipts
        accountKey="auto-enrich-account"
        receipts={receipts}
        loadReceiptDetail={detailLoader(receipts)}
        onResolveReceipt={onResolve}
        autoEnrichActive
      />,
    );

    // Strictly 1 at a time: only auto-1 starts first (auto-unavailable is skipped!).
    await waitFor(() => expect(calls).toEqual(["auto-1"]));
    expect(maxConcurrency).toBe(1);

    // Complete auto-1 as "unavailable" -> auto-2 starts next, never retrying auto-1.
    act(() => {
      resolvers.shift()?.();
    });
    await waitFor(() => expect(calls).toEqual(["auto-1", "auto-2"]));
    expect(maxConcurrency).toBe(1);

    // Complete auto-2 -> hard cap of 2 reached, auto-3 is NEVER called!
    act(() => {
      resolvers.shift()?.();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    rerender(
      <GmailRecentReceipts
        accountKey="auto-enrich-account"
        receipts={[...receipts]}
        loadReceiptDetail={detailLoader(receipts)}
        onResolveReceipt={onResolve}
        autoEnrichActive
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls).toEqual(["auto-1", "auto-2"]);
    expect(onResolve).toHaveBeenCalledTimes(2);

    // Tab hide aborts any in-flight background auto-enrich immediately.
    let activeAutoSignal: AbortSignal | undefined;
    const hideResolve = vi.fn((_key: string, opts?: { signal?: AbortSignal }) => {
      activeAutoSignal = opts?.signal;
      return new Promise<{ status: "resolved"; item: ReceiptListItem }>(() => undefined);
    });
    rerender(
      <GmailRecentReceipts
        accountKey="auto-enrich-hide-account"
        receipts={[receipts[0]!]}
        loadReceiptDetail={detailLoader([receipts[0]!])}
        onResolveReceipt={hideResolve}
        autoEnrichActive
      />,
    );
    await waitFor(() => expect(hideResolve).toHaveBeenCalledOnce());
    expect(activeAutoSignal?.aborted).toBe(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    expect(activeAutoSignal?.aborted).toBe(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });

  it("handles auto-enrich chaos: account switch mid-flight without bleed or lockup, benign aborts preserving quota, and manual 3rd-item resolve after cap", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const makeItem = (id: number, key: string, merchant: string): ReceiptListItem => ({
      id,
      source_id: key,
      source_kind: "gmail_live",
      gmail_message_id: `msg-${key}`,
      merchant_name: merchant,
      category: "Shopping",
      category_confidence: 0.9,
      attention_state: "needs_review",
      attention_reason: "low_confidence",
      resolvable_signals: ["attachment_ocr"],
      receipt_date: `2026-10-${String(20 - (id % 10)).padStart(2, "0")}T10:00:00Z`,
    });

    const accountAItems = [makeItem(201, "shared-key-1", "Account A Shop")];
    const accountBItems = [
      makeItem(202, "shared-key-1", "Account B Shop 1"),
      makeItem(203, "acct-b-2", "Account B Shop 2"),
      makeItem(204, "acct-b-3", "Account B Shop 3"),
    ];

    const calls: string[] = [];
    let abortFirstAccount = true;
    const onResolve = vi.fn(async (key: string, opts?: { signal?: AbortSignal }) => {
      calls.push(key);
      if (abortFirstAccount) {
        abortFirstAccount = false;
        return await new Promise<never>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return {
        status: "resolved" as const,
        item: {
          ...accountBItems[0]!,
          source_id: key,
          amount: 55,
          amount_decimal: "55.00",
          currency: "USD",
          enrichment_state: "resolved" as const,
          resolvable_signals: [],
        },
      };
    });

    // 1. Account A starts auto-enrich on "shared-key-1", switches to Account B mid-flight ->
    // Account B MUST NOT inherit unavailableRef bleed for "shared-key-1" and MUST NOT lock up!
    const { rerender } = render(
      <GmailRecentReceipts
        accountKey="chaos-account-A"
        receipts={accountAItems}
        loadReceiptDetail={detailLoader(accountAItems)}
        onResolveReceipt={onResolve}
        autoEnrichActive
      />,
    );
    await waitFor(() => expect(calls).toEqual(["shared-key-1"]));

    rerender(
      <GmailRecentReceipts
        accountKey="chaos-account-B"
        receipts={accountBItems}
        loadReceiptDetail={detailLoader(accountBItems)}
        onResolveReceipt={onResolve}
        autoEnrichActive
      />,
    );
    await waitFor(() => expect(calls).toEqual(["shared-key-1", "shared-key-1", "acct-b-2"]));

    // Manual 3rd-item resolve still works after auto-enrich hit max-2 cap!
    fireEvent.click(screen.getByRole("button", { name: /Account B Shop 3/ }));
    const detail3 = within(await screen.findByTestId("receipt-detail"));
    fireEvent.click(detail3.getByTestId("receipt-resolve-button"));
    await waitFor(() => expect(calls).toEqual(["shared-key-1", "shared-key-1", "acct-b-2", "acct-b-3"]));

    // 2. Rapid isScanning flip / tab hide->show aborts benignly without burning max-2 quota or blacklisting.
    const scanCalls: string[] = [];
    let stallOnce = true;
    const scanAwareResolve = vi.fn(async (key: string, opts?: { signal?: AbortSignal }) => {
      scanCalls.push(key);
      if (stallOnce) {
        stallOnce = false;
        return await new Promise<never>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Scan started", "AbortError"));
          });
        });
      }
      return {
        status: "resolved" as const,
        item: { ...accountBItems[0]!, source_id: key, amount: 99, currency: "USD", enrichment_state: "resolved" as const, resolvable_signals: [] },
      };
    });

    rerender(
      <GmailRecentReceipts
        accountKey="chaos-account-scan-flip"
        receipts={accountBItems}
        loadReceiptDetail={detailLoader(accountBItems)}
        onResolveReceipt={scanAwareResolve}
        isScanning={false}
        autoEnrichActive
      />,
    );
    await waitFor(() => expect(scanCalls).toEqual(["shared-key-1"]));

    // Flip isScanning true -> false -> benign abort must NOT burn quota; both row 1 and row 2 complete!
    rerender(
      <GmailRecentReceipts
        accountKey="chaos-account-scan-flip"
        receipts={accountBItems}
        loadReceiptDetail={detailLoader(accountBItems)}
        onResolveReceipt={scanAwareResolve}
        isScanning
        autoEnrichActive
      />,
    );
    rerender(
      <GmailRecentReceipts
        accountKey="chaos-account-scan-flip"
        receipts={accountBItems}
        loadReceiptDetail={detailLoader(accountBItems)}
        onResolveReceipt={scanAwareResolve}
        isScanning={false}
        autoEnrichActive
      />,
    );
    await waitFor(() => expect(scanCalls).toEqual(["shared-key-1", "shared-key-1", "acct-b-2"]));
  });

  it("guards manual Resolve details double-click, surfaces 503 busy & timeout copy, resets picker/account state, updates Detail header icon, and formats YYYY-MM-DD without UTC shift", async () => {
    const receiptA: ReceiptListItem = {
      id: 301,
      source_id: "manual-chaos-1",
      source_kind: "gmail_live",
      gmail_message_id: "manual-msg-1",
      merchant_name: "Apollo Clinic",
      category: "Healthcare",
      icon_hint: "health",
      category_confidence: 0.95,
      status: "paid",
      attention_state: "needs_review",
      attention_reason: "low_confidence",
      amount: null,
      currency: null,
      resolvable_signals: ["attachment_ocr"],
      transaction_date: "2026-10-01",
      receipt_date: "2026-10-01",
    };
    const receiptB: ReceiptListItem = {
      ...receiptA,
      id: 302,
      source_id: "manual-chaos-2",
      gmail_message_id: "manual-msg-2",
      merchant_name: "Cloud Vendor",
      category: "Software & Subscriptions",
      icon_hint: "software",
    };

    let releaseFirst!: () => void;
    const onResolve = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            releaseFirst = () =>
              reject(
                new GmailReceiptRequestError(
                  "Deep receipt resolution is busy.",
                  503,
                  "GMAIL_RECEIPT_RESOLVE_BUSY",
                  true,
                ),
              );
          }),
      )
      .mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));

    const { rerender } = render(
      <GmailRecentReceipts
        accountKey="manual-chaos-acct"
        receipts={[receiptA, receiptB]}
        loadReceiptDetail={detailLoader([receiptA, receiptB])}
        onResolveReceipt={onResolve}
        onSaveCategoryOverride={vi.fn()}
        autoEnrichActive={false}
      />,
    );

    // Calendar date "2026-10-01" renders "Oct 1" inside October 2026 without UTC-to-local backward shift.
    expect(screen.getByText(/October 2026/)).toBeVisible();
    expect(screen.getAllByTestId("receipt-row")[0]).toHaveTextContent("Oct 1");

    // Open Detail -> synchronous double-click dispatches only ONCE, then 503 busy copy surfaces!
    fireEvent.click(screen.getByRole("button", { name: /Apollo Clinic/ }));
    const detail = within(await screen.findByTestId("receipt-detail"));
    const resolveBtn = detail.getByTestId("receipt-resolve-button");
    fireEvent.click(resolveBtn);
    fireEvent.click(resolveBtn);
    expect(onResolve).toHaveBeenCalledTimes(1);

    act(() => {
      releaseFirst();
    });
    await waitFor(() => {
      expect(
        detail.getByText("Deep receipt resolution is busy. Please try again shortly."),
      ).toBeVisible();
    });

    // Retry -> TimeoutError (when caller didn't abort!) surfaces calm timeout copy (never swallowed!).
    fireEvent.click(detail.getByTestId("receipt-resolve-button"));
    await waitFor(() => {
      expect(
        detail.getByText("Checking receipt details took too long. Please try again."),
      ).toBeVisible();
    });

    // Open Category Picker, change category to "AI Tools" + "cloud", and verify Detail header logo reflects override!
    fireEvent.click(detail.getByTestId("receipt-category-edit-trigger"));
    const picker = within(await screen.findByTestId("receipt-category-picker"));
    fireEvent.click(picker.getByTestId("create-category-trigger"));
    fireEvent.change(picker.getByTestId("create-category-input"), { target: { value: "AI Tools" } });
    fireEvent.click(picker.getByTestId("category-icon-cloud"));
    fireEvent.click(picker.getByTestId("create-category-save"));
    await waitFor(() => expect(screen.queryByTestId("receipt-category-picker")).toBeNull());

    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector('[data-slot="receipt-merchant-logo"]')).toHaveAttribute(
      "data-receipt-category",
      "AI Tools",
    );

    // Open Category Picker again, then close Detail -> reopening another receipt MUST NOT reopen Category Picker!
    fireEvent.click(detail.getByTestId("receipt-category-edit-trigger"));
    expect(await screen.findByTestId("receipt-category-picker")).toBeVisible();
    const closeButtons = screen.getAllByRole("button", { name: "Close detail panel", hidden: true });
    fireEvent.click(closeButtons[0]!);
    await waitFor(() => expect(screen.queryByTestId("receipt-detail")).toBeNull());
    expect(screen.queryByTestId("receipt-category-picker")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Cloud Vendor/ }));
    await screen.findByTestId("receipt-detail");
    expect(screen.queryByTestId("receipt-category-picker")).toBeNull();

    // Switching accountKey closes Detail and does not leak Owner A's custom category filter to Owner B.
    rerender(
      <GmailRecentReceipts
        accountKey="manual-chaos-acct-B"
        receipts={[receiptB]}
        loadReceiptDetail={detailLoader([receiptB])}
        onResolveReceipt={onResolve}
        autoEnrichActive={false}
      />,
    );
    await waitFor(() => expect(screen.queryByTestId("receipt-detail")).toBeNull());
  });

  it("prevents stale preferences load from clobbering a concurrent save and blocks save when vault locks mid-save", async () => {
    publishValidatedAuthSessionOwner("owner-prefs-race");
    Object.defineProperty(window, "indexedDB", { value: new IDBFactory(), configurable: true });
    Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
    const prefsSession = {
      userId: "owner-prefs-race",
      vaultKey: "56".repeat(32),
      vaultOwnerToken: "owner-token-race",
    };
    const item: ReceiptListItem = {
      id: 401,
      source_id: "prefs-race-1",
      source_kind: "gmail_live",
      gmail_message_id: "prefs-race-msg-1",
      merchant_name: "Cursor",
      category: "Software & Subscriptions",
      icon_hint: "software",
      category_confidence: 0.95,
      status: "paid",
      amount: 20,
      currency: "USD",
      receipt_date: "2026-10-15T10:00:00Z",
    };

    let releaseSlowLoad!: (val: { prefs: ReceiptPreferencesModule.ReceiptPreferencesV1 | null; revision: number }) => void;
    vi.spyOn(ReceiptPreferencesModule, "loadReceiptPreferencesWithRevision").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSlowLoad = resolve;
        }),
    );

    render(
      <GmailRecentReceipts
        accountKey="prefs-race-account"
        receipts={[item]}
        loadReceiptDetail={detailLoader([item])}
        prefsSession={prefsSession}
        autoEnrichActive={false}
      />,
    );

    // User saves "AI Tools" (merchant-wide) BEFORE slow initial load resolves.
    fireEvent.click(screen.getByRole("button", { name: /Cursor/ }));
    const detail = within(await screen.findByTestId("receipt-detail"));
    fireEvent.click(detail.getByTestId("receipt-category-edit-trigger"));
    const picker = within(await screen.findByTestId("receipt-category-picker"));
    fireEvent.click(picker.getByTestId("category-scope-merchant"));
    fireEvent.click(picker.getByTestId("create-category-trigger"));
    fireEvent.change(picker.getByTestId("create-category-input"), { target: { value: "AI Tools" } });
    fireEvent.click(picker.getByTestId("category-icon-cloud"));
    fireEvent.click(picker.getByTestId("create-category-save"));
    await waitFor(() => expect(screen.queryByTestId("receipt-category-picker")).toBeNull());
    expect(within(screen.getByTestId("receipt-detail")).getByText("AI Tools")).toBeVisible();
    // List row subtitle (secondaryDetail) must update immediately alongside the detail drawer.
    expect(screen.getByTestId("receipt-row")).toHaveTextContent("AI Tools");
    expect(screen.getByTestId("receipt-row")).not.toHaveTextContent("Software & Subscriptions");
    // Wait for background optimistic persistence to commit before simulating vault lock on the next edit.
    await waitFor(async () => {
      const committed = await loadReceiptPreferences(prefsSession, "prefs-race-account");
      expect(committed?.merchant_overrides.cursor?.category).toBe("AI Tools");
    });

    // Now the stale initial load finishes with null -> MUST NOT clobber "AI Tools"!
    act(() => {
      releaseSlowLoad({ prefs: null, revision: 0 });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(within(screen.getByTestId("receipt-detail")).getByText("AI Tools")).toBeVisible();
    expect(screen.getByTestId("receipt-row")).toHaveTextContent("AI Tools");

    // Vault locks mid-save -> background save rejects with authority_changed, rolls back, and reopens picker with alert!
    const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args) => {
      advanceVaultSessionEpoch();
      return origEncrypt(...args);
    });
    fireEvent.click(within(screen.getByTestId("receipt-detail")).getByTestId("receipt-category-edit-trigger"));
    const picker2 = within(await screen.findByTestId("receipt-category-picker"));
    fireEvent.click(picker2.getByTestId("create-category-trigger"));
    fireEvent.change(picker2.getByTestId("create-category-input"), { target: { value: "Blocked Vault" } });
    fireEvent.click(picker2.getByTestId("create-category-save"));
    await waitFor(() => {
      expect(within(screen.getByTestId("receipt-category-picker")).getByRole("alert")).toBeVisible();
    });
    expect(within(screen.getByTestId("receipt-detail")).getByText("AI Tools")).toBeVisible();
    const persisted = await loadReceiptPreferences(prefsSession, "prefs-race-account");
    expect(persisted?.merchant_overrides.cursor?.category).toBe("AI Tools");
  });
});
