"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  RefreshCw,
  Scale,
  ShieldCheck,
  Target,
  TrendingDown,
  TrendingUp,
} from "@/components/icons";
import { APP_MEASURE_STYLES } from "@/components/app-ui/app-page-shell";

import { Button } from "@hushh/morphy/ui/button";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import { Icon } from "@hushh/morphy/ui";
import type { AnalysisHistoryEntry } from "@/lib/services/finance-history-service";
import { cn } from "@/lib/utils";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { toStockAnalysisDecisionLabel } from "@/lib/copy/investor-language";
import {
  fetchLatestMarketSnapshot,
  getLatestMarketSnapshotFromCache,
  marketSnapshotForTicker,
  pickPreferredMarketSnapshot,
  readAnalysisMarketSnapshot,
  type TickerMarketSnapshot,
} from "@/lib/finance/market-snapshot";
import {
  peekCachedPublicStockQuote,
  subscribePublicStockQuotes,
} from "@/lib/finance/public-quote-cache";

import { formatNativeCompactNumber, formatNativeCurrency } from "@/lib/finance/market-value-format";
import { ROUTES } from "@/lib/navigation/routes";

interface AnalysisSummaryViewProps {
  entry: AnalysisHistoryEntry;
  onBack?: () => void;
  onOpenDebate?: () => void;
  onReanalyze?: (ticker: string) => void;
  embedded?: boolean;
  userId?: string;
  vaultOwnerToken?: string;
  showHeader?: boolean;
  compact?: boolean;
}

const COMMITTEE_BOILERPLATE_RE = /^after\s+\d+\s+rounds?\s+of\s+analysis\b/i;

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const cleaned = value.replace(/[$,%xX,]/g, "").trim();
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCommitteeBoilerplate(text: string): boolean {
  return COMMITTEE_BOILERPLATE_RE.test(text.trim());
}

function sanitizeInvestorProse(text: string): string {
  return text
    .replace(/\bRenaissance\s+investable\s+universe\b/gi, "screened stock list")
    .replace(/\bRenaissance\s+screening\s+signals?\b/gi, "quantitative screening signals")
    .replace(/\bRenaissance\s+screen(?:ing)?\b/gi, "quantitative screen")
    .replace(/\bRenaissance\b/gi, "screened")
    .replace(/\b(?:ACE|KING|QUEEN|JACK|CORE)[- ]tier\s+STRONG[_ ]BUY\b/gi, "strong Buy signal")
    .replace(/\b(?:ACE|KING|QUEEN|JACK|CORE)[- ]tier\b/gi, "strong")
    .replace(/\bSTRONG[_ ]BUY\b/g, "Strong Buy")
    .replace(/\bquantitative\s+CAUTION\s+bias\b/g, "neutral baseline")
    .replace(/\bCAUTION\s+bias\b/g, "cautious baseline")
    .replace(/\bCAUTION\b/g, "cautious")
    .replace(/\bhigh[- ]conviction\b/gi, "strong")
    .replace(/\bconviction\b/gi, "confidence")
    .replace(/\bunavailable\s*\(\s*null\s*\)/gi, "not available")
    .replace(/\(\s*null\s*\)/gi, "")
    .replace(/\bare\s+insufficient\s+data\b/gi, "there is not enough data")
    .replace(/\b(?:the\s+)?(?:supplied|observed|provided)\s+dossier\b/gi, "the available market data")
    .replace(/\bdossier\b/gi, "market data")
    .replace(/\bcommittee\s+debate\b/gi, "full analysis")
    .replace(/\bthe\s+committee\b/gi, "this analysis")
    .replace(/\bspecialist\s+desks?\b/gi, "review")
    .replace(/\bstaged\s+(?:adds?|entry(?:\s+level)?|buys?|tranches?)\b/gi, "buying gradually")
    .replace(/\btrimming\b/gi, "selling part of")
    .replace(/\bReduce\s+your\b/g, "Sell part or all of your")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function pickCleanDetail(values: unknown[], fallback: string): string {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = sanitizeInvestorProse(value);
      if (trimmed && !isCommitteeBoilerplate(trimmed)) {
        return trimmed;
      }
    }
  }
  return fallback;
}

function readStringArray(value: unknown, limit = 5): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = sanitizeInvestorProse(item);
    if (!trimmed || isCommitteeBoilerplate(trimmed)) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

function formatTimestamp(value: string | undefined): string {
  if (!value) return "Updated recently";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "Updated recently";
  return parsed.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

interface OwnedHoldingSnapshot {
  symbol: string;
  price: number | null;
  gainLoss: number | null;
  gainLossPct: number | null;
  statementDate: string | null;
}

function resolveOwnedHoldingSnapshot(
  entry: AnalysisHistoryEntry,
  userId?: string,
  liveCurrentPrice?: number | null,
): OwnedHoldingSnapshot | null {
  if (!userId) return null;
  const cache = CacheService.getInstance();
  const cachedPortfolio =
    cache.get<Record<string, unknown>>(CACHE_KEYS.PORTFOLIO_DATA(userId)) ??
    cache.get<Record<string, unknown>>(CACHE_KEYS.DOMAIN_DATA(userId, "financial"));
  const portfolioObj =
    cachedPortfolio && isRecord(cachedPortfolio.portfolio) ? cachedPortfolio.portfolio : cachedPortfolio;
  const holdingsRaw = portfolioObj && Array.isArray(portfolioObj.holdings) ? portfolioObj.holdings : null;
  if (!holdingsRaw) return null;
  const targetTicker = String(entry.ticker || "").trim().toUpperCase();
  if (!targetTicker) return null;
  const targetVariants = new Set([
    targetTicker,
    targetTicker.replace(/\./g, "-"),
    targetTicker.replace(/-/g, "."),
  ]);
  const accountInfo = portfolioObj && isRecord(portfolioObj.account_info) ? portfolioObj.account_info : {};
  const statementDate =
    typeof accountInfo.statement_period_end === "string" && accountInfo.statement_period_end.trim()
      ? accountInfo.statement_period_end.trim()
      : null;

  for (const row of holdingsRaw) {
    if (!isRecord(row)) continue;
    const symbol = String(row.symbol || "").trim().toUpperCase();
    if (!targetVariants.has(symbol)) continue;
    const stmtPrice = readNumber(row.price);
    const stmtMv = readNumber(row.market_value);
    const stmtGl = readNumber(row.unrealized_gain_loss);
    const stmtGlPct = readNumber(row.unrealized_gain_loss_pct);
    const qty = readNumber(row.quantity) ?? (stmtMv && stmtPrice && stmtPrice > 0 ? stmtMv / stmtPrice : null);
    let costBasis = readNumber(row.cost_basis);
    if ((costBasis === null || costBasis <= 0) && stmtMv !== null && stmtGl !== null) {
      const derived = stmtMv - stmtGl;
      if (derived > 0) costBasis = derived;
    } else if ((costBasis === null || costBasis <= 0) && stmtMv !== null && stmtMv > 0 && stmtGlPct !== null && stmtGlPct > -99) {
      const derived = stmtMv / (1 + stmtGlPct / 100);
      if (derived > 0) costBasis = derived;
    }

    if (
      typeof liveCurrentPrice === "number" &&
      Number.isFinite(liveCurrentPrice) &&
      liveCurrentPrice > 0 &&
      qty !== null &&
      qty > 0 &&
      costBasis !== null &&
      costBasis > 0
    ) {
      const liveMv = qty * liveCurrentPrice;
      const liveGl = liveMv - costBasis;
      const liveGlPct = (liveGl / costBasis) * 100;
      return {
        symbol,
        price: liveCurrentPrice,
        gainLoss: liveGl,
        gainLossPct: liveGlPct,
        statementDate,
      };
    }

    return {
      symbol,
      price: stmtPrice,
      gainLoss: stmtGl,
      gainLossPct: stmtGlPct,
      statementDate,
    };
  }
  return null;
}

function resolveOwnsPosition(entry: AnalysisHistoryEntry, userId?: string): boolean | null {
  const rawCard = (entry.raw_card || {}) as Record<string, unknown>;
  const directFlags = [rawCard.owns_position, rawCard.is_position_owned, rawCard.in_portfolio];
  for (const flag of directFlags) {
    if (typeof flag === "boolean") return flag;
  }
  if (Object.hasOwn(rawCard, "owns_position") || !userId) return null;
  return Boolean(resolveOwnedHoldingSnapshot(entry, userId));
}

function formatAgentVoteLabel(agent: string): string {
  const normalized = agent.trim().toLowerCase();
  if (normalized === "fundamental") return "Fundamentals";
  if (normalized === "sentiment") return "Sentiment";
  if (normalized === "valuation") return "Valuation";
  return agent.charAt(0).toUpperCase() + agent.slice(1);
}

function normalizeVoteDisplay(vote: string): { label: string; tone: "positive" | "negative" | "neutral" } {
  const lower = String(vote || "").trim().toLowerCase();
  if (["buy", "bullish", "undervalued", "outperform", "strong_buy"].includes(lower)) {
    return { label: "Buy", tone: "positive" };
  }
  if (["sell", "reduce", "bearish", "overvalued", "underperform"].includes(lower)) {
    return { label: "Sell", tone: "negative" };
  }
  return { label: "Hold", tone: "neutral" };
}

function resolvePriceTargets(rawCard: Record<string, unknown>): {
  low: number | null;
  mean: number | null;
  high: number | null;
  analystCount: number | null;
  basis?: "Mean" | "Median";
  source?: string;
  retrievedAt?: string;
  currency?: string;
} {
  const direct = isRecord(rawCard.price_targets) ? rawCard.price_targets : null;
  const nested =
    isRecord(rawCard.valuation_insight) && isRecord(rawCard.valuation_insight.price_targets)
      ? rawCard.valuation_insight.price_targets
      : null;
  const src = direct && Object.keys(direct).length > 0 ? direct : nested;
  if (!src) return { low: null, mean: null, high: null, analystCount: null };

  const low = readNumber(src.conservative ?? src.low ?? src.target_low);
  const mean = readNumber(src.base_case ?? src.mean ?? src.median ?? src.target_mean);
  const high = readNumber(src.optimistic ?? src.high ?? src.target_high);
  const metadata = isRecord(rawCard.price_target_consensus) ? rawCard.price_target_consensus : {};
  const analystCount = readNumber(metadata.analyst_count ?? src.analyst_count ?? src.number_of_analysts);

  const validLow = low !== null && low > 0 ? low : null;
  const validMean = mean !== null && mean > 0 ? mean : null;
  const validHigh = high !== null && high > 0 ? high : null;
  return {
    low: validLow,
    mean: validMean,
    high: validHigh,
    analystCount: analystCount !== null && analystCount > 0 ? Math.round(analystCount) : null,
    basis: metadata.base_case_basis === "median" ? "Median" : metadata.base_case_basis === "mean" ? "Mean" : undefined,
    source: typeof metadata.source === "string" ? metadata.source : undefined,
    retrievedAt: typeof metadata.retrieved_at === "string" ? metadata.retrieved_at : undefined,
    currency: typeof metadata.currency === "string" ? metadata.currency.trim().toUpperCase() : undefined,
  };
}

function resolveKeyMetrics(
  rawCard: Record<string, unknown>,
  currency = "USD",
): Array<{ label: string; value: string; helper: string }> {
  const snapshot = isRecord(rawCard.market_snapshot) ? rawCard.market_snapshot : {};
  const keyMetrics = isRecord(rawCard.key_metrics) ? rawCard.key_metrics : {};
  const valMetrics = isRecord(keyMetrics.valuation) ? keyMetrics.valuation : {};
  const fundMetrics = isRecord(keyMetrics.fundamental) ? keyMetrics.fundamental : {};
  const quantMetrics = isRecord(rawCard.quant_metrics) ? rawCard.quant_metrics : {};

  const items: Array<{ label: string; value: string; helper: string }> = [];

  const marketCap = readNumber(snapshot.market_cap ?? valMetrics.market_cap ?? fundMetrics.market_cap);
  if (marketCap !== null && marketCap > 0) {
    const sizeTier =
      marketCap >= 200_000_000_000
        ? "Mega-cap company"
        : marketCap >= 10_000_000_000
          ? "Large-cap company"
          : marketCap >= 2_000_000_000
            ? "Mid-cap company"
            : "Smaller company";
    items.push({
      label: "Market Cap",
      value: formatNativeCompactNumber(marketCap, currency),
      helper: sizeTier,
    });
  }

  const peRatio = readNumber(snapshot.pe_ratio ?? valMetrics.pe_ratio ?? valMetrics.pe ?? fundMetrics.pe_ratio);
  if (peRatio !== null && peRatio >= 0.01 && peRatio < 500) {
    const peBand =
      peRatio >= 45
        ? "Very high vs. earnings"
        : peRatio >= 25
          ? "Above average vs. earnings"
          : peRatio >= 10
            ? "Reasonable vs. earnings"
            : "Low vs. earnings";
    items.push({ label: "Price vs. Earnings", value: `${peRatio.toFixed(1)}x`, helper: peBand });
  }

  const pbRatio = readNumber(snapshot.pb_ratio ?? valMetrics.pb_ratio ?? valMetrics.pb);
  if (pbRatio !== null && pbRatio >= 0.01 && pbRatio < 200) {
    items.push({
      label: "Price vs. Book Value",
      value: `${pbRatio.toFixed(1)}x`,
      helper: "Price vs. net assets",
    });
  }

  const revCagr = readNumber(quantMetrics.revenue_cagr_3y);
  if (revCagr !== null) {
    const pct = revCagr * 100;
    const growthBand =
      pct >= 15
        ? "3-year sales growth · Fast"
        : pct >= 5
          ? "3-year sales growth · Steady"
          : pct >= 0
            ? "3-year sales growth · Slow"
            : "3-year sales growth · Shrinking";
    items.push({
      label: "3Y Rev CAGR",
      value: `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`,
      helper: growthBand,
    });
  }

  const fcfBillions = readNumber(fundMetrics.fcf_billions);
  const fcf = fcfBillions !== null
    ? fcfBillions * 1_000_000_000
    : readNumber(quantMetrics.free_cash_flow ?? fundMetrics.free_cash_flow);
  if (fcf !== null && Number.isFinite(fcf)) {
    items.push({
      label: "Free Cash Flow",
      value: formatNativeCompactNumber(fcf, currency),
      helper: fcf >= 0 ? "Cash left after expenses" : "Cash burn after expenses",
    });
  }

  const divYield = readNumber(snapshot.dividend_yield ?? valMetrics.dividend_yield ?? fundMetrics.dividend_yield);
  if (divYield !== null && divYield > 0) {
    const pct = divYield <= 0.25 ? divYield * 100 : divYield;
    if (pct > 0 && pct < 25) {
      items.push({
        label: "Div Yield",
        value: `${pct.toFixed(2)}%`,
        helper: "Yearly cash payout",
      });
    }
  }

  return items;
}

function ScoreBar({
  label,
  description,
  value,
  valueLabel,
  valueHint,
  tone,
}: {
  label: string;
  description?: string;
  value: number | null;
  valueLabel?: string;
  valueHint?: string;
  tone: "neutral" | "positive" | "warning" | "negative";
}) {
  const clamped = value === null ? null : Math.max(0, Math.min(10, value));
  return (
    <div className={cn("space-y-2 border-t border-border", description ? "pt-4" : "pt-2.5")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold">{label}</p>
        <p className="inline-flex items-center gap-1.5 text-sm font-medium tabular-nums">
          <span>{valueLabel || (clamped === null ? "N/A" : `${clamped.toFixed(1)} / 10`)}</span>
          {valueHint ? (
            <span className="text-xs font-normal text-muted-foreground">· {valueHint}</span>
          ) : null}
        </p>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            "h-full w-full rounded-full transition-transform duration-150",
            tone === "positive" && "bg-emerald-500",
            tone === "negative" && "bg-rose-500",
            tone === "warning" && "bg-amber-500",
            tone === "neutral" && "bg-zinc-900 dark:bg-zinc-100"
          )}
          style={{ transform: `translateX(-${100 - (clamped === null ? 0 : clamped * 10)}%)` }}
        />
      </div>
      {description ? <p className="text-xs leading-relaxed text-muted-foreground">{description}</p> : null}
    </div>
  );
}

export function AnalysisSummaryView({
  entry,
  onBack,
  onOpenDebate,
  onReanalyze,
  embedded = false,
  userId,
  vaultOwnerToken,
  showHeader = true,
  compact = false,
}: AnalysisSummaryViewProps) {
  const rawCard = useMemo(
    () => (isRecord(entry.raw_card) ? entry.raw_card : {}),
    [entry.raw_card]
  );
  const entryRecord = entry as unknown as Record<string, unknown>;
  const rawCardSnapshot = useMemo(
    () => readAnalysisMarketSnapshot(rawCard.market_snapshot, entry.ticker),
    [entry.ticker, rawCard.market_snapshot]
  );
  const [marketSnapshotState, setMarketSnapshot] = useState<TickerMarketSnapshot | null>(
    rawCardSnapshot
  );
  const marketSnapshot = marketSnapshotForTicker(marketSnapshotState, entry.ticker);

  useEffect(() => {
    setMarketSnapshot(rawCardSnapshot);
  }, [rawCardSnapshot, entry.ticker]);

  useEffect(() => {
    let cancelled = false;

    const applySharedPublicQuote = () => {
      const publicQuote = peekCachedPublicStockQuote(entry.ticker);
      if (!cancelled && publicQuote && Number.isFinite(publicQuote.price) && publicQuote.price > 0) {
        const publicSnap: TickerMarketSnapshot = {
          ticker: entry.ticker.toUpperCase(),
          last_price: publicQuote.price,
          change_pct: publicQuote.changePct,
          observed_at: publicQuote.quotedAt || new Date().toISOString(),
          source: publicQuote.source || "public_quote",
        };
        setMarketSnapshot((prev) => pickPreferredMarketSnapshot(prev, publicSnap, entry.ticker));
      }
    };
    applySharedPublicQuote();
    const unsubscribePublic = subscribePublicStockQuotes(applySharedPublicQuote);

    if (!userId) {
      return () => {
        cancelled = true;
        unsubscribePublic();
      };
    }

    const cached = getLatestMarketSnapshotFromCache(userId, entry.ticker);
    if (!cancelled) {
      setMarketSnapshot((prev) => pickPreferredMarketSnapshot(prev, cached, entry.ticker));
    }

    if (!vaultOwnerToken) {
      return () => {
        cancelled = true;
        unsubscribePublic();
      };
    }

    void (async () => {
      try {
        const live = await fetchLatestMarketSnapshot({
          userId,
          ticker: entry.ticker,
          vaultOwnerToken,
          daysBack: 7,
        });
        if (!cancelled) {
          setMarketSnapshot((prev) => pickPreferredMarketSnapshot(prev, live, entry.ticker));
        }
      } catch {
        // Non-blocking: keep best known snapshot.
      }
    })();

    return () => {
      cancelled = true;
      unsubscribePublic();
    };
  }, [entry.ticker, userId, vaultOwnerToken]);

  const companyStrength = readNumber(rawCard.company_strength_score);
  const contextIntegrity = isRecord(rawCard.context_integrity) ? rawCard.context_integrity : {};
  const pkmContext = isRecord(rawCard.pkm_context) ? rawCard.pkm_context : {};
  const isPublicOnlyResearch =
    contextIntegrity.personalization_tier === "public_only" ||
    (contextIntegrity.pkm_context_present === false && readNumber(pkmContext.holdings_count) === 0);
  const marketTrendScore = readNumber(rawCard.market_trend_score);
  const marketTrendLabel = String(rawCard.market_trend_label || "Trend unavailable");
  const savedPrice = rawCardSnapshot?.last_price ?? null;
  const quoteObservedEpoch = rawCardSnapshot?.observed_at
    ? Date.parse(rawCardSnapshot.observed_at)
    : NaN;
  const analysisRunEpoch = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
  const savedSnapEpoch =
    Number.isFinite(analysisRunEpoch) && Number.isFinite(quoteObservedEpoch)
      ? Math.max(analysisRunEpoch, quoteObservedEpoch)
      : Number.isFinite(analysisRunEpoch)
        ? analysisRunEpoch
        : quoteObservedEpoch;
  const pinSummaryQuote =
    rawCardSnapshot !== null &&
    savedPrice !== null &&
    savedPrice > 0 &&
    Number.isFinite(savedSnapEpoch) &&
    Math.abs(Date.now() - savedSnapEpoch) <= 10 * 60 * 1000;
  const effectiveSummarySnapshot = pinSummaryQuote ? rawCardSnapshot : marketSnapshot;
  const currentPrice = effectiveSummarySnapshot?.last_price ?? savedPrice;
  const sessionChangePct = effectiveSummarySnapshot?.change_pct ?? null;
  const observedQuoteTime =
    effectiveSummarySnapshot?.observed_at && Number.isFinite(Date.parse(effectiveSummarySnapshot.observed_at))
      ? formatTimestamp(effectiveSummarySnapshot.observed_at)
      : null;
  const savedQuoteCurrency = rawCardSnapshot?.currency?.trim();
  const quoteCurrency = savedQuoteCurrency || "USD";
  const priceLabel = formatNativeCurrency(currentPrice, effectiveSummarySnapshot?.currency ?? quoteCurrency);

  const fundamentalInsight = isRecord(rawCard.fundamental_insight) ? rawCard.fundamental_insight : {};
  const sentimentInsight = isRecord(rawCard.sentiment_insight) ? rawCard.sentiment_insight : {};
  const valuationInsight = isRecord(rawCard.valuation_insight) ? rawCard.valuation_insight : {};

  const priceTargets = useMemo(() => resolvePriceTargets(rawCard), [rawCard]);
  const targetCurrency = priceTargets.currency || quoteCurrency;
  const hasCurrencyMismatch = Boolean(savedQuoteCurrency && priceTargets.currency && quoteCurrency !== targetCurrency);
  const valuationVoteRaw = String(
    valuationInsight.recommendation ??
      (entry.agent_votes && typeof entry.agent_votes === "object"
        ? entry.agent_votes.valuation
        : "") ??
      "",
  )
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
  const rawFairValueScore = hasCurrencyMismatch ? null : readNumber(rawCard.fair_value_score);
  const rawFairValueLabel = hasCurrencyMismatch
    ? "Unavailable"
    : String(rawCard.fair_value_label || "Fair value unavailable");
  const rawFairValueLower = rawFairValueLabel.toLowerCase();
  // Reconcile Fair Value headline against the Valuation specialist's verdict so an
  // overvalued (REDUCE) or fairly-valued (HOLD) stock never displays green "Undervalued".
  const { fairValueLabel, fairValueScore } = useMemo(() => {
    if (hasCurrencyMismatch || rawFairValueLower.includes("unavailable")) {
      return { fairValueLabel: rawFairValueLabel, fairValueScore: rawFairValueScore };
    }
    if (
      valuationVoteRaw === "overvalued" ||
      valuationVoteRaw === "reduce" ||
      valuationVoteRaw === "sell" ||
      valuationVoteRaw === "bearish"
    ) {
      return {
        fairValueLabel: "Overvalued",
        fairValueScore:
          rawFairValueScore !== null ? Math.min(rawFairValueScore, 3.6) : rawFairValueScore,
      };
    }
    if (
      (valuationVoteRaw === "hold" ||
        valuationVoteRaw === "fair" ||
        valuationVoteRaw === "fairly_valued" ||
        valuationVoteRaw === "neutral") &&
      rawFairValueLower.includes("under")
    ) {
      return {
        fairValueLabel: "Fairly Valued",
        fairValueScore:
          rawFairValueScore !== null
            ? Math.max(4.2, Math.min(rawFairValueScore, 5.8))
            : rawFairValueScore,
      };
    }
    return { fairValueLabel: rawFairValueLabel, fairValueScore: rawFairValueScore };
  }, [hasCurrencyMismatch, rawFairValueLabel, rawFairValueLower, rawFairValueScore, valuationVoteRaw]);
  const fairValueGapPct = hasCurrencyMismatch ? null : readNumber(rawCard.fair_value_gap_pct);
  const analysisPrice = savedPrice !== null && savedPrice > 0 && quoteCurrency === targetCurrency ? savedPrice : null;
  const analysisPriceLabel = formatNativeCurrency(analysisPrice, quoteCurrency);
  const targetUpsidePct =
    priceTargets.mean !== null && analysisPrice !== null
      ? ((priceTargets.mean - analysisPrice) / analysisPrice) * 100
      : null;

  const shownGapPct = targetUpsidePct ?? fairValueGapPct;
  const fairValueGapLabel = shownGapPct === null
    ? null
    : (shownGapPct >= 0 ? "+" : "") + shownGapPct.toFixed(1) + "% vs "
      + (targetUpsidePct !== null ? "analyst target at analysis" : "fair value at analysis");
  const ownedHolding = resolveOwnedHoldingSnapshot(entry, userId, currentPrice);
  const ownsPosition = resolveOwnsPosition(entry, userId);
  const degradedAgents = readStringArray(rawCard.degraded_agents, 8);
  // Enforce strict consistency: if 2+ non-degraded specialists voted HOLD, never display a contradictory BUY/REDUCE badge.
  const reconciledDecision = useMemo(() => {
    const rawDecision = String(entry.decision || "hold").trim().toLowerCase();
    if (!entry.agent_votes || typeof entry.agent_votes !== "object") return rawDecision;
    const activeVotes = Object.entries(entry.agent_votes)
      .filter(([agent, vote]) => !degradedAgents.includes(agent) && typeof vote === "string" && vote.trim().length > 0)
      .map(([, vote]) => normalizeVoteDisplay(vote).label.toLowerCase());
    if (activeVotes.length >= 2) {
      const holdCount = activeVotes.filter((v) => v === "hold" || v === "neutral").length;
      if (holdCount > activeVotes.length / 2) return "hold";
    }
    return rawDecision;
  }, [degradedAgents, entry.agent_votes, entry.decision]);
  const decisionPresentation = toStockAnalysisDecisionLabel(reconciledDecision, ownsPosition, rawCard.degraded_agents);
  const llmSynthesis = !decisionPresentation.recommendationUnavailable && isRecord(rawCard.llm_synthesis)
    ? rawCard.llm_synthesis
    : {};

  const companyStrengthDetail = pickCleanDetail(
    [
      fundamentalInsight.summary,
      entryRecord.fundamental_summary,
      entry.final_statement,
    ],
    "Company fundamentals summary is being refreshed."
  );

  const sentimentCatalysts = readStringArray(sentimentInsight.key_catalysts, 3);
  const marketTrendFallback =
    sentimentCatalysts.length > 0
      ? `Key market signals: ${sentimentCatalysts.join(" · ")}.`
      : marketTrendLabel !== "Trend unavailable"
        ? `Market sentiment reads ${marketTrendLabel.toLowerCase()} across recent coverage.`
        : "Market trend context is being refreshed.";
  const marketTrendDetail = pickCleanDetail(
    [
      sentimentInsight.summary,
      entryRecord.sentiment_summary,
      rawCard.sentiment_summary,
    ],
    marketTrendFallback
  );

  const fairValueFallback =
    priceTargets.mean !== null && targetUpsidePct !== null
      ? `Analyst consensus target of ${formatNativeCurrency(priceTargets.mean, targetCurrency)} implies ${
          targetUpsidePct >= 0 ? "+" : ""
        }${targetUpsidePct.toFixed(1)}% from ${analysisPriceLabel} at analysis.`
      : fairValueGapLabel
        ? `Valuation assessment: ${fairValueLabel} (${fairValueGapLabel}).`
        : fairValueLabel.toLowerCase().includes("unavailable")
          ? "Wall Street analyst price targets are not available for this stock right now."
          : `Valuation assessment: ${fairValueLabel}.`;
  const fairValueDetail = hasCurrencyMismatch
    ? "The saved quote and analyst target use different currencies."
    : pickCleanDetail(
        [
          valuationInsight.summary,
          entryRecord.valuation_summary,
          rawCard.valuation_summary,
        ],
        fairValueFallback
      );

  const marketTrendLower = marketTrendLabel.toLowerCase();
  const marketTrendTone: "neutral" | "positive" | "warning" | "negative" =
    marketTrendLower.includes("bear") ||
    marketTrendLower.includes("negative") ||
    marketTrendLower.includes("down")
      ? "negative"
      : marketTrendLower.includes("bull") ||
          marketTrendLower.includes("positive") ||
          marketTrendLower.includes("up")
        ? "positive"
        : "neutral";

  const fairValueLower = fairValueLabel.toLowerCase();
  const fairValueTone: "neutral" | "positive" | "warning" | "negative" =
    fairValueLower.includes("under")
      ? "positive"
      : fairValueLower.includes("over")
        ? "negative"
        : "warning";

  const shortRecommendation = decisionPresentation.recommendationUnavailable
    ? ""
    : sanitizeInvestorProse(
        String(rawCard.short_recommendation || entry.final_statement || "Recommendation unavailable."),
      );
  const explicitThesis = decisionPresentation.recommendationUnavailable
    ? ""
    : pickCleanDetail([llmSynthesis.thesis], "");
  const normalizedThesisKey = explicitThesis.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const normalizedShortKey = shortRecommendation.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const thesisDuplicatesShort = Boolean(
    normalizedThesisKey &&
      normalizedShortKey &&
      (normalizedShortKey === normalizedThesisKey ||
        normalizedThesisKey.includes(normalizedShortKey) ||
        normalizedShortKey.includes(normalizedThesisKey)),
  );
  const distinctThesisText = thesisDuplicatesShort ? "" : explicitThesis;
  const synthesisDrivers = readStringArray(llmSynthesis.key_drivers, 4);
  const bullCaseText =
    typeof fundamentalInsight.bull_case === "string"
      ? sanitizeInvestorProse(fundamentalInsight.bull_case)
      : "";
  const keyDrivers =
    synthesisDrivers.length > 0
      ? synthesisDrivers
      : bullCaseText && !isCommitteeBoilerplate(bullCaseText)
        ? [bullCaseText]
        : [];

  const synthesisRisks = readStringArray(llmSynthesis.key_risks, 4);
  const bearCaseText =
    typeof fundamentalInsight.bear_case === "string"
      ? sanitizeInvestorProse(fundamentalInsight.bear_case)
      : "";
  const keyRisks =
    synthesisRisks.length > 0
      ? synthesisRisks
      : bearCaseText && !isCommitteeBoilerplate(bearCaseText)
        ? [bearCaseText]
        : [];

  const actionPlan = readStringArray(llmSynthesis.action_plan, 4);
  const watchlistTriggers = readStringArray(llmSynthesis.watchlist_triggers, 4);
  const horizonFit =
    typeof llmSynthesis.horizon_fit === "string" && llmSynthesis.horizon_fit.trim()
      ? sanitizeInvestorProse(llmSynthesis.horizon_fit)
      : null;

  const keyMetrics = resolveKeyMetrics(rawCard, quoteCurrency);

  const updatedAt = formatTimestamp(String(rawCard.analysis_updated_at || entry.timestamp || ""));

  const agentVotes =
    entry.agent_votes && typeof entry.agent_votes === "object"
      ? Object.entries(entry.agent_votes)
          .filter(([agent, vote]) => !degradedAgents.includes(agent) && typeof vote === "string" && vote.trim().length > 0)
          .map(([agent, vote]) => ({
            agent: formatAgentVoteLabel(agent),
            ...normalizeVoteDisplay(vote),
          }))
      : [];

  const verdictBadgeClass =
    decisionPresentation.tone === "positive"
      ? "bg-emerald-500/15 text-emerald-700 border-emerald-500/30 dark:text-emerald-300"
      : decisionPresentation.tone === "negative"
        ? "bg-rose-500/15 text-rose-700 border-rose-500/30 dark:text-rose-300"
        : "bg-amber-500/15 text-amber-800 border-amber-500/30 dark:text-amber-300";

  const VerdictIcon =
    decisionPresentation.tone === "positive"
      ? TrendingUp
      : decisionPresentation.tone === "negative"
        ? TrendingDown
        : Scale;

  const hasTargetRange =
    priceTargets.low !== null &&
    priceTargets.high !== null &&
    priceTargets.high > priceTargets.low;
  const targetMarkerPct =
    hasTargetRange && analysisPrice !== null
      ? Math.max(
          0,
          Math.min(
            100,
            ((analysisPrice - (priceTargets.low as number)) /
              ((priceTargets.high as number) - (priceTargets.low as number))) *
              100
          )
        )
      : null;

  const meanMarkerPct =
    hasTargetRange && priceTargets.mean !== null
      ? Math.max(
          0,
          Math.min(
            100,
            ((priceTargets.mean - (priceTargets.low as number)) /
              ((priceTargets.high as number) - (priceTargets.low as number))) *
              100
          )
        )
      : null;

  const confidencePct =
    typeof entry.confidence === "number" && Number.isFinite(entry.confidence) && entry.confidence > 0
      ? Math.round(entry.confidence * 100)
      : null;

  const companyStrengthDisplayLabel =
    companyStrength === null
      ? "Unavailable"
      : companyStrength >= 7.5
        ? `Strong business (${companyStrength.toFixed(1)}/10)`
        : companyStrength >= 5.5
          ? `Solid business (${companyStrength.toFixed(1)}/10)`
          : companyStrength >= 4.0
            ? `Mixed fundamentals (${companyStrength.toFixed(1)}/10)`
            : `Weak fundamentals (${companyStrength.toFixed(1)}/10)`;

  const marketTrendDisplayLabel =
    marketTrendLower.includes("unavailable")
      ? marketTrendLabel
      : marketTrendTone === "positive"
        ? "Positive momentum"
        : marketTrendTone === "negative"
          ? "Negative momentum"
          : "Steady / mixed mood";

  const fairValueHint =
    fairValueLower.includes("unavailable")
      ? undefined
      : fairValueTone === "positive"
        ? "Looks attractively priced"
        : fairValueTone === "negative"
          ? "Priced high vs fundamentals"
          : "In line with targets";

  const confidencePlainLabel =
    confidencePct === null
      ? null
      : confidencePct >= 75
        ? "Strong agreement"
        : confidencePct >= 55
          ? "Moderate agreement"
          : "Mixed signals · review carefully";

  return (
    <div
      className={cn(financeStyles.detail, "mx-auto w-full space-y-4 pt-1")}
      style={APP_MEASURE_STYLES.reading}
    >
      {!embedded ? (
        <div className="flex items-center justify-between gap-3">
          <Button type="button" variant="none" effect="fade" size="sm" onClick={onBack} disabled={!onBack}>
            <Icon icon={ArrowLeft} size="sm" className="mr-1" aria-hidden="true" />
            History
          </Button>
          <Button
            type="button"
            variant="none"
            effect="fade"
            size="sm"
            onClick={() => onReanalyze?.(entry.ticker)}
            disabled={!onReanalyze}
          >
            <Icon icon={RefreshCw} size="sm" className="mr-1" aria-hidden="true" />
            Re-analyze
          </Button>
        </div>
      ) : null}

      {showHeader ? (
        <div className="flex items-center gap-4 px-1">
          <div className="grid h-14 w-14 place-items-center rounded-full bg-black text-sm font-semibold text-white dark:bg-white dark:text-black">
            {entry.ticker.slice(0, 1)}
          </div>
          <div>
            <h2 className="ui-text-section-label">{entry.ticker} Insight</h2>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <span className="text-sm tabular-nums text-muted-foreground">{priceLabel}</span>
              {observedQuoteTime ? (
                <span className="text-xs text-muted-foreground">Quoted {observedQuoteTime}</span>
              ) : null}
              {sessionChangePct !== null ? (
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 text-xs font-semibold tabular-nums",
                    sessionChangePct >= 0
                      ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : "bg-rose-500/10 text-rose-600 dark:text-rose-400"
                  )}
                >
                  Session {sessionChangePct >= 0 ? "+" : ""}
                  {sessionChangePct.toFixed(2)}%
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">Session change unavailable</span>
              )}
              {fairValueGapLabel ? (
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 text-xs font-medium tabular-nums",
                    (shownGapPct ?? 0) >= 0
                      ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : "bg-rose-500/10 text-rose-600 dark:text-rose-400"
                  )}
                >
                  {fairValueGapLabel}
                </span>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* Executive Plain-English Verdict First */}
      <SurfaceCard className={compact ? "!bg-transparent shadow-none" : undefined}>
        <SurfaceCardContent className={compact ? "space-y-2 p-0" : "space-y-4 p-4"}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {compact ? null : <span className="text-sm font-semibold text-foreground">Plain-English Verdict</span>}
            <div className="flex flex-wrap items-center gap-2">
              {!decisionPresentation.recommendationUnavailable && confidencePct !== null ? (
                <span
                  className="inline-flex items-center gap-1.5 text-xs font-medium tabular-nums text-muted-foreground"
                  title={`${confidencePct}/100 research agreement across fundamentals, sentiment, and valuation, not a probability of gain`}
                >
                  <span>{confidencePct}% confidence</span>
                  {confidencePlainLabel ? (
                    <span
                      data-testid="confidence-plain-meaning"
                      className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground/80"
                    >
                      {confidencePlainLabel}
                    </span>
                  ) : null}
                </span>
              ) : null}
              <span className="text-xs font-medium text-muted-foreground">Analysis price as of {updatedAt}</span>
            </div>
          </div>
          {!compact && !decisionPresentation.recommendationUnavailable && confidencePct !== null ? (
            <p className="text-[11px] leading-relaxed text-muted-foreground" data-testid="confidence-scale-explainer">
              {confidencePct}/100 research agreement across fundamentals, sentiment, and valuation, not a probability of gain.
            </p>
          ) : null}

          {!compact &&
          ownedHolding &&
          ownedHolding.price !== null &&
          currentPrice !== null &&
          ownedHolding.price > 0 &&
          Math.abs(currentPrice - ownedHolding.price) / ownedHolding.price >= 0.015 ? (
            <p
              data-testid="analysis-price-reconciliation"
              className="rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
            >
              <span className="font-semibold text-foreground">Price comparison: </span>
              This analysis uses the latest market price of{" "}
              <strong className="text-foreground">{priceLabel}</strong> ({observedQuoteTime || updatedAt}),
              while your saved statement values {entry.ticker} at{" "}
              <strong className="text-foreground">{formatNativeCurrency(ownedHolding.price, quoteCurrency)}</strong>
              {ownedHolding.statementDate ? ` (as of ${ownedHolding.statementDate})` : ""}.
            </p>
          ) : null}

          {rawCard.analysis_degraded ? (
            <p role="status" className="text-xs text-amber-700 dark:text-amber-300">
              Limited analysis
              {Array.isArray(rawCard.degraded_agents) && rawCard.degraded_agents.length
                ? ` · ${rawCard.degraded_agents.join(", ")}`
                : ""}
            </p>
          ) : null}

          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <p className="text-xs font-medium text-muted-foreground">What to do</p>
                {compact ? null : (
                  <p className="text-sm font-medium text-foreground">{decisionPresentation.guidance}</p>
                )}
              </div>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-bold tracking-wide",
                  verdictBadgeClass
                )}
              >
                <Icon icon={VerdictIcon} size="xs" aria-hidden="true" />
                {decisionPresentation.label}
              </span>
            </div>

            {!compact && distinctThesisText ? (
              <div className="rounded-xl border border-border/70 bg-muted/40 px-3.5 py-2.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Why, in plain words
                </p>
                <p className="mt-1 text-sm leading-relaxed text-foreground">
                  {distinctThesisText}
                </p>
              </div>
            ) : null}
          </div>

          {!compact && agentVotes.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5" aria-label="Analysis checks">
              {agentVotes.map((item) => (
                <span
                  key={item.agent}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-background px-2.5 py-0.5 text-[11px] font-medium text-foreground"
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      item.tone === "positive" && "bg-emerald-500",
                      item.tone === "negative" && "bg-rose-500",
                      item.tone === "neutral" && "bg-amber-500"
                    )}
                    aria-hidden="true"
                  />
                  <span className="text-muted-foreground">{item.agent}:</span>
                  <span>{item.label}</span>
                </span>
              ))}
            </div>
          ) : null}

          <div className="space-y-3 border-t border-border/60 pt-3">
            <ScoreBar
              label="Company Strength"
              value={companyStrength}
              valueLabel={companyStrengthDisplayLabel}
              tone={
                companyStrength === null
                  ? "neutral"
                  : companyStrength >= 7.5
                    ? "positive"
                    : companyStrength >= 5.0
                      ? "warning"
                      : "negative"
              }
              description={compact ? undefined : companyStrengthDetail}
            />
            <ScoreBar
              label="Market Trend"
              value={marketTrendScore}
              valueLabel={marketTrendDisplayLabel}
              tone={marketTrendTone}
              description={compact ? undefined : marketTrendDetail}
            />
            <ScoreBar
              label="Fair Value"
              value={fairValueScore}
              valueLabel={fairValueLabel}
              valueHint={fairValueHint}
              tone={fairValueTone}
              description={compact ? undefined : fairValueDetail}
            />
          </div>

          {!compact && keyMetrics.length > 0 ? (
            <div className="border-t border-border pt-3">
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                Financial metrics
              </p>
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                {keyMetrics.map((metric) => (
                  <div
                    key={metric.label}
                    className="rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5"
                  >
                    <p className="text-[11px] font-medium text-muted-foreground">{metric.label}</p>
                    <p className="mt-0.5 text-xs font-semibold tabular-nums text-foreground">
                      {metric.value}
                    </p>
                    <p className="mt-0.5 text-[10px] leading-snug text-muted-foreground">
                      {metric.helper}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {!compact && !embedded && onOpenDebate ? (
            <details className="rounded-xl border border-border/60 bg-background/60 px-3.5 py-2">
              <summary className="cursor-pointer select-none text-xs font-semibold text-muted-foreground hover:text-foreground">
                Detailed research notes
              </summary>
              <div className="pt-2">
                <Button type="button" variant="none" effect="fade" size="sm" onClick={onOpenDebate}>
                  <Icon icon={Scale} size="sm" className="mr-1" aria-hidden="true" />
                  Open Detailed Research Notes
                </Button>
              </div>
            </details>
          ) : null}
        </SurfaceCardContent>
      </SurfaceCard>

      {/* Wall Street Analyst Price Target Range (only when real targets exist) */}
      {!compact && (priceTargets.mean !== null || priceTargets.low !== null || priceTargets.high !== null) ? (
        <SurfaceCard>
          <SurfaceCardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Icon icon={Target} size="sm" className="text-muted-foreground" aria-hidden="true" />
                <span className="text-sm font-semibold text-foreground">Analyst Price Targets</span>
              </div>
              <div className="flex items-center gap-2">
                {priceTargets.mean !== null ? (
                  <span className="text-sm font-semibold tabular-nums text-foreground">
                    {priceTargets.basis ?? "Target"} {formatNativeCurrency(priceTargets.mean, targetCurrency)}
                  </span>
                ) : null}
                {targetUpsidePct !== null ? (
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums",
                      targetUpsidePct >= 0
                        ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                        : "bg-rose-500/12 text-rose-700 dark:text-rose-300"
                    )}
                  >
                    {targetUpsidePct >= 0 ? "+" : ""}
                    {targetUpsidePct.toFixed(1)}%
                  </span>
                ) : null}
              </div>
            </div>

            {hasTargetRange ? (
              <div className="space-y-2 pt-1">
                <div className="relative h-2.5 w-full rounded-full bg-muted">
                  <div className="absolute inset-y-0 left-0 right-0 rounded-full bg-gradient-to-r from-rose-500/35 via-amber-500/35 to-emerald-500/35" />
                  {meanMarkerPct !== null ? (
                    <div
                      className="absolute top-1/2 h-3.5 w-0.5 -translate-x-1/2 -translate-y-1/2 bg-foreground/70"
                      style={{ left: `${meanMarkerPct}%` }}
                      title={`${priceTargets.basis ?? "Consensus"} target ${formatNativeCurrency(priceTargets.mean, targetCurrency)}`}
                    />
                  ) : null}
                  {targetMarkerPct !== null ? (
                    <div
                      className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background bg-blue-600 shadow-sm"
                      style={{ left: `${targetMarkerPct}%` }}
                      title={`Price at analysis ${analysisPriceLabel}`}
                    />
                  ) : null}
                </div>
                <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
                  <span>Low {formatNativeCurrency(priceTargets.low, targetCurrency)}</span>
                  {analysisPrice !== null ? (
                    <span className="font-medium text-foreground">At analysis {analysisPriceLabel}</span>
                  ) : null}
                  <span>High {formatNativeCurrency(priceTargets.high, targetCurrency)}</span>
                </div>
              </div>
            ) : priceTargets.low !== null || priceTargets.high !== null ? (
              <div className="flex gap-4 text-xs tabular-nums text-muted-foreground">
                {priceTargets.low !== null ? <span>Low {formatNativeCurrency(priceTargets.low, targetCurrency)}</span> : null}
                {priceTargets.high !== null ? <span>High {formatNativeCurrency(priceTargets.high, targetCurrency)}</span> : null}
              </div>
            ) : null}

            {priceTargets.mean !== null && targetUpsidePct !== null ? (
              <p className="text-xs leading-relaxed text-foreground/90">
                Average Wall Street target (
                <strong>{formatNativeCurrency(priceTargets.mean, targetCurrency)}</strong>) is{" "}
                <strong>{Math.abs(targetUpsidePct).toFixed(1)}%</strong>{" "}
                {targetUpsidePct >= 0 ? "above" : "below"} the analysis price ({analysisPriceLabel}).
              </p>
            ) : null}
            {priceTargets.source || priceTargets.retrievedAt ? (
              <p className="text-[11px] text-muted-foreground">
                {[priceTargets.source, priceTargets.retrievedAt ? "Retrieved " + formatTimestamp(priceTargets.retrievedAt) : null].filter(Boolean).join(" · ")}
              </p>
            ) : null}
            {priceTargets.analystCount ? (
              <p className="text-[11px] text-muted-foreground">
                Consensus across {priceTargets.analystCount} Wall Street{" "}
                {priceTargets.analystCount === 1 ? "analyst" : "analysts"}.
              </p>
            ) : null}
          </SurfaceCardContent>
        </SurfaceCard>
      ) : null}

      {/* Observed Valuation metrics moved into collapsible details above so plain English stays first. */}

      {/* Bull Case vs Bear Case */}
      {!compact && (keyDrivers.length > 0 || keyRisks.length > 0) ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {keyDrivers.length > 0 ? (
            <SurfaceCard>
              <SurfaceCardContent className="space-y-2.5 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
                    <Icon icon={TrendingUp} size="xs" aria-hidden="true" />
                    <p className="text-xs font-semibold uppercase tracking-wide">Bull Case</p>
                  </div>
                  <span className="text-[11px] text-muted-foreground">Why it could grow</span>
                </div>
                <ul className="space-y-1.5 text-xs leading-relaxed text-muted-foreground">
                  {keyDrivers.map((item, idx) => (
                    <li key={`bull-${idx}`} className="flex items-start gap-2">
                      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </SurfaceCardContent>
            </SurfaceCard>
          ) : null}
          {keyRisks.length > 0 ? (
            <SurfaceCard>
              <SurfaceCardContent className="space-y-2.5 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-rose-700 dark:text-rose-400">
                    <Icon icon={AlertTriangle} size="xs" aria-hidden="true" />
                    <p className="text-xs font-semibold uppercase tracking-wide">Key Risks</p>
                  </div>
                  <span className="text-[11px] text-muted-foreground">What could hurt returns</span>
                </div>
                <ul className="space-y-1.5 text-xs leading-relaxed text-muted-foreground">
                  {keyRisks.map((item, idx) => (
                    <li key={`bear-${idx}`} className="flex items-start gap-2">
                      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </SurfaceCardContent>
            </SurfaceCard>
          ) : null}
        </div>
      ) : null}

      {/* Action Plan, Triggers & Rationale */}
      {!compact && (shortRecommendation || actionPlan.length > 0 || watchlistTriggers.length > 0 || horizonFit) ? (
        <SurfaceCard>
          <SurfaceCardContent className="space-y-4 p-4">
            {shortRecommendation ? (
              <div className="space-y-1.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  What to consider
                </p>
                <p className="text-sm font-medium leading-relaxed text-foreground">
                  {shortRecommendation}
                </p>
              </div>
            ) : null}

            {actionPlan.length > 0 ? (
              <div className="space-y-2 border-t border-border pt-3">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Recommended Action Plan
                </p>
                <ol className="space-y-1.5 text-xs leading-relaxed text-foreground">
                  {actionPlan.map((step, idx) => (
                    <li key={`action-${idx}`} className="flex items-start gap-2">
                      <Icon
                        icon={CheckCircle2}
                        size="xs"
                        className="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                        aria-hidden="true"
                      />
                      <span>{step}</span>
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}

            {watchlistTriggers.length > 0 ? (
              <div className="space-y-2 border-t border-border pt-3">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  What Would Change This Call
                </p>
                <ul className="space-y-1 text-xs leading-relaxed text-muted-foreground">
                  {watchlistTriggers.map((trigger, idx) => (
                    <li key={`trigger-${idx}`} className="flex items-start gap-2">
                      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                      <span>{trigger}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {horizonFit ? (
              <p className="border-t border-border pt-3 text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">Horizon fit:</span> {horizonFit}
              </p>
            ) : null}
          </SurfaceCardContent>
        </SurfaceCard>
      ) : null}

      {/* Proactive AI + Human Advisor Loop directly after analysis */}
      {!compact ? (
        <SurfaceCard data-testid="analysis-proactive-advisor-card">
          <SurfaceCardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-1.5 text-foreground">
                  <Icon icon={ShieldCheck} size="xs" className="text-primary" aria-hidden="true" />
                  <p className="text-xs font-semibold uppercase tracking-wide">
                    Want a human advisor to review {entry.ticker}?
                  </p>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  <strong className="text-foreground">Why now: </strong>
                  {ownedHolding && ownedHolding.gainLossPct !== null && ownedHolding.gainLossPct <= -5
                    ? `Your ${entry.ticker} holding is down ${Math.abs(ownedHolding.gainLossPct).toFixed(1)}% and may affect your risk budget.`
                    : ownedHolding && ownedHolding.gainLossPct !== null && ownedHolding.gainLossPct >= 100
                      ? `Your ${entry.ticker} holding has large unrealized gains (+${ownedHolding.gainLossPct.toFixed(0)}%), where tax-aware sizing matters.`
                      : `A registered advisor can sanity-check position sizing, tax impact, and alternatives alongside this ${decisionPresentation.label} view.`}
                </p>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  <strong className="text-foreground">What gets shared: </strong>
                  Nothing is shared until you choose an advisor, review their credentials and fee disclosure, and explicitly approve a review request.
                </p>
              </div>
              <Button size="sm" asChild>
                <Link href={`${ROUTES.KAI_PORTFOLIO_ANALYSIS}?focus=advisors&ticker=${encodeURIComponent(entry.ticker)}`}>
                  Find matching advisor
                  <Icon icon={ArrowRight} size="xs" className="ml-1.5" aria-hidden="true" />
                </Link>
              </Button>
            </div>
          </SurfaceCardContent>
        </SurfaceCard>
      ) : null}

      {!compact && isPublicOnlyResearch ? (
        <SurfaceCard accent="emerald" data-testid="analysis-public-only-upsell">
          <SurfaceCardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                Public research view
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                This report covers public fundamentals, valuation, and market sentiment. Connect your portfolio to add personalized position-sizing and concentration guidance.
              </p>
            </div>
            <Button size="sm" asChild>
              <Link href={ROUTES.KAI_IMPORT}>
                Connect portfolio
                <Icon icon={ArrowRight} size="xs" className="ml-1.5" aria-hidden="true" />
              </Link>
            </Button>
          </SurfaceCardContent>
        </SurfaceCard>
      ) : null}
    </div>
  );
}
