import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { formatImportNumber } from "./extraction-progress";

const CURRENCY_SYMBOL_MAP: Record<string, string> = {
  "$": "USD",
  "US$": "USD",
  "USD$": "USD",
  "€": "EUR",
  "£": "GBP",
  "₹": "INR",
  "RS": "INR",
  "RS.": "INR",
  "INR": "INR",
  "¥": "JPY",
  "CA$": "CAD",
  "C$": "CAD",
  "A$": "AUD",
  "AU$": "AUD",
  "S$": "SGD",
  "HK$": "HKD",
  "CHF": "CHF",
};

export function statementCurrencyCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim().toUpperCase();
  if (!raw) return undefined;
  if (CURRENCY_SYMBOL_MAP[raw]) return CURRENCY_SYMBOL_MAP[raw];
  return /^[A-Z]{3}$/.test(raw) ? raw : undefined;
}

/** Preserve unlabelled source amounts and format known currencies in their recorded unit. */
export function formatReviewMoney(value?: number | null, currency?: string | null): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const code = statementCurrencyCode(currency);
  return code ? formatSavedPortfolioMoney(value, code) : formatImportNumber(value) ?? "—";
}
