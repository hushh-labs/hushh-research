import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import type { HoldingMobileCardViewModel } from "@/components/finance/holdings/holding-mobile-card";

export type HoldingVerdictAction = "BUY" | "HOLD" | "REDUCE" | "UNAVAILABLE";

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
 * Instant, deterministic plain-English holding guidance grounded strictly in
 * the user's saved position data (unrealized gain/loss, portfolio weight, and
 * whether the security is a broad ETF vs single stock). Gives the user an
 * immediate clear answer on the holding screen before running full AI debate.
 */
export function buildHoldingPlainVerdict(
  holding: HoldingMobileCardViewModel,
  savedDecision?: {
    decision?: string | null;
    summary?: string | null;
  } | null,
): HoldingPlainVerdict {
  const symbol = String(holding.symbol || "").trim().toUpperCase() || "this holding";
  const displayName = holding.name && holding.name.toUpperCase() !== symbol ? holding.name : symbol;
  const currency = holding.currency || "USD";
  const pct = typeof holding.gainLossPct === "number" && Number.isFinite(holding.gainLossPct)
    ? holding.gainLossPct
    : null;
  const gain = typeof holding.gainLossValue === "number" && Number.isFinite(holding.gainLossValue)
    ? holding.gainLossValue
    : null;
  const weight = holding.portfolioWeightPct;
  const isEtf = looksLikeEtf(holding);

  if (holding.currentPrice === null || holding.marketValue === null || weight === null || !Number.isFinite(weight)) {
    return {
      action: "UNAVAILABLE",
      label: "Incomplete",
      tone: "neutral",
      headline: `More information needed for ${symbol}`,
      reason: holding.currentPrice === null
        ? "The saved holding has no price."
        : "The holding’s value or its share of the portfolio is unavailable.",
      whatToWatch: "Check the price and total in your source statement before reviewing this holding.",
      isEtf,
      needsAdvisorReview: false,
      advisorPrompt: "",
    };
  }

  const absLossText = gain !== null && gain < 0 ? formatSavedPortfolioMoney(Math.abs(gain), currency) : null;
  const absGainText = gain !== null && gain > 0 ? formatSavedPortfolioMoney(gain, currency) : null;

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
        ? `Keep holding or add carefully to ${symbol}`
        : action === "REDUCE"
          ? `Consider trimming ${symbol} to protect your portfolio`
          : `Hold your ${symbol} shares for now`;
    reason =
      savedDecision?.summary?.trim() ||
      (pct !== null && pct < -10
        ? `Your position is down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (${absLossText})` : ""}, representing ${weight.toFixed(1)}% of your portfolio.`
        : `This position makes up ${weight.toFixed(1)}% of your portfolio.`);
    whatToWatch =
      action === "REDUCE"
        ? `Watch whether ${symbol} recovers above your average cost or whether trimming reduces single-holding risk.`
        : `Watch the next earnings update and keep ${symbol} sized comfortably within your overall risk plan.`;
  } else if (pct !== null && pct <= -25) {
    // Deep drawdown (e.g., Tesla down -63.64%)
    action = isEtf ? "HOLD" : "REDUCE";
    headline = isEtf
      ? `Hold ${symbol} through market swings`
      : `Review and consider trimming ${symbol}`;
    reason = isEtf
      ? `${displayName} is a diversified fund currently down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""}. Broad funds typically recover over long horizons, so avoid panic selling unless you need cash soon.`
      : `You are down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""} on ${displayName}, and it sits at ${weight.toFixed(1)}% of your portfolio. A drawdown this steep deserves a clear decision on whether to trim risk or capture tax-loss benefits rather than waiting blindly.`;
    whatToWatch = isEtf
      ? "Check whether your overall stock-to-cash mix still matches how soon you need this money."
      : `Decide a clear floor price and check whether cutting back ${symbol} would let you sleep better at night.`;
  } else if (pct !== null && pct <= -8) {
    // Meaningful loss (e.g., Meta down -17.43%)
    action = weight >= 15 && !isEtf ? "REDUCE" : "HOLD";
    headline =
      action === "REDUCE"
        ? `Consider trimming ${symbol} to lower risk`
        : `Hold your ${symbol} shares, and avoid rushing to sell`;
    reason =
      action === "REDUCE"
        ? `${displayName} is down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""} and makes up ${weight.toFixed(1)}% of your portfolio. Because one stock carries that much weight, trimming part of it can protect the rest of your money.`
        : `${displayName} is down ${Math.abs(pct).toFixed(1)}%${absLossText ? ` (-${absLossText})` : ""}, at ${weight.toFixed(1)}% of your portfolio. Normal pullbacks happen even in strong ${isEtf ? "funds" : "companies"}, so hold unless the underlying business outlook has broken.`;
    whatToWatch =
      action === "REDUCE"
        ? `Watch if ${symbol} stays above your personal risk limit (around 10% to 15% of your total portfolio).`
        : `Run full AI analysis below or speak with an advisor before adding more; reassess if losses deepen past 25%.`;
  } else if (weight >= 20 && !isEtf) {
    // Oversized single-stock concentration
    action = "REDUCE";
    headline = `Consider trimming ${symbol} to lock in gains and spread risk`;
    reason = `${displayName} makes up ${weight.toFixed(1)}% of your entire portfolio${pct !== null && pct > 0 ? ` (up +${pct.toFixed(1)}%${absGainText ? `, +${absGainText}` : ""})` : ""}. Having more than a fifth of your money in a single company leaves your whole portfolio exposed to one business.`;
    whatToWatch = `Consider taking partial profits so no single stock carries more than 10% to 15% of your portfolio.`;
  } else if (pct !== null && pct >= 15) {
    action = "HOLD";
    headline = isEtf
      ? `Hold ${symbol} as a core portfolio anchor`
      : `Hold your ${symbol} winner; add only on pullbacks`;
    reason = `${displayName} is up +${pct.toFixed(1)}%${absGainText ? ` (+${absGainText})` : ""} and sits at ${weight.toFixed(1)}% of your portfolio. Your position is working in your favor at a sensible size.`;
    whatToWatch = isEtf
      ? `Stay consistent with your long-term plan and rebalance once or twice a year.`
      : `Watch if ${symbol} grows above 15% of your portfolio, which would be a natural time to lock in some profit.`;
  } else {
    action = "HOLD";
    headline = isEtf
      ? `Hold ${symbol} for steady diversification`
      : `Hold ${symbol} while tracking its next update`;
    reason = `${displayName} makes up ${weight.toFixed(1)}% of your portfolio${pct !== null ? ` (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% since purchase)` : ""}. Your position size is balanced with no urgent red flags.`;
    whatToWatch = isEtf
      ? `Check once or twice a year that your overall mix matches your timeline.`
      : `Run full AI analysis below if you are thinking about adding more or replacing this stock.`;
  }

  const isLosing = (pct !== null && pct <= -5) || (gain !== null && gain <= -500);
  const isConcentrated = !isEtf && weight >= 15;
  const needsAdvisorReview = isLosing || isConcentrated;

  const advisorPrompt = isLosing
    ? `This holding is down ${pct !== null ? `${Math.abs(pct).toFixed(1)}%` : ""}${absLossText ? ` (-${absLossText})` : ""}. Want a registered human advisor to look at ${symbol} with you?`
    : isConcentrated
      ? `${symbol} makes up ${weight.toFixed(1)}% of your portfolio. Want a registered human advisor to help you rebalance safely?`
      : `Want a registered human advisor to review ${symbol} alongside your full portfolio?`;

  return {
    action,
    label: action === "BUY" ? "BUY" : action === "REDUCE" ? "TRIM / SELL" : "HOLD",
    tone: action === "BUY" ? "positive" : action === "REDUCE" ? "negative" : "neutral",
    headline,
    reason,
    whatToWatch,
    isEtf,
    needsAdvisorReview,
    advisorPrompt,
  };
}
