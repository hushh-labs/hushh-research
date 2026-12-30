"use client";

import { useMemo } from "react";
import { extractionPreviewRows, formatImportNumber, type ImportExtractionProgress } from "@/lib/finance/import/extraction-progress";
import type { PortfolioImportExtractionRow } from "@/lib/streaming/finance-stream-types";
import type { ColumnDef } from "@tanstack/react-table";
import { Building2, PieChart, Wallet } from "@/components/icons";
import { DataTable } from "@/components/app-ui/data-table";
import { Accordion } from "@/components/ui/accordion";
import { PortfolioReviewSummary } from "@/components/finance/cards/portfolio-review-summary";
import { PortfolioReviewSection, PortfolioReviewHoldingsPanel } from "./portfolio-review-layout";
import { classifyHoldingAssetLabel } from "@/lib/finance/asset-classification";
import type { LiveHoldingPreview } from "@/lib/finance/import/live-holdings-preview";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import { cn } from "@/lib/utils";

function Bar({ className }: { className?: string }) {
  return <span aria-hidden="true" className={cn("block h-3 rounded bg-muted motion-safe:animate-pulse", className)} />;
}

type PreviewRow = { id: string; holding?: PortfolioImportExtractionRow; currency?: string | null };
const number = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value)
  ? value.toLocaleString("en-US", { maximumFractionDigits: 4 }) : null;

function Label({ holding }: PreviewRow) {
  return <span className={cn("block min-w-0 space-y-1", holding && "motion-step-enter")}>
    {holding ? <>
      <span className="block break-words ui-text-row-label-emphasized">{holding.symbol || holding.ticker || holding.symbol_cusip || holding.cusip || holding.security_id || holding.name || holding.description}</span>
      <span className="block break-words ui-text-row-description text-muted-foreground">{holding.name || holding.description}</span>
    </> : <><Bar className="w-12" /><Bar className="h-2.5 w-24" /></>}
  </span>;
}

// Source rows remain separate, even when two entries refer to the same security.
const columns: ColumnDef<PreviewRow>[] = [
  {
    id: "entries",
    header: "Status",
    cell: ({ row }) =>
      row.original.holding ? (
        <span className="inline-flex min-h-8 items-center rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
          Read
        </span>
      ) : (
        <span className="flex min-h-8 items-center text-xs text-muted-foreground">Reading</span>
      ),
  },
  { id: "holding", header: "Holding", cell: ({ row }) => <Label {...row.original} /> },
  { id: "shares", header: "Shares @ Price", cell: ({ row }) => <span className="ui-text-row-description tabular-nums">{number(row.original.holding?.quantity) ?? <Bar className="w-14" />}<span className="block text-muted-foreground">{formatImportNumber(row.original.holding?.price, row.original.currency)}</span></span> },
  { id: "value", header: () => <span className="block text-right">Market value</span>, cell: ({ row }) => <span className="block text-right ui-text-row-label tabular-nums">{formatImportNumber(row.original.holding?.market_value, row.original.currency) ?? <Bar className="ml-auto w-16" />}</span> },
  { id: "gain", header: () => <span className="block text-right">Gain / Loss</span>, cell: ({ row }) => <span className="block text-right ui-text-row-description tabular-nums">{formatImportNumber(row.original.holding?.unrealized_gain_loss, row.original.currency) ?? <Bar className="ml-auto w-16" />}</span> },
];

function ReadOnlyFacts({ facts }: { facts: Record<string, string | number | null | undefined> }) {
  const entries = Object.entries(facts).filter(([, value]) => value != null && value !== "");
  if (!entries.length) return null;
  return <dl className="flex flex-wrap gap-3">{entries.map(([label, value]) => <div key={label} className="max-w-full flex-[1_1_8rem]">
    <dt className="ui-text-row-description text-muted-foreground">{label}</dt><dd className="ui-text-row-label break-words motion-step-enter">{value}</dd>
  </div>)}</dl>;
}

export function ImportReviewPlaceholder({ rows = [], total, extraction }: { rows?: readonly LiveHoldingPreview[]; total?: number | null; extraction?: ImportExtractionProgress | null }) {
  const sourceRows = useMemo<PortfolioImportExtractionRow[]>(() => {
    const extracted = extraction?.units ? extractionPreviewRows(extraction) : [];
    if (extracted.length > 0) return extracted;
    return rows.map((row, index) => ({ ...row, source_id: `legacy:${index}` }));
  }, [extraction, rows]);
  const facts = extraction?.facts;
  const currency = facts?.currency || facts?.statement_details?.currency;
  const account = facts?.statement_details;
  const summary = facts?.portfolio_summary;
  const liveAllocationFacts = useMemo(() => {
    if (sourceRows.length === 0) return null;
    const totals = new Map<string, number>();
    let grand = 0;
    for (const row of sourceRows) {
      const mv = typeof row.market_value === "number" && Number.isFinite(row.market_value) && row.market_value > 0
        ? row.market_value
        : 0;
      if (mv <= 0) continue;
      const bucket = classifyHoldingAssetLabel({
        symbol: row.symbol || row.ticker || undefined,
        name: row.name || row.description || undefined,
        asset_type: (row as unknown as Record<string, unknown>).asset_type as string | undefined,
      });
      totals.set(bucket, (totals.get(bucket) ?? 0) + mv);
      grand += mv;
    }
    if (grand <= 0) return null;
    const out: Record<string, string> = {};
    for (const [label, value] of Array.from(totals.entries()).sort((a, b) => b[1] - a[1])) {
      out[label] = `${((value / grand) * 100).toFixed(1)}% (${formatImportNumber(value, currency) ?? value.toFixed(0)})`;
    }
    return out;
  }, [currency, sourceRows]);

  const data: PreviewRow[] = sourceRows.map(holding => ({ id: holding.source_id, holding, currency: holding.currency || currency }));
  const remaining = sourceRows.length === 0 ? 3 : typeof total === "number" ? Math.max(0, Math.min(1, total - sourceRows.length)) : 1;
  for (let index = 0; index < remaining; index++) data.push({ id: `pending-${index}` });
  return <div aria-busy="true" className="space-y-4">
    <PortfolioReviewSummary loading holdingCount={sourceRows.length} riskBucket="" preview={extraction ? {
      totalValue: facts?.total_value ?? summary?.ending_value, cashBalance: facts?.cash_balance,
      positionsFound: extraction.foundCount, currency,
    } : undefined} />
    <Accordion type="multiple" className="w-full min-w-0 space-y-3">
      <PortfolioReviewSection pending value="account" title="Account Information" icon={<Building2 className="size-4" aria-hidden="true" />} pendingContent={<ReadOnlyFacts facts={{ Institution: account?.institution_name, Account: account?.account_name, "Account number": account?.account_number, Type: account?.account_type, "Period start": account?.statement_period_start, "Period end": account?.statement_period_end }} />} />
      <PortfolioReviewSection pending value="allocation" title="Asset Allocation" icon={<PieChart className="size-4" aria-hidden="true" />} pendingContent={liveAllocationFacts ? <ReadOnlyFacts facts={liveAllocationFacts} /> : undefined} />
      <PortfolioReviewSection pending value="income" title="Income Summary" icon={<Wallet className="size-4" aria-hidden="true" />} pendingContent={<ReadOnlyFacts facts={{ Income: formatImportNumber(summary?.income, currency), Fees: formatImportNumber(summary?.fees, currency) }} />} />
    </Accordion>
    <PortfolioReviewHoldingsPanel
      actions={
        <span data-testid="import-holdings-read-count" className="text-xs font-medium text-muted-foreground">
          {sourceRows.length > 0
            ? typeof total === "number" && total >= sourceRows.length
              ? `${sourceRows.length} of ${total} holdings read`
              : `${sourceRows.length} ${sourceRows.length === 1 ? "holding" : "holdings"} read`
            : "Reading holdings"}
        </span>
      }
    >
      <div className="flex flex-col gap-3">
        <section aria-label={sourceRows.length ? "Holdings found so far" : "Finding holdings"}>
          <p className="mb-2 text-xs text-muted-foreground">
            {sourceRows.length > 0
              ? "Holdings appear below as each section is read. You will be able to edit and confirm before saving."
              : "Reading your statement and extracting holdings"}
          </p>
          {extraction && extraction.foundCount > extraction.retainedCount ? <p className="ui-text-row-description text-muted-foreground">Showing the first {extraction.retainedCount.toLocaleString()} of {extraction.foundCount.toLocaleString()} entries found. All entries will be available when checking finishes.</p> : null}
          <DataTable columns={columns} data={data} enableSearch={false} tableClassName={financeStyles.reviewTable}
            paginate={data.length > 10} density="compact" renderMobileCard={row => (
              <article className="motion-step-enter flex flex-wrap items-start justify-between gap-2 border-b border-border py-2">
                <Label {...row} />
                <span className="ml-auto grid min-h-24 justify-items-end gap-1 whitespace-nowrap text-right">
                  <span className="ui-text-row-label tabular-nums">{formatImportNumber(row.holding?.market_value, row.currency) ?? <Bar className="w-16" />}</span>
                  <span className="ui-text-row-description tabular-nums text-muted-foreground">{number(row.holding?.quantity) ?? <Bar className="w-14" />}</span>
                  <span className="ui-text-row-description tabular-nums">{formatImportNumber(row.holding?.unrealized_gain_loss, row.currency) ?? <Bar className="w-12" />}</span><span aria-hidden="true" className="min-h-11 w-20" />
                </span>
              </article>
            )} />
        </section>
      </div>
    </PortfolioReviewHoldingsPanel>
  </div>;
}
