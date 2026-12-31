import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  apiFetch: vi.fn(),
  dispatchConsentStateChanged: vi.fn(),
  user: { getIdToken: async () => "firebase-token" },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: mocks.user }),
}));
vi.mock("@/lib/services/drive-request-payment-service", () => ({
  DriveRequestPaymentService: { status: mocks.status },
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { apiFetch: mocks.apiFetch },
}));
vi.mock("@/lib/consent/consent-events", () => ({
  dispatchConsentStateChanged: mocks.dispatchConsentStateChanged,
}));

import { FeedPaymentReturnNotice } from "@/components/feed/feed-payment-return-notice";

afterEach(() => {
  vi.useRealTimers();
  mocks.status.mockReset();
  mocks.apiFetch.mockReset();
  mocks.dispatchConsentStateChanged.mockReset();
  window.history.replaceState({}, "", "/one/feed");
});

describe("Feed payment return", () => {
  it("waits for server confirmation after Stripe returns", async () => {
    window.history.replaceState({}, "", "/one/feed?paymentRequestId=11111111-1111-4111-8111-111111111111&checkout=success");
    mocks.status
      .mockResolvedValueOnce({ status: "checkout_open", amountCents: 1000, currency: "usd" })
      .mockResolvedValueOnce({ status: "paid", amountCents: 1000, currency: "usd" });
    vi.useFakeTimers();
    render(<FeedPaymentReturnNotice />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole("status")).toHaveTextContent("Payment is processing");
    expect(mocks.dispatchConsentStateChanged).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByRole("status")).toHaveTextContent("Payment confirmed");
    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledOnce();
  });

  it("notices a desktop return while Feed is open", async () => {
    mocks.status.mockResolvedValue({ status: "paid", amountCents: 1000, currency: "usd" });
    render(<FeedPaymentReturnNotice />);
    expect(screen.queryByRole("status")).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent("hushh:desktop-return", {
      detail: "/one/feed?paymentRequestId=11111111-1111-4111-8111-111111111111&checkout=success",
    })); });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Payment confirmed"));
  });

  it("does not promise sharing when a paid request needs reconciliation", async () => {
    window.history.replaceState({}, "", "/one/feed?paymentRequestId=11111111-1111-4111-8111-111111111111&checkout=success");
    mocks.status.mockResolvedValueOnce({
      status: "paid", amountCents: 1000, currency: "usd", reconciliationRequired: true,
    });
    render(<FeedPaymentReturnNotice />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("We're checking this request"));
    expect(screen.getByRole("status")).not.toHaveTextContent("Sharing will continue");
  });

  it("confirms an owner-priced payment through the real amount check", async () => {
    const actual = await vi.importActual<typeof import("@/lib/services/drive-request-payment-service")>(
      "@/lib/services/drive-request-payment-service",
    );
    mocks.status.mockImplementation(actual.DriveRequestPaymentService.status);
    mocks.apiFetch.mockResolvedValueOnce(new Response(JSON.stringify({ status: "paid", amountCents: 2000, currency: "usd" })));
    window.history.replaceState({}, "", "/one/feed?paymentRequestId=11111111-1111-4111-8111-111111111111&checkout=success");
    render(<FeedPaymentReturnNotice />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Payment confirmed"));
    expect(mocks.apiFetch).toHaveBeenCalledOnce();
    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith({ source: "drive_payment_confirmed" });
  });

  it("reports a refund, not a confirmation, when the payment arrived after withdrawal", async () => {
    window.history.replaceState({}, "", "/one/feed?paymentRequestId=11111111-1111-4111-8111-111111111111&checkout=success");
    mocks.status.mockResolvedValueOnce({
      status: "paid", amountCents: 2500, currency: "usd", reconciliationRequired: true,
      paymentView: {
        state: "refund_pending", amountCents: 2500, currency: "usd", checkoutExpiresAt: null,
        requestExpiresAt: null, refund: { status: "queued", amountCents: 2500 }, nextAction: "none",
        withdrawn: true,
      },
    });
    render(<FeedPaymentReturnNotice />);
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Payment received after you withdrew · Refund of $25 pending"));
    expect(screen.getByRole("status")).not.toHaveTextContent("confirmed");
  });

  it("never says nothing was charged while a returned payment may still settle", async () => {
    const closed = {
      status: "expired", amountCents: 2500, currency: "usd",
      paymentView: {
        state: "closed", amountCents: 2500, currency: "usd", checkoutExpiresAt: null,
        requestExpiresAt: null, refund: null, nextAction: "none", withdrawn: true,
      },
    };
    window.history.replaceState({}, "", "/one/feed?paymentRequestId=11111111-1111-4111-8111-111111111111&checkout=cancel");
    mocks.status.mockResolvedValueOnce(closed);
    render(<FeedPaymentReturnNotice />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("This request is closed. Nothing to pay."));
    cleanup();
    window.history.replaceState({}, "", "/one/feed?paymentRequestId=11111111-1111-4111-8111-111111111111&checkout=success");
    mocks.status.mockResolvedValueOnce(closed);
    render(<FeedPaymentReturnNotice />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Payment is processing"));
    expect(screen.getByRole("status")).not.toHaveTextContent("payment link expired");
  });

  it("explains when the Stripe payment link expired", async () => {
    window.history.replaceState({}, "", "/one/feed?paymentRequestId=11111111-1111-4111-8111-111111111111&checkout=success");
    mocks.status.mockResolvedValueOnce({ status: "expired", amountCents: 1000, currency: "usd" });
    render(<FeedPaymentReturnNotice />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("payment link expired"));
    expect(screen.getByRole("status")).toHaveTextContent("Send a new document request");
    expect(screen.getByRole("status")).not.toHaveTextContent("create a new link");
    expect(mocks.dispatchConsentStateChanged).toHaveBeenCalledWith({ source: "drive_payment_expired" });
  });
});
