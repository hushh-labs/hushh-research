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
import { RowDescription, RowLabel } from "@/components/app-ui/typography";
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
  const latestPoint = points.at(-1);
  return (
    <div
      data-slot="a2ui-time-series-chart"
      className="relative min-w-0 space-y-2.5 overflow-hidden rounded-2xl border border-[color:var(--app-card-border-standard)] border-t-[1.5px] border-t-[color:var(--app-accent)]/45 bg-[color:var(--app-card-surface-default-solid)] p-3.5 shadow-[0_2px_10px_-6px_rgba(15,23,42,0.08)] dark:border-white/[0.09] dark:border-t-[color:var(--app-accent)]/50 dark:bg-[#0A0A0C] dark:shadow-none"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full bg-[color:var(--app-accent)] shadow-[0_0_0_3px_var(--app-accent-tint)]"
          />
          <RowLabel className="truncate text-[13.5px] font-semibold tracking-[-0.015em]">
            {label}
          </RowLabel>
        </div>
        <div className="flex items-center gap-1.5">
          {latestPoint ? (
            <span className="rounded-full border border-[color:var(--app-accent-border)]/60 bg-[color:var(--app-accent-tint)] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
              {formatCompactChartNumber(latestPoint.value, unit)}
            </span>
          ) : null}
          {delayed ? (
            <Badge
              variant="outline"
              className={cn("text-[11px]", warningRole.tile, warningRole.border, warningRole.glyph)}
            >
              Delayed
            </Badge>
          ) : unit && !latestPoint ? (
            <span className="rounded-full bg-foreground/[0.045] px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
              {unit}
            </span>
          ) : null}
        </div>
      </div>
      <ChartContainer config={SERIES_CONFIG} className="h-[188px] w-full">
        <AreaChart data={points} margin={{ top: 10, right: 8, bottom: 0, left: 0 }}>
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
            width={46}
            domain={["dataMin", "dataMax"]}
            tick={{ fontSize: 11 }}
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
      className="relative min-w-0 space-y-2.5 overflow-hidden rounded-2xl border border-[color:var(--app-card-border-standard)] border-t-[1.5px] border-t-[color:var(--app-accent)]/45 bg-[color:var(--app-card-surface-default-solid)] p-3.5 shadow-[0_2px_10px_-6px_rgba(15,23,42,0.08)] dark:border-white/[0.09] dark:border-t-[color:var(--app-accent)]/50 dark:bg-[#0A0A0C] dark:shadow-none"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full bg-[color:var(--app-accent)] shadow-[0_0_0_3px_var(--app-accent-tint)]"
          />
          <RowLabel className="truncate text-[13.5px] font-semibold tracking-[-0.015em]">
            {label}
          </RowLabel>
        </div>
        <span className="rounded-full border border-[color:var(--app-accent-border)]/60 bg-[color:var(--app-accent-tint)] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]">
          Peak {peakBar.label}: {formatCompactChartNumber(peakBar.value, unit)}
        </span>
      </div>
      <ChartContainer config={SERIES_CONFIG} className="h-[188px] w-full">
        <RechartsBarChart data={bars} margin={{ top: 10, right: 8, bottom: 0, left: 0 }}>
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
          <YAxis tickLine={false} axisLine={false} width={46} tick={{ fontSize: 11 }} />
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
