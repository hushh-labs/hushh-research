"use client";

import { type CSSProperties, useId, useState } from "react";
import { Activity, ChevronDown, ChevronUp, TrendingDown, TrendingUp } from "@/components/icons";
import { Skeleton } from "@/components/ui/skeleton";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import marketBriefingStyles from "@/components/finance/shared/market-briefing.module.css";
import type { OneMarketDisplayRow, OneMarketMoverTab } from "@/lib/finance/market-mover-rows";
import { formatMarketQuoteTime, formatOverviewAsOf } from "@/lib/finance/market-quote-time";
import { historyRowIntent, useVisibleHistoryPreview, type StockHistoryLoader } from "@/lib/finance/stock-history-resource";
import type { TickFlashDirection } from "@/lib/finance/use-live-market-quotes";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { buildKaiMarketRoute } from "@/lib/navigation/routes";
import { openExternalUrl, requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { cn } from "@/lib/utils";

export function openOneMarketHref(href: string) {
  if (/^https?:\/\//i.test(href)) {
    openExternalUrl(href);
    return;
  }
  requestInternalAppNavigation({ href, scroll: false });
}

function formatOneMarketPercent(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "N/A";
  const normalized = Math.abs(value) < 0.005 ? 0 : value;
  if (normalized === 0) return "0.00%";
  const sign = normalized > 0 ? "+" : "";
  return `${sign}${normalized.toFixed(2)}%`;
}

function formatMoverPrice(value: number | null | undefined, linkable: boolean): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const prefix = linkable ? "$" : "₹";
  return `${prefix}${value.toLocaleString(linkable ? "en-US" : "en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatMoverVolume(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  if (value >= 1_000_000_000) return `Vol ${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `Vol ${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `Vol ${(value / 1_000).toFixed(0)}K`;
  return `Vol ${Math.round(value)}`;
}

function MiniMoverSparkline({
  series,
  positive,
}: {
  series: number[] | null | undefined;
  positive: boolean;
}) {
  if (!Array.isArray(series) || series.length < 2) return null;
  const finite = series.filter((pt) => typeof pt === "number" && Number.isFinite(pt));
  if (finite.length < 2) return null;
  const min = Math.min(...finite);
  const max = Math.max(...finite);
  const span = max - min || 1;
  const width = 44;
  const height = 16;
  const points = finite
    .map((value, idx) => {
      const x = (idx / (finite.length - 1)) * width;
      const y = height - 2 - ((value - min) / span) * (height - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="shrink-0 overflow-visible"
      aria-hidden="true"
    >
      <polyline
        fill="none"
        stroke={positive ? "var(--one-up, #10b981)" : "var(--one-down, #ef4444)"}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points}
      />
    </svg>
  );
}

export function balancedMoverCount(groups: Record<OneMarketMoverTab, readonly unknown[]>): number {
  return Math.min(3, groups.gain.length, groups.lose.length);
}

export type MoverViewMode = "directional" | "active";

export function OneMarketMovers({
  groups,
  linkable = true,
  note,
  onSelect,
  balanced = false,
  gainersOnly = false,
  direction,
  showControls = false,
  controls,
  historyLoader,
  flashBySymbol,
}: {
  historyLoader?: StockHistoryLoader;
  flashBySymbol?: Record<string, TickFlashDirection>;
  groups: Record<OneMarketMoverTab, OneMarketDisplayRow[]>;
  /** False for markets whose stocks have no analysis screen (India). */
  linkable?: boolean;
  note?: string;
  onSelect?: (row: OneMarketDisplayRow) => void;
  /** Show 1x1, 2x2 or 3x3 and never a placeholder row: both columns always match. */
  balanced?: boolean;
  gainersOnly?: boolean;
  direction?: "gain" | "lose";
  /** Show Most Active tab and Show More toggle on full Market Hub surfaces. */
  showControls?: boolean;
  controls?: { mode: MoverViewMode; expanded: boolean; setMode: (mode: MoverViewMode) => void; toggleExpanded: () => void };
}) {
  const id = useId();
  const visibleHistory = useVisibleHistoryPreview(historyLoader);
  const [localMode, setLocalMode] = useState<MoverViewMode>("directional");
  const [localExpanded, setLocalExpanded] = useState(false);
  const viewMode = controls?.mode ?? localMode;
  const expanded = controls?.expanded ?? localExpanded;
  const setViewMode = controls?.setMode ?? setLocalMode;
  const toggleExpanded = controls?.toggleExpanded ?? (() => setLocalExpanded((current) => !current));

  const singleDirection = gainersOnly ? "gain" : direction;
  const hasActiveTab = showControls && !singleDirection && (groups.active?.length ?? 0) > 0;
  const effectiveMode = hasActiveTab ? viewMode : "directional";

  const maxSlots = expanded ? 8 : 3;
  const slots = singleDirection
    ? Math.min(maxSlots, groups[singleDirection].length)
    : balanced
      ? expanded
        ? Math.min(8, groups.gain.length, groups.lose.length)
        : balancedMoverCount(groups)
      : maxSlots;

  const moverColumns =
    effectiveMode === "active"
      ? ([{ key: "active", title: "Most Active", rows: groups.active.slice(0, expanded ? 8 : 5) }] as const)
      : ([
          { key: "gain", title: "Gainers", rows: groups.gain.slice(0, slots) },
          { key: "lose", title: "Losers", rows: groups.lose.slice(0, slots) },
        ] as const);

  const columns =
    effectiveMode === "directional" && singleDirection
      ? moverColumns.filter((column) => column.key === singleDirection)
      : moverColumns;

  const shown = columns.flatMap((column) => column.rows);
  const commonAsOf = shown[0]?.asOf ?? null;
  const sharedTime =
    commonAsOf &&
    Number.isFinite(Date.parse(commonAsOf)) &&
    shown.every((row) => row.asOf === commonAsOf);

  const canExpand =
    showControls &&
    (effectiveMode === "active"
      ? groups.active.length > 5
      : singleDirection
        ? groups[singleDirection].length > 3
        : balanced
          ? Math.min(groups.gain.length, groups.lose.length) > 3
          : Math.max(groups.gain.length, groups.lose.length) > 3);

  const showEmpty = (balanced || singleDirection) && effectiveMode === "directional" && slots === 0;
  const emptyMessage = (
    <p data-market-mover-none className="ui-text-row-description px-2 py-3 text-muted-foreground">
      {columns[0]?.title && singleDirection ? columns[0].title : "Movers"} are not available right now.
    </p>
  );
  if (showEmpty && !hasActiveTab) return emptyMessage;

  return (
    <div>
      {hasActiveTab ? (
        <div
          role="tablist"
          aria-label="Mover category"
          data-no-route-swipe="true"
          className="mb-2 flex items-center gap-1.5 px-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={effectiveMode === "directional"}
            data-state={effectiveMode === "directional" ? "active" : "inactive"}
            onClick={() => setViewMode("directional")}
            className={cn(
              marketBriefingStyles.moverTab,
              "rounded-full px-3 py-1 text-xs font-semibold",
              effectiveMode === "directional"
                ? "bg-foreground text-background"
                : "bg-muted/70 text-muted-foreground hover:text-foreground",
            )}
          >
            Gainers &amp; Losers
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveMode === "active"}
            data-state={effectiveMode === "active" ? "active" : "inactive"}
            onClick={() => setViewMode("active")}
            className={cn(
              marketBriefingStyles.moverTab,
              "inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold",
              effectiveMode === "active"
                ? "bg-foreground text-background"
                : "bg-muted/70 text-muted-foreground hover:text-foreground",
            )}
          >
            <Activity className="size-3" aria-hidden="true" />
            Most Active
          </button>
        </div>
      ) : null}

      {showEmpty ? emptyMessage : <div
        className={columns.length === 2 ? marketBriefingStyles.moverGroups : undefined}
        style={columns.length === 2 ? { "--market-mover-tracks": slots + 1 } as CSSProperties : undefined}
      >
        {columns.map(({ key, title, rows }) => {
          const Direction =
            key === "gain" ? TrendingUp : key === "lose" ? TrendingDown : Activity;
          const rowSlots = effectiveMode === "active" ? rows.length : slots;

          return (
            <section
              key={key}
              className={marketBriefingStyles.moverGroup}
              data-market-mover-group={key}
              aria-labelledby={id + "-" + key}
            >
              <h3
                id={id + "-" + key}
                className={cn(
                  "ui-text-section-label flex items-center gap-2 px-2 py-1.5",
                  marketBriefingStyles.moverHeading,
                )}
              >
                <Direction
                  className={cn("size-4 shrink-0", marketBriefingStyles.moverAccent)}
                  aria-hidden="true"
                />
                <span className={marketBriefingStyles.moverAccent}>{title}</span>
              </h3>
              {Array.from({ length: rowSlots }, (_, rank) => {
                const row = rows[rank];
                // A slot with no row yet is a placeholder shaped like a mover, not text.
                if (!row)
                  return (
                    <div
                      key={rank}
                      data-market-mover-empty
                      aria-busy="true"
                      aria-label={title + " " + (rank + 1) + ": loading"}
                      className="flex min-h-12 min-w-0 flex-col justify-center gap-1.5 border-t border-border/50 px-2 py-2"
                    >
                      <span className="flex justify-between gap-6">
                        <Skeleton className="h-3.5 w-16" />
                        <Skeleton className="h-3.5 w-12" />
                      </span>
                      <Skeleton className="h-3 w-28" />
                    </div>
                  );

                const priceLabel = formatMoverPrice(row.price, linkable);
                const flash =
                  flashBySymbol?.[row.symbol] ||
                  flashBySymbol?.[`${row.symbol}.NS`];
                const volumeLabel = formatMoverVolume(row.volume);
                const normalizedChangePct =
                  typeof row.changePct === "number" && Number.isFinite(row.changePct)
                    ? Math.abs(row.changePct) < 0.005
                      ? 0
                      : row.changePct
                    : null;
                const isPositive = normalizedChangePct !== null ? normalizedChangePct >= 0 : key === "gain";
                const changeBadgeTone =
                  normalizedChangePct === null || normalizedChangePct === 0
                    ? "text-muted-foreground"
                    : normalizedChangePct > 0
                      ? "text-emerald-600 dark:text-emerald-400"
                      : "text-rose-600 dark:text-rose-400";

                const body = (
                  <>
                    <span className="flex min-w-0 items-center justify-between gap-2">
                      <span className="ui-text-row-label-emphasized min-w-0 truncate text-foreground">
                        {row.symbol}
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        <MiniMoverSparkline series={row.sparkline} positive={isPositive} />
                        <span className="flex flex-col items-end leading-tight">
                          {priceLabel ? (
                            <span
                              className={cn(
                                "rounded px-1 -mx-1 text-xs font-medium tabular-nums text-foreground transition-colors duration-500",
                                flash === "up" && "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                                flash === "down" && "bg-rose-500/15 text-rose-700 dark:text-rose-300",
                              )}
                            >
                              {priceLabel}
                            </span>
                          ) : null}
                          <span
                            className={cn(
                              "text-sm font-semibold shrink-0 text-right tabular-nums",
                              key === "active" ? changeBadgeTone : marketBriefingStyles.moverAccent,
                            )}
                          >
                            {formatOneMarketPercent(row.changePct)}
                          </span>
                        </span>
                      </span>
                    </span>
                    <span className="flex min-w-0 items-center justify-between gap-2">
                      <span
                        className={cn(
                          "ui-text-row-description flex min-w-0 items-center gap-1.5",
                          marketBriefingStyles.moverCompany,
                        )}
                      >
                        <SymbolAvatar
                          symbol={row.symbol}
                          name={row.companyName}
                          size="md"
                          logo={linkable}
                          loading="eager"
                          className="size-4 shrink-0 rounded-full [&_img]:size-4"
                        />
                        <span className="truncate" title={row.companyName}>
                          {row.companyName}
                        </span>
                      </span>
                      {volumeLabel ? (
                        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                          {volumeLabel}
                        </span>
                      ) : null}
                    </span>
                    {!sharedTime && row.asOf && Number.isFinite(Date.parse(row.asOf)) ? (
                      <time
                        dateTime={row.asOf}
                        className="ui-text-row-description text-muted-foreground"
                        title={formatOverviewAsOf(row.asOf)}
                      >
                        {singleDirection
                          ? formatOverviewAsOf(row.asOf)
                          : formatMarketQuoteTime(row.asOf)}
                      </time>
                    ) : null}
                  </>
                );
                return linkable || onSelect ? (
                  <button
                    key={row.symbol}
                    ref={rank === 0 ? visibleHistory : undefined}
                    data-history-symbol={row.symbol}
                    {...historyRowIntent(historyLoader, row.symbol)}
                    type="button"
                    data-market-mover-rank={rank}
                    aria-describedby={id + "-" + key}
                    aria-haspopup={onSelect ? "dialog" : undefined}
                    onClick={() =>
                      onSelect
                        ? onSelect(row)
                        : openOneMarketHref(buildKaiMarketRoute("analysis", { ticker: row.symbol }))
                    }
                    className={cn(
                      financeStyles.interactiveRow,
                      "relative isolate flex min-h-[3.75rem] min-w-0 w-full flex-col items-stretch gap-1 overflow-hidden rounded-lg border-t border-border/50 px-2 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary",
                    )}
                  >
                    {body}
                    <MaterialRipple variant="none" effect="fade" disableHover className="z-10" />
                  </button>
                ) : (
                  <div
                    key={rank}
                    data-market-mover-rank={rank}
                    aria-describedby={id + "-" + key}
                    className="relative isolate flex min-h-[3.75rem] min-w-0 w-full flex-col items-stretch gap-1 overflow-hidden rounded-lg border-t border-border/50 px-2 py-2.5 text-left"
                  >
                    {body}
                  </div>
                );
              })}
            </section>
          );
        })}
      </div>}

      {canExpand ? (
        <div className="mt-1 flex justify-center border-t border-border/40 pt-2">
          <button
            type="button"
            onClick={toggleExpanded}
            aria-expanded={expanded}
            className="inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            {expanded ? (
              <>
                Show top {effectiveMode === "active" ? 5 : 3}
                <ChevronUp className="size-3.5" aria-hidden="true" />
              </>
            ) : (
              <>
                Show more movers
                <ChevronDown className="size-3.5" aria-hidden="true" />
              </>
            )}
          </button>
        </div>
      ) : null}

      {note || sharedTime ? (
        <p
          className="mt-1 border-t border-border/50 pt-3 text-xs leading-[18px] text-muted-foreground"
          data-market-mover-freshness
        >
          {note}
          {note && sharedTime ? " · " : null}
          {sharedTime ? (
            <time dateTime={commonAsOf ?? undefined}>{formatOverviewAsOf(commonAsOf)}</time>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
