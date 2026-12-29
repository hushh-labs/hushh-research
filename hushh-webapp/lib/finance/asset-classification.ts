/**
 * Canonical holding asset-class classification shared across Import, Review,
 * Saved Portfolio Dashboard, Allocation, and One Chat.
 *
 * Mirrored in consent-protocol/hushh_mcp/finance_import/asset_classification.py
 * so every Finance surface places every holding into the exact same bucket.
 */

export type CanonicalAssetBucketKey =
  | "equities"
  | "fixed_income"
  | "real_assets"
  | "cash_equivalent"
  | "receivables"
  | "other";

export type CanonicalAssetBucketLabel =
  | "Equities"
  | "Fixed Income"
  | "Real Assets"
  | "Cash"
  | "Receivables"
  | "Other";

export const CANONICAL_ASSET_BUCKET_LABELS: Record<
  CanonicalAssetBucketKey,
  CanonicalAssetBucketLabel
> = {
  equities: "Equities",
  fixed_income: "Fixed Income",
  real_assets: "Real Assets",
  cash_equivalent: "Cash",
  receivables: "Receivables",
  other: "Other",
};

export const CASH_EQUIVALENT_TICKERS = new Set([
  "CASH",
  "USD",
  "SPAXX",
  "VMFXX",
  "SWVXX",
  "FDRXX",
  "MMF",
  "FCASH",
  "CORE",
  "SWGXX",
  "SPRXX",
  "SGOV",
  "BIL",
  "USFR",
  "TFLO",
  "FZFXX",
  "TTTXX",
]);

export const FIXED_INCOME_TICKERS = new Set([
  "BND",
  "AGG",
  "TLT",
  "SHY",
  "IEF",
  "IEI",
  "LQD",
  "HYG",
  "TIP",
  "MUB",
  "VCIT",
  "VGIT",
  "VCSH",
  "VGSH",
  "SCHZ",
  "BNDX",
  "MBB",
  "JNK",
  "GOVT",
  "BSV",
  "BIV",
  "BLV",
  "VTEB",
  "SUB",
  "IGSB",
  "IGIB",
  "JPST",
  "MINT",
]);

export const REAL_ASSET_TICKERS = new Set([
  "VNQ",
  "VNQI",
  "SCHH",
  "IYR",
  "XLRE",
  "RWR",
  "GLD",
  "IAU",
  "GLDM",
  "SLV",
  "DBC",
  "PDBC",
  "GSG",
  "USO",
  "UNG",
  "COMT",
]);

export const CRYPTO_TICKERS = new Set([
  "BTC",
  "CUR:BTC",
  "CURBTC",
  "BTC-USD",
  "ETH",
  "CUR:ETH",
  "CURETH",
  "ETH-USD",
  "SOL",
  "CUR:SOL",
  "CURSOL",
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

const CRYPTO_TEXT_RE =
  /\b(?:crypto|cryptocurrency|bitcoin|ethereum|digital\s+asset|stablecoin)\b/i;

const CASH_TEXT_RE =
  /\b(?:cash|money\s+market|sweep|settlement\s+fund|brokerage\s+cash|cash\s+equivalent|u\.?s\.?\s+dollar)\b/i;
const RECEIVABLES_TEXT_RE =
  /\b(?:receivable|receivables|accrued|pending\s+dividend|unsettled)\b/i;
// Checked strictly against descriptive fields (NEVER ticker symbol) so tickers
// such as MCD (McDonald's Corp) are never misclassified as CDs / Fixed Income.
const FIXED_INCOME_TEXT_RE =
  /\b(?:fixed[\s_-]?income|bond|bonds|treasury|treasuries|t-bill|t-note|municipal|muni|debenture|certificate\s+of\s+deposit|brokered\s+cd|time\s+deposit|corporate\s+note|sovereign\s+debt|debt\s+fund|credit\s+fund)\b/i;
const REAL_ASSET_TEXT_RE =
  /\b(?:real[\s_-]?assets?|commodit(?:y|ies)|gold\s+trust|silver\s+trust|precious\s+metal|physical\s+gold|physical\s+silver|reit\s+etf|real\s+estate\s+etf)\b/i;
const EQUITY_TEXT_RE =
  /\b(?:equit(?:y|ies)|stock|stocks|common|etf|exchange[\s-]traded|index\s+fund|adr|depositary|preferred|mutual\s+fund|shares|corp(?:oration)?|inc\.?|ltd\.?|plc|holdings)\b/i;
const PUBLIC_TICKER_RE = /^[A-Z]{1,5}(?:[.-][AB])?(?:\.(?:NS|BO))?$/;

export interface AssetClassificationInput {
  symbol?: string | null;
  name?: string | null;
  asset_type?: string | null;
  asset_class?: string | null;
  sector?: string | null;
  is_cash_equivalent?: boolean | null;
}

export function isCryptoHolding(input: AssetClassificationInput): boolean {
  const sym = String(input.symbol || "").trim().toUpperCase();
  const bareSym = sym.startsWith("CUR:") ? sym.slice(4) : sym;
  if (CRYPTO_TICKERS.has(sym) || CRYPTO_TICKERS.has(bareSym)) {
    return true;
  }
  const descriptor = [
    input.asset_type,
    input.asset_class,
    input.sector,
    input.name,
  ]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ");
  return CRYPTO_TEXT_RE.test(descriptor);
}

export function classifyHoldingAssetBucket(
  input: AssetClassificationInput,
): CanonicalAssetBucketKey {
  const sym = String(input.symbol || "").trim().toUpperCase();
  const descriptor = [
    input.asset_type,
    input.asset_class,
    input.sector,
    input.name,
  ]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ");

  if (
    input.is_cash_equivalent === true ||
    CASH_EQUIVALENT_TICKERS.has(sym) ||
    CASH_TEXT_RE.test(descriptor)
  ) {
    return "cash_equivalent";
  }

  if (RECEIVABLES_TEXT_RE.test(descriptor)) {
    return "receivables";
  }

  if (isCryptoHolding(input)) {
    return "other";
  }

  if (FIXED_INCOME_TICKERS.has(sym) || FIXED_INCOME_TEXT_RE.test(descriptor)) {
    return "fixed_income";
  }

  if (REAL_ASSET_TICKERS.has(sym) || REAL_ASSET_TEXT_RE.test(descriptor)) {
    return "real_assets";
  }

  if (EQUITY_TEXT_RE.test(descriptor) || PUBLIC_TICKER_RE.test(sym)) {
    return "equities";
  }

  return "other";
}

export function classifyHoldingAssetLabel(
  input: AssetClassificationInput,
): CanonicalAssetBucketLabel {
  return CANONICAL_ASSET_BUCKET_LABELS[classifyHoldingAssetBucket(input)];
}
