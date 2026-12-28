"use client";

import { useEffect, useMemo, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { useLocalOnboardingActionHandler } from "@/lib/agent/local-onboarding-actions";
import type { KaiHomeSectorItem } from "@/lib/services/api-service";
import type { VoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";
import { cn } from "@/lib/utils";
import marketBriefingStyles from "@/components/finance/shared/market-briefing.module.css";

function formatOneMarketPercent(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

export function sectorRowsForPeriod(rows: KaiHomeSectorItem[], period: "1d" | "1w") {
  return rows.map((row) => ({
    ...row,
    changePct: period === "1w" ? row.change_1w_pct : row.change_pct,
  })).filter((row): row is typeof row & { changePct: number } =>
    Boolean(row.sector) && typeof row.changePct === "number" && Number.isFinite(row.changePct),
  ).sort((left, right) => right.changePct - left.changePct);
}

export function getMarketSectorPeriodVoiceInventory(visible: boolean, hasMoreSectors = false): Required<Pick<VoiceSurfaceMetadata, "actions" | "controls">> {
  if (!visible) return { actions: [], controls: [] };
  return {
    actions: [
      {
        id: "market.sectors.show_day",
        label: "Show sector rotation for 1 day",
        purpose: "Shows the latest trading session's sector ETF returns.",
        voiceAliases: ["show daily sector rotation", "sector rotation for one day"],
      },
      {
        id: "market.sectors.show_week",
        label: "Show sector rotation for 1 week",
        purpose: "Shows sector ETF returns over five trading sessions.",
        voiceAliases: ["show weekly sector rotation", "sector rotation for one week"],
      },
      ...(hasMoreSectors ? [
        { id: "market.sectors.show_all", label: "Show all sectors", purpose: "Expands the sector list for the selected return period.", voiceAliases: ["all sectors", "expand sector rotation"] },
        { id: "market.sectors.show_highlights", label: "Show sector highlights", purpose: "Shows the three strongest and three weakest sectors for the selected return period.", voiceAliases: ["sector highlights", "shorten sector rotation"] },
      ] : []),
    ],
    controls: [{
      id: "kai_market_sector_period",
      label: "Sector rotation period",
      purpose: "Switches between 1 day and 1 week sector returns.",
      role: "selector",
      voiceAliases: ["sector period", "sector rotation period"],
    }, ...(hasMoreSectors ? [{ id: "kai_market_sector_scope", label: "Sector list size", purpose: "Switches between six sector highlights and the full list.", role: "button" as const, voiceAliases: ["all sectors", "sector highlights"] }] : [])],
  };
}

type SectorProps = {
  rows: KaiHomeSectorItem[];
  active?: boolean;
  timeZone?: string;
  onScopeAvailabilityChange?: (available: boolean) => void;
};

function exchangeTodayInfo(timeZone: string): { isoDate: string; isWeekend: boolean } {
  const now = new Date();
  try {
    const isoDate = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    const weekday = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
    }).format(now);
    return { isoDate, isWeekend: weekday === "Sat" || weekday === "Sun" };
  } catch {
    const day = now.getUTCDay();
    return { isoDate: now.toISOString().slice(0, 10), isWeekend: day === 0 || day === 6 };
  }
}

export function useSectorRotationModel({ rows, active = true, timeZone = "America/New_York", onScopeAvailabilityChange }: SectorProps) {
  const [period, setPeriod] = useState<"1d" | "1w">("1d");
  const [expanded, setExpanded] = useState(false);
  const chartRows = useMemo(() => sectorRowsForPeriod(rows, period), [rows, period]);
  const canExpand = chartRows.length > 6;
  useEffect(() => { onScopeAvailabilityChange?.(active && canExpand); }, [active, canExpand, onScopeAvailabilityChange]);
  useLocalOnboardingActionHandler("market.sectors.show_day", () => {
    setPeriod("1d");
    return { status: "succeeded", summary: "Showing daily sector performance." };
  }, { enabled: active });
  useLocalOnboardingActionHandler("market.sectors.show_week", () => {
    setPeriod("1w");
    return { status: "succeeded", summary: "Showing five-session sector performance." };
  }, { enabled: active });
  useLocalOnboardingActionHandler("market.sectors.show_all", () => {
    setExpanded(true);
    return { status: "succeeded", summary: "Showing all available sectors." };
  }, { enabled: active && canExpand });
  useLocalOnboardingActionHandler("market.sectors.show_highlights", () => {
    setExpanded(false);
    return { status: "succeeded", summary: "Showing sector highlights." };
  }, { enabled: active && canExpand });
  const visibleRows = expanded || chartRows.length <= 6 ? chartRows : [...chartRows.slice(0, 3), ...chartRows.slice(-3)];
  const starts = chartRows.map((row) => period === "1w" ? row.period_start_1w : row.period_start_1d).filter(Boolean).sort();
  const ends = chartRows.map((row) => row.period_end).filter(Boolean).sort();
  const periodStart = starts.length ? new Date(`${starts[0]}T00:00:00Z`) : null;
  const periodEnd = ends.length ? new Date(`${ends.at(-1)}T00:00:00Z`) : null;
  const periodEndIso = ends.at(-1) ?? null;
  const dateRange =
    period === "1d" && periodEndIso
      ? periodEndIso
      : starts.length && ends.length
        ? `${starts[0]} to ${ends.at(-1)}`
        : periodEndIso || "Period dates unavailable";
  const shortPeriodEndWithYear =
    periodEnd && Number.isFinite(periodEnd.getTime())
      ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(periodEnd)
      : null;
  const shortDateRange =
    period === "1d" && shortPeriodEndWithYear
      ? `Session ending ${shortPeriodEndWithYear}`
      : periodStart && periodEnd && Number.isFinite(periodStart.getTime()) && Number.isFinite(periodEnd.getTime()) && periodStart <= periodEnd
        ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).formatRange(periodStart, periodEnd)
        : shortPeriodEndWithYear
          ? `Session ending ${shortPeriodEndWithYear}`
          : "Period dates unavailable";
  const { isoDate: exchangeTodayIso, isWeekend: exchangeIsWeekend } = exchangeTodayInfo(timeZone);
  const periodEndIsToday = Boolean(!exchangeIsWeekend && periodEndIso && periodEndIso === exchangeTodayIso);
  const shortPeriodEnd = periodEnd && Number.isFinite(periodEnd.getTime())
    ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(periodEnd)
    : null;
  const maximumReturn = Math.max(0.01, ...chartRows.map((row) => Math.abs(row.changePct)));
  return { period, setPeriod, expanded, setExpanded, chartRows, canExpand, visibleRows, dateRange, shortDateRange, periodEndIsToday, shortPeriodEnd, maximumReturn };
}
export function SectorRotationChart(props: SectorProps & { model?: ReturnType<typeof useSectorRotationModel> }) {
  return props.model ? <SectorRotationBody model={props.model} /> : <OwnedSectorRotation {...props} />;
}
function OwnedSectorRotation(props: SectorProps) {
  return <SectorRotationBody model={useSectorRotationModel(props)} />;
}
function SectorRotationBody({ model }: { model: ReturnType<typeof useSectorRotationModel> }) {
  const { period, setPeriod, expanded, setExpanded, chartRows, canExpand, visibleRows, dateRange, shortDateRange, periodEndIsToday, shortPeriodEnd, maximumReturn } = model;
  const topSector = chartRows[0] ?? null;
  const bottomSector = chartRows.length > 1 ? chartRows[chartRows.length - 1] ?? null : null;
  const periodLabel = period === "1w"
    ? "Over the past week"
    : periodEndIsToday
      ? "Today"
      : shortPeriodEnd
        ? `On ${shortPeriodEnd}`
        : "In the latest session";
  const headingLabel = period === "1w"
    ? "Weekly market sectors"
    : periodEndIsToday
      ? "What moved today"
      : shortPeriodEnd
        ? `Sector moves (${shortPeriodEnd})`
        : "Latest session sectors";
  return (
    <div className={marketBriefingStyles.sectorContent}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1">
        <p className="self-center text-sm font-semibold leading-5 text-foreground">
          {headingLabel}
        </p>
        <div className="col-start-2 row-start-1 sm:row-span-2 sm:self-center" data-voice-control-id="kai_market_sector_period">
          <SegmentedTabs value={period} onValueChange={(value) => setPeriod(value === "1w" ? "1w" : "1d")}
            ariaLabel="Sector performance period" variant="filter" className="w-auto"
            options={[{ value: "1d", label: "1 day" }, { value: "1w", label: "1 week" }]} />
        </div>
        <p className="col-span-2 text-xs leading-5 text-muted-foreground sm:col-span-1" title={dateRange}>
          {shortDateRange}
        </p>
      </div>
      {!chartRows.length ? <p className="py-5 text-sm text-muted-foreground">{period === "1w" ? "Weekly" : "Daily"} sector performance is unavailable.</p> : (
      <>
      {topSector ? (
        <p className="text-sm leading-relaxed text-foreground" data-testid="sector-rotation-plain-summary">
          {periodLabel}, <strong>{topSector.sector}</strong>{" "}
          {topSector.changePct >= 0 ? "led" : "held up best"} ({formatOneMarketPercent(topSector.changePct)})
          {bottomSector && bottomSector.sector !== topSector.sector ? (
            <>
              {" "}while <strong>{bottomSector.sector}</strong> lagged ({formatOneMarketPercent(bottomSector.changePct)})
            </>
          ) : null}
          . Check your Portfolio Allocation tab to see how much of your money sits in these sectors.
        </p>
      ) : null}
      <details className="rounded-xl border border-border/60 bg-muted/20 px-3 py-2">
        <summary className="cursor-pointer select-none text-xs font-semibold text-muted-foreground hover:text-foreground">
          Show sector breakdown ({chartRows.length} sectors)
        </summary>
        <div className={cn(marketBriefingStyles.sectorRows, "mt-3")}>
          {visibleRows.map((row) => {
            const width = row.changePct === 0 ? 0 : Math.max(3, Math.abs(row.changePct) / maximumReturn * 50);
            return <div key={row.sector} className={marketBriefingStyles.sectorRow}>
              <span className="text-foreground" title={row.sector}>{row.sector}</span>
              <div className="relative h-1.5 rounded-full bg-muted" aria-hidden="true">
                <span className="absolute inset-y-0 left-1/2 w-px bg-border" />
                <span className="absolute inset-y-0 rounded-full" style={{ width: `${width}%`, left: `${row.changePct >= 0 ? 50 : 50 - width}%`, background: row.changePct >= 0 ? "var(--one-up)" : "var(--one-down)" }} />
              </div>
              <span className={cn("text-right font-semibold tabular-nums", row.changePct >= 0 ? "text-[color:var(--one-up)]" : "text-[color:var(--one-down)]")}>{formatOneMarketPercent(row.changePct)}</span>
            </div>;
          })}
        </div>
        {canExpand ? <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3">
          <span className="text-xs text-muted-foreground">{!expanded && chartRows.length > 6 ? "3 highest · 3 lowest" : "All available sectors"}</span>
          <Button variant="none" effect="fade" size="sm" className="min-h-11 px-1 text-xs" data-voice-control-id="kai_market_sector_scope"
            aria-expanded={expanded} onClick={() => setExpanded((current) => !current)}>
            {expanded ? "Show highlights" : `All ${chartRows.length} sectors`}
          </Button>
        </div> : null}
      </details>
      </>)}
      {chartRows[0]?.basis ? <p className="text-xs leading-5 text-muted-foreground">{chartRows[0].basis}</p> : null}
      <ul className="sr-only">{visibleRows.map((row) => <li key={row.sector}>{row.sector}: {row.changePct >= 0 ? "+" : ""}{row.changePct.toFixed(2)}%</li>)}</ul>
    </div>
  );
}
