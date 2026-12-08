import { formatCurrency } from "@/lib/kai/market-value-format";
import { formatImportNumber } from "./extraction-progress";

export function statementCurrencyCode(value: unknown): string | undefined {
  const code = typeof value === "string" ? value.trim().toUpperCase() : undefined;
  return code && /^[A-Z]{3}$/.test(code) ? code : undefined;
}

/** Preserve unlabelled source amounts and apply the market preference only to known units. */
export function formatReviewMoney(value?: number | null, currency?: string | null): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const code = statementCurrencyCode(currency);
  return code ? formatCurrency(value, code) : formatImportNumber(value) ?? "—";
}
