import { type KaiHomeInsightsV2 } from "@/lib/services/api-service";
import { KaiMarketHomeResourceService } from "@/lib/finance/finance-market-home-resource";
import { CacheService } from "@/lib/services/cache-service";
import { peekCachedPublicStockQuote } from "@/lib/finance/public-quote-cache";
import { inferListingCurrency } from "@/lib/finance/market-value-format";
import { isMarketSessionOpen } from "@/lib/finance/use-live-market-quotes";
import {
  loadPublicStockQuote,
  type PublicStockQuote,
} from "@/lib/services/public-stock-quote";

export type TickerMarketSnapshot = {
  ticker: string;
  last_price: number | null;
  change_pct: number | null;
  observed_at: string | null;
  source: string;
  company_name?: string;
  currency?: string;
};

type SnapshotCandidate = Omit<TickerMarketSnapshot, "ticker" | "last_price"> & { last_price: number };

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value.replace(/[$,\s]/g, ""));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toEpoch(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pickLatestCandidate(
  current: SnapshotCandidate | null,
  candidate: SnapshotCandidate
): SnapshotCandidate {
  if (!current) return candidate;
  const currentEpoch = toEpoch(current.observed_at);
  const candidateEpoch = toEpoch(candidate.observed_at);
  if (candidateEpoch > currentEpoch) return candidate;
  if (candidateEpoch === currentEpoch && candidate.last_price !== current.last_price) {
    return candidate;
  }
  if (
    candidateEpoch === currentEpoch &&
    current.change_pct === null &&
    candidate.change_pct !== null
  ) {
    return candidate;
  }
  return current;
}

function collectRowCandidate(params: {
  ticker: string;
  source: string;
  symbol: unknown;
  price: unknown;
  changePct?: unknown;
  observedAt?: unknown;
  companyName?: string;
}): SnapshotCandidate | null {
  const symbol = String(params.symbol || "")
    .trim()
    .toUpperCase();
  if (!symbol || symbol !== params.ticker) return null;

  const price = toFiniteNumber(params.price);
  if (price === null || price <= 0) return null;

  const observedAtRaw = String(params.observedAt || "").trim();
  const observedAt = observedAtRaw || null;

  return {
    last_price: price,
    change_pct: toFiniteNumber(params.changePct),
    observed_at: observedAt,
    source: params.source,
    ...(params.companyName?.trim() ? { company_name: params.companyName.trim() } : {}),
  };
}

export function readAnalysisMarketSnapshot(value: unknown, ticker: string): TickerMarketSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const quote = value as Record<string, unknown>;
  const price = toFiniteNumber(quote.last_price) ?? toFiniteNumber(quote.price);
  if (price === null || price <= 0) return null;
  const changePct =
    toFiniteNumber(quote.change_pct) ??
    toFiniteNumber(quote.change_percent_today) ??
    toFiniteNumber(quote.change_percent);
  const observedCandidate = [quote.observed_at, quote.as_of, quote.quoted_at].find(
    (entry): entry is string => typeof entry === "string" && toEpoch(entry) > 0,
  );
  return {
    ticker: ticker.trim().toUpperCase(),
    last_price: price,
    change_pct: changePct,
    observed_at: observedCandidate ?? null,
    source: typeof quote.source === "string" ? quote.source : "decision_payload.market_snapshot",
    currency: typeof quote.currency === "string" ? quote.currency.toUpperCase() : undefined,
  };
}

export function extractTickerMarketSnapshotFromKaiHome(
  payload: KaiHomeInsightsV2 | null | undefined,
  ticker: string
): TickerMarketSnapshot | null {
  if (!payload || typeof payload !== "object") return null;
  const normalizedTicker = String(ticker || "")
    .trim()
    .toUpperCase();
  if (!normalizedTicker) return null;

  let best: SnapshotCandidate | null = null;

  const watchlist = Array.isArray(payload.watchlist) ? payload.watchlist : [];
  for (const row of watchlist) {
    const candidate = collectRowCandidate({
      ticker: normalizedTicker,
      source: "market_home.watchlist",
      symbol: row?.symbol,
      price: row?.price,
      changePct: row?.change_pct,
      observedAt: row?.as_of,
      companyName: row?.company_name,
    });
    if (candidate) best = pickLatestCandidate(best, candidate);
  }

  const spotlights = Array.isArray(payload.spotlights) ? payload.spotlights : [];
  for (const row of spotlights) {
    const candidate = collectRowCandidate({
      ticker: normalizedTicker,
      source: "market_home.spotlights",
      symbol: row?.symbol,
      price: row?.price,
      changePct: row?.change_pct,
      observedAt: row?.as_of,
      companyName: row?.company_name,
    });
    if (candidate) best = pickLatestCandidate(best, candidate);
  }

  const moversBuckets = [
    ...(Array.isArray(payload.movers?.active) ? payload.movers.active : []),
    ...(Array.isArray(payload.movers?.gainers) ? payload.movers.gainers : []),
    ...(Array.isArray(payload.movers?.losers) ? payload.movers.losers : []),
  ];
  for (const row of moversBuckets) {
    const candidate = collectRowCandidate({
      ticker: normalizedTicker,
      source: "market_home.movers",
      symbol: row?.symbol,
      price: row?.price,
      changePct: row?.change_pct,
      observedAt: row?.as_of,
      companyName: row?.company_name,
    });
    if (candidate) best = pickLatestCandidate(best, candidate);
  }

  const pickRows = [
    ...(Array.isArray(payload.renaissance_list) ? payload.renaissance_list : []),
    ...(Array.isArray(payload.pick_rows) ? payload.pick_rows : []),
  ];
  for (const row of pickRows) {
    const rowSymbol = row?.quote_symbol || row?.symbol;
    const candidate = collectRowCandidate({
      ticker: normalizedTicker,
      source: "market_home.picks",
      symbol: rowSymbol,
      price: row?.price,
      changePct: row?.change_pct,
      observedAt: ("quoted_at" in row ? row.quoted_at : null) ?? row?.as_of,
      companyName: row?.company_name,
    });
    if (candidate) best = pickLatestCandidate(best, candidate);
  }

  if (!best) return null;
  return {
    ticker: normalizedTicker,
    ...best,
  };
}

export function publicQuoteToMarketSnapshot(
  quote: PublicStockQuote | null | undefined,
  ticker: string,
): TickerMarketSnapshot | null {
  const normalizedTicker = String(ticker || "").trim().toUpperCase();
  if (!normalizedTicker || !quote) return null;
  const quoteSymbol = String(quote.symbol || "").trim().toUpperCase();
  if (quoteSymbol && quoteSymbol !== normalizedTicker) return null;
  if (typeof quote.price !== "number" || !Number.isFinite(quote.price) || quote.price <= 0) {
    return null;
  }
  return {
    ticker: normalizedTicker,
    last_price: quote.price,
    change_pct:
      typeof quote.changePct === "number" && Number.isFinite(quote.changePct)
        ? quote.changePct
        : null,
    observed_at:
      typeof quote.quotedAt === "string" && toEpoch(quote.quotedAt) ? quote.quotedAt : null,
    source: quote.source || "public_market_quotes",
    currency: inferListingCurrency(normalizedTicker),
  };
}

export function getLatestMarketSnapshotFromCache(
  userId: string,
  ticker: string
): TickerMarketSnapshot | null {
  const cache = CacheService.getInstance();
  const prefix = `kai_market_home_${userId}_`;
  let best: TickerMarketSnapshot | null = publicQuoteToMarketSnapshot(
    peekCachedPublicStockQuote(ticker),
    ticker,
  );
  for (const key of cache.getStats().keys) {
    if (!key.startsWith(prefix)) continue;
    const payload = cache.get<KaiHomeInsightsV2>(key);
    if (!payload) continue;
    const candidate = extractTickerMarketSnapshotFromKaiHome(payload, ticker);
    if (!candidate || candidate.last_price === null || candidate.last_price <= 0) continue;
    if (!best) {
      best = candidate;
      continue;
    }
    best = pickPreferredMarketSnapshot(best, candidate, ticker);
  }
  return best;
}

export async function fetchLatestMarketSnapshot(
  params: {
    userId: string;
    ticker: string;
    vaultOwnerToken: string;
    daysBack?: number;
  }
): Promise<TickerMarketSnapshot | null> {
  const normalizedTicker = String(params.ticker || "").trim().toUpperCase();
  if (!normalizedTicker) return null;

  const controller = new AbortController();
  const marketRegion = inferListingCurrency(normalizedTicker) === "INR" ? "IN" : "US";
  const quoteReader =
    isMarketSessionOpen(marketRegion) && loadPublicStockQuote.live
      ? loadPublicStockQuote.live
      : loadPublicStockQuote;

  const [homeResult, publicQuoteResult] = await Promise.allSettled([
    KaiMarketHomeResourceService.getStaleFirst({
      userId: params.userId,
      vaultOwnerToken: params.vaultOwnerToken,
      symbols: [normalizedTicker],
      daysBack: params.daysBack ?? 7,
      forceRefresh: false,
      backgroundRefresh: true,
      allowDefaultNetworkFallback: false,
    }),
    quoteReader(normalizedTicker, controller.signal),
  ]);

  const homeSnapshot =
    homeResult.status === "fulfilled"
      ? extractTickerMarketSnapshotFromKaiHome(homeResult.value, normalizedTicker)
      : null;
  const publicSnapshot =
    publicQuoteResult.status === "fulfilled"
      ? publicQuoteToMarketSnapshot(publicQuoteResult.value, normalizedTicker)
      : null;

  return pickPreferredMarketSnapshot(homeSnapshot, publicSnapshot, normalizedTicker);
}

export function marketSnapshotForTicker(
  snapshot: TickerMarketSnapshot | null,
  ticker: string,
): TickerMarketSnapshot | null {
  return snapshot?.ticker === ticker.trim().toUpperCase() ? snapshot : null;
}

function isLivePublicQuoteSource(source: string | null | undefined): boolean {
  const clean = String(source || "").trim().toLowerCase();
  return (
    clean === "public_quote" ||
    clean === "public_market_quotes" ||
    clean.startsWith("yahoo") ||
    clean.startsWith("live_quote")
  );
}

export function pickPreferredMarketSnapshot(
  current: TickerMarketSnapshot | null,
  candidate: TickerMarketSnapshot | null,
  ticker: string,
): TickerMarketSnapshot | null {
  current = marketSnapshotForTicker(current, ticker);
  candidate = marketSnapshotForTicker(candidate, ticker);
  if (!candidate || candidate.last_price === null || candidate.last_price <= 0) {
    return current;
  }
  if (!current || current.last_price === null || current.last_price <= 0) {
    return candidate;
  }
  // Keep one unified live spot price across Stocks list, Quick View, Analysis header,
  // Price Comparison, and Holdings (N5): a live public quote supersedes older saved
  // analysis snapshots, while a freshly completed analysis (< 10 min old) with a strictly
  // newer timestamp keeps header and summary aligned to the exact penny.
  const currentEpoch = toEpoch(current.observed_at);
  const candidateEpoch = toEpoch(candidate.observed_at);
  const recentWindowMs = 10 * 60 * 1000;
  const nowMs = Date.now();
  const currentIsLivePublic = isLivePublicQuoteSource(current.source);
  const candidateIsLivePublic = isLivePublicQuoteSource(candidate.source);
  if (candidateIsLivePublic && !currentIsLivePublic) {
    const sameLiveWindow =
      currentEpoch > 0 &&
      candidateEpoch > 0 &&
      Math.abs(currentEpoch - candidateEpoch) <= recentWindowMs &&
      nowMs - currentEpoch <= recentWindowMs;
    if (sameLiveWindow && currentEpoch > candidateEpoch) return current;
    return candidate;
  }
  if (currentIsLivePublic && !candidateIsLivePublic) {
    const sameLiveWindow =
      currentEpoch > 0 &&
      candidateEpoch > 0 &&
      Math.abs(candidateEpoch - currentEpoch) <= recentWindowMs &&
      nowMs - candidateEpoch <= recentWindowMs;
    if (sameLiveWindow && candidateEpoch > currentEpoch) return candidate;
    return current;
  }

  if (candidateEpoch > currentEpoch) return candidate;
  if (candidateEpoch === currentEpoch && candidate.last_price !== current.last_price) {
    return candidate;
  }
  if (
    candidateEpoch === currentEpoch &&
    current.change_pct === null &&
    candidate.change_pct !== null
  ) {
    return candidate;
  }
  return current;
}
