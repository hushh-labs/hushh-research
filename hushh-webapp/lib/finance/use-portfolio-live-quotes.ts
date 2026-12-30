"use client";

import { useEffect, useMemo, useState } from "react";
import type { Holding, PortfolioData } from "@/components/finance/types/portfolio";
import { classifyHoldingAssetBucket } from "@/lib/finance/asset-classification";
import { isCashEquivalentHolding } from "@/lib/finance/holding-validation";
import {
  getCachedPublicStockQuotesSnapshot,
  isFresherPublicStockQuote,
  subscribePublicStockQuotes,
} from "@/lib/finance/public-quote-cache";
import { isMarketSessionOpen } from "@/lib/finance/use-live-market-quotes";
import { noteNewData } from "@/lib/progress/refresh-activity";
import {
  loadPublicStockQuotesBatch,
  type PublicStockQuote,
} from "@/lib/services/public-stock-quote";

const PUBLIC_TICKER_RE = /^[A-Z][A-Z0-9.-]{0,15}$/;
const PLAN_OR_FUND_CODE_RE = /^[A-Z]{2,4}\d{4,}$/;
const OCC_OPTION_SYMBOL_RE = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
const CUSIP_SYMBOL_RE = /^[0-9A-Z]{9}$/;

export type LiveRepricedHolding<T extends Holding = Holding> = T & {
  price_basis?: "live" | "statement";
  statement_price?: number | null;
  statement_market_value?: number | null;
  statement_unrealized_gain_loss?: number | null;
  statement_unrealized_gain_loss_pct?: number | null;
  live_change_pct?: number | null;
  price_as_of?: string | null;
};

function finitePositive(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeSymbol(raw: unknown): string {
  return String(raw || "").trim().toUpperCase();
}

export function isLiveQuotableHolding(holding: Holding): boolean {
  if (isCashEquivalentHolding(holding)) return false;
  if (holding.identifier_type === "cusip" || holding.identifier_type === "derived") return false;
  const sym = normalizeSymbol(holding.symbol);
  if (!sym || !PUBLIC_TICKER_RE.test(sym)) return false;
  if (
    PLAN_OR_FUND_CODE_RE.test(sym) ||
    OCC_OPTION_SYMBOL_RE.test(sym) ||
    (CUSIP_SYMBOL_RE.test(sym) && /\d/.test(sym) && !sym.includes("."))
  ) {
    return false;
  }
  const assetHint = `${holding.asset_type || ""} ${holding.asset_class || ""}`.toLowerCase();
  if (assetHint.includes("receivable") || assetHint.includes("cash") || assetHint.includes("sweep")) {
    return false;
  }
  return true;
}

/**
 * Reprice one holding against a verified live quote while preserving its original
 * statement values for audit disclosure and per-row basis badges.
 */
export function repriceHoldingWithLiveQuote<T extends Holding>(
  holding: T,
  quote: PublicStockQuote | null | undefined,
): LiveRepricedHolding<T> {
  const existingBasis = (holding as LiveRepricedHolding<T>).price_basis;
  const stmtPrice: number | null =
    (holding as LiveRepricedHolding<T>).statement_price !== undefined
      ? ((holding as LiveRepricedHolding<T>).statement_price ?? null)
      : finitePositive(holding.price);
  const stmtMarketValue: number | null =
    (holding as LiveRepricedHolding<T>).statement_market_value !== undefined
      ? ((holding as LiveRepricedHolding<T>).statement_market_value ?? null)
      : finiteNumber(holding.market_value);
  const stmtGainLoss: number | null =
    (holding as LiveRepricedHolding<T>).statement_unrealized_gain_loss !== undefined
      ? ((holding as LiveRepricedHolding<T>).statement_unrealized_gain_loss ?? null)
      : finiteNumber(holding.unrealized_gain_loss);
  const stmtGainLossPct: number | null =
    (holding as LiveRepricedHolding<T>).statement_unrealized_gain_loss_pct !== undefined
      ? ((holding as LiveRepricedHolding<T>).statement_unrealized_gain_loss_pct ?? null)
      : finiteNumber(holding.unrealized_gain_loss_pct);

  if (!quote || !Number.isFinite(quote.price) || quote.price <= 0 || !isLiveQuotableHolding(holding)) {
    return {
      ...holding,
      price_basis: existingBasis ?? "statement",
      statement_price: stmtPrice,
      statement_market_value: stmtMarketValue,
      statement_unrealized_gain_loss: stmtGainLoss,
      statement_unrealized_gain_loss_pct: stmtGainLossPct,
    };
  }

  const holdingCurrency = String(holding.currency || holding.iso_currency_code || "")
    .trim()
    .toUpperCase();
  // Public batch quotes are US-dollar spot quotes unless suffixed with .NS/.BO.
  const sym = normalizeSymbol(holding.symbol);
  const quoteCurrency = sym.endsWith(".NS") || sym.endsWith(".BO") ? "INR" : "USD";
  if (holdingCurrency && holdingCurrency !== quoteCurrency) {
    return {
      ...holding,
      price_basis: existingBasis ?? "statement",
      statement_price: stmtPrice,
      statement_market_value: stmtMarketValue,
      statement_unrealized_gain_loss: stmtGainLoss,
      statement_unrealized_gain_loss_pct: stmtGainLossPct,
    };
  }

  let quantity = finitePositive(holding.quantity);
  if (quantity === null && stmtMarketValue !== null && stmtMarketValue > 0 && stmtPrice !== null) {
    quantity = stmtMarketValue / stmtPrice;
  }

  let costBasis = finitePositive(holding.cost_basis);
  if (costBasis === null && stmtMarketValue !== null && stmtGainLoss !== null) {
    const derived = stmtMarketValue - stmtGainLoss;
    if (derived > 0) costBasis = derived;
  } else if (
    costBasis === null &&
    stmtMarketValue !== null &&
    stmtMarketValue > 0 &&
    stmtGainLossPct !== null &&
    stmtGainLossPct > -99
  ) {
    const derived = stmtMarketValue / (1 + stmtGainLossPct / 100);
    if (derived > 0) costBasis = derived;
  }

  let liveMarketValue: number | null = null;
  // Stock-split / unadjusted cost-basis sanity guard: if a live quote is <28% (e.g., an
  // unadjusted 4:1, 10:1, or 20:1 forward stock split like pre-split AMZN) or >800% (extreme
  // reverse split) of the statement unit price, keep the statement basis rather than fabricating
  // a catastrophic fake crash while still allowing genuine multi-bagger rallies like TSLA (+250%).
  const priceRatio =
    stmtPrice !== null && stmtPrice > 0 && quote.price > 0
      ? quote.price / stmtPrice
      : null;
  const splitDivergenceDetected =
    priceRatio !== null && (priceRatio < 0.28 || priceRatio > 8.0);
  if (splitDivergenceDetected) {
    return {
      ...holding,
      price_basis: existingBasis ?? "statement",
      statement_price: stmtPrice,
      statement_market_value: stmtMarketValue,
      statement_unrealized_gain_loss: stmtGainLoss,
      statement_unrealized_gain_loss_pct: stmtGainLossPct,
    };
  }
  if (quantity !== null) {
    liveMarketValue = Number((quantity * quote.price).toFixed(2));
  } else if (stmtMarketValue !== null && stmtMarketValue > 0 && stmtPrice !== null) {
    liveMarketValue = Number((stmtMarketValue * (quote.price / stmtPrice)).toFixed(2));
  }

  if (liveMarketValue === null) {
    return {
      ...holding,
      price_basis: existingBasis ?? "statement",
      statement_price: stmtPrice,
      statement_market_value: stmtMarketValue,
      statement_unrealized_gain_loss: stmtGainLoss,
      statement_unrealized_gain_loss_pct: stmtGainLossPct,
    };
  }

  const liveGainLoss =
    costBasis !== null ? Number((liveMarketValue - costBasis).toFixed(2)) : stmtGainLoss;
  const liveGainLossPct =
    costBasis !== null && liveGainLoss !== null && costBasis > 0
      ? Number(((liveGainLoss / costBasis) * 100).toFixed(2))
      : stmtGainLossPct;

  return {
    ...holding,
    price: Number(quote.price.toFixed(4)),
    market_value: liveMarketValue,
    ...(costBasis !== null ? { cost_basis: Number(costBasis.toFixed(2)) } : {}),
    ...(liveGainLoss !== null ? { unrealized_gain_loss: liveGainLoss } : {}),
    ...(liveGainLossPct !== null ? { unrealized_gain_loss_pct: liveGainLossPct } : {}),
    price_basis: "live",
    statement_price: stmtPrice,
    statement_market_value: stmtMarketValue,
    statement_unrealized_gain_loss: stmtGainLoss,
    statement_unrealized_gain_loss_pct: stmtGainLossPct,
    live_change_pct: quote.changePct,
    price_as_of: quote.quotedAt,
  };
}

export interface LivePortfolioValuationResult {
  portfolio: PortfolioData;
  livePricedCount: number;
  quotableCount: number;
  statementPricedCount: number;
  hasLivePricing: boolean;
  isFullyLive: boolean;
}

/**
 * Reprice a portfolio's non-cash holdings against live quotes and reconcile total value
 * so Portfolio overview, Performance movers/losers, and Holdings rows stay 100% synced.
 */
export function repricePortfolioWithLiveQuotes(
  portfolio: PortfolioData,
  quotesBySymbol: Record<string, PublicStockQuote>,
): LivePortfolioValuationResult {
  const holdings = Array.isArray(portfolio.holdings) ? portfolio.holdings : [];
  if (holdings.length === 0) {
    return {
      portfolio,
      livePricedCount: 0,
      quotableCount: 0,
      statementPricedCount: 0,
      hasLivePricing: false,
      isFullyLive: false,
    };
  }

  let livePricedCount = 0;
  let quotableCount = 0;
  let statementPricedCount = 0;
  let valueDelta = 0;

  const updatedHoldings = holdings.map((row) => {
    const quotable = isLiveQuotableHolding(row);
    if (quotable) quotableCount += 1;
    const sym = normalizeSymbol(row.symbol);
    const quote = sym ? quotesBySymbol[sym] : undefined;
    const repriced = repriceHoldingWithLiveQuote(row, quote);
    if (repriced.price_basis === "live") {
      livePricedCount += 1;
      const oldMv = finiteNumber(row.market_value) ?? 0;
      const newMv = finiteNumber(repriced.market_value) ?? oldMv;
      valueDelta += newMv - oldMv;
    } else {
      statementPricedCount += 1;
    }
    return repriced;
  });

  const isFullyLive = quotableCount > 0 && livePricedCount >= quotableCount;

  if (livePricedCount === 0) {
    return {
      portfolio: {
        ...portfolio,
        holdings: updatedHoldings,
      },
      livePricedCount: 0,
      quotableCount,
      statementPricedCount,
      hasLivePricing: false,
      isFullyLive: false,
    };
  }

  const baseEnding =
    finitePositive(portfolio.account_summary?.ending_value) ??
    finitePositive(portfolio.total_value) ??
    holdings.reduce((sum, h) => sum + (finiteNumber(h.market_value) ?? 0), 0);
  const liveTotal = Number(Math.max(0, baseEnding + valueDelta).toFixed(2));
  const liveEquities = Number(
    updatedHoldings
      .filter((h) => !isCashEquivalentHolding(h))
      .reduce((sum, h) => sum + Math.max(0, finiteNumber(h.market_value) ?? 0), 0)
      .toFixed(2),
  );
  const beginningValue = finiteNumber(portfolio.account_summary?.beginning_value);

  const liveBuckets = {
    equities: 0,
    fixed_income: 0,
    real_assets: 0,
    cash: 0,
    other: 0,
  };
  for (const h of updatedHoldings) {
    const mv = Math.max(0, finiteNumber(h.market_value) ?? 0);
    const bucket = classifyHoldingAssetBucket(h);
    if (bucket === "cash_equivalent") liveBuckets.cash += mv;
    else if (bucket === "fixed_income") liveBuckets.fixed_income += mv;
    else if (bucket === "real_assets") liveBuckets.real_assets += mv;
    else if (bucket === "equities") liveBuckets.equities += mv;
    else if (bucket === "other") liveBuckets.other += mv;
  }
  const summaryCash = finiteNumber(portfolio.account_summary?.cash_balance) ?? finiteNumber(portfolio.cash_balance) ?? 0;
  const effectiveCash = Math.max(liveBuckets.cash, summaryCash);
  const liveAssetAllocation: PortfolioData["asset_allocation"] =
    liveTotal > 0
      ? [
          ...(liveBuckets.equities > 0
            ? [
                {
                  category: "Equities",
                  market_value: Number(liveBuckets.equities.toFixed(2)),
                  percentage: Number(((liveBuckets.equities / liveTotal) * 100).toFixed(2)),
                },
              ]
            : []),
          ...(liveBuckets.fixed_income > 0
            ? [
                {
                  category: "Fixed Income",
                  market_value: Number(liveBuckets.fixed_income.toFixed(2)),
                  percentage: Number(((liveBuckets.fixed_income / liveTotal) * 100).toFixed(2)),
                },
              ]
            : []),
          ...(liveBuckets.real_assets > 0
            ? [
                {
                  category: "Real Assets",
                  market_value: Number(liveBuckets.real_assets.toFixed(2)),
                  percentage: Number(((liveBuckets.real_assets / liveTotal) * 100).toFixed(2)),
                },
              ]
            : []),
          ...(effectiveCash > 0
            ? [
                {
                  category: "Cash",
                  market_value: Number(effectiveCash.toFixed(2)),
                  percentage: Number(((effectiveCash / liveTotal) * 100).toFixed(2)),
                },
              ]
            : []),
          ...(liveBuckets.other > 0
            ? [
                {
                  category: "Other",
                  market_value: Number(liveBuckets.other.toFixed(2)),
                  percentage: Number(((liveBuckets.other / liveTotal) * 100).toFixed(2)),
                },
              ]
            : []),
        ]
      : portfolio.asset_allocation;

  return {
    portfolio: {
      ...portfolio,
      holdings: updatedHoldings,
      total_value: liveTotal,
      asset_allocation: liveAssetAllocation,
      analytics_v2: undefined,
      account_summary: portfolio.account_summary
        ? {
            ...portfolio.account_summary,
            ending_value: liveTotal,
            equities_value: Number(liveBuckets.equities.toFixed(2)) || liveEquities,
            ...(beginningValue !== null
              ? { change_in_value: Number((liveTotal - beginningValue).toFixed(2)) }
              : {}),
          }
        : undefined,
    },
    livePricedCount,
    quotableCount,
    statementPricedCount,
    hasLivePricing: true,
    isFullyLive,
  };
}

/**
 * Subscribe to the shared public quote cache and fetch live batch quotes for up to
 * 100 unique non-cash holdings (2 batches of 50) while reporting whether the initial
 * batch quote lookup is still in flight (capped at 1200ms) so UI surfaces never flash
 * stale statement totals before live quotes arrive.
 */
export function usePortfolioLiveQuotesStatus(
  holdings: readonly Holding[] | undefined,
  enabled = true,
): { quotes: Record<string, PublicStockQuote>; isSettling: boolean } {
  const [quotes, setQuotes] = useState<Record<string, PublicStockQuote>>(() =>
    getCachedPublicStockQuotesSnapshot(),
  );
  const [settledKey, setSettledKey] = useState<string>("");

  const symbolsKey = useMemo(() => {
    if (!enabled || !holdings?.length) return "";
    const seen = new Map<string, number>();
    for (const row of holdings) {
      if (!isLiveQuotableHolding(row)) continue;
      const sym = normalizeSymbol(row.symbol);
      const mv = finitePositive(row.market_value) ?? 0;
      const prev = seen.get(sym) ?? -1;
      if (mv > prev) seen.set(sym, mv);
    }
    return Array.from(seen.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 100)
      .map(([sym]) => sym)
      .join(",");
  }, [enabled, holdings]);

  const hasAllCachedForSymbols = useMemo(() => {
    if (!symbolsKey) return false;
    return symbolsKey.split(",").every((sym) => {
      const q = quotes[sym];
      return Boolean(q && Number.isFinite(q.price) && q.price > 0);
    });
  }, [quotes, symbolsKey]);

  useEffect(() => {
    if (!enabled) return;
    const syncFromCache = () => {
      const snapshot = getCachedPublicStockQuotesSnapshot();
      setQuotes((current) => {
        let changed = false;
        const next = { ...current };
        for (const [sym, candidate] of Object.entries(snapshot)) {
          if (isFresherPublicStockQuote(next[sym], candidate)) {
            next[sym] = candidate;
            changed = true;
          }
        }
        return changed ? next : current;
      });
    };
    syncFromCache();
    return subscribePublicStockQuotes(syncFromCache);
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !symbolsKey) return;
    const allSymbols = symbolsKey.split(",").filter(Boolean);
    if (allSymbols.length === 0) return;

    const controller = new AbortController();
    const live = isMarketSessionOpen("US");
    const chunks: string[][] = [];
    for (let i = 0; i < allSymbols.length; i += 50) {
      chunks.push(allSymbols.slice(i, i + 50));
    }

    const fallbackTimer = setTimeout(() => {
      if (!controller.signal.aborted) {
        setSettledKey(symbolsKey);
      }
    }, 2500);

    const before = getCachedPublicStockQuotesSnapshot();
    void Promise.allSettled(
      chunks.map((chunk) => loadPublicStockQuotesBatch(chunk, controller.signal, live)),
    ).then((results) => {
      clearTimeout(fallbackTimer);
      if (controller.signal.aborted) return;
      if (results.some((result) => result.status === "fulfilled" &&
        Object.entries(result.value).some(([sym, quote]) => quote.price !== before[sym]?.price))) noteNewData();
      setQuotes((current) => {
        let changed = false;
        const next = { ...current };
        for (const result of results) {
          if (result.status !== "fulfilled") continue;
          for (const [sym, quote] of Object.entries(result.value)) {
            if (isFresherPublicStockQuote(next[sym], quote)) {
              next[sym] = quote;
              changed = true;
            }
          }
        }
        return changed ? next : current;
      });
      setSettledKey(symbolsKey);
    });

    return () => {
      clearTimeout(fallbackTimer);
      controller.abort();
    };
  }, [enabled, symbolsKey]);

  const isSettling = Boolean(
    enabled && symbolsKey && !hasAllCachedForSymbols && settledKey !== symbolsKey,
  );
  return { quotes, isSettling };
}

/**
 * Subscribe to the shared public quote cache and fetch live batch quotes for up to
 * 100 unique non-cash holdings (2 batches of 50) so large portfolios (52+ holdings)
 * render current live market prices across Portfolio, Performance, and Holdings.
 */
export function usePortfolioLiveQuotes(
  holdings: readonly Holding[] | undefined,
  enabled = true,
): Record<string, PublicStockQuote> {
  return usePortfolioLiveQuotesStatus(holdings, enabled).quotes;
}
