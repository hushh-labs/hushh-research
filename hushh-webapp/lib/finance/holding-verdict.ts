import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { resolveEquitySector } from "@/lib/finance/sector-classification";
import type { HoldingMobileCardViewModel } from "@/components/finance/holdings/holding-mobile-card";

/** UNANALYZED: no saved analysis exists, so the screen states facts and never recommends. */
export type HoldingVerdictAction = "BUY" | "HOLD" | "REDUCE" | "UNANALYZED" | "UNAVAILABLE";

export interface HoldingLiveMarketQuote {
  price: number;
  date?: string | null;
  isLive?: boolean;
}

export interface HoldingPlainVerdict {
  action: HoldingVerdictAction;
  label: string;
  tone: "positive" | "neutral" | "negative";
  headline: string;
  reason: string;
  whatToWatch: string;
  isEtf: boolean;
  needsAdvisorReview: boolean;
  advisorPrompt: string;
  usingLivePrice: boolean;
  liveMarketValue: number | null;
  liveGainLossValue: number | null;
  liveGainLossPct: number | null;
}

const KNOWN_BROAD_ETFS = new Set([
  "SPY",
  "VOO",
  "VTI",
  "IVV",
  "QQQ",
  "QQQM",
  "DIA",
  "IWM",
  "SCHD",
  "SCHB",
  "ITOT",
  "VT",
  "VXUS",
  "VEA",
  "VWO",
  "VUG",
  "VTV",
  "BND",
  "AGG",
  "TLT",
  "SGOV",
  "GLD",
  "VNQ",
  "NIFTYBEES",
]);

function looksLikeEtf(holding: Pick<HoldingMobileCardViewModel, "symbol" | "name" | "sector">): boolean {
  const sym = String(holding.symbol || "").trim().toUpperCase().replace(/\.(NS|BO)$/i, "");
  if (KNOWN_BROAD_ETFS.has(sym)) return true;
  const text = `${holding.name || ""} ${holding.sector || ""}`.toLowerCase();
  return /\b(etf|index fund|spdr|vanguard|ishares|invesco qqq|s&p 500|total stock market)\b/.test(text);
}

/**
 * Plain-English holding summary grounded in the live market price whenever
 * available (falling back to the saved statement price only when no live
 * market quote is present). Buy, hold or sell wording comes only from the
 * owner's saved stock analysis for this symbol, so the holding screen agrees
 * with Stocks. Without one, it states the position and the next step (#10926).
 */
export function buildHoldingPlainVerdict(
  holding: HoldingMobileCardViewModel,
  savedDecision?: {
    decision?: string | null;
    summary?: string | null;
  } | null,
  liveMarket?: HoldingLiveMarketQuote | null,
): HoldingPlainVerdict {
  const symbol = String(holding.symbol || "").trim().toUpperCase() || "this holding";
  const displayName = holding.name && holding.name.toUpperCase() !== symbol ? holding.name : symbol;
  const currency = holding.currency || "USD";
  const canonicalSector =
    resolveEquitySector({
      symbol: holding.symbol,
      name: holding.name,
      holdingSector: holding.sector,
    }) || holding.sector || null;
  const isEtf = looksLikeEtf(holding);

  const hasValidLive = Boolean(
    liveMarket &&
      typeof liveMarket.price === "number" &&
      Number.isFinite(liveMarket.price) &&
      liveMarket.price > 0 &&
      typeof holding.shares === "number" &&
      Number.isFinite(holding.shares) &&
      holding.shares > 0,
  );

  const effectivePrice = hasValidLive ? liveMarket!.price : holding.currentPrice;
  const effectiveMarketValue = hasValidLive
    ? holding.shares * liveMarket!.price
    : holding.marketValue;
  const effectiveCostBasis =
    typeof holding.costBasis === "number" && Number.isFinite(holding.costBasis) && holding.costBasis > 0
      ? holding.costBasis
      : typeof holding.averagePrice === "number" &&
          Number.isFinite(holding.averagePrice) &&
          holding.averagePrice > 0 &&
          holding.shares > 0
        ? holding.averagePrice * holding.shares
        : null;

  const liveGainLossValue =
    hasValidLive && effectiveCostBasis !== null && effectiveMarketValue !== null
      ? effectiveMarketValue - effectiveCostBasis
      : null;
  const liveGainLossPct =
    hasValidLive &&
    liveGainLossValue !== null &&
    effectiveCostBasis !== null &&
    effectiveCostBasis > 0
      ? (liveGainLossValue / effectiveCostBasis) * 100
      : null;

  const pct =
    hasValidLive && liveGainLossPct !== null
      ? liveGainLossPct
      : typeof holding.gainLossPct === "number" && Number.isFinite(holding.gainLossPct)
        ? holding.gainLossPct
        : null;
  const gain =
    hasValidLive && liveGainLossValue !== null
      ? liveGainLossValue
      : typeof holding.gainLossValue === "number" && Number.isFinite(holding.gainLossValue)
        ? holding.gainLossValue
        : null;
  const weight = holding.portfolioWeightPct;

  if (effectivePrice === null || effectiveMarketValue === null || weight === null || !Number.isFinite(weight)) {
    return {
      action: "UNAVAILABLE",
      label: "Incomplete",
      tone: "neutral",
      headline: `More information needed for ${symbol}`,
      reason: effectivePrice === null
        ? `${displayName} has no current or saved price available.`
        : `${displayName}'s total value or share of your portfolio is unavailable.`,
      whatToWatch: "Check the price and total in your source statement before reviewing this holding.",
      isEtf,
      needsAdvisorReview: false,
      advisorPrompt: "",
      usingLivePrice: hasValidLive,
      liveMarketValue: hasValidLive ? effectiveMarketValue : null,
      liveGainLossValue,
      liveGainLossPct,
    };
  }

  const absLossText = gain !== null && gain < 0 ? formatSavedPortfolioMoney(Math.abs(gain), currency) : null;
  const absGainText = gain !== null && gain > 0 ? formatSavedPortfolioMoney(gain, currency) : null;
  const livePriceText = formatSavedPortfolioMoney(effectivePrice, currency);
  const avgPriceText =
    typeof holding.averagePrice === "number" && Number.isFinite(holding.averagePrice) && holding.averagePrice > 0
      ? formatSavedPortfolioMoney(holding.averagePrice, currency)
      : null;
  const sectorNote = canonicalSector ? ` (${canonicalSector})` : "";
  const priceContext = avgPriceText
    ? `${hasValidLive ? "live at" : "at"} ${livePriceText} vs your ${avgPriceText} average cost`
    : `${hasValidLive ? "live at" : "at"} ${livePriceText}`;

  // A verdict exists only when the owner ran the full analysis for this symbol.
  const cachedActionRaw = String(savedDecision?.decision || "").trim().toLowerCase();
  let action: HoldingVerdictAction;
  let headline: string;
  let reason: string;
  let whatToWatch: string;

  if (cachedActionRaw === "buy" || cachedActionRaw === "hold" || cachedActionRaw === "reduce" || cachedActionRaw === "sell") {
    action = cachedActionRaw === "buy" ? "BUY" : cachedActionRaw === "hold" ? "HOLD" : "REDUCE";
    headline =
      action === "BUY"
        ? `Buy or add selectively to ${symbol}`
        : action === "REDUCE"
          ? `Sell ${symbol} to protect your portfolio`
          : `Hold your ${symbol} shares for now`;
    const rawSavedSummary = (savedDecision?.summary?.trim() || "")
      .replace(/\bhigh[- ]conviction\b/gi, "strong")
      .replace(/\bconviction\b/gi, "confidence")
      .replace(/\bcommittee\s+debate\b/gi, "full analysis")
      .replace(/\bthe\s+committee\b/gi, "this analysis")
      .replace(/\bspecialist\s+desks?\b/gi, "review")
      .replace(/\bstaged\s+(?:adds?|buys?|tranches?)\b/gi, "buying gradually")
      .replace(/\btrimming\b/gi, "selling part of")
      .replace(/\bReduce\s+your\b/g, "Sell part or all of your")
      .replace(/\s{2,}/g, " ")
      .trim();
    const summaryMentionsStaleLoss =
      hasValidLive &&
      pct !== null &&
      pct > 0 &&
      /\b(down\s+\d|below\s+your\s+average\s+cost|underwater|at\s+a\s+loss)\b/i.test(rawSavedSummary);
    const liveReconciliationPrefix =
      summaryMentionsStaleLoss
        ? `At today's live price (${livePriceText}), your ${symbol} position is up +${pct.toFixed(1)}%${absGainText ? ` (+${absGainText})` : ""}${avgPriceText ? ` vs your ${avgPriceText} average cost` : ""}. `
        : "";
    const combinedReason = rawSavedSummary
      ? `${liveReconciliationPrefix}${rawSavedSummary}`
      : "";
    const cappedReason = (() => {
      if (!combinedReason) return "";
      if (combinedReason.length <= 240) return combinedReason;
      const sentences = combinedReason.match(/[^.!?]+[.!?]+/g) ?? [combinedReason];
      let out = "";
      for (const sentence of sentences) {
        const next = `${out} ${sentence.trim()}`.trim();
        if (next.length > 240 && out.length > 0) break;
        out = next;
      }
      return out.length > 240 ? `${out.slice(0, 237).trimEnd()}...` : out;
    })();
    reason = cappedReason
      ? cappedReason
      : pct !== null && pct < -10
        ? `${displayName}${sectorNote} trades ${priceContext}, down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""} at ${weight.toFixed(1)}% of your portfolio.`
        : pct !== null && pct > 0
          ? `${displayName}${sectorNote} trades ${priceContext}, up +${pct.toFixed(1)}%${absGainText ? ` (+${absGainText})` : ""} at ${weight.toFixed(1)}% of your portfolio.`
          : `${displayName}${sectorNote} trades ${priceContext} and represents ${weight.toFixed(1)}% of your portfolio.`;
    whatToWatch =
      action === "REDUCE"
        ? pct !== null && pct < 0
          ? `Watch whether ${symbol} recovers above your average cost or whether selling reduces single-holding risk.`
          : `Your ${symbol} shares are currently above your average cost${pct !== null ? ` (+${pct.toFixed(1)}%)` : ""}; decide whether locking in gains fits your risk plan.`
        : `Watch ${symbol}'s next earnings update and keep it sized comfortably within your risk plan.`;
  } else {
    // No saved analysis: fixed loss or weight thresholds are not a recommendation.
    action = "UNANALYZED";
    headline = `Your ${symbol} position`;
    const change = pct === null
      ? "Its cost is not on record"
      : pct < 0
        ? `Your position is down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""}`
        : `Your position is up ${pct.toFixed(1)}%${absGainText ? ` (+${absGainText})` : ""}`;
    reason = `${displayName}${sectorNote} trades ${priceContext} and makes up ${weight.toFixed(1)}% of your portfolio. ${change}.`;
    whatToWatch = `Run the full analysis for a recommendation on ${symbol}.`;
  }

  const isLosing = (pct !== null && pct <= -5) || (gain !== null && gain <= -500);
  const isConcentrated = !isEtf && weight >= 15;
  const needsAdvisorReview = isLosing || isConcentrated;

  const advisorPrompt = isLosing
    ? `${symbol} is down ${pct !== null ? `${Math.abs(pct).toFixed(1)}%` : ""}${absLossText ? ` (-${absLossText})` : ""}${hasValidLive ? " at live market prices" : ""}. Want a registered human advisor to review ${symbol} with you?`
    : isConcentrated
      ? `${symbol} makes up ${weight.toFixed(1)}% of your portfolio. Want a registered human advisor to help you rebalance safely?`
      : `Want a registered human advisor to review ${symbol} alongside your full portfolio?`;

  return {
    action,
    label: action === "BUY" ? "BUY" : action === "REDUCE" ? "SELL" : action === "HOLD" ? "HOLD" : "No analysis yet",
    tone: action === "BUY" ? "positive" : action === "REDUCE" ? "negative" : "neutral",
    headline,
    reason,
    whatToWatch,
    isEtf,
    needsAdvisorReview,
    advisorPrompt,
    usingLivePrice: hasValidLive,
    liveMarketValue: hasValidLive ? effectiveMarketValue : null,
    liveGainLossValue,
    liveGainLossPct,
  };
}
