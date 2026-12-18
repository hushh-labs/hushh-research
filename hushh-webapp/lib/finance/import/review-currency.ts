import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { formatImportNumber } from "./extraction-progress";

export function statementCurrencyCode(value: unknown): string | undefined {
  const code = typeof value === "string" ? value.trim().toUpperCase() : undefined;
  return code && /^[A-Z]{3}$/.test(code) ? code : undefined;
}

/** Preserve unlabelled source amounts and format known currencies in their recorded unit. */
export function formatReviewMoney(value?: number | null, currency?: string | null): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const code = statementCurrencyCode(currency);
  return code ? formatSavedPortfolioMoney(value, code) : formatImportNumber(value) ?? "—";
}
