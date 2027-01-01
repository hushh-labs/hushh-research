"use client";

import type { ComponentType, ReactNode } from "react";

import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { Clock, CreditCard, FileText, Home, Landmark, Phone, Receipt, Wifi, Zap } from "@/components/icons";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { cn } from "@/lib/utils";
import mailStyles from "../mail-workspace.module.css";
import type { ReceiptSnapshot } from "@/lib/mail/receipt-snapshot";
import { ReceiptBanner } from "./receipt-banner";
import { ReceiptEvents } from "./receipts-activity";
import styles from "./receipts.module.css";

export type ReceiptsView = "all" | "recurring" | "history";

const ICONS: Record<string, { Icon: ComponentType<{ className?: string; weight?: "regular" | "duotone" }>; tone: string }> = {
  electricity: { Icon: Zap, tone: "bg-amber-500/12 text-amber-700 dark:text-amber-300" },
  rent: { Icon: Home, tone: "bg-indigo-500/12 text-indigo-700 dark:text-indigo-300" },
  wifi: { Icon: Wifi, tone: "bg-blue-500/12 text-blue-700 dark:text-blue-300" },
  tv: { Icon: CreditCard, tone: "bg-purple-500/12 text-purple-700 dark:text-purple-300" },
  deposit: { Icon: Landmark, tone: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300" },
  recharge: { Icon: Phone, tone: "bg-sky-500/12 text-sky-700 dark:text-sky-300" },
  bill: { Icon: FileText, tone: "bg-slate-500/12 text-slate-700 dark:text-slate-300" },
};

export const BILL_ICON_CHOICES: Array<{ value: string; label: string }> = [
  { value: "electricity", label: "Electricity" },
  { value: "rent", label: "Rent" },
  { value: "wifi", label: "Wi-Fi or internet" },
  { value: "tv", label: "TV or streaming" },
  { value: "recharge", label: "Mobile recharge" },
  { value: "deposit", label: "Savings deposit" },
  { value: "bill", label: "Other bill" },
];

export function BillIcon({ icon, className }: { icon: string; className?: string }) {
  const { Icon, tone } = ICONS[icon] ?? { Icon: Receipt, tone: ICONS.bill!.tone };
  return (
    <span aria-hidden="true" className={cn("inline-flex size-9 shrink-0 items-center justify-center rounded-[10px]", tone, className)} data-slot="bill-icon">
      <Icon className="size-[18px]" weight="regular" />
    </span>
  );
}

export function ReceiptsHeader({
  snapshot = null, view, onViewChange, trailingLabel, onTrailing, headingId, dockTabsInTopBar = true, children,
}: {
  view: ReceiptsView;
  onViewChange: (view: ReceiptsView) => void;
  snapshot?: ReceiptSnapshot | null;
  trailingLabel: string;
  onTrailing: () => void;
  headingId: string;
  /** Dock the Receipts view tabs in `AppTopShell` when no outer workspace tab bar owns the slot. */
  dockTabsInTopBar?: boolean;
  children?: ReactNode;
}) {
  const tabs = (
    <SegmentedTabs
      variant={dockTabsInTopBar ? "filter" : "subordinate"}
      className={dockTabsInTopBar ? styles.dockedTabs : styles.viewTabs}
      value={view}
      onValueChange={(next) => onViewChange(next as typeof view)}
      ariaLabel="Receipts view"
      options={[
        { value: "all", label: "All receipts" },
        { value: "recurring", label: "Recurring" },
        { value: "history", label: "History" },
      ]}
    />
  );

  return (
    <div
      className="space-y-3"
      data-testid="receipts-header"
      data-top-extension-tight={dockTabsInTopBar ? "true" : undefined}
    >
      <ReceiptBanner key={snapshot?.account_binding} snapshot={snapshot} />
      <div className={dockTabsInTopBar ? "flex items-center justify-between gap-3" : styles.viewBar}>
        <h2 id={headingId} className={dockTabsInTopBar ? cn(styles.pageTitle, "text-foreground") : "sr-only"}>
          Receipts
        </h2>
        {dockTabsInTopBar ? null : tabs}
        {dockTabsInTopBar || view === "history" ? (
          <button
            type="button"
            onClick={onTrailing}
            className={cn(
              mailStyles.utilityAction,
              "inline-flex min-h-11 items-center gap-1.5 rounded-full px-1 text-[12px] font-medium text-[color:var(--app-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]",
              !dockTabsInTopBar && styles.viewActivity,
            )}
          >
            <Clock aria-hidden="true" className="size-[18px]" />
            <span>{trailingLabel}</span>
          </button>
        ) : null}
      </div>
      {dockTabsInTopBar ? (
        <TopBarRouteExtension width="agent" className="pb-0">
          <div data-top-chrome-collapse-consumer="">
            {tabs}
          </div>
        </TopBarRouteExtension>
      ) : null}
      {view === "history" ? <ReceiptEvents mode="history" /> : null}
      {children}
    </div>
  );
}
