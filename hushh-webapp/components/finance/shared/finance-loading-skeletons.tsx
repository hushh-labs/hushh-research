"use client";

import type { ReactNode } from "react";
import { Loader2, Search } from "@/components/icons";
import { Skeleton } from "@/components/ui/skeleton";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { SettingsGroup } from "@/components/profile/settings-ui";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import marketBriefingStyles from "@/components/finance/shared/market-briefing.module.css";
import { marketSettingsGroupClassName } from "@/components/finance/shared/market-surface-theme";
import { cn } from "@/lib/utils";

const STOCK_SKELETON_ROWS = [
  { tickerWidth: "w-14", companyWidth: "w-40", metaWidth: "w-28" },
  { tickerWidth: "w-12", companyWidth: "w-32", metaWidth: "w-24" },
  { tickerWidth: "w-16", companyWidth: "w-44", metaWidth: "w-32" },
  { tickerWidth: "w-11", companyWidth: "w-36", metaWidth: "w-24" },
  { tickerWidth: "w-14", companyWidth: "w-40", metaWidth: "w-28" },
  { tickerWidth: "w-12", companyWidth: "w-36", metaWidth: "w-24" },
] as const;

/**
 * Ghost List loading state for the Finance Stocks browser.
 * Every slot (search bar, filter row, section header, and 96px stock rows)
 * reserves the exact line-height and outer geometry of RiaPicksList so live
 * quotes swap in with zero vertical layout shift.
 */
export function StocksBrowserSkeleton({
  toolbarActions,
  statusLabel = "Loading stocks",
  retryAction,
  reserveBottomChrome = false,
}: {
  toolbarActions?: ReactNode;
  statusLabel?: string;
  retryAction?: ReactNode;
  reserveBottomChrome?: boolean;
}) {
  return (
    <div
      className={cn(
        financeStyles.detail,
        "space-y-4",
        reserveBottomChrome && "pb-[calc(var(--bottom-chrome-stack-height,148px)+40px)]",
      )}
      data-testid="kai-stocks-loading-skeleton"
    >
      <div className="space-y-3 pb-1">
        <div className={financeStyles.toolbar}>
          <div className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/50"
              aria-hidden="true"
            />
            <div
              aria-hidden="true"
              className="flex h-11 min-h-11 w-full items-center rounded-xl border border-border/60 bg-card/60 pl-10 pr-3 text-sm text-muted-foreground/60 select-none"
            >
              Search US company or ticker
            </div>
          </div>
          {toolbarActions}
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Skeleton className="h-11 w-full rounded-xl" />
          <Skeleton className="hidden h-11 w-full rounded-xl sm:block" />
        </div>
      </div>

      <div className="flex min-h-9 flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h2 className="ui-text-section-label">US Stocks</h2>
          <p
            role="status"
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
          >
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            <span>{statusLabel}</span>
          </p>
        </div>
        {retryAction ?? <Skeleton className="h-9 w-[144px] rounded-xl" />}
      </div>

      <SettingsGroup className={marketSettingsGroupClassName}>
        <div className={financeStyles.stockRows}>
          {STOCK_SKELETON_ROWS.map((row, index) => (
            <div
              key={index}
              className="flex w-full items-center gap-3 border-t border-border/60 py-4 first:border-t-0"
            >
              <Skeleton className="size-10 shrink-0 rounded-full" />
              <div className="min-w-0 flex-1">
                <div className="flex h-[21px] items-center">
                  <Skeleton className={cn("h-3.5 rounded-md", row.tickerWidth)} />
                </div>
                <div className="mt-1 flex h-[18px] items-center">
                  <Skeleton className={cn("h-3 rounded-md", row.companyWidth)} />
                </div>
                <div className="mt-1 flex h-[18px] items-center">
                  <Skeleton className={cn("h-3 rounded-md", row.metaWidth)} />
                </div>
              </div>
              <div className="ml-auto flex shrink-0 flex-col items-end">
                <div className="flex h-5 items-center">
                  <Skeleton className="h-3.5 w-16 rounded-md" />
                </div>
                <div className="flex h-4 items-center">
                  <Skeleton className="h-3 w-12 rounded-md" />
                </div>
              </div>
            </div>
          ))}
        </div>
      </SettingsGroup>
    </div>
  );
}

export function MarketHomeLoadingSkeleton() {
  return (
    <div className={marketBriefingStyles.sections} data-testid="kai-market-loading-skeleton">
      <SurfaceCard>
        <SurfaceCardContent className="space-y-4 p-4">
          <div className="flex h-8 items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              <p role="status">Loading your market view.</p>
            </div>
            <Skeleton className="h-8 w-28 rounded-full" />
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="space-y-1 rounded-xl border border-border/50 p-3">
                <div className="flex h-4 items-center">
                  <Skeleton className="h-3 w-20 rounded-md" />
                </div>
                <div className="flex h-6 items-center">
                  <Skeleton className="h-4 w-16 rounded-md" />
                </div>
                <div className="flex h-4 items-center">
                  <Skeleton className="h-3 w-12 rounded-md" />
                </div>
              </div>
            ))}
          </div>
        </SurfaceCardContent>
      </SurfaceCard>

      <SurfaceCard>
        <SurfaceCardContent className="space-y-3 p-4">
          <div className="flex h-5 items-center">
            <Skeleton className="h-4 w-28 rounded-md" />
          </div>
          {Array.from({ length: 4 }).map((_, index) => (
            <div
              key={index}
              className="flex items-center gap-3 border-t border-border/50 pt-3 first:border-t-0 first:pt-0"
            >
              <Skeleton className="size-9 shrink-0 rounded-full" />
              <div className="min-w-0 flex-1">
                <div className="flex h-5 items-center">
                  <Skeleton className="h-3.5 w-20 rounded-md" />
                </div>
                <div className="flex h-4 items-center">
                  <Skeleton className="h-3 w-36 rounded-md" />
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-end">
                <div className="flex h-5 items-center">
                  <Skeleton className="h-3.5 w-14 rounded-md" />
                </div>
                <div className="flex h-4 items-center">
                  <Skeleton className="h-3 w-10 rounded-md" />
                </div>
              </div>
            </div>
          ))}
        </SurfaceCardContent>
      </SurfaceCard>
    </div>
  );
}
