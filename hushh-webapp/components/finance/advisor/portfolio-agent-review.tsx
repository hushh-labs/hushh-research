"use client";

import { useId, useMemo, useState } from "react";
import { TrendingDown, TrendingUp } from "@/components/icons";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import type { DashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { classifyConcentration } from "@/lib/finance/portfolio-performance";
import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { cn } from "@/lib/utils";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { PortfolioAnalysis } from "@/components/finance/views/portfolio-briefing";
import type { PortfolioReviewController } from "@/lib/finance-sharing/use-portfolio-review";
import { PORTFOLIO_REVIEW_DISCLOSURE } from "@/lib/finance-sharing/portfolio-review-authorization";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import type { KaiPreferences } from "@/lib/services/finance-profile-service";
import { PortfolioPersona } from "./portfolio-persona";
import styles from "./advisor-review.module.css";

function scoreBand(score: number): {
  label: string;
  stroke: string;
  badgeClass: string;
} {
  if (score >= 80) {
    return {
      label: "Strong",
      stroke: "#10b981",
      badgeClass: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
    };
  }
  if (score >= 60) {
    return {
      label: "Solid",
      stroke: "var(--app-accent)",
      badgeClass: "bg-blue-500/12 text-blue-700 dark:text-blue-400",
    };
  }
  if (score >= 40) {
    return {
      label: "Watch",
      stroke: "#f59e0b",
      badgeClass: "bg-amber-500/12 text-amber-700 dark:text-amber-400",
    };
  }
  return {
    label: "Needs Attention",
    stroke: "#ef4444",
    badgeClass: "bg-rose-500/12 text-rose-700 dark:text-rose-400",
  };
}

function PortfolioScoreGauge({ score }: { score: number }) {
  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  const band = scoreBand(clamped);
  const radius = 34;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (clamped / 100) * circumference;

  return (
    <div className="flex shrink-0 flex-col items-center gap-1.5">
      <div className="relative grid size-[88px] place-items-center" role="meter"
        aria-label="Portfolio score" aria-valuemin={0} aria-valuemax={100} aria-valuenow={clamped}>
        <svg className="size-[88px] -rotate-90" viewBox="0 0 84 84" aria-hidden="true">
          <circle
            cx="42"
            cy="42"
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth="7"
            className="text-muted/70"
          />
          <circle
            cx="42"
            cy="42"
            r={radius}
            fill="none"
            stroke={band.stroke}
            strokeWidth="7"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            className="transition-[stroke-dashoffset] duration-500"
          />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <p className="text-center leading-none tabular-nums">
            <strong className="text-xl font-bold text-foreground">{clamped}</strong>
            <span className="block text-[10px] font-medium text-muted-foreground">/ 100</span>
          </p>
        </div>
      </div>
      <span className={cn("rounded-full px-2.5 py-0.5 text-[11px] font-semibold", band.badgeClass)}>
        {band.label}
      </span>
    </div>
  );
}

function PortfolioQuantitativeStrip({ model }: { model: DashboardViewModel }) {
  const portfolioCurrency = model.canonicalModel.positions.find((p) => p.currency)?.currency || "USD";
  const money = (amount: number) => formatSavedPortfolioMoney(amount, portfolioCurrency);
  const totalValue = model.hero.totalValue;
  const positions = model.canonicalModel.positions.filter((p) => p.marketValue > 0);
  const nonCashPositions = positions.filter((p) => !p.isCashEquivalent);
  const sortedPositions = [...nonCashPositions].sort((a, b) => b.marketValue - a.marketValue);
  const largest = sortedPositions[0] ?? null;
  const largestWeight = largest && totalValue > 0 ? (largest.marketValue / totalValue) * 100 : null;
  const cashValue = model.canonicalModel.totals.cashValue ?? 0;
  const cashShare = totalValue > 0 ? (cashValue / totalValue) * 100 : null;
  const top5Weight =
    totalValue > 0
      ? (sortedPositions.slice(0, 5).reduce((sum, p) => sum + p.marketValue, 0) / totalValue) * 100
      : null;

  const concentrationInfo = classifyConcentration(largestWeight);
  const concentrationLabel =
    concentrationInfo.tier === "unknown" ? "Unavailable" : concentrationInfo.badgeLabel;
  const concentrationTone =
    concentrationInfo.tier === "unknown"
      ? "text-muted-foreground"
      : concentrationInfo.tier === "high"
        ? "text-rose-600 dark:text-rose-400"
        : concentrationInfo.tier === "moderate"
          ? "text-amber-600 dark:text-amber-400"
          : "text-emerald-600 dark:text-emerald-400";

  const canonicalCount = model.hero.holdingsCount || positions.length;

  return (
    <div
      className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
      aria-label="Portfolio key metrics"
    >
      <SurfaceCard>
        <SurfaceCardContent className="space-y-1 p-3.5">
          <p className="text-[11px] font-medium text-muted-foreground">Portfolio value</p>
          <p className="text-base font-semibold tabular-nums text-foreground">
            {totalValue > 0 ? money(totalValue) : "—"}
          </p>
          <p className="text-[11px] text-muted-foreground">
            {canonicalCount} position{canonicalCount === 1 ? "" : "s"}
          </p>
        </SurfaceCardContent>
      </SurfaceCard>

      <SurfaceCard>
        <SurfaceCardContent className="space-y-1 p-3.5">
          <p className="text-[11px] font-medium text-muted-foreground">Largest stock</p>
          <p className="truncate text-base font-semibold tabular-nums text-foreground">
            {largest ? `${largest.displaySymbol} · ${largestWeight?.toFixed(1)}%` : "—"}
          </p>
          <p className={cn("text-[11px] font-medium", concentrationTone)}>{concentrationLabel}</p>
        </SurfaceCardContent>
      </SurfaceCard>

      <SurfaceCard>
        <SurfaceCardContent className="space-y-1 p-3.5">
          <p className="text-[11px] font-medium text-muted-foreground">
            {nonCashPositions.length <= 5 ? `All ${nonCashPositions.length} holdings` : "Top 5 stocks"}
          </p>
          <p className="text-base font-semibold tabular-nums text-foreground">
            {top5Weight !== null ? `${top5Weight.toFixed(1)}%` : "—"}
          </p>
          <p className="text-[11px] text-muted-foreground">
            {top5Weight === null
              ? "Unavailable"
              : nonCashPositions.length <= 5
                ? `All ${nonCashPositions.length} non-cash holding${nonCashPositions.length === 1 ? "" : "s"}`
                : largestWeight !== null && largestWeight >= 25
                  ? `Top holding leads ${nonCashPositions.length} non-cash holdings`
                  : top5Weight >= 75
                    ? `Most money is in top 5 of ${nonCashPositions.length} non-cash holdings`
                    : top5Weight >= 50
                      ? `Balanced across top 5 of ${nonCashPositions.length} non-cash holdings`
                      : `Broadly spread across ${nonCashPositions.length} non-cash holdings`}
          </p>
        </SurfaceCardContent>
      </SurfaceCard>

      <SurfaceCard>
        <SurfaceCardContent className="space-y-1 p-3.5">
          <p className="text-[11px] font-medium text-muted-foreground">Cash cushion</p>
          <p className="text-base font-semibold tabular-nums text-foreground">
            {cashShare !== null ? `${cashShare.toFixed(1)}%` : "—"}
          </p>
          <p className="text-[11px] tabular-nums text-muted-foreground">
            {cashValue <= 0
              ? "Fully invested · no cash buffer"
              : cashShare !== null && cashShare > 15
                ? `${money(cashValue)} · High cash drag`
                : cashShare !== null && cashShare < 3
                  ? `${money(cashValue)} · Thin buffer`
                  : `${money(cashValue)} · Healthy cushion`}
          </p>
        </SurfaceCardContent>
      </SurfaceCard>
    </div>
  );
}

function PortfolioTopPositionsCard({ model }: { model: DashboardViewModel }) {
  const totalValue = model.hero.totalValue;
  const topPositions = useMemo(() => {
    if (totalValue <= 0) return [];
    return [...model.canonicalModel.positions]
      .filter((p) => !p.isCashEquivalent && p.marketValue > 0)
      .sort((a, b) => b.marketValue - a.marketValue)
      .slice(0, 5)
      .map((pos) => ({
        symbol: pos.displaySymbol,
        name: pos.name || pos.displaySymbol,
        marketValue: pos.marketValue,
        weightPct: (pos.marketValue / totalValue) * 100,
        gainLossPct:
          typeof pos.gainLossPct === "number" && Number.isFinite(pos.gainLossPct)
            ? pos.gainLossPct
            : null,
      }));
  }, [model.canonicalModel.positions, totalValue]);

  if (!topPositions.length) return null;

  const largest = topPositions[0]!;
  const listedWeightSum = topPositions.reduce((sum, row) => sum + row.weightPct, 0);
  const spreadAssessment = classifyConcentration(largest.weightPct).spreadDescription;
  const showScaleBars = largest.weightPct >= 12;

  return (
    <SurfaceCard>
      <SurfaceCardContent className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="ui-text-section-label">Position weights &amp; concentration</h3>
          <span className="text-xs text-muted-foreground tabular-nums">
            {model.canonicalModel.positions.filter((p) => !p.isCashEquivalent && p.marketValue > 0).length <= 5
              ? `All ${topPositions.length} holding${topPositions.length === 1 ? "" : "s"}`
              : `Top ${topPositions.length} holdings`}{" "}
            · {listedWeightSum.toFixed(1)}%
          </span>
        </div>
        <p className="text-sm leading-snug text-foreground" data-testid="position-weights-plain-summary">
          Your largest stock is <strong>{largest.name}</strong> at{" "}
          <strong>{largest.weightPct.toFixed(1)}%</strong>, which is {spreadAssessment}.
        </p>
        <div className="space-y-2.5">
          {topPositions.map((row) => (
            <div key={row.symbol} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <SymbolAvatar symbol={row.symbol} name={row.name} size="sm" logo loading="eager" />
                  <span className="font-semibold text-foreground">{row.symbol}</span>
                  <span className="truncate text-muted-foreground">{row.name}</span>
                </div>
                <div className="flex shrink-0 items-center gap-2 tabular-nums">
                  {row.gainLossPct !== null ? (
                    <span
                      className={cn(
                        "inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-semibold",
                        row.gainLossPct >= 0
                          ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                          : "bg-rose-500/10 text-rose-600 dark:text-rose-400",
                      )}
                    >
                      {row.gainLossPct >= 0 ? (
                        <TrendingUp className="size-3" aria-hidden="true" />
                      ) : (
                        <TrendingDown className="size-3" aria-hidden="true" />
                      )}
                      {row.gainLossPct >= 0 ? "+" : ""}
                      {row.gainLossPct.toFixed(1)}%
                    </span>
                  ) : null}
                  <span className="font-semibold text-foreground">{row.weightPct.toFixed(1)}%</span>
                </div>
              </div>
              {showScaleBars ? (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                  <div
                    className={cn(
                      "h-full rounded-full",
                      row.weightPct >= 25
                        ? "bg-rose-500"
                        : row.weightPct >= 15
                          ? "bg-amber-500"
                          : "bg-primary",
                    )}
                    style={{ width: `${Math.min(100, Math.max(0, row.weightPct)).toFixed(2)}%` }}
                  />
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}

export function PortfolioAgentReview({
  context,
  initialModel,
  controller,
  onConnectAdvisor,
  onPersonaSaved,
}: {
  context: FinanceShareContext;
  initialModel?: DashboardViewModel;
  controller: PortfolioReviewController;
  onConnectAdvisor: () => void;
  onPersonaSaved?: (preferences: KaiPreferences) => void;
}) {
  const { state, input, review, refresh } = controller;
  const disclosureId = useId();
  const activeModel = initialModel ?? input?.model;
  const [personaOpen, setPersonaOpen] = useState(false);
  const [savedPreferences, setSavedPreferences] = useState<KaiPreferences | null>(null);
  const preferences = savedPreferences ?? input?.preferences;

  // Client-side live reconciliation guard so stale/contradicting concentration prose
  // never conflicts with the live Largest Stock figure rendered right below it.
  const reconciledReview = useMemo(() => {
    if (!review || !activeModel || activeModel.hero.totalValue <= 0) return review;
    const nonCash = activeModel.canonicalModel.positions
      .filter((p) => !p.isCashEquivalent && p.marketValue > 0)
      .sort((a, b) => b.marketValue - a.marketValue);
    const largest = nonCash[0];
    if (!largest) return review;
    const largestPct = (largest.marketValue / activeModel.hero.totalValue) * 100;
    const lowCapRe =
      /\b(?:no\s+single\s+(?:holding|position|stock)\s+(?:exceeds|is\s+above|tops|over)\s+(\d+(?:\.\d+)?)%|(?:every|all)\s+(?:holding|holdings|position|positions)\s+(?:is|are)\s+(?:under|below)\s+(\d+(?:\.\d+)?)%)/i;
    const replaceIfContradicted = (text: string): string => {
      const m = text.match(lowCapRe);
      if (!m) return text;
      const cap = Number(m[1] ?? m[2]);
      if (Number.isFinite(cap) && largestPct > cap + 0.5) {
        return text.replace(
          lowCapRe,
          `your largest position is ${largest.displaySymbol} at ${largestPct.toFixed(1)}%`,
        );
      }
      return text;
    };
    const nextTakeaway = replaceIfContradicted(review.takeaway);
    const nextReason = replaceIfContradicted(review.reason);
    if (nextTakeaway === review.takeaway && nextReason === review.reason) return review;
    return { ...review, takeaway: nextTakeaway, reason: nextReason };
  }, [activeModel, review]);

  const handoffTrigger = useMemo(() => {
    if (!activeModel || activeModel.hero.totalValue <= 0) return null;
    const nonCash = activeModel.canonicalModel.positions
      .filter((p) => !p.isCashEquivalent && p.marketValue > 0)
      .sort((a, b) => b.marketValue - a.marketValue);
    const largest = nonCash[0];
    const largestPct = largest ? (largest.marketValue / activeModel.hero.totalValue) * 100 : 0;
    const losers = nonCash.filter((p) => (p.gainLossPct ?? 0) <= -15);
    const bigWinners = nonCash.filter((p) => (p.gainLossPct ?? 0) >= 150);
    if (largest && largestPct >= 12) {
      return `Your top holding (${largest.displaySymbol} at ${largestPct.toFixed(1)}%) concentrates single-stock risk.`;
    }
    if (losers.length > 0) {
      return `${losers.length} position${losers.length === 1 ? "" : "s"} are down more than 15% from cost basis.`;
    }
    if (bigWinners.length > 0) {
      return `${bigWinners.length} highly appreciated position${bigWinners.length === 1 ? "" : "s"} may carry capital-gains tax tradeoffs when rebalancing.`;
    }
    return "Get a licensed second opinion on asset mix, fee efficiency, and rebalancing priorities.";
  }, [activeModel]);

  const scorePillars = useMemo(() => {
    if (!activeModel || activeModel.hero.totalValue <= 0) return null;
    const total = activeModel.hero.totalValue;
    const nonCash = activeModel.canonicalModel.positions
      .filter((p) => !p.isCashEquivalent && p.marketValue > 0)
      .sort((a, b) => b.marketValue - a.marketValue);
    const largestPct = nonCash[0] ? (nonCash[0].marketValue / total) * 100 : 0;
    const cashPct = ((activeModel.canonicalModel.totals.cashValue ?? 0) / total) * 100;
    const hasBonds = activeModel.canonicalModel.counts.fixedIncomePositions > 0;
    return [
      { label: "Spread", detail: `${nonCash.length} holding${nonCash.length === 1 ? "" : "s"}${hasBonds ? " · bonds present" : " · equities heavy"}` },
      { label: "Concentration", detail: nonCash[0] ? `${nonCash[0].displaySymbol} ${largestPct.toFixed(1)}%` : "—" },
      { label: "Cash buffer", detail: `${cashPct.toFixed(1)}% cash` },
    ];
  }, [activeModel]);

  const missing = input && [
    input.payload.horizon === null ? "withdrawal timing" : null,
    input.payload.loss_capacity === null ? "ability to absorb losses" : null,
  ].filter(Boolean).join(" and ");
  return (
    <section aria-label="Portfolio review" className="space-y-3">
      <h2 className="ui-text-section-label">Portfolio review</h2>
      <div className={styles.advisorRecommendationStack}>
        <SurfaceCard className={styles.recommendationReviewCard}>
          <SurfaceCardContent className={`${styles.reviewNextStep} space-y-1 px-4 py-3`}>
          {state.status === "unavailable" ? (
            <div className={styles.row}>
              <p role="status" className="ui-text-helper-text">The saved portfolio could not be read.</p>
              <button type="button" className={styles.quietAction} onClick={refresh}>Retry</button>
            </div>
          ) : reconciledReview ? (
            <>
              <p className="ui-text-row-label-emphasized">{reconciledReview.takeaway}</p>
              {reconciledReview.next_step ? (
                <div>
                  <h3 className="ui-text-section-label">Recommended next step</h3>
                  <p className="ui-text-row-description">{reconciledReview.next_step}</p>
                </div>
              ) : null}
              <details className="ui-text-row-description">
                <summary className="w-fit cursor-pointer">Why this matters</summary>
                <p>{reconciledReview.reason}</p>
                {reconciledReview.advisor_reason ? (
                  <div className="mt-1.5 space-y-1.5">
                    <p>{reconciledReview.advisor_reason}</p>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 text-xs font-semibold text-primary underline-offset-4 hover:underline"
                      onClick={onConnectAdvisor}
                    >
                      Browse verified advisors →
                    </button>
                  </div>
                ) : null}
              </details>
            </>
          ) : state.status === "unselected" ? (
            <div className="space-y-2">
              <p id={disclosureId} className="ui-text-helper-text">{PORTFOLIO_REVIEW_DISCLOSURE}</p>
              <ShellActionSurface variant="pill" aria-describedby={disclosureId} onClick={state.confirm}>
                Review this portfolio
              </ShellActionSurface>
            </div>
          ) : state.status === "failed" ? (
            <div className={styles.row}>
              <p role="status" className="ui-text-helper-text">{state.error}</p>
              <button type="button" className={styles.quietAction} onClick={refresh}>Retry review</button>
            </div>
          ) : (
            <p role="status" className="ui-text-helper-text">
              {state.status === "reviewing" ? "Reviewing your saved portfolio…"
                : state.status === "authorizing" ? "Confirming your portfolio…"
                  : "Opening your saved review…"}
            </p>
          )}
          </SurfaceCardContent>
        </SurfaceCard>
      {review?.advisor_reason ? (
        <div className={styles.advisorRecommendation}>
          <p className={styles.advisorRecommendationLabel}>Advisor may help</p>
          <ShellActionSurface variant="pill" className={styles.advisorRecommendationAction} onClick={onConnectAdvisor} aria-haspopup="dialog">
            <span className={styles.advisorRecommendationPill}>Connect to advisor</span>
          </ShellActionSurface>
        </div>
      ) : null}
      </div>
      {activeModel ? <PortfolioQuantitativeStrip model={activeModel} /> : null}
      <PortfolioAnalysis model={activeModel} loading={!activeModel && state.status === "loading"} />
      {activeModel ? <PortfolioTopPositionsCard model={activeModel} /> : null}
      {preferences || review ? (
        <SurfaceCard>
          <SurfaceCardContent className="space-y-2 px-4 py-2">
            {preferences ? (
              <PortfolioPersona
                context={context}
                preferences={preferences}
                model={activeModel}
                open={personaOpen}
                onOpenChange={setPersonaOpen}
                onSaved={(value) => {
                  setSavedPreferences(value);
                  onPersonaSaved?.(value);
                }}
              />
            ) : null}
            {reconciledReview ? (
              <div className="space-y-2.5">
                <div className={styles.row}>
                  <div>
                    <h3 className="ui-text-section-label">Portfolio score</h3>
                    <p className="text-[11px] text-muted-foreground">
                      Overall fit across spread, concentration, and risk comfort
                    </p>
                  </div>
                  {reconciledReview.score !== null ? (
                    <PortfolioScoreGauge score={reconciledReview.score} />
                  ) : missing && preferences ? (
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <p className="ui-text-helper-text">Add {missing}</p>
                      <ShellActionSurface
                        variant="pill"
                        className="min-h-11 ui-text-compact-button-label"
                        onClick={() => setPersonaOpen(true)}
                      >
                        Complete 3-step profile
                      </ShellActionSurface>
                    </div>
                  ) : (
                    <p className="ui-text-helper-text">{missing ? `Add ${missing}` : "Unavailable"}</p>
                  )}
                </div>
                {reconciledReview.score !== null && scorePillars ? (
                  <div
                    data-testid="portfolio-score-pillars"
                    className="grid grid-cols-3 gap-2 rounded-xl border border-border/60 bg-muted/30 px-3 py-2 text-[11px]"
                  >
                    {scorePillars.map((pillar) => (
                      <div key={pillar.label} className="min-w-0">
                        <p className="font-semibold text-foreground">{pillar.label}</p>
                        <p className="truncate text-muted-foreground">{pillar.detail}</p>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </SurfaceCardContent>
        </SurfaceCard>
      ) : null}
      {activeModel && handoffTrigger ? (
        <SurfaceCard data-testid="portfolio-post-analysis-advisor-handoff">
          <SurfaceCardContent className="space-y-2 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <h3 className="ui-text-section-label">Review this analysis with a verified advisor</h3>
                <p className="text-xs leading-relaxed text-foreground/90">
                  <strong className="font-semibold">Why now: </strong>
                  {handoffTrigger}
                </p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  <strong className="font-semibold text-foreground">What you get: </strong>
                  Portfolio-specific rebalancing, tax-lot, and diversification feedback from a verified human advisor.
                </p>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  <strong className="font-semibold text-foreground">What gets shared: </strong>
                  Nothing is shared until you choose an advisor, inspect their regulator and fees, and explicitly confirm a request.
                </p>
              </div>
              <ShellActionSurface
                variant="pill"
                className="min-h-11 shrink-0 text-xs font-semibold"
                onClick={onConnectAdvisor}
              >
                See matched advisors
              </ShellActionSurface>
            </div>
          </SurfaceCardContent>
        </SurfaceCard>
      ) : null}
    </section>
  );
}
