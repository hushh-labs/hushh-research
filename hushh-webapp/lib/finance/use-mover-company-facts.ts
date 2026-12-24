"use client";

import { useEffect, useState } from "react";
import { ApiService, type KaiMarketCompanyFacts } from "@/lib/services/api-service";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";

type Market = "US" | "IN";
// Matches the public company-facts route's stale-data window.
const MAX_SAVED_AGE_MS = 24 * 60 * 60 * 1000;
const PARTIAL_RETRY_MS = 30_000;

function withinRetention(facts: KaiMarketCompanyFacts, cacheAgeMs: number) {
  const observedAt = Date.parse(facts.retrieved_at ?? "");
  return cacheAgeMs <= MAX_SAVED_AGE_MS &&
    (!Number.isFinite(observedAt) || Date.now() - observedAt <= MAX_SAVED_AGE_MS);
}

function matchesListing(facts: KaiMarketCompanyFacts | undefined, symbol: string, market: Market): facts is KaiMarketCompanyFacts {
  if (!facts || facts.symbol !== symbol || facts.unavailable) return false;
  // Older servers ignored the market query and may return a US listing with the same ticker.
  if (market === "IN") return facts.market === "IN" && facts.provider_symbol === symbol + ".NS";
  if (facts.market && facts.market !== "US") return false;
  return !facts.provider_symbol || facts.provider_symbol.replace(/\.([AB])$/, "-$1") === symbol.replace(/\.([AB])$/, "-$1");
}

export function useMoverCompanyFacts(userId: string | null | undefined, market: Market, symbol: string | undefined) {
  const cache = CacheService.getInstance();
  const key = userId && symbol ? CACHE_KEYS.KAI_MARKET_COMPANY_FACTS(userId, market, symbol) : null;
  const snapshot = key ? cache.peek<KaiMarketCompanyFacts>(key) : null;
  const [result, setResult] = useState<{ key: string | null; settled: boolean }>({ key, settled: false });
  if (result.key !== key) setResult({ key, settled: false });

  useEffect(() => {
    if (!key || !symbol || !userId) return;
    const previous = cache.peek<KaiMarketCompanyFacts>(key);
    if (previous?.isFresh) return;
    const request = new AbortController();
    ApiService.getKaiMarketCompanyFacts({ userId, symbols: [symbol], market, signal: request.signal })
      .then(values => {
        if (request.signal.aborted) return;
        const facts = values[symbol];
        if (matchesListing(facts, symbol, market)) {
          // Keep one coherent observation, including its original provider time.
          const keepFull = facts.partial && previous && withinRetention(previous.data, previous.ageMs) &&
            !previous.data.partial && (previous.data.summary || previous.data.financial_period_end);
          if (!keepFull) cache.set(key, facts, facts.partial || facts.stale ? PARTIAL_RETRY_MS : undefined);
        }
        setResult({ key, settled: true });
      })
      .catch(() => { if (!request.signal.aborted) setResult({ key, settled: true }); });
    return () => request.abort();
  }, [cache, key, market, symbol, userId]);

  const saved = snapshot && withinRetention(snapshot.data, snapshot.ageMs) ? snapshot.data : undefined;
  return {
    facts: saved && snapshot?.isStale ? { ...saved, stale: true } : saved,
    loading: Boolean(key && !(result.key === key && result.settled) && !snapshot?.isFresh),
  };
}
