import { resolveContactPhoneRegion } from "@/lib/contacts/phone-normalization";

/** Markets the Finance Market tab can show. Anything else falls back to US. */
export type MarketRegion = "US" | "IN";

export type MarketRegionSource = "selected" | "portfolio" | "account" | "device" | "default";

type HoldingLike = {
  symbol?: string | null;
  currency?: string | null;
  iso_currency_code?: string | null;
};

const STORAGE_PREFIX = "kai_market_region_v1";
const PORTFOLIO_REGION_PREFIX = "kai_market_portfolio_region_v1";

export function isMarketRegion(value: unknown): value is MarketRegion {
  return value === "US" || value === "IN";
}

const storageKey = (userId: string) => `${STORAGE_PREFIX}:${userId}`;
const portfolioRegionKey = (userId: string) => `${PORTFOLIO_REGION_PREFIX}:${userId}`;

export function readSelectedMarketRegion(userId: string | null | undefined): MarketRegion | null {
  if (!userId || typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(storageKey(userId));
    return isMarketRegion(value) ? value : null;
  } catch {
    return null;
  }
}

export function storeSelectedMarketRegion(userId: string | null | undefined, region: MarketRegion): void {
  if (!userId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey(userId), region);
  } catch {
    /* A blocked store only means the choice is not remembered next visit. */
  }
}

export function readRememberedPortfolioMarketRegion(
  userId: string | null | undefined,
): MarketRegion | null {
  if (!userId || typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(portfolioRegionKey(userId));
    return isMarketRegion(value) ? value : null;
  } catch {
    return null;
  }
}

export function storeRememberedPortfolioMarketRegion(
  userId: string | null | undefined,
  region: MarketRegion,
): void {
  if (!userId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(portfolioRegionKey(userId), region);
  } catch {
    /* A blocked store only means the inferred portfolio region is not remembered across reload. */
  }
}

export function clearRememberedPortfolioMarketRegion(
  userId: string | null | undefined,
): void {
  if (!userId || typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(portfolioRegionKey(userId));
  } catch {
    /* Ignore blocked storage cleanup. */
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

export function isSampleOrDemoPortfolio(portfolio: unknown): boolean {
  const root = asRecord(portfolio);
  if (!root) return false;
  const accountInfo = asRecord(root.account_info);
  const sourceMetadata = asRecord(root.source_metadata);
  const domainIntent = asRecord(root.domain_intent);
  if (accountInfo?.is_demo === true || sourceMetadata?.is_demo === true) return true;
  const sources = [
    accountInfo?.source,
    sourceMetadata?.source,
    sourceMetadata?.source_type,
    sourceMetadata?.source_label,
    domainIntent?.source,
  ]
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().toLowerCase());
  if (
    sources.some(
      (source) =>
        source.includes("demo") ||
        source.includes("sample") ||
        source === "demo_mode_template_snapshot",
    )
  ) {
    return true;
  }
  const brokerages = [
    accountInfo?.brokerage,
    accountInfo?.brokerage_name,
    accountInfo?.institution_name,
  ]
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().toLowerCase());
  return brokerages.some((name) => name.includes("sample brokerage") || name.includes("demo"));
}

function holdingIsIndian(holding: HoldingLike): boolean {
  const currency = String(holding.iso_currency_code || holding.currency || "").toUpperCase();
  if (currency === "INR") return true;
  return /\.(NS|BO)$/i.test(String(holding.symbol || "").trim());
}

/** The market most of the portfolio trades in, or null with no holdings to judge by. */
export function marketFromHoldings(holdings: readonly HoldingLike[] | null | undefined): MarketRegion | null {
  const rows = (holdings ?? []).filter((holding) => String(holding.symbol || "").trim());
  if (!rows.length) return null;
  return rows.filter(holdingIsIndian).length * 2 > rows.length ? "IN" : "US";
}

const toMarket = (country: string | null | undefined): MarketRegion | null =>
  country ? (country.toUpperCase() === "IN" ? "IN" : "US") : null;

/** Region of the signed-in account's own verified phone number. */
export function marketFromAccountPhone(phoneNumber: string | null | undefined): MarketRegion | null {
  return toMarket(resolveContactPhoneRegion({ accountPhoneNumber: phoneNumber, allowLocaleFallback: false }));
}

/** Region of the device language, never its location. */
export function marketFromDeviceLocale(localeTag: string | null | undefined): MarketRegion | null {
  if (!localeTag) return null;
  try {
    return toMarket(new Intl.Locale(localeTag).maximize().region);
  } catch {
    return null;
  }
}

const INDIA_TIME_ZONES = new Set(["Asia/Kolkata", "Asia/Calcutta"]);

/** Region of the device time zone when language alone is generic (e.g. en-US in India). */
export function marketFromDeviceTimeZone(timeZone: string | null | undefined): MarketRegion | null {
  if (!timeZone) return null;
  return INDIA_TIME_ZONES.has(timeZone.trim()) ? "IN" : null;
}

/**
 * Selected market, then the portfolio's market, then the account's region, then the
 * device language/time zone, else US. A GPS fix is deliberately not a signal: travelling does
 * not change which market a person follows.
 */
export function resolveMarketRegion(signals: {
  selected?: MarketRegion | null;
  holdings?: readonly HoldingLike[] | null;
  phoneNumber?: string | null;
  localeTag?: string | null;
  timeZone?: string | null;
}): { region: MarketRegion; source: MarketRegionSource } {
  if (signals.selected) return { region: signals.selected, source: "selected" };
  const portfolio = marketFromHoldings(signals.holdings);
  if (portfolio) return { region: portfolio, source: "portfolio" };
  const account = marketFromAccountPhone(signals.phoneNumber);
  if (account) return { region: account, source: "account" };
  const device = marketFromDeviceLocale(signals.localeTag);
  const timeZone = marketFromDeviceTimeZone(signals.timeZone);
  if (timeZone) return { region: timeZone, source: "device" };
  if (device) return { region: device, source: "device" };
  return { region: "US", source: "default" };
}
