import fs from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { PortfolioValueCard } from "@/components/finance/cards/portfolio-value-card";
import { PortfolioReportAction } from "@/components/finance/cards/portfolio-report-action";
import { BiggestMoversCard } from "@/components/finance/performance/performance-cards";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import type { DashboardPosition } from "@/components/finance/views/dashboard-portfolio-model";
import { AnalysisHistoryList } from "@/components/finance/views/analysis-history-list";
import { resolveTopShellBreadcrumb } from "@/lib/navigation/top-shell-breadcrumbs";

vi.mock("next/navigation", () => ({
  usePathname: () => "/one/finance",
  useSearchParams: () => new URLSearchParams("tab=portfolio"),
}));

vi.mock("@/components/app-ui/finance-control-surface", () => ({
  KaiControlSurface: ({
    open,
    title,
    children,
  }: {
    open: boolean;
    title: string;
    children: ReactNode;
  }) =>
    open ? (
      <section role="dialog" aria-label={title}>
        {children}
      </section>
    ) : null,
}));

function makePosition(id: string, gainLoss: number): DashboardPosition {
  return {
    id,
    rawSymbol: id,
    displaySymbol: id,
    tickerSymbol: id,
    identifierType: "ticker",
    name: `${id} Holdings`,
    marketValue: 15000,
    costBasis: 15000 - gainLoss,
    quantity: 100,
    price: 150,
    gainLoss,
    gainLossPct: (gainLoss / 15000) * 100,
    estimatedAnnualIncome: null,
    estimatedYield: null,
    sector: "Technology",
    assetType: "Equity",
    assetBucket: "equity",
    isCashEquivalent: false,
    debateEligible: true,
    optimizeEligible: true,
    aliases: [],
  };
}

describe("Finance UAT 6 PDF UI bug fixes", () => {
  it("#1 routes Setup breadcrumb and default Back from /one/finance/import to Finance setup, not /one/setup", () => {
    const bare = resolveTopShellBreadcrumb("/one/finance/import");
    expect(bare?.backHref).toBe("/one/setup/finance");
    expect(bare?.items).toEqual([
      { label: "Dashboard", href: "/one" },
      { label: "Setup", href: "/one/setup/finance" },
      { label: "Portfolio" },
    ]);

    const fromPortfolio = resolveTopShellBreadcrumb(
      "/one/finance/import",
      new URLSearchParams("from=%2Fone%2Ffinance%3Ftab%3Dportfolio&stage=reviewing"),
    );
    expect(fromPortfolio?.backHref).toBe("/one/finance?tab=portfolio");
    expect(fromPortfolio?.items.find((item) => item.label === "Setup")?.href).toBe(
      "/one/setup/finance",
    );
  });

  it("#2 colors PortfolioValueCard PNL green for profit, red for loss, and neutral for zero", () => {
    const { rerender, container } = render(
      <PortfolioValueCard
        source="Statement"
        importLabel="CSV"
        value={288640.32}
        invested={274562.2}
        costBasis={244260.19}
        cash={14078.12}
        change={30302.01}
        changePct={12.41}
        period="Live prices"
        onOpenPerformance={vi.fn()}
      />,
    );
    const positiveBadge = container.querySelector('[data-pnl-tone="positive"]');
    expect(positiveBadge).not.toBeNull();
    expect(positiveBadge?.textContent).toContain("+$30,302.01 · +12.41%");
    expect(positiveBadge?.className).toContain("portfolioHeroChangePositive");

    rerender(
      <PortfolioValueCard
        source="Statement"
        importLabel="CSV"
        value={210000}
        invested={200000}
        costBasis={230000}
        cash={10000}
        change={-30000}
        changePct={-13.04}
        period="Live prices"
        onOpenPerformance={vi.fn()}
      />,
    );
    const negativeBadge = container.querySelector('[data-pnl-tone="negative"]');
    expect(negativeBadge).not.toBeNull();
    expect(negativeBadge?.textContent).toContain("−$30,000.00 · -13.04%");
    expect(negativeBadge?.className).toContain("portfolioHeroChangeNegative");

    rerender(
      <PortfolioValueCard
        source="Statement"
        importLabel="CSV"
        value={200000}
        invested={200000}
        costBasis={200000}
        cash={0}
        change={0}
        changePct={0}
        period="Live prices"
        onOpenPerformance={vi.fn()}
      />,
    );
    const neutralBadge = container.querySelector('[data-pnl-tone="neutral"]');
    expect(neutralBadge).not.toBeNull();
    expect(neutralBadge?.className).not.toContain("portfolioHeroChangePositive");
    expect(neutralBadge?.className).not.toContain("portfolioHeroChangeNegative");
  });

  it("#3 directly exports the portfolio PDF on Export button click instead of opening a report modal", () => {
    const onExport = vi.fn();
    render(
      <PortfolioReportAction
        model={mapPortfolioToDashboardViewModel({ account_summary: { ending_value: 288640.32 } })}
        source="Statement"
        period="Current portfolio snapshot"
        onExport={onExport}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Export portfolio PDF" }));
    expect(onExport).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("#4 separates Gains and Losses into dedicated grouped sections inside Biggest gains and losses sheet", () => {
    const positions = [
      makePosition("CSCO", 10838),
      makePosition("LLY", 6374),
      makePosition("GS", 4522),
      makePosition("SCHB", -4432),
      makePosition("BND", -2642),
      makePosition("GLD", -2608),
    ];
    render(<BiggestMoversCard positions={positions} onOpenHolding={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Biggest gain and loss/ }));
    const dialog = screen.getByRole("dialog", { name: "Biggest gains and losses" });
    const gainsSection = within(dialog).getByRole("region", { name: "Gains" });
    const lossesSection = within(dialog).getByRole("region", { name: "Losses" });
    expect(within(gainsSection).getByRole("button", { name: /^CSCO / })).toBeTruthy();
    expect(within(gainsSection).queryByRole("button", { name: /^SCHB / })).toBeNull();
    expect(within(lossesSection).getByRole("button", { name: /^SCHB / })).toBeTruthy();
    expect(within(lossesSection).queryByRole("button", { name: /^CSCO / })).toBeNull();
  });

  it("#5 replaces 'Plain-English Verdict' heading with 'Verdict' in AnalysisSummaryView", () => {
    const filePath = path.resolve(
      process.cwd(),
      "components/finance/views/analysis-summary-view.tsx",
    );
    const source = fs.readFileSync(filePath, "utf8");
    expect(source).not.toContain(">Plain-English Verdict<");
    expect(source).toContain(">Verdict<");
  });

  it("#6 aligns Saved analysis rows horizontally (flex-direction: row) instead of stacking logo above text", () => {
    const cssPath = path.resolve(
      process.cwd(),
      "components/finance/shared/finance-workspace.module.css",
    );
    const css = fs.readFileSync(cssPath, "utf8");
    const historyPrimaryMatch = css.match(/\.historyPrimary\s*\{[^}]+\}/);
    expect(historyPrimaryMatch?.[0]).toContain("flex-direction: row");
    expect(historyPrimaryMatch?.[0]).toContain("align-items: center");
    expect(historyPrimaryMatch?.[0]).not.toContain("flex-direction: column");

    render(
      <AnalysisHistoryList
        entries={[
          {
            ticker: "ADBE",
            timestamp: "2026-12-30T10:00:00Z",
            decision: "buy",
            confidence: 0.71,
            consensus_reached: true,
            agent_votes: {},
            final_statement: "Strong fundamentals",
            raw_card: {},
            companyName: "Adobe Inc.",
          },
        ]}
        onOpen={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    const rowButton = screen.getByRole("button", { name: "Open ADBE analysis" });
    expect(rowButton.className).toContain("historyPrimary");
    expect(rowButton.textContent).toContain("ADBE");
    expect(rowButton.textContent).toContain("Adobe Inc.");
  });
});
