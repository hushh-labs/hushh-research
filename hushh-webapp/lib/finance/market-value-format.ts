import { getMarketCurrencySnapshot, type MarketCurrencyMode } from "@/lib/finance/market-currency-store";

export type MoneyFormatOptions = {
  /** Currency the value is held in. Defaults to USD, the currency of most Finance data. */
  source?: string | null;
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
  notation?: "standard" | "compact";
  signDisplay?: Intl.NumberFormatOptions["signDisplay"];
};

const normalizeCurrency = (currency: string | null | undefined): string =>
  currency && /^[a-z]{3}$/i.test(currency) ? currency.toUpperCase() : "USD";

/**
 * The currency a value is shown in. Only dollars convert, and only in India mode with a
 * known rate: a value already in rupees (an NSE quote) is never converted again, and in
 * US mode every value keeps its own currency. Without a rate it stays in dollars, because
 * a guessed rate would be a made-up number.
 */
export function resolveDisplayMoney(
  value: number,
  source: string | null | undefined,
  mode: MarketCurrencyMode,
): { amount: number; currency: string; locale: "en-US" | "en-IN" } {
  const from = normalizeCurrency(source);
  if (mode.region === "IN" && from === "USD" && mode.rate && mode.rate > 0) {
    return { amount: value * mode.rate, currency: "INR", locale: "en-IN" };
  }
  return { amount: value, currency: from, locale: mode.region === "IN" && from === "INR" ? "en-IN" : "en-US" };
}

/** Formats a money value for the given market mode. US output is the en-US dollar format. */
export function formatMoney(
  value: number | null | undefined,
  mode: MarketCurrencyMode,
  options: MoneyFormatOptions = {},
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "Price unavailable";
  const { amount, currency, locale } = resolveDisplayMoney(value, options.source, mode);
  const compact = options.notation === "compact";
  const format: Intl.NumberFormatOptions = { style: "currency", currency };
  if (compact) format.notation = "compact";
  if (options.minimumFractionDigits !== undefined) format.minimumFractionDigits = options.minimumFractionDigits;
  format.maximumFractionDigits = options.maximumFractionDigits ?? (compact ? 1 : 2);
  if (options.signDisplay) format.signDisplay = options.signDisplay;
  return new Intl.NumberFormat(locale, format).format(amount);
}

/** Display-currency money for the selected market, outside React. Components use `useMarketCurrency`. */
export function formatCurrency(value: number | null | undefined, currency = "USD"): string {
  return formatMoney(value, getMarketCurrencySnapshot(), { source: currency });
}

/** Keep saved portfolio observations in their recorded currency. */
export function formatSavedPortfolioMoney(
  value: number | null | undefined,
  currency: string | null | undefined = "USD",
  compact = false,
): string {
  const normalized = normalizeCurrency(currency);
  return formatMoney(
    value,
    { region: normalized === "INR" ? "IN" : "US", rate: null },
    {
      source: normalized,
      notation: compact ? "compact" : "standard",
    },
  );
}

/** Whole-unit saved portfolio money in its recorded currency (never FX-converted by Market tab). */
export function formatSavedPortfolioMoneyWhole(
  value: number | null | undefined,
  currency: string | null | undefined = "USD",
): string {
  const normalized = normalizeCurrency(currency);
  return formatMoney(
    value,
    { region: normalized === "INR" ? "IN" : "US", rate: null },
    {
      source: normalized,
      maximumFractionDigits: 0,
    },
  );
}

/** Adaptive saved portfolio money (compact >= 1M, whole below) in its recorded currency. */
export function formatSavedPortfolioMoneyAdaptive(
  value: number,
  currency: string | null | undefined = "USD",
): string {
  const normalized = normalizeCurrency(currency);
  const compact = Math.abs(value) >= 1_000_000;
  return formatMoney(
    value,
    { region: normalized === "INR" ? "IN" : "US", rate: null },
    {
      source: normalized,
      notation: compact ? "compact" : "standard",
      maximumFractionDigits: compact ? 1 : 0,
    },
  );
}

/** Abbreviated saved portfolio money in its recorded currency ($410K / ₹3.8Cr). */
export function formatSavedPortfolioMoneyShort(
  value: number,
  currency: string | null | undefined = "USD",
  options: MoneyShortOptions = {},
): string {
  const normalized = normalizeCurrency(currency);
  return formatMoneyShort(
    value,
    { region: normalized === "INR" ? "IN" : "US", rate: null },
    normalized,
    options,
  );
}

/** Resolve the recorded statement currency from a dashboard view model's positions. */
export function resolveModelCurrency(
  model?: {
    canonicalModel?: {
      positions?: ReadonlyArray<{ currency?: string | null }> | null;
    } | null;
  } | null,
): string {
  const currencies = new Set<string>();
  for (const pos of model?.canonicalModel?.positions ?? []) {
    const raw = pos.currency?.trim();
    if (raw && /^[a-z]{3}$/i.test(raw)) {
      currencies.add(raw.toUpperCase());
    }
  }
  if (currencies.size === 1) {
    return currencies.values().next().value ?? "USD";
  }
  return "USD";
}

/**
 * Resolve the recorded statement/account currency for a saved portfolio so US holdings
 * stay in USD and Indian holdings stay in INR regardless of the Market explorer region.
 */
export function resolvePortfolioCurrency(
  portfolio?: {
    account_info?: { currency?: string | null } | null;
    holdings?: ReadonlyArray<{ currency?: string | null; iso_currency_code?: string | null }> | null;
  } | null,
): string {
  const accountCurr = portfolio?.account_info?.currency?.trim();
  if (accountCurr && /^[a-z]{3}$/i.test(accountCurr)) {
    return accountCurr.toUpperCase();
  }
  const holdingCurrencies = new Set<string>();
  for (const h of portfolio?.holdings ?? []) {
    const raw = (h.currency || h.iso_currency_code || "").trim();
    if (/^[a-z]{3}$/i.test(raw)) {
      holdingCurrencies.add(raw.toUpperCase());
    }
  }
  if (holdingCurrencies.size === 1) {
    return holdingCurrencies.values().next().value ?? "USD";
  }
  return "USD";
}

/** Infer a security's native listing currency from explicit currency or exchange suffix. */
export function inferListingCurrency(
  symbol: string | null | undefined,
  explicitCurrency?: string | null,
): string {
  const raw = explicitCurrency?.trim();
  if (raw && /^[a-z]{3}$/i.test(raw)) return raw.toUpperCase();
  const sym = (symbol || "").trim().toUpperCase();
  if (sym.endsWith(".NS") || sym.endsWith(".BO") || sym.startsWith("^NSE") || sym.startsWith("^BSESN")) {
    return "INR";
  }
  return "USD";
}

/** Format a security's quote or analyst target in its own listing currency (never FX-converted). */
export function formatNativeCurrency(
  value: number | null | undefined,
  currency: string | null | undefined = "USD",
): string {
  const normalized = normalizeCurrency(currency);
  return formatMoney(
    value,
    { region: normalized === "INR" ? "IN" : "US", rate: null },
    { source: normalized },
  );
}

/** Format compact security financials (market cap, FCF) in the security's native currency. */
export function formatNativeCompactNumber(
  value: number | null | undefined,
  currency: string | null | undefined = "USD",
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "N/A";
  const normalized = normalizeCurrency(currency);
  return formatMoney(
    value,
    { region: normalized === "INR" ? "IN" : "US", rate: null },
    { source: normalized, notation: "compact", maximumFractionDigits: 1 },
  );
}

/** Whole-unit money, no cents: the format summary strips and projections use. */
export function formatCurrencyWhole(value: number | null | undefined, currency = "USD"): string {
  return formatMoney(value, getMarketCurrencySnapshot(), { source: currency, maximumFractionDigits: 0 });
}

/** Any money format the presets do not cover, for the selected market (outside React). */
export function formatDisplayMoney(value: number | null | undefined, options: MoneyFormatOptions = {}): string {
  return formatMoney(value, getMarketCurrencySnapshot(), options);
}

/** Compact from one million, whole units below: the allocation bars' format. */
export function formatCurrencyAdaptive(value: number, currency = "USD"): string {
  const compact = value >= 1_000_000;
  return formatMoney(value, getMarketCurrencySnapshot(), {
    source: currency,
    notation: compact ? "compact" : "standard",
    maximumFractionDigits: compact ? 1 : 0,
  });
}

type ShortSuffix = "Cr" | "L" | "M" | "K";

export type MoneyShortOptions = {
  /** Decimals per suffix. Defaults: 1 for Cr, L and M; 0 for K. */
  digits?: Partial<Record<ShortSuffix, number>>;
  /** Amounts under one thousand: whole units (default) or with cents. */
  below?: "whole" | "cents";
};

/**
 * Abbreviated money: $12K, $1.2M in dollars; ₹88K, ₹1.2L, ₹8.9Cr in rupees. Hand-built so
 * the suffixes do not depend on the browser's ICU data.
 */
export function formatMoneyShort(
  value: number,
  mode: MarketCurrencyMode,
  source: string | null | undefined = "USD",
  options: MoneyShortOptions = {},
): string {
  if (!Number.isFinite(value)) return "Price unavailable";
  const { amount, currency } = resolveDisplayMoney(value, source, mode);
  const symbol = currency === "INR" ? "₹" : currency === "EUR" ? "€" : currency === "GBP" ? "£" : "$";
  const units: [number, ShortSuffix][] =
    currency === "INR" ? [[1e7, "Cr"], [1e5, "L"], [1e3, "K"]] : [[1e6, "M"], [1e3, "K"]];
  for (const [size, suffix] of units) {
    if (Math.abs(amount) >= size) {
      const digits = options.digits?.[suffix] ?? (suffix === "K" ? 0 : 1);
      return `${symbol}${(amount / size).toFixed(digits)}${suffix}`;
    }
  }
  return options.below === "cents"
    ? formatMoney(value, mode, { source, minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : `${symbol}${amount.toFixed(0)}`;
}

export function formatCurrencyShort(
  value: number,
  currency = "USD",
  options: MoneyShortOptions = {},
): string {
  return formatMoneyShort(value, getMarketCurrencySnapshot(), currency, options);
}

export function formatCompactNumber(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "N/A";
  return formatMoney(value, getMarketCurrencySnapshot(), { notation: "compact", maximumFractionDigits: 1 });
}
