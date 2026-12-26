import { getTickerUniverseSnapshot } from "@/lib/finance/ticker-universe-cache";

const GENERIC_SECTOR_LABELS = new Set([
  "equity",
  "equities",
  "stock",
  "stocks",
  "etf",
  "etfs",
  "fund",
  "mutual fund",
  "fixed income",
  "bond",
  "bonds",
  "cash",
  "cash & cash equivalents",
  "other",
  "other equity",
  "unknown",
  "unclassified",
]);

/**
 * Curated GICS / asset-type sector fallback for widely held equities & broad ETFs
 * when statement extractors or manual entries omit sector metadata.
 */
const CURATED_EQUITY_SECTORS: Record<string, string> = {
  // Broad-market index ETFs (prevent misclassifying VTI/SPY/VOO under Financials or Other Equity)
  VTI: "Broad Market ETF",
  VOO: "Broad Market ETF",
  SPY: "Broad Market ETF",
  IVV: "Broad Market ETF",
  QQQ: "Broad Market ETF",
  QQQM: "Broad Market ETF",
  VT: "Broad Market ETF",
  VXUS: "International Equity ETF",
  VEA: "International Equity ETF",
  VWO: "Emerging Markets ETF",
  IWM: "Broad Market ETF",
  DIA: "Broad Market ETF",
  SCHD: "Dividend Equity ETF",
  SCHB: "Broad Market ETF",
  ITOT: "Broad Market ETF",
  VUG: "Growth Equity ETF",
  VTV: "Value Equity ETF",
  NIFTYBEES: "Broad Market ETF",
  // Technology
  AAPL: "Technology",
  MSFT: "Technology",
  NVDA: "Technology",
  AVGO: "Technology",
  ORCL: "Technology",
  CRM: "Technology",
  ADBE: "Technology",
  AMD: "Technology",
  INTC: "Technology",
  CSCO: "Technology",
  IBM: "Technology",
  QCOM: "Technology",
  TXN: "Technology",
  NOW: "Technology",
  INTU: "Technology",
  AMAT: "Technology",
  MU: "Technology",
  LRCX: "Technology",
  KLAC: "Technology",
  SNPS: "Technology",
  CDNS: "Technology",
  PLTR: "Technology",
  PANW: "Technology",
  CRWD: "Technology",
  SNOW: "Technology",
  SHOP: "Technology",
  ACN: "Technology",
  UBER: "Technology",
  TCS: "Technology",
  INFY: "Technology",
  WIPRO: "Technology",
  HCLTECH: "Technology",
  TECHM: "Technology",
  // Communication Services
  GOOGL: "Communication Services",
  GOOG: "Communication Services",
  META: "Communication Services",
  NFLX: "Communication Services",
  DIS: "Communication Services",
  CMCSA: "Communication Services",
  TMUS: "Communication Services",
  VZ: "Communication Services",
  T: "Communication Services",
  SPOT: "Communication Services",
  // Consumer Discretionary
  AMZN: "Consumer Discretionary",
  TSLA: "Consumer Discretionary",
  CCL: "Consumer Discretionary",
  RCL: "Consumer Discretionary",
  NCLH: "Consumer Discretionary",
  HD: "Consumer Discretionary",
  MCD: "Consumer Discretionary",
  NKE: "Consumer Discretionary",
  SBUX: "Consumer Discretionary",
  LOW: "Consumer Discretionary",
  TJX: "Consumer Discretionary",
  BKNG: "Consumer Discretionary",
  ABNB: "Consumer Discretionary",
  EXPE: "Consumer Discretionary",
  MAR: "Consumer Discretionary",
  HLT: "Consumer Discretionary",
  MGM: "Consumer Discretionary",
  WYNN: "Consumer Discretionary",
  CMG: "Consumer Discretionary",
  YUM: "Consumer Discretionary",
  DRI: "Consumer Discretionary",
  DPZ: "Consumer Discretionary",
  LULU: "Consumer Discretionary",
  ROST: "Consumer Discretionary",
  BURL: "Consumer Discretionary",
  ULTA: "Consumer Discretionary",
  BBY: "Consumer Discretionary",
  EBAY: "Consumer Discretionary",
  ETSY: "Consumer Discretionary",
  AZO: "Consumer Discretionary",
  ORLY: "Consumer Discretionary",
  TSCO: "Consumer Discretionary",
  DHI: "Consumer Discretionary",
  LEN: "Consumer Discretionary",
  PHM: "Consumer Discretionary",
  RIVN: "Consumer Discretionary",
  LCID: "Consumer Discretionary",
  BABA: "Consumer Discretionary",
  JD: "Consumer Discretionary",
  PDD: "Consumer Discretionary",
  MELI: "Consumer Discretionary",
  GM: "Consumer Discretionary",
  F: "Consumer Discretionary",
  // Consumer Staples
  WMT: "Consumer Staples",
  COST: "Consumer Staples",
  KO: "Consumer Staples",
  CCEP: "Consumer Staples",
  COKE: "Consumer Staples",
  PEP: "Consumer Staples",
  "BF.B": "Consumer Staples",
  "BF-B": "Consumer Staples",
  TSN: "Consumer Staples",
  HRL: "Consumer Staples",
  CPB: "Consumer Staples",
  CAG: "Consumer Staples",
  MKC: "Consumer Staples",
  CHD: "Consumer Staples",
  CLX: "Consumer Staples",
  SJM: "Consumer Staples",
  TAP: "Consumer Staples",
  PG: "Consumer Staples",
  PM: "Consumer Staples",
  MO: "Consumer Staples",
  CL: "Consumer Staples",
  MDLZ: "Consumer Staples",
  TGT: "Consumer Staples",
  KR: "Consumer Staples",
  SYY: "Consumer Staples",
  GIS: "Consumer Staples",
  KHC: "Consumer Staples",
  HSY: "Consumer Staples",
  STZ: "Consumer Staples",
  MNST: "Consumer Staples",
  KDP: "Consumer Staples",
  EL: "Consumer Staples",
  KVUE: "Consumer Staples",
  DG: "Consumer Staples",
  DLTR: "Consumer Staples",
  // Health Care
  LLY: "Health Care",
  UNH: "Health Care",
  JNJ: "Health Care",
  ABBV: "Health Care",
  MRK: "Health Care",
  TMO: "Health Care",
  ABT: "Health Care",
  PFE: "Health Care",
  DHR: "Health Care",
  AMGN: "Health Care",
  ISRG: "Health Care",
  GILD: "Health Care",
  VRTX: "Health Care",
  CVS: "Health Care",
  BMY: "Health Care",
  ZTS: "Health Care",
  EW: "Health Care",
  BSX: "Health Care",
  GEHC: "Health Care",
  A: "Health Care",
  SYK: "Health Care",
  MDT: "Health Care",
  BDX: "Health Care",
  CI: "Health Care",
  ELV: "Health Care",
  HUM: "Health Care",
  REGN: "Health Care",
  HCA: "Health Care",
  MCK: "Health Care",
  IDXX: "Health Care",
  IQV: "Health Care",
  DXCM: "Health Care",
  // Financials
  "BRK.B": "Financials",
  "BRK-B": "Financials",
  "BRK.A": "Financials",
  "BRK-A": "Financials",
  JPM: "Financials",
  V: "Financials",
  MA: "Financials",
  BAC: "Financials",
  WFC: "Financials",
  GS: "Financials",
  MS: "Financials",
  BLK: "Financials",
  SCHW: "Financials",
  AXP: "Financials",
  C: "Financials",
  CB: "Financials",
  SPGI: "Financials",
  PYPL: "Financials",
  HDFCBANK: "Financials",
  ICICIBANK: "Financials",
  SBIN: "Financials",
  // Energy
  XOM: "Energy",
  CVX: "Energy",
  COP: "Energy",
  SLB: "Energy",
  EOG: "Energy",
  MPC: "Energy",
  PSX: "Energy",
  VLO: "Energy",
  RELIANCE: "Energy",
  // Industrials
  CAT: "Industrials",
  GE: "Industrials",
  HON: "Industrials",
  UNP: "Industrials",
  RTX: "Industrials",
  LMT: "Industrials",
  NOC: "Industrials",
  GD: "Industrials",
  DE: "Industrials",
  UPS: "Industrials",
  FDX: "Industrials",
  BA: "Industrials",
  DAL: "Industrials",
  UAL: "Industrials",
  AAL: "Industrials",
  LUV: "Industrials",
  CSX: "Industrials",
  NSC: "Industrials",
  WM: "Industrials",
  RSG: "Industrials",
  ETN: "Industrials",
  MMM: "Industrials",
  // Utilities
  NEE: "Utilities",
  SO: "Utilities",
  DUK: "Utilities",
  D: "Utilities",
  AEP: "Utilities",
  // Real Estate
  AMT: "Real Estate",
  PLD: "Real Estate",
  CCI: "Real Estate",
  EQIX: "Real Estate",
  SPG: "Real Estate",
  O: "Real Estate",
  // Materials
  LIN: "Materials",
  APD: "Materials",
  SHW: "Materials",
  FCX: "Materials",
  NEM: "Materials",
  AA: "Materials",
};

const BROAD_ETF_OVERRIDES = new Set([
  "VTI",
  "VOO",
  "SPY",
  "IVV",
  "QQQ",
  "QQQM",
  "VT",
  "VXUS",
  "VEA",
  "VWO",
  "IWM",
  "DIA",
  "SCHD",
  "SCHB",
  "ITOT",
  "VUG",
  "VTV",
  "NIFTYBEES",
]);

const CANONICAL_SECTOR_SYNONYMS: Record<string, string> = {
  healthcare: "Health Care",
  "health care": "Health Care",
  "health-care": "Health Care",
  "information technology": "Technology",
  tech: "Technology",
  technology: "Technology",
  "financial services": "Financials",
  financial: "Financials",
  financials: "Financials",
  "consumer cyclical": "Consumer Discretionary",
  "consumer discretionary": "Consumer Discretionary",
  "consumer defensive": "Consumer Staples",
  "consumer staples": "Consumer Staples",
  communication: "Communication Services",
  communications: "Communication Services",
  "communication services": "Communication Services",
  telecommunications: "Communication Services",
  "basic materials": "Materials",
  materials: "Materials",
  industrial: "Industrials",
  industrials: "Industrials",
  energy: "Energy",
  utilities: "Utilities",
  utility: "Utilities",
  "real estate": "Real Estate",
  reit: "Real Estate",
  reits: "Real Estate",
};

/** Normalize provider sector synonyms (e.g. "Healthcare" -> "Health Care") so filter dropdowns never duplicate. */
export function canonicalizeSectorLabel(value: string | null | undefined): string | null {
  const trimmed = String(value || "").trim();
  if (!trimmed) return null;
  const lowered = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (GENERIC_SECTOR_LABELS.has(lowered)) return null;
  return CANONICAL_SECTOR_SYNONYMS[lowered] ?? trimmed;
}

export function isCuratedEquitySymbol(symbol: string | null | undefined): boolean {
  const normalized = String(symbol || "")
    .trim()
    .toUpperCase();
  if (!normalized) return false;
  const stripped = normalized.replace(/\.(NS|BO)$/i, "");
  const sector =
    CURATED_EQUITY_SECTORS[normalized] ??
    CURATED_EQUITY_SECTORS[normalized.replace(/\./g, "-")] ??
    CURATED_EQUITY_SECTORS[normalized.replace(/-/g, ".")] ??
    CURATED_EQUITY_SECTORS[stripped];
  return Boolean(sector && sector !== "Fixed Income" && sector !== "Real Estate");
}

export function isSpecificSectorLabel(value: string | null | undefined): boolean {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  if (!normalized) return false;
  return !GENERIC_SECTOR_LABELS.has(normalized);
}

export function inferEquityTypeFromName(
  name: string | null | undefined,
): string | null {
  const hint = String(name || "")
    .trim()
    .toLowerCase();
  if (!hint) return null;
  if (hint.includes("total stock market") || hint.includes("s&p 500") || hint.includes("sp 500")) {
    return "Broad Market ETF";
  }
  if (hint.includes("emerging")) return "Emerging Markets Equity";
  if (hint.includes("eafe") || hint.includes("developed"))
    return "Developed Markets Equity";
  if (hint.includes("small cp") || hint.includes("small cap"))
    return "Small Cap U.S. Equity";
  if (hint.includes("mid cp") || hint.includes("mid cap"))
    return "Mid Cap U.S. Equity";
  if (hint.includes("large cp") || hint.includes("large cap") || hint.includes("russell 1000"))
    return "Large Cap U.S. Equity";
  if (hint.includes("growth")) return "Growth Equity";
  if (hint.includes("value")) return "Value Equity";
  return null;
}

function lookupTickerUniverseSector(symbol: string): string | null {
  const snapshot = getTickerUniverseSnapshot();
  if (!snapshot?.length) return null;
  const variants = new Set([
    symbol,
    symbol.replace(/\./g, "-"),
    symbol.replace(/-/g, "."),
    symbol.replace(/\.(NS|BO)$/i, ""),
  ]);
  for (const row of snapshot) {
    const rowTicker = String(row.ticker || "")
      .trim()
      .toUpperCase();
    if (variants.has(rowTicker) && isSpecificSectorLabel(row.sector)) {
      return String(row.sector).trim();
    }
  }
  return null;
}

export function resolveEquitySector({
  symbol,
  name,
  holdingSector,
  tickerSector,
  assetType,
}: {
  symbol?: string | null;
  name?: string | null;
  holdingSector?: string | null;
  tickerSector?: string | null;
  assetType?: string | null;
}): string | null {
  const normalizedSymbol = String(symbol || "")
    .trim()
    .toUpperCase();
  const strippedSymbol = normalizedSymbol.replace(/\.(NS|BO)$/i, "");
  const normalizedName = String(name || "").trim().toLowerCase();
  const normalizedAssetType = String(assetType || "").trim().toLowerCase();
  if (
    normalizedSymbol === "CASH" ||
    normalizedSymbol === "MMF" ||
    normalizedSymbol === "SWEEP" ||
    normalizedSymbol === "QACDS" ||
    normalizedAssetType.includes("cash") ||
    normalizedName.includes("cash & money market") ||
    normalizedName.includes("money market sweep")
  ) {
    return "Cash & Cash Equivalents";
  }

  // Authoritative GICS mapping takes precedence for well-known stocks & broad ETFs
  // so corrupted statement/provider sector tags (e.g. CCL mislabeled Utilities, SPY mislabeled Financials)
  // never distort a user's sector breakdown.
  if (normalizedSymbol) {
    const curated =
      CURATED_EQUITY_SECTORS[normalizedSymbol] ??
      CURATED_EQUITY_SECTORS[normalizedSymbol.replace(/\./g, "-")] ??
      CURATED_EQUITY_SECTORS[normalizedSymbol.replace(/-/g, ".")] ??
      CURATED_EQUITY_SECTORS[strippedSymbol];
    if (curated) return curated;
  }

  if (
    BROAD_ETF_OVERRIDES.has(strippedSymbol) &&
    (!isSpecificSectorLabel(holdingSector) ||
      String(holdingSector || "").trim().toLowerCase() === "financials")
  ) {
    return CURATED_EQUITY_SECTORS[strippedSymbol] ?? "Broad Market ETF";
  }

  if (isSpecificSectorLabel(holdingSector)) {
    return canonicalizeSectorLabel(holdingSector) ?? String(holdingSector).trim();
  }
  if (isSpecificSectorLabel(tickerSector)) {
    return canonicalizeSectorLabel(tickerSector) ?? String(tickerSector).trim();
  }

  if (normalizedSymbol) {
    const universeSector = lookupTickerUniverseSector(normalizedSymbol);
    if (universeSector) return canonicalizeSectorLabel(universeSector) ?? universeSector;
  }

  if (isSpecificSectorLabel(assetType)) {
    return canonicalizeSectorLabel(assetType) ?? String(assetType).trim();
  }
  return inferEquityTypeFromName(name);
}
