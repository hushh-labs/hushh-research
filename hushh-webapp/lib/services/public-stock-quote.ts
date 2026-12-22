import { ApiService } from "@/lib/services/api-service";
import {
  peekCachedPublicStockQuote,
  publishPublicStockQuotes,
} from "@/lib/finance/public-quote-cache";

export interface PublicStockQuote {
  symbol: string;
  price: number;
  changePct: number | null;
  quotedAt: string | null;
  source: string | null;
  stale: boolean;
  delayed: boolean;
  sparkline?: number[];
  sparklinePoints?: Array<{ t: number; p: number }>;
}
export type StockQuoteLoader = ((
  symbol: string,
  signal: AbortSignal,
) => Promise<PublicStockQuote | null>) & {
  live?: (symbol: string, signal: AbortSignal) => Promise<PublicStockQuote | null>;
};

const VALID_QUOTE_SYMBOL_RE = /^[\^A-Z][A-Z0-9.-]{0,15}$/;
const UNAVAILABLE_QUOTE_TTL_MS = 10 * 60 * 1000;
const unavailableQuotes = new Map<string, number>();

function isRecentlyUnavailable(symbol: string, now: number): boolean {
  const expiresAt = unavailableQuotes.get(symbol);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    unavailableQuotes.delete(symbol);
    return false;
  }
  return true;
}

export function clearUnavailablePublicStockQuotesForTests(): void {
  unavailableQuotes.clear();
}

function parseQuoteRow(row: Record<string, unknown>, fallbackSymbol: string): PublicStockQuote | null {
  if (typeof row.price !== "number" || !Number.isFinite(row.price) || row.price <= 0) {
    return null;
  }
  const symbol = typeof row.symbol === "string" && row.symbol.trim() ? row.symbol.trim().toUpperCase() : fallbackSymbol;
  const rawSparkline = Array.isArray(row.sparkline)
    ? row.sparkline.filter((val): val is number => typeof val === "number" && Number.isFinite(val) && val > 0)
    : undefined;
  const rawPoints = Array.isArray(row.sparkline_points)
    ? row.sparkline_points.filter(
        (pt): pt is { t: number; p: number } =>
          Boolean(pt) &&
          typeof pt === "object" &&
          typeof (pt as { t?: unknown }).t === "number" &&
          Number.isFinite((pt as { t: number }).t) &&
          typeof (pt as { p?: unknown }).p === "number" &&
          Number.isFinite((pt as { p: number }).p) &&
          (pt as { p: number }).p > 0,
      )
    : undefined;

  return {
    symbol,
    price: row.price,
    changePct: typeof row.change_pct === "number" && Number.isFinite(row.change_pct) ? row.change_pct : null,
    quotedAt: typeof row.quoted_at === "string" && Number.isFinite(Date.parse(row.quoted_at)) ? row.quoted_at : null,
    source: typeof row.source === "string" ? row.source : null,
    stale: row.is_stale === true,
    delayed: row.is_delayed === true,
    ...(rawSparkline && rawSparkline.length >= 2 ? { sparkline: rawSparkline } : {}),
    ...(rawPoints && rawPoints.length >= 2 ? { sparklinePoints: rawPoints } : {}),
  };
}

/** Batch public quotes for active market strips, movers, and open detail views. */
export async function loadPublicStockQuotesBatch(
  symbols: string[],
  signal?: AbortSignal,
  live = false,
): Promise<Record<string, PublicStockQuote>> {
  const now = Date.now();
  const cleaned = Array.from(
    new Set(
      symbols
        .map((item) => String(item || "").trim().toUpperCase())
        .filter((item) => VALID_QUOTE_SYMBOL_RE.test(item) && !isRecentlyUnavailable(item, now)),
    ),
  ).slice(0, 50);
  if (cleaned.length === 0) return {};

  const params = new URLSearchParams({
    symbols: cleaned.join(","),
    ...(live ? { live: "true" } : {}),
  });
  const response = await ApiService.apiFetch(`/api/market/quotes?${params}`, {
    signal,
    cache: "no-store",
  });
  if (!response.ok) {
    if (response.status === 503 && cleaned.length <= 5) {
      const expiresAt = Date.now() + UNAVAILABLE_QUOTE_TTL_MS;
      for (const sym of cleaned) {
        unavailableQuotes.set(sym, expiresAt);
      }
    }
    throw new Error("Quote unavailable");
  }
  const payload = (await response.json()) as { quotes?: Array<Record<string, unknown>> };
  const map: Record<string, PublicStockQuote> = {};
  if (Array.isArray(payload.quotes)) {
    const parsedRows: PublicStockQuote[] = [];
    for (const item of payload.quotes) {
      if (!item || typeof item !== "object") continue;
      const sym = typeof item.symbol === "string" ? item.symbol.trim().toUpperCase() : "";
      const parsed = sym ? parseQuoteRow(item, sym) : null;
      if (parsed) {
        unavailableQuotes.delete(parsed.symbol);
        parsedRows.push(parsed);
      }
    }
    if (parsedRows.length > 0) {
      publishPublicStockQuotes(parsedRows);
      for (const parsed of parsedRows) {
        map[parsed.symbol] = peekCachedPublicStockQuote(parsed.symbol) ?? parsed;
      }
    }
    const expiresAt = Date.now() + UNAVAILABLE_QUOTE_TTL_MS;
    for (const sym of cleaned) {
      if (!map[sym]) {
        unavailableQuotes.set(sym, expiresAt);
      }
    }
  }
  return map;
}

/** Selected symbol only. The existing public backend cache owns session policy. */
async function readPublicStockQuote(
  symbol: string,
  signal: AbortSignal,
  live = false,
): Promise<PublicStockQuote | null> {
  const normalized = String(symbol || "").trim().toUpperCase();
  if (!VALID_QUOTE_SYMBOL_RE.test(normalized)) return null;
  const batch = await loadPublicStockQuotesBatch([normalized], signal, live);
  return batch[normalized] ?? null;
}

export const loadPublicStockQuote: StockQuoteLoader = Object.assign(
  (symbol: string, signal: AbortSignal) => readPublicStockQuote(symbol, signal, false),
  {
    live: (symbol: string, signal: AbortSignal) => readPublicStockQuote(symbol, signal, true),
  },
);
