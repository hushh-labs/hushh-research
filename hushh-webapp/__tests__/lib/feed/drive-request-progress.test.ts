import { describe, expect, it } from "vitest";

import { projectFeedDriveProgress } from "@/lib/feed/drive-request-progress";
import {
  describeFeedDrivePayment,
  formatPaymentRemaining,
  projectFeedDrivePayments,
} from "@/lib/feed/drive-request-payment";
import type { ConsentCenterEntry } from "@/lib/services/consent-center-service";

const requestId = "document_share_request:123e4567-e89b-12d3-a456-426614174000";

function entry(overrides: Partial<ConsentCenterEntry> = {}): ConsentCenterEntry {
  return {
    id: requestId,
    kind: "incoming_request",
    status: "pending",
    action: "read",
    counterpart_type: "person",
    issued_at: "2026-09-29T10:00:00Z",
    metadata: {
      request_source: "drive_document_share_request",
      direction: "incoming",
      automatic_progress_active: true,
      automatic_progress_stage: "finding",
    },
    ...overrides,
  };
}

describe("projectFeedDriveProgress", () => {
  it("shows setup before an order and advances from bank setup to price without a Pay action", () => {
    const waiting = entry({ kind: "outgoing_request", counterpart_label: "Meena", metadata: {
      ...entry().metadata, direction: "outgoing", ownerPayoutAccountReady: false,
      ownerPriceRequired: true, automatic_progress_active: false,
    } });
    expect(projectFeedDriveProgress([waiting])[0]).toMatchObject({
      title: "Waiting for owner setup", description: "Documents from Meena",
    });
    expect(projectFeedDrivePayments([waiting])).toEqual([]);
    const priced = { ...waiting, metadata: { ...waiting.metadata, ownerPayoutAccountReady: true } };
    expect(projectFeedDriveProgress([priced])[0]?.title).toBe("Waiting for price");
    expect(projectFeedDrivePayments([priced])).toEqual([]);
    expect(projectFeedDriveProgress([{ ...waiting, metadata: { ...waiting.metadata, paymentStatus: "paid" } }])).toEqual([]);
    expect(projectFeedDriveProgress([{ ...waiting, metadata: { ...waiting.metadata, paymentStatus: "expired" } }])).toEqual([]);
  });

  it("shows a received automatic request without exposing unconfirmed file details", () => {
    const rows = projectFeedDriveProgress([entry({ metadata: {
      ...entry().metadata,
      file_names: ["unconfirmed.pdf"],
      candidate_count: 7,
    } })]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: "Finding your documents",
      description: "Trusted Circle request. Sharing is automatic.",
    });
    expect(rows[0]?.href).toContain("requestId=document_share_request");
    expect(rows[0]?.href).not.toContain("requestView=sent");
    expect(JSON.stringify(rows)).not.toMatch(/unconfirmed\.pdf|candidate_count|7 files/i);
  });

  it("routes sent pending requests through the sent view", () => {
    const rows = projectFeedDriveProgress([entry({
      kind: "outgoing_request",
      metadata: { ...entry().metadata, direction: "outgoing" },
    })]);

    expect(rows[0]?.href).toContain("requestView=sent");
    expect(rows[0]).toMatchObject({
      title: "Finding documents",
      description: "Files appear once access is confirmed.",
    });
    const [sharing] = projectFeedDriveProgress([entry({
      kind: "outgoing_request",
      metadata: { ...entry().metadata, direction: "outgoing", automatic_progress_state: "sharing" },
    })]);
    expect(sharing?.title).toBe("Sharing documents with you");
  });

  // 2026-10-17: "One is preparing the document request" showed for an hour while nothing ran.
  it.each([
    ["owner-allowed", true, "Request allowed. The Drive search starts soon."],
    ["Trusted", false, "Trusted Circle request. The Drive search starts soon."],
  ])("shows a queued %s request as waiting, with when it entered the queue", (_kind, ownerAllowed, description) => {
    for (const direction of ["incoming", "outgoing"] as const) {
      const [row] = projectFeedDriveProgress([entry({
        kind: direction === "incoming" ? "incoming_request" : "outgoing_request",
        metadata: { ...entry().metadata, direction, owner_allowed: ownerAllowed,
          automatic_progress_stage: "preparing", automatic_progress_state: "queued",
          automatic_queued_at: "2026-10-17T02:32:50+00:00" },
      })]);
      expect(row).toMatchObject({ title: "Waiting to start", description, waiting: true,
        queuedAt: Date.parse("2026-10-17T02:32:50Z") });
      expect(JSON.stringify(row)).not.toMatch(/preparing|finding|sharing documents|paused/i);
    }
  });

  it("says a delayed request takes longer than usual and is saved, never paused", () => {
    const delayed = (direction: "incoming" | "outgoing") => projectFeedDriveProgress([entry({
      kind: direction === "incoming" ? "incoming_request" : "outgoing_request",
      metadata: { ...entry().metadata, direction, owner_allowed: true,
        automatic_progress_stage: "preparing", automatic_progress_state: "delayed",
        automatic_queued_at: "2026-10-17T02:32:50Z" },
    })])[0];
    expect(delayed("outgoing")).toMatchObject({ title: "Taking longer than usual",
      description: "Saved · continues automatically", waiting: true });
    expect(delayed("incoming")).toMatchObject({ title: "Taking longer than usual",
      description: "Saved · continues automatically", waiting: true });
    expect(JSON.stringify([delayed("incoming"), delayed("outgoing")])).not.toMatch(/paused/i);
    // Started work that no worker moves keeps its legacy stage but no working copy.
    const [stalled] = projectFeedDriveProgress([entry({ metadata: { ...entry().metadata,
      automatic_progress_stage: "finding", automatic_progress_state: "delayed",
      automatic_queued_at: "2026-10-17T02:40:00Z" } })]);
    expect(stalled).toMatchObject({ title: "Taking longer than usual", waiting: true,
      queuedAt: Date.parse("2026-10-17T02:40:00Z") });
    expect(JSON.stringify(stalled)).not.toMatch(/finding documents|Sharing is automatic/);
  });

  it("keeps working copy only for started work, and reads an older server's preparing as waiting", () => {
    const row = (metadata: Record<string, unknown>) =>
      projectFeedDriveProgress([entry({ metadata: { ...entry().metadata, ...metadata } })])[0];
    expect(row({ automatic_progress_state: "searching" })).toMatchObject({
      title: "Finding your documents" });
    expect(row({ automatic_progress_state: "searching" })?.waiting).toBeUndefined();
    expect(row({ automatic_progress_stage: "sharing", automatic_progress_state: "sharing" })?.title)
      .toBe("Sharing your documents");
    // No state field (older server): its "preparing" never meant work had started.
    expect(row({ automatic_progress_stage: "preparing" })).toMatchObject({
      title: "Waiting to start", waiting: true, queuedAt: null });
  });

  it("shows Trusted V1 content checking without claiming owner review or sharing", () => {
    for (const direction of ["incoming", "outgoing"] as const) {
      const rows = projectFeedDriveProgress([entry({
        kind: direction === "incoming" ? "incoming_request" : "outgoing_request",
        metadata: { ...entry().metadata, direction, v1_live_request: true,
          automatic_progress_stage: "checking" },
      })]);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.title).toBe("Checking documents");
      expect(rows[0]?.description).toBe("One is checking the documents for this request.");
      expect(rows[0]?.description).not.toMatch(/owner.*review|sharing|Trusted Circle/i);
      if (direction === "outgoing") expect(rows[0]?.href).toContain("requestView=sent");
    }
  });

  it("shows failed Trusted V1 evaluation as unavailable rather than checking forever", () => {
    const rows = projectFeedDriveProgress([entry({
      kind: "outgoing_request",
      metadata: { ...entry().metadata, direction: "outgoing", v1_live_request: true,
        automatic_progress_active: false, automatic_progress_stage: null,
        v1_evaluation_unavailable: true },
    })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Documents unavailable",
      description: "Couldn't verify documents" });
    expect(rows[0]?.href).toContain("requestView=sent");
  });

  it("says Request allowed, not Trusted Circle, once the owner allowed the request", () => {
    const allowed = { ...entry().metadata, owner_allowed: true };
    const rows = projectFeedDriveProgress([
      entry({ metadata: allowed }),
      entry({
        id: "document_share_request:11111111-1111-4111-8111-111111111111",
        kind: "outgoing_request",
        metadata: { ...allowed, direction: "outgoing" },
      }),
    ]);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.description).toMatch(/^Request allowed\. /);
    expect(JSON.stringify(rows)).not.toContain("Trusted Circle");
    const [trusted] = projectFeedDriveProgress([entry({ metadata: { ...allowed, owner_allowed: false } })]);
    expect(trusted?.description).toContain("Trusted Circle request");
  });

  it("keeps one row after a confirmed grant and opens the active detail", () => {
    const pending = entry();
    const active = entry({ kind: "active_grant", status: "active", metadata: {
      ...entry().metadata,
      automatic_progress_stage: "sharing",
    } });
    const rows = projectFeedDriveProgress([pending, active]);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toBe("Sharing your documents");
    expect(rows[0]?.href).toContain("tab=active");
  });

  it("ignores inactive, nonparticipant, malformed and settled entries", () => {
    const rows = projectFeedDriveProgress([
      entry({ metadata: { ...entry().metadata, automatic_progress_active: false } }),
      entry({ metadata: { ...entry().metadata, direction: "unknown" } }),
      entry({ id: "document_share_request:bad-id" }),
      entry({ status: "denied" }),
      entry({ kind: "history", status: "active" }),
    ]);
    expect(rows).toEqual([]);
  });

  it("shows Pay only after a Checkout session has a deadline", () => {
    const payment = entry({ kind: "outgoing_request", metadata: {
      ...entry().metadata, direction: "outgoing", paymentStatus: "awaiting_payment",
      paymentAmountCents: 1000, paymentCurrency: "usd", file_names: ["private.pdf"],
    } });
    expect(projectFeedDriveProgress([payment])).toEqual([]);
    expect(projectFeedDrivePayments([payment])).toEqual([]);
    const checkout = entry({ ...payment, metadata: {
      ...payment.metadata,
      paymentStatus: "checkout_open",
      checkoutExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    } });
    const rows = projectFeedDrivePayments([checkout]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "ready",
      title: "Pay $10 for your document request",
      description: expect.stringContaining("Requested "),
    });
    expect(JSON.stringify(rows)).not.toContain("private.pdf");
    expect(projectFeedDrivePayments([entry({ metadata: checkout.metadata })])).toEqual([]);
    expect(projectFeedDrivePayments([entry({ kind: "outgoing_request", metadata: {
      ...checkout.metadata, paymentStatus: "paid",
    } })])).toEqual([]);
  });

  it("waits for an enrolled owner's payout setup without exposing Pay", () => {
    const checkout = entry({ kind: "outgoing_request", metadata: {
      ...entry().metadata,
      direction: "outgoing",
      paymentStatus: "checkout_open",
      paymentAmountCents: 1000,
      paymentCurrency: "usd",
      checkoutExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      ownerPayoutAccountReady: false,
    } });
    const waiting = projectFeedDrivePayments([checkout])[0]!;
    expect(waiting).toMatchObject({
      status: "waiting_owner_setup",
      title: "Waiting for owner setup",
      href: expect.stringContaining("requestView=sent"),
    });
    expect(describeFeedDrivePayment(waiting).title).toBe("Waiting for owner setup");
    expect(projectFeedDrivePayments([entry({ ...checkout, metadata: {
      ...checkout.metadata, paymentStatus: "awaiting_payment",
      checkoutExpiresAt: null,
    } })])[0]?.status).toBe("waiting_owner_setup");
    expect(projectFeedDrivePayments([entry({ ...checkout, metadata: {
      ...checkout.metadata, ownerPayoutAccountReady: true,
    } })])[0]?.status).toBe("ready");
    expect(projectFeedDrivePayments([entry({ ...checkout, metadata: {
      ...checkout.metadata, ownerPayoutAccountReady: undefined,
    } })])[0]?.status).toBe("ready");
  });

  it("keeps an abandoned Checkout actionable without claiming sharing progress", () => {
    const payment = entry({ kind: "outgoing_request", metadata: {
      ...entry().metadata, direction: "outgoing", paymentStatus: "checkout_open",
      paymentAmountCents: 1000, paymentCurrency: "usd",
      checkoutExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    } });
    expect(projectFeedDrivePayments([payment])).toHaveLength(1);
    expect(projectFeedDriveProgress([payment])).toEqual([]);
  });

  it("shows the live payment deadline in compact copy", () => {
    const now = Date.parse("2026-09-29T10:00:00Z");
    const payment = entry({ kind: "outgoing_request", counterpart_label: "V", metadata: {
      ...entry().metadata,
      direction: "outgoing",
      paymentStatus: "checkout_open",
      checkoutExpiresAt: new Date(now + 299_000).toISOString(),
      paymentAmountCents: 1000,
      paymentCurrency: "usd",
    } });
    const row = projectFeedDrivePayments([payment], now)[0];
    expect(row).toMatchObject({
      status: "ready",
      expiresAt: now + 299_000,
      description: expect.stringMatching(/Requested .+ · 5m left/),
    });
    expect(describeFeedDrivePayment(row!, now + 298_500).description).toMatch(/ · 1s left$/);
    expect(formatPaymentRemaining(0)).toBe("0s left");
  });

  it("marks the bound link expired immediately when the local deadline passes", () => {
    const now = Date.parse("2026-09-29T10:00:00Z");
    const payment = entry({ kind: "outgoing_request", metadata: {
      ...entry().metadata,
      direction: "outgoing",
      paymentStatus: "checkout_open",
      checkoutExpiresAt: new Date(now + 1_000).toISOString(),
      paymentAmountCents: 1000,
      paymentCurrency: "usd",
    } });
    const row = projectFeedDrivePayments([payment], now)[0]!;
    expect(describeFeedDrivePayment(row, now + 1_001)).toMatchObject({
      status: "link_expired",
      title: "Payment link expired",
    });
  });

  it("names the file owner without exposing file names", () => {
    const payment = entry({ kind: "outgoing_request", counterpart_label: "V", metadata: {
      ...entry().metadata, direction: "outgoing", paymentStatus: "checkout_open",
      checkoutExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      paymentAmountCents: 1000, paymentCurrency: "usd", file_names: ["private.pdf"],
    } });
    const row = projectFeedDrivePayments([payment])[0];
    expect(row).toMatchObject({
      title: "Pay $10 for files from V",
      description: expect.stringContaining("Requested "),
    });
    expect(JSON.stringify(row)).not.toContain("private.pdf");
  });

  it("falls back to concise generic copy for technical identity labels", () => {
    const payment = entry({ kind: "outgoing_request", counterpart_label: "123e4567-e89b-12d3-a456-426614174000", metadata: {
      ...entry().metadata, direction: "outgoing", paymentStatus: "checkout_open",
      checkoutExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      paymentAmountCents: 1000, paymentCurrency: "usd",
    } });
    expect(projectFeedDrivePayments([payment])[0]?.title).toBe("Pay $10 for your document request");
  });

  it("prices Pay from the order amount through projection and live copy", () => {
    const now = Date.parse("2026-09-29T10:00:00Z");
    const payment = (paymentAmountCents: unknown, counterpart_label?: string) => entry({
      kind: "outgoing_request", counterpart_label, metadata: {
        ...entry().metadata, direction: "outgoing", paymentStatus: "checkout_open",
        checkoutExpiresAt: new Date(now + 300_000).toISOString(),
        paymentAmountCents, paymentCurrency: "usd",
      },
    });
    const owned = projectFeedDrivePayments([payment(2000, "V")], now)[0]!;
    expect(owned).toMatchObject({ amountCents: 2000, title: "Pay $20 for files from V" });
    expect(projectFeedDrivePayments([payment(2000)], now)[0]?.title).toBe("Pay $20 for your document request");
    expect(projectFeedDrivePayments([payment(1000)], now)[0]?.title).toBe("Pay $10 for your document request");
    expect(describeFeedDrivePayment(owned, now, { requestId: owned.requestId, purpose: {
      purpose: "Standup notes", periodStart: "2026-09-01", periodEnd: "2026-09-08",
    } }).title).toBe("Pay $20 · Standup notes");
  });

  it("drops a payment row unless the amount is an integer-cent USD price from $0.50 to $500", () => {
    const payment = (paymentAmountCents: unknown, paymentCurrency = "usd") => entry({
      kind: "outgoing_request", metadata: {
        ...entry().metadata, direction: "outgoing", paymentStatus: "checkout_open",
        checkoutExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        paymentAmountCents, paymentCurrency,
      },
    });
    expect(projectFeedDrivePayments([payment(51)])[0]).toMatchObject({ amountCents: 51, title: "Pay $0.51 for your document request" });
    for (const invalid of [payment(9), payment(0), payment(60_000), payment(2000.5), payment(2000, "eur")]) {
      expect(projectFeedDrivePayments([invalid])).toEqual([]);
    }
  });

  it("keeps an expired request visible without offering a stale payment action", () => {
    const expired = entry({
      kind: "history",
      status: "expired",
      counterpart_label: "V",
      metadata: {
        ...entry().metadata,
        direction: "outgoing",
        paymentStatus: "awaiting_payment",
        paymentAmountCents: 1000,
        paymentCurrency: "usd",
      },
    });
    const row = projectFeedDrivePayments([expired])[0];
    expect(row).toMatchObject({
      status: "expired",
      title: "Document request expired",
      description: expect.stringMatching(/From V · Requested /),
    });
    expect(row?.href).toContain("tab=previous");
  });

  it("marks an expired Stripe link as terminal", () => {
    const payment = entry({ kind: "outgoing_request", metadata: {
      ...entry().metadata,
      direction: "outgoing",
      paymentStatus: "checkout_open",
      paymentLinkExpired: true,
      checkoutExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      paymentAmountCents: 1000,
      paymentCurrency: "usd",
    } });
    const expiredLink = projectFeedDrivePayments([payment])[0];
    expect(expiredLink).toMatchObject({
      status: "link_expired",
      title: "Payment link expired",
      description: expect.stringContaining("Requested "),
    });
    expect(expiredLink?.href).toContain("requestView=sent");
  });

  it("treats a legacy expired payment status as a terminal link while pending", () => {
    const payment = entry({ kind: "outgoing_request", metadata: {
      ...entry().metadata,
      direction: "outgoing",
      paymentStatus: "expired",
      paymentAmountCents: 1000,
      paymentCurrency: "usd",
    } });
    expect(projectFeedDrivePayments([payment])[0]?.status).toBe("link_expired");
  });

  it("does not resurrect a paid order from its historical Checkout deadline", () => {
    const payment = entry({ kind: "outgoing_request", metadata: {
      ...entry().metadata,
      direction: "outgoing",
      paymentStatus: "paid",
      paymentLinkExpired: true,
      checkoutExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      paymentAmountCents: 1000,
      paymentCurrency: "usd",
    } });
    expect(projectFeedDrivePayments([payment])).toEqual([]);
  });

  it("does not resurrect an older payment row beside a settled duplicate", () => {
    const awaiting = entry({ kind: "outgoing_request", metadata: {
      ...entry().metadata, direction: "outgoing", paymentStatus: "checkout_open",
      checkoutExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      paymentAmountCents: 1000, paymentCurrency: "usd",
    } });
    const paid = entry({ kind: "outgoing_request", metadata: {
      ...entry().metadata, direction: "outgoing", paymentStatus: "paid",
      paymentAmountCents: 1000, paymentCurrency: "usd",
    } });
    expect(projectFeedDrivePayments([awaiting, paid])).toEqual([]);
    expect(projectFeedDrivePayments([paid, awaiting])).toEqual([]);
  });

  it("keeps one concise payment row per request", () => {
    const first = entry({ id: "document_share_request:11111111-1111-4111-8111-111111111111", kind: "outgoing_request", metadata: {
      ...entry().metadata, direction: "outgoing", paymentStatus: "checkout_open",
      checkoutExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      paymentAmountCents: 1000, paymentCurrency: "usd",
    } });
    const second = entry({ id: "document_share_request:22222222-2222-4222-8222-222222222222", kind: "outgoing_request", metadata: {
      ...entry().metadata, direction: "outgoing", paymentStatus: "checkout_open",
      checkoutExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      paymentAmountCents: 1000, paymentCurrency: "usd",
    } });
    expect(projectFeedDrivePayments([first, second])).toHaveLength(2);
    expect(projectFeedDrivePayments([entry({
      ...first,
      metadata: { ...first.metadata, accessStopped: true },
    }), second])).toHaveLength(1);
  });

  it("distinguishes two same-owner payments with only the requester-authored purpose", () => {
    const now = Date.parse("2026-09-29T10:00:00Z");
    const payment = projectFeedDrivePayments([entry({
      kind: "outgoing_request", counterpart_label: "V", metadata: {
        ...entry().metadata, direction: "outgoing", paymentStatus: "checkout_open",
        paymentAmountCents: 1000, paymentCurrency: "usd",
        checkoutExpiresAt: new Date(now + 300_000).toISOString(),
        purpose: "Untrusted projection text", file_names: ["private.pdf"],
      },
    })], now)[0]!;
    const context = { requestId: payment.requestId, purpose: {
      purpose: "Standup notes", periodStart: "2026-09-01", periodEnd: "2026-09-08",
    } };
    const first = describeFeedDrivePayment(payment, now, context);
    const second = describeFeedDrivePayment(payment, now, {
      ...context, purpose: { ...context.purpose, purpose: "Project budget" },
    });
    expect(first.title).toBe("Pay $10 · Standup notes");
    expect(second.title).toBe("Pay $10 · Project budget");
    expect(first.description).toMatch(/^From V · .+2026.+ · 5m left$/);
    const withPayAction = describeFeedDrivePayment(payment, now, context, { priceOnAction: true });
    expect(withPayAction).toMatchObject({ title: "Standup notes", description: first.description });
    expect(describeFeedDrivePayment({ ...payment, ownerLabel: null }, now, undefined, { priceOnAction: true }).title)
      .toBe("Document request ready");
    const expired = describeFeedDrivePayment(payment, now + 300_001, context);
    expect(expired.title).toBe("Payment link expired");
    expect(expired.description).toContain("Standup notes · From V");
    expect(JSON.stringify([first, second, expired])).not.toMatch(/private.pdf|Untrusted projection/);
    const longPurpose = "long ".repeat(80).trimEnd();
    const long = describeFeedDrivePayment(payment, now, {
      ...context, purpose: { ...context.purpose, purpose: longPurpose },
    });
    expect(long.title).toBe(`Pay $10 · ${longPurpose}`);
  });

  it("does not claim sharing progress during paid payment reconciliation", () => {
    const payment = entry({ kind: "outgoing_request", metadata: {
      ...entry().metadata, direction: "outgoing", paymentStatus: "paid",
      paymentReconciliationRequired: true,
    } });
    expect(projectFeedDriveProgress([payment])).toEqual([]);
  });
});

describe("Feed Pay rows from the shared payment view", () => {
  const now = Date.parse("2026-09-29T10:00:00Z");
  const view = (overrides: Record<string, unknown> = {}) => ({
    state: "payable",
    amountCents: 1000,
    currency: "usd",
    checkoutExpiresAt: new Date(now + 300_000).toISOString(),
    requestExpiresAt: new Date(now + 86_400_000).toISOString(),
    refund: null,
    nextAction: "pay",
    withdrawn: false,
    ...overrides,
  });
  // Legacy fields claim an open Checkout; the view is the current server truth.
  const payment = (paymentView: Record<string, unknown>) => entry({
    kind: "outgoing_request", counterpart_label: "V", metadata: {
      ...entry().metadata, direction: "outgoing", paymentStatus: "checkout_open",
      checkoutExpiresAt: new Date(now + 600_000).toISOString(),
      paymentAmountCents: 1000, paymentCurrency: "usd", paymentView,
    },
  });

  it("takes Pay and its deadline from the view", () => {
    const [row] = projectFeedDrivePayments([payment(view())], now);
    expect(row).toMatchObject({ status: "ready", expiresAt: now + 300_000, title: "Pay $10 for files from V" });
    expect(row.description).toMatch(/ · 5m left$/);
  });

  it.each([
    ["link_expired", { state: "link_expired", checkoutExpiresAt: null, nextAction: "new_request" }],
    ["expired", { state: "request_expired", checkoutExpiresAt: null, nextAction: "new_request" }],
    ["waiting_owner_setup", { state: "awaiting_owner", checkoutExpiresAt: null, nextAction: "wait_owner" }],
  ])("shows %s without a Pay action", (status, overrides) => {
    expect(projectFeedDrivePayments([payment(view(overrides))], now)[0]?.status).toBe(status);
  });

  it("drops the row for a closed request and suppresses money that is settled or going back", () => {
    expect(projectFeedDrivePayments([payment(view({ state: "closed", checkoutExpiresAt: null, nextAction: "none", withdrawn: true }))], now)).toEqual([]);
    expect(projectFeedDrivePayments([payment(view({ state: "preparing", checkoutExpiresAt: null, nextAction: "wait_owner" }))], now)).toEqual([]);
    const refundPending = payment(view({
      state: "refund_pending", checkoutExpiresAt: null, nextAction: "none",
      refund: { status: "queued", amountCents: 1000 },
    }));
    // An older, still-actionable duplicate of the same request never resurrects Pay.
    expect(projectFeedDrivePayments([refundPending, payment(view())], now)).toEqual([]);
  });

  it("expires Pay on the device clock at the view's own deadline", () => {
    const [row] = projectFeedDrivePayments([payment(view())], now);
    expect(describeFeedDrivePayment(row!, now + 300_000).status).toBe("link_expired");
    // The request deadline wins even while the legacy fields still say open.
    expect(projectFeedDrivePayments([payment(view({ requestExpiresAt: new Date(now).toISOString() }))], now)[0]?.status)
      .toBe("expired");
  });

  it("falls back to the legacy read for a malformed view", () => {
    expect(projectFeedDrivePayments([payment({ state: "payable" })], now)[0]).toMatchObject({
      status: "ready", expiresAt: now + 600_000,
    });
  });
});

describe("the requester's price line on sent requests", () => {
  const sent = (metadata: Record<string, unknown>) => entry({
    kind: "outgoing_request",
    metadata: {
      request_source: "drive_document_share_request",
      direction: "outgoing",
      automatic_progress_active: false,
      paymentRequired: true,
      ...metadata,
    },
  });

  it.each([
    // The owner may still set the price, so what the requester saw is an estimate.
    [{ quotedAmountCents: 1000, estimateCents: 1000 }, "Estimate $10"],
    [{ quotedAmountCents: 2500, estimateCents: 1000, owner_allowed: true }, "Price $25 · estimate was $10"],
    [{ quotedAmountCents: 2500, estimateCents: 1000, paymentStatus: "paid", paymentAmountCents: 2500 }, "Final price $25"],
    // Older servers send no estimate: an allowed price reads neutrally, never as locked.
    [{ quotedAmountCents: 2500, owner_allowed: true }, "Price $25"],
  ])("reads %j as %s", (metadata, line) => {
    const [row] = projectFeedDriveProgress([sent(metadata)]);
    expect(row?.description).toBe(`${line} · Awaiting review`);
    expect(row?.description).not.toMatch(/lock/i);
  });
});
