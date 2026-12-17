import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { PortfolioReviewHoldingsTable } from "@/components/finance/holdings/portfolio-review-holdings-table";
import { ReviewEntriesSheet } from "@/components/finance/holdings/review-entries-sheet";
import { holdingHasCompanyLogo, toHoldingViewModel } from "@/components/finance/holdings/holding-view-model";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { groupHoldingPositions } from "@/lib/finance/holding-positions";

const sample = { symbol: "AMZN", name: "Amazon", client_id: "example", identifier_type: "ticker" as const,
  quantity: 1, price: 12, market_value: 12, currency: "USD" };

describe("statement holding artwork", () => {
  it("reuses the list's exact local mark on opening Manage entries", () => {
    const positions = groupHoldingPositions([sample]);
    const holding = toHoldingViewModel(positions[0]!, 12);
    function Review() {
      const [managedId, setManagedId] = useState<string | null>(null);
      return <>
        <PortfolioReviewHoldingsTable positions={positions} totalValue={12} onManageEntries={setManagedId} />
        <ReviewEntriesSheet open={managedId === holding.id} position={holding} entries={[holding]}
          onOpenChange={vi.fn()} onAddEntry={vi.fn()} onEditEntry={vi.fn()} onToggleDeleteEntry={vi.fn()} />
      </>;
    }
    render(<Review />);
    const row = screen.getByRole("row", { name: /AMZN/ });
    const image = row.querySelector("img")!;
    expect(image).toHaveAttribute("src", "/brand/email-domains/amazon.png");
    expect(image).toHaveAttribute("loading", "lazy");
    expect(image.parentElement).toHaveTextContent("AM");
    Object.defineProperty(image, "naturalWidth", { value: 32 });
    fireEvent.load(image);
    fireEvent.click(screen.getByRole("button", { name: "Manage entries for AMZN" }));
    const dialogImage = screen.getByRole("dialog", { name: "Manage entries" }).querySelector("img")!;
    expect(document.body).toContainElement(image);
    expect(dialogImage).toHaveAttribute("src", image.getAttribute("src"));
    expect(dialogImage).toHaveAttribute("loading", "eager");
    expect(dialogImage.parentElement).toHaveAttribute("data-symbol-artwork", "loaded");
    expect(dialogImage.parentElement).toHaveTextContent(/^$/);
  });

  it("shows the current symbol's brand monogram while loading (never blank) and switches cleanly without stale initials", () => {
    const { container, rerender } = render(<SymbolAvatar symbol="HSY" />);
    const artwork = () => container.querySelector("[data-symbol-avatar]")!;
    expect(artwork()).toHaveTextContent("HS");
    fireEvent.error(artwork().querySelector("img")!);
    expect(artwork()).toHaveTextContent("HS");
    rerender(<SymbolAvatar symbol="GOOG" />);
    expect(artwork()).toHaveTextContent("GO");
    expect(artwork().querySelector("img")).toHaveAttribute("src", "/brand/email-domains/google.png");
    rerender(<SymbolAvatar symbol="GOOGL" />);
    expect(artwork().querySelector("img")).toHaveAttribute("src", "/brand/email-domains/google.png");
    rerender(<SymbolAvatar symbol="HSY" />);
    expect(artwork().querySelector("img")).toBeNull();
    expect(artwork()).toHaveTextContent("HS");
    rerender(<SymbolAvatar symbol="BRK.B" />);
    expect(artwork().querySelector("img")).toHaveAttribute("src", "/api/market/logo/BRK-B.png");
  });

  it("requires a suitable public ticker before requesting artwork for statement holdings", () => {
    expect(holdingHasCompanyLogo(sample)).toBe(true);
    expect(holdingHasCompanyLogo({ ...sample, identifier_type: "derived" })).toBe(false);
    expect(holdingHasCompanyLogo({ ...sample, identifier_type: "cusip", symbol: "000000000" })).toBe(false);
    expect(holdingHasCompanyLogo({ ...sample, symbol: "Private/Order-15" })).toBe(false);
    expect(holdingHasCompanyLogo({ ...sample, symbol: "CASH", name: "Chase cash balance" })).toBe(false);
    expect(holdingHasCompanyLogo({ ...sample, currency: "INR" })).toBe(true);
    expect(holdingHasCompanyLogo({ ...sample, name: "Unrelated issuer", currency: "INR" })).toBe(false);
    expect(holdingHasCompanyLogo({ ...sample, currency: "INR", is_sec_common_equity_ticker: true })).toBe(true);
  });
});
