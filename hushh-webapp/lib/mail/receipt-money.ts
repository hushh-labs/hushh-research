/**
 * Canonical ISO-4217 currency & minor-unit BigInt money helpers for Receipts.
 *
 * Amounts never sum as binary floats. Supports 0-decimal (JPY/KRW/VND),
 * 2-decimal (INR/USD/EUR/GBP/AED/CAD/SGD/AUD/...), and 3-decimal (KWD/BHD/OMR)
 * ISO-4217 currencies plus bare "$" for display only.
 */

const NON_MONETARY_ISO = new Set([
  "XAG", "XAU", "XBA", "XBB", "XBC", "XBD", "XDR", "XPD", "XPT", "XSU", "XTS", "XUA", "XXX",
]);

export const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW",
  "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF",
]);

export const THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND",
]);

export const TOP_GLOBAL_CURRENCIES: readonly string[] = [
  "INR", "USD", "EUR", "GBP", "AED", "SGD", "AUD", "CAD", "JPY", "CHF",
  "SAR", "QAR", "KWD", "BHD", "OMR", "HKD", "NZD", "MYR", "THB", "KRW",
];

// Fallback ISO-4217 set for runtimes without Intl.supportedValuesOf("currency").
const FALLBACK_ISO4217_CODES: ReadonlySet<string> = new Set([
  ...TOP_GLOBAL_CURRENCIES,
  ...ZERO_DECIMAL_CURRENCIES,
  ...THREE_DECIMAL_CURRENCIES,
  "AFN", "ALL", "AMD", "ANG", "AOA", "ARS", "AWG", "AZN", "BAM", "BBD", "BDT",
  "BGN", "BMD", "BND", "BOB", "BRL", "BSD", "BTN", "BWP", "BYN", "BZD", "CDF",
  "CNY", "COP", "CRC", "CUP", "CVE", "CZK", "DKK", "DOP", "DZD", "EGP", "ERN",
  "ETB", "FJD", "FKP", "GEL", "GHS", "GIP", "GMD", "GTQ", "GYD", "HNL", "HRK",
  "HTG", "HUF", "IDR", "ILS", "IRR", "JMD", "KES", "KGS", "KHR", "KYD", "KZT",
  "LAK", "LBP", "LKR", "LRD", "LSL", "MAD", "MDL", "MGA", "MKD", "MMK", "MNT",
  "MOP", "MRU", "MUR", "MVR", "MWK", "MXN", "MZN", "NAD", "NGN", "NIO", "NOK",
  "NPR", "PAB", "PEN", "PGK", "PHP", "PKR", "PLN", "RON", "RSD", "RUB", "SBD",
  "SCR", "SDG", "SEK", "SHP", "SLE", "SOS", "SRD", "SSP", "STN", "SYP", "SZL",
  "TJS", "TMT", "TOP", "TRY", "TTD", "TWD", "TZS", "UAH", "UYU", "UZS", "VES",
  "WST", "XCD", "YER", "ZAR", "ZMW", "ZWL",
]);

function buildSupportedIso4217Set(): ReadonlySet<string> {
  try {
    const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
    if (typeof intl.supportedValuesOf === "function") {
      const codes = intl
        .supportedValuesOf("currency")
        .map((code) => code.toUpperCase())
        .filter((code) => /^[A-Z]{3}$/.test(code) && !NON_MONETARY_ISO.has(code));
      if (codes.length >= 100) {
        return new Set([...codes, ...FALLBACK_ISO4217_CODES]);
      }
    }
  } catch {
    // Fall back to curated static ISO-4217 set.
  }
  return FALLBACK_ISO4217_CODES;
}

export const VALID_ISO4217_CURRENCIES: ReadonlySet<string> = buildSupportedIso4217Set();

export const DECIMAL_AMOUNT_PATTERN = /^\d{1,12}(?:\.\d{1,3})?$/;

export function isValidIso4217Currency(
  value: unknown,
  options?: { allowAmbiguousDollar?: boolean },
): value is string {
  if (typeof value !== "string") return false;
  if (value === "$") return Boolean(options?.allowAmbiguousDollar);
  return /^[A-Z]{3}$/.test(value) && VALID_ISO4217_CURRENCIES.has(value);
}

export function currencyExponent(currency: string | null | undefined): number | null {
  const raw = String(currency || "").trim();
  if (!raw) return null;
  if (raw === "$") return 2;
  const code = raw.toUpperCase();
  if (!isValidIso4217Currency(code)) return null;
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  try {
    const digits = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
    }).resolvedOptions().maximumFractionDigits;
    if (digits === 0 || digits === 2 || digits === 3) return digits;
  } catch {
    // Default to standard 2 minor units.
  }
  return 2;
}

/** Exact decimal wire string -> BigInt minor units without touching binary floats. */
export function parseDecimalToMinorBigInt(
  amount: string | null | undefined,
  currency: string | null | undefined,
): bigint | null {
  if (typeof amount !== "string" || !DECIMAL_AMOUNT_PATTERN.test(amount)) return null;
  const exponent = currencyExponent(currency);
  if (exponent === null) return null;
  const [whole, fraction = ""] = amount.split(".");
  if (fraction.length > exponent) {
    // Never silently drop nonzero fractional precision beyond the currency's minor unit.
    if (!/^0+$/.test(fraction.slice(exponent))) return null;
  }
  const scaledFraction = fraction.slice(0, exponent).padEnd(exponent, "0");
  const factor = 10n ** BigInt(exponent);
  return BigInt(whole!) * factor + (exponent === 0 ? 0n : BigInt(scaledFraction));
}

/** Format a non-negative BigInt minor-unit value back to its exact canonical decimal string. */
export function formatMinorBigInt(value: bigint, currency: string): string {
  const exponent = currencyExponent(currency) ?? 2;
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const sign = negative ? "-" : "";
  if (exponent === 0) return `${sign}${abs.toString()}`;
  const factor = 10n ** BigInt(exponent);
  const whole = abs / factor;
  const frac = (abs % factor).toString().padStart(exponent, "0");
  return `${sign}${whole.toString()}.${frac}`;
}

/** Whole minor units, or null when the amount or currency is unknown. Unknown stays unknown. */
export function toMinor(
  amount: number | null | undefined,
  currency: string | null | undefined,
): number | null {
  const exponent = currencyExponent(currency);
  if (exponent === null || typeof amount !== "number" || !Number.isFinite(amount)) return null;
  return Math.round(amount * 10 ** exponent);
}

/**
 * Exact minor units preferring the decimal wire string (`parseDecimalToMinorBigInt`)
 * before falling back to binary float `toMinor`, preventing IEEE-754 drift.
 */
export function toMinorPreferDecimal(
  amount: number | null | undefined,
  amountDecimal: string | null | undefined,
  currency: string | null | undefined,
): number | null {
  if (amountDecimal) {
    const exact = parseDecimalToMinorBigInt(amountDecimal, currency);
    if (exact !== null) {
      const asNum = Number(exact);
      if (Number.isSafeInteger(asNum)) return asNum;
    }
  }
  return toMinor(amount, currency);
}

/** Locale-appropriate minor-unit currency display ("en-IN" for INR, standard grouping otherwise). */
export function formatMinor(minor: number, currency: string): string {
  const raw = currency.trim();
  if (raw === "$") {
    const major = minor / 100;
    const formatted = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: Number.isInteger(major) ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(major);
    return `$${formatted}`;
  }
  const code = raw.toUpperCase();
  const exponent = currencyExponent(code) ?? 2;
  const major = minor / 10 ** exponent;
  const locale = code === "INR" ? "en-IN" : "en-US";
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: code,
      minimumFractionDigits: Number.isInteger(major) ? 0 : exponent,
      maximumFractionDigits: exponent,
    }).format(major);
  } catch {
    return `${major.toFixed(exponent)} ${code}`;
  }
}

export function formatMajorCompact(
  amount: number | null | undefined,
  currency: string | null | undefined,
  amountDecimal?: string | null,
): string | null {
  const rawCurrency = String(currency || "").trim();
  if (!rawCurrency) return null;
  if (rawCurrency === "$") {
    const parsed =
      amountDecimal && DECIMAL_AMOUNT_PATTERN.test(amountDecimal)
        ? Number(amountDecimal)
        : amount;
    if (typeof parsed !== "number" || !Number.isFinite(parsed)) return null;
    const formatted = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: Number.isInteger(parsed) ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(parsed);
    return `$${formatted}`;
  }
  if (amountDecimal && DECIMAL_AMOUNT_PATTERN.test(amountDecimal)) {
    const minorBig = parseDecimalToMinorBigInt(amountDecimal, rawCurrency);
    if (minorBig !== null) {
      const asNum = Number(minorBig);
      if (Number.isSafeInteger(asNum)) return formatMinor(asNum, rawCurrency);
    }
  }
  const minor = toMinor(amount, rawCurrency);
  return minor === null ? null : formatMinor(minor, rawCurrency);
}
