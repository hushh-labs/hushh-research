"use client";

import { useState } from "react";
import type { RecentReceiptRow } from "@/lib/profile/gmail-receipt-presentation";
import { receiptAttentionLabel, receiptStatusLabel } from "@/lib/profile/gmail-receipt-presentation";
import { ChevronRight, Loader2, Search } from "@/components/icons";
import { Input } from "@/components/ui/input";
import {
  MorphyCombobox,
  type MorphyComboboxOption,
} from "@hushh/morphy/ui/searchable-combobox";
import {
  DATE_FILTERS,
  TYPE_FILTERS,
  type DateFilter,
  type DynamicCategoryFilterOption,
  type ReceiptFilterSelection,
  type TypeFilter,
} from "@/lib/mail/receipt-filters";
import { parseReceiptDate } from "@/lib/mail/receipt-date";
import { formatMajorCompact, formatMinor } from "@/lib/mail/receipt-money";
import { type MonthSummary, receiptMoneyKind } from "@/lib/mail/receipt-month-summary";
import { cn } from "@/lib/utils";
import styles from "./receipts.module.css";
import { ReceiptMerchantLogo } from "../gmail-recent-receipts";

export function ReceiptControls({
  search, onSearch, selection, onSelection, categoryOptions = [], compact = false,
}: {
  compact?: boolean;
  search: string;
  onSearch: (value: string) => void;
  selection: ReceiptFilterSelection;
  onSelection: (next: ReceiptFilterSelection) => void;
  categoryOptions?: readonly DynamicCategoryFilterOption[];
}) {
  const filterClass =
    "h-11 min-h-11 w-full rounded-xl border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3.5 text-[12px] leading-[18px] text-foreground focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]";
  const [categoryExpanded, setCategoryExpanded] = useState(false);
  const showCategoryFilter = categoryOptions.length > 0 &&
    (!compact || categoryExpanded || (selection.category != null && selection.category !== "all"));
  const categoryComboboxOptions: readonly MorphyComboboxOption[] = [
    { value: "all", label: "All categories" },
    ...categoryOptions.map((option) => ({
      value: option.value,
      label: `${option.label} (${option.count})`,
      keywords: option.label,
    })),
  ];
  return (
    <div
      className={styles.filters}
      data-category={showCategoryFilter}
      data-testid="receipt-controls"
    >
      <div className="relative col-span-2 sm:col-span-1">
        <Search aria-hidden="true" className="pointer-events-none absolute left-4 top-1/2 size-[18px] -translate-y-1/2 text-[color:var(--app-accent)]" />
        <Input
          type="search"
          aria-label="Search receipts"
          placeholder="Search receipts"
          value={search}
          onChange={(event) => onSearch(event.target.value)}
          className="h-11 min-h-11 rounded-xl pl-11 text-[12px]"
        />
      </div>
      <MorphyCombobox
        size="sm"
        aria-label="Filter by date"
        searchPlaceholder="Search dates"
        data-testid="receipt-date-filter"
        className={filterClass}
        value={selection.date}
        onValueChange={(nextDate) =>
          onSelection({ ...selection, date: nextDate as DateFilter })
        }
        options={DATE_FILTERS}
      />
      <MorphyCombobox
        size="sm"
        aria-label="Filter by type"
        searchPlaceholder="Search types"
        data-testid="receipt-type-filter"
        className={filterClass}
        value={selection.type}
        onValueChange={(nextType) => {
          if (nextType === "show-category") setCategoryExpanded(true);
          else onSelection({ ...selection, type: nextType as TypeFilter });
        }}
        options={categoryOptions.length && !showCategoryFilter
          ? [...TYPE_FILTERS, { value: "show-category", label: "Filter by category" }]
          : TYPE_FILTERS}
      />
      {showCategoryFilter ? (
        <MorphyCombobox
          size="sm"
          aria-label="Filter by category"
          searchPlaceholder="Search categories"
          data-testid="receipt-category-filter"
          className={cn(filterClass, "col-span-2 sm:col-span-1")}
          align="end"
          value={selection.category ?? "all"}
          onValueChange={(nextCategory) => {
            if (nextCategory === "all") setCategoryExpanded(false);
            onSelection({ ...selection, category: nextCategory });
          }}
          options={categoryComboboxOptions}
        />
      ) : null}
    </div>
  );
}

function net(summary: MonthSummary): { main: string; extra: string[] } {
  if (!summary.net.length) return { main: summary.paymentCount || summary.refundCount ? "—" : "", extra: [] };
  const show = (entry: { currency: string; minor: number }) => `${entry.minor < 0 ? "−" : ""}${formatMinor(Math.abs(entry.minor), entry.currency)}`;
  const [first, ...rest] = summary.net;
  return { main: show(first!), extra: rest.map(show) };
}

export function MonthHeader({ label, summary, headingId }: { label: string; summary: MonthSummary; headingId: string }) {
  const money = net(summary);
  const caption = ["After refunds", summary.unknownAmountCount ? `${summary.unknownAmountCount} amount${summary.unknownAmountCount === 1 ? "" : "s"} unknown` : null].filter(Boolean).join(" · ");
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 px-5 py-4" data-testid="receipt-month-summary">
      <div className="min-w-0 flex-[1_1_8rem]">
        <h3 id={headingId} className={cn(styles.monthTitle, "text-foreground")}>{label}</h3>
        <p className="text-[12px] leading-[18px] text-muted-foreground">
          {summary.paymentCount} payment{summary.paymentCount === 1 ? "" : "s"}
          {summary.refundCount ? ` · ${summary.refundCount} refund${summary.refundCount === 1 ? "" : "s"}` : ""}
          {summary.unconfirmedCount ? ` · ${summary.unconfirmedCount} pending confirmation` : ""}
        </p>
      </div>
      <div className="ms-auto max-w-full text-right">
        <p className="whitespace-nowrap text-[14px] leading-[21px] font-semibold tabular-nums text-foreground">{money.main}</p>
        {money.extra.length ? <p className="text-[12px] leading-[18px] tabular-nums text-muted-foreground">{money.extra.map((value, index) => <span key={index} className="inline-block whitespace-nowrap">{index > 0 && " · "}{value}</span>)}</p> : null}
        <p className="break-words text-[12px] leading-[18px] text-muted-foreground">{caption}</p>
      </div>
    </div>
  );
}

function rowDate(value: string | null): string | null {
  if (!value) return null;
  const date = parseReceiptDate(value);
  return Number.isNaN(date.getTime()) ? null : new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short" }).format(date);
}

function rowStatus(row: RecentReceiptRow): { text: string | null; tone: "neutral" | "bad" } {
  const kind = receiptMoneyKind(row);
  const raw = receiptStatusLabel(row.status);
  const monetary = row.status === "paid" || row.status === "refunded" || row.eventTimeline[0]?.eventKind === "refund";
  const label = receiptAttentionLabel(row.attentionState, row.attentionReason, row.attentionIsPrediction) ||
    (monetary && kind === "unconfirmed" ? "Excluded from spending" :
      monetary && !row.amountConfirmed && raw ? `${raw} · Amount unconfirmed` : raw);
  return { text: label, tone: kind === "failed" || row.status === "overdue" || row.status === "suspended" ? "bad" : "neutral" };
}

export function ReceiptRowButton({
  row,
  onSelect,
  resolving = false,
  filed = false,
}: {
  row: RecentReceiptRow;
  onSelect: (row: RecentReceiptRow, trigger: HTMLButtonElement) => void;
  resolving?: boolean;
  filed?: boolean;
}) {
  const amount = formatMajorCompact(row.amount, row.currency, row.amountDecimal);
  const status = rowStatus(row);
  const kind = receiptMoneyKind(row);
  const type = row.lineItems?.[0]?.description || row.secondaryDetail || (row.category && row.category !== "Other" ? row.category : null);
  const date = rowDate(row.receiptDate);
  const third = row.archived ? "Previously saved · reconciliation needed" : row.sourceUnavailable ? "Source unavailable" : row.recurrence === "recurring" ? "Recurring payment" : null;
  const info = [third, filed ? "Filed" : null, status.text].filter(Boolean).join(" · ");
  return (
    <li className="border-t border-border/60 first:border-t-0">
      <button
        type="button"
        className="flex min-h-[72px] w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-2 py-3 text-left transition-colors duration-150 hover:bg-foreground/[0.04] active:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent-ring)]"
        data-receipt-row-id={row.id}
        data-testid="receipt-row"
        aria-busy={resolving || undefined}
        onClick={(event) => onSelect(row, event.currentTarget)}
      >
        <span className="flex min-w-0 flex-[1_1_11rem] items-center gap-3">
          <ReceiptMerchantLogo
            merchantName={row.merchantName}
            logoDomain={row.logoDomain}
            category={row.category}
            iconHint={row.iconHint}
            displayKind={row.displayKind}
          />
          <span className="min-w-0 flex-1">
            <span className="block break-words text-[14px] leading-[21px] font-semibold text-foreground [unicode-bidi:isolate]">{row.merchantName}</span>
            {date || type ? (
              <span className="block break-words text-[12px] leading-[18px] text-muted-foreground [unicode-bidi:isolate]">
                {date && <span className="whitespace-nowrap">{date}</span>}
                {date && type ? " · " : null}{type}
              </span>
            ) : null}
            {resolving ? (
              <span className="flex items-center gap-1 text-[12px] leading-[18px] text-muted-foreground" data-testid="receipt-row-resolving">
                <Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin" />
                <span className="break-words">Checking details</span>
              </span>
            ) : info ? (
              <span data-receipt-status={row.status || undefined}
                className={cn(!third && !filed && status.text === "Paid" ? "sr-only" : "block break-words text-[12px] leading-[18px]", status.tone === "bad"
                  ? "text-[color:var(--app-destructive-deep)] dark:text-[color:var(--app-destructive-bright)]"
                  : "text-muted-foreground")}>
                {info}
              </span>
            ) : null}
          </span>
        </span>
        <span className="ms-auto flex shrink-0 items-center gap-2 whitespace-nowrap">
          <span className="text-right">
            <span className={cn("block text-[12px] leading-[18px] font-bold tabular-nums", kind === "failed" || kind === "cancelled" ? "text-muted-foreground line-through" : "text-foreground")} title={amount ? undefined : "Amount not found"}>
              {kind === "refund" && amount ? `+${amount}` : amount ?? "—"}
              {!amount ? <span className="sr-only">Amount not found</span> : null}
            </span>
          </span>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        </span>
      </button>
    </li>
  );
}
