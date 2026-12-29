import type { Holding, PortfolioData } from "@/components/finance/types/portfolio";
import { getFinancialCompatibilityView } from "@/lib/finance/brokerage/financial-sources";
import { getCachedPublicStockQuotesSnapshot } from "@/lib/finance/public-quote-cache";
import { repricePortfolioWithLiveQuotes } from "@/lib/finance/use-portfolio-live-quotes";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import type { PublicStockQuote } from "@/lib/services/public-stock-quote";

export type LocalPortfolioPosition =
  | { hasPortfolio: false }
  | { hasPortfolio: true; owned: false }
  | {
      hasPortfolio: true;
      owned: true;
      shares: number;
      marketValue: number;
      weightPct: number | null;
      isLiveRepriced: boolean;
    };

/**
 * Resolve a user's local unlocked-vault position for a stock symbol, repriced
 * against cached/current live quotes so preview dialogs match Portfolio live values.
 */
export function resolveLocalPortfolioPosition(params: {
  userId: string | null | undefined;
  isVaultUnlocked: boolean;
  symbol: string;
  livePrice?: number | null;
}): LocalPortfolioPosition | null {
  const { userId, isVaultUnlocked, livePrice } = params;
  const cleanSymbol = String(params.symbol || "").trim().toUpperCase();
  if (!userId || !isVaultUnlocked || !cleanSymbol) return null;

  const cache = CacheService.getInstance();
  const resourceEntry = cache.get<{ activePortfolio?: PortfolioData | null }>(
    CACHE_KEYS.KAI_FINANCIAL_RESOURCE(userId),
  );
  const financialDomain = cache.get<Record<string, unknown>>(
    CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
  );
  const domainActivePortfolio = financialDomain
    ? getFinancialCompatibilityView(financialDomain).activePortfolio
    : null;
  const cachedFallback = cache.get<Record<string, unknown>>(CACHE_KEYS.PORTFOLIO_DATA(userId));
  const rawPortfolio: PortfolioData | null =
    resourceEntry?.activePortfolio ??
    domainActivePortfolio ??
    (cachedFallback &&
    typeof cachedFallback === "object" &&
    cachedFallback.portfolio &&
    typeof cachedFallback.portfolio === "object"
      ? (cachedFallback.portfolio as PortfolioData)
      : (cachedFallback as PortfolioData | null));

  if (!rawPortfolio || !Array.isArray(rawPortfolio.holdings)) {
    return { hasPortfolio: false };
  }

  const cachedQuotes = getCachedPublicStockQuotesSnapshot();
  const quotes: Record<string, PublicStockQuote> = { ...cachedQuotes };
  if (typeof livePrice === "number" && Number.isFinite(livePrice) && livePrice > 0) {
    const existing = quotes[cleanSymbol];
    quotes[cleanSymbol] = {
      symbol: cleanSymbol,
      price: livePrice,
      changePct: existing?.changePct ?? null,
      quotedAt: existing?.quotedAt ?? new Date().toISOString(),
      source: existing?.source ?? "live_preview",
      stale: false,
      delayed: existing?.delayed ?? false,
    };
  }

  const repricedResult = repricePortfolioWithLiveQuotes(rawPortfolio, quotes);
  const effectivePortfolio = repricedResult.hasLivePricing ? repricedResult.portfolio : rawPortfolio;
  const holdings = (effectivePortfolio.holdings ?? []) as Holding[];

  const matched = holdings.filter((row) => {
    if (!row || row.is_cash_equivalent === true) return false;
    const sym = String(row.symbol || "").trim().toUpperCase();
    return sym === cleanSymbol;
  });

  if (matched.length === 0) {
    return { hasPortfolio: true, owned: false };
  }

  const shares = matched.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
  const marketValue = matched.reduce((sum, row) => sum + (Number(row.market_value) || 0), 0);
  const totalValue =
    Number(effectivePortfolio.total_value) ||
    Number(effectivePortfolio.account_summary?.ending_value) ||
    holdings.reduce((sum, row) => sum + (Number(row.market_value) || 0), 0);
  const weightPct = totalValue > 0 && marketValue > 0 ? (marketValue / totalValue) * 100 : null;

  return {
    hasPortfolio: true,
    owned: true,
    shares,
    marketValue: Math.round(marketValue * 100) / 100,
    weightPct,
    isLiveRepriced: repricedResult.hasLivePricing,
  };
}
