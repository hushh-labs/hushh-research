import { formatRelativeTime } from "@/lib/format/relative-time";
import { isSampleOrDemoPortfolio } from "@/lib/finance/market-region";
import { sinceBought } from "@/lib/finance/portfolio-performance";
import type { DashboardViewModel } from "./dashboard-data-mapper";
import type { PortfolioData } from "@/components/finance/types/portfolio";
import type { PortfolioSource, StatementSnapshotOption } from "@/lib/finance/brokerage/portfolio-sources";

export type PortfolioImportLabel = "PDF" | "CSV" | "XLSX" | "Plaid" | "Sample" | "Statement";

export function portfolioImportLabel(
  source: PortfolioSource,
  snapshots: readonly StatementSnapshotOption[],
  activeSnapshotId: string | null,
  portfolio?: PortfolioData | null,
): PortfolioImportLabel {
  if (source === "plaid") return "Plaid";
  if (isSampleOrDemoPortfolio(portfolio)) return "Sample";
  const activeSnapshot = snapshots.find(snapshot => snapshot.id === activeSnapshotId);
  if (
    activeSnapshot?.label?.toLowerCase().includes("sample") ||
    activeSnapshot?.label?.toLowerCase().includes("demo")
  ) {
    return "Sample";
  }
  const fileName = activeSnapshot?.fileName;
  const extension = fileName?.trim().match(/\.(pdf|csv|xlsx)$/i)?.[1]?.toLowerCase();
  if (extension === "pdf") return "PDF";
  if (extension === "csv") return "CSV";
  if (extension === "xlsx") return "XLSX";
  return "Statement";
}

const portfolioDateFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });
const portfolioCalendarDateFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const calendarDatePattern = /^\d{4}-\d{2}-\d{2}$/;

function formatPortfolioDate(value: string | null | undefined, isStatementEnd = false): string | null {
  const text = value?.trim();
  if (!text) return null;
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) return null;
  const isCalendarDate = calendarDatePattern.test(text);
  if (isCalendarDate && date.toISOString().slice(0, 10) !== text) return null;
  return (isStatementEnd || isCalendarDate ? portfolioCalendarDateFormat : portfolioDateFormat).format(date);
}

export function formatStatementBalanceDate(
  snapshot: Pick<StatementSnapshotOption, "statementPeriodEnd" | "importedAt"> | undefined,
  statementEnd?: string | null,
): string {
  const through = formatPortfolioDate(snapshot?.statementPeriodEnd, true) ?? formatPortfolioDate(statementEnd, true);
  if (through) return `Statement through ${through}`;
  const imported = formatPortfolioDate(snapshot?.importedAt);
  return imported ? `Imported ${imported}` : "Statement date unavailable";
}

export function formatPlaidBalanceDate(syncedAt: string | null, nowMs: number): string {
  const timestamp = syncedAt ? Date.parse(syncedAt) : NaN;
  const age = nowMs - timestamp;
  if (age >= 0 && age < 86_400_000) return `Plaid synced ${formatRelativeTime(timestamp, nowMs)}`;
  const date = formatPortfolioDate(syncedAt);
  return date ? `Plaid synced ${date}` : "Plaid sync date unavailable";
}

export interface PortfolioDisplayFacts {
  cash: number | null;
  invested: number | null;
  investedLabel: "Invested" | "Holdings value";
  costBasis: number | null;
  change: number | null;
  changePct: number | null;
  changeLabel: "since you bought" | "balance change";
  unitemizedBalance: number | null;
}

export function overviewFacts(model: DashboardViewModel, portfolio?: PortfolioData | null): PortfolioDisplayFacts {
  const positions = model.canonicalModel.positions;
  const summary = portfolio?.account_summary;
  const cashPositions = positions.filter(position => position.isCashEquivalent);
  const cash = cashPositions.length > 0
    ? model.canonicalModel.totals.cashValue
    : finiteAmount(summary?.cash_balance) ?? finiteAmount(portfolio?.cash_balance);

  const nonCashPositions = positions.filter(position => !position.isCashEquivalent);
  const costBasisPositions = nonCashPositions.filter(position => position.costBasis > 0);
  const hasRealCostBasis = costBasisPositions.length > 0;
  // "Invested" reflects current market value of non-cash holdings so Invested + Cash = Total,
  // while "Cost basis" is shown separately with its own explicit label.
  const invested = nonCashPositions.length
    ? nonCashPositions.reduce((total, position) => total + position.marketValue, 0)
    : null;
  const costBasis = hasRealCostBasis
    ? nonCashPositions.reduce(
        (total, position) => total + (position.costBasis > 0 ? position.costBasis : position.marketValue),
        0,
      )
    : null;

  // Use one canonical gain across Portfolio and Performance screens (unrealized gain since bought)
  // so two screens never display contradictory gain figures for the same portfolio.
  const bought = sinceBought(positions);
  const beginning = finiteAmount(summary?.beginning_value);
  const periodChange = finiteAmount(summary?.change_in_value) ?? (beginning === null ? null : model.hero.totalValue - beginning);
  const periodChangePct = beginning !== null && beginning > 0 && periodChange !== null ? (periodChange / beginning) * 100 : null;

  const change = bought ? bought.gain : periodChange;
  const changePct = bought ? bought.pct : periodChangePct;
  const changeLabel: "since you bought" | "balance change" = bought ? "since you bought" : "balance change";

  const positionsTotal = positions.reduce((sum, position) => sum + position.marketValue, 0);
  const unallocatedCash = cashPositions.length > 0 ? 0 : (cash ?? 0);
  const gap = model.hero.totalValue - (positionsTotal + unallocatedCash);
  const unitemizedBalance = Number.isFinite(gap) && Math.abs(gap) >= 1 ? gap : null;

  return {
    cash,
    invested,
    investedLabel: "Invested",
    costBasis,
    change,
    changePct,
    changeLabel,
    unitemizedBalance,
  };
}

function finiteAmount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
