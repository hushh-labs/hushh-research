"use client";

import type { ReactNode } from "react";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { ChevronRight } from "@/components/icons";
import { formatPlaidBalanceDate, type PortfolioImportLabel } from "@/components/finance/views/portfolio-display-facts";
import styles from "@/components/finance/shared/finance-workspace.module.css";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";
import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { cn } from "@/lib/utils";

export function PortfolioPlaidSyncDate({ syncedAt }: { syncedAt: string | null }) {
  const now = useCoarseClock(60_000);
  return formatPlaidBalanceDate(syncedAt, now);
}

export function PortfolioValueCard({ source, importLabel, value, invested, investedLabel = "Invested", costBasis, cash, unitemizedBalance, change, changePct, changeLabel = "since you bought", period, action, currency = "USD", onOpenPerformance }: {
  source: string;
  importLabel?: PortfolioImportLabel;
  value: number;
  invested: number | null;
  investedLabel?: string;
  costBasis?: number | null;
  cash: number | null;
  unitemizedBalance?: number | null;
  change: number | null;
  changePct: number | null;
  changeLabel?: string;
  period: ReactNode;
  action?: ReactNode;
  currency?: string | null;
  onOpenPerformance: () => void;
}) {
  const money = (amount: number) => formatSavedPortfolioMoney(amount, currency ?? "USD");
  const valueLabel = importLabel === source || source === "Portfolio" ? "Portfolio value" : `${source} portfolio value`;
  const pnlTone =
    change == null ? null : change > 0 ? "positive" : change < 0 ? "negative" : "neutral";
  return (
    <SurfaceCard data-testid="portfolio-value-card" className={styles.portfolioHero}>
      <SurfaceCardContent className={styles.portfolioHeroBody}>
        <div className={styles.portfolioTopHeader}>
          <p className={styles.portfolioHeroLabel}>{valueLabel}</p>
          {importLabel || action ? (
            <div className={styles.portfolioHeroControls}>
              {importLabel ? <span className={styles.portfolioSourceBadge} title="Portfolio source">{importLabel}</span> : null}
              {action}
            </div>
          ) : null}
        </div>
        <button type="button" aria-label="View performance" data-voice-control-id="show_portfolio_performance" className={styles.portfolioHeroAction} onClick={onOpenPerformance}>
          <span className={styles.portfolioValue}>{money(value)}</span>
          <span className={styles.portfolioHeroChevron} aria-hidden="true"><ChevronRight size={18} /></span>
        </button>
        {change != null ? (
          <p className={styles.portfolioHeroMeta}>
            <span
              data-pnl-tone={pnlTone ?? undefined}
              className={cn(
                styles.portfolioHeroChange,
                pnlTone === "positive"
                  ? styles.portfolioHeroChangePositive
                  : pnlTone === "negative"
                    ? styles.portfolioHeroChangeNegative
                    : null,
              )}
            >
              {change > 0 ? "+" : change < 0 ? "−" : ""}{money(Math.abs(change))}
              {changePct != null ? ` · ${changePct > 0 ? "+" : ""}${changePct.toFixed(2)}%` : ""}
            </span>{" "}
            {changeLabel}
            {typeof costBasis === "number" && Number.isFinite(costBasis) && costBasis > 0 ? (
              <span className="text-muted-foreground"> on invested cost basis (excl. cash)</span>
            ) : null}
          </p>
        ) : null}
        <p className={styles.portfolioHeroMeta}>{period}</p>
        <dl className={styles.portfolioTotals} aria-label="Portfolio balance summary" role="group">
          <div>
            <dt>{investedLabel}</dt>
            <dd>{invested === null ? "Unavailable" : money(invested)}</dd>
          </div>
          <div>
            <dt>Cash</dt>
            <dd>{cash === null ? "Unavailable" : money(cash)}</dd>
          </div>
          {typeof costBasis === "number" && Number.isFinite(costBasis) && costBasis > 0 ? (
            <div>
              <dt>Cost basis</dt>
              <dd>{money(costBasis)}</dd>
            </div>
          ) : null}
          {typeof unitemizedBalance === "number" && Number.isFinite(unitemizedBalance) && Math.abs(unitemizedBalance) >= 1 ? (
            <div>
              <dt>Other / pending</dt>
              <dd>{money(unitemizedBalance)}</dd>
            </div>
          ) : null}
        </dl>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}
