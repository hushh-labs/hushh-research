"use client";

import { useEffect, useRef, useState } from "react";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import type { KaiHomeRenaissanceItem } from "@/lib/services/api-service";
import type { PublicStockQuote, StockQuoteLoader } from "@/lib/services/public-stock-quote";
import {
  formatLiveSecondsAgo,
  isMarketSessionOpen,
  type TickFlashDirection,
} from "@/lib/finance/use-live-market-quotes";
import { formatNativeCurrency } from "@/lib/finance/market-value-format";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { cn } from "@/lib/utils";
import styles from "@/components/finance/shared/finance-workspace.module.css";

const usable = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
const timestamp = (value: string | null | undefined) =>
  value && Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0;

export function resolveStockHeaderQuote({
  row,
  quote,
  sessionLive,
}: {
  row: KaiHomeRenaissanceItem;
  quote: PublicStockQuote | null;
  sessionLive: boolean;
}): {
  recovered: PublicStockQuote | null;
  price: number | null;
  change: number | null;
  quotedAt: string | null | undefined;
  delayed: boolean | undefined;
} {
  const symbol = row.quote_symbol || row.symbol;
  const quoteTs = timestamp(quote?.quotedAt);
  const rowQuotedTs = timestamp("quoted_at" in row ? row.quoted_at : null);
  const recovered =
    quote?.symbol === symbol &&
    usable(quote.price) &&
    (!usable(row.price) ||
      (quoteTs > 0 && quoteTs >= rowQuotedTs) ||
      (sessionLive && !quote.stale && (rowQuotedTs === 0 || quoteTs === 0 || quoteTs >= rowQuotedTs)))
      ? quote
      : null;
  const price = recovered?.price ?? (usable(row.price) ? row.price : null);
  const change = recovered
    ? recovered.changePct
    : typeof row.change_pct === "number" && Number.isFinite(row.change_pct)
      ? row.change_pct
      : null;
  const quotedAt = recovered ? recovered.quotedAt : "quoted_at" in row ? row.quoted_at : row.as_of;
  return {
    recovered,
    price,
    change,
    quotedAt,
    delayed: recovered?.delayed,
  };
}

/** A selected public quote read never derives a spot price from the history chart. */
export function StockQuoteHeader({
  row,
  loadQuote,
  currency = "USD",
  market = "US",
  onLiveQuote,
}: {
  row: KaiHomeRenaissanceItem;
  loadQuote?: StockQuoteLoader;
  currency?: "USD" | "INR";
  market?: "US" | "IN";
  onLiveQuote?: (quote: PublicStockQuote | null) => void;
}) {
  const symbol = row.quote_symbol || row.symbol;
  const [quote, setQuote] = useState<PublicStockQuote | null>(null);
  const [loading, setLoading] = useState(Boolean(loadQuote && row.quote_status !== "unsupported"));
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [flash, setFlash] = useState<TickFlashDirection | null>(null);
  const [lastFetchedMs, setLastFetchedMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const prevPriceRef = useRef<number | null>(usable(row.price) ? row.price : null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onLiveQuoteRef = useRef(onLiveQuote);
  const latestRowRef = useRef(row);
  const sessionLive = Boolean(loadQuote && isMarketSessionOpen(market) && !failed);
  const sessionLiveRef = useRef(sessionLive);

  useEffect(() => {
    onLiveQuoteRef.current = onLiveQuote;
  }, [onLiveQuote]);

  useEffect(() => {
    latestRowRef.current = row;
  }, [row]);

  useEffect(() => {
    sessionLiveRef.current = sessionLive;
  }, [sessionLive]);

  useEffect(() => {
    prevPriceRef.current = usable(row.price) ? row.price : null;
  }, [row.price, symbol]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setQuote((current) => (current?.symbol === symbol ? current : null));
    setFailed(false);
    setLoading(Boolean(loadQuote && row.quote_status !== "unsupported"));

    const applyResult = (result: PublicStockQuote | null, isInitial: boolean) => {
      if (result?.symbol === symbol && usable(result.price)) {
        const previous = prevPriceRef.current;
        if (typeof previous === "number" && Math.abs(result.price - previous) >= 0.0001) {
          setFlash(result.price > previous ? "up" : "down");
          if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
          flashTimerRef.current = setTimeout(() => setFlash(null), 750);
        }
        prevPriceRef.current = result.price;
        setQuote(result);
        setFailed(false);
        const now = Date.now();
        setLastFetchedMs(now);
        setNowMs(now);
        const resolved = resolveStockHeaderQuote({
          row: latestRowRef.current,
          quote: result,
          sessionLive: sessionLiveRef.current,
        });
        onLiveQuoteRef.current?.(resolved.recovered);
      } else if (isInitial) {
        setFailed(true);
      }
    };

    if (loadQuote && row.quote_status !== "unsupported") {
      const sessionOpen = isMarketSessionOpen(market);
      const requestQuote = sessionOpen && loadQuote.live ? loadQuote.live : loadQuote;
      void requestQuote(symbol, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          applyResult(result, true);
        })
        .catch(() => {
          if (!controller.signal.aborted) setFailed(true);
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }
    return () => controller.abort();
  }, [symbol, loadQuote, row.quote_status, market, attempt]);

  useEffect(() => {
    if (!loadQuote || row.quote_status === "unsupported") return;
    let active = true;
    let inFlight = false;
    let failureStreak = 0;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let pollController: AbortController | null = null;

    const scheduleNext = () => {
      if (!active) return;
      if (pollTimer !== null) clearTimeout(pollTimer);
      const delay = Math.min(120_000, 15_000 * Math.pow(2, failureStreak));
      pollTimer = setTimeout(() => {
        void pollLive();
      }, delay);
    };

    const pollLive = async () => {
      if (
        !active ||
        inFlight ||
        !isMarketSessionOpen(market) ||
        (typeof document !== "undefined" && document.visibilityState !== "visible") ||
        !isNetworkOnline()
      ) {
        scheduleNext();
        return;
      }
      inFlight = true;
      const controller = new AbortController();
      pollController = controller;
      try {
        const requestLiveQuote = loadQuote.live ?? loadQuote;
        const result = await requestLiveQuote(symbol, controller.signal);
        if (!active || controller.signal.aborted) return;
        failureStreak = 0;
        if (result?.symbol === symbol && usable(result.price)) {
          const previous = prevPriceRef.current;
          if (typeof previous === "number" && Math.abs(result.price - previous) >= 0.0001) {
            setFlash(result.price > previous ? "up" : "down");
            if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
            flashTimerRef.current = setTimeout(() => setFlash(null), 750);
          }
          prevPriceRef.current = result.price;
          setQuote(result);
          setFailed(false);
          const now = Date.now();
          setLastFetchedMs(now);
          setNowMs(now);
          const resolved = resolveStockHeaderQuote({
            row: latestRowRef.current,
            quote: result,
            sessionLive: sessionLiveRef.current,
          });
          onLiveQuoteRef.current?.(resolved.recovered);
        }
      } catch {
        failureStreak = Math.min(3, failureStreak + 1);
      } finally {
        inFlight = false;
        scheduleNext();
      }
    };

    scheduleNext();
    const onResume = () => {
      failureStreak = 0;
      void pollLive();
    };
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    window.addEventListener("online", onResume);

    return () => {
      active = false;
      pollController?.abort();
      if (pollTimer !== null) clearTimeout(pollTimer);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("online", onResume);
    };
  }, [loadQuote, market, row.quote_status, symbol]);

  useEffect(() => {
    if (!sessionLive || lastFetchedMs === null) return;
    const clock = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        setNowMs(Date.now());
      }
    }, 1000);
    return () => clearInterval(clock);
  }, [lastFetchedMs, sessionLive]);

  const { recovered, price, change, quotedAt, delayed } = resolveStockHeaderQuote({
    row,
    quote,
    sessionLive,
  });

  useEffect(() => {
    onLiveQuoteRef.current?.(recovered);
  }, [recovered]);

  const stale = failed || (recovered ? recovered.stale : row.degraded);
  const observed = timestamp(quotedAt)
    ? new Date(quotedAt!).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : null;
  const quoteLabel =
    row.quote_status === "unsupported"
      ? "Unsupported quote"
      : !usable(price)
        ? "Quote unavailable"
        : observed
          ? `Quoted ${observed}`
          : null;
  const freshnessLabel =
    usable(price) && (stale || delayed)
      ? stale
        ? "Cached quote"
        : "Delayed"
      : null;
  const liveUpdatedLabel =
    sessionLive && !stale && lastFetchedMs !== null
      ? formatLiveSecondsAgo(Math.max(0, Math.floor((nowMs - lastFetchedMs) / 1000)))
      : null;
  const quoteMetadata = [currency, quoteLabel, freshnessLabel].filter(Boolean).join(" · ");

  return (
    <section aria-label="Stock quote">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <p
          className={cn(
            styles.value,
            "rounded-md px-1 -mx-1 transition-colors duration-500 tabular-nums",
            flash === "up" && "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
            flash === "down" && "bg-rose-500/15 text-rose-700 dark:text-rose-300",
          )}
        >
          {usable(price) ? formatNativeCurrency(price, currency) : loading ? "Loading quote…" : "Unavailable"}
        </p>
        {usable(price) && typeof change === "number" && Number.isFinite(change) ? (
          <p
            data-testid="stock-quote-change-pct"
            className={cn(
              "text-sm font-semibold tabular-nums",
              change >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400",
            )}
          >
            {change >= 0 ? "+" : ""}
            {change.toFixed(2)}%
          </p>
        ) : null}
        {sessionLive && !stale && usable(price) ? (
          <span
            data-testid="stock-quote-live-badge"
            className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300"
          >
            <span className="relative flex size-1.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75" />
              <span className="relative inline-flex size-1.5 rounded-full bg-emerald-500" />
            </span>
            Live{liveUpdatedLabel ? ` · ${liveUpdatedLabel}` : ""}
          </span>
        ) : null}
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs leading-[18px] text-muted-foreground">
        <p>{quoteMetadata}</p>
        {failed && loadQuote ? (
          <ShellActionSurface
            variant="pill"
            className="h-11 text-xs sm:text-xs"
            disabled={loading}
            data-voice-control-id="analysis_stock_quote_retry"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Retry quote
          </ShellActionSurface>
        ) : null}
      </div>
    </section>
  );
}
