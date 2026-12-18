// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/**
 * Unified portfolio snapshot valuation, staleness, and synthetic-data helper.
 *
 * Shared by Chat PKM summary (`agent-pkm-memory.ts`), `read_portfolio_context`
 * (`portfolio-chat-context.ts`), and `FinancePortfolioCard` so Chat, Finance
 * tab, and inline cards never disagree on total value, cash, receivables,
 * statement freshness, or per-holding cost-basis metrics.
 */

export const PORTFOLIO_STALE_THRESHOLD_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface UnifiedHoldingSummary {
  symbol: string;
  name: string;
  market_value: number;
  quantity: number | null;
  unit_price: number | null;
  cost_basis: number | null;
  unrealized_gain: number | null;
  unrealized_gain_pct: number | null;
  is_cash: boolean;
}

export interface UnifiedPortfolioSnapshotSummary {
  holdings: UnifiedHoldingSummary[];
  holdings_market_value: number;
  cash_value: number;
  receivables_value: number;
  total_value: number;
  statement_date: string | null;
  stale_days: number | null;
  is_stale: boolean;
  is_synthetic_test: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const cleaned = value.replace(/[$,%\s,]/g, "").trim();
    if (!cleaned) return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function positiveNumber(value: unknown): number {
  const n = finiteNumber(value);
  return n !== null && n > 0 ? n : 0;
}

function cleanDateString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? trimmed
    : new Date(parsed).toISOString();
}

export function computePortfolioStaleness(
  asOfDate: string | null | undefined,
  nowMs = Date.now(),
): { staleDays: number | null; isStale: boolean } {
  if (!asOfDate) return { staleDays: null, isStale: false };
  const parsed = Date.parse(asOfDate);
  if (!Number.isFinite(parsed)) return { staleDays: null, isStale: false };
  const elapsed = Math.floor((nowMs - parsed) / DAY_MS);
  const staleDays = Math.max(0, elapsed);
  return {
    staleDays,
    isStale: staleDays > PORTFOLIO_STALE_THRESHOLD_DAYS,
  };
}

const SYNTHETIC_TEXT_PATTERN =
  /\b(synthetic|sample\s+statement|mock\s+statement|test\s+statement|demo\s+portfolio|demo\s+statement|dummy\s+portfolio|fixture|john\s+doe|jane\s+doe|acme\s+brokerage)\b/i;

export function detectSyntheticTestPortfolio(
  rawPortfolio: unknown,
  extraHints?: { fileName?: string | null; label?: string | null },
): boolean {
  const rec = asRecord(rawPortfolio);
  if (rec) {
    if (
      rec.is_synthetic === true ||
      rec.is_synthetic_test === true ||
      rec.synthetic === true ||
      rec.is_sample === true ||
      rec.is_demo === true ||
      rec.is_test_data === true
    ) {
      return true;
    }
    const accountInfo = asRecord(rec.account_info);
    if (accountInfo) {
      if (
        accountInfo.is_synthetic === true ||
        accountInfo.is_synthetic_test === true ||
        accountInfo.is_sample === true ||
        accountInfo.is_demo === true
      ) {
        return true;
      }
      const candidates = [
        accountInfo.holder_name,
        accountInfo.account_holder,
        accountInfo.account_name,
        accountInfo.brokerage_name,
        accountInfo.institution_name,
        accountInfo.source_file_name,
      ];
      for (const candidate of candidates) {
        if (typeof candidate === "string" && SYNTHETIC_TEXT_PATTERN.test(candidate)) {
          return true;
        }
      }
    }
    const meta = asRecord(rec.metadata);
    if (meta) {
      if (meta.is_synthetic === true || meta.synthetic === true || meta.is_demo === true) {
        return true;
      }
      const sourceLabel = typeof meta.source === "string" ? meta.source : "";
      if (sourceLabel && SYNTHETIC_TEXT_PATTERN.test(sourceLabel)) return true;
    }
  }
  if (extraHints?.fileName && SYNTHETIC_TEXT_PATTERN.test(extraHints.fileName)) {
    return true;
  }
  if (extraHints?.label && SYNTHETIC_TEXT_PATTERN.test(extraHints.label)) {
    return true;
  }
  return false;
}

export function extractHoldingMetrics(row: Record<string, unknown>): {
  quantity: number | null;
  unit_price: number | null;
  cost_basis: number | null;
  unrealized_gain: number | null;
  unrealized_gain_pct: number | null;
} {
  const quantity = finiteNumber(row.quantity ?? row.shares);
  const marketValue = finiteNumber(row.market_value);
  const directPrice = finiteNumber(row.price ?? row.unit_price ?? row.current_price);
  const unitPrice =
    directPrice !== null
      ? directPrice
      : marketValue !== null && quantity !== null && quantity > 0
        ? marketValue / quantity
        : null;
  const rawCostBasis = finiteNumber(row.cost_basis ?? row.total_cost_basis);
  const costBasis = rawCostBasis !== null && rawCostBasis > 0 ? rawCostBasis : null;
  const directGain = finiteNumber(row.unrealized_gain_loss ?? row.unrealized_gain ?? row.gain_loss);
  const unrealizedGain =
    directGain !== null
      ? directGain
      : costBasis !== null && marketValue !== null
        ? marketValue - costBasis
        : null;
  const directGainPct = finiteNumber(row.unrealized_gain_loss_pct ?? row.gain_loss_pct);
  const unrealizedGainPct =
    directGainPct !== null
      ? directGainPct
      : costBasis !== null && marketValue !== null && marketValue > 0
        ? ((marketValue - costBasis) / costBasis) * 100
        : null;
  return {
    quantity,
    unit_price: unitPrice,
    cost_basis: costBasis,
    unrealized_gain: unrealizedGain,
    unrealized_gain_pct: unrealizedGainPct,
  };
}

/**
 * Computes canonical portfolio totals, holdings breakdown, staleness, and
 * synthetic-test flags from either a top-level financial PKM domain object or a
 * `PortfolioData` snapshot.
 */
export function summarizePortfolioSnapshot(
  rawFinancialOrPortfolio: unknown,
  options?: {
    asOfOverride?: string | null;
    fileName?: string | null;
    label?: string | null;
    nowMs?: number;
  },
): UnifiedPortfolioSnapshotSummary {
  const root = asRecord(rawFinancialOrPortfolio);
  const nestedPortfolio = root ? asRecord(root.portfolio) : null;
  const portfolio = nestedPortfolio ?? root;
  const accountSummary = asRecord(portfolio?.account_summary ?? root?.account_summary);
  const accountInfo = asRecord(portfolio?.account_info ?? root?.account_info);

  const holdingsRaw = Array.isArray(root?.holdings)
    ? root.holdings
    : Array.isArray(nestedPortfolio?.holdings)
      ? nestedPortfolio.holdings
      : [];

  const holdings: UnifiedHoldingSummary[] = holdingsRaw
    .filter((row): row is Record<string, unknown> => {
      const rec = asRecord(row);
      return Boolean(rec && rec.pending_delete !== true);
    })
    .map((row) => {
      const symbol = String(row.symbol ?? row.ticker ?? "").trim().toUpperCase();
      const name = String(row.name ?? symbol ?? "Holding").trim();
      const value = positiveNumber(row.market_value);
      const metrics = extractHoldingMetrics(row);
      const isCash =
        row.is_cash_equivalent === true ||
        symbol === "CASH" ||
        String(row.asset_type ?? "").toLowerCase().includes("cash");
      return {
        symbol,
        name: name || symbol || "Holding",
        market_value: value,
        quantity: metrics.quantity,
        unit_price: metrics.unit_price,
        cost_basis: metrics.cost_basis,
        unrealized_gain: metrics.unrealized_gain,
        unrealized_gain_pct: metrics.unrealized_gain_pct,
        is_cash: isCash,
      };
    });

  const holdingsMarketValue = holdings.reduce((sum, row) => sum + row.market_value, 0);
  const cashHoldings = holdings.filter((row) => row.is_cash);
  const cashFromHoldings = cashHoldings.reduce((sum, row) => sum + row.market_value, 0);
  const reportedCash =
    finiteNumber(accountSummary?.cash_balance) ??
    finiteNumber(portfolio?.cash_balance) ??
    finiteNumber(portfolio?.cash_value) ??
    finiteNumber(root?.cash_balance) ??
    finiteNumber(root?.cash_value) ??
    0;
  const cashValue = cashHoldings.length > 0 ? cashFromHoldings : Math.max(0, reportedCash);
  const receivablesValue = Math.max(
    0,
    finiteNumber(accountSummary?.pending_receivables) ??
      finiteNumber(portfolio?.pending_receivables) ??
      finiteNumber(root?.pending_receivables) ??
      0,
  );

  // Unified formula matching `buildDashboardPortfolioModel`:
  // explicit positive ending/total value first, otherwise holdings + uncounted cash + receivables.
  const computedSum =
    holdingsMarketValue + (cashHoldings.length > 0 ? 0 : cashValue) + receivablesValue;
  const explicitTotal =
    positiveNumber(root?.total_value) ||
    positiveNumber(portfolio?.total_value) ||
    positiveNumber(accountSummary?.ending_value);
  const totalValue = explicitTotal > 0 ? explicitTotal : computedSum;

  const statementDate =
    cleanDateString(options?.asOfOverride) ??
    cleanDateString(accountInfo?.statement_period_end) ??
    cleanDateString(portfolio?.statement_date) ??
    cleanDateString(root?.statement_date) ??
    cleanDateString(portfolio?.as_of) ??
    cleanDateString(root?.as_of);

  const { staleDays, isStale } = computePortfolioStaleness(statementDate, options?.nowMs);
  const isSyntheticTest =
    detectSyntheticTestPortfolio(portfolio, {
      fileName: options?.fileName,
      label: options?.label,
    }) || detectSyntheticTestPortfolio(root);

  return {
    holdings,
    holdings_market_value: holdingsMarketValue,
    cash_value: cashValue,
    receivables_value: receivablesValue,
    total_value: totalValue,
    statement_date: statementDate,
    stale_days: staleDays,
    is_stale: isStale,
    is_synthetic_test: isSyntheticTest,
  };
}
