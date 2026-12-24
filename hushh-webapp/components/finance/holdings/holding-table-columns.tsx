"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { cn } from "@/lib/utils";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { MoreHorizontal } from "@/components/icons";
import { toHoldingViewModel, type HoldingsListItem } from "./holding-view-model";
import { HoldingGainLoss } from "./holding-gain-loss";

const money = (value: number | null, currency?: string) => value === null ? "—" : formatSavedPortfolioMoney(value, currency);
const numeric = "block whitespace-nowrap text-right text-sm tabular-nums";

function formatBasisBadge(priceBasis?: "live" | "statement", statementDateLabel?: string | null): string | null {
  if (priceBasis === "live") return "Live";
  if (priceBasis === "statement") {
    return statementDateLabel ? `Statement · ${statementDateLabel}` : "Statement";
  }
  return null;
}

/** Table and detail share live prices when available and label statement fallbacks clearly. */
export function holdingTableColumns(
  total: number | null,
  onEntries?: (id: string) => void,
  statementDateLabel?: string | null,
): ColumnDef<HoldingsListItem>[] {
  const columns: ColumnDef<HoldingsListItem>[] = [
    {
      accessorKey: "symbol", header: "Holding",
      cell: ({ row }) => {
        const holding = row.original;
        return <div className={cn("flex w-40 min-w-0 items-center gap-2", holding.pending_delete && "opacity-60")}>
          <SymbolAvatar symbol={holding.symbol} name={holding.name} isCash={holding.is_cash_equivalent} size="sm" loading="eager" />
          <div className="min-w-0">
            <span className={cn("block truncate font-semibold", holding.pending_delete && "line-through")}>{holding.symbol}</span>
            <span title={holding.name} className="block truncate text-xs text-muted-foreground">{holding.name || "Unnamed security"}</span>
            {holding.entries && holding.entries.length > 1 ? <span className="block text-xs text-muted-foreground">{holding.entries.length} entries</span> : null}
            {holding.is_cash_equivalent ? <span className="text-xs text-emerald-600 dark:text-emerald-400">Cash</span> : null}
            {holding.pending_delete ? <span className="text-xs text-rose-600 dark:text-rose-400">Pending delete</span> : null}
          </div>
        </div>;
      },
    },
    {
      id: "shares",
      accessorFn: (row) => toHoldingViewModel(row, total).shares,
      header: () => <span className={numeric}>Shares</span>,
      cell: ({ row }) => {
        const vm = toHoldingViewModel(row.original, total);
        return <span className={numeric}>{vm.isCash && vm.shares === 0 ? "—" : vm.shares.toLocaleString("en-US", { maximumFractionDigits: 4 })}</span>;
      },
    },
    { accessorKey: "price", header: () => <span className={numeric}>Price</span>, cell: ({ row }) => {
      const vm = toHoldingViewModel(row.original, total);
      const basisLabel = !vm.isCash ? formatBasisBadge(vm.priceBasis, statementDateLabel) : null;
      return (
        <span className={numeric}>
          <span className="block">
            {vm.isCash && (vm.currentPrice === null || vm.currentPrice === 0) ? "—" : money(vm.currentPrice, row.original.currency || row.original.iso_currency_code)}
          </span>
          {basisLabel ? (
            <span
              data-testid={`holding-price-basis-${vm.symbol}`}
              className={cn(
                "block text-[10px] font-medium leading-3",
                vm.priceBasis === "live"
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-muted-foreground",
              )}
            >
              {basisLabel}
            </span>
          ) : null}
        </span>
      );
    } },
    { accessorKey: "market_value", header: () => <span className={numeric}>Market value</span>, cell: ({ row }) =>
      <span className={cn(numeric, "font-semibold")}>{money(toHoldingViewModel(row.original, total).marketValue, row.original.currency || row.original.iso_currency_code)}</span> },
    {
      id: "weight",
      accessorFn: (row) => toHoldingViewModel(row, total).portfolioWeightPct ?? -1,
      header: () => <span className={numeric}>Weight</span>,
      cell: ({ row }) => {
        const weight = toHoldingViewModel(row.original, total).portfolioWeightPct;
        return <span className={cn(numeric, "text-muted-foreground")}>{weight === null ? "—" : `${weight.toFixed(1)}%`}</span>;
      },
    },
    {
      id: "gain_loss",
      accessorFn: (row) => toHoldingViewModel(row, total).gainLossValue ?? Number.NEGATIVE_INFINITY,
      header: () => <span className={numeric}>Gain / loss</span>,
      cell: ({ row }) => (
        <HoldingGainLoss className={numeric} holding={toHoldingViewModel(row.original, total)} showPercentage />
      ),
    },
  ];
  if (onEntries) columns.push({ id: "entries", header: "Entries", cell: ({ row }) =>
    <ShellActionSurface variant="icon" className="size-11 border-transparent bg-transparent shadow-none"
      aria-label={`Manage entries for ${row.original.symbol || "holding"}`} aria-haspopup="dialog" onClick={event => {
      event.stopPropagation(); onEntries(row.original.client_id);
    }}><MoreHorizontal className="size-4" aria-hidden="true" /></ShellActionSurface> });
  return columns;
}
