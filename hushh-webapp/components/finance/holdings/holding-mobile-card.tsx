"use client";

import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { cn } from "@/lib/utils";

function formatShares(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function formatSignedPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "N/A";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}%`;
}

function formatSignedCurrency(value: number | null, currency?: string): string {
  if (value === null || !Number.isFinite(value)) return "N/A";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${formatSavedPortfolioMoney(Math.abs(value), currency)}`;
}

export interface HoldingMobileCardViewModel {
  id: string;
  symbol: string;
  name: string;
  currency?: string;
  marketValue: number | null;
  shares: number;
  gainLossValue: number | null;
  gainLossPct: number | null;
  averagePrice: number | null;
  currentPrice: number | null;
  costBasis?: number | null;
  acquisitionDate?: string | null;
  source?: string | null;
  quoteAsOf?: string | null;
  statementAsOf?: string | null;
  valuationKind?: "statement" | "linked";
  identifierType?: "ticker" | "cusip" | "derived";
  showCompanyLogo?: boolean;
  portfolioWeightPct: number | null;
  sector: string | null;
  isCash: boolean;
  pendingDelete: boolean;
  priceBasis?: "live" | "statement";
  statementPrice?: number | null;
  statementMarketValue?: number | null;
  statementGainLossValue?: number | null;
  statementGainLossPct?: number | null;
}

interface HoldingMobileCardProps {
  holding: HoldingMobileCardViewModel;
  onOpen: () => void;
}

export function HoldingMobileCard({
  holding,
  onOpen,
}: HoldingMobileCardProps) {
  const gainLossTone =
    holding.gainLossPct === null
      ? "text-muted-foreground"
      : holding.gainLossPct > 0
      ? "text-emerald-600 dark:text-emerald-400"
      : holding.gainLossPct < 0
      ? "text-rose-600 dark:text-rose-400"
      : "text-muted-foreground";

  const averagePriceText =
    holding.averagePrice !== null ? formatSavedPortfolioMoney(holding.averagePrice, holding.currency) : "N/A";

  return (
    <div
      className={cn(
        "rounded-xl border border-border/60 bg-background/70 px-2 py-1.5 shadow-[0_8px_24px_rgba(15,23,42,0.08)] sm:px-3 sm:py-2",
        holding.pendingDelete && "opacity-60"
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        className="min-h-0 w-full text-left outline-none transition-opacity hover:opacity-95 focus-visible:ring-2 focus-visible:ring-ring/60 rounded-lg p-0.5"
        aria-label={`Open holding details for ${holding.symbol}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-[1_1_9rem] items-center gap-2">
            <SymbolAvatar
              symbol={holding.symbol}
              name={holding.name}
              isCash={holding.isCash}
              size="sm"
              loading="eager"
              className={holding.pendingDelete ? "line-through" : undefined}
            />

            <div className="min-w-0">
              <p
                className={cn(
                  "app-card-title break-words uppercase text-foreground",
                  holding.pendingDelete && "line-through"
                )}
                title={holding.symbol || "—"}
              >
                {holding.symbol || "—"}
              </p>
              <p
                className={cn(
                  "app-body-text break-words text-muted-foreground",
                  holding.pendingDelete && "line-through"
                )}
                title={holding.name || "Unnamed security"}
              >
                {holding.name || "Unnamed security"}
              </p>
              <p
                className={cn(
                  "app-label-text mt-0.5 text-muted-foreground",
                  holding.pendingDelete && "line-through"
                )}
              >
                <span className="whitespace-nowrap">{formatShares(holding.shares)} shares</span> · <span className="whitespace-nowrap">avg {averagePriceText}</span>
              </p>
            </div>
          </div>

          <div className="ml-auto shrink-0 text-right tabular-nums">
            <p
              className={cn(
                "app-card-title text-foreground",
                holding.pendingDelete && "line-through"
              )}
            >
              {formatSavedPortfolioMoney(holding.marketValue, holding.currency)}
            </p>
            <p className={cn("app-feature-point", gainLossTone, holding.pendingDelete && "line-through")}>
              <span className="whitespace-nowrap">{formatSignedCurrency(holding.gainLossValue, holding.currency)}</span>
              {holding.gainLossPct !== null ? ` · ${formatSignedPercent(holding.gainLossPct)}` : ""}
            </p>
          </div>
        </div>
      </button>
    </div>
  );
}
