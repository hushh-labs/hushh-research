"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Drawer, DrawerClose, DrawerContent, DrawerDescription, DrawerFooter, DrawerHeader, DrawerTitle } from "@/components/ui/drawer";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { ArrowRight, BarChart3, Scale, ShieldCheck, TrendingDown, TrendingUp, XIcon } from "@/components/icons";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { buildHoldingPlainVerdict } from "@/lib/finance/holding-verdict";
import {
  peekCachedPublicStockQuote,
  subscribePublicStockQuotes,
} from "@/lib/finance/public-quote-cache";
import { resolveEquitySector } from "@/lib/finance/sector-classification";
import { isMarketSessionOpen } from "@/lib/finance/use-live-market-quotes";
import { buildKaiAnalysisPreviewRoute, ROUTES } from "@/lib/navigation/routes";
import { loadPublicStockQuote, type PublicStockQuote } from "@/lib/services/public-stock-quote";
import { cn } from "@/lib/utils";
import type { HoldingMobileCardViewModel } from "@/components/finance/holdings/holding-mobile-card";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { StockHistoryPanel, type StockHistoryLoader } from "@/components/finance/charts/stock-history-panel";
import { HoldingEntryList } from "./holding-entry-list";
import { HoldingGainLoss } from "./holding-gain-loss";

function money(value: number | null, currency?: string): string {
  return value === null || !Number.isFinite(value) ? "—" : formatSavedPortfolioMoney(value, currency);
}

function formatShares(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function formatObservationDate(value: string | null | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return "Not supplied by source";
  return new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: value.length === 10 ? "UTC" : undefined }).format(new Date(value));
}

interface HoldingDetailsDrawerProps {
  open: boolean;
  holding: HoldingMobileCardViewModel | null;
  canManageHoldings?: boolean;
  onOpenChange: (open: boolean) => void;
  onEdit?: () => void;
  onToggleDelete?: () => void;
  loadHistory?: StockHistoryLoader;
  entries?: HoldingMobileCardViewModel[];
  onEditEntry?: (id: string) => void;
  onToggleDeleteEntry?: (id: string) => void;
  onAddEntry?: () => void;
  onManageEntries?: () => void;
  onAnalyze?: (symbol: string) => void;
  onFindAdvisor?: (symbol: string) => void;
  /** The owner's saved stock analysis for this symbol, as Stocks shows it. */
  savedDecision?: { decision?: string | null; summary?: string | null } | null;
}

function DetailRow({ label, value, valueClassName }: { label: string; value: string; valueClassName?: string }) {
  return (
    <div className={financeStyles.fact}>
      <dt>{label}</dt>
      <dd className={valueClassName}>{value}</dd>
    </div>
  );
}

export function HoldingDetailsDrawer({
  open,
  holding,
  canManageHoldings = true,
  onOpenChange,
  onEdit,
  onToggleDelete,
  loadHistory,
  entries,
  onEditEntry,
  onToggleDeleteEntry,
  onAddEntry,
  onManageEntries,
  onAnalyze,
  onFindAdvisor,
  savedDecision = null,
}: HoldingDetailsDrawerProps) {
  const router = useRouter();
  const [latestMarketPoint, setLatestMarketPoint] = useState<{
    price: number;
    date: string;
    isLive: boolean;
  } | null>(null);
  const [spotLiveQuote, setSpotLiveQuote] = useState<PublicStockQuote | null>(() =>
    holding?.symbol ? peekCachedPublicStockQuote(holding.symbol) : null,
  );

  const hasHistory = Boolean(holding && !holding.isCash && holding.identifierType !== "cusip"
    && /^[A-Z][A-Z0-9.-]{0,15}$/.test(holding.symbol));

  useEffect(() => {
    setLatestMarketPoint(null);
    if (!open || !holding?.symbol || !hasHistory) {
      setSpotLiveQuote(null);
      return;
    }
    const sym = holding.symbol.trim().toUpperCase();
    setSpotLiveQuote(peekCachedPublicStockQuote(sym));
    const unsubscribe = subscribePublicStockQuotes(() => {
      const next = peekCachedPublicStockQuote(sym);
      if (next) setSpotLiveQuote(next);
    });
    const controller = new AbortController();
    const fetcher = isMarketSessionOpen("US") && loadPublicStockQuote.live
      ? loadPublicStockQuote.live
      : loadPublicStockQuote;
    void fetcher(sym, controller.signal)
      .then((quote) => {
        if (!controller.signal.aborted && quote && quote.price > 0) {
          setSpotLiveQuote(quote);
        }
      })
      .catch(() => undefined);
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [hasHistory, holding?.symbol, open]);

  const effectiveLatestMarketPoint = useMemo(() => {
    if (spotLiveQuote && Number.isFinite(spotLiveQuote.price) && spotLiveQuote.price > 0) {
      return {
        price: spotLiveQuote.price,
        date: spotLiveQuote.quotedAt || new Date().toISOString(),
        isLive: !spotLiveQuote.stale,
      };
    }
    if (latestMarketPoint && Number.isFinite(latestMarketPoint.price) && latestMarketPoint.price > 0) {
      return latestMarketPoint;
    }
    if (holding?.priceBasis === "live" && holding.currentPrice !== null && holding.currentPrice > 0) {
      return {
        price: holding.currentPrice,
        date: holding.quoteAsOf || new Date().toISOString(),
        isLive: true,
      };
    }
    return null;
  }, [holding, latestMarketPoint, spotLiveQuote]);

  const plainVerdict = useMemo(() => {
    if (!holding || holding.isCash) return null;
    return buildHoldingPlainVerdict(holding, savedDecision, effectiveLatestMarketPoint);
  }, [holding, savedDecision, effectiveLatestMarketPoint]);
  const analyzed = plainVerdict !== null && plainVerdict.action !== "UNANALYZED" && plainVerdict.action !== "UNAVAILABLE";
  const nextStep = plainVerdict?.action === "UNANALYZED" && !hasHistory
    ? "Analysis needs a listed ticker symbol, so it is not available for this holding."
    : plainVerdict?.whatToWatch;

  const canonicalSector = useMemo(() => {
    if (!holding) return "Unclassified";
    if (holding.isCash) return "Cash & Cash Equivalents";
    return (
      resolveEquitySector({
        symbol: holding.symbol,
        name: holding.name,
        holdingSector: holding.sector,
      }) ||
      holding.sector ||
      "Unclassified"
    );
  }, [holding]);

  const liveHeadlineHolding = useMemo(() => {
    if (
      !holding ||
      !plainVerdict?.usingLivePrice ||
      plainVerdict.action === "UNAVAILABLE" ||
      plainVerdict.liveMarketValue === null
    ) {
      return null;
    }
    return {
      ...holding,
      currentPrice: effectiveLatestMarketPoint?.price ?? holding.currentPrice,
      marketValue: plainVerdict.liveMarketValue,
      gainLossValue: plainVerdict.liveGainLossValue,
      gainLossPct: plainVerdict.liveGainLossPct,
    };
  }, [holding, effectiveLatestMarketPoint, plainVerdict]);

  const statementHoldingForDisplay = useMemo(() => {
    if (!holding) return null;
    if (holding.priceBasis === "live" && holding.statementPrice != null) {
      return {
        ...holding,
        currentPrice: holding.statementPrice,
        marketValue: holding.statementMarketValue ?? holding.marketValue,
        gainLossValue: holding.statementGainLossValue ?? holding.gainLossValue,
        gainLossPct: holding.statementGainLossPct ?? holding.gainLossPct,
      };
    }
    return holding;
  }, [holding]);

  const statementDateLabel = formatObservationDate(holding?.quoteAsOf || holding?.statementAsOf);
  const marketDateLabel = effectiveLatestMarketPoint ? formatObservationDate(effectiveLatestMarketPoint.date) : null;

  const handleAnalyzeClick = () => {
    if (!holding || holding.isCash) return;
    onOpenChange(false);
    if (onAnalyze) {
      onAnalyze(holding.symbol);
      return;
    }
    router.push(buildKaiAnalysisPreviewRoute({ ticker: holding.symbol }));
  };

  const handleFindAdvisorClick = () => {
    if (!holding) return;
    onOpenChange(false);
    if (onFindAdvisor) {
      onFindAdvisor(holding.symbol);
      return;
    }
    router.push(`${ROUTES.KAI_PORTFOLIO_ANALYSIS}?focus=advisors&ticker=${encodeURIComponent(holding.symbol)}`);
  };

  const VerdictIcon = plainVerdict?.tone === "positive"
    ? TrendingUp
    : plainVerdict?.tone === "negative"
      ? TrendingDown
      : Scale;

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent data-one-type-scale="16-14-12" className={cn(financeStyles.detail, financeStyles.holdingSheet, "border-border/70 bg-background")}>
        <div className="min-h-0 overflow-y-auto overscroll-contain">
          <DrawerHeader className="flex-row items-center gap-3 px-5 pb-2 text-left">
            {holding ? <SymbolAvatar symbol={holding.symbol} name={holding.name} isCash={holding.isCash} size="lg" loading="eager" /> : null}
            <div className="min-w-0 flex-1">
            <DrawerTitle className="ui-text-navigation-title text-left text-foreground">
              {holding?.symbol || "Holding Details"}
            </DrawerTitle>
            <DrawerDescription className="app-body-text app-title-subtitle-gap text-left text-muted-foreground">
              {holding?.name || "Select a holding"}
            </DrawerDescription>
            </div>
            <DrawerClose asChild>
              <ShellActionSurface variant="icon" className="h-11 w-11" aria-label="Close">
                <XIcon className="size-4" aria-hidden="true" />
              </ShellActionSurface>
            </DrawerClose>
          </DrawerHeader>

          {/* Plain-English Verdict directly on the Holding Screen */}
          {plainVerdict && holding ? (
            <section
              aria-label="Holding insight and verdict"
              data-testid="holding-plain-verdict-card"
              className="mx-5 mt-2 space-y-3 rounded-2xl border border-border/70 bg-[color:var(--app-card-surface-compact)] p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Where you stand
                  </p>
                  <p className="text-base font-semibold leading-snug text-foreground">
                    {plainVerdict.headline}
                  </p>
                </div>
                <span
                  data-testid="holding-verdict-badge"
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-bold tracking-wide",
                    plainVerdict.tone === "positive" && "border-emerald-500/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                    plainVerdict.tone === "negative" && "border-rose-500/30 bg-rose-500/15 text-rose-700 dark:text-rose-300",
                    plainVerdict.tone === "neutral" && "border-amber-500/30 bg-amber-500/15 text-amber-800 dark:text-amber-300",
                  )}
                >
                  <VerdictIcon className="size-3.5" aria-hidden="true" />
                  {plainVerdict.label}
                </span>
              </div>
              <p className="text-sm leading-relaxed text-foreground/90 break-words">{plainVerdict.reason}</p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                <span className="font-semibold text-foreground">{analyzed ? "What to watch: " : "Next step: "}</span>
                {nextStep}
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {hasHistory ? (
                  <ShellActionSurface
                    variant="pill"
                    className="min-h-10 text-xs font-semibold"
                    data-testid="holding-run-full-analysis"
                    onClick={handleAnalyzeClick}
                  >
                    <BarChart3 className="size-3.5" aria-hidden="true" />
                    Run full AI analysis
                  </ShellActionSurface>
                ) : null}
                {!plainVerdict.needsAdvisorReview ? (
                  <ShellActionSurface
                    variant="pill"
                    className="min-h-10 text-xs"
                    data-testid="holding-review-advisor-cta"
                    onClick={handleFindAdvisorClick}
                  >
                    <ShieldCheck className="size-3.5" aria-hidden="true" />
                    Talk to a human advisor
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </ShellActionSurface>
                ) : null}
              </div>
            </section>
          ) : null}

          {/* Proactive Human Advisor Prompt for Losing or Oversized Holdings */}
          {plainVerdict?.needsAdvisorReview && holding ? (
            <section
              aria-label="Human advisor suggestion"
              data-testid="holding-advisor-prompt"
              className="mx-5 mt-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-accent-border bg-accent-surface px-4 py-3"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-xs font-semibold text-foreground">Human advisor review available</p>
                <p className="text-xs leading-relaxed text-muted-foreground">{plainVerdict.advisorPrompt}</p>
              </div>
              <ShellActionSurface
                variant="pill"
                className="min-h-10 shrink-0 text-xs font-semibold"
                onClick={handleFindAdvisorClick}
              >
                See matched advisors
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </ShellActionSurface>
            </section>
          ) : null}

          <div className={cn(financeStyles.holdingLayout, hasHistory && financeStyles.holdingWithHistory)}>
            <div className="min-w-0">
              <div className="px-5 py-4">
                {liveHeadlineHolding && effectiveLatestMarketPoint ? (
                  <div data-testid="holding-live-headline">
                    <p className={financeStyles.description}>
                      {effectiveLatestMarketPoint.isLive
                        ? "Live value (today)"
                        : `Live value (${marketDateLabel})`}
                    </p>
                    <p className={financeStyles.value} data-testid="holding-live-value">
                      {money(liveHeadlineHolding.marketValue, liveHeadlineHolding.currency)}
                    </p>
                    <p className="ui-text-row-description mt-2 tabular-nums" data-testid="holding-live-gain-loss">
                      Live gain / loss · <HoldingGainLoss holding={liveHeadlineHolding} showPercentage />
                    </p>
                    {statementHoldingForDisplay ? (
                      <div
                        data-testid="holding-statement-subline"
                        className="mt-3 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
                      >
                        <p className="font-semibold text-foreground">
                          Statement value ({statementDateLabel}):{" "}
                          <span className="tabular-nums">{money(statementHoldingForDisplay.marketValue, statementHoldingForDisplay.currency)}</span>
                        </p>
                        <p className="mt-0.5 tabular-nums">
                          Statement gain / loss · <HoldingGainLoss holding={statementHoldingForDisplay} showPercentage /> (at{" "}
                          {money(statementHoldingForDisplay.currentPrice, statementHoldingForDisplay.currency)} vs live{" "}
                          {money(effectiveLatestMarketPoint.price, statementHoldingForDisplay.currency)})
                        </p>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <>
                    <p className={financeStyles.description}>
                      {holding?.valuationKind === "statement"
                        ? `Statement value (${statementDateLabel})`
                        : "Market value"}
                    </p>
                    <p className={financeStyles.value}>{money(holding?.marketValue ?? null, holding?.currency)}</p>
                    {holding ? <p className="ui-text-row-description mt-2 tabular-nums">
                      Unrealized gain / loss · <HoldingGainLoss holding={holding} showPercentage />
                    </p> : null}
                  </>
                )}
              </div>

              {hasHistory && holding ? <div className="px-5 pb-4">
                <StockHistoryPanel
                  symbol={holding.symbol}
                  loadHistory={loadHistory}
                  active={open}
                  liveQuote={spotLiveQuote}
                  enableLiveIntraday
                  decision={null}
                  onLatestPoint={setLatestMarketPoint}
                />
              </div> : null}
            </div>
            <div className={financeStyles.holdingDetails}>
              <dl aria-label="Holding details" className={cn(financeStyles.facts, "px-5 pb-3")}>
                <DetailRow label="Shares" value={holding ? formatShares(holding.shares) : "—"} />
                <DetailRow label="Average price" value={money(holding?.averagePrice ?? null, holding?.currency)} />
                <DetailRow
                  label={
                    holding?.valuationKind === "statement"
                      ? `Statement price (${statementDateLabel})`
                      : "Reported price"
                  }
                  value={money(statementHoldingForDisplay?.currentPrice ?? null, holding?.currency)}
                />
                {effectiveLatestMarketPoint && holding && !holding.isCash ? (
                  <DetailRow
                    label={effectiveLatestMarketPoint.isLive ? "Live market price (today)" : `Latest market price (${marketDateLabel})`}
                    value={money(effectiveLatestMarketPoint.price, holding.currency)}
                  />
                ) : null}
                <DetailRow label="Cost basis" value={money(holding?.costBasis ?? null, holding?.currency)} />
                {holding?.acquisitionDate ? (
                  <DetailRow label="Acquired" value={holding.acquisitionDate} />
                ) : null}
                <DetailRow
                  label="Portfolio weight"
                  value={holding?.portfolioWeightPct != null ? `${holding.portfolioWeightPct.toFixed(2)}%` : "—"}
                />
                <DetailRow label="Sector" value={canonicalSector} />
                <DetailRow
                  label="Valuation source"
                  value={
                    liveHeadlineHolding && effectiveLatestMarketPoint && !holding?.isCash
                      ? holding?.source === "Statement"
                        ? "Live market quote (statement holdings)"
                        : "Live market quote"
                      : holding?.source || "Not supplied by source"
                  }
                />
                <DetailRow label={holding?.valuationKind === "statement" ? "Statement as of" : "Price as of"} value={statementDateLabel} />
              </dl>
              {(() => {
                const effectiveGainPct =
                  liveHeadlineHolding?.gainLossPct ?? holding?.gainLossPct ?? null;
                if (holding?.isCash || effectiveGainPct === null || effectiveGainPct < 300) {
                  return null;
                }
                return (
                  <div
                    data-testid="holding-extreme-gain-explainer"
                    className="mx-5 mb-3 rounded-xl border border-emerald-500/25 bg-emerald-500/8 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground"
                  >
                    <p className="font-semibold text-foreground">
                      Why this return is +{effectiveGainPct.toFixed(0)}%
                    </p>
                    <p className="mt-0.5">
                      This reflects cumulative growth since your original cost basis (
                      {money(holding?.costBasis ?? null, holding?.currency)}
                      {holding?.acquisitionDate ? `, acquired ${holding.acquisitionDate}` : ""}) to the current value. Selling appreciated shares may trigger capital gains tax, so review lot dates before trimming.
                    </p>
                  </div>
                );
              })()}
              {entries ? <>
                <HoldingEntryList entries={entries} compact={Boolean(onManageEntries)} editable={canManageHoldings && !onManageEntries}
                  onEdit={onEditEntry} onToggleDelete={onToggleDeleteEntry} onAdd={onAddEntry} />
                {canManageHoldings && onManageEntries ? <div className="flex justify-end px-5 pb-4"><ShellActionSurface variant="pill" className="min-h-11" onClick={onManageEntries}>Manage</ShellActionSurface></div> : null}
              </> : null}
            </div>
          </div>
        </div>

        {canManageHoldings && onEdit && onToggleDelete ? (
          <DrawerFooter className="border-t border-border/60 bg-background/80 pb-[calc(1rem+var(--app-safe-area-bottom-effective))]">
            <div className="grid grid-cols-2 gap-2">
              <MorphyButton
                variant="none"
                effect="fade"
                size="sm"
                fullWidth
                className="app-button-text app-button-black"
                disabled={!holding || holding.pendingDelete}
                onClick={onEdit}
              >
                Edit Holding
              </MorphyButton>
              <MorphyButton
                variant="none"
                effect="fade"
                size="sm"
                fullWidth
                className="app-button-text app-button-black"
                disabled={!holding}
                onClick={onToggleDelete}
              >
                {holding?.pendingDelete ? "Restore" : "Delete"}
              </MorphyButton>
            </div>
          </DrawerFooter>
        ) : null}
      </DrawerContent>
    </Drawer>
  );
}
