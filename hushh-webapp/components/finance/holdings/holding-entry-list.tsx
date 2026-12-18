"use client";

import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { HoldingGainLoss } from "./holding-gain-loss";
import type { HoldingMobileCardViewModel } from "./holding-mobile-card";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function sortEntriesFifo(entries: HoldingMobileCardViewModel[]): HoldingMobileCardViewModel[] {
  return [...entries].sort((left, right) => {
    const leftDate = left.acquisitionDate && ISO_DATE_RE.test(left.acquisitionDate) ? left.acquisitionDate : null;
    const rightDate = right.acquisitionDate && ISO_DATE_RE.test(right.acquisitionDate) ? right.acquisitionDate : null;
    if (leftDate && rightDate && leftDate !== rightDate) return leftDate.localeCompare(rightDate);
    if (leftDate && !rightDate) return -1;
    if (!leftDate && rightDate) return 1;
    return 0;
  });
}

export function HoldingEntryList({ entries, editable, onEdit, onToggleDelete, onAdd, compact = false, formatAmount = formatSavedPortfolioMoney }: {
  entries: HoldingMobileCardViewModel[];
  editable: boolean;
  onEdit?: (id: string) => void;
  onToggleDelete?: (id: string) => void;
  onAdd?: () => void;
  compact?: boolean;
  formatAmount?: (value: number, currency?: string) => string;
}) {
  const orderedEntries = sortEntriesFifo(entries);
  return <section aria-label="Your entries" className="px-5 pb-8">
    <div className="flex min-h-11 items-center justify-between gap-3">
      <h3 className="text-sm font-medium">Your entries <span className="text-muted-foreground">({orderedEntries.length})</span></h3>
      {editable && onAdd ? <ShellActionSurface variant="pill" className="h-11 text-sm sm:text-sm" onClick={onAdd}>Add entry</ShellActionSurface> : null}
    </div>
    <ul className="divide-y divide-border">
      {orderedEntries.map((entry, index) => {
        const needsCostBasis = !entry.isCash && !entry.pendingDelete && entry.costBasis == null
          && entry.gainLossValue == null && entry.gainLossPct == null;
        return <li key={entry.id} className="py-3" data-pending-delete={entry.pendingDelete || undefined}>
          <div className="space-y-2">
            <div className="min-w-0 space-y-1 text-sm">
              <p className="font-medium">Entry {index + 1}{entry.pendingDelete ? " · Pending removal" : ""}</p>
              <p className="text-muted-foreground">{entry.shares.toLocaleString("en-US", { maximumFractionDigits: 4 })} shares · {entry.marketValue === null ? "Value unavailable" : `${formatAmount(entry.marketValue, entry.currency)} value`}</p>
              {!compact ? <>
                <p className="text-muted-foreground">
                  {entry.costBasis == null ? "Cost basis missing" : `Cost basis ${formatAmount(entry.costBasis, entry.currency)}`}
                  {entry.acquisitionDate && ISO_DATE_RE.test(entry.acquisitionDate)
                    ? <> <span aria-hidden="true">·</span> <span>Acquired {entry.acquisitionDate}</span></> : null}
                </p>
                {!entry.isCash && (entry.gainLossValue !== null || entry.gainLossPct !== null) ? (
                  <p className="text-muted-foreground tabular-nums">
                    Gain / loss · <HoldingGainLoss holding={entry} formatAmount={formatAmount} showPercentage className="font-medium" />
                  </p>
                ) : null}
              </> : null}
            </div>
            {editable ? <div className="flex flex-wrap items-center gap-2">
              {onEdit ? <ShellActionSurface variant="pill" className="h-11 text-sm sm:text-sm" disabled={entry.pendingDelete}
                aria-label={needsCostBasis ? `Add cost basis for entry ${index + 1}` : `Edit entry ${index + 1}`}
                onClick={() => onEdit(entry.id)}>{needsCostBasis ? "Add cost basis" : "Edit"}</ShellActionSurface> : null}
              {onToggleDelete ? <ShellActionSurface variant="pill" className="h-11 text-sm sm:text-sm"
                aria-label={`${entry.pendingDelete ? "Restore" : "Remove"} entry ${index + 1}`}
                onClick={() => onToggleDelete(entry.id)}>{entry.pendingDelete ? "Restore" : "Remove"}</ShellActionSurface> : null}
            </div> : null}
          </div>
        </li>;
      })}
    </ul>
  </section>;
}
