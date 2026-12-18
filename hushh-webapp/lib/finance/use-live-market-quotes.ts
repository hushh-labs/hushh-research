"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { usMarketRefreshSession } from "@/lib/finance/use-market-live-refresh";
import {
  loadPublicStockQuotesBatch,
  type PublicStockQuote,
} from "@/lib/services/public-stock-quote";

const kolkataClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Kolkata",
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Regular NSE/BSE hours: Mon-Fri 09:15-15:30 IST. */
export function indiaMarketRefreshSession(now = Date.now()): string | null {
  const parts = Object.fromEntries(
    kolkataClock.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  if (
    parts.weekday === "Sat" ||
    parts.weekday === "Sun" ||
    minute < 9 * 60 + 15 ||
    minute >= 15 * 60 + 30
  ) {
    return null;
  }
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function isMarketSessionOpen(market: "US" | "IN" = "US", now = Date.now()): boolean {
  return market === "IN"
    ? indiaMarketRefreshSession(now) !== null
    : usMarketRefreshSession(now) !== null;
}

export function formatLiveSecondsAgo(secondsAgo: number | null): string | null {
  if (secondsAgo === null || !Number.isFinite(secondsAgo) || secondsAgo < 0) return null;
  if (secondsAgo <= 1) return "Updated just now";
  if (secondsAgo < 60) return `Updated ${Math.floor(secondsAgo)}s ago`;
  return `Updated ${Math.floor(secondsAgo / 60)}m ago`;
}

export type TickFlashDirection = "up" | "down";

export function useLiveMarketQuotes({
  symbols,
  enabled,
  intervalMs = 15_000,
  trackClock = false,
}: {
  symbols: string[];
  enabled: boolean;
  intervalMs?: number;
  trackClock?: boolean;
}) {
  const symbolsKey = useMemo(
    () =>
      Array.from(
        new Set(
          symbols
            .map((item) => String(item || "").trim().toUpperCase())
            .filter(Boolean),
        ),
      )
        .slice(0, 50)
        .join(","),
    [symbols],
  );

  const [quotes, setQuotes] = useState<Record<string, PublicStockQuote>>({});
  const [flashBySymbol, setFlashBySymbol] = useState<Record<string, TickFlashDirection>>({});
  const [livePointsBySymbol, setLivePointsBySymbol] = useState<
    Record<string, Array<{ t: number; p: number }>>
  >({});
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const prevPricesRef = useRef<Record<string, number>>({});
  const flashTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  useEffect(() => {
    return () => {
      for (const timer of Object.values(flashTimersRef.current)) {
        clearTimeout(timer);
      }
      flashTimersRef.current = {};
    };
  }, []);

  useEffect(() => {
    if (!enabled || !symbolsKey) return;
    let active = true;
    let inFlight = false;
    let failureStreak = 0;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let currentController: AbortController | null = null;
    const requestedSymbols = symbolsKey.split(",");
    const baseDelayMs = Math.max(5_000, intervalMs);
    const maxBackoffMs = 120_000;

    const scheduleNext = () => {
      if (!active) return;
      if (pollTimer !== null) clearTimeout(pollTimer);
      const delay = Math.min(maxBackoffMs, baseDelayMs * Math.pow(2, failureStreak));
      pollTimer = setTimeout(() => {
        void poll();
      }, delay);
    };

    const poll = async () => {
      if (
        !active ||
        inFlight ||
        (typeof document !== "undefined" && document.visibilityState !== "visible") ||
        !isNetworkOnline()
      ) {
        scheduleNext();
        return;
      }
      inFlight = true;
      const controller = new AbortController();
      currentController = controller;
      try {
        const batch = await loadPublicStockQuotesBatch(requestedSymbols, controller.signal, true);
        if (!active || controller.signal.aborted) return;
        failureStreak = 0;
        const observedSec = Math.floor(Date.now() / 1000);
        const nextFlashes: Record<string, TickFlashDirection> = {};

        for (const [sym, quote] of Object.entries(batch)) {
          const prevPrice = prevPricesRef.current[sym];
          if (typeof prevPrice === "number" && Math.abs(quote.price - prevPrice) >= 0.0001) {
            nextFlashes[sym] = quote.price > prevPrice ? "up" : "down";
          }
          prevPricesRef.current[sym] = quote.price;
        }

        if (Object.keys(nextFlashes).length > 0) {
          setFlashBySymbol((current) => ({ ...current, ...nextFlashes }));
          for (const sym of Object.keys(nextFlashes)) {
            if (flashTimersRef.current[sym]) clearTimeout(flashTimersRef.current[sym]);
            flashTimersRef.current[sym] = setTimeout(() => {
              setFlashBySymbol((current) => {
                if (!(sym in current)) return current;
                const copy = { ...current };
                delete copy[sym];
                return copy;
              });
            }, 750);
          }
        }

        setQuotes((current) => ({ ...current, ...batch }));
        setLivePointsBySymbol((current) => {
          let mutated = false;
          const next = { ...current };
          for (const [sym, quote] of Object.entries(batch)) {
            if (quote.stale) continue;
            const quoteTimeSec = quote.quotedAt
              ? Math.floor(Date.parse(quote.quotedAt) / 1000)
              : observedSec;
            const pointT = Number.isFinite(quoteTimeSec) && quoteTimeSec > 0 ? Math.max(quoteTimeSec, observedSec) : observedSec;
            const existing = next[sym] ?? quote.sparklinePoints ?? [];
            const last = existing.at(-1);
            if (!last || last.p !== quote.price || pointT - last.t >= 2) {
              const updated = [...existing, { t: pointT, p: quote.price }].slice(-240);
              next[sym] = updated;
              mutated = true;
            }
          }
          return mutated ? next : current;
        });

        const now = Date.now();
        setLastUpdatedAt(now);
        setNowMs(now);
      } catch {
        // Exponential backoff on 429 / transient network failures while keeping last observed quotes.
        failureStreak = Math.min(4, failureStreak + 1);
      } finally {
        inFlight = false;
        scheduleNext();
      }
    };

    void poll();

    const onResume = () => {
      if (failureStreak > 0) failureStreak = 0;
      void poll();
    };
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    window.addEventListener("online", onResume);

    return () => {
      active = false;
      currentController?.abort();
      if (pollTimer !== null) clearTimeout(pollTimer);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("online", onResume);
    };
  }, [enabled, intervalMs, symbolsKey]);

  useEffect(() => {
    if (!enabled || !trackClock || lastUpdatedAt === null) return;
    const clockTimer = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        setNowMs(Date.now());
      }
    }, 1000);
    return () => clearInterval(clockTimer);
  }, [enabled, lastUpdatedAt, trackClock]);

  const secondsAgo =
    enabled && lastUpdatedAt !== null ? Math.max(0, Math.floor((nowMs - lastUpdatedAt) / 1000)) : null;

  return {
    quotes,
    flashBySymbol,
    livePointsBySymbol,
    lastUpdatedAt,
    secondsAgo,
    liveFreshnessLabel: formatLiveSecondsAgo(secondsAgo),
  };
}
