"use client";

import { useEffect, useId, useMemo, useState, type KeyboardEvent } from "react";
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
    const spanDays =
      dailyPoints.length >= 2
        ? (Date.parse(dailyPoints.at(-1)!.date) - Date.parse(dailyPoints[0]!.date)) / 86_400_000
        : 0;
    const longestNamed = namedRanges.at(-1);
    const longestSliceLen = longestNamed ? slicePriceHistory(dailyPoints, longestNamed).length : 0;
    const includeAll =
      (!longestNamed && !hasIntraday) ||
      (spanDays > 35 && (!longestNamed || dailyPoints.length > longestSliceLen));
    return [
      ...(hasIntraday ? (["1d"] as const) : []),
      ...namedRanges,
      ...(includeAll ? (["all"] as const) : []),
    ];
  }, [dailyPoints, hasIntraday]);

  const [userSelectedRange, setUserSelectedRange] = useState<PriceRange | null>(null);
  const [autoSwitchedLive, setAutoSwitchedLive] = useState(false);
  const [inspectedIndex, setInspectedIndex] = useState<number | null>(null);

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

  useEffect(() => {
    setInspectedIndex(null);
  }, [selectedRange, visible.length]);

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
        className="my-3 inline-flex w-full items-center gap-1 rounded-xl border border-border/60 bg-muted/40 p-1"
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
              "min-h-11 flex-1 rounded-lg px-3 py-1.5 text-center text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selectedRange === option
                ? "bg-background text-foreground shadow-xs ring-1 ring-border/70"
                : "text-muted-foreground hover:text-foreground",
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
      <div
        tabIndex={0}
        role="region"
        aria-label={`${label} chart. Use left and right arrow keys to inspect prices.`}
        className="rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          if (visible.length < 2) return;
          const lastIdx = visible.length - 1;
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            setInspectedIndex((prev) => (prev === null ? lastIdx : Math.max(0, prev - 1)));
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            setInspectedIndex((prev) => (prev === null ? 0 : Math.min(lastIdx, prev + 1)));
          } else if (event.key === "Home") {
            event.preventDefault();
            setInspectedIndex(0);
          } else if (event.key === "End") {
            event.preventDefault();
            setInspectedIndex(lastIdx);
          } else if (event.key === "Escape") {
            setInspectedIndex(null);
          }
        }}
      >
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
          {inspectedIndex !== null && visible[inspectedIndex] ? (
            <ReferenceDot
              x={visible[inspectedIndex]!.date}
              y={visible[inspectedIndex]!.value}
              r={5}
              fill="var(--foreground)"
              stroke="var(--background)"
              strokeWidth={2}
            />
          ) : isLive ? (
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
      </div>
      <p className="mt-3 text-xs leading-[18px] text-muted-foreground" data-testid="price-history-footer">
        {inspectedIndex !== null && visible[inspectedIndex]
          ? `Selected: ${dateLabel(visible[inspectedIndex]!.date)} · ${money(visible[inspectedIndex]!.value)}`
          : `${dateLabel(first.date)} - ${dateLabel(last.date)} · ${currency} · Tap a point or use arrow keys to inspect`}
      </p>
      <span className="sr-only" aria-live="polite">
        {inspectedIndex !== null && visible[inspectedIndex]
          ? `${dateLabel(visible[inspectedIndex]!.date)}: ${money(visible[inspectedIndex]!.value)}`
          : ""}
      </span>
    </section>
  );
}
