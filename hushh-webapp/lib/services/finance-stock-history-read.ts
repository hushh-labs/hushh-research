import { normalizePriceHistory, type StockPriceHistory } from "@/lib/finance/price-history";

export async function readKaiStockHistory(userId: string, symbol: string, token: string,
  apiFetch: (path: string, options: RequestInit) => Promise<Response>, signal?: AbortSignal, market: "US" | "IN" = "US", period: "1d" | "1mo" | "1y" = "1y"): Promise<StockPriceHistory> {
  const query = new URLSearchParams({ symbol, ...(market === "IN" ? { market } : {}), ...(period === "1d" || period === "1y" ? { period } : {}) });
  const response = await apiFetch(`/api/finance/market/history/${encodeURIComponent(userId)}?${query}`, {
    signal, headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 422) return { points: [], stale: true, retrievedAt: null, unavailableReason: "unsupported_symbol" };
  if (!response.ok) throw new Error("Price history could not load");
  const payload = await response.json() as { points?: Array<{ t: number; p: number }>; stale?: boolean; retrieved_at?: string | null; source?: string; cached?: boolean; history_basis?: unknown; unavailable_reason?: StockPriceHistory["unavailableReason"] };
  const points = (Array.isArray(payload.points) ? payload.points : []).filter(point =>
    point && Number.isFinite(point.t) && Number.isFinite(point.p) && point.p > 0 &&
    Number.isFinite(new Date(point.t * 1000).getTime()));
  return { points: normalizePriceHistory(points.map(point => ({ date: new Date(point.t * 1000).toISOString(), value: point.p }))),
    stale: payload.stale === true, retrievedAt: payload.retrieved_at ?? null,
    ...(payload.history_basis === "current_listing" || payload.history_basis === "provider_continuity" ? { historyBasis: payload.history_basis } : {}),
    ...(typeof payload.source === "string" ? { source: payload.source } : {}),
    ...(typeof payload.cached === "boolean" ? { cached: payload.cached } : {}),
    ...(payload.unavailable_reason !== undefined ? { unavailableReason: payload.unavailable_reason } : {}) };
}
