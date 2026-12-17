import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ConsentSharingRevokeDialog } from "@/components/consent/consent-sharing-revoke-dialog";

describe("ConsentSharingRevokeDialog", () => {
  it("omits paid refund warning copy for free shares", () => {
    render(
      <ConsentSharingRevokeDialog
        open
        onOpenChange={vi.fn()}
        counterpartLabel="Alex"
        isPaid={false}
        onConfirm={vi.fn()}
      />,
    );

    expect(screen.getByText("Stop sharing with Alex?")).toBeInTheDocument();
    expect(
      screen.getByText(/They lose this access right away\./),
    ).toBeInTheDocument();
    expect(screen.queryByText(/earnings below zero/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/unused calendar time is refunded/i)).not.toBeInTheDocument();
  });

  it("shows paid refund and processing-cost details when isPaid is true", () => {
    render(
      <ConsentSharingRevokeDialog
        open
        onOpenChange={vi.fn()}
        counterpartLabel="Alex"
        isPaid
        onConfirm={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/For paid access, unused calendar time is refunded\./),
    ).toBeInTheDocument();
    expect(screen.getByText(/reduce your earnings below zero/i)).toBeInTheDocument();
  });
});
