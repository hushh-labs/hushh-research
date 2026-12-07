"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Compass, Loader2, ShieldCheck, Sparkle, TrendingDown, TrendingUp } from "@/components/icons";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { SymbolAvatar } from "@/components/kai/shared/symbol-avatar";
import type { DashboardViewModel } from "@/components/kai/views/dashboard-data-mapper";
import { PortfolioAnalysis } from "@/components/kai/views/portfolio-briefing";
import { AdvisorReviewError, advisorRequest } from "@/lib/advisor-review/service";
import type { FinanceSource } from "@/lib/finance-sharing/contract";
import { readPortfolioReviewInput } from "@/lib/finance-sharing/portfolio-review-input";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { KaiProfileService, type KaiPreferences } from "@/lib/services/kai-profile-service";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { getReviewSession, setReviewSession } from "@/lib/finance-sharing/portfolio-review-session";
import {
  portfolioReviewCacheGeneration,
  readSavedPortfolioReview,
  savePortfolioReviewOnDevice,
  type PortfolioReviewResponse as Review,
} from "@/lib/finance-sharing/portfolio-review-cache";
import { formatCurrency } from "@/lib/kai/market-value-format";
import { useMarketCurrency } from "@/lib/kai/use-market-currency";
import { isRequestTimeoutError } from "@/lib/utils/request-timeouts";
import { cn } from "@/lib/utils";
import { PortfolioPersona } from "./portfolio-persona";
import styles from "./advisor-review.module.css";

type SavedReviewInput = Awaited<ReturnType<typeof readPortfolioReviewInput>>;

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
      label: "Balanced",
      stroke: "#3b82f6",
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
      <div className="relative grid size-[88px] place-items-center">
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
            className="transition-all duration-500"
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
  useMarketCurrency();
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

  const concentrationLabel =
    largestWeight === null
      ? "Unavailable"
      : largestWeight >= 25
        ? "High concentration"
        : largestWeight >= 15
          ? "Moderate focus"
          : "Well spread";
  const concentrationTone =
    largestWeight === null
      ? "text-muted-foreground"
      : largestWeight >= 25
        ? "text-rose-600 dark:text-rose-400"
        : largestWeight >= 15
          ? "text-amber-600 dark:text-amber-400"
          : "text-emerald-600 dark:text-emerald-400";

  return (
    <div
      className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
      aria-label="Portfolio key metrics"
    >
      <SurfaceCard>
        <SurfaceCardContent className="space-y-1 p-3.5">
          <p className="text-[11px] font-medium text-muted-foreground">Portfolio value</p>
          <p className="text-base font-semibold tabular-nums text-foreground">
            {totalValue > 0 ? formatCurrency(totalValue) : "—"}
          </p>
          <p className="text-[11px] text-muted-foreground">
            {nonCashPositions.length} holding{nonCashPositions.length === 1 ? "" : "s"}
          </p>
        </SurfaceCardContent>
      </SurfaceCard>

      <SurfaceCard>
        <SurfaceCardContent className="space-y-1 p-3.5">
          <p className="text-[11px] font-medium text-muted-foreground">Largest position</p>
          <p className="truncate text-base font-semibold tabular-nums text-foreground">
            {largest ? `${largest.displaySymbol} · ${largestWeight?.toFixed(1)}%` : "—"}
          </p>
          <p className={cn("text-[11px] font-medium", concentrationTone)}>{concentrationLabel}</p>
        </SurfaceCardContent>
      </SurfaceCard>

      <SurfaceCard>
        <SurfaceCardContent className="space-y-1 p-3.5">
          <p className="text-[11px] font-medium text-muted-foreground">Top 5 weight</p>
          <p className="text-base font-semibold tabular-nums text-foreground">
            {top5Weight !== null ? `${top5Weight.toFixed(1)}%` : "—"}
          </p>
          <p className="text-[11px] text-muted-foreground">
            {nonCashPositions.length <= 5 ? "All equity holdings" : `Of ${nonCashPositions.length} holdings`}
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
            {cashValue > 0 ? formatCurrency(cashValue) : "Fully invested"}
          </p>
        </SurfaceCardContent>
      </SurfaceCard>
    </div>
  );
}

function PortfolioTopPositionsCard({ model }: { model: DashboardViewModel }) {
  useMarketCurrency();
  const totalValue = model.hero.totalValue;
  const topPositions = useMemo(() => {
    if (totalValue <= 0) return [];
    return [...model.canonicalModel.positions]
      .filter((p) => !p.isCashEquivalent && p.marketValue > 0)
      .sort((a, b) => b.marketValue - a.marketValue)
      .slice(0, 6)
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

  return (
    <SurfaceCard>
      <SurfaceCardContent className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="ui-text-section-label">Position weights &amp; concentration</h3>
          <span className="text-xs text-muted-foreground">Top {topPositions.length} holdings</span>
        </div>
        <div className="space-y-2.5">
          {topPositions.map((row) => (
            <div key={row.symbol} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <SymbolAvatar symbol={row.symbol} name={row.name} size="sm" />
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
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn(
                    "h-full rounded-full transition-all duration-300",
                    row.weightPct >= 25
                      ? "bg-rose-500"
                      : row.weightPct >= 15
                        ? "bg-amber-500"
                        : "bg-primary",
                  )}
                  style={{ width: `${Math.min(100, Math.max(2, row.weightPct))}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}

export function PortfolioAgentReview({
  context,
  source,
  scope,
  initialModel,
}: {
  context: FinanceShareContext;
  source: FinanceSource;
  scope: string;
  initialModel?: DashboardViewModel;
}) {
  const disclosureId = useId();
  const [revision, setRevision] = useState(0);
  const [sourceRetry, setSourceRetry] = useState(0);
  const { kind, snapshotId, representation } = source;
  const sourceKey = useMemo(() => ({ kind, snapshotId, representation }), [kind, snapshotId, representation]);
  const readKey = useMemo(() => ({ sourceKey, revision, sourceRetry }), [sourceKey, revision, sourceRetry]);
  const [saved, setSaved] = useState<{ key: typeof readKey; input: SavedReviewInput | null; cached?: Review } | null>(null);
  const [recentPreferences, setRecentPreferences] = useState<{ sourceKey: typeof sourceKey; value: KaiPreferences } | null>(null);
  const [approval, setApproval] = useState(() => getReviewSession()?.approval.scope === scope ? getReviewSession()!.approval : null);
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ digest: string; attempt: number; review: Review | null; error?: string } | null>(null);

  useEffect(() => subscribeToPkmDomainChanges(({ userId, domain }) => {
    if (userId === context.userId && domain === "financial") setRevision((value) => value + 1);
  }), [context.userId]);

  useEffect(() => {
    let cancelled = false;
    const current = () => !cancelled && context.isCurrent();
    void Promise.all([
      readPortfolioReviewInput(context, readKey.sourceKey),
      readSavedPortfolioReview(context).catch(() => null),
    ]).then(([input, stored]) => {
      if (!current()) return;
      setRecentPreferences({ sourceKey: readKey.sourceKey, value: input.preferences });
      setSaved({ key: readKey, input, cached: stored?.digest === input.digest ? stored.review : undefined });
    }).catch(async () => {
      if (!current()) return;
      setSaved({ key: readKey, input: null });
      const profile = await KaiProfileService.getProfile(context).catch(() => null);
      if (current() && profile) setRecentPreferences({ sourceKey: readKey.sourceKey, value: profile.preferences });
    });
    return () => { cancelled = true; };
  }, [context, readKey]);

  const snapshot = saved?.key === readKey && context.isCurrent() ? saved : null;
  const input = snapshot?.input;
  const cachedReview = snapshot?.cached;
  const activeModel = input?.model ?? initialModel;
  const enabled =
    approval !== null &&
    approval === getReviewSession()?.approval &&
    approval.scope === scope &&
    (!input || approval.sourceFence === input.sourceFence);

  useEffect(() => {
    if (input && approval && input.sourceFence !== approval.sourceFence) {
      if (getReviewSession()?.approval === approval) setReviewSession(null);
      setApproval(null);
      setSettled(null);
    }
  }, [input, approval]);

  useEffect(() => {
    // Allow in-flight review requests to finish cleanly even if the user
    // briefly switches browser tabs while waiting for the private agent.
    if (!input || cachedReview || !approval || !enabled || !context.isCurrent()) return;
    const abort = new AbortController();
    const current = () =>
      !abort.signal.aborted &&
      context.isCurrent() &&
      getReviewSession()?.approval === approval;
    void (async () => {
      try {
        const cached = getReviewSession()?.approval === approval ? getReviewSession()!.cached : undefined;
        const cacheGeneration =
          cached?.digest === input.digest
            ? undefined
            : await portfolioReviewCacheGeneration(context.userId);
        if (!current()) return;
        const review =
          cached?.digest === input.digest
            ? cached.review
            : await advisorRequest<Review>(context, "/portfolio-analysis", "POST", input.payload, abort.signal);
        if (!current()) return;
        const savedReview = { digest: input.digest, review };
        setReviewSession({ approval, cached: savedReview });
        setSettled({ digest: input.digest, attempt, review });
        setSaved((previous) => (previous?.input === input ? { ...previous, cached: review } : previous));
        if (cacheGeneration !== undefined) {
          void savePortfolioReviewOnDevice(context, savedReview, cacheGeneration);
        }
      } catch (error) {
        if (!current()) return;
        const message =
          isRequestTimeoutError(error) || (error instanceof AdvisorReviewError && error.status === 504)
            ? "The review timed out."
            : error instanceof AdvisorReviewError && error.status === 429
              ? "The review service is busy."
              : "AgentOne couldn’t finish this review.";
        setSettled({ digest: input.digest, attempt, review: null, error: message });
      }
    })();
    return () => abort.abort();
  }, [approval, attempt, cachedReview, context, enabled, input]);

  const result = input && enabled && settled?.digest === input.digest && settled.attempt === attempt ? settled : null;
  const review = result?.review ?? cachedReview;
  const preferences = recentPreferences?.sourceKey === sourceKey ? recentPreferences.value : null;
  const missing =
    input &&
    [
      input.payload.horizon === null ? "withdrawal timing" : null,
      input.payload.loss_capacity === null ? "ability to absorb losses" : null,
    ]
      .filter(Boolean)
      .join(" and ");

  return (
    <section aria-label="Portfolio review" className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <div className="flex items-center gap-2">
          <h2 className="ui-text-section-label">Portfolio review</h2>
          {review ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
              <ShieldCheck className="size-3" aria-hidden="true" />
              Ready
            </span>
          ) : null}
        </div>
        {enabled ? (
          <button
            type="button"
            className={styles.quietAction}
            onClick={() => {
              if (getReviewSession()?.approval === approval) setReviewSession(null);
              setSettled(null);
              setApproval(null);
            }}
          >
            Turn off automatic review
          </button>
        ) : null}
      </div>

      {/* Executive Portfolio Verdict & Score Card */}
      <SurfaceCard>
        <SurfaceCardContent className="p-4 sm:p-5">
          {saved?.key === readKey && !input ? (
            <div className={styles.row}>
              <p role="status" className="ui-text-helper-text">The saved portfolio could not be read.</p>
              <button type="button" className={styles.quietAction} onClick={() => setSourceRetry((value) => value + 1)}>
                Retry
              </button>
            </div>
          ) : review ? (
            <div className="space-y-4">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
                {review.score !== null ? (
                  <PortfolioScoreGauge score={review.score} />
                ) : null}
                <div className="min-w-0 flex-1 space-y-2.5">
                  <div className="space-y-1">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Executive Verdict
                    </p>
                    <p className="text-base font-semibold leading-snug text-foreground">
                      {review.takeaway}
                    </p>
                  </div>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {review.reason}
                  </p>
                </div>
              </div>

              {review.next_step ? (
                <div className="flex items-start gap-2.5 rounded-xl border border-primary/20 bg-primary/5 px-3.5 py-3">
                  <Compass className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-xs font-semibold text-foreground">Recommended next step</p>
                    <p className="text-xs leading-relaxed text-muted-foreground">{review.next_step}</p>
                  </div>
                </div>
              ) : null}

              {review.advisor_reason ? (
                <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/8 px-3.5 py-3">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-xs font-semibold text-foreground">Human advisor check suggested</p>
                    <p className="text-xs leading-relaxed text-muted-foreground">{review.advisor_reason}</p>
                  </div>
                </div>
              ) : null}

              {review.score === null ? (
                <div className={cn(styles.row, "border-t border-border/60 pt-2.5")}>
                  <h3 className="ui-text-section-label">Portfolio score</h3>
                  <p className="ui-text-helper-text">{missing ? `Add ${missing}` : "Unavailable"}</p>
                </div>
              ) : null}
            </div>
          ) : result?.error ? (
            <div className={styles.row}>
              <p role="status" className="ui-text-helper-text">{result.error}</p>
              <button type="button" className={styles.quietAction} onClick={() => setAttempt((value) => value + 1)}>
                Retry review
              </button>
            </div>
          ) : enabled ? (
            <div className="space-y-3" role="status" aria-live="polite">
              <div className="flex items-center gap-2.5">
                <Loader2 className="size-4 shrink-0 animate-spin text-primary" aria-hidden="true" />
                <p className="text-sm font-medium text-foreground">
                  Reviewing your saved portfolio…
                </p>
              </div>
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-1 text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="size-3" aria-hidden="true" />
                  Holdings &amp; weights ready
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-1 text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="size-3" aria-hidden="true" />
                  Mix &amp; stress test ready
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-1 text-primary">
                  <Sparkle className="size-3" aria-hidden="true" />
                  Scoring &amp; next steps…
                </span>
              </div>
            </div>
          ) : !input ? (
            <div className="flex items-center gap-2" role="status">
              <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
              <p className="ui-text-helper-text">Opening your saved review…</p>
            </div>
          ) : (
            <div className={styles.row}>
              <p id={disclosureId} className="ui-text-helper-text">
                Allow AgentOne to review this portfolio summary as you save changes. The latest review stays on this device.
              </p>
              <ShellActionSurface
                variant="pill"
                aria-describedby={disclosureId}
                onClick={() => {
                  if (input && context.isCurrent()) {
                    const next = { scope, sourceFence: input.sourceFence };
                    setReviewSession({ approval: next });
                    setApproval(next);
                  }
                }}
              >
                Allow portfolio review
              </ShellActionSurface>
            </div>
          )}
        </SurfaceCardContent>
      </SurfaceCard>

      {/* Instant Quantitative KPI Strip — paints on Frame 1 */}
      {activeModel ? <PortfolioQuantitativeStrip model={activeModel} /> : null}

      {/* Interactive Portfolio Mix & Stress Test */}
      <PortfolioAnalysis model={activeModel} loading={!activeModel && saved?.key !== readKey} />

      {/* Top Holdings Weight & Attribution Breakdown */}
      {activeModel ? <PortfolioTopPositionsCard model={activeModel} /> : null}

      {/* Investor Profile & Persona Preferences */}
      {preferences ? (
        <SurfaceCard>
          <SurfaceCardContent className="space-y-2 px-4 py-2">
            <PortfolioPersona
              context={context}
              preferences={preferences}
              onSaved={(value) => {
                setRecentPreferences({ sourceKey, value });
              }}
            />
          </SurfaceCardContent>
        </SurfaceCard>
      ) : null}
    </section>
  );
}
