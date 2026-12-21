import type { RecentReceiptRow } from "@/lib/profile/gmail-receipt-presentation";
import {
  fnv1aHash,
  resolveReceiptIconHint,
  sanitizeCategoryLabel,
  type ReceiptIconHint,
} from "./receipt-category-contract";
import { receiptMoneyKind } from "./receipt-month-summary";
import { parseReceiptDate } from "./receipt-date";

export const DATE_FILTERS = [
  { value: "all", label: "All dates" },
  { value: "last_30_days", label: "Last 30 days" },
  { value: "last_3_months", label: "Last 3 months" },
  { value: "this_year", label: "This year" },
  { value: "earlier", label: "Earlier" },
] as const;

export const TYPE_FILTERS = [
  { value: "all", label: "All types" },
  { value: "paid", label: "Paid" },
  { value: "filed", label: "Filed" },
  { value: "recurring", label: "Recurring" },
  { value: "refunds", label: "Refunds" },
  { value: "overdue", label: "Overdue" },
  { value: "upcoming", label: "Upcoming" },
  { value: "failed", label: "Payment failed" },
  { value: "cancelled", label: "Cancelled" },
] as const;

export type DateFilter = (typeof DATE_FILTERS)[number]["value"];
export type TypeFilter = (typeof TYPE_FILTERS)[number]["value"];

export interface ReceiptFilterSelection {
  date: DateFilter;
  type: TypeFilter;
  category?: string;
}

export interface DynamicCategoryFilterOption {
  value: string;
  label: string;
  count: number;
  iconHint: ReceiptIconHint;
}

export const DEFAULT_FILTERS: ReceiptFilterSelection = {
  date: "all",
  type: "all",
  category: "all",
};
const STORAGE_KEY = "hushh.mail.receipts.filters.v3";
const LEGACY_STORAGE_KEY = "hushh.mail.receipts.filters.v2";

function oneOf<T extends string>(options: readonly { value: T }[], value: unknown, fallback: T): T {
  return options.some((option) => option.value === value) ? (value as T) : fallback;
}

function parseCategoryFilter(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value === "all") return "all";
  return sanitizeCategoryLabel(value) ?? "all";
}

/**
 * Reads any earlier selection. The old unsupported "due" option, a value from a
 * newer build, or malformed data falls back to "all" instead of an empty list.
 */
export function parseFilterSelection(raw: unknown): ReceiptFilterSelection {
  const value = typeof raw === "string" ? safeJson(raw) : raw;
  if (value === "due" || value === "paid" || value === "overdue" || value === "upcoming" || value === "cancelled") {
    // Pre-redesign builds stored a single status string.
    return { date: "all", type: oneOf(TYPE_FILTERS, value, "all"), category: "all" };
  }
  if (!value || typeof value !== "object") return DEFAULT_FILTERS;
  const record = value as Record<string, unknown>;
  return {
    date: oneOf(DATE_FILTERS, record.date, "all"),
    type: oneOf(TYPE_FILTERS, record.type, "all"),
    category: parseCategoryFilter(record.category),
  };
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function scopedFilterStorageKey(scopeKey: string | null | undefined): string | null {
  const normalized = String(scopeKey || "").trim();
  if (!normalized) return null;
  return `${STORAGE_KEY}:${fnv1aHash(normalized).toString(36)}`;
}

export function loadFilterSelection(scopeKey?: string | null): ReceiptFilterSelection {
  try {
    const scopedKey = scopedFilterStorageKey(scopeKey);
    if (scopedKey) {
      const scopedRaw = window.sessionStorage.getItem(scopedKey);
      if (scopedRaw !== null) {
        return parseFilterSelection(scopedRaw);
      }
      const legacy = window.sessionStorage.getItem(LEGACY_STORAGE_KEY);
      if (legacy !== null) {
        const parsed = parseFilterSelection(legacy);
        return { date: parsed.date, type: parsed.type, category: "all" };
      }
      return DEFAULT_FILTERS;
    }
    const raw =
      window.sessionStorage.getItem(STORAGE_KEY) ??
      window.sessionStorage.getItem(LEGACY_STORAGE_KEY);
    const parsed = parseFilterSelection(raw);
    // Unscoped reads must never expose another owner's custom category filter.
    return { date: parsed.date, type: parsed.type, category: "all" };
  } catch {
    return DEFAULT_FILTERS;
  }
}

export function saveFilterSelection(
  selection: ReceiptFilterSelection,
  scopeKey?: string | null,
): void {
  try {
    const scopedKey = scopedFilterStorageKey(scopeKey);
    if (scopedKey) {
      window.sessionStorage.setItem(
        scopedKey,
        JSON.stringify({
          date: selection.date,
          type: selection.type,
          category: selection.category ?? "all",
        }),
      );
      window.sessionStorage.removeItem(STORAGE_KEY);
      return;
    }
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        date: selection.date,
        type: selection.type,
        category: "all",
      }),
    );
  } catch {
    // Private mode or blocked storage: the selection simply is not remembered.
  }
}

export function buildDynamicCategoryOptions(
  rows: readonly RecentReceiptRow[],
): DynamicCategoryFilterOption[] {
  const counts = new Map<string, DynamicCategoryFilterOption>();
  for (const row of rows) {
    const label =
      row.category === "Other" || !row.category ? "Uncategorized" : row.category;
    const key = label.toLowerCase();
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, {
        value: label,
        label,
        count: 1,
        iconHint: resolveReceiptIconHint(row.iconHint, label),
      });
    }
  }
  return [...counts.values()].sort(
    (a, b) => b.count - a.count || a.label.localeCompare(b.label),
  );
}

function matchesType(row: RecentReceiptRow, type: TypeFilter, filed?: ReadonlySet<string>): boolean {
  const kind = receiptMoneyKind(row);
  switch (type) {
    case "all": return true;
    case "filed": return row.sourceReceiptKeys.some(key => filed?.has(key));
    case "paid": return row.status === "paid" || row.status === "delivered" || kind === "payment";
    case "recurring": return row.recurrence === "recurring";
    case "refunds": return kind === "refund";
    case "overdue": return row.status === "overdue";
    case "upcoming": return row.status === "renewal_due" || row.status === "trial" || row.attentionState === "coming_up";
    case "failed": return kind === "failed";
    case "cancelled": return kind === "cancelled";
  }
}

function matchesDate(row: RecentReceiptRow, date: DateFilter, now: Date): boolean {
  if (date === "all") return true;
  const time = row.receiptDate ? parseReceiptDate(row.receiptDate).getTime() : NaN;
  if (Number.isNaN(time)) return false;
  const day = 86_400_000;
  const age = now.getTime() - time;
  if (date === "last_30_days") return age <= 30 * day;
  if (date === "last_3_months") return age <= 92 * day;
  if (date === "this_year") return new Date(time).getFullYear() === now.getFullYear();
  return age > 92 * day;
}

function matchesCategory(row: RecentReceiptRow, category: string | undefined): boolean {
  if (!category || category === "all") return true;
  const rowLabel = row.category === "Other" || !row.category ? "Uncategorized" : row.category;
  return rowLabel.toLowerCase() === category.toLowerCase();
}

export function filterReceiptRows(
  rows: readonly RecentReceiptRow[],
  selection: ReceiptFilterSelection,
  query: string,
  now: Date = new Date(),
  filed?: ReadonlySet<string>,
): RecentReceiptRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter(
    (row) =>
      matchesType(row, selection.type, filed) &&
      matchesDate(row, selection.date, now) &&
      matchesCategory(row, selection.category) &&
      (!needle || row.searchText.toLowerCase().includes(needle)),
  );
}
