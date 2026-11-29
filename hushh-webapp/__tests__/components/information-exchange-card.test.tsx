// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { InformationExchangeCard } from "@/components/consent/information-exchange-card";

describe("InformationExchangeCard", () => {
  it("supports free $0 one-tap Allow with zero Google Drive ACL or server-readable toggles", async () => {
    const onAllow = vi.fn();
    const onCancel = vi.fn();

    render(
      <InformationExchangeCard
        requestId="req_free_1"
        recipientName="Chris"
        exchangeKind="document_copy"
        title="2026 Q2 Bank Statements"
        summary="2 statements found covering April and May 2026."
        coverage="partial"
        missingPeriods={["2026-06"]}
        evidence={[
          { file_id: "f1", title: "April-2026.pdf", modified_time: "2026-05-01T00:00:00Z" },
          { file_id: "f2", title: "May-2026.pdf", modified_time: "2026-06-01T00:00:00Z" },
        ]}
        onAllow={onAllow}
        onCancelOrRevoke={onCancel}
      />,
    );

    expect(screen.getByTestId("exchange-coverage-badge").textContent).toBe("Partial coverage");
    expect(screen.getByTestId("exchange-missing-periods").textContent).toContain("2026-06");
    expect(screen.getByTestId("exchange-zero-knowledge-disclosure").textContent).toContain(
      "never modifies your Google Drive permissions",
    );

    // Zero legacy Google Drive live-ACL or server-readable hosted-copy toggles exist.
    expect(screen.queryByText(/background copy/i)).toBeNull();
    expect(screen.queryByText(/Google Drive access/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Allow & release now" }));
    await waitFor(() => {
      expect(onAllow).toHaveBeenCalledWith({ amountCents: 0, viewOnly: false });
    });
  });

  it("supports owner-edited paid escrow with Single-Allow auto-release notice", async () => {
    const onAllow = vi.fn();
    render(
      <InformationExchangeCard
        requestId="req_paid_1"
        recipientName="Chris"
        exchangeKind="connected_answer"
        title="Q2 Cashflow Summary"
        summary="Synthesized cashflow breakdown across 3 statements."
        coverage="matched"
        initialAmountCents={500}
        onAllow={onAllow}
        onCancelOrRevoke={vi.fn()}
      />,
    );

    const priceInput = screen.getByLabelText(/Price \(USD/i) as HTMLInputElement;
    fireEvent.change(priceInput, { target: { value: "12.50" } });

    const allowBtn = screen.getByRole("button", { name: /Allow & escrow for.*\$12\.50/i });
    fireEvent.click(allowBtn);
    await waitFor(() => {
      expect(onAllow).toHaveBeenCalledWith({ amountCents: 1250, viewOnly: false });
    });
  });

  it("disables Allow on no_match and displays session-lockdown notice cleanly", () => {
    render(
      <InformationExchangeCard
        requestId="req_empty_1"
        recipientName="Chris"
        exchangeKind="document_copy"
        title="2024 Tax Return"
        summary="No matching documents were found for 2024."
        coverage="no_match"
        sessionLockdownNotice="Private runtime is set to Session-only; open your session to run larger preparations."
        onAllow={vi.fn()}
        onCancelOrRevoke={vi.fn()}
      />,
    );

    expect(screen.getByTestId("exchange-session-lockdown").textContent).toContain("Session-only");
    expect((screen.getByRole("button", { name: "Allow & release now" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
