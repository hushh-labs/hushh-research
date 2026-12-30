"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { StockHistoryPanel, type StockHistoryLoader } from "@/components/finance/charts/stock-history-panel";
import { RenaissanceVerdictCard } from "@/components/finance/cards/renaissance-verdict-card";
import type { KaiHomeNewsItem, KaiHomeRenaissanceItem, KaiMarketCompanyFacts } from "@/lib/services/api-service";
import { cn } from "@/lib/utils";
import { OneMarketNewsCover } from "@/components/finance/cards/market-news-briefing";
import { openExternalUrl } from "@/lib/utils/browser-navigation";
import { SectionLabel } from "@/components/app-ui/typography";
import styles from "@/components/finance/shared/finance-workspace.module.css";
import { StockQuoteHeader } from "./stock-quote-header";
import type { PublicStockQuote, StockQuoteLoader } from "@/lib/services/public-stock-quote";
import type { SavedAnalysisDecision } from "@/lib/services/finance-history-service";
import { resolveLocalPortfolioPosition } from "@/lib/finance/local-portfolio-position";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";

import { formatMoney, formatNativeCurrency } from "@/lib/finance/market-value-format";
import { formatShortWrittenDate, isSameLocalCalendarDay } from "@/lib/finance/market-quote-time";
export type { StockHistoryLoader } from "@/components/finance/charts/stock-history-panel";
const ratio = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(2)}×` : "Unavailable";
const positiveRatio = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0.005 ? `${value.toFixed(2)}×` : "Unavailable";
const asOf = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Unavailable";

/** The shared sheet owns focus/dismissal; this body owns only the selected quote. */
export function StockDetailContent({ row, facts = row.company_facts, factsLoading = false, quoteCurrency, loadHistory, loadQuote, news = [], loadCompanyNews, market = "US", marketMover = false, onLiveQuote, savedDecision = null, userId = null, isVaultUnlocked = false }: {
  row: KaiHomeRenaissanceItem; facts?: KaiMarketCompanyFacts; loadHistory?: StockHistoryLoader; loadQuote?: StockQuoteLoader; news?: KaiHomeNewsItem[];
  factsLoading?: boolean; quoteCurrency?: string | null;
  loadCompanyNews?: (symbol: string, signal: AbortSignal) => Promise<KaiHomeNewsItem[]>;
  market?: "US" | "IN"; marketMover?: boolean;
  onLiveQuote?: (quote: PublicStockQuote) => void;
  savedDecision?: SavedAnalysisDecision | null;
  userId?: string | null;
  isVaultUnlocked?: boolean;
}) {
  const symbol = row.quote_symbol || row.symbol;
  const [liveQuote, setLiveQuote] = useState<PublicStockQuote | null>(null);
  const handleHeaderLiveQuote = useCallback((nextQuote: PublicStockQuote | null) => {
    setLiveQuote(nextQuote);
    if (nextQuote) {
      onLiveQuote?.(nextQuote);
    }
  }, [onLiveQuote]);
  const activeLiveQuote = liveQuote?.symbol === symbol ? liveQuote : null;
  const [loadedNews, setLoadedNews] = useState<KaiHomeNewsItem[] | null>(null);
  const [newsLoading, setNewsLoading] = useState(false);
  const [newsError, setNewsError] = useState(false);
  useEffect(() => {
    if (!loadCompanyNews) return;
    const controller = new AbortController();
    setLoadedNews(null); setNewsLoading(true); setNewsError(false);
    void loadCompanyNews(symbol, controller.signal).then(items => {
      if (!controller.signal.aborted) setLoadedNews(items);
    }).catch(() => { if (!controller.signal.aborted) setNewsError(true); })
      .finally(() => { if (!controller.signal.aborted) setNewsLoading(false); });
    return () => controller.abort();
  }, [symbol, loadCompanyNews]);
  const companyNews = (loadedNews ?? news).filter(item => [row.symbol, row.quote_symbol].some(ticker => ticker && ticker.toUpperCase() === item.symbol.trim().toUpperCase()) && /^https?:\/\//i.test(item.url)).slice(0, 15);
  const cap = facts?.market_cap ?? row.market_cap;
  const capCurrency = facts?.market_cap != null ? facts.currency : quoteCurrency;
  const capUnit = capCurrency ?? (marketMover ? null : "USD");
  const capDisplay = Number.isFinite(cap) && capUnit && /^[A-Z]{3}$/i.test(capUnit)
    ? formatMoney(
        cap,
        { region: capUnit.toUpperCase() === "INR" ? "IN" : "US", rate: null },
        { source: capUnit, notation: "compact", maximumFractionDigits: 2 },
      )
    : "Unavailable";
  const waitingForFacts = factsLoading && !facts;
  const effectivePrice = activeLiveQuote?.price ?? row.price ?? null;
  const liveDetailPrice =
    typeof effectivePrice === "number" && Number.isFinite(effectivePrice) && effectivePrice > 0
      ? effectivePrice
      : null;
  const [portfolioRevision, setPortfolioRevision] = useState(0);
  useEffect(() => {
    if (!userId) return;
    return subscribeToPkmDomainChanges((change) => {
      if (change.userId === userId && change.domain === "financial") {
        setPortfolioRevision((rev) => rev + 1);
      }
    });
  }, [userId]);
  const localPosition = useMemo(
    () => {
      void portfolioRevision;
      return resolveLocalPortfolioPosition({
        userId,
        isVaultUnlocked,
        symbol,
        livePrice: liveDetailPrice,
      });
    },
    [isVaultUnlocked, liveDetailPrice, portfolioRevision, symbol, userId],
  );
  const effectiveChangePct =
    typeof activeLiveQuote?.changePct === "number" && Number.isFinite(activeLiveQuote.changePct)
      ? activeLiveQuote.changePct
      : typeof row.change_pct === "number" && Number.isFinite(row.change_pct)
        ? row.change_pct
        : null;
  const biasRaw = String(row.recommendation_bias || "").trim().toLowerCase();
  const curatedVerdictAction: "Buy" | "Hold" | "Sell" | null =
    biasRaw.includes("buy") || biasRaw.includes("bull") || biasRaw.includes("outperform")
      ? "Buy"
      : biasRaw.includes("sell") || biasRaw.includes("reduce") || biasRaw.includes("bear") || biasRaw.includes("avoid")
        ? "Sell"
        : biasRaw.includes("hold") || biasRaw.includes("neutral") || biasRaw.includes("watch")
          ? "Hold"
          : null;
  const savedDecisionRaw = String(savedDecision?.decision || "").trim().toLowerCase();
  const savedVerdictAction: "Buy" | "Hold" | "Sell" | null =
    savedDecisionRaw === "buy"
      ? "Buy"
      : savedDecisionRaw === "sell" || savedDecisionRaw === "reduce" || savedDecisionRaw === "avoid"
        ? "Sell"
        : savedDecisionRaw === "hold" || savedDecisionRaw === "watch"
          ? "Hold"
          : null;
  const hasEffectivePrice = typeof effectivePrice === "number" && Number.isFinite(effectivePrice) && effectivePrice > 0;
  // Every stock chart carries a plain Buy, Hold, or Sell decision (N11):
  // prefer the owner's latest completed Full AI Analysis decision so Quick Preview
  // never contradicts Full Analysis, then curated screening bias, then preliminary Hold.
  const verdictAction: "Buy" | "Hold" | "Sell" | null =
    savedVerdictAction ?? curatedVerdictAction ?? (hasEffectivePrice ? "Hold" : null);
  const verdictSource: "curated" | "saved" | "preliminary" | null = savedVerdictAction
    ? "saved"
    : curatedVerdictAction
      ? "curated"
      : hasEffectivePrice
        ? "preliminary"
        : null;
  const rawThesisFirstSentence = row.investment_thesis?.trim()
    ? row.investment_thesis.trim().split(/(?<=[.!?])\s+/)[0]
    : null;
  const thesisFirstSentence = rawThesisFirstSentence
    ? /[.!?]$/.test(rawThesisFirstSentence)
      ? rawThesisFirstSentence
      : `${rawThesisFirstSentence}.`
    : null;
  const savedSummaryFirstSentence = savedDecision?.summary?.trim()
    ? savedDecision.summary.trim().split(/(?<=[.!?])\s+/)[0]
    : null;
  const quoteTimestamp = activeLiveQuote?.quotedAt || row.quoted_at || row.as_of || null;
  const quoteIsToday =
    isSameLocalCalendarDay(quoteTimestamp) &&
    !activeLiveQuote?.stale &&
    !row.degraded;
  const writtenQuoteDate = formatShortWrittenDate(quoteTimestamp);
  const sessionTimingPhrase = quoteIsToday
    ? "today"
    : writtenQuoteDate
      ? `on ${writtenQuoteDate}`
      : "in the latest session";
  const soWhatLine: string | null =
    verdictSource === "saved" && savedVerdictAction
      ? savedSummaryFirstSentence || `Your latest analysis on ${row.company_name || symbol} recommends ${savedVerdictAction}.`
      : verdictSource === "curated" && verdictAction
        ? thesisFirstSentence
          ? `${thesisFirstSentence}${effectiveChangePct !== null ? ` Session move (${sessionTimingPhrase}): ${effectiveChangePct >= 0 ? "+" : ""}${effectiveChangePct.toFixed(2)}%.` : ""}`
          : effectiveChangePct !== null
            ? effectiveChangePct >= 2
              ? `${row.company_name || symbol} moved up +${effectiveChangePct.toFixed(2)}% ${sessionTimingPhrase}; wait for a calmer entry or run full analysis below.`
              : effectiveChangePct <= -2
                ? `${row.company_name || symbol} moved down ${Math.abs(effectiveChangePct).toFixed(2)}% ${sessionTimingPhrase}; review full analysis below before adding.`
                : `${row.company_name || symbol} traded steady (${effectiveChangePct >= 0 ? "+" : ""}${effectiveChangePct.toFixed(2)}% ${sessionTimingPhrase}); run full analysis below for a full Buy, Hold, or Sell call.`
            : `${row.company_name || symbol} is priced at ${formatMoney(effectivePrice, { region: market === "IN" ? "IN" : "US", rate: null }, { source: market === "IN" ? "INR" : "USD" })}; run full analysis below for a full Buy, Hold, or Sell call.`
        : hasEffectivePrice
          ? effectiveChangePct !== null
            ? `${row.company_name || symbol} moved ${effectiveChangePct >= 0 ? `up +${effectiveChangePct.toFixed(2)}%` : `down ${Math.abs(effectiveChangePct).toFixed(2)}%`} ${sessionTimingPhrase}. Preliminary Hold view; run full analysis below for a full Buy, Hold, or Sell call.`
            : `Preliminary Hold view on ${row.company_name || symbol}; run full analysis below for a full Buy, Hold, or Sell call.`
          : null;
  const showHistoryWithDecision = Boolean(
    (verdictAction && soWhatLine) ||
      (typeof effectivePrice === "number" && Number.isFinite(effectivePrice) && effectivePrice > 0) ||
      loadHistory,
  );
  const financialFacts = [
    ["Market cap", capDisplay],
    ["P/E (TTM)", positiveRatio(facts?.pe_ratio)],
    ["P/B", positiveRatio(facts?.pb_ratio)],
    ["Debt / equity", ratio(facts?.debt_to_equity)],
    ...(!marketMover ? [["Free cash flow", typeof row.fcf_billions === "number" ? `$${row.fcf_billions.toFixed(1)}B` : "Unavailable"]] : []),
    ["Financial period end", facts?.financial_period_end || "Unavailable"],
  ];
  return <div className={cn(styles.detail, "space-y-6")}>
    <StockQuoteHeader
      row={row}
      loadQuote={loadQuote}
      currency={market === "IN" ? "INR" : "USD"}
      market={market}
      onLiveQuote={handleHeaderLiveQuote}
    />
    {localPosition?.hasPortfolio ? (
      <section
        aria-label="Your position"
        data-testid="stock-detail-your-position"
        className="rounded-2xl border border-border/70 bg-[color:var(--app-card-surface-compact)] px-4 py-3 text-xs text-muted-foreground"
      >
        <span className="font-semibold text-foreground">Your position: </span>
        {localPosition.owned
          ? `${localPosition.shares.toLocaleString(undefined, { maximumFractionDigits: 4 })} shares · ${formatNativeCurrency(localPosition.marketValue, market === "IN" ? "INR" : "USD")}${localPosition.weightPct !== null ? ` (${localPosition.weightPct.toFixed(1)}% of portfolio)` : ""}`
          : "Not held in your portfolio"}
      </section>
    ) : null}
    {showHistoryWithDecision ? (
      <div className="space-y-3">
        {soWhatLine ? (
          <section
            aria-label="Quick stock decision"
            data-testid="stock-detail-decision-card"
            className="rounded-2xl border border-border/70 bg-[color:var(--app-card-surface-compact)] px-4 py-3"
          >
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Quick view
              </p>
              <span
                data-testid="stock-detail-decision-line"
                className={cn(
                  "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-bold tracking-wide",
                  verdictAction === "Buy" && "border-emerald-500/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                  verdictAction === "Sell" && "border-rose-500/30 bg-rose-500/15 text-rose-700 dark:text-rose-300",
                  verdictAction === "Hold" && "border-amber-500/30 bg-amber-500/15 text-amber-800 dark:text-amber-300",
                  !verdictAction && "border-border/70 bg-muted/60 text-muted-foreground",
                )}
              >
                {verdictAction ?? "Not rated yet"}
              </span>
            </div>
            <p data-testid="stock-detail-sowhat-line" className="mt-1.5 text-sm leading-relaxed text-foreground">
              {soWhatLine}
            </p>
          </section>
        ) : null}
        <StockHistoryPanel
          symbol={symbol}
          loadHistory={loadHistory}
          market={market}
          liveQuote={activeLiveQuote}
          enableLiveIntraday={Boolean(loadQuote)}
          decision={
            !soWhatLine && verdictAction
              ? {
                  action: verdictAction,
                  detail: thesisFirstSentence || undefined,
                }
              : null
          }
        />
      </div>
    ) : null}
    <RenaissanceVerdictCard row={{ ...row, company_facts: facts }} loading={waitingForFacts} />
    <section aria-label="Company facts" aria-busy={waitingForFacts} className="space-y-3">
      <SectionLabel role="heading" aria-level={3}>Company facts</SectionLabel>
      {waitingForFacts && <p role="status" className={styles.description}>Loading company facts</p>}
      <dl className={styles.facts}>{financialFacts.filter(([, value]) => !waitingForFacts || value !== "Unavailable").map(([label, value]) => <div key={label} className={styles.fact}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {!waitingForFacts && <p className="text-xs leading-[18px] text-muted-foreground">{facts?.source || "Financial source unavailable"}{facts?.retrieved_at ? ` · Retrieved ${asOf(facts.retrieved_at)}` : ""}{facts?.stale ? " · Cached" : ""}{facts?.ratio_basis ? ` · ${facts.ratio_basis}` : ""}</p>}
    </section>
    <section aria-label="Company news" className="space-y-3">
      <SectionLabel role="heading" aria-level={3}>Company news</SectionLabel>
      {companyNews.length ? <div className="divide-y divide-border">{companyNews.map((item, index) => <button key={item.url} type="button"
        className="flex min-h-14 w-full items-start gap-3 py-4 text-left focus-visible:outline-2 focus-visible:outline-ring" onClick={() => openExternalUrl(item.url)}>
        <div className="min-w-0 flex-1 break-words"><p className="text-sm font-medium leading-[21px]">{item.title}</p><p className="mt-1 text-xs leading-[18px] text-muted-foreground">{item.source_name} · <span className="whitespace-nowrap">{asOf(item.published_at)}</span></p>{item.summary ? <p className="mt-1 text-xs text-muted-foreground">{item.summary}</p> : null}</div>
        <OneMarketNewsCover row={item} index={index} thumbnail className="h-16 w-16 shrink-0 rounded-lg" />
      </button>)}</div> : <p className={styles.description}>{newsLoading ? "Loading company news" : newsError ? "Company news is temporarily unavailable." : "No company headlines are available."}</p>}
    </section>
  </div>;
}
