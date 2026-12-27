"use client";

import { memo } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "@/components/app-ui/data-table";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { MoreHorizontal } from "@/components/icons";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import type { Holding } from "@/components/finance/types/portfolio";
import type { HoldingPosition } from "@/lib/finance/holding-positions";
import { isCashEquivalentHolding } from "@/lib/finance/holding-validation";
import { formatReviewMoney } from "@/lib/finance/import/review-currency";
import { useMarketCurrency } from "@/lib/finance/use-market-currency";
import { cn } from "@/lib/utils";
import { HoldingGainLoss } from "./holding-gain-loss";
import { holdingHasCompanyLogo, toHoldingViewModel, type HoldingsListItem } from "./holding-view-model";

type ReviewPosition = HoldingPosition<HoldingsListItem>;

function positionSide(holding: Holding): "long" | "short" | "liability" {
  if (holding.position_side === "long" || holding.position_side === "short" || holding.position_side === "liability") {
    return holding.position_side;
  }
  if (holding.is_liability_position) return "liability";
  if (holding.is_short_position) return "short";
  if (isCashEquivalentHolding(holding) && holding.market_value < 0) return "liability";
  return holding.quantity < 0 || holding.market_value < 0 ? "short" : "long";
}

export const PortfolioReviewHoldingsTable = memo(function PortfolioReviewHoldingsTable({
  positions,
  totalValue,
  onManageEntries,
}: {
  positions: ReviewPosition[];
  totalValue: number;
  onManageEntries: (positionId: string) => void;
}) {
  useMarketCurrency();

  const columns: ColumnDef<ReviewPosition>[] = [
    {
      accessorKey: "symbol",
      header: "Holdings",
      cell: ({ row: { original: position } }) => {
        const side = positionSide(position);
        return (
          <div className="flex min-w-0 items-center gap-1 sm:gap-2">
            <SymbolAvatar symbol={position.symbol} name={position.name} isCash={isCashEquivalentHolding(position)}
              logo={position.showCompanyLogo ?? holdingHasCompanyLogo(position)} size="sm" />
            <div className="min-w-0">
              <p title={position.symbol} className={cn("font-semibold truncate", position.pending_delete && "line-through")}>{position.symbol}</p>
              <p title={position.name} className="line-clamp-2 break-words text-muted-foreground">
                {position.name || "Unnamed security"}{side === "long" ? "" : " · " + side}
              </p>
              {position.entries.length > 1 ? (
                <p className="text-muted-foreground">{position.entries.length} entries</p>
              ) : null}
              {position.pending_delete ? <p className="text-rose-600 dark:text-rose-400">Pending removal</p> : null}
            </div>
          </div>
        );
      },
    },
    {
      id: "position",
      header: () => <span className="block text-right">Share Price</span>,
      cell: ({ row: { original: position } }) => {
        const isCash = isCashEquivalentHolding(position);
        const quantity = Math.abs(position.quantity);
        if (isCash) {
          return <p className="text-right text-muted-foreground tabular-nums">—</p>;
        }
        const priceMissing =
          Boolean(position.price_unavailable) ||
          !Number.isFinite(position.price) ||
          position.price <= 0;
        return (
          <div className="text-right tabular-nums">
            <p>{priceMissing ? "—" : formatReviewMoney(position.price, position.currency || position.iso_currency_code)}</p>
            <p className="text-muted-foreground">
              {quantity.toLocaleString(undefined, { maximumFractionDigits: 4 })} {quantity === 1 ? "share" : "shares"}
            </p>
          </div>
        );
      },
    },
    {
      accessorKey: "market_value",
      header: () => <span className="block text-right">Market Value</span>,
      cell: ({ row: { original: position } }) => (
        <span className="block text-right font-semibold tabular-nums">{formatReviewMoney(position.market_value_unavailable ? null : position.market_value, position.currency || position.iso_currency_code)}</span>
      ),
    },
    {
      id: "unrealized_gain_loss",
      accessorFn: (position) => {
        if (isCashEquivalentHolding(position)) return undefined;
        return typeof position.unrealized_gain_loss === "number" &&
          Number.isFinite(position.unrealized_gain_loss)
          ? position.unrealized_gain_loss
          : undefined;
      },
      sortUndefined: "last",
      header: () => <span className="inline-block text-right">Gain / Loss</span>,
      cell: ({ row: { original: position } }) => (
        <div className="flex items-center justify-end">
          <HoldingGainLoss holding={toHoldingViewModel(position, totalValue)} formatAmount={formatReviewMoney} className="min-w-0 font-semibold tabular-nums" />
        </div>
      ),
    },
    {
      id: "actions",
      enableSorting: false,
      header: () => <span className="sr-only">Actions</span>,
      cell: ({ row: { original: position } }) => (
        <div className="flex justify-end">
          <ShellActionSurface
            variant="icon"
            className="size-10 border-transparent bg-transparent shadow-none hover:bg-transparent"
            contentClassName="size-8 rounded-full border border-border/70 bg-muted/70 text-foreground group-hover/shell-action:bg-muted"
            aria-label={"Manage entries for " + (position.symbol || "holding")}
            aria-haspopup="dialog"
            onClick={() => onManageEntries(position.client_id)}
          >
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </ShellActionSurface>
        </div>
      ),
    },
  ];

  const sortedPositions = [...positions].sort((left, right) => {
    const leftVal = Number.isFinite(left.market_value) ? left.market_value : -Infinity;
    const rightVal = Number.isFinite(right.market_value) ? right.market_value : -Infinity;
    if (rightVal !== leftVal) return rightVal - leftVal;
    return String(left.symbol || left.name || "").localeCompare(
      String(right.symbol || right.name || ""),
      undefined,
      { sensitivity: "base", numeric: true },
    );
  });

  return (
    <section aria-label="Holdings results">
      <DataTable
        columns={columns}
        tableClassName={financeStyles.reviewTable}
        data={sortedPositions}
        globalSearchKeys={["symbol", "name"]}
        searchPlaceholder="Search holdings"
        paginate={false}
        density="compact"
      />
    </section>
  );
});
