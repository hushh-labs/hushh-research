"use client";

import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { Area, AreaChart, CartesianGrid, ReferenceDot, ReferenceLine, XAxis, YAxis } from "recharts";
import { KaiControlSurface } from "@/components/app-ui/finance-control-surface";
import { ChartContainer, ChartTooltip, ChartTooltipContent, CHART_TOOLTIP_TRIGGER } from "@/components/ui/chart";
import type { MarketOverviewMetric } from "@/components/finance/cards/market-overview-grid";
import type { TickFlashDirection } from "@/lib/finance/use-live-market-quotes";
import marketStyles from "@/components/finance/shared/market-briefing.module.css";
import { cn } from "@/lib/utils";

function returnColor(tone: MarketOverviewMetric["tone"] | undefined) {
  return tone === "positive"
    ? "text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]"
    : tone === "negative"
      ? "text-[color:var(--app-destructive-deep)] dark:text-[color:var(--app-destructive-bright)]"
      : "text-muted-foreground";
}

const indexLevel = (value: number) => new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
}).format(value);

export function IndexSparkline({ tone, series, points, timeZone = "America/New_York", height = 40, expanded = false, isLive = false }: {
  tone: MarketOverviewMetric["tone"] | undefined;
  series?: number[] | null;
  points?: Array<{ t: number; p: number }>;
  timeZone?: string;
  height?: number;
  expanded?: boolean;
  isLive?: boolean;
}) {
  const chartId = `index-${useId().replace(/:/g, "")}`;
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const seriesLength = series?.length ?? 0;
  useEffect(() => {
    setSelectedIndex((prev) => (prev !== null && prev < seriesLength ? prev : null));
  }, [seriesLength]);

  const validPoints = points && series && points.length === series.length && points.every((point, index) => Number.isFinite(new Date(point.t * 1000).getTime()) && point.p === series[index]) ? points : undefined;
  const formatTime = (index: number) => validPoints?.[index] ? new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone }).format(new Date(validPoints[index]!.t * 1000)) : "";
  const formatDateTime = (index: number) => validPoints?.[index]
    ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone }).format(new Date(validPoints[index]!.t * 1000))
    : "";
  const first = series?.[0];
  if (!series || series.length < 2 || first === undefined) {
    return <svg className="mt-2 block w-full text-muted-foreground opacity-50" viewBox="0 0 100 20"
      preserveAspectRatio="none" aria-hidden="true" style={{ height }}>
      <path d="M0 10 L100 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="3 4" strokeLinecap="round" />
    </svg>;
  }

  const high = Math.max(...series);
  const low = Math.min(...series);
  const flat = high === low;
  // A linear curve and its baseline-filled area share the same vertical bounds.
  const split = flat ? 0 : (high - first) / (high - low);
  const up = "var(--index-chart-up)";
  const down = "var(--index-chart-down)";
  const lastIndex = series.length - 1;
  const midIndex = Math.floor(lastIndex / 2);
  const xTicks = Array.from(new Set([0, midIndex, lastIndex]));
  const activePointValue = selectedIndex !== null ? series[selectedIndex] : null;
  const activePointTime = selectedIndex !== null ? (formatDateTime(selectedIndex) || `Point ${selectedIndex + 1}`) : null;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!expanded || series.length < 2) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setSelectedIndex((prev) => (prev === null ? lastIndex : Math.max(0, prev - 1)));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setSelectedIndex((prev) => (prev === null ? 0 : Math.min(lastIndex, prev + 1)));
    } else if (event.key === "Home") {
      event.preventDefault();
      setSelectedIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setSelectedIndex(lastIndex);
    } else if (event.key === "Escape") {
      setSelectedIndex(null);
    }
  };

  return <div className={cn("mt-2 w-full rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary", marketStyles.indexChart)} aria-hidden={expanded ? undefined : true}
    role={expanded ? "region" : undefined} aria-label={expanded ? "Intraday index history. Use left and right arrow keys to inspect levels." : undefined}
    tabIndex={expanded ? 0 : undefined}
    onKeyDown={expanded ? handleKeyDown : undefined}
    data-no-route-swipe={expanded ? true : undefined} data-index-chart-tone={tone}>
    <ChartContainer config={{ value: { label: "Index level", color: "currentColor" } }}
      className="aspect-auto w-full" style={{ height }}>
      <AreaChart data={series.map((value, index) => ({ index, value }))} accessibilityLayer={expanded}
        margin={{ top: 6, right: expanded ? 12 : 2, left: expanded ? 14 : 2, bottom: 2 }}>
        {!flat && <defs>
          <linearGradient id={`${chartId}-line`} x1="0" y1="0" x2="0" y2="1">
            <stop offset={split} stopColor={split === 0 ? down : up} />
            <stop offset={split} stopColor={split === 1 ? up : down} />
          </linearGradient>
          <linearGradient id={`${chartId}-area`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={up} stopOpacity={0.28} />
            <stop offset={split} stopColor={up} stopOpacity={0} />
            <stop offset={split} stopColor={down} stopOpacity={0} />
            <stop offset="100%" stopColor={down} stopOpacity={0.28} />
          </linearGradient>
        </defs>}
        {expanded ? <CartesianGrid vertical={false} strokeOpacity={0.3} /> : null}
        <XAxis
          dataKey="index"
          hide={!expanded || !validPoints}
          tickLine={false}
          axisLine={false}
          ticks={xTicks}
          interval={0}
          padding={{ left: 24, right: 16 }}
          tickFormatter={formatTime}
        />
        <YAxis hide={!expanded} orientation="right" width={expanded ? 64 : 0} tickCount={4} tickLine={false} axisLine={false}
          tickFormatter={value => new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Number(value))}
          domain={([min, max]: [number, number]) => {
            const padding = Math.max((max - min) * 0.12, max * 0.0001);
            return [Math.max(0, min - padding), max + padding];
          }} />
        <ReferenceLine y={first} stroke="var(--muted-foreground)" strokeOpacity={0.45} strokeDasharray="3 4" />
        {expanded ? <ChartTooltip trigger={CHART_TOOLTIP_TRIGGER}
          cursor={{ stroke: "var(--muted-foreground)", strokeDasharray: "3 4" }}
          content={<ChartTooltipContent hideIndicator labelFormatter={(_, payload) => {
            const index = payload?.[0]?.payload?.index;
            return typeof index === "number" && Number.isFinite(index) ? formatDateTime(index) || `Observed point ${index + 1}` : "Index level";
          }}
            formatter={value => `${indexLevel(Number(value))} points`} />} /> : null}
        <Area type="linear" dataKey="value" baseValue={first} strokeWidth={2}
          stroke={flat ? "var(--muted-foreground)" : `url(#${chartId}-line)`}
          fill={flat ? "none" : `url(#${chartId}-area)`} fillOpacity={1} dot={false}
          activeDot={expanded ? { r: 3, fill: "var(--foreground)", stroke: "var(--background)", strokeWidth: 2 } : false} isAnimationActive={false} />
        {expanded && selectedIndex !== null && typeof activePointValue === "number" ? (
          <ReferenceDot
            x={selectedIndex}
            y={activePointValue}
            r={4.5}
            fill="var(--foreground)"
            stroke="var(--background)"
            strokeWidth={2}
          />
        ) : isLive && series.length >= 2 ? (
          <ReferenceDot
            x={series.length - 1}
            y={series[series.length - 1]!}
            r={expanded ? 4 : 2.75}
            fill={tone === "negative" ? down : up}
            stroke="var(--background)"
            strokeWidth={1.5}
          />
        ) : null}
      </AreaChart>
    </ChartContainer>
    {expanded ? (
      <>
        <p className="mt-2 text-xs leading-[18px] text-muted-foreground" data-testid="index-chart-guide">
          {selectedIndex !== null && typeof activePointValue === "number"
            ? `Selected: ${activePointTime} · ${indexLevel(activePointValue)} points (first observed ${indexLevel(first)})`
            : `Guide: first observed level ${indexLevel(first)} points · Tap a point or use arrow keys to inspect`}
        </p>
        <span className="sr-only" aria-live="polite">
          {selectedIndex !== null && typeof activePointValue === "number"
            ? `${activePointTime}: ${indexLevel(activePointValue)} points`
            : ""}
        </span>
      </>
    ) : null}
  </div>;
}

export function MarketIndexDetailSurface({
  metric,
  open,
  onOpenChange,
  isLive = false,
  liveFreshnessLabel,
  flashDirection,
}: {
  metric: MarketOverviewMetric | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isLive?: boolean;
  liveFreshnessLabel?: string | null;
  flashDirection?: TickFlashDirection;
}) {
  const detail = metric?.detailPanel;
  if (!metric || !detail) return null;

  return <KaiControlSurface open={open} onOpenChange={onOpenChange}
    title={detail.title} description={detail.summary} headerTextOverflow="wrap" showMobileCloseButton
    surfaceClassName={cn(marketStyles.typography, marketStyles.indexDetailSurface)}
    desktopMaxWidthClassName="sm:!max-w-[720px]"
    bodyClassName="px-[18px] pb-[calc(env(safe-area-inset-bottom)+18px)] pt-[18px]">
    <div className="space-y-5">
      <div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <p className="text-xs text-muted-foreground">Index level · points</p>
          {detail.statusLabel ? (
            <span className="text-xs text-muted-foreground">· {detail.statusLabel}</span>
          ) : null}
          {isLive ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
              <span className="relative flex size-1.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75" />
                <span className="relative inline-flex size-1.5 rounded-full bg-emerald-500" />
              </span>
              Live{liveFreshnessLabel ? ` · ${liveFreshnessLabel}` : ""}
            </span>
          ) : null}
        </div>
        <p
          className={cn(
            marketStyles.indexDetailValue,
            "inline-block rounded-md px-1 -mx-1 transition-colors duration-500 tabular-nums",
            flashDirection === "up" && "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
            flashDirection === "down" && "bg-rose-500/15 text-rose-700 dark:text-rose-300",
          )}
        >
          {detail.value || metric.value}
        </p>
        <p className={cn("mt-1 text-sm font-semibold tabular-nums", returnColor(metric.tone))}>
          {detail.delta || metric.delta} <span className="ml-1 text-xs font-normal text-muted-foreground">1 day</span>
        </p>
      </div>
      {metric.sparkline && metric.sparkline.length >= 2 ? <div>
        <p className="text-xs text-muted-foreground">
          {(() => {
            const tz = metric.chartTimeZone || "America/New_York";
            const lastPt = metric.sparklinePoints?.[metric.sparklinePoints.length - 1];
            const sessionDate = lastPt && Number.isFinite(lastPt.t)
              ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: tz }).format(new Date(lastPt.t * 1000))
              : null;
            const zoneLabel = tz === "Asia/Kolkata" ? "IST (NSE/BSE)" : "ET (NYSE/NASDAQ)";
            return sessionDate ? `Intraday · ${sessionDate} · ${zoneLabel}` : `Intraday · ${zoneLabel}`;
          })()}
        </p>
        <IndexSparkline tone={metric.tone} series={metric.sparkline} points={metric.sparklinePoints} timeZone={metric.chartTimeZone} height={200} expanded isLive={isLive} />
      </div> : null}
      {detail.facts?.length ? <dl className="divide-y divide-border/60 border-y border-border/60">
        {detail.facts.map((fact) => <div key={fact.label} className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-4 py-3 text-sm leading-5">
          <dt className="text-muted-foreground">{fact.label}</dt>
          <dd className="min-w-0 text-right font-medium text-foreground [overflow-wrap:anywhere]">{fact.value}</dd>
        </div>)}
      </dl> : null}
      {detail.sections?.map((section) => <section key={section.title} className="space-y-1.5">
        <h3 className={cn(marketStyles.indexDetailSectionTitle, "text-sm font-semibold leading-5 text-foreground")}>{section.title}</h3>
        {[...section.lines, ...(section.items ?? [])].map((line) => <p key={line} className="text-sm leading-[22px] text-muted-foreground">{line}</p>)}
      </section>)}
    </div>
  </KaiControlSurface>;
}
