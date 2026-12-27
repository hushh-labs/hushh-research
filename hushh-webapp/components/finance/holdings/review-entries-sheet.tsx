"use client";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { formatReviewMoney } from "@/lib/finance/import/review-currency";
import { HoldingEntryList } from "./holding-entry-list";
import type { HoldingMobileCardViewModel } from "./holding-mobile-card";

import { useMarketCurrency } from "@/lib/finance/use-market-currency";
/**
 * The entries of one position while a statement import is being reviewed: each
 * entry's shares, value, cost basis and acquisition date, with Edit, Remove and
 * Add entry. Edits and removals are staged by the review screen and nothing is
 * saved from here.
 */
export function ReviewEntriesSheet({
  open,
  position,
  entries,
  onOpenChange,
  onEditEntry,
  onToggleDeleteEntry,
  onAddEntry,
}: {
  open: boolean;
  position: HoldingMobileCardViewModel | null;
  entries: HoldingMobileCardViewModel[];
  onOpenChange: (open: boolean) => void;
  onEditEntry: (id: string) => void;
  onToggleDeleteEntry: (id: string) => void;
  onAddEntry: () => void;
}) {
  useMarketCurrency();
  const activeEntries = entries.filter((entry) => !entry.pendingDelete);
  const pendingRemovalCount = entries.length - activeEntries.length;
  const shares = position?.shares.toLocaleString("en-US", { maximumFractionDigits: 4 }) ?? "0";
  const summary =
    position?.isCash
      ? pendingRemovalCount > 0 && activeEntries.length === 0
        ? `${pendingRemovalCount} cash ${pendingRemovalCount === 1 ? "entry" : "entries"} marked for removal`
        : `${entries.length} cash ${entries.length === 1 ? "entry" : "entries"}`
      : pendingRemovalCount > 0 && activeEntries.length === 0
        ? `${pendingRemovalCount} ${pendingRemovalCount === 1 ? "entry" : "entries"} marked for removal · Restore to keep`
        : pendingRemovalCount > 0
          ? `${shares} ${position?.shares === 1 ? "share" : "shares"} across ${activeEntries.length} active (${pendingRemovalCount} marked for removal)`
          : `${shares} ${position?.shares === 1 ? "share" : "shares"} across ${entries.length} ${entries.length === 1 ? "entry" : "entries"}`;
  return (
    <AdaptiveDetailSurface open={open} onOpenChange={onOpenChange}
      title="Manage entries" description={position ? `${position.name} · ${position.symbol}` : "Holding"}
      leading={position ? <SymbolAvatar symbol={position.symbol} name={position.name} isCash={position.isCash}
        logo={position.showCompanyLogo} loading="eager" size="lg" /> : undefined}
      surfaceClassName={financeStyles.detail}
      bodyClassName="px-0 pb-6"
      mobilePresentation="sheet" showMobileCloseButton
      desktopMaxWidthClassName="sm:!max-w-[560px]"
      footer={<div className="flex w-full items-center justify-between gap-3">
        <p className="ui-text-helper-text text-muted-foreground">
          Changes stay staged until you save holdings.
        </p>
        <ShellActionSurface variant="pill" className="min-h-11 shrink-0" onClick={() => onOpenChange(false)}>Done</ShellActionSurface>
      </div>}>
      <div className="contents" data-one-type-scale="16-14-12">
      <div className="px-5 pb-2">
        <p className={financeStyles.value}>{position ? formatReviewMoney(position.marketValue, position.currency) : "—"}</p>
        <p className="ui-text-row-description mt-1 text-muted-foreground">{summary}</p>
      </div>
      <HoldingEntryList entries={entries} editable formatAmount={formatReviewMoney} onEdit={onEditEntry} onToggleDelete={onToggleDeleteEntry} onAdd={onAddEntry} />
      </div>
    </AdaptiveDetailSurface>
  );
}
