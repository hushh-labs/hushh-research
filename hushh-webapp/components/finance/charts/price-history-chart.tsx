"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { Area, AreaChart, CartesianGrid, ReferenceDot, ReferenceLine, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartTooltip, ChartTooltipContent, CHART_ANIMATION_ACTIVE, CHART_TOOLTIP_TRIGGER } from "@/components/ui/chart";
import {
  normalizePriceHistory,
  priceHistoryRanges,
  slicePriceHistory,
  PRICE_RANGE_LABELS,
  type PriceHistoryPoint,
  type PriceRange,
} from "@/lib/finance/price-history";
import { cn } from "@/lib/utils";

import { formatMoney } from "@/lib/finance/market-value-format";

export interface PriceChartDecision {
  action: "Buy" | "Hold" | "Sell";
  label?: string;
  detail?: string;
}

/** Shared, non-smoothed area chart: never manufactures candles or a trend. */
export function PriceHistoryChart({
  data,
  intradayData,
  livePoint,
  isLive = false,
  officialDayChangePct = null,
  decision = null,
  label,
  height = 248,
  currency = "USD",
  timeZone = "America/New_York",
  formatValue,
  stockDetail = false,
}: {
  data: PriceHistoryPoint[];
  intradayData?: PriceHistoryPoint[];
  livePoint?: PriceHistoryPoint | null;
  isLive?: boolean;
  officialDayChangePct?: number | null;
  decision?: PriceChartDecision | null;
  label: string;
  height?: number;
  currency?: string;
  timeZone?: string;
  formatValue?: (value: number, compact: boolean) => string;
  stockDetail?: boolean;
}) {
  void stockDetail;
  const normalizedCurrency = currency.trim().toUpperCase();
  const money = (value: number, compact = false) =>
    formatValue?.(value, compact) ??
    formatMoney(
      value,
      { region: normalizedCurrency === "INR" ? "IN" : "US", rate: null },
      { source: normalizedCurrency, notation: compact ? "compact" : "standard", maximumFractionDigits: compact ? 1 : 2 },
    );

  const fillId = `price-${useId().replace(/:/g, "")}`;

  const dailyPoints = useMemo(() => {
    const base = normalizePriceHistory(data);
    if (!livePoint || base.length === 0) return base;
    const liveMs = Date.parse(livePoint.date);
    const lastMs = Date.parse(base.at(-1)!.date);
    if (!Number.isFinite(liveMs) || !Number.isFinite(lastMs) || livePoint.value <= 0) return base;
    // Keep today's rightmost vertex synced with the live spot quote while open.
    const sameCalendarDay =
      new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date(liveMs)) ===
      new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date(lastMs));
    if (sameCalendarDay) {
      return [...base.slice(0, -1), { date: livePoint.date, value: livePoint.value }];
    }
    if (liveMs > lastMs) {
      return [...base, { date: livePoint.date, value: livePoint.value }];
    }
    return base;
  }, [data, livePoint, timeZone]);

  const intradayPoints = useMemo(() => {
    if (!intradayData || intradayData.length === 0) return [];
    const combined = livePoint ? [...intradayData, livePoint] : intradayData;
    return normalizePriceHistory(combined);
  }, [intradayData, livePoint]);

  const hasIntraday = intradayPoints.length >= 2;

  const ranges = useMemo<PriceRange[]>(() => {
    const namedRanges = priceHistoryRanges(dailyPoints);
    const longestNamed = namedRanges.at(-1);
    const longestSliceLen = longestNamed ? slicePriceHistory(dailyPoints, longestNamed).length : 0;
    const includeAll = !longestNamed || dailyPoints.length > longestSliceLen;
    return [
      ...(hasIntraday ? (["1d"] as const) : []),
      ...namedRanges,
      ...(includeAll ? (["all"] as const) : []),
    ];
  }, [dailyPoints, hasIntraday]);

  const [userSelectedRange, setUserSelectedRange] = useState<PriceRange | null>(null);
  const [autoSwitchedLive, setAutoSwitchedLive] = useState(false);

  useEffect(() => {
    if (isLive && hasIntraday && !autoSwitchedLive && userSelectedRange === null) {
      setAutoSwitchedLive(true);
    }
  }, [autoSwitchedLive, hasIntraday, isLive, userSelectedRange]);

  const fallbackRange: PriceRange = ranges.at(-1) ?? "all";
  const preferredDefault: PriceRange = isLive && hasIntraday ? "1d" : fallbackRange;
  const candidateRange = userSelectedRange ?? preferredDefault;
  const selectedRange = ranges.includes(candidateRange) ? candidateRange : fallbackRange;
  const showingIntraday = selectedRange === "1d" && hasIntraday;

  const visible = useMemo(
    () => (showingIntraday ? intradayPoints : slicePriceHistory(dailyPoints, selectedRange)),
    [dailyPoints, intradayPoints, selectedRange, showingIntraday],
  );

  const first = visible[0];
  const last = visible.at(-1);
  const useOfficialPrevClose =
    showingIntraday &&
    typeof officialDayChangePct === "number" &&
    Number.isFinite(officialDayChangePct) &&
    officialDayChangePct > -99 &&
    Boolean(last && last.value > 0);
  const baselineValue = useOfficialPrevClose && last
    ? last.value / (1 + (officialDayChangePct as number) / 100)
    : (first?.value ?? 0);
  const delta = last && baselineValue > 0 ? last.value - baselineValue : 0;
  const deltaPct = useOfficialPrevClose
    ? (officialDayChangePct as number)
    : baselineValue > 0
      ? (delta / baselineValue) * 100
      : null;
  const positive = (deltaPct ?? delta) >= 0;
  const color = positive
    ? "var(--finance-positive, var(--app-success-deep))"
    : "var(--finance-negative, var(--app-destructive-deep))";

  if (visible.length < 2 || !first || !last) {
    return <p className="py-8 text-sm text-muted-foreground">Price history is unavailable for this source.</p>;
  }

  const dateLabel = (date: string) =>
    showingIntraday
      ? new Intl.DateTimeFormat("en-US", {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          second: isLive ? "2-digit" : undefined,
          timeZone,
        }).format(new Date(date))
      : new Intl.DateTimeFormat("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
          timeZone: date.length === 10 ? "UTC" : timeZone,
        }).format(new Date(date));

  const tickDate = (date: string) =>
    showingIntraday
      ? new Intl.DateTimeFormat("en-US", {
          hour: "numeric",
          minute: "2-digit",
          timeZone,
        }).format(new Date(date))
      : new Intl.DateTimeFormat("en-US", {
          month: "short",
          day: "numeric",
          timeZone: date.length === 10 ? "UTC" : timeZone,
        }).format(new Date(date));

  const firstDate = first.date;
  const lastDate = last.date;
  const middleDate = visible[Math.floor((visible.length - 1) / 2)]?.date;
  const stockDateTicks =
    middleDate && middleDate !== firstDate ? [firstDate, middleDate, lastDate] : [firstDate, lastDate];

  function drawDateTick({
    x,
    y,
    width,
    payload,
  }: {
    x: number;
    y: number;
    width: number;
    payload: { value: string };
  }) {
    const date = payload.value;
    const anchor = date === firstDate ? "start" : date === lastDate ? "end" : "middle";
    return (
      <text
        x={x}
        y={y}
        dy="0.71em"
        textAnchor={anchor}
        display={anchor === "middle" && width < 208 ? "none" : undefined}
      >
        {tickDate(date)}
      </text>
    );
  }

  return (
    <section aria-label={label} className="min-w-0" data-no-route-swipe>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="flex items-center gap-2">
          <p className="text-sm font-semibold">{label}</p>
          {isLive ? (
            <span
              data-testid="price-history-live-indicator"
              className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300"
            >
              <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />
              Live
            </span>
          ) : null}
          {decision ? (
            <span
              data-testid="price-chart-decision-badge"
              className={cn(
                "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-bold tracking-wide",
                decision.action === "Buy" && "border-emerald-500/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                decision.action === "Sell" && "border-rose-500/30 bg-rose-500/15 text-rose-700 dark:text-rose-300",
                decision.action === "Hold" && "border-amber-500/30 bg-amber-500/15 text-amber-800 dark:text-amber-300",
              )}
            >
              {decision.label ?? decision.action}
            </span>
          ) : null}
        </div>
        <p
          data-testid="price-history-delta"
          className={cn(
            "text-sm font-medium tabular-nums transition-colors duration-300",
            positive ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400",
          )}
        >
          {positive ? "+" : "-"}
          {money(Math.abs(delta))}
          {deltaPct !== null ? ` (${positive ? "+" : ""}${deltaPct.toFixed(2)}%)` : ""}
        </p>
      </div>
      {decision?.detail ? (
        <p
          data-testid="price-chart-decision-detail"
          className="mt-1 text-xs leading-relaxed text-muted-foreground"
        >
          {decision.detail}
        </p>
      ) : null}
      <div
        className="my-3 grid auto-cols-fr grid-flow-col items-center gap-1 border-y border-border/60 py-1"
        role="group"
        aria-label={`${label} range`}
      >
        {ranges.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={selectedRange === option}
            onClick={() => setUserSelectedRange(option)}
            className={cn(
              "min-h-11 min-w-11 rounded-full px-3 text-center text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selectedRange === option
                ? "bg-accent-surface text-accent-strong ring-1 ring-accent-border"
                : "text-muted-foreground hover:bg-muted",
            )}
          >
            {PRICE_RANGE_LABELS[option]}
          </button>
        ))}
      </div>
      <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
        <span>Date</span>
        <span>Price ({currency})</span>
      </div>
      <ChartContainer config={{ value: { label: currency, color } }} className="aspect-auto w-full" style={{ height }}>
        <AreaChart data={visible} accessibilityLayer margin={{ top: 12, right: 6, left: 2, bottom: 0 }}>
          <defs>
            <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.24} />
              <stop offset="100%" stopColor={color} stopOpacity={0.01} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} strokeDasharray="3 4" />
          <XAxis
            dataKey="date"
            tickLine={false}
            axisLine={false}
            minTickGap={36}
            tickMargin={10}
            tickFormatter={tickDate}
            {...(stockDetail && { ticks: stockDateTicks, interval: 0, tick: drawDateTick })}
          />
          <YAxis
            orientation="right"
            tickLine={false}
            axisLine={false}
            width={64}
            tickCount={4}
            domain={([min, max]: [number, number]) => {
              const padding = Math.max((max - min) * 0.12, max * 0.001);
              return [Math.max(0, min - padding), max + padding];
            }}
            tickFormatter={(value) => money(Number(value), Number(value) >= 10_000)}
          />
          <ReferenceLine y={baselineValue > 0 ? baselineValue : first.value} stroke="var(--muted-foreground)" strokeDasharray="3 4" strokeOpacity={0.5} />
          <ChartTooltip
            trigger={CHART_TOOLTIP_TRIGGER}
            cursor={{ stroke: "var(--muted-foreground)", strokeDasharray: "3 4" }}
            content={<ChartTooltipContent labelFormatter={(date) => dateLabel(String(date))} formatter={(value) => money(Number(value))} />}
          />
          <Area
            dataKey="value"
            type="linear"
            stroke={color}
            strokeWidth={2}
            fill={`url(#${fillId})`}
            isAnimationActive={!stockDetail && !isLive && CHART_ANIMATION_ACTIVE}
            animationDuration={350}
            activeDot={{ r: 4, stroke: "var(--background)", strokeWidth: 2 }}
          />
          {isLive ? (
            <ReferenceDot
              x={last.date}
              y={last.value}
              r={4.5}
              fill={color}
              stroke="var(--background)"
              strokeWidth={2}
            />
          ) : null}
        </AreaChart>
      </ChartContainer>
      <p className="mt-3 text-xs leading-[18px] text-muted-foreground">
        {dateLabel(first.date)} - {dateLabel(last.date)} · {currency} · Tap a point or use arrow keys to inspect
      </p>
    </section>
  );
}
