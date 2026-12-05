"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, RefreshCw, Scale } from "@/components/icons";
import { APP_MEASURE_STYLES } from "@/components/app-ui/app-page-shell";

import { Button } from "@/lib/morphy-ux/button";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import financeStyles from "@/components/kai/shared/finance-workspace.module.css";
import { Icon } from "@/lib/morphy-ux/ui";
import type { AnalysisHistoryEntry } from "@/lib/services/kai-history-service";
import { cn } from "@/lib/utils";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { toInvestorDecisionLabel } from "@/lib/copy/investor-language";
import {
  fetchLatestMarketSnapshot,
  getLatestMarketSnapshotFromCache,
  marketSnapshotForTicker,
  pickPreferredMarketSnapshot,
  type TickerMarketSnapshot,
} from "@/lib/kai/market-snapshot";

import { formatCurrency } from "@/lib/kai/market-value-format";
import { useMarketCurrency } from "@/lib/kai/use-market-currency";
interface AnalysisSummaryViewProps {
  entry: AnalysisHistoryEntry;
  onBack?: () => void;
  onOpenDebate?: () => void;
  onReanalyze?: (ticker: string) => void;
  embedded?: boolean;
  userId?: string;
  vaultOwnerToken?: string;
  showHeader?: boolean;
  compact?: boolean;
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.replace("%", ""));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pickString(values: unknown[], fallback: string): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return fallback;
}

function formatTimestamp(value: string | undefined): string {
  if (!value) return "Updated recently";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "Updated recently";
  return parsed.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function resolveOwnsPosition(entry: AnalysisHistoryEntry, userId?: string): boolean | null {
  const rawCard = (entry.raw_card || {}) as Record<string, unknown>;
  const directFlags = [rawCard.owns_position, rawCard.is_position_owned, rawCard.in_portfolio];
  for (const flag of directFlags) {
    if (typeof flag === "boolean") return flag;
  }
  if (!userId) return null;

  const cache = CacheService.getInstance();
  const cachedPortfolio =
    cache.get<Record<string, unknown>>(CACHE_KEYS.PORTFOLIO_DATA(userId)) ??
    cache.get<Record<string, unknown>>(CACHE_KEYS.DOMAIN_DATA(userId, "financial"));
  const holdingsRaw =
    cachedPortfolio && Array.isArray(cachedPortfolio.holdings)
      ? cachedPortfolio.holdings
      : cachedPortfolio &&
          cachedPortfolio.portfolio &&
          typeof cachedPortfolio.portfolio === "object" &&
          !Array.isArray(cachedPortfolio.portfolio) &&
          Array.isArray((cachedPortfolio.portfolio as Record<string, unknown>).holdings)
        ? ((cachedPortfolio.portfolio as Record<string, unknown>).holdings as unknown[])
        : [];
  const targetTicker = String(entry.ticker || "").trim().toUpperCase();
  if (!targetTicker) return null;
  const targetVariants = new Set([
    targetTicker,
    targetTicker.replace(/\./g, "-"),
    targetTicker.replace(/-/g, "."),
  ]);
  const found = holdingsRaw.some((row) => {
    if (!row || typeof row !== "object") return false;
    const symbol = String((row as Record<string, unknown>).symbol || "")
      .trim()
      .toUpperCase();
    return targetVariants.has(symbol);
  });
  return found;
}

function resolveCurrentPrice(rawCard: Record<string, unknown>): number | null {
  const snapshot = rawCard.market_snapshot as Record<string, unknown> | undefined;
  return snapshot && typeof snapshot === "object" ? readNumber(snapshot.last_price) : null;
}

function resolveDailyChangePct(rawCard: Record<string, unknown>): number | null {
  const snapshot = rawCard.market_snapshot as Record<string, unknown> | undefined;
  return snapshot && typeof snapshot === "object" ? readNumber(snapshot.change_pct) : null;
}

function resolveRawCardMarketSnapshot(
  rawCard: Record<string, unknown>,
  ticker: string,
  _fallbackObservedAt?: string
): TickerMarketSnapshot | null {
  const marketSnapshotRaw =
    rawCard.market_snapshot &&
    typeof rawCard.market_snapshot === "object" &&
    !Array.isArray(rawCard.market_snapshot)
      ? (rawCard.market_snapshot as Record<string, unknown>)
      : {};
  const direct = readNumber(marketSnapshotRaw.last_price);
  if (rawCard.market_snapshot && typeof rawCard.market_snapshot === "object") {
    return {
      ticker: ticker.trim().toUpperCase(),
      last_price: direct !== null && direct > 0 ? direct : null,
      change_pct: readNumber(marketSnapshotRaw.change_pct),
      observed_at:
        (typeof marketSnapshotRaw.observed_at === "string" && marketSnapshotRaw.observed_at) ||
        null,
      source:
        (typeof marketSnapshotRaw.source === "string" && marketSnapshotRaw.source) ||
        "decision_payload.market_snapshot",
    };
  }

  const fallback = resolveCurrentPrice(rawCard);
  if (fallback !== null && fallback > 0) {
    return {
      ticker: ticker.trim().toUpperCase(),
      last_price: fallback,
      change_pct: resolveDailyChangePct(rawCard),
      observed_at: null,
      source: "decision_payload.fallback",
    };
  }

  return null;
}

function ScoreBar({
  label,
  description,
  value,
  valueLabel,
  tone,
}: {
  label: string;
  description?: string;
  value: number | null;
  valueLabel?: string;
  tone: "neutral" | "positive" | "warning" | "negative";
}) {
  const clamped = value === null ? null : Math.max(0, Math.min(10, value));
  return (
    <div className={cn("space-y-2 border-t border-border", description ? "pt-4" : "pt-2.5")}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold">{label}</p>
        <p className="text-sm font-medium tabular-nums">
          {valueLabel || (clamped === null ? "N/A" : `${clamped.toFixed(1)} / 10`)}
        </p>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            "h-full w-full rounded-full transition-transform duration-150",
            tone === "positive" && "bg-emerald-500",
            tone === "negative" && "bg-rose-500",
            tone === "warning" && "bg-blue-500",
            tone === "neutral" && "bg-zinc-900 dark:bg-zinc-100"
          )}
          style={{ transform: `translateX(-${100 - (clamped === null ? 0 : clamped * 10)}%)` }}
        />
      </div>
      {description ? <p className="text-xs leading-relaxed text-muted-foreground">{description}</p> : null}
    </div>
  );
}

export function AnalysisSummaryView({
  entry,
  onBack,
  onOpenDebate,
  onReanalyze,
  embedded = false,
  userId,
  vaultOwnerToken,
  showHeader = true,
  compact = false,
}: AnalysisSummaryViewProps) {
  useMarketCurrency();
  const rawCard = useMemo(
    () =>
      entry.raw_card && typeof entry.raw_card === "object"
        ? (entry.raw_card as Record<string, unknown>)
        : {},
    [entry.raw_card]
  );
  const entryRecord = entry as unknown as Record<string, unknown>;
  const rawCardSnapshot = useMemo(
    () =>
      resolveRawCardMarketSnapshot(
        rawCard,
        entry.ticker,
        String(rawCard.analysis_updated_at || entry.timestamp || "")
      ),
    [entry.ticker, entry.timestamp, rawCard]
  );
  const [marketSnapshotState, setMarketSnapshot] = useState<TickerMarketSnapshot | null>(
    rawCardSnapshot
  );
  const marketSnapshot = marketSnapshotForTicker(marketSnapshotState, entry.ticker);

  useEffect(() => {
    setMarketSnapshot(rawCardSnapshot);
  }, [rawCardSnapshot, entry.ticker]);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;

    const cached = getLatestMarketSnapshotFromCache(userId, entry.ticker);
    if (!cancelled) {
      setMarketSnapshot((prev) => pickPreferredMarketSnapshot(prev, cached, entry.ticker));
    }

    if (!vaultOwnerToken) return () => {
      cancelled = true;
    };

    void (async () => {
      try {
        const live = await fetchLatestMarketSnapshot({
          userId,
          ticker: entry.ticker,
          vaultOwnerToken,
          daysBack: 7,
        });
        if (!cancelled) {
          setMarketSnapshot((prev) => pickPreferredMarketSnapshot(prev, live, entry.ticker));
        }
      } catch {
        // Non-blocking: keep best known snapshot.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [entry.ticker, userId, vaultOwnerToken]);

  const companyStrength = readNumber(rawCard.company_strength_score);
  const marketTrendScore = readNumber(rawCard.market_trend_score);
  const fairValueScore = readNumber(rawCard.fair_value_score);
  const fairValueGapPct = readNumber(rawCard.fair_value_gap_pct);
  const marketTrendLabel = String(rawCard.market_trend_label || "Trend unavailable");
  const fairValueLabel = String(rawCard.fair_value_label || "Fair value unavailable");
  const currentPrice = marketSnapshot?.last_price ?? resolveCurrentPrice(rawCard);
  const todayChangePct = marketSnapshot?.change_pct ?? resolveDailyChangePct(rawCard);
  const priceLabel = formatCurrency(currentPrice);
  const fairValueGapLabel =
    fairValueGapPct === null
      ? null
      : `${fairValueGapPct >= 0 ? "+" : ""}${fairValueGapPct.toFixed(1)}% gap at analysis`;
  const companyStrengthDetail = pickString(
    [
      (rawCard.fundamental_insight as Record<string, unknown> | undefined)?.summary,
      entryRecord.fundamental_summary,
      entry.final_statement,
    ],
    "Company fundamentals summary is being refreshed."
  );
  const marketTrendDetail = pickString(
    [
      (rawCard.sentiment_insight as Record<string, unknown> | undefined)?.summary,
      entryRecord.sentiment_summary,
      rawCard.sentiment_summary,
    ],
    marketTrendLabel !== "Trend unavailable"
      ? `Market sentiment currently reads ${marketTrendLabel.toLowerCase()}.`
      : "Market trend context is being refreshed."
  );
  const fairValueDetail = pickString(
    [
      (rawCard.valuation_insight as Record<string, unknown> | undefined)?.summary,
      entryRecord.valuation_summary,
      rawCard.valuation_summary,
    ],
    fairValueGapLabel
      ? `Valuation assessment: ${fairValueLabel} (${fairValueGapLabel}).`
      : fairValueLabel !== "Fair value unavailable"
        ? `Valuation assessment: ${fairValueLabel}.`
        : "Fair value context is being refreshed."
  );
  const marketTrendLower = marketTrendLabel.toLowerCase();
  const marketTrendTone: "neutral" | "positive" | "warning" | "negative" =
    marketTrendLower.includes("bear") ||
    marketTrendLower.includes("negative") ||
    marketTrendLower.includes("down")
      ? "negative"
      : marketTrendLower.includes("bull") ||
          marketTrendLower.includes("positive") ||
          marketTrendLower.includes("up")
        ? "positive"
        : "neutral";
  const fairValueLower = fairValueLabel.toLowerCase();
  const fairValueTone: "neutral" | "positive" | "warning" | "negative" =
    fairValueLower.includes("under")
      ? "positive"
      : fairValueLower.includes("over")
        ? "negative"
        : "warning";
  const shortRecommendation = String(
    rawCard.short_recommendation || entry.final_statement || "Recommendation unavailable."
  );
  const updatedAt = formatTimestamp(String(rawCard.analysis_updated_at || entry.timestamp || ""));
  const ownsPosition = useMemo(() => resolveOwnsPosition(entry, userId), [entry, userId]);
  const decisionPresentation = useMemo(
    () => toInvestorDecisionLabel(entry.decision, ownsPosition),
    [entry.decision, ownsPosition]
  );
  const decisionToneClass =
    decisionPresentation.tone === "positive"
      ? "text-emerald-700 dark:text-emerald-400"
      : decisionPresentation.tone === "negative"
        ? "text-rose-700 dark:text-rose-400"
        : "text-foreground";

  return (
    <div className={cn(financeStyles.detail, "mx-auto w-full space-y-5 pt-1")} style={APP_MEASURE_STYLES.reading}>
      {!embedded ? (
        <div className="flex items-center justify-between gap-3">
          <Button type="button" variant="none" effect="fade" size="sm" onClick={onBack} disabled={!onBack}>
            <Icon icon={ArrowLeft} size="sm" className="mr-1" aria-hidden="true" />
            History
          </Button>
          <Button
            type="button"
            variant="none"
            effect="fade"
            size="sm"
            onClick={() => onReanalyze?.(entry.ticker)}
            disabled={!onReanalyze}
          >
            <Icon icon={RefreshCw} size="sm" className="mr-1" aria-hidden="true" />
            Re-analyze
          </Button>
        </div>
      ) : null}

      {showHeader ? (
        <div className="flex items-center gap-4 px-1">
          <div className="grid h-14 w-14 place-items-center rounded-full bg-black text-sm font-semibold text-white dark:bg-white dark:text-black">
            {entry.ticker.slice(0, 1)}
          </div>
          <div>
            <h2 className="ui-text-section-label">{entry.ticker} Insight</h2>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <span className="text-sm tabular-nums text-muted-foreground">{priceLabel}</span>
              {todayChangePct !== null ? (
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 text-xs font-semibold",
                    todayChangePct >= 0
                      ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : "bg-rose-500/10 text-rose-600 dark:text-rose-400"
                  )}
                >
                  Today {todayChangePct >= 0 ? "+" : ""}
                  {todayChangePct.toFixed(2)}%
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">Today's status unavailable</span>
              )}
              {fairValueGapLabel ? (
                <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                  {fairValueGapLabel}
                </span>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      <SurfaceCard className={compact ? "!bg-transparent shadow-none" : undefined}>
        <SurfaceCardContent className={compact ? "space-y-2 p-0" : "space-y-3 p-4"}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            {compact ? null : <span className="text-sm font-semibold text-foreground">Analysis</span>}
            <span className="text-xs font-medium text-muted-foreground">At analysis · {updatedAt}</span>
          </div>

          {rawCard.analysis_degraded ? <p role="status" className="text-sm text-muted-foreground">
            Limited analysis{Array.isArray(rawCard.degraded_agents) && rawCard.degraded_agents.length ? ` · ${rawCard.degraded_agents.join(", ")}` : ""}
          </p> : null}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground">
                Overall Decision
              </p>
              <span className={cn("text-sm font-medium", decisionToneClass)}>
                {decisionPresentation.label}
              </span>
            </div>
            {compact ? null : <p className="mt-2 text-sm text-muted-foreground">{decisionPresentation.guidance}</p>}
          </div>

          <ScoreBar
            label="Company Strength"
            value={companyStrength}
            tone="neutral"
            description={compact ? undefined : companyStrengthDetail}
          />

          <ScoreBar
            label="Market Trend"
            value={marketTrendScore}
            valueLabel={marketTrendLabel}
            tone={marketTrendTone}
            description={compact ? undefined : marketTrendDetail}
          />

          <ScoreBar
            label="Fair Value"
            value={fairValueScore}
            valueLabel={fairValueLabel}
            tone={fairValueTone}
            description={compact ? undefined : fairValueDetail}
          />
        </SurfaceCardContent>
      </SurfaceCard>

      {compact ? null : <SurfaceCard>
        <SurfaceCardContent className="space-y-3 p-4">
          <div className="space-y-2">
            <p className="text-sm font-medium leading-relaxed">{shortRecommendation}</p>
            <p className="mt-2 text-xs font-medium text-muted-foreground">
              What to consider
            </p>
          </div>
          {!embedded && onOpenDebate ? (
            <Button type="button" variant="none" effect="fade" size="sm" onClick={onOpenDebate}>
              <Icon icon={Scale} size="sm" className="mr-1" aria-hidden="true" />
              Open Detailed Debate
            </Button>
          ) : null}
        </SurfaceCardContent>
      </SurfaceCard>}
    </div>
  );
}
