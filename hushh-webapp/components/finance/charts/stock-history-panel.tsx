"use client";

import { useEffect, useMemo, useState } from "react";
import { PriceHistoryChart, type PriceChartDecision } from "./price-history-chart";
import type { PriceHistoryPoint, StockPriceHistory } from "@/lib/finance/price-history";
import type { StockHistoryLoader } from "@/lib/finance/stock-history-resource";
import { isMarketSessionOpen } from "@/lib/finance/use-live-market-quotes";
import type { PublicStockQuote } from "@/lib/services/public-stock-quote";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { Button } from "@hushh/morphy/ui/button";

export type { StockHistoryLoader } from "@/lib/finance/stock-history-resource";

type PanelProps = {
  symbol: string;
  loadHistory?: StockHistoryLoader;
  active?: boolean;
  market?: "US" | "IN";
  liveQuote?: PublicStockQuote | null;
  enableLiveIntraday?: boolean;
  decision?: PriceChartDecision | null;
  onLatestPoint?: (point: { price: number; date: string; isLive: boolean } | null) => void;
};

function formatUserFacingHistorySource(raw: string | null | undefined): string | null {
  const text = String(raw || "").trim();
  if (!text) return null;
  if (/yahoo|yfinance|finnhub|pmp|fmp|\(batch\)|\(intraday\)/i.test(text)) {
    return "Market data";
  }
  return text;
}

export function StockHistoryPanel({
  active = true,
  market = "US",
  symbol,
  loadHistory,
  liveQuote,
  enableLiveIntraday = false,
  decision = null,
  onLatestPoint,
}: PanelProps) {
  if (!active) return null;
  return (
    <ActiveStockHistory
      key={`${market}:${symbol}`}
      market={market}
      symbol={symbol}
      loadHistory={loadHistory}
      liveQuote={liveQuote}
      enableLiveIntraday={enableLiveIntraday}
      decision={decision}
      onLatestPoint={onLatestPoint}
    />
  );
}

function ActiveStockHistory({
  symbol,
  loadHistory,
  market = "US",
  liveQuote,
  enableLiveIntraday = false,
  decision = null,
  onLatestPoint,
}: PanelProps) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    load: StockHistoryLoader;
    attempt: number;
    data: StockPriceHistory;
  } | null>(null);
  const [intradayHistory, setIntradayHistory] = useState<StockPriceHistory | null>(null);
  const [liveTicks, setLiveTicks] = useState<PriceHistoryPoint[]>([]);

  const settled =
    result && result.load === loadHistory && result.attempt === attempt ? result.data : null;
  const history = settled ?? loadHistory?.peek?.(symbol);
  const singleClose = history?.points.length === 1 ? history.points[0] : undefined;
  const loading =
    Boolean(loadHistory) &&
    !settled &&
    (!history || (attempt > 0 && history.points.length < 2));

  useEffect(() => {
    if (!loadHistory) return;
    const controller = new AbortController();
    void loadHistory(symbol, controller.signal, attempt > 0)
      .then((data) => {
        if (!controller.signal.aborted) setResult({ load: loadHistory, attempt, data });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResult({
            load: loadHistory,
            attempt,
            data: { points: [], stale: true, retrievedAt: null, unavailableReason: "request_failed" },
          });
        }
      });
    return () => controller.abort();
  }, [symbol, loadHistory, attempt]);

  const intradayLoader = enableLiveIntraday ? loadHistory?.intraday : undefined;
  useEffect(() => {
    if (!intradayLoader) return;
    let active = true;
    let currentController: AbortController | null = null;

    const fetchIntraday = async () => {
      if (
        !active ||
        (typeof document !== "undefined" && document.visibilityState !== "visible") ||
        !isNetworkOnline()
      ) {
        return;
      }
      const controller = new AbortController();
      currentController = controller;
      try {
        const data = await intradayLoader(symbol, controller.signal);
        if (active && !controller.signal.aborted && data.points.length >= 2) {
          setIntradayHistory(data);
        }
      } catch {
        // Daily history remains available when intraday bars cannot be loaded.
      }
    };

    void fetchIntraday();
    const timer = setInterval(() => {
      if (isMarketSessionOpen(market)) {
        void fetchIntraday();
      }
    }, 15_000);

    return () => {
      active = false;
      currentController?.abort();
      clearInterval(timer);
    };
  }, [intradayLoader, market, symbol]);

  useEffect(() => {
    if (
      !liveQuote ||
      liveQuote.symbol !== symbol ||
      liveQuote.stale ||
      !Number.isFinite(liveQuote.price) ||
      liveQuote.price <= 0
    ) {
      return;
    }
    const observedMs =
      liveQuote.quotedAt && Number.isFinite(Date.parse(liveQuote.quotedAt))
        ? Math.max(Date.parse(liveQuote.quotedAt), Date.now())
        : Date.now();
    const iso = new Date(observedMs).toISOString();
    setLiveTicks((current) => {
      const last = current.at(-1);
      if (last && last.value === liveQuote.price && observedMs - Date.parse(last.date) < 2000) {
        return current;
      }
      return [...current, { date: iso, value: liveQuote.price }].slice(-180);
    });
  }, [liveQuote, symbol]);

  const sessionLive = Boolean(
    enableLiveIntraday && isMarketSessionOpen(market) && !liveQuote?.stale,
  );

  const livePoint = useMemo<PriceHistoryPoint | null>(() => {
    if (liveTicks.length > 0) return liveTicks.at(-1) ?? null;
    if (
      liveQuote &&
      liveQuote.symbol === symbol &&
      !liveQuote.stale &&
      Number.isFinite(liveQuote.price) &&
      liveQuote.price > 0
    ) {
      const date =
        liveQuote.quotedAt && Number.isFinite(Date.parse(liveQuote.quotedAt))
          ? liveQuote.quotedAt
          : new Date().toISOString();
      return { date, value: liveQuote.price };
    }
    return null;
  }, [liveQuote, liveTicks, symbol]);

  const mergedIntradayPoints = useMemo<PriceHistoryPoint[]>(() => {
    const base = intradayHistory?.points ?? [];
    if (base.length === 0 && liveTicks.length < 2) return [];
    return [...base, ...liveTicks];
  }, [intradayHistory?.points, liveTicks]);

  useEffect(() => {
    if (!onLatestPoint) return;
    if (livePoint && Number.isFinite(livePoint.value) && livePoint.value > 0) {
      onLatestPoint({ price: livePoint.value, date: livePoint.date, isLive: sessionLive });
      return;
    }
    const lastHistoryPoint = history?.points?.at(-1);
    if (lastHistoryPoint && Number.isFinite(lastHistoryPoint.value) && lastHistoryPoint.value > 0) {
      onLatestPoint({
        price: lastHistoryPoint.value,
        date: lastHistoryPoint.date,
        isLive: false,
      });
      return;
    }
    onLatestPoint(null);
  }, [history?.points, livePoint, onLatestPoint, sessionLive]);

  if (loading) {
    return (
      <div role="status" className="flex h-56 items-center justify-center text-sm text-muted-foreground">
        Loading daily price history…
      </div>
    );
  }
  if (!history || history.points.length < 2) {
    return (
      <div className="space-y-2 rounded-xl bg-muted/35 px-4 py-3">
        <p className="text-sm font-medium">Stock price history</p>
        <p className="text-xs leading-[18px] text-muted-foreground">
          {history?.unavailableReason === "unsupported_symbol"
            ? "Daily price history is not supported for this security."
            : history?.unavailableReason === "insufficient_observations"
              ? "This source has fewer than two daily prices for this security."
              : !loadHistory
                ? "Open a signed-in stock view to load its daily prices."
                : "Daily prices couldn’t load. Your current quote and saved holding are still available."}
        </p>
        {singleClose && (
          <p className="text-xs text-muted-foreground">
            Recorded close{" "}
            {new Intl.NumberFormat(market === "IN" ? "en-IN" : "en-US", {
              style: "currency",
              currency: market === "IN" ? "INR" : "USD",
            }).format(singleClose.value)}
            {" · "}
            {new Date(singleClose.date).toLocaleDateString(undefined, {
              timeZone: market === "IN" ? "Asia/Kolkata" : "America/New_York",
            })}
          </p>
        )}
        {loadHistory && history?.unavailableReason !== "unsupported_symbol" ? (
          <Button size="sm" variant="none" effect="fade" onClick={() => setAttempt((value) => value + 1)}>
            Retry price history
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <PriceHistoryChart
        data={history.points}
        intradayData={mergedIntradayPoints}
        livePoint={livePoint}
        isLive={sessionLive}
        officialDayChangePct={liveQuote?.changePct ?? null}
        decision={decision}
        label="Price history"
        stockDetail
        currency={market === "IN" ? "INR" : "USD"}
        timeZone={market === "IN" ? "Asia/Kolkata" : "America/New_York"}
      />
      <p className="text-xs leading-[18px] text-muted-foreground">
        {[
          formatUserFacingHistorySource(
            intradayHistory?.points.length && sessionLive ? intradayHistory.source || history.source : history.source,
          ),
          history.historyBasis === "provider_continuity"
            ? "Provider symbol history may include a predecessor listing"
            : null,
          sessionLive
            ? "Live session updates active"
            : history.stale
              ? "Cached history"
              : history.cached
                ? "Saved daily history"
                : "Daily observations",
          history.retrievedAt && Number.isFinite(Date.parse(history.retrievedAt))
            ? `Retrieved ${new Date(history.retrievedAt).toLocaleString()}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
    </div>
  );
}
