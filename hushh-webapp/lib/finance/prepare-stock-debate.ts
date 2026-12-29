import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import {
  KaiProfileService,
  selectProfileFromFinancialDomain,
  type KaiProfileV2,
} from "@/lib/services/finance-profile-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { getFinancialCompatibilityView } from "@/lib/finance/brokerage/financial-sources";
import type { PortfolioSource } from "@/lib/finance/brokerage/portfolio-sources";
import { getInvestingPersona } from "@/lib/finance/investing-persona";
import { getCachedPublicStockQuotesSnapshot } from "@/lib/finance/public-quote-cache";
import { isCuratedEquitySymbol } from "@/lib/finance/sector-classification";
import { repricePortfolioWithLiveQuotes } from "@/lib/finance/use-portfolio-live-quotes";
import type { PortfolioData } from "@/components/finance/types/portfolio";

const TICKER_SYMBOL_REGEX = /^[A-Z][A-Z0-9.\-]{0,5}$/;

const CASH_SYMBOL_SET = new Set([
  "CASH",
  "USD",
  "SPAXX",
  "VMFXX",
  "SWVXX",
  "FDRXX",
  "FZFXX",
  "FXRXX",
  "MMF",
  "SGOV",
  "BIL",
  "USFR",
  "SHV",
  "TFLO",
  "SNSXX",
  "TTTXX",
]);

const CASH_TEXT_REGEX =
  /\b(?:cash|sweep|money\s+market|retail\s+prime|first\s+american|fxrxx|settlement\s+fund|liquidity|t[\s-]bill)\b/;

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const cleaned = value.replace(/[$,%\s,]/g, "").trim();
    if (!cleaned) return undefined;
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isCashEquivalentRow(row: {
  symbol: string;
  name: string;
  asset_type?: string;
  is_cash_equivalent?: boolean;
  security_listing_status?: string;
}): boolean {
  if (row.is_cash_equivalent) return true;
  const symbol = String(row.symbol || "").trim().toUpperCase();
  if (CASH_SYMBOL_SET.has(symbol)) return true;
  const assetType = String(row.asset_type || "").trim().toLowerCase();
  if (assetType === "cash_equivalent" || assetType === "cash") return true;
  if (String(row.security_listing_status || "").trim().toLowerCase() === "cash_or_sweep") {
    return true;
  }
  const hint = `${row.symbol} ${row.name} ${row.asset_type || ""}`.toLowerCase();
  return CASH_TEXT_REGEX.test(hint);
}

type DebateAssetBucket = "cash_equivalent" | "fixed_income" | "real_asset" | "equity" | "other";

const KNOWN_EQUITY_SECTORS = new Set([
  "technology",
  "information technology",
  "healthcare",
  "health care",
  "financials",
  "financial services",
  "consumer discretionary",
  "consumer cyclical",
  "consumer staples",
  "consumer defensive",
  "communication services",
  "industrials",
  "energy",
  "materials",
  "basic materials",
  "utilities",
]);

const CRYPTO_SYMBOL_SET = new Set([
  "BTC",
  "BTC-USD",
  "ETH",
  "ETH-USD",
  "SOL",
  "SOL-USD",
  "XRP",
  "ADA",
  "DOGE",
  "AVAX",
  "MATIC",
  "LTC",
  "BCH",
  "USDT",
  "USDC",
  "WBTC",
  "IBIT",
  "FBTC",
  "GBTC",
  "ETHE",
  "BITO",
]);

const FIXED_INCOME_SYMBOL_SET = new Set([
  "BND",
  "AGG",
  "TLT",
  "SHY",
  "IEF",
  "IEI",
  "LQD",
  "HYG",
  "JNK",
  "TIP",
  "STIP",
  "VTIP",
  "VBTLX",
  "VCIT",
  "VCSH",
  "VCLT",
  "VGIT",
  "VGSH",
  "VGLT",
  "MUB",
  "VTEB",
  "SCHZ",
  "BNDX",
  "EMB",
  "BSV",
  "BIV",
  "BLV",
  "IGSB",
  "IGIB",
  "MBB",
  "GOVT",
  "SPTL",
  "SPTS",
  "FLOT",
  "JPST",
  "MINT",
  "NEAR",
]);

const REAL_ASSET_SYMBOL_SET = new Set([
  "VNQ",
  "VNQI",
  "SCHH",
  "IYR",
  "XLRE",
  "REM",
  "RWO",
  "GLD",
  "GLDM",
  "IAU",
  "SGOL",
  "AAAU",
  "SLV",
  "PPLT",
  "GSG",
  "DBC",
  "PDBC",
  "COMT",
  "USO",
  "UNG",
  "PAVE",
  "IGF",
  "NFRA",
]);

const CRYPTO_TEXT_REGEX =
  /\b(?:crypto|cryptocurrency|bitcoin|ethereum|digital\s+asset|stablecoin)\b/;
const FIXED_INCOME_TEXT_REGEX =
  /\b(?:fixed[\s_]+income|bonds?|treasury|treasuries|municipal|muni|tax[\s-]+free|t[\s-]bill|certificate\s+of\s+deposit|cd|debt|corporate\s+note)\b/;
const REAL_ASSET_TEXT_REGEX =
  /\b(?:real[\s_]+assets?|real\s+estate|reits?|commodit(?:y|ies)|precious\s+metals?|gold|silver|infrastructure|energy\s+trust)\b/;
const EQUITY_TEXT_REGEX =
  /\b(?:equit(?:y|ies)|stocks?|common[\s_]+stock|adrs?|etfs?|equity[\s_]+etf|index[\s_]+funds?|mutual[\s_]+funds?)\b/;

export function classifyDebateHoldingBucket(row: {
  symbol?: string;
  name?: string;
  sector?: string;
  asset_type?: string;
  asset_class?: string;
  is_cash_equivalent?: boolean;
  is_sec_common_equity_ticker?: boolean;
  symbol_kind?: string;
  security_listing_status?: string;
}): DebateAssetBucket {
  const symbol = String(row.symbol || "").trim().toUpperCase();
  const name = String(row.name || "").trim();
  const sector = String(row.sector || "").trim();
  const assetType = String(row.asset_type || row.asset_class || "").trim().toLowerCase();
  const listingStatus = String(row.security_listing_status || "").trim().toLowerCase();
  const symbolKind = String(row.symbol_kind || "").trim().toLowerCase();

  if (
    isCashEquivalentRow({
      symbol,
      name,
      asset_type: assetType,
      is_cash_equivalent: row.is_cash_equivalent,
      security_listing_status: listingStatus,
    })
  ) {
    return "cash_equivalent";
  }

  const hint = `${symbol} ${name} ${sector} ${assetType}`.toLowerCase();
  if (
    CRYPTO_SYMBOL_SET.has(symbol) ||
    CRYPTO_TEXT_REGEX.test(hint)
  ) {
    return "other";
  }

  if (
    FIXED_INCOME_SYMBOL_SET.has(symbol) ||
    assetType === "fixed_income" ||
    listingStatus === "fixed_income" ||
    FIXED_INCOME_TEXT_REGEX.test(hint) ||
    (/\bincome\s+fund\b/.test(hint) && !/\bequity\s+income\b/.test(hint))
  ) {
    return "fixed_income";
  }

  // Word-boundary matching ensures issuer names such as "Goldman Sachs" do not trip "gold".
  if (
    REAL_ASSET_SYMBOL_SET.has(symbol) ||
    assetType === "real_asset" ||
    REAL_ASSET_TEXT_REGEX.test(hint)
  ) {
    return "real_asset";
  }

  // Require positive equity / mutual-fund evidence so crypto and unclassified holdings
  // are never promoted into equities.
  if (
    EQUITY_TEXT_REGEX.test(assetType) ||
    EQUITY_TEXT_REGEX.test(name.toLowerCase()) ||
    listingStatus === "sec_common_equity" ||
    symbolKind === "us_common_equity_ticker" ||
    symbolKind === "fund_or_etf_ticker" ||
    row.is_sec_common_equity_ticker ||
    KNOWN_EQUITY_SECTORS.has(sector.toLowerCase()) ||
    isCuratedEquitySymbol(symbol)
  ) {
    return "equity";
  }

  return "other";
}

function pickFirstNumber(source: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = toFiniteNumber(source[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function extractDebatePortfolioContext(
  userId: string,
  source?: Record<string, unknown> | null
): Record<string, unknown> | null {
  const cache = CacheService.getInstance();
  const rawCached =
    source ??
    cache.get<Record<string, unknown>>(CACHE_KEYS.PORTFOLIO_DATA(userId)) ??
    cache.get<Record<string, unknown>>(CACHE_KEYS.DOMAIN_DATA(userId, "financial"));
  if (!rawCached || typeof rawCached !== "object" || Array.isArray(rawCached)) return null;

  const isFinancialDomainEnvelope =
    "sources" in rawCached ||
    "financial_core_v7" in rawCached ||
    "connections_v1" in rawCached ||
    "documents" in rawCached;
  const resolvedActive = isFinancialDomainEnvelope
    ? (() => {
        const compat = getFinancialCompatibilityView(rawCached);
        return compat.activePortfolio ?? compat.statementPortfolio ?? compat.plaidPortfolio;
      })()
    : null;
  const baseCached: Record<string, unknown> =
    resolvedActive && typeof resolvedActive === "object"
      ? (resolvedActive as unknown as Record<string, unknown>)
      : rawCached;
  const cachedQuotes = getCachedPublicStockQuotesSnapshot();
  const repricedActive =
    Object.keys(cachedQuotes).length > 0 && Array.isArray(baseCached.holdings)
      ? repricePortfolioWithLiveQuotes(baseCached as unknown as PortfolioData, cachedQuotes)
      : null;
  const cached: Record<string, unknown> =
    repricedActive?.hasLivePricing
      ? (repricedActive.portfolio as unknown as Record<string, unknown>)
      : baseCached;

  const holdingsRaw = Array.isArray(cached.holdings)
    ? cached.holdings
    : cached.portfolio &&
        typeof cached.portfolio === "object" &&
        !Array.isArray(cached.portfolio) &&
        Array.isArray((cached.portfolio as Record<string, unknown>).holdings)
      ? ((cached.portfolio as Record<string, unknown>).holdings as unknown[])
      : [];

  const allHoldings = holdingsRaw
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"))
    .map((row) => ({
      symbol: String(row.symbol ?? "").trim().toUpperCase(),
      name: String(row.name ?? "").trim(),
      quantity: toFiniteNumber(row.quantity),
      price: toFiniteNumber(row.price),
      market_value: toFiniteNumber(row.market_value),
      cost_basis: toFiniteNumber(row.cost_basis),
      unrealized_gain_loss: toFiniteNumber(row.unrealized_gain_loss),
      position_side:
        typeof row.position_side === "string" &&
        ["long", "short", "liability"].includes(row.position_side.trim().toLowerCase())
          ? row.position_side.trim().toLowerCase()
          : undefined,
      is_short_position:
        typeof row.is_short_position === "boolean" ? row.is_short_position : undefined,
      is_liability_position:
        typeof row.is_liability_position === "boolean" ? row.is_liability_position : undefined,
      unrealized_gain_loss_pct: toFiniteNumber(row.unrealized_gain_loss_pct),
      sector: typeof row.sector === "string" ? row.sector : undefined,
      asset_type:
        typeof row.asset_type === "string"
          ? row.asset_type
          : typeof row.asset_class === "string"
            ? row.asset_class
            : undefined,
      is_investable: typeof row.is_investable === "boolean" ? row.is_investable : undefined,
      is_cash_equivalent:
        typeof row.is_cash_equivalent === "boolean" ? row.is_cash_equivalent : undefined,
      is_sec_common_equity_ticker:
        typeof row.is_sec_common_equity_ticker === "boolean"
          ? row.is_sec_common_equity_ticker
          : undefined,
      symbol_kind: typeof row.symbol_kind === "string" ? row.symbol_kind : undefined,
      security_listing_status:
        typeof row.security_listing_status === "string"
          ? row.security_listing_status
          : undefined,
      analyze_eligible_reason:
        typeof row.analyze_eligible_reason === "string"
          ? row.analyze_eligible_reason
          : undefined,
    }))
    .filter((row) => row.symbol.length > 0 || row.name.length > 0);

  const nonCashHoldings = allHoldings.filter((row) => !isCashEquivalentRow(row));
  const investableHoldings = nonCashHoldings.filter((row) => TICKER_SYMBOL_REGEX.test(row.symbol));
  const excludedPositions = nonCashHoldings
    .filter((row) => !TICKER_SYMBOL_REGEX.test(row.symbol))
    .slice(0, 20)
    .map((row) => ({
      symbol: row.symbol || row.name || "UNKNOWN",
      reason: "missing_ticker_alias",
    }));
  const cashPositionsCount = allHoldings.length - nonCashHoldings.length;
  const holdings = allHoldings
    .slice()
    .sort((a, b) => Math.abs(b.market_value || 0) - Math.abs(a.market_value || 0))
    .slice(0, 64);
  const tickerCoveragePct =
    nonCashHoldings.length > 0 ? investableHoldings.length / nonCashHoldings.length : 0;
  const sectorCoveragePct =
    nonCashHoldings.length > 0
      ? nonCashHoldings.filter((row) => Boolean(row.sector && row.sector.trim())).length / nonCashHoldings.length
      : 0;
  const gainLossCoveragePct =
    nonCashHoldings.length > 0
      ? nonCashHoldings.filter((row) => typeof row.unrealized_gain_loss_pct === "number").length /
        nonCashHoldings.length
      : 0;
  const topPositions = allHoldings
    .slice()
    .sort((a, b) => Math.abs(b.market_value || 0) - Math.abs(a.market_value || 0))
    .slice(0, 8)
    .map((row) => ({
      symbol: row.symbol || row.name || "UNKNOWN",
      market_value: row.market_value ?? null,
      position_side: row.position_side ?? null,
      sector: row.sector ?? null,
      asset_type: row.asset_type ?? null,
    }));
  const accountSummary =
    cached.account_summary && typeof cached.account_summary === "object" && !Array.isArray(cached.account_summary)
      ? (cached.account_summary as Record<string, unknown>)
      : {};
  const statementSignals = {
    investment_gain_loss: pickFirstNumber(accountSummary, [
      "investment_gain_loss",
      "total_change",
      "change_in_value",
    ]),
    total_income_period: pickFirstNumber(accountSummary, ["total_income_period"]),
    total_income_ytd: pickFirstNumber(accountSummary, ["total_income_ytd"]),
    total_fees: pickFirstNumber(accountSummary, ["total_fees"]),
    net_deposits_period: pickFirstNumber(accountSummary, [
      "net_deposits_period",
      "net_deposits_withdrawals",
    ]),
    net_deposits_ytd: pickFirstNumber(accountSummary, ["net_deposits_ytd"]),
  };

  const resolvedCashBalance =
    toFiniteNumber(cached.cash_balance) ??
    toFiniteNumber(accountSummary.cash_balance);
  const resolvedTotalValue =
    toFiniteNumber(cached.total_value) ??
    toFiniteNumber(accountSummary.ending_value);
  const effectiveCashPositionsCount =
    cashPositionsCount > 0
      ? cashPositionsCount
      : typeof resolvedCashBalance === "number" && resolvedCashBalance > 0
        ? 1
        : 0;

  // Aggregate asset-class totals across ALL holdings before slicing `holdings` to 64
  // so risk posture never truncates large portfolios or misclassifies bonds as equity.
  let fullEquityValue = 0;
  let fullFixedIncomeValue = 0;
  let fullRealAssetValue = 0;
  let fullOtherValue = 0;
  let fullCashHoldingsValue = 0;
  let fullNonCashValue = 0;
  for (const row of allHoldings) {
    const mv = typeof row.market_value === "number" && Number.isFinite(row.market_value) ? Math.max(0, row.market_value) : 0;
    const bucket = classifyDebateHoldingBucket(row);
    if (bucket === "cash_equivalent") {
      fullCashHoldingsValue += mv;
    } else {
      fullNonCashValue += mv;
      if (bucket === "equity") fullEquityValue += mv;
      else if (bucket === "fixed_income") fullFixedIncomeValue += mv;
      else if (bucket === "real_asset") fullRealAssetValue += mv;
      else fullOtherValue += mv;
    }
  }
  const effectiveCashValue =
    fullCashHoldingsValue > 0 ? fullCashHoldingsValue : Math.max(0, resolvedCashBalance ?? 0);
  const effectiveTotalValue =
    typeof resolvedTotalValue === "number" && resolvedTotalValue > 0
      ? resolvedTotalValue
      : fullNonCashValue + effectiveCashValue;
  const fullEquityAllocationPct =
    effectiveTotalValue > 0
      ? Number(((fullEquityValue / effectiveTotalValue) * 100).toFixed(2))
      : undefined;
  const fullFixedIncomeAllocationPct =
    effectiveTotalValue > 0
      ? Number(((fullFixedIncomeValue / effectiveTotalValue) * 100).toFixed(2))
      : undefined;
  const fullRealAssetsAllocationPct =
    effectiveTotalValue > 0
      ? Number(((fullRealAssetValue / effectiveTotalValue) * 100).toFixed(2))
      : undefined;
  const fullCashAllocationPct =
    effectiveTotalValue > 0
      ? Number(((effectiveCashValue / effectiveTotalValue) * 100).toFixed(2))
      : undefined;
  const fullOtherAllocationPct =
    effectiveTotalValue > 0
      ? Number(((fullOtherValue / effectiveTotalValue) * 100).toFixed(2))
      : undefined;
  const fullInvestedAllocationPct =
    effectiveTotalValue > 0
      ? Number(((fullNonCashValue / effectiveTotalValue) * 100).toFixed(2))
      : undefined;

  return {
    holdings,
    holdings_count: nonCashHoldings.length,
    account_summary: Object.keys(accountSummary).length > 0 ? accountSummary : undefined,
    asset_allocation:
      cached.asset_allocation && typeof cached.asset_allocation === "object"
        ? cached.asset_allocation
        : undefined,
    income_summary:
      cached.income_summary && typeof cached.income_summary === "object"
        ? cached.income_summary
        : undefined,
    realized_gain_loss:
      cached.realized_gain_loss && typeof cached.realized_gain_loss === "object"
        ? cached.realized_gain_loss
        : undefined,
    quality_report_v2:
      cached.quality_report_v2 && typeof cached.quality_report_v2 === "object"
        ? cached.quality_report_v2
        : undefined,
    total_value: resolvedTotalValue,
    cash_balance: resolvedCashBalance,
    debate_context: {
      portfolio_snapshot: {
        holdings_count: nonCashHoldings.length + effectiveCashPositionsCount,
        total_positions_including_cash: nonCashHoldings.length + effectiveCashPositionsCount,
        non_cash_holdings_count: nonCashHoldings.length,
        investable_holdings_count: investableHoldings.length,
        cash_positions_count: effectiveCashPositionsCount,
        total_value: resolvedTotalValue,
        cash_balance: resolvedCashBalance,
        equity_allocation_pct: fullEquityAllocationPct,
        fixed_income_allocation_pct: fullFixedIncomeAllocationPct,
        real_assets_allocation_pct: fullRealAssetsAllocationPct,
        cash_allocation_pct: fullCashAllocationPct,
        other_allocation_pct: fullOtherAllocationPct,
        invested_allocation_pct: fullInvestedAllocationPct,
        real_asset_value: fullRealAssetValue > 0 ? fullRealAssetValue : undefined,
      },
      coverage: {
        ticker_coverage_pct: tickerCoveragePct,
        sector_coverage_pct: sectorCoveragePct,
        gain_loss_coverage_pct: gainLossCoveragePct,
      },
      statement_signals: statementSignals,
      eligible_symbols: investableHoldings
        .map((row) => row.symbol)
        .filter((symbol, index, arr) => symbol.length > 0 && arr.indexOf(symbol) === index)
        .slice(0, 20),
      top_positions: topPositions,
      excluded_positions: excludedPositions,
    },
  };
}

export function inferRiskProfileFromPortfolioContext(
  portfolioContext: Record<string, unknown>,
  fallback: string = "balanced",
): string {
  const debateCtx =
    portfolioContext.debate_context &&
    typeof portfolioContext.debate_context === "object" &&
    !Array.isArray(portfolioContext.debate_context)
      ? (portfolioContext.debate_context as Record<string, unknown>)
      : null;
  const snapshot =
    debateCtx?.portfolio_snapshot &&
    typeof debateCtx.portfolio_snapshot === "object" &&
    !Array.isArray(debateCtx.portfolio_snapshot)
      ? (debateCtx.portfolio_snapshot as Record<string, unknown>)
      : null;
  let equityPct = toFiniteNumber(snapshot?.equity_allocation_pct);
  let cashAndFixedIncomePct: number | undefined;
  let largestPositionPct = 0;

  const snapCashPct = toFiniteNumber(snapshot?.cash_allocation_pct);
  const snapFiPct = toFiniteNumber(snapshot?.fixed_income_allocation_pct);
  if (snapCashPct !== undefined || snapFiPct !== undefined) {
    cashAndFixedIncomePct = Math.max(0, (snapCashPct ?? 0) + (snapFiPct ?? 0));
  }

  const ctxHoldings = Array.isArray(portfolioContext.holdings)
    ? (portfolioContext.holdings as Array<Record<string, unknown>>)
    : [];
  if (ctxHoldings.length > 0) {
    let equityVal = 0;
    let fixedIncomeVal = 0;
    let cashHoldingsVal = 0;
    let nonCashVal = 0;
    let largestNonCashVal = 0;
    for (const row of ctxHoldings) {
      const mv = Math.max(0, toFiniteNumber(row.market_value) ?? 0);
      const bucket = classifyDebateHoldingBucket(row);
      if (bucket === "cash_equivalent") {
        cashHoldingsVal += mv;
      } else {
        nonCashVal += mv;
        if (mv > largestNonCashVal) largestNonCashVal = mv;
        if (bucket === "equity") equityVal += mv;
        else if (bucket === "fixed_income") fixedIncomeVal += mv;
      }
    }
    const cashVal =
      cashHoldingsVal > 0
        ? cashHoldingsVal
        : Math.max(0, toFiniteNumber(portfolioContext.cash_balance) ?? 0);
    const totalVal =
      (toFiniteNumber(portfolioContext.total_value) ?? 0) > 0
        ? (toFiniteNumber(portfolioContext.total_value) as number)
        : nonCashVal + cashVal;
    if (totalVal > 0) {
      if (equityPct === undefined) {
        equityPct = (equityVal / totalVal) * 100;
      }
      if (cashAndFixedIncomePct === undefined) {
        cashAndFixedIncomePct = ((cashVal + fixedIncomeVal) / totalVal) * 100;
      }
      largestPositionPct = (largestNonCashVal / totalVal) * 100;
    }
  }

  if (equityPct === undefined) {
    const assetAlloc =
      portfolioContext.asset_allocation &&
      typeof portfolioContext.asset_allocation === "object" &&
      !Array.isArray(portfolioContext.asset_allocation)
        ? (portfolioContext.asset_allocation as Record<string, unknown>)
        : null;
    const rawEqPct =
      toFiniteNumber(assetAlloc?.equities_pct) ??
      toFiniteNumber(assetAlloc?.equity_pct) ??
      toFiniteNumber(assetAlloc?.stocks_pct);
    if (rawEqPct !== undefined) {
      equityPct = rawEqPct <= 1 ? rawEqPct * 100 : rawEqPct;
    }
  }

  // Mirror investing-persona.ts (`inferPortfolioBehaviorPersona`) thresholds so
  // Portfolio (`Careful` / `Balanced` / `Growth-oriented`) and Stock Analysis agree.
  if (
    (cashAndFixedIncomePct !== undefined &&
      Number.isFinite(cashAndFixedIncomePct) &&
      cashAndFixedIncomePct >= 55) ||
    (equityPct !== undefined && Number.isFinite(equityPct) && equityPct <= 35)
  ) {
    return "conservative";
  }
  if (
    equityPct !== undefined &&
    Number.isFinite(equityPct) &&
    (equityPct >= 75 || (equityPct >= 60 && largestPositionPct >= 25))
  ) {
    return "aggressive";
  }
  if (equityPct !== undefined && Number.isFinite(equityPct)) {
    return "balanced";
  }
  return fallback;
}

function hasRequiredDebateContext(context: Record<string, unknown> | null): boolean {
  if (!context) return false;
  const holdings = context.holdings;
  const debateContext = context.debate_context;
  if (!Array.isArray(holdings) || holdings.length === 0) return false;
  if (!debateContext || typeof debateContext !== "object" || Array.isArray(debateContext)) return false;
  const debate = debateContext as Record<string, unknown>;
  const snapshot = debate.portfolio_snapshot;
  const coverage = debate.coverage;
  const hasSnapshot =
    Boolean(snapshot) && typeof snapshot === "object" && !Array.isArray(snapshot);
  const hasCoverage =
    Boolean(coverage) && typeof coverage === "object" && !Array.isArray(coverage);
  return hasSnapshot && hasCoverage;
}

function peekInMemoryFinancialDomain(userId: string): Record<string, unknown> | null {
  const snapshotData = PkmDomainResourceService.peek({
    userId,
    domain: "financial",
  })?.data?.data;
  if (snapshotData && typeof snapshotData === "object" && !Array.isArray(snapshotData)) {
    return snapshotData;
  }
  const cachedDomain = CacheService.getInstance().peek<Record<string, unknown>>(
    CACHE_KEYS.DOMAIN_DATA(userId, "financial")
  )?.data;
  if (cachedDomain && typeof cachedDomain === "object" && !Array.isArray(cachedDomain)) {
    return cachedDomain;
  }
  const fullBlobFinancial = PersonalKnowledgeModelService.peekCachedFullBlob(userId)?.blob?.financial;
  if (
    fullBlobFinancial &&
    typeof fullBlobFinancial === "object" &&
    !Array.isArray(fullBlobFinancial)
  ) {
    return fullBlobFinancial as Record<string, unknown>;
  }
  return null;
}

function buildProfileContext(
  userId: string,
  profile: KaiProfileV2
): Record<string, unknown> {
  return {
    user_name: userId,
    preferences: {
      investment_horizon: profile.preferences.investment_horizon,
      investment_horizon_selected_at:
        profile.preferences.investment_horizon_selected_at,
      investment_horizon_anchor_at:
        profile.preferences.investment_horizon_anchor_at,
      drawdown_response: profile.preferences.drawdown_response,
      drawdown_response_selected_at:
        profile.preferences.drawdown_response_selected_at,
      volatility_preference: profile.preferences.volatility_preference,
      volatility_preference_selected_at:
        profile.preferences.volatility_preference_selected_at,
      risk_score: profile.preferences.risk_score,
      risk_profile: profile.preferences.risk_profile,
      risk_profile_selected_at:
        profile.preferences.risk_profile_selected_at,
    },
    financial_profile: profile,
  };
}

export async function prepareStockDebate({
  userId,
  vaultKey,
  vaultOwnerToken,
  riskProfile: riskProfileProp,
  portfolioContextOverride,
  portfolioSource,
}: {
  userId: string;
  vaultKey?: string;
  vaultOwnerToken: string;
  riskProfile?: string;
  portfolioContextOverride?: Record<string, unknown> | null;
  portfolioSource?: PortfolioSource;
}): Promise<{ context: Record<string, unknown> | null; effectiveRiskProfile: string }> {
  let context: Record<string, unknown> | null = null;
  let effectiveRiskProfile = riskProfileProp || "balanced";

  const peekedFinancialDomain = peekInMemoryFinancialDomain(userId);
  let portfolioContext =
    portfolioContextOverride && typeof portfolioContextOverride === "object"
      ? portfolioContextOverride
      : extractDebatePortfolioContext(userId, peekedFinancialDomain ?? undefined);

  const needsRemoteFinancialHydration =
    !hasRequiredDebateContext(portfolioContext) && !peekedFinancialDomain && Boolean(vaultKey);

  const loadProfile = async (): Promise<KaiProfileV2 | null> => {
    if (!vaultKey) return null;
    const cachedProfile = CacheService.getInstance().get<KaiProfileV2>(
      CACHE_KEYS.KAI_PROFILE(userId)
    );
    if (cachedProfile) return cachedProfile;
    if (peekedFinancialDomain) {
      return selectProfileFromFinancialDomain(peekedFinancialDomain);
    }
    try {
      return await KaiProfileService.getProfile({
        userId,
        vaultKey,
        vaultOwnerToken,
      });
    } catch (profileError) {
      console.warn("[Finance debate] Failed to load Kai profile context:", profileError);
      return null;
    }
  };

  const loadFinancialDomain = async (): Promise<Record<string, unknown> | null> => {
    if (!needsRemoteFinancialHydration || !vaultKey) return null;
    try {
      return (
        (
          await PkmDomainResourceService.getStaleFirst({
            userId,
            domain: "financial",
            vaultKey,
            vaultOwnerToken,
            backgroundRefresh: false,
          })
        )?.data ??
        (await PersonalKnowledgeModelService.loadDomainData({
          userId,
          domain: "financial",
          vaultKey,
          vaultOwnerToken,
        })) ??
        null
      );
    } catch (blobError) {
      console.warn(
        "[Finance debate] Failed to hydrate debate context from the financial PKM domain:",
        blobError
      );
      return null;
    }
  };

  const [profile, hydratedFinancialDomain] = await Promise.all([
    loadProfile(),
    loadFinancialDomain(),
  ]);

  if (profile) {
    effectiveRiskProfile =
      (profile.preferences.risk_profile as unknown as string | null) ||
      effectiveRiskProfile;
    context = buildProfileContext(userId, profile);
  }

  if (hydratedFinancialDomain) {
    portfolioContext =
      extractDebatePortfolioContext(userId, hydratedFinancialDomain) ??
      portfolioContext;
  }

  if (portfolioContext) {
    // Align Stock Analysis 100% with Portfolio's getEffectiveInvestingPersona:
    // use explicit stated persona answers when present (mapping growth->aggressive,
    // careful->conservative, balanced->balanced), and otherwise infer directly from
    // real portfolio behavior rather than falling back to a stale schema default.
    const statedPersona = profile ? getInvestingPersona(profile.preferences) : null;
    if (statedPersona && statedPersona.kind === "growth") {
      effectiveRiskProfile = "aggressive";
    } else if (statedPersona && statedPersona.kind === "careful") {
      effectiveRiskProfile = "conservative";
    } else if (statedPersona && statedPersona.kind === "balanced") {
      effectiveRiskProfile = "balanced";
    } else if (statedPersona && statedPersona.kind === "mixed") {
      effectiveRiskProfile = "balanced";
    } else if (!riskProfileProp || riskProfileProp.toLowerCase() === "balanced") {
      effectiveRiskProfile = inferRiskProfileFromPortfolioContext(
        portfolioContext,
        effectiveRiskProfile,
      );
    }
    const sourceTag =
      portfolioSource ||
      (portfolioContext.source_metadata &&
      typeof portfolioContext.source_metadata === "object" &&
      typeof (portfolioContext.source_metadata as Record<string, unknown>).source_type === "string"
        ? ((portfolioContext.source_metadata as Record<string, unknown>).source_type as PortfolioSource)
        : undefined);
    const investorPersonaLabel =
      statedPersona?.kind === "mixed"
        ? "Mixed preferences"
        : effectiveRiskProfile === "aggressive"
          ? "Growth-oriented"
          : effectiveRiskProfile === "conservative"
            ? "Careful"
            : "Balanced";
    const syncedPreferences =
      context?.preferences &&
      typeof context.preferences === "object" &&
      !Array.isArray(context.preferences)
        ? {
            ...(context.preferences as Record<string, unknown>),
            risk_profile: effectiveRiskProfile,
          }
        : undefined;
    context = {
      ...(context || {}),
      ...(syncedPreferences ? { preferences: syncedPreferences } : {}),
      ...portfolioContext,
      portfolio_source: sourceTag,
      investor_persona_label: investorPersonaLabel,
    };
  }

  return { context, effectiveRiskProfile };
}
