"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ArrowRight, Briefcase, Lock, TrendingDown, TrendingUp } from "@/components/icons";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { Button } from "@hushh/morphy/ui/button";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import type { PortfolioData } from "@/components/finance/types/portfolio";
import { KaiFinancialResourceService } from "@/lib/finance/finance-financial-resource";
import { formatSavedPortfolioMoney, resolvePortfolioCurrency } from "@/lib/finance/market-value-format";
import { rankMovers, sinceBought } from "@/lib/finance/portfolio-performance";
import {
  isLiveQuotableHolding,
  repricePortfolioWithLiveQuotes,
  usePortfolioLiveQuotesStatus,
} from "@/lib/finance/use-portfolio-live-quotes";
import { openOneMarketHref } from "@/components/finance/cards/one-market-movers";
import { buildKaiMarketRoute, ROUTES } from "@/lib/navigation/routes";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { cn } from "@/lib/utils";

function peekMoneyPortfolio(owner: string): PortfolioData | null | undefined {
  const resource = KaiFinancialResourceService.peek(owner)?.data;
  const portfolio = resource
    ? resource.userId === owner ? resource.activePortfolio : null
    : CacheService.getInstance().peek<PortfolioData>(CACHE_KEYS.PORTFOLIO_DATA(owner))?.data;
  return portfolio?.holdings?.length ? portfolio : undefined;
}

function formatShortStatementDate(raw: string | null | undefined): string | null {
  if (!raw || !Number.isFinite(Date.parse(raw))) return null;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: raw.length === 10 ? "UTC" : undefined,
  }).format(new Date(raw));
}

export function buildMoneyOneThingToKnow(portfolio: PortfolioData, currency: string): string {
  const model = mapPortfolioToDashboardViewModel(portfolio);
  const positions = model.canonicalModel.positions.filter((p) => !p.isCashEquivalent);
  const { gains, losses } = rankMovers(positions, 1);
  const biggestLoss = losses[0];
  const biggestGain = gains[0];
  const topHolding = model.concentration[0];

  const totalValue = model.hero.totalValue;
  const equitiesAllocation = model.allocation.find((row) => /equit/i.test(row.name));
  const equitiesPct =
    equitiesAllocation && totalValue > 0 ? (equitiesAllocation.value / totalValue) * 100 : null;

  if (
    biggestLoss &&
    typeof biggestLoss.gainLossPct === "number" &&
    biggestLoss.gainLossPct <= -10
  ) {
    return `One thing to know: ${biggestLoss.displaySymbol} is your biggest drag (${biggestLoss.gainLossPct.toFixed(1)}%), worth reviewing before making new buys.`;
  }
  if (equitiesPct !== null && equitiesPct >= 85) {
    return `One thing to know: Equities make up ${equitiesPct.toFixed(1)}% of your portfolio (${formatSavedPortfolioMoney(model.canonicalModel.totals.cashValue, currency)} in cash), so a market pullback would move most of your balance.`;
  }
  if (topHolding && topHolding.weightPct >= 20) {
    return `One thing to know: ${topHolding.symbol} makes up ${topHolding.weightPct.toFixed(1)}% of your portfolio (${formatSavedPortfolioMoney(topHolding.marketValue, currency)}), so keep an eye on concentration.`;
  }
  if (
    biggestGain &&
    typeof biggestGain.gainLossPct === "number" &&
    biggestGain.gainLossPct > 0
  ) {
    return `One thing to know: ${biggestGain.displaySymbol} leads your holdings at +${biggestGain.gainLossPct.toFixed(1)}% across ${model.hero.holdingsCount} positions.`;
  }
  return `One thing to know: You hold ${model.hero.holdingsCount} positions with ${formatSavedPortfolioMoney(model.canonicalModel.totals.cashValue, currency)} in cash.`;
}

/**
 * First-screen money summary on /one/finance answering total value, live gain/loss,
 * and the single most important takeaway above market charts (N4).
 */
export function FinanceMoneySummaryCard({
  portfolioOverride,
}: {
  portfolioOverride?: PortfolioData | null;
} = {}) {
  const { userId } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const unlock = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, () => 0);
  const owner = isVaultUnlocked && userId && portfolioOverride === undefined ? userId : null;
  const [paint, setPaint] = useState(() => ({
    owner, unlock, portfolio: owner ? peekMoneyPortfolio(owner) : null,
  }));
  if (paint.owner !== owner || paint.unlock !== unlock) {
    // Never carry a balance across an account switch, lock or key rotation.
    setPaint({ owner, unlock, portfolio: owner ? undefined : null });
  }
  const loadedPortfolio = portfolioOverride !== undefined ? portfolioOverride : paint.portfolio;

  useEffect(() => {
    if (!owner) return;
    let mounted = true;
    const epoch = snapshotVaultSessionEpoch();
    const isCurrent = () => mounted && isVaultSessionEpochCurrent(epoch);
    const settleEmpty = () => {
      if (isCurrent()) setPaint((prev) => prev.portfolio === undefined
        ? { owner, unlock, portfolio: null } : prev);
    };
    const unsubscribe = CacheService.getInstance().subscribe((event) => {
      if (event.type === "clear" || (event.type === "invalidate_user" && event.userId === owner)) {
        mounted = false;
        setPaint({ owner, unlock, portfolio: null });
      }
    });
    if (!vaultKey || !vaultOwnerToken) {
      settleEmpty();
    } else {
      void KaiFinancialResourceService.readForAnswer({ userId: owner, vaultKey, vaultOwnerToken }, isCurrent)
        .then((read) => {
          if (!isCurrent()) return;
          if (!read?.isCurrent()) return settleEmpty();
          const active = read.resource.activePortfolio;
          setPaint({ owner, unlock, portfolio: active?.holdings?.length ? active : null });
        })
        .catch(settleEmpty);
    }
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [owner, unlock, vaultKey, vaultOwnerToken]);

  const { quotes: liveQuotes, isSettling: liveQuotesSettling } = usePortfolioLiveQuotesStatus(
    loadedPortfolio?.holdings,
    Boolean(loadedPortfolio?.holdings?.length),
  );
  const hasQuotableHoldings = useMemo(
    () =>
      Boolean(
        loadedPortfolio?.holdings?.some((row) => isLiveQuotableHolding(row)),
      ),
    [loadedPortfolio?.holdings],
  );

  const summary = useMemo(() => {
    if (!loadedPortfolio || !Array.isArray(loadedPortfolio.holdings) || loadedPortfolio.holdings.length === 0) {
      return null;
    }
    const repriced = repricePortfolioWithLiveQuotes(loadedPortfolio, liveQuotes);
    const activePortfolio = repriced.portfolio;
    const model = mapPortfolioToDashboardViewModel(activePortfolio);
    const currency = resolvePortfolioCurrency(activePortfolio);
    const gain = sinceBought(model.canonicalModel.positions);
    const statementDate = formatShortStatementDate(activePortfolio.account_info?.statement_period_end);
    const livePricingSettled = repriced.hasLivePricing && !liveQuotesSettling;
    const basisLabel = livePricingSettled
      ? "Live prices"
      : liveQuotesSettling
        ? "Updating live prices…"
        : statementDate
          ? `Statement · ${statementDate}`
          : "Saved portfolio";
    const oneThing = buildMoneyOneThingToKnow(activePortfolio, currency);
    return {
      totalValue: model.hero.totalValue,
      holdingsCount: model.hero.holdingsCount,
      gainValue: gain?.gain ?? null,
      gainPct: gain?.pct ?? null,
      currency,
      basisLabel,
      hasLivePricing: livePricingSettled,
      oneThing,
    };
  }, [liveQuotes, liveQuotesSettling, loadedPortfolio]);

  const [quoteWaitExpired, setQuoteWaitExpired] = useState(false);
  const portfolioHoldingsSignature = useMemo(
    () =>
      (loadedPortfolio?.holdings ?? [])
        .map((h) => String(h.symbol || "").toUpperCase())
        .sort()
        .join(","),
    [loadedPortfolio?.holdings],
  );
  useEffect(() => {
    setQuoteWaitExpired(false);
  }, [portfolioHoldingsSignature]);
  const summaryHasLivePricing = Boolean(summary?.hasLivePricing);
  const needsLiveQuoteWait =
    portfolioOverride === undefined &&
    Boolean(summary) &&
    hasQuotableHoldings &&
    (liveQuotesSettling || !summaryHasLivePricing);

  useEffect(() => {
    if (!needsLiveQuoteWait || quoteWaitExpired) return;
    const timer = window.setTimeout(() => setQuoteWaitExpired(true), 1200);
    return () => window.clearTimeout(timer);
  }, [needsLiveQuoteWait, quoteWaitExpired]);

  if (!userId && portfolioOverride === undefined) {
    return null;
  }

  const isUpdatingLivePrices = needsLiveQuoteWait && !quoteWaitExpired;

  if (summary) {
    const positive = (summary.gainValue ?? summary.gainPct ?? 0) >= 0;
    const GainIcon = positive ? TrendingUp : TrendingDown;
    const displayBasisLabel = isUpdatingLivePrices
      ? summary.basisLabel === "Updating live prices…"
        ? "Updating live prices…"
        : `${summary.basisLabel} · Updating live prices…`
      : summary.basisLabel;
    return (
      <SurfaceCard
        className="mb-4"
        data-testid="finance-home-money-summary"
        data-updating-live-prices={isUpdatingLivePrices ? "true" : undefined}
      >
        <SurfaceCardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Your money
                </p>
                <span
                  data-testid="finance-home-money-basis"
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                    summary.hasLivePricing
                      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {isUpdatingLivePrices ? (
                    <span
                      data-testid="finance-home-money-updating"
                      className="inline-block size-1.5 animate-pulse rounded-full bg-primary"
                      aria-hidden="true"
                    />
                  ) : null}
                  {displayBasisLabel}
                </span>
              </div>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <p
                  data-testid="finance-home-total-value"
                  className="text-2xl font-bold tracking-tight tabular-nums text-foreground"
                >
                  {formatSavedPortfolioMoney(summary.totalValue, summary.currency)}
                </p>
                {summary.gainValue !== null ? (
                  <span
                    data-testid="finance-home-gain-loss"
                    className={cn(
                      "inline-flex items-center gap-1 text-sm font-semibold tabular-nums",
                      positive
                        ? "text-emerald-700 dark:text-emerald-400"
                        : "text-rose-700 dark:text-rose-400",
                    )}
                  >
                    <GainIcon className="size-3.5" aria-hidden="true" />
                    {positive ? "+" : "-"}
                    {formatSavedPortfolioMoney(Math.abs(summary.gainValue), summary.currency)}
                    {summary.gainPct !== null
                      ? ` (${positive ? "+" : ""}${summary.gainPct.toFixed(1)}%)`
                      : ""}
                  </span>
                ) : null}
              </div>
            </div>
            <ShellActionSurface
              variant="pill"
              className="min-h-11 shrink-0 text-xs font-semibold"
              data-testid="finance-home-open-portfolio"
              onClick={() => openOneMarketHref(buildKaiMarketRoute("portfolio"))}
            >
              <Briefcase className="size-3.5" aria-hidden="true" />
              Open portfolio
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </ShellActionSurface>
          </div>
          <p
            data-testid="finance-home-one-thing"
            className="text-sm leading-relaxed text-foreground/90"
          >
            {summary.oneThing}
          </p>
        </SurfaceCardContent>
      </SurfaceCard>
    );
  }

  if (loadedPortfolio === undefined) {
    return null;
  }

  return (
    <SurfaceCard className="mb-4" data-testid="finance-home-money-cta">
      <SurfaceCardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Your money
          </p>
          <p className="text-sm leading-relaxed text-foreground">
            {!isVaultUnlocked
              ? "Unlock your vault to see your live total value, gain or loss, and one thing to know."
              : "Import a statement or link a brokerage to see your total value, gain or loss, and next step."}
          </p>
        </div>
        <Button
          type="button"
          variant="blue-gradient"
          effect="fill"
          size="sm"
          className="min-h-11 shrink-0 rounded-full px-4 text-xs font-semibold"
          onClick={() =>
            openOneMarketHref(isVaultUnlocked ? ROUTES.KAI_IMPORT : buildKaiMarketRoute("portfolio"))
          }
        >
          {!isVaultUnlocked ? (
            <>
              <Lock className="size-3.5" aria-hidden="true" />
              Unlock portfolio
            </>
          ) : (
            <>
              Import portfolio
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </>
          )}
        </Button>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}
