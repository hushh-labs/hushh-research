"use client";

import { useCallback, useEffect, useMemo } from "react";
import type { StockPriceHistory } from "@/lib/finance/price-history";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { ApiService } from "@/lib/services/api-service";
import { CACHE_KEYS, CACHE_TTL, CacheService } from "@/lib/services/cache-service";

export type StockHistoryLoader = {
  (symbol: string, signal: AbortSignal, force?: boolean): Promise<StockPriceHistory>;
  peek?: (symbol: string) => StockPriceHistory | undefined;
  prefetch?: (symbol: string) => void;
  intraday?: (symbol: string, signal: AbortSignal) => Promise<StockPriceHistory>;
};

type Market = "US" | "IN";
const MAX_STALE_AGE = 24 * 60 * 60 * 1000;

export function createStockHistoryResource(userId: string, market: Market) {
  const cache = CacheService.getInstance();
  const pending = new Map<string, { controller: AbortController; promise: Promise<StockPriceHistory> }>();
  const key = (symbol: string) => CACHE_KEYS.KAI_STOCK_HISTORY(userId, market, symbol);

  function peek(symbol: string) {
    const snapshot = cache.peek<StockPriceHistory>(key(symbol));
    if (!snapshot || snapshot.ageMs > MAX_STALE_AGE) return undefined;
    if (snapshot.isStale && snapshot.data.points.length < 2) return undefined;
    const retrieved = Date.parse(snapshot.data.retrievedAt ?? "");
    if (snapshot.data.stale && Number.isFinite(retrieved) && Date.now() - retrieved > MAX_STALE_AGE) return undefined;
    return { ...snapshot.data, cached: true, stale: snapshot.isStale || snapshot.data.stale };
  }

  function read(symbol: string, force = false): Promise<StockPriceHistory> {
    const existing = pending.get(symbol);
    if (existing) return existing.promise;
    const saved = peek(symbol);
    if (!force && saved && cache.peek(key(symbol))?.isFresh) return Promise.resolve(saved);
    const controller = new AbortController();
    const promise = ApiService.getKaiStockPriceHistory(userId, symbol, controller.signal, market)
      .then(history => {
        controller.signal.throwIfAborted();
        if (history.points.length >= 2) {
          cache.set(key(symbol), history, CACHE_TTL.SHORT);
        } else if (saved && saved.points.length >= 2 && history.unavailableReason !== "unsupported_symbol") {
          return { ...saved, stale: true };
        } else if (history.unavailableReason === "insufficient_observations" || history.unavailableReason === "unsupported_symbol") {
          cache.set(key(symbol), history, CACHE_TTL.SHORT);
        }
        return history;
      })
      .catch(error => {
        if (!controller.signal.aborted && saved && saved.points.length >= 2) return { ...saved, stale: true };
        throw error;
      })
      .finally(() => {
        if (pending.get(symbol)?.controller === controller) pending.delete(symbol);
      });
    pending.set(symbol, { controller, promise });
    return promise;
  }

  const load: StockHistoryLoader = (symbol, signal, force) => {
    signal.throwIfAborted();
    return read(symbol, force);
  };
  load.peek = peek;
  load.intraday = (symbol, signal) =>
    ApiService.getKaiStockPriceHistory(userId, symbol, signal, market, "1d");
  load.prefetch = symbol => {
    if (pending.size >= 2 || document.visibilityState === "hidden" || !isNetworkOnline()) return;
    if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
    void read(symbol).catch(() => {}); // Selecting the row can retry a failed speculative load.
  };
  return {
    load,
    cancel() {
      for (const entry of pending.values()) entry.controller.abort();
      pending.clear();
    },
  };
}

export function useStockHistoryLoader(userId: string | null | undefined, market: Market = "US") {
  const resource = useMemo(() => userId ? createStockHistoryResource(userId, market) : null, [userId, market]);
  useEffect(() => () => resource?.cancel(), [resource]);
  return resource?.load;
}

/** Only the leading visible rows warm automatically. Other rows warm on pointer or keyboard intent. */
export function useVisibleHistoryPreview(loader?: StockHistoryLoader) {
  return useCallback((row: HTMLButtonElement | null) => {
    if (!row || !loader?.prefetch || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      const symbol = row.dataset.historySymbol;
      if (symbol) loader.prefetch?.(symbol);
      observer.disconnect();
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [loader]);
}

export function historyRowIntent(loader: StockHistoryLoader | undefined, symbol: string) {
  if (!loader?.prefetch) return {};
  const warm = () => loader.prefetch?.(symbol);
  return { onPointerEnter: warm, onPointerDown: warm, onFocus: warm };
}
