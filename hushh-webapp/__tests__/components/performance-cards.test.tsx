import type { ReactNode } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BiggestMoversCard, IncomeFeesCard, WinnersLosersCard } from "@/components/finance/performance/performance-cards";
import { PerformanceStrip } from "@/components/finance/performance/performance-strip";
import type { DashboardSummaryMetrics } from "@/components/finance/views/dashboard-data-mapper";
import type { DashboardPosition } from "@/components/finance/views/dashboard-portfolio-model";

vi.mock("@/components/app-ui/finance-control-surface", () => ({
  KaiControlSurface: ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) =>
    open ? <section role="dialog" aria-label={title}>{children}</section> : null,
}));

const position = (id: string, gainLoss: number): DashboardPosition => ({
  id, rawSymbol: id, displaySymbol: id, tickerSymbol: id, identifierType: "ticker", name: `${id} Inc`,
  marketValue: 1000, costBasis: 900, quantity: 1, price: 1000, gainLoss, gainLossPct: gainLoss / 10,
  estimatedAnnualIncome: null, estimatedYield: null, sector: null, assetType: null, assetBucket: "equity",
  isCashEquivalent: false, debateEligible: true, optimizeEligible: true, aliases: [],
});

const positions = [
  position("G1", 500), position("G2", 400), position("G3", 300), position("G4", 200),
  position("L1", -600), position("L2", -500), position("L3", -400), position("L4", -100),
];

describe("BiggestMoversCard", () => {
  it("previews one gain and one loss, and the sheet lists three of each", () => {
    render(<BiggestMoversCard positions={positions} onOpenHolding={vi.fn()} />);
    expect(screen.getByRole("button", { name: /^G1 / })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^L1 / })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^G2 / })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Biggest gain and loss/ }));
    const sheet = within(screen.getByRole("dialog", { name: "Biggest gains and losses" }));
    expect(["G1", "G2", "G3", "L1", "L2", "L3"].every((symbol) => sheet.queryByRole("button", { name: new RegExp(`^${symbol} `) }))).toBe(true);
    expect(sheet.queryByRole("button", { name: /^G4 / })).toBeNull();
    expect(sheet.queryByRole("button", { name: /^L4 / })).toBeNull();
  });

  it("opens the exact holding that was tapped and closes the sheet", () => {
    const open = vi.fn();
    render(<BiggestMoversCard positions={positions} onOpenHolding={open} />);
    fireEvent.click(screen.getByRole("button", { name: /Biggest gain and loss/ }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /^L2 / }));
    expect(open).toHaveBeenCalledWith("L2");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("empty values are left out, never printed as Unavailable", () => {
  it("omits strip stats that have no value", () => {
    render(<PerformanceStrip value={1000} sinceBought={null} invested={null} cash={50} period="Saved snapshot" />);
    const strip = within(screen.getByTestId("performance-strip"));
    expect(strip.getByText("Cash")).toBeTruthy();
    expect(strip.queryByText("Since you bought")).toBeNull();
    expect(strip.queryByText("Invested")).toBeNull();
    expect(strip.queryByText(/Unavailable/)).toBeNull();
  });

  it("shows only the income and fee tiles the statement reports and keeps zero values neutral", () => {
    const metrics = { totalIncomePeriod: 120, totalIncomeYtd: null, totalFees: 0, investmentGainLoss: null, netDepositsPeriod: 0, netDepositsYtd: null } as DashboardSummaryMetrics;
    render(<IncomeFeesCard metrics={metrics} />);
    expect(screen.getByText("Income")).toBeTruthy();
    expect(screen.getByText("Fees").nextElementSibling?.textContent).toBe("$0");
    expect(screen.getByText("Net deposits").nextElementSibling?.textContent).toBe("$0");
    expect(screen.queryByText("Income this year")).toBeNull();
  });

  it("formats nonzero fees as negative", () => {
    const metrics = { totalIncomePeriod: 120, totalIncomeYtd: null, totalFees: 15, investmentGainLoss: null, netDepositsPeriod: null, netDepositsYtd: null } as DashboardSummaryMetrics;
    render(<IncomeFeesCard metrics={metrics} />);
    expect(screen.getByText("Fees").nextElementSibling?.textContent).toBe("−$15");
  });
});

describe("WinnersLosersCard", () => {
  it("expands a non-empty gain/loss band to reveal matching holdings and opens the tapped holding", () => {
    const open = vi.fn();
    const bands = [
      { band: "< -10%", count: 3 },
      { band: "-10% to -2%", count: 1 },
      { band: "-2% to +2%", count: 0 },
      { band: "+2% to +10%", count: 0 },
      { band: "> +10%", count: 4 },
    ];
    render(<WinnersLosersCard bands={bands} positions={positions} onOpenHolding={open} />);
    const downBig = screen.getByRole("button", { name: /Down over 10%/ });
    expect(downBig).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(downBig);
    expect(downBig).toHaveAttribute("aria-expanded", "true");
    const list = within(screen.getByTestId("winners-losers-band-down-big"));
    fireEvent.click(list.getByRole("button", { name: /L1/ }));
    expect(open).toHaveBeenCalledWith("L1");
  });
});
