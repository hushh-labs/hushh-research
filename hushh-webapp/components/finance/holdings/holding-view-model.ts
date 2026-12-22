import type { Holding as PortfolioHolding } from "@/components/finance/types/portfolio";
import type { HoldingMobileCardViewModel } from "@/components/finance/holdings/holding-mobile-card";
import { resolveEquitySector } from "@/lib/finance/sector-classification";
import { isCashEquivalentHolding } from "@/lib/finance/holding-validation";
import { matchesLocalCompanyMark } from "@/lib/finance/company-mark";

export type HoldingsListItem = PortfolioHolding & {
  client_id: string;
  pending_delete?: boolean;
  showCompanyLogo?: boolean;
  entries?: HoldingsListItem[];
};

/** The existing unqualified logo service uses US tickers. Never submit a private description or account identifier. */
export function holdingHasCompanyLogo(holding: PortfolioHolding, statementCurrency?: string): boolean {
  if (isCashEquivalentHolding(holding) || (holding.identifier_type && holding.identifier_type !== "ticker")) return false;
  const ticker = String(holding.symbol || "").trim().toUpperCase();
  if (!/^[A-Z]{1,5}(?:[.-][AB])?$/.test(ticker) || ["NONE", "NULL", "NA", "UNK"].includes(ticker)) return false;
  if (holding.is_investable === false || holding.security_listing_status === "fixed_income") return false;
  if (matchesLocalCompanyMark(ticker, holding.name)) return true;
  if (holding.is_sec_common_equity_ticker || holding.security_listing_status === "sec_common_equity") return true;
  const currency = (holding.currency || holding.iso_currency_code || statementCurrency || "").trim().toUpperCase();
  return currency === "USD" || (!currency && holding.identifier_type === "ticker");
}

export function finiteNumber(value: unknown): number | null {
  if ((typeof value !== "number" && typeof value !== "string") || (typeof value === "string" && !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** A subtotal of priced entries cannot establish position weights. */
export function holdingsTotalForWeights(holdings: readonly HoldingsListItem[]): number | null {
  const active = holdings.filter(row => !row.pending_delete);
  let total = 0;
  for (const row of active.length ? active : holdings) {
    const value = finiteNumber(row.market_value);
    if (row.market_value_unavailable || value === null) return null;
    total += value;
  }
  return Number.isFinite(total) && total > 0 ? total : null;
}

export function toHoldingViewModel(
  holding: HoldingsListItem,
  totalMarketValue: number | null,
  context?: { source?: string; statementAsOf?: string | null; valuationKind?: "statement" | "linked" },
): HoldingMobileCardViewModel {
  const marketValue = holding.market_value_unavailable ? null : finiteNumber(holding.market_value);
  const shares = finiteNumber(holding.quantity) ?? 0;
  const costBasis = finiteNumber(holding.cost_basis);
  const gainLossValue =
    finiteNumber(holding.unrealized_gain_loss) ??
    (!holding.entries?.length && marketValue !== null && costBasis !== null
      ? marketValue - costBasis
      : null);
  const gainLossPct =
    finiteNumber(holding.unrealized_gain_loss_pct) ??
    (gainLossValue !== null && costBasis !== null && costBasis !== 0
      ? (gainLossValue / costBasis) * 100
      : null);
  const resolvedSector = holding.is_cash_equivalent
    ? "Cash & Cash Equivalents"
    : resolveEquitySector({
        symbol: holding.symbol,
        name: holding.name,
        holdingSector: holding.sector,
        assetType: holding.asset_type || holding.asset_class,
      }) || String(holding.sector || holding.asset_type || holding.asset_class || "").trim();

  return {
    id: holding.client_id,
    symbol: String(holding.symbol || "").trim() || "—",
    name: String(holding.name || "").trim() || "Unnamed security",
    currency: holding.currency || holding.iso_currency_code,
    marketValue,
    shares,
    gainLossValue,
    gainLossPct,
    averagePrice:
      costBasis !== null && shares > 0
        ? costBasis / shares
        : null,
    currentPrice: holding.price_unavailable ? null : finiteNumber(holding.price),
    costBasis,
    acquisitionDate: holding.acquisition_date || null,
    source: holding.institution_name || context?.source || holding.source_type || null,
    quoteAsOf: holding.institution_price_as_of || null,
    statementAsOf: context?.statementAsOf || null,
    valuationKind: context?.valuationKind,
    identifierType: holding.identifier_type,
    showCompanyLogo: holding.showCompanyLogo ?? holdingHasCompanyLogo(holding),
    portfolioWeightPct:
      marketValue !== null && totalMarketValue !== null && Number.isFinite(totalMarketValue) && totalMarketValue > 0
        ? (marketValue / totalMarketValue) * 100
        : null,
    sector: resolvedSector || null,
    isCash: holding.is_cash_equivalent === true,
    pendingDelete: Boolean(holding.pending_delete),
    priceBasis: holding.price_basis,
    statementPrice: finiteNumber(holding.statement_price),
    statementMarketValue: finiteNumber(holding.statement_market_value),
    statementGainLossValue: finiteNumber(holding.statement_unrealized_gain_loss),
    statementGainLossPct: finiteNumber(holding.statement_unrealized_gain_loss_pct),
  };
}
