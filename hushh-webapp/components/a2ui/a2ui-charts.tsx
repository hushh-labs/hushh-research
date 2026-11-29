"use client";

import {
  Bar,
  BarChart as RechartsBarChart,
  CartesianGrid,
  Line,
  LineChart,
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
    color: "var(--chart-1)",
  },
} satisfies ChartConfig;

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
  if (points.length < 2) {
    return <RowDescription>Not enough observations to plot {label}.</RowDescription>;
  }
  const warningRole = resolveSemanticRoleClasses("warning");
  return (
    <div
      data-slot="a2ui-time-series-chart"
      className="min-w-0 space-y-2 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <RowLabel>{label}</RowLabel>
        {delayed ? (
          <Badge
            variant="outline"
            className={cn("text-[11px]", warningRole.tile, warningRole.border, warningRole.glyph)}
          >
            Delayed
          </Badge>
        ) : unit ? (
          <span className="text-xs text-muted-foreground tabular-nums">{unit}</span>
        ) : null}
      </div>
      <ChartContainer config={SERIES_CONFIG} className="h-[180px] w-full">
        <LineChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis
            dataKey="label"
            tickLine={false}
            axisLine={false}
            tickMargin={6}
            minTickGap={16}
          />
          <YAxis
            tickLine={false}
            axisLine={false}
            width={44}
            domain={["dataMin", "dataMax"]}
          />
          <ChartTooltip
            trigger={CHART_TOOLTIP_TRIGGER}
            content={<ChartTooltipContent indicator="line" />}
          />
          <Line
            type="monotone"
            dataKey="value"
            stroke="var(--color-value)"
            strokeWidth={2}
            strokeDasharray={delayed ? "4 4" : undefined}
            dot={false}
            isAnimationActive={CHART_ANIMATION_ACTIVE}
          />
        </LineChart>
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
  if (!bars.length) {
    return <RowDescription>No series data to plot {label}.</RowDescription>;
  }
  return (
    <div
      data-slot="a2ui-bar-chart"
      className="min-w-0 space-y-2 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <RowLabel>{label}</RowLabel>
        {unit ? <span className="text-xs text-muted-foreground tabular-nums">{unit}</span> : null}
      </div>
      <ChartContainer config={SERIES_CONFIG} className="h-[180px] w-full">
        <RechartsBarChart data={bars} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={6} />
          <YAxis tickLine={false} axisLine={false} width={44} />
          <ChartTooltip
            trigger={CHART_TOOLTIP_TRIGGER}
            content={<ChartTooltipContent indicator="dot" />}
          />
          <Bar
            dataKey="value"
            fill="var(--color-value)"
            radius={[6, 6, 0, 0]}
            isAnimationActive={CHART_ANIMATION_ACTIVE}
          />
        </RechartsBarChart>
      </ChartContainer>
    </div>
  );
}
