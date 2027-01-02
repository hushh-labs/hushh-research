"use client";

import { marketNewsArticleUrl } from "@/lib/finance/market-news-diversity";
import { Browser } from "@capacitor/browser";
import { marketNewsCoverSources } from "@/components/finance/cards/market-news-briefing";
import { nativeFinanceArtworkSource } from "@/lib/capacitor/native-finance-content";
import { symbolAvatarFallback } from "@/components/finance/shared/symbol-avatar";
import { NativeFinanceLayer, useNativeFinancePaneActive } from "../native-finance-workspace";
import { useVault } from "@/lib/vault/vault-context";
import type { NativeWorkspaceSurfaceSection } from "@/lib/capacitor/native-workspace-surface";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ChartColumnIncreasing,
  Cpu,
  LineChart,
  Loader2,
  Percent,
  RefreshCw,
  TrendingDown,
  TrendingUp,
  type LucideIcon,
  Zap,
} from "@/components/icons";
import { IndexSparkline, MarketIndexDetailSurface } from "@/components/finance/cards/market-index-detail";
import { MarketMoverDetailSurface, type MarketMoverSelection } from "@/components/finance/cards/market-mover-detail-surface";
import { AppPageContentRegion } from "@/components/app-ui/app-page-shell";
import { SectionHeader } from "@/components/app-ui/page-sections";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import marketBriefingStyles from "@/components/finance/shared/market-briefing.module.css";
import { KaiWorkspaceHeader } from "@/components/finance/finance-workspace-header";
import { MarketHomeLoadingSkeleton } from "@/components/finance/shared/finance-loading-skeletons";
import { ConnectPortfolioCta } from "@/components/finance/cards/connect-portfolio-cta";
import { FinanceMoneySummaryCard } from "@/components/finance/cards/finance-money-summary-card";
import { SectorRotationChart, useSectorRotationModel, getMarketSectorPeriodVoiceInventory } from "@/components/finance/cards/sector-rotation-chart";
export { SectorRotationChart, getMarketSectorPeriodVoiceInventory, sectorRowsForPeriod } from "@/components/finance/cards/sector-rotation-chart";
import { OneMarketNewsBriefing } from "@/components/finance/cards/market-news-briefing";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
export { OneMarketNewsBriefing, OneMarketNewsCover, marketNewsImageUrl, shouldShowNewsCompanyLogo } from "@/components/finance/cards/market-news-briefing";
import { PermissionGate } from "@/components/privacy/permission-gate/permission-gate";
import {
  type MarketOverviewDetailPanel,
  type MarketOverviewMetric,
} from "@/components/finance/cards/market-overview-grid";
import {
  marketSurfaceVariablesClassName,
} from "@/components/finance/shared/market-surface-theme";
import {
  getLocalMarketPreviewPayload,
  isLocalMarketPreviewRequest,
} from "@/components/finance/shared/local-market-preview";
import type { ThemeFocusItem } from "@/components/finance/cards/theme-focus-list";
import { Button } from "@hushh/morphy/ui/button";
import type { KaiHomeInsightsV2 } from "@/lib/services/api-service";
import { diversifyMarketNewsRows } from "@/lib/finance/market-news-diversity";
import { useAuth } from "@/hooks/use-auth";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { useIndiaMarketHome } from "@/lib/finance/use-india-market-home";
import type { MarketRegion } from "@/lib/finance/market-region";
import { useMarketCurrency } from "@/lib/finance/use-market-currency";
import { cn } from "@/lib/utils";
import { useKaiMarketHome } from "@/components/finance/shared/finance-market-home-context";
import { formatMarketQuoteTime, formatOverviewAsOf } from "@/lib/finance/market-quote-time";
import { useStockHistoryLoader } from "@/lib/finance/stock-history-resource";
import {
  isMarketSessionOpen,
  useLiveMarketQuotes,
  type TickFlashDirection,
} from "@/lib/finance/use-live-market-quotes";
import type { PublicStockQuote } from "@/lib/services/public-stock-quote";
import { toMoverGroups, type OneMarketDisplayRow } from "@/lib/finance/market-mover-rows";
import { formatMoverVolume, OneMarketMovers, openOneMarketHref, type MoverViewMode } from "@/components/finance/cards/one-market-movers";

export { OneMarketMovers, balancedMoverCount } from "@/components/finance/cards/one-market-movers";
export { toMoverGroups } from "@/lib/finance/market-mover-rows";
import { buildKaiMarketRoute, ROUTES } from "@/lib/navigation/routes";
import {
  usePublishVoiceSurfaceMetadata,
  useVoiceSurfaceControlTracking,
} from "@/lib/finance/actions/voice-surface-metadata";

function useRetainedSurfaceSelection<T>(
  selection: T | null,
  delayMs = 180,
): T | null {
  const [retained, setRetained] = useState<T | null>(selection);

  useEffect(() => {
    if (selection) {
      setRetained(selection);
      return;
    }

    const timeout = window.setTimeout(() => {
      setRetained(null);
    }, delayMs);

    return () => window.clearTimeout(timeout);
  }, [delayMs, selection]);

  return retained;
}

const THEME_ICON_MAP: Array<{ test: RegExp; icon: LucideIcon }> = [
  { test: /ai|chip|semi|data|cloud|infra/i, icon: Cpu },
  { test: /rate|yield|inflation|macro/i, icon: Percent },
  { test: /energy|oil|gas|renewable|power/i, icon: Zap },
];

const oneMarketRootClassName = cn(
  marketSurfaceVariablesClassName,
  "relative isolate mx-auto flex min-h-0 w-full !max-w-none flex-col overflow-x-hidden !px-0 pb-0",
  "bg-transparent font-sans text-[color:var(--one-fg)] antialiased",
  // The page background always matches the app shell (--background) so the
  // route never paints its own lighter panel inside the shell (the "double
  // layout" partition). Cards/surfaces/text route through the same
  // --app-card-*/--foundation-* tokens Profile, Consent, and Feed use, so
  // Kai's edges/shadows/text match those refined surfaces instead of a
  // route-local palette.
  "[--one-bg:var(--background)] [--one-card:var(--app-card-surface-default-solid)] [--one-surface:var(--app-card-surface-compact)]",
  "[--one-hairline:var(--foundation-hairline)] [--one-line:var(--foundation-hairline)]",
  "[--one-fg:var(--foreground)] [--one-fg2:var(--muted-foreground)] [--one-fg3:color-mix(in_oklab,var(--muted-foreground)_82%,transparent)]",
  "[--one-blue:var(--app-accent)] [--one-link:var(--app-accent-deep)]",
  "dark:[--one-blue:var(--app-accent)] dark:[--one-link:var(--app-accent-deep)]",
  "[--one-up:var(--app-success-deep)] dark:[--one-up:var(--app-success-bright)]",
  "[--one-down:var(--app-destructive-deep)] dark:[--one-down:var(--app-destructive-bright)]",
  "[--one-news-neutral:#dfe1e6] [--one-news-neutral-ink:#565a63]",
  "dark:[--one-news-neutral:#8e8e93] dark:[--one-news-neutral-ink:#ffffff]",
  "[--one-indigo:#5856d6] [--one-indigo-t:rgba(88,86,214,0.12)]",
  "[--one-orange:#ff9500] [--one-orange-t:rgba(255,149,0,0.14)]",
  "[--one-teal:#30b0c7] [--one-teal-t:rgba(48,176,199,0.13)]",
  "[--one-glass-fill:linear-gradient(135deg,rgba(255,255,255,0.45),rgba(255,255,255,0.16))]",
  "dark:[--one-glass-fill:linear-gradient(135deg,rgba(44,44,46,0.86),rgba(28,28,30,0.62))]",
  "[--one-glass-float:0_16px_38px_-20px_rgba(0,0,0,0.28),0_4px_12px_-8px_rgba(0,0,0,0.10)]",
  "[--one-gutter:0px]",
);

const INDIA_INDEX_SPECS = [
  { label: "NIFTY 50", symbol: "^NSEI", match: (label: string) => label === "nifty 50" },
  { label: "SENSEX", symbol: "^BSESN", match: (label: string) => label.includes("sensex") },
  { label: "NIFTY Bank", symbol: "^NSEBANK", match: (label: string) => label.includes("bank") },
  { label: "NIFTY IT", symbol: "^CNXIT", match: (label: string) => label === "nifty it" },
];

const US_INDEX_SPECS = [
  {
    label: "S&P 500",
    symbol: "^GSPC",
    match: (label: string) =>
      label.includes("s&p") || label.includes("sp 500"),
  },
  { label: "NASDAQ Composite", symbol: "^IXIC", match: (label: string) => label.includes("nasdaq") },
  { label: "Dow Jones", symbol: "^DJI", match: (label: string) => label.includes("dow") },
  {
    label: "Russell 2000",
    symbol: "^RUT",
    match: (label: string) => label.includes("russell"),
  },
];

export function overlayLiveQuotesOntoMarketPayload(
  payload: KaiHomeInsightsV2 | null,
  liveQuotes: Record<string, PublicStockQuote>,
  livePointsBySymbol: Record<string, Array<{ t: number; p: number }>>,
  region: MarketRegion = "US",
): KaiHomeInsightsV2 | null {
  if (!payload || Object.keys(liveQuotes).length === 0) return payload;
  const specs = region === "IN" ? INDIA_INDEX_SPECS : US_INDEX_SPECS;

  const nextOverview = Array.isArray(payload.market_overview)
    ? payload.market_overview.map((row) => {
        const lowerLabel = String(row?.label || "").toLowerCase();
        if (!row || lowerLabel.includes("market status")) return row;
        const resolvedSymbol = (
          row.symbol ||
          specs.find((spec) => spec.match(lowerLabel))?.symbol ||
          ""
        )
          .trim()
          .toUpperCase();
        if (!resolvedSymbol) return row;
        const quote = liveQuotes[resolvedSymbol];
        if (!quote || quote.stale) return row;

        const rowPoints = Array.isArray(row.sparkline_points) ? row.sparkline_points : undefined;
        const basePoints =
          quote.sparklinePoints && quote.sparklinePoints.length >= (rowPoints?.length ?? 0)
            ? quote.sparklinePoints
            : rowPoints;
        const accPoints = livePointsBySymbol[resolvedSymbol];
        let mergedPoints: Array<{ t: number; p: number }> | undefined = basePoints
          ? [...basePoints]
          : accPoints && accPoints.length >= 2
            ? [...accPoints]
            : undefined;

        if (mergedPoints && mergedPoints.length >= 2) {
          if (accPoints && accPoints.length > 0) {
            for (const pt of accPoints) {
              const last = mergedPoints[mergedPoints.length - 1]!;
              if (pt.t > last.t) {
                mergedPoints.push(pt);
              } else if (pt.t === last.t && pt.p !== last.p) {
                mergedPoints[mergedPoints.length - 1] = pt;
              }
            }
          }
          const tail = mergedPoints[mergedPoints.length - 1]!;
          if (tail.p !== quote.price) {
            const qSec = quote.quotedAt ? Math.floor(Date.parse(quote.quotedAt) / 1000) : tail.t + 1;
            mergedPoints.push({
              t: Math.max(tail.t + 1, Number.isFinite(qSec) && qSec > 0 ? qSec : tail.t + 1),
              p: quote.price,
            });
          }
          mergedPoints = mergedPoints.slice(-260);
        }

        let mergedSparkline: number[] | undefined;
        if (mergedPoints && mergedPoints.length >= 2) {
          mergedSparkline = mergedPoints.map((pt) => pt.p);
        } else if (quote.sparkline && quote.sparkline.length >= 2) {
          mergedSparkline =
            quote.sparkline[quote.sparkline.length - 1] === quote.price
              ? quote.sparkline
              : [...quote.sparkline, quote.price];
          mergedPoints = undefined;
        } else if (Array.isArray(row.sparkline) && row.sparkline.length >= 2) {
          mergedSparkline =
            row.sparkline[row.sparkline.length - 1] === quote.price
              ? row.sparkline
              : [...row.sparkline, quote.price];
          mergedPoints = undefined;
        }

        return {
          ...row,
          symbol: resolvedSymbol,
          value: quote.price,
          delta_pct:
            typeof quote.changePct === "number" && Number.isFinite(quote.changePct)
              ? quote.changePct
              : row.delta_pct,
          as_of: quote.quotedAt || row.as_of,
          is_delayed: Boolean(quote.delayed),
          degraded: false,
          market_state: isMarketSessionOpen(region)
            ? ("open" as const)
            : (row.market_state ?? ("closed" as const)),
          ...(mergedSparkline ? { sparkline: mergedSparkline } : {}),
          ...(mergedPoints ? { sparkline_points: mergedPoints } : { sparkline_points: undefined }),
        };
      })
    : payload.market_overview;

  const overlayMoverList = <
    T extends {
      symbol?: string | null;
      price?: number | null;
      change_pct?: number | null;
      as_of?: string | null;
      degraded?: boolean | null;
      sparkline?: number[] | null;
    },
  >(
    items: T[] | undefined,
  ): T[] | undefined => {
    if (!Array.isArray(items)) return items;
    return items.map((item) => {
      const rawSym = String(item?.symbol || "").trim().toUpperCase();
      if (!rawSym) return item;
      const lookupSym =
        region === "IN" && !rawSym.endsWith(".NS") && !rawSym.endsWith(".BO")
          ? `${rawSym}.NS`
          : rawSym;
      const quote = liveQuotes[lookupSym] || liveQuotes[rawSym];
      if (!quote || quote.stale) return item;
      const baseSpark =
        quote.sparkline && quote.sparkline.length >= 2
          ? quote.sparkline
          : Array.isArray(item.sparkline) && item.sparkline.length >= 2
            ? item.sparkline
            : null;
      const nextSpark = baseSpark
        ? baseSpark[baseSpark.length - 1] === quote.price
          ? baseSpark
          : [...baseSpark, quote.price].slice(-120)
        : undefined;
      return {
        ...item,
        price: quote.price,
        change_pct:
          typeof quote.changePct === "number" && Number.isFinite(quote.changePct)
            ? quote.changePct
            : item.change_pct,
        as_of: quote.quotedAt || item.as_of,
        degraded: false,
        ...(nextSpark ? { sparkline: nextSpark } : {}),
      };
    });
  };

  const nextMovers = payload.movers
    ? {
        ...payload.movers,
        gainers: overlayMoverList(payload.movers.gainers) ?? [],
        losers: overlayMoverList(payload.movers.losers) ?? [],
        ...(payload.movers.active ? { active: overlayMoverList(payload.movers.active) } : {}),
      }
    : payload.movers;

  return {
    ...payload,
    market_overview: nextOverview,
    movers: nextMovers,
  };
}

export function toIndexStripItems(
  payload: KaiHomeInsightsV2 | null,
  region: MarketRegion = "US",
): MarketOverviewMetric[] {
  const overviewRows = Array.isArray(payload?.market_overview)
    ? payload.market_overview.filter(
        (row) =>
          Boolean(row?.label) &&
          !String(row.label).toLowerCase().includes("market status"),
      )
    : [];

  return (region === "IN" ? INDIA_INDEX_SPECS : US_INDEX_SPECS).map(({ label, symbol, match }) => {
    const row =
      overviewRows.find((candidate) =>
        (!candidate.symbol || candidate.symbol === symbol) &&
        match(String(candidate.label || "").toLowerCase()),
      ) || null;
    const metric = row && typeof row.value === "number" && Number.isFinite(row.value) && row.value > 0
      ? toIndexOverviewMetric({ ...row, label, symbol: row.symbol || symbol }, label)
      : { ...toIndexOverviewMetric(null, label), symbol };
    return region === "IN" && metric.detailPanel
      ? { ...metric, detailPanel: { ...metric.detailPanel, summary: "India equity index · points" } }
      : metric;
  });
}

function OneMarketSectionHeader({
  title,
  actionLabel,
  actionHref,
  actions,
  className,
}: {
  title: string;
  actionLabel?: string;
  actionHref?: string;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <SectionHeader
      title={title}
      accent="neutral"
      className={cn(marketBriefingStyles.sectionHeader, "[&_[data-slot=section-header-row]]:flex-row [&_[data-slot=section-header-row]]:items-center [&_[data-slot=section-header-actions]]:w-auto", className)}
      actions={actions ?? (actionLabel && actionHref ? (
        <button type="button" onClick={() => openOneMarketHref(actionHref)}
          className="relative isolate inline-flex min-h-11 items-center gap-1.5 overflow-hidden rounded-md px-1 text-xs font-semibold text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
          {actionLabel}<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          <MaterialRipple variant="none" effect="fade" className="z-10" />
        </button>
      ) : undefined)}
    />
  );
}

/**
 * Sparklines color the observed series relative to its first point.
 * Missing series render a neutral dashed guide.
 */
export function OneMarketIndexStrip({
  metrics,
  onMetricSelect,
  isLive = false,
  flashBySymbol,
}: {
  metrics: MarketOverviewMetric[];
  onMetricSelect: (metric: MarketOverviewMetric) => void;
  isLive?: boolean;
  flashBySymbol?: Record<string, TickFlashDirection>;
}) {
  if (!metrics.length) return null;
  const firstStatus = metrics[0]?.quoteStatus;
  const sharedStatus = firstStatus && metrics.every((metric) => metric.quoteStatus === firstStatus)
    ? firstStatus : null;
  return (
    <div className={marketBriefingStyles.typography}>
    <p className="mb-2 text-xs leading-[18px] text-muted-foreground">Index levels in points</p>
    <div className={cn(marketBriefingStyles.indexGrid, "grid w-full grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-border/50")}>
      {metrics.map((metric) => {
        const flash = metric.symbol ? flashBySymbol?.[metric.symbol] : undefined;
        return (
        <button key={metric.id || metric.label} type="button"
          onClick={() => onMetricSelect(metric)}
          aria-label={`${[`${metric.label}: ${metric.value}`, metric.delta, metric.quoteStatus].filter(Boolean).join(" · ")}. Open details`}
          className={cn(financeStyles.interactiveRow, "relative isolate flex min-w-0 flex-col items-stretch overflow-hidden rounded-sm px-3 py-2 text-left focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary sm:px-4")}>
          <span className="min-w-0">
            <span className={cn("block text-foreground", marketBriefingStyles.indexLabel)}>{metric.label}</span>
            <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">
              {!sharedStatus && metric.quoteStatus ? <span>{metric.quoteStatus}{metric.quotedAt ? " · " : ""}</span> : null}
              {metric.quotedAt ? <time className="whitespace-nowrap" dateTime={metric.quotedAt} title={formatOverviewAsOf(metric.quotedAt)}>
                {formatMarketQuoteTime(metric.quotedAt)}
              </time> : sharedStatus ? "Time unavailable" : null}
            </span>
          </span>
          <span className="mt-auto flex min-w-0 flex-col gap-1 pt-2 sm:pt-3">
            <span
              className={cn(
                "inline-block w-fit rounded px-1 -mx-1 text-foreground transition-colors duration-500",
                marketBriefingStyles.indexValue,
                flash === "up" && "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                flash === "down" && "bg-rose-500/15 text-rose-700 dark:text-rose-300",
              )}
            >
              {metric.value}
            </span>
            <span className={cn("text-xs font-medium tabular-nums",
              metric.tone === "positive" ? "text-[color:var(--one-up)]" : metric.tone === "negative" ? "text-[color:var(--one-down)]" : "text-muted-foreground")}>{metric.delta}</span>
          </span>
          <span className="mt-2 block min-w-0"><IndexSparkline tone={metric.tone} series={metric.sparkline} isLive={Boolean(isLive && !metric.degraded)} /></span>
          <MaterialRipple variant="none" effect="fade" disableHover className="z-10" />
        </button>
        );
      })}
    </div>
    {sharedStatus ? (
      <p className="border-t border-border/50 pt-3 text-xs leading-5 text-muted-foreground">
        {sharedStatus === "Saved quote" ? "Saved prices (last market close)" : sharedStatus}
      </p>
    ) : null}
    </div>
  );
}

function formatOneMarketPercent(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "N/A";
  const sign = value >= 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function sharedMoverQuoteTime(shown: OneMarketDisplayRow[]): string | null {
  const time = shown[0]?.asOf;
  return time && shown.every(row => row.asOf === time) && Number.isFinite(Date.parse(time)) ? time : null;
}

function isUnavailableText(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized === "n/a" ||
    normalized === "na" ||
    normalized === "unknown" ||
    normalized === "unavailable" ||
    normalized === "none" ||
    normalized === "null" ||
    normalized === "--" ||
    normalized === "-"
  );
}

function normalizeOverviewSource(
  source: string | null | undefined,
): string | null {
  if (!source) return null;
  const text = source.trim();
  if (!text || isUnavailableText(text)) return null;
  return text;
}

function formatOverviewValue(
  value: string | number | null | undefined,
  {
    label,
    degraded,
  }: {
    label: string;
    degraded: boolean;
  },
): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Math.abs(value) >= 1000) {
      return new Intl.NumberFormat("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(value);
    }
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(
      value,
    );
  }
  if (typeof value === "string" && value.trim() && !isUnavailableText(value))
    return value;
  const lowerLabel = label.toLowerCase();
  if (lowerLabel.includes("market status")) {
    return degraded ? "Status delayed" : "Updating status";
  }
  if (lowerLabel.includes("volatility") || lowerLabel.includes("vix")) {
    return degraded ? "Volatility delayed" : "Updating volatility";
  }
  // The strip renders a "Delayed" chip next to the label for degraded rows,
  // so the value slot stays factual instead of repeating "Data delayed".
  return degraded ? "Awaiting data" : "Updating";
}

function formatOverviewDelta(
  deltaPct: number | null | undefined,
  {
    label,
    degraded,
  }: {
    label: string;
    degraded: boolean;
  },
): string {
  if (typeof deltaPct !== "number" || !Number.isFinite(deltaPct)) {
    const lowerLabel = label.toLowerCase();
    if (lowerLabel.includes("market status")) {
      return degraded ? "Schedule fallback" : "Live session";
    }
    return "Change unavailable";
  }
  const sign = deltaPct >= 0 ? "+" : "";
  return `${sign}${deltaPct.toFixed(2)}%`;
}

function toOverviewTone(
  deltaPct: number | null | undefined,
  degraded: boolean,
): MarketOverviewMetric["tone"] {
  if (typeof deltaPct !== "number" || !Number.isFinite(deltaPct)) {
    return degraded ? "warning" : "neutral";
  }
  if (deltaPct > 0) return "positive";
  if (deltaPct < 0) return "negative";
  return "neutral";
}

function iconForOverview(
  label: string,
  tone: MarketOverviewMetric["tone"],
): LucideIcon {
  const lower = label.toLowerCase();
  if (lower.includes("volatility") || lower.includes("vix")) return Activity;
  if (lower.includes("yield") || lower.includes("rate"))
    return ChartColumnIncreasing;
  if (tone === "positive") return TrendingUp;
  if (tone === "negative") return TrendingDown;
  return LineChart;
}

function buildIndexDetailPanel(
  row: NonNullable<KaiHomeInsightsV2["market_overview"]>[number] | null,
  label: string,
  value: string,
  delta: string,
  tone: MarketOverviewMetric["tone"],
): MarketOverviewDetailPanel {
  const sourceLabel = normalizeOverviewSource(row?.source) || "Unavailable";
  const degraded = !row || Boolean(row.degraded);
  const quoteStatus = indexQuoteStatus(row);
  const isIndiaIndex = ["^NSEI", "^BSESN", "^NSEBANK", "^CNXIT"].includes(row?.symbol || "");

  return {
    eyebrow: "Overview",
    title: label,
    summary: isIndiaIndex ? "Indian equity index · points" : "US equity index · points",
    value,
    delta,
    statusLabel: quoteStatus,
    statusTone: degraded ? "warning" : tone,
    facts: [
      { label: "Source", value: sourceLabel },
      {
        label: row?.market_state === "closed" ? "Last close (local time)" : "Quoted (local time)",
        value: formatOverviewAsOf(row?.as_of),
      },
    ],
    sections: [
      {
        title: "About this quote",
        lines: [
          row?.degraded
            ? "Showing saved prices from the last completed market close until live quotes resume."
            : "Index levels and daily changes reflect the provider quote time above.",
        ],
      },
      {
        title: "Why it matters",
        lines: [
          "Use this benchmark to understand broad market conditions before reviewing advisor ideas or individual investments.",
        ],
      },
    ],
  };
}

function indexQuoteStatus(
  row: NonNullable<KaiHomeInsightsV2["market_overview"]>[number] | null,
): string {
  if (!row || typeof row.value !== "number" || !Number.isFinite(row.value) || row.value <= 0)
    return "Unavailable";
  const quotedAt = row.as_of ? Date.parse(row.as_of) : NaN;
  const age = Date.now() - quotedAt;
  if (row.market_state === "closed") return "Market closed";
  if (row.is_delayed || (row.market_state === "open" && age > 10 * 60 * 1000))
    return "Delayed";
  if (!Number.isFinite(quotedAt)) return "Time unavailable";
  if (row.degraded) return "Saved quote";
  return age > 10 * 60 * 1000 ? "Snapshot" : "Latest quote";
}

function toIndexOverviewMetric(
  row: NonNullable<KaiHomeInsightsV2["market_overview"]>[number] | null,
  fallbackLabel: string,
): MarketOverviewMetric {
  const degraded = !row || Boolean(row.degraded);
  const label = String(row?.label || fallbackLabel);
  const tone = toOverviewTone(row?.delta_pct, degraded);
  const value = formatOverviewValue(row?.value, { label, degraded });
  const delta = formatOverviewDelta(row?.delta_pct, {
    label,
    degraded,
  });
  const sparkline = Array.isArray(row?.sparkline)
    ? row.sparkline.filter(
        (point): point is number =>
          typeof point === "number" && Number.isFinite(point),
      )
    : undefined;
  return {
    id: label.toLowerCase().replace(/\s+/g, "-"),
    ...(row?.symbol ? { symbol: row.symbol } : {}),
    label,
    value,
    delta,
    tone,
    icon: iconForOverview(label, tone),
    degraded,
    quoteStatus: indexQuoteStatus(row),
    quotedAt: row?.as_of && Number.isFinite(Date.parse(row.as_of)) ? row.as_of : null,
    sparkline: sparkline && sparkline.length >= 2 ? sparkline : undefined,
    sparklinePoints: Array.isArray(row?.sparkline_points) && sparkline && row.sparkline_points.length === sparkline.length && row.sparkline_points.every((point, index) => Number.isFinite(point.t) && point.p === sparkline[index]) ? row.sparkline_points : undefined,
    chartTimeZone: ["^NSEI", "^BSESN", "^NSEBANK", "^CNXIT"].includes(row?.symbol || "") ? "Asia/Kolkata" : "America/New_York",
    detailPanel: buildIndexDetailPanel(row, label, value, delta, tone),
  };
}

function toThemeIcon(title: string): LucideIcon {
  const matched = THEME_ICON_MAP.find((row) => row.test.test(title));
  return matched?.icon || LineChart;
}

function isDummyTheme(
  theme: NonNullable<KaiHomeInsightsV2["themes"]>[number],
): boolean {
  const sourceTags = Array.isArray(theme.source_tags)
    ? theme.source_tags.map((tag) => String(tag || "").toLowerCase())
    : [];
  const hasFallbackTag = sourceTags.some(
    (tag) => tag.includes("fallback") || tag.includes("dummy"),
  );
  const subtitle = String(theme.subtitle || "")
    .trim()
    .toLowerCase();
  const hasHeadline = Boolean(String(theme.headline || "").trim());
  return (
    Boolean(theme.degraded) &&
    (hasFallbackTag || (!hasHeadline && subtitle.includes("sector rotation")))
  );
}

function toThemeItems(payload: KaiHomeInsightsV2 | null): ThemeFocusItem[] {
  const themes = payload?.themes || [];
  if (!Array.isArray(themes)) return [];
  return themes
    .filter(
      (theme): theme is NonNullable<KaiHomeInsightsV2["themes"]>[number] =>
        Boolean(theme),
    )
    .filter((theme) => !isDummyTheme(theme))
    .map((theme, idx) => ({
      id: `${String(theme.title || "theme")}-${idx}`,
      title: String(theme.title || "Theme"),
      subtitle: String(theme.subtitle || "Sector focus"),
      icon: toThemeIcon(String(theme.title || "")),
    }))
    .slice(0, 3);
}

function formatStatusUpdatedLabel(asOf: unknown): string | null {
  if (typeof asOf !== "string" || !asOf.trim()) return null;
  const updated = new Date(asOf);
  if (Number.isNaN(updated.getTime())) return null;
  const diffMs = Date.now() - updated.getTime();
  if (diffMs < 0) {
    return "Updated just now";
  }
  const diffMinutes = Math.floor(diffMs / 60000);
  if (diffMinutes < 1) return "Updated just now";
  if (diffMinutes === 1) return "Updated 1 min ago";
  if (diffMinutes < 60) return `Updated ${diffMinutes} min ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours === 1) return "Updated 1 hr ago";
  if (diffHours < 24) return `Updated ${diffHours} hrs ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return "Updated 1 day ago";
  return `Updated ${diffDays} days ago`;
}

function marketStatusBadge(payload: KaiHomeInsightsV2 | null): {
  label: string;
  className: string;
  isOpen: boolean;
  degraded: boolean;
  source: string | null;
  updatedLabel: string | null;
} | null {
  const row = payload?.market_overview?.find((candidate) =>
    String(candidate.label || "")
      .toLowerCase()
      .includes("market status"),
  );
  if (!row) return null;
  const value = formatOverviewValue(row.value, {
    label: String(row.label || "Market Status"),
    degraded: Boolean(row.degraded),
  });
  if (!value) return null;

  const degraded = Boolean(row.degraded);
  const isOpen = value.toLowerCase().includes("open");
  const source =
    typeof row.source === "string" && row.source.trim()
      ? row.source.trim()
      : null;
  const updatedLabel = formatStatusUpdatedLabel(row.as_of);

  if (degraded) {
    return {
      label: value,
      isOpen,
      degraded,
      source,
      updatedLabel,
      className:
        "border-amber-500/20 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    };
  }

  if (isOpen) {
    return {
      label: value,
      isOpen,
      degraded,
      source,
      updatedLabel,
      className:
        "border-emerald-500/20 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    };
  }

  return {
    label: value,
    isOpen,
    degraded,
    source,
    updatedLabel,
    className: "border-border/70 bg-background/80 text-muted-foreground",
  };
}

export function KaiMarketPreviewView() {
  const nativeActive = useNativeFinancePaneActive("market");
  const { vaultOwnerToken } = useVault();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const localPreviewPayload = useMemo(() => {
    const enabled = isLocalMarketPreviewRequest({
      pathname,
      searchParams,
      hostname: typeof window === "undefined" ? null : window.location.hostname,
    });
    return enabled ? getLocalMarketPreviewPayload() : null;
  }, [pathname, searchParams]);
  const {
    payload,
    loading,
    refreshing,
    error,
    activePickSource,
    loadInsights,
  } = useKaiMarketHome();
  const { userId } = useAuth();
  // Mount on first selection. After dismissal keep the sheet for its exit
  // animation, but stop its owner-scoped reads while there is no selection.
  const [selectedMover, setSelectedMover] = useState<MarketMoverSelection | null>();
  const [moverMode, setMoverMode] = useState<MoverViewMode>("directional");
  const [moversExpanded, setMoversExpanded] = useState(false);
  const toggleMoversExpanded = () => setMoversExpanded(value => !value);
  // The selected market is the Finance-wide currency mode; the layout's bridge resolves it
  // once (choice, portfolio, account, device) and this page only reads and changes it.
  const { region: marketRegion, selectRegion: chooseMarket } = useMarketCurrency();
  const indiaHome = useIndiaMarketHome(userId, marketRegion === "IN");
  const historyLoader = useStockHistoryLoader(userId, marketRegion);
  const inIndia = marketRegion === "IN";
  const selectMover = (row: OneMarketDisplayRow) => setSelectedMover({ row, market: marketRegion });
  const [retained, setRetained] = useState<{ region: MarketRegion; payload: KaiHomeInsightsV2 } | null>(
    payload ? { region: "US", payload } : null,
  );
  const usingLocalPreviewFallback = !inIndia && Boolean(localPreviewPayload && !payload);
  const displayPayload = inIndia ? indiaHome.data : payload ?? localPreviewPayload;
  const displayLoading = inIndia ? indiaHome.loading : usingLocalPreviewFallback ? false : loading;
  const displayRefreshing = inIndia ? indiaHome.refreshing : usingLocalPreviewFallback ? false : refreshing;
  const displayError = inIndia ? indiaHome.error : usingLocalPreviewFallback ? null : error;
  // The button spins for the person's own tap. A refresh nobody asked for uses the line at the top.
  const [asked, setAsked] = useState(false);
  useEffect(() => { if (!displayRefreshing) setAsked(false); }, [displayRefreshing]);
  const askedRefresh = asked && displayRefreshing;
  const reloadMarket = () => {
    setAsked(true);
    if (displayRefreshing) return;
    if (inIndia) void indiaHome.refresh({ force: true });
    else void loadInsights({ manual: true });
  };
  const [selectedOverviewMetricId, setSelectedOverviewMetricId] = useState<
    string | null
  >(null);
  const [sectorScopeAvailable, setSectorScopeAvailable] = useState(false);

  const {
    activeControlId: activeVoiceControlId,
    lastInteractedControlId: lastVoiceControlId,
  } = useVoiceSurfaceControlTracking();

  useEffect(() => {
    if (displayPayload) {
      setRetained({ region: marketRegion, payload: displayPayload });
    }
  }, [displayPayload, marketRegion]);

  // A retained US view must never stand in for India while India loads, or the reverse.
  const baseEffectivePayload = displayPayload ?? (retained?.region === marketRegion ? retained.payload : null);
  const marketPaneActive = !searchParams?.get("tab") || searchParams.get("tab") === "market";
  const baseMarketStatus = useMemo(
    () => marketStatusBadge(baseEffectivePayload),
    [baseEffectivePayload],
  );
  const isSessionLive =
    !usingLocalPreviewFallback &&
    Boolean(
      baseMarketStatus && !baseMarketStatus.degraded
        ? baseMarketStatus.isOpen
        : isMarketSessionOpen(marketRegion),
    );
  const liveSymbols = useMemo(() => {
    if (!baseEffectivePayload) return [];
    const indexSymbols = (inIndia ? INDIA_INDEX_SPECS : US_INDEX_SPECS).map((spec) => spec.symbol);
    const moverRows = [
      ...(baseEffectivePayload.movers?.gainers ?? []),
      ...(baseEffectivePayload.movers?.losers ?? []),
      ...(baseEffectivePayload.movers?.active ?? []),
    ];
    const moverSymbols = moverRows
      .map((item) => String(item?.symbol || "").trim().toUpperCase())
      .filter(Boolean)
      .map((sym) =>
        inIndia && !sym.endsWith(".NS") && !sym.endsWith(".BO") ? `${sym}.NS` : sym,
      );
    return Array.from(new Set([...indexSymbols, ...moverSymbols])).slice(0, 32);
  }, [baseEffectivePayload, inIndia]);
  const {
    quotes: liveQuotes,
    flashBySymbol,
    livePointsBySymbol,
    liveFreshnessLabel,
  } = useLiveMarketQuotes({
    symbols: liveSymbols,
    enabled:
      isSessionLive &&
      Boolean(baseEffectivePayload) &&
      (marketPaneActive || Boolean(selectedOverviewMetricId || selectedMover)),
    intervalMs: 15_000,
    trackClock: true,
  });
  const effectivePayload = useMemo(
    () =>
      overlayLiveQuotesOntoMarketPayload(
        baseEffectivePayload,
        liveQuotes,
        livePointsBySymbol,
        marketRegion,
      ),
    [baseEffectivePayload, livePointsBySymbol, liveQuotes, marketRegion],
  );
  const hasPayload = Boolean(effectivePayload);
  const pickRows = useMemo(
    () =>
      Array.isArray(effectivePayload?.pick_rows)
        ? effectivePayload.pick_rows.filter((row) => Boolean(row?.symbol))
        : Array.isArray(effectivePayload?.renaissance_list)
          ? effectivePayload.renaissance_list.filter((row) =>
              Boolean(row?.symbol),
            )
          : [],
    [effectivePayload],
  );
  const indexStripItems = useMemo(
    () => toIndexStripItems(effectivePayload, marketRegion),
    [effectivePayload, marketRegion],
  );
  const selectedOverviewMetric = useMemo(
    () =>
      selectedOverviewMetricId
        ? indexStripItems.find(
            (metric) =>
              (metric.id || metric.label) === selectedOverviewMetricId,
          ) || null
        : null,
    [indexStripItems, selectedOverviewMetricId],
  );
  const retainedOverviewMetric = useRetainedSurfaceSelection(
    selectedOverviewMetric,
  );
  const marketStatus = useMemo(
    () => marketStatusBadge(effectivePayload),
    [effectivePayload],
  );
  const themeItems = useMemo(
    () => toThemeItems(effectivePayload),
    [effectivePayload],
  );
  const spotlightRows = useMemo(
    () =>
      Array.isArray(effectivePayload?.spotlights)
        ? effectivePayload.spotlights
            .filter((row) => Boolean(row?.symbol))
            .slice(0, 2)
        : [],
    [effectivePayload],
  );
  const scenarioSignals = useMemo(
    () =>
      Array.isArray(effectivePayload?.signals)
        ? effectivePayload.signals
            .filter((signal) => Boolean(signal?.id))
            .slice(0, 3)
        : [],
    [effectivePayload],
  );
  const showConnectPortfolio = useMemo(() => {
    if (!hasPayload) return false;
    if (effectivePayload?.meta?.market_mode !== "personalized") return false;
    const count = Number(effectivePayload?.hero?.holdings_count ?? 0);
    return !Number.isFinite(count) || count <= 0;
  }, [effectivePayload, hasPayload]);
  const marketVoiceSurfaceMetadata = useMemo(() => {
    const sectorVoiceInventory = getMarketSectorPeriodVoiceInventory(
      marketPaneActive && Boolean(effectivePayload?.sector_rotation?.length),
      sectorScopeAvailable,
    );
    const sections = [
      {
        id: "market_overview",
        title: "Market briefing",
        purpose:
          "Shows benchmark index levels, session changes, and quote freshness.",
      },
      {
        id: "sector_rotation",
        title: "Sector rotation",
        purpose: "Compares sector returns over one day or five trading sessions.",
      },
      {
        id: "market_movers",
        title: "Market movers",
        purpose: "Shows the available movers and losers with quote freshness.",
      },
      ...(showConnectPortfolio
        ? [
            {
              id: "portfolio_context",
              title: "Bring your own positions",
              purpose:
                "Explains how connecting a portfolio personalizes the market surface.",
            },
          ]
        : []),
      {
        id: "market_news",
        title: "Market news",
        purpose: "Presents the lead company story and recent market headlines.",
      },
    ];
    const actions = [
      {
        id: "kai.market.refresh",
        label: "Refresh market home",
        purpose:
          "Refreshes the current market overview, signals, and discovery modules.",
        voiceAliases: ["refresh market", "refresh market home"],
      },
      ...sectorVoiceInventory.actions,
      ...(hasPayload ? [{
        id: "route.kai_analysis",
        label: "Analyze a stock",
        purpose: "Opens Stocks for company facts and stock analysis.",
        voiceAliases: ["analyze a stock", "open stock analysis"],
      }] : []),
      ...(showConnectPortfolio
        ? [
            {
              id: "route.kai_dashboard",
              label: "Connect portfolio",
              purpose:
                "Opens portfolio setup so One can personalize this market surface.",
              voiceAliases: ["connect portfolio", "open portfolio"],
            },
          ]
        : []),
    ];
    const controls = [
      {
        id: "refresh_market_home",
        label: "Refresh",
        purpose: "Refreshes the current market home surface.",
        actionId: "kai.market.refresh",
        role: "button",
        voiceAliases: ["refresh market", "refresh"],
      },
      ...sectorVoiceInventory.controls,
      ...(showConnectPortfolio
        ? [
            {
              id: "connect_portfolio",
              label: "Connect portfolio",
              purpose:
                "Opens portfolio connection so this surface can use your positions.",
              actionId: "route.kai_dashboard",
              role: "button",
              voiceAliases: ["connect portfolio"],
            },
          ]
        : []),
    ];
    const visibleModules = sections.map((section) => section.title);
    const marketMode =
      String(effectivePayload?.meta?.market_mode || "baseline").trim() ||
      "baseline";

    return {
      screenId: "kai_market",
      title: "Market",
      purpose:
        "This screen brings together current market performance, advisor signals, and discovery.",
      primaryEntity: null,
      sections,
      actions,
      controls,
      concepts: [
        {
          id: "market",
          label: "Market",
          explanation:
            "Market brings together current market performance, signals, and discovery.",
          aliases: ["market", "market home", "kai home"],
        },
      ],
      activeSection:
        displayRefreshing || displayLoading
          ? "Market briefing"
          : showConnectPortfolio
            ? "Bring your own positions"
            : "Market news",
      visibleModules,
      focusedWidget:
        displayRefreshing || displayLoading
          ? "Market briefing"
          : "Market news",
      availableActions: actions.map((action) => action.label),
      activeControlId: activeVoiceControlId,
      lastInteractedControlId: lastVoiceControlId,
      busyOperations: [
        ...(displayLoading ? ["market_initial_load"] : []),
        ...(displayRefreshing ? ["market_refresh"] : []),
      ],
      screenMetadata: {
        market_mode: marketMode,
        market_status_label: marketStatus?.label || null,
        has_payload: hasPayload,
        has_error: Boolean(displayError),
        active_pick_source: activePickSource,
        pick_row_count: pickRows.length,
        spotlight_count: spotlightRows.length,
        signal_count: scenarioSignals.length,
        theme_count: themeItems.length,
        news_count: Array.isArray(effectivePayload?.news_tape)
          ? effectivePayload.news_tape.length
          : 0,
        connect_portfolio_visible: showConnectPortfolio,
        holdings_count:
          Number(effectivePayload?.hero?.holdings_count ?? 0) || 0,
      },
    };
  }, [
    activePickSource,
    activeVoiceControlId,
    effectivePayload,
    displayError,
    hasPayload,
    lastVoiceControlId,
    displayLoading,
    marketStatus?.label,
    marketPaneActive,
    pickRows.length,
    displayRefreshing,
    scenarioSignals.length,
    sectorScopeAvailable,
    showConnectPortfolio,
    spotlightRows.length,
    themeItems.length,
  ]);
  usePublishVoiceSurfaceMetadata(marketVoiceSurfaceMetadata);

  const moverGroups = useMemo(
    () => toMoverGroups(effectivePayload, 8),
    [effectivePayload],
  );
  const effectiveNewsTape = effectivePayload?.news_tape;
  const marketNewsRows = useMemo(
    () =>
      diversifyMarketNewsRows(
        Array.isArray(effectiveNewsTape) ? effectiveNewsTape : [],
        // India headlines share one topic, so the per-symbol cap would hide all but two.
        inIndia ? { maxPerSymbol: 4 } : {},
      ),
    [effectiveNewsTape, inIndia],
  );
  const sectorRotationRows = useMemo(
    () =>
      Array.isArray(effectivePayload?.sector_rotation)
        ? effectivePayload.sector_rotation
        : [],
    [effectivePayload],
  );

  const sectorModel = useSectorRotationModel({
    rows: sectorRotationRows,
    active: marketPaneActive && sectorRotationRows.length > 0,
    timeZone: inIndia ? "Asia/Kolkata" : "America/New_York",
    onScopeAvailabilityChange: setSectorScopeAvailable,
  });
  const content = (
    <div
      className={cn(oneMarketRootClassName, marketBriefingStyles.typography)}
      data-one-market-surface="true"
      data-one-market-preview={localPreviewPayload ? "true" : undefined}
    >
      {localPreviewPayload ? (
        <style>
          {`
            html:has([data-one-market-preview="true"]),
            body {
              background: var(--background) !important;
            }

            body:has([data-one-market-preview="true"]) main,
            body:has([data-one-market-preview="true"]) [data-top-content-anchor="true"],
            body:has([data-one-market-preview="true"]) [class*="overflow-y-auto"][class*="touch-pan-y"] {
              background: var(--background) !important;
            }

            html.dark:has([data-one-market-preview="true"]),
            html.dark:has([data-one-market-preview="true"]) body,
            html.dark:has([data-one-market-preview="true"]) body main,
            html.dark:has([data-one-market-preview="true"]) body [data-top-content-anchor="true"],
            html.dark:has([data-one-market-preview="true"]) body [class*="overflow-y-auto"][class*="touch-pan-y"] {
              background: var(--background) !important;
            }

            nextjs-portal,
            [aria-label="Open consent inbox"] {
              display: none !important;
            }
          `}
        </style>
      ) : null}
      <div className="flex-1 pb-6 pt-0">
        <div className="sr-only"><KaiWorkspaceHeader workspace="market" title="Market" /></div>

        <AppPageContentRegion>
          {!localPreviewPayload ? <FinanceMoneySummaryCard /> : null}
          <SurfaceCard>
          <SurfaceCardContent className={marketBriefingStyles.cardBody}>
          <OneMarketSectionHeader title={inIndia ? "India markets" : "US markets"} className={marketBriefingStyles.overviewHeader} actions={
            <div className={cn("flex flex-wrap items-center justify-end gap-x-2 gap-y-1", marketBriefingStyles.overviewActions)}>
              {marketStatus ? (
                <span
                  data-testid="market-header-status"
                  title={isSessionLive && liveFreshnessLabel ? liveFreshnessLabel : undefined}
                  className={cn("inline-flex min-h-8 items-center gap-2 text-xs text-muted-foreground", marketBriefingStyles.marketStatus)}
                >
                  <span>
                    {isSessionLive && marketStatus.degraded && !marketStatus.isOpen
                      ? "Open (regular hours)"
                      : marketStatus.label}
                  </span>
                  {isSessionLive ? (
                    <span
                      data-testid="market-header-live-pill"
                      className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300"
                    >
                      <span aria-hidden="true" className="relative flex size-1.5 shrink-0">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75" />
                        <span className="relative inline-flex size-1.5 rounded-full bg-emerald-500" />
                      </span>
                      <span>Live</span>
                    </span>
                  ) : (
                    <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", marketBriefingStyles.marketStatusDot, marketStatus.isOpen && !marketStatus.degraded ? "bg-[color:var(--one-up)]" : "bg-muted-foreground")} />
                  )}
                </span>
              ) : null}
              <div className={cn("flex items-center gap-2", marketBriefingStyles.overviewControls)}>
                <SegmentedTabs value={marketRegion} onValueChange={(value) => chooseMarket(value === "IN" ? "IN" : "US")}
                  ariaLabel="Market" variant="filter" className="w-auto"
                  options={[{ value: "US", label: "US" }, { value: "IN", label: "India" }]} />
                <ShellActionSurface aria-label="Refresh market home" disabled={askedRefresh} onClick={reloadMarket} className="h-9 w-9">
                  {askedRefresh ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-4 w-4" aria-hidden="true" />}
                </ShellActionSurface>
              </div>
            </div>
          } />
          <OneMarketIndexStrip
            metrics={indexStripItems}
            isLive={isSessionLive}
            flashBySymbol={flashBySymbol}
            onMetricSelect={(metric) =>
              setSelectedOverviewMetricId(metric.id || metric.label)
            }
          />
          </SurfaceCardContent>
          </SurfaceCard>

          {displayLoading && !hasPayload ? <MarketHomeLoadingSkeleton /> : null}

          {!displayLoading && displayError && !hasPayload ? (
            <div className="mt-9 w-full">
              <div className="space-y-3 rounded-[var(--app-card-radius-compact)] bg-[color:var(--one-card)] p-4 text-left shadow-[var(--app-card-shadow-standard)]">
                <div className="flex items-center gap-2 text-[color:var(--one-down)]">
                  <AlertTriangle className="h-4 w-4" />
                  <p className="text-[14px] font-semibold">
                    Failed to load market home
                  </p>
                </div>
                <p className="text-[12px] leading-relaxed text-[color:var(--one-fg2)]">
                  {displayError}
                </p>
                <Button
                  variant="none"
                  effect="fade"
                  size="sm"
                  disabled={displayRefreshing}
                  onClick={reloadMarket}
                >
                  Retry
                </Button>
              </div>
            </div>
          ) : null}

          {!displayLoading && !displayError && !hasPayload ? (
            <div className="mt-9 w-full">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--app-card-radius-compact)] bg-[color:var(--one-card)] p-4 text-left shadow-[var(--app-card-shadow-standard)]">
                <p role="status" className="text-[14px] text-[color:var(--one-fg2)]">
                  Market data is temporarily unavailable.
                </p>
                <Button
                  variant="none"
                  effect="fade"
                  size="sm"
                  disabled={displayRefreshing}
                  onClick={reloadMarket}
                >
                  Retry
                </Button>
              </div>
            </div>
          ) : null}

          {displayError && hasPayload ? (
            <div className="mt-5 w-full">
              <div className="flex items-center justify-between gap-3 rounded-[var(--app-card-radius-compact)] bg-[color:var(--one-card)] p-3 text-left text-[12px] text-[color:var(--one-fg2)] shadow-[var(--app-card-shadow-standard)]">
                <span className="flex min-w-0 items-center gap-2">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[color:var(--one-down)]" />
                  <span className="break-words">
                    Refresh failed. Showing saved data.
                  </span>
                </span>
                <Button
                  variant="none"
                  effect="fade"
                  size="sm"
                  onClick={reloadMarket}
                >
                  Retry
                </Button>
              </div>
            </div>
          ) : null}

          {hasPayload ? (
            <div className={marketBriefingStyles.sections}>
              <div className={sectorRotationRows.length ? marketBriefingStyles.activity : "grid"}>
                {sectorRotationRows.length ? (
                  <section className="min-w-0" aria-label="Sector rotation">
                    <OneMarketSectionHeader title="Sector rotation" />
                    <SurfaceCard><SurfaceCardContent className={marketBriefingStyles.cardBody}>
                    <SectorRotationChart rows={sectorRotationRows} model={sectorModel} />
                    </SurfaceCardContent></SurfaceCard>
                  </section>
                ) : null}
                <section className="min-w-0" aria-label="Market movers">
                  <OneMarketSectionHeader title="Market movers" />
                  <SurfaceCard><SurfaceCardContent className={marketBriefingStyles.cardBody}>
                  <OneMarketMovers historyLoader={historyLoader} flashBySymbol={flashBySymbol} groups={moverGroups} linkable={!inIndia} balanced={inIndia} showControls onSelect={selectMover}
                    controls={{ mode: moverMode, expanded: moversExpanded, setMode: setMoverMode, toggleExpanded: toggleMoversExpanded }}
                    note={[
                      effectivePayload?.movers?.stale
                        ? "Saved prices (last market close)"
                        : null,
                      inIndia && effectivePayload?.movers?.universe_size
                        ? `Among ${effectivePayload.movers.universe_size} large NSE stocks`
                        : null,
                    ].filter(Boolean).join(" · ") || undefined} />
                  </SurfaceCardContent></SurfaceCard>
                </section>
              </div>

              {showConnectPortfolio ? (
                <section><PermissionGate permission="portfolio_valuation"><ConnectPortfolioCta /></PermissionGate></section>
              ) : null}

              <section aria-label="Market news">
                {inIndia
                  ? <OneMarketSectionHeader title="Market news" actionLabel="All news" actionHref={`${ROUTES.KAI_NEWS}?market=IN`} />
                  : <OneMarketSectionHeader title="Market news" actionLabel="All news" actionHref={ROUTES.KAI_NEWS} />}
                <SurfaceCard><SurfaceCardContent className={marketBriefingStyles.newsCardBody}>
                <OneMarketNewsBriefing rows={marketNewsRows} loading={displayLoading} />
                </SurfaceCardContent></SurfaceCard>
              </section>
            </div>
          ) : null}
        </AppPageContentRegion>
      </div>

      <MarketIndexDetailSurface
        open={Boolean(selectedOverviewMetric?.detailPanel)}
        metric={retainedOverviewMetric}
        isLive={isSessionLive}
        liveFreshnessLabel={liveFreshnessLabel}
        flashDirection={retainedOverviewMetric?.symbol ? flashBySymbol[retainedOverviewMetric.symbol] : undefined}
        onOpenChange={(open) => {
          if (!open) setSelectedOverviewMetricId(null);
        }}
      />
      {selectedMover !== undefined ? (
        <MarketMoverDetailSurface
          selection={selectedMover}
          historyLoader={selectedMover?.market === marketRegion ? historyLoader : undefined}
          userId={selectedMover ? userId : null}
          onClose={() => setSelectedMover(null)}
          footer={
            selectedMover?.market === "US" ? (
              <Button
                size="standard"
                onClick={() => {
                  const symbol = selectedMover.row.symbol;
                  setSelectedMover(null);
                  openOneMarketHref(buildKaiMarketRoute("analysis", { ticker: symbol }));
                }}
              >
                Analyze {selectedMover.row.symbol}
              </Button>
            ) : undefined
          }
        />
      ) : null}
    </div>
  );
  if (!nativeActive) return content;
  const sections: NativeWorkspaceSurfaceSection[] = [{ key: "market-controls", title: inIndia ? "India markets" : "US markets", rows: [
    { key: "market-region", label: "Market region", choiceStyle: "segmented", choices: (["US", "IN"] as const).map(region => ({ key: region, label: region === "US" ? "US" : "India", selected: marketRegion === region, run: () => chooseMarket(region) })) },
    ...(marketStatus ? [{ key: "status", label: marketStatus.label }] : []),
    { key: "refresh", label: "Refresh market home", enabled: !askedRefresh, pending: askedRefresh, run: reloadMarket },
  ] }];
  for (let index = 0; index < indexStripItems.length; index += 2) sections.push({ key: `indices:${index}`, ...(index === 0 ? { title: "Index levels in points" } : {}), layout: "tiles", rows: indexStripItems.slice(index, index + 2).map(metric => ({
    key: `index:${metric.id || metric.label}`, label: metric.label,
    finance: { kind: "index", value: metric.value, change: metric.delta || "Unavailable", tone: metric.tone === "positive" || metric.tone === "negative" ? metric.tone : "neutral", points: metric.sparkline ?? [],
      quotedAt: [metric.quoteStatus, metric.quotedAt ? formatOverviewAsOf(metric.quotedAt) : "Time unavailable"].filter(Boolean).join(" · ") },
    ...(metric.detailPanel ? { web: true, run: () => setSelectedOverviewMetricId(metric.id || metric.label) } : {}),
  })) });
  if (displayLoading && !hasPayload) sections.push({ key: "market-loading", rows: [{ key: "loading", label: "Loading your market view.", pending: true }] });
  if (displayError && (!displayLoading || hasPayload)) sections.push({ key: "market-error", rows: [
    { key: "error", label: hasPayload ? "Showing saved data. Couldn't refresh just now." : "Failed to load market home", detail: hasPayload ? undefined : displayError },
    { key: "retry", label: "Retry", enabled: !displayRefreshing, run: reloadMarket },
  ] });
  if (!displayLoading && !displayError && !hasPayload) sections.push({ key: "market-unavailable", rows: [
    { key: "unavailable", label: "Market data is temporarily unavailable." },
    { key: "retry", label: "Retry", enabled: !displayRefreshing, run: reloadMarket },
  ] });
  if (hasPayload) {
    sections.push({ key: "market-news", title: "Market news", rows: [
      { key: "all-news", label: "All news", run: () => openOneMarketHref(inIndia ? ROUTES.KAI_NEWS + "?market=IN" : ROUTES.KAI_NEWS) },
      ...marketNewsRows.slice(0, 4).map((row, index) => ({ key: `headline:${index}:${row.url}`, label: row.title,
        finance: { kind: "headline" as const, publisher: row.source_name || "Market news", publishedAt: row.published_at ? formatOverviewAsOf(row.published_at) : "Date unavailable", sources: marketNewsCoverSources(row, true).map(url => ({ url })) },
        enabled: Boolean(marketNewsArticleUrl(row.url)), run: () => { const url = marketNewsArticleUrl(row.url); return url ? Browser.open({ url }) : undefined; },
      })),
      ...(!marketNewsRows.length ? [{ key: "news-empty", label: "Headlines will appear here when a market source is available." }] : []),
    ] });
    if (sectorRotationRows.length) sections.push({ key: "sectors", title: "Sector rotation", rows: [
      { key: "sector-range", label: sectorModel.period === "1w" ? "Five trading sessions" : "Daily price change", detail: sectorModel.shortDateRange },
      { key: "sector-period", label: "Sector performance period", choiceStyle: "segmented", choices: (["1d", "1w"] as const).map(period => ({ key: period, label: period === "1d" ? "1 day" : "1 week", selected: sectorModel.period === period, run: () => sectorModel.setPeriod(period) })) },
      ...sectorModel.visibleRows.map(row => ({ key: `sector:${row.sector}`, label: row.sector, finance: { kind: "sector" as const, value: row.changePct, maximum: sectorModel.maximumReturn } })),
      ...(!sectorModel.chartRows.length ? [{ key: "sectors-empty", label: `${sectorModel.period === "1w" ? "Weekly" : "Daily"} sector performance is unavailable.` }] : []),
      ...(sectorModel.canExpand ? [{ key: "sector-scope", label: sectorModel.expanded ? "Show highlights" : `All ${sectorModel.chartRows.length} sectors`, detail: !sectorModel.expanded ? "3 highest · 3 lowest" : "All available sectors", run: () => sectorModel.setExpanded(value => !value) }] : []),
      ...(sectorModel.chartRows[0]?.basis ? [{ key: "sector-basis", label: sectorModel.chartRows[0].basis }] : []),
    ] });
    const activeAvailable = moverGroups.active.length > 0;
    const showingActive = activeAvailable && moverMode === "active";
    const directionCount = inIndia
      ? Math.min(moverGroups.gain.length, moverGroups.lose.length)
      : Math.max(moverGroups.gain.length, moverGroups.lose.length);
    const visibleCount = Math.min(showingActive ? moverGroups.active.length : directionCount,
      moversExpanded ? 8 : showingActive ? 5 : 3);
    const moverTabs = showingActive ? (["active"] as const) : (["gain", "lose"] as const);
    const moverAsOf = sharedMoverQuoteTime(
      moverTabs.flatMap(group => moverGroups[group].slice(0, visibleCount)),
    );
    sections.push({ key: "mover-controls", title: "Market movers", rows: [
      ...(activeAvailable ? [{
        key: "mover-category", label: "Mover category", choiceStyle: "segmented" as const,
        choices: (["directional", "active"] as const).map(mode => ({
          key: mode, label: mode === "active" ? "Most Active" : "Gainers and Losers",
          selected: mode === moverMode, run: () => setMoverMode(mode),
        })),
      }] : []),
      ...(!visibleCount ? [{ key: "mover-empty", label: "Movers are not available right now." }] : []),
    ] });
    for (let rank = 0; rank < visibleCount; rank++) {
      sections.push({ key: "movers:" + rank, layout: showingActive ? undefined : "tiles", rows: moverTabs.flatMap(group => {
        const row = moverGroups[group][rank];
        if (!row) return [];
        const note = [
          group === "active" ? formatMoverVolume(row.volume) : null,
          !moverAsOf && row.asOf && Number.isFinite(Date.parse(row.asOf)) ? formatMarketQuoteTime(row.asOf) : null,
        ].filter(Boolean).join(" · ");
        return [{
          key: ["mover", group, row.symbol].join(":"), label: row.symbol,
          ...(rank === 0 ? { detail: group === "gain" ? "Gainers" : group === "lose" ? "Losers" : "Most Active" } : {}),
          finance: {
            kind: "security" as const, style: "mover" as const, symbol: row.symbol, artwork: symbolAvatarFallback(row.symbol),
            price: formatOneMarketPercent(row.changePct), ...(row.changePct === null ? {} : { change: row.changePct }),
            metadata: row.companyName, ...(note ? { note } : {}),
          },
          web: true, run: () => selectMover(row),
        }];
      }) });
    }
    const canExpandMovers = showingActive ? moverGroups.active.length > 5 : directionCount > 3;
    if (canExpandMovers || moverAsOf || effectivePayload?.movers?.stale) sections.push({ key: "mover-freshness", rows: [
      ...(canExpandMovers ? [{ key: "mover-expand", label: moversExpanded ? "Show top " + (showingActive ? 5 : 3) : "Show more movers", run: toggleMoversExpanded }] : []),
      ...(effectivePayload?.movers?.stale ? [{ key: "mover-saved", label: "Saved prices (last market close)" }] : []),
      ...(moverAsOf ? [{ key: "mover-time", label: formatOverviewAsOf(moverAsOf) }] : []),
    ] });
    if (showConnectPortfolio) sections.push({ key: "connect-portfolio", rows: vaultOwnerToken ? [
      { key: "portfolio-description", label: "See insights tailored to your portfolio", detail: "Unlock personalized analysis and real-time alerts." },
      { key: "connect-portfolio", label: "Connect Portfolio", run: () => openOneMarketHref(ROUTES.KAI_IMPORT) },
      { key: "continue-exploring", label: "Or continue exploring", run: () => openOneMarketHref(ROUTES.KAI_HOME) },
    ] : [{ key: "portfolio-locked", label: "Unlock your vault to see portfolio valuation." }] });
  }
  return <NativeFinanceLayer pane="market" active contentPresentation={marketNewsRows.slice(0, 4).some(row => marketNewsCoverSources(row, true).some(url => !nativeFinanceArtworkSource(url))) ? "rich" : "native"} title="Market" sections={sections} webChild={Boolean(retainedOverviewMetric?.detailPanel || selectedMover)} fallback={content} />;
}
