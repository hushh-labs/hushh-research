"use client";

import { useId } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart as RechartsBarChart,
  CartesianGrid,
  XAxis,
  YAxis,
} from "recharts";

import {
  CHART_ANIMATION_ACTIVE,
  CHART_TOOLTIP_TRIGGER,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { Badge } from "@/components/ui/badge";
import { RowDescription } from "@/components/app-ui/typography";
import { resolveSemanticRoleClasses } from "@/lib/a2ui/theme";
import type { A2uiChartPoint } from "@/lib/a2ui/surface-store";
import { cn } from "@/lib/utils";

const SERIES_CONFIG = {
  value: {
    label: "Value",
    color: "var(--app-accent, var(--chart-1))",
  },
} satisfies ChartConfig;

function formatCompactChartNumber(value: number, unit?: string): string {
  const formatted = Number.isInteger(value)
    ? value.toLocaleString()
    : value.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (!unit) return formatted;
  if (unit === "$" || unit === "USD") return `$${formatted}`;
  if (unit === "%") return `${formatted}%`;
  return `${formatted} ${unit}`;
}

export function formatCompactAxisNumber(value: number, unit?: string): string {
  if (!Number.isFinite(value)) return "";
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  const prefix = unit === "$" || unit === "USD" ? "$" : "";
  const suffix = unit === "%" ? "%" : unit && !prefix ? ` ${unit}` : "";
  if (abs >= 1_000_000_000) {
    const scaled = (abs / 1_000_000_000).toFixed(abs >= 10_000_000_000 ? 0 : 1).replace(/\.0$/, "");
    return `${sign}${prefix}${scaled}B${suffix}`;
  }
  if (abs >= 1_000_000) {
    const scaled = (abs / 1_000_000).toFixed(abs >= 10_000_000 ? 1 : 2).replace(/\.?0+$/, "");
    return `${sign}${prefix}${scaled}M${suffix}`;
  }
  if (abs >= 10_000) {
    const scaled = (abs / 1_000).toFixed(abs >= 100_000 ? 0 : 1).replace(/\.0$/, "");
    return `${sign}${prefix}${scaled}k${suffix}`;
  }
  if (abs >= 1_000) {
    const scaled = (abs / 1_000).toFixed(1).replace(/\.0$/, "");
    return `${sign}${prefix}${scaled}k${suffix}`;
  }
  const formatted = Number.isInteger(abs)
    ? abs.toLocaleString()
    : abs.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return `${sign}${prefix}${formatted}${suffix}`;
}

export function A2uiTimeSeriesChart({
  label,
  unit,
  delayed = false,
  points,
}: {
  label: string;
  unit?: string;
  delayed?: boolean;
  points: A2uiChartPoint[];
}) {
  const gradientId = `a2ui-area-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  if (points.length < 2) {
    return <RowDescription>Not enough observations to plot {label}.</RowDescription>;
  }
  const warningRole = resolveSemanticRoleClasses("warning");
  const firstPoint = points[0];
  const latestPoint = points.at(-1);
  // Avoid drawing a misleading straight-line area chart from just 2 points (e.g. Prior close -> Latest).
  if (points.length < 3 && firstPoint && latestPoint) {
    const diff = latestPoint.value - firstPoint.value;
    const pct = firstPoint.value > 0 ? (diff / firstPoint.value) * 100 : null;
    const positive = diff >= 0;
    return (
      <div
        data-slot="a2ui-time-series-summary"
        className="relative min-w-0 space-y-2 rounded-[12px] bg-foreground/[0.025] p-3.5 dark:bg-white/[0.035]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 text-[13.5px] font-semibold tracking-[-0.015em] text-foreground">
            {label}
          </p>
          <span className="text-[13px] font-semibold tabular-nums text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
            {formatCompactChartNumber(latestPoint.value, unit)}
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
          <span>
            {firstPoint.label}: {formatCompactChartNumber(firstPoint.value, unit)} → {latestPoint.label}:{" "}
            {formatCompactChartNumber(latestPoint.value, unit)}
          </span>
          <span className={cn("font-semibold", positive ? "text-emerald-700 dark:text-emerald-400" : "text-rose-700 dark:text-rose-400")}>
            {positive ? "+" : "-"}
            {formatCompactChartNumber(Math.abs(diff), unit)}
            {pct !== null ? ` (${positive ? "+" : ""}${pct.toFixed(2)}%)` : ""}
          </span>
        </div>
      </div>
    );
  }
  return (
    <div
      data-slot="a2ui-time-series-chart"
      className="relative min-w-0 space-y-3 overflow-hidden rounded-[12px] bg-foreground/[0.025] p-3.5 dark:bg-white/[0.035]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-[13.5px] font-semibold tracking-[-0.015em] text-foreground [overflow-wrap:anywhere]">
          {label}
        </p>
        <div className="flex items-center gap-2">
          {latestPoint ? (
            <span className="text-[13px] font-semibold tabular-nums text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
              {formatCompactChartNumber(latestPoint.value, unit)}
            </span>
          ) : null}
          {delayed ? (
            <Badge
              variant="outline"
              className={cn("text-[11.5px]", warningRole.tile, warningRole.border, warningRole.glyph)}
            >
              Delayed
            </Badge>
          ) : unit && !latestPoint ? (
            <span className="text-[12px] text-muted-foreground tabular-nums">
              {unit}
            </span>
          ) : null}
        </div>
      </div>
      <ChartContainer config={SERIES_CONFIG} className="h-[188px] w-full">
        <AreaChart data={points} margin={{ top: 10, right: 12, bottom: 0, left: 8 }}>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--color-value)" stopOpacity={0.28} />
              <stop offset="65%" stopColor="var(--color-value)" stopOpacity={0.07} />
              <stop offset="100%" stopColor="var(--color-value)" stopOpacity={0.0} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} strokeDasharray="2 4" strokeOpacity={0.35} />
          <XAxis
            dataKey="label"
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            minTickGap={18}
            tick={{ fontSize: 11 }}
          />
          <YAxis
            tickLine={false}
            axisLine={false}
            width={76}
            tickCount={4}
            domain={["dataMin", "dataMax"]}
            tickFormatter={(v) => formatCompactAxisNumber(Number(v), unit)}
            tick={{ fontSize: 11, style: { fontVariantNumeric: "tabular-nums" } }}
          />
          <ChartTooltip
            trigger={CHART_TOOLTIP_TRIGGER}
            content={<ChartTooltipContent indicator="line" />}
          />
          <Area
            type="monotone"
            dataKey="value"
            stroke="var(--color-value)"
            strokeWidth={2.25}
            strokeDasharray={delayed ? "4 4" : undefined}
            fill={`url(#${gradientId})`}
            dot={false}
            activeDot={{ r: 4.5, strokeWidth: 2, stroke: "var(--background)" }}
            isAnimationActive={CHART_ANIMATION_ACTIVE}
          />
        </AreaChart>
      </ChartContainer>
    </div>
  );
}

export function A2uiBarChart({
  label,
  unit,
  bars,
}: {
  label: string;
  unit?: string;
  bars: A2uiChartPoint[];
}) {
  const gradientId = `a2ui-bar-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  if (!bars.length) {
    return <RowDescription>No series data to plot {label}.</RowDescription>;
  }
  const peakBar = bars.reduce((best, item) => (item.value > best.value ? item : best), bars[0]!);
  return (
    <div
      data-slot="a2ui-bar-chart"
      className="relative min-w-0 space-y-3 overflow-hidden rounded-[12px] bg-foreground/[0.025] p-3.5 dark:bg-white/[0.035]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-[13.5px] font-semibold tracking-[-0.015em] text-foreground [overflow-wrap:anywhere]">
          {label}
        </p>
        <span className="text-[12.5px] font-semibold tabular-nums text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
          Peak {peakBar.label}: {formatCompactChartNumber(peakBar.value, unit)}
        </span>
      </div>
      <ChartContainer config={SERIES_CONFIG} className="h-[188px] w-full">
        <RechartsBarChart data={bars} margin={{ top: 10, right: 12, bottom: 0, left: 8 }}>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--color-value)" stopOpacity={0.96} />
              <stop offset="100%" stopColor="var(--color-value)" stopOpacity={0.56} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} strokeDasharray="2 4" strokeOpacity={0.35} />
          <XAxis
            dataKey="label"
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            tick={{ fontSize: 11 }}
          />
          <YAxis
            tickLine={false}
            axisLine={false}
            width={76}
            tickCount={4}
            tickFormatter={(v) => formatCompactAxisNumber(Number(v), unit)}
            tick={{ fontSize: 11, style: { fontVariantNumeric: "tabular-nums" } }}
          />
          <ChartTooltip
            trigger={CHART_TOOLTIP_TRIGGER}
            content={<ChartTooltipContent indicator="dot" />}
          />
          <Bar
            dataKey="value"
            fill={`url(#${gradientId})`}
            radius={[8, 8, 2, 2]}
            maxBarSize={44}
            isAnimationActive={CHART_ANIMATION_ACTIVE}
          />
        </RechartsBarChart>
      </ChartContainer>
    </div>
  );
}
