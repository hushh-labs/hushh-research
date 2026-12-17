import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { resolveEquitySector } from "@/lib/finance/sector-classification";
import type { HoldingMobileCardViewModel } from "@/components/finance/holdings/holding-mobile-card";

export type HoldingVerdictAction = "BUY" | "HOLD" | "REDUCE" | "UNAVAILABLE";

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
 * Instant, deterministic plain-English holding guidance grounded in the live
 * market price whenever available (falling back to the saved statement price
 * only when no live market quote is present). Always uses plain verdict words
 * (Buy / Hold / Sell) and company-specific context.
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

  // If the user already ran a full AI analysis for this symbol, respect its verdict badge.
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
          ? `Sell or trim ${symbol} to protect your portfolio`
          : `Hold your ${symbol} shares for now`;
    reason =
      savedDecision?.summary?.trim() ||
      (pct !== null && pct < -10
        ? `${displayName}${sectorNote} trades ${priceContext}, down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""} at ${weight.toFixed(1)}% of your portfolio.`
        : `${displayName}${sectorNote} trades ${priceContext} and represents ${weight.toFixed(1)}% of your portfolio.`);
    whatToWatch =
      action === "REDUCE"
        ? `Watch whether ${symbol} recovers above your average cost or whether selling part of it reduces single-holding risk.`
        : `Watch ${symbol}'s next earnings update and keep it sized comfortably within your risk plan.`;
  } else if (pct !== null && pct <= -25) {
    action = isEtf ? "HOLD" : "REDUCE";
    headline = isEtf
      ? `Hold ${symbol} through market swings`
      : `Sell or trim part of ${symbol} to limit downside`;
    reason = isEtf
      ? `${displayName}${sectorNote} is a diversified fund trading ${priceContext}, down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""} at ${weight.toFixed(1)}% weight.`
      : `${displayName}${sectorNote} trades ${priceContext}, putting your position down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""} at ${weight.toFixed(1)}% of your portfolio.`;
    whatToWatch = isEtf
      ? "Check whether your overall stock-to-cash mix still matches how soon you need this money."
      : `Set a clear floor price for ${symbol} and evaluate whether trimming or tax-loss harvesting improves your risk balance.`;
  } else if (pct !== null && pct <= -8) {
    action = weight >= 15 && !isEtf ? "REDUCE" : "HOLD";
    headline =
      action === "REDUCE"
        ? `Sell part of ${symbol} to lower concentration risk`
        : `Hold ${symbol} while reviewing its fundamentals`;
    reason =
      action === "REDUCE"
        ? `${displayName}${sectorNote} trades ${priceContext}, down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""} while still carrying ${weight.toFixed(1)}% of your portfolio.`
        : `${displayName}${sectorNote} trades ${priceContext}, down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""} at ${weight.toFixed(1)}% of your portfolio.`;
    whatToWatch =
      action === "REDUCE"
        ? `Trim ${symbol} toward a 10% to 15% single-stock cap so one drawdown does not dominate your portfolio.`
        : `Review ${symbol}'s next earnings report before adding more; reassess if losses deepen past 25%.`;
  } else if (weight >= 20 && !isEtf) {
    action = "REDUCE";
    headline = `Sell part of ${symbol} to lock in gains and spread risk`;
    reason = `${displayName}${sectorNote} trades ${priceContext} and makes up ${weight.toFixed(1)}% of your portfolio${pct !== null && pct > 0 ? ` (up +${pct.toFixed(1)}%${absGainText ? `, +${absGainText}` : ""})` : ""}. Having over a fifth of your portfolio in one stock concentrates company risk.`;
    whatToWatch = `Consider selling a slice of ${symbol} so no single stock exceeds 10% to 15% of your total portfolio.`;
  } else if (pct !== null && pct >= 15) {
    action = "HOLD";
    headline = isEtf
      ? `Hold ${symbol} as a core portfolio anchor`
      : `Hold ${symbol} winner; add only on pullbacks`;
    reason = `${displayName}${sectorNote} trades ${priceContext}, putting your position up +${pct.toFixed(1)}%${absGainText ? ` (+${absGainText})` : ""} at ${weight.toFixed(1)}% of your portfolio.`;
    whatToWatch = isEtf
      ? `Stay consistent with your long-term plan and rebalance once or twice a year.`
      : `Watch if ${symbol} grows above 15% of your portfolio, which would be a natural point to take partial profits.`;
  } else {
    action = "HOLD";
    headline = isEtf
      ? `Hold ${symbol} for steady diversification`
      : `Hold ${symbol} while tracking its next update`;
    reason = `${displayName}${sectorNote} trades ${priceContext} (${pct !== null ? `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%` : "near cost"}) at ${weight.toFixed(1)}% of your portfolio.`;
    whatToWatch = isEtf
      ? `Check once or twice a year that your overall mix matches your timeline.`
      : `Run full AI analysis below if you are deciding whether to add more ${symbol} or reallocate.`;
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
    label: action === "BUY" ? "BUY" : action === "REDUCE" ? "SELL" : "HOLD",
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
