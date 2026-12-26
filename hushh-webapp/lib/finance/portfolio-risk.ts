import { resolveEquitySector } from "@/lib/finance/sector-classification";
import { isCashEquivalentHolding } from "@/lib/finance/holding-validation";

export type PortfolioRiskBucket = "conservative" | "moderate" | "aggressive" | "unknown";

export interface RiskClassifiableHolding {
  symbol?: string | null;
  name?: string | null;
  market_value?: number | null;
  sector?: string | null;
  asset_type?: string | null;
  asset_class?: string | null;
  is_cash_equivalent?: boolean | null;
}

const FIXED_INCOME_SYMBOLS = new Set([
  "BND", "AGG", "TLT", "SHY", "IEF", "IEI", "LQD", "HYG", "MUB", "TIP", "VCIT", "VCSH", "VGSH", "VGIT", "VGLT", "BNDX", "SCHZ", "USIG", "JNK", "GOVT", "BSV", "BIV", "BLV",
]);

const CASH_SYMBOLS = new Set([
  "CASH", "MMF", "SWEEP", "SGOV", "BIL", "SPAXX", "FDRXX", "VMFXX", "SWVXX", "FXRXX", "USFR", "TFLO", "SHV", "MINT", "JPST", "QACDS",
]);

const BROAD_INDEX_ETFS = new Set([
  "SPY", "VOO", "VTI", "IVV", "VT", "DIA", "ITOT", "SCHB", "VXUS", "VEA", "VWO", "EFA", "EEM", "RSP", "MDY", "IWM", "NIFTYBEES",
]);

const DEFENSIVE_DIVIDEND_ETFS = new Set([
  "SCHD", "VYM", "VIG", "DGRO", "HDV", "DVY", "SDY", "VTV", "USMV", "SPLV", "JEPI", "NOBL",
]);

const DEFENSIVE_DIVIDEND_STOCKS = new Set([
  "JNJ", "PG", "KO", "PEP", "VZ", "T", "O", "DUK", "SO", "NEE", "MCD", "WMT", "CL", "KMB",
  "GIS", "MO", "PM", "ED", "XEL", "AEP", "ABBV", "MRK", "BMY", "PFE", "CVS", "CVX", "XOM",
  "GPC", "MMM", "CLX", "SYY", "K", "HSY", "WEC", "D", "EXC", "SRE", "PCG", "AWK", "PSA",
  "AMT", "SPG", "VICI", "IBM", "CSCO", "TMUS", "CMCSA",
]);

const HIGH_BETA_GROWTH_SYMBOLS = new Set([
  "TSLA", "NVDA", "AMD", "PLTR", "META", "AMZN", "NFLX", "SHOP", "SNOW", "CRWD", "PANW", "DDOG", "NET", "COIN", "HOOD", "SOFI", "RIVN", "LCID", "NIO", "MARA", "RIOT", "MSTR", "SMCI", "ARM", "APP", "UBER", "ABNB", "SQ", "XYZ", "ROKU", "ARKK", "QQQ", "QQQM", "VUG", "SMH", "SOXX", "IGV", "XBI", "TQQQ", "SOXL", "CCL", "RCL", "NCLH",
]);

const DEFENSIVE_SECTORS = new Set([
  "consumer staples",
  "utilities",
  "health care",
  "real estate",
  "dividend equity etf",
  "value equity etf",
]);

const GROWTH_CYCLICAL_SECTORS = new Set([
  "technology",
  "communication services",
  "consumer discretionary",
  "growth equity etf",
  "growth equity",
]);

function normalizeSym(symbol: string | null | undefined): string {
  return String(symbol || "").trim().toUpperCase().replace(/\.(NS|BO)$/i, "");
}

function isFixedIncomeHolding(holding: RiskClassifiableHolding, sym: string): boolean {
  if (FIXED_INCOME_SYMBOLS.has(sym)) return true;
  const hint = `${holding.asset_type || ""} ${holding.asset_class || ""} ${holding.sector || ""} ${holding.name || ""}`.toLowerCase();
  return /\b(fixed income|bond|treasury|municipal|muni|income fund|corporate note|debenture|gilt)\b/.test(hint);
}

/**
 * Multi-factor portfolio risk classifier based on asset mix (cash / fixed income vs equities),
 * defensive/dividend vs growth/cyclical equity mix, and single-position concentration.
 *
 * Avoids the broken single-metric heuristic that mislabeled diversified 30-52 stock growth
 * portfolios as "conservative" and 6-holding dividend portfolios as "moderate".
 */
export function derivePortfolioRiskBucket(
  holdings: readonly RiskClassifiableHolding[],
  extraCashBalance = 0,
): PortfolioRiskBucket {
  const valid = holdings.filter(
    (h) => typeof h.market_value === "number" && Number.isFinite(h.market_value) && h.market_value > 0,
  );
  if (!valid.length && !(extraCashBalance > 0)) return "unknown";

  const holdingsSum = valid.reduce((sum, h) => sum + (h.market_value || 0), 0);
  const cashAlreadyInRows = valid.some(
    (h) =>
      isCashEquivalentHolding(h as Parameters<typeof isCashEquivalentHolding>[0]) ||
      CASH_SYMBOLS.has(normalizeSym(h.symbol)),
  );
  const unallocatedCash = !cashAlreadyInRows && extraCashBalance > 0 ? extraCashBalance : 0;
  const totalValue = holdingsSum + unallocatedCash;
  if (!(totalValue > 0)) return "unknown";

  let cashValue = unallocatedCash;
  let fixedIncomeValue = 0;
  let defensiveEquityValue = 0;
  let broadEtfValue = 0;
  let growthEquityValue = 0;
  let coreEquityValue = 0;
  let largestSingleStockValue = 0;

  for (const holding of valid) {
    const val = holding.market_value || 0;
    const sym = normalizeSym(holding.symbol);

    if (
      isCashEquivalentHolding(holding as Parameters<typeof isCashEquivalentHolding>[0]) ||
      CASH_SYMBOLS.has(sym)
    ) {
      cashValue += val;
      continue;
    }

    if (isFixedIncomeHolding(holding, sym)) {
      fixedIncomeValue += val;
      continue;
    }

    const sector = (
      resolveEquitySector({
        symbol: holding.symbol,
        name: holding.name,
        holdingSector: holding.sector,
        assetType: holding.asset_type || holding.asset_class,
      }) || ""
    ).toLowerCase();

    const isEtf =
      BROAD_INDEX_ETFS.has(sym) ||
      DEFENSIVE_DIVIDEND_ETFS.has(sym) ||
      sector.includes("etf") ||
      /\b(etf|index fund|vanguard|spdr|ishares)\b/i.test(String(holding.name || ""));

    if (!isEtf && val > largestSingleStockValue) {
      largestSingleStockValue = val;
    }

    if (
      DEFENSIVE_DIVIDEND_ETFS.has(sym) ||
      DEFENSIVE_DIVIDEND_STOCKS.has(sym) ||
      DEFENSIVE_SECTORS.has(sector)
    ) {
      defensiveEquityValue += val;
    } else if (HIGH_BETA_GROWTH_SYMBOLS.has(sym) || GROWTH_CYCLICAL_SECTORS.has(sector)) {
      growthEquityValue += val;
    } else if (BROAD_INDEX_ETFS.has(sym) || sector.includes("broad market")) {
      broadEtfValue += val;
    } else {
      coreEquityValue += val;
    }
  }

  const cashShare = cashValue / totalValue;
  const fixedShare = fixedIncomeValue / totalValue;
  const defensiveShare = defensiveEquityValue / totalValue;
  const broadShare = broadEtfValue / totalValue;
  const growthShare = growthEquityValue / totalValue;
  const coreShare = coreEquityValue / totalValue;
  const equityShare = defensiveShare + broadShare + growthShare + coreShare;
  const largestStockPct = (largestSingleStockValue / totalValue) * 100;

  // Weighted risk score on 0..100 scale
  let riskScore =
    cashShare * 5 +
    fixedShare * 20 +
    defensiveShare * 40 +
    broadShare * 58 +
    coreShare * 68 +
    growthShare * 88;

  // Concentration adjustment for non-defensive single-stock bets
  if (largestStockPct >= 35 && defensiveShare + fixedShare + cashShare < 0.6) {
    riskScore += 14;
  } else if (largestStockPct >= 22 && defensiveShare + fixedShare + cashShare < 0.6) {
    riskScore += 7;
  }

  // Clear conservative regimes: bond/cash heavy (>=55%, aligned with inferPortfolioBehaviorPersona)
  // OR overwhelmingly defensive dividend portfolio
  if (cashShare + fixedShare >= 0.55) {
    return "conservative";
  }
  if (cashShare + fixedShare + defensiveShare >= 0.72 && growthShare <= 0.15) {
    return "conservative";
  }

  // Clear aggressive regimes: heavily equity-allocated with strong growth tilt or concentrated stock bets
  if (riskScore >= 68 || (equityShare >= 0.85 && growthShare >= 0.45)) {
    return "aggressive";
  }

  if (riskScore <= 36 || (riskScore <= 44 && equityShare < 0.42)) {
    return "conservative";
  }

  return "moderate";
}
