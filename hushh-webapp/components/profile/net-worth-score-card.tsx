"use client";

import { Button } from "@/components/ui/button";
import { ChevronRightIcon } from "@/components/icons";
import type { NwsReport } from "@/lib/finance/plaid-vault/nws-score";

export type NwsCardAction = { label: string; run: () => void };

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

export function netWorthScoreDisplay(report: NwsReport | null) {
  const asOf = report?.asOfTimestamp;
  return {
    amount: report?.netWorth == null ? "—" : dollars.format(report.netWorth),
    updated: asOf && Number.isFinite(Date.parse(asOf)) ? date.format(new Date(asOf)) : null,
  };
}

export function NetWorthScoreCard({
  report, status, primary, secondary, onOpen, detail = false,
}: {
  report: NwsReport | null;
  status: string | null;
  primary?: NwsCardAction;
  secondary?: NwsCardAction;
  onOpen?: () => void;
  detail?: boolean;
}) {
  const display = netWorthScoreDisplay(report);
  return (
    <section aria-label="Net Worth Score" className="min-h-[124px] min-w-0 rounded-[var(--app-radius-lg)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-[18px] text-foreground [font-family:var(--font-app-body)]">
      {!detail && <h2 className="text-one-heading font-semibold">
        {onOpen ? <button type="button" onClick={onOpen}
          className="flex min-h-11 w-full items-center justify-between gap-2 text-start">
          Net Worth Score <ChevronRightIcon className="size-4 shrink-0 rtl:rotate-180" aria-hidden />
        </button> : "Net Worth Score"}
      </h2>}
      <p className="mt-1 text-[28px] font-semibold leading-tight tabular-nums [overflow-wrap:anywhere]">
        {display.amount}
      </p>
      {detail && display.updated &&
        <p className="mt-1 text-xs text-muted-foreground">Last updated <time dateTime={report?.asOfTimestamp}>{display.updated}</time></p>}
      {detail && report?.netWorth == null && !status && (
        <p className="mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">
          Connect a bank or brokerage account via Plaid to calculate your verified Net Worth Score across liquid cash, investments, and liabilities.
        </p>
      )}
      {status && <p className="mt-2 text-sm text-muted-foreground" aria-live="polite">{status}</p>}
      {primary || secondary ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {primary ? <Button type="button" size="standard" className="rounded-[9px]" onClick={primary.run}>{primary.label}</Button> : null}
          {secondary ? <Button type="button" size="standard" className="rounded-[9px]" variant="secondary" onClick={secondary.run}>{secondary.label}</Button> : null}
        </div>
      ) : null}
    </section>
  );
}
