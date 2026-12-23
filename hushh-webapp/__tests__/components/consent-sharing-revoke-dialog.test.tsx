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
      screen.getByText(/You have 5 seconds to undo before their access ends\./),
    ).toBeInTheDocument();
    expect(screen.queryByText(/earnings below zero/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/unused calendar time is refunded/i)).not.toBeInTheDocument();
  });

  it("shows paid calendar refund and processing-cost details only when isPaidCalendar is true", () => {
    render(
      <ConsentSharingRevokeDialog
        open
        onOpenChange={vi.fn()}
        counterpartLabel="Alex"
        isPaid
        isPaidCalendar
        onConfirm={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/For paid calendar bookings, unused calendar time is refunded\./),
    ).toBeInTheDocument();
    expect(screen.getByText(/reduce your earnings below zero/i)).toBeInTheDocument();
  });

  it("omits calendar refund copy for paid non-calendar access", () => {
    render(
      <ConsentSharingRevokeDialog
        open
        onOpenChange={vi.fn()}
        counterpartLabel="Alex"
        isPaid
        isPaidCalendar={false}
        onConfirm={vi.fn()}
      />,
    );

    expect(
      screen.queryByText(/unused calendar time is refunded/i),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/Processing costs are not returned\./),
    ).toBeInTheDocument();
  });

  it("names what they lose, the Undo window, and that past use stays in History", () => {
    render(
      <ConsentSharingRevokeDialog
        open
        onOpenChange={vi.fn()}
        counterpartLabel="Alex"
        informationLabel="Everything in your memory"
        onConfirm={vi.fn()}
      />,
    );

    expect(
      screen.getByText(
        /Everything in your memory will stop being shared after 5 seconds\. You can undo during that time\. Past use stays in History\./,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep sharing" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop sharing" })).toBeInTheDocument();
    // A free memory grant never carries payment wording.
    expect(screen.queryByText(/refund|processing cost|settlement/i)).not.toBeInTheDocument();
  });
});
