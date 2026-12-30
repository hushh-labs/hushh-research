"use client";

import { useMemo, useState } from "react";
import { MoreHorizontal, Search, Trash2 } from "@/components/icons";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { SettingsGroup } from "@/components/app-ui/settings-ui";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { toStockAnalysisDecisionLabel } from "@/lib/copy/investor-language";
import { getTickerUniverseSnapshot } from "@/lib/finance/ticker-universe-cache";
import type { AnalysisHistoryEntry } from "@/lib/services/finance-history-service";
import { cn } from "@/lib/utils";
import styles from "@/components/finance/shared/finance-workspace.module.css";

const KNOWN_COMPANY_NAMES: Record<string, string> = {
  AAPL: "Apple Inc.",
  AMZN: "Amazon.com, Inc.",
  GOOG: "Alphabet Inc.",
  GOOGL: "Alphabet Inc.",
  KO: "The Coca-Cola Company",
  META: "Meta Platforms, Inc.",
  MSFT: "Microsoft Corporation",
  NVDA: "NVIDIA Corporation",
  QQQ: "Invesco QQQ Trust",
  SCHD: "Schwab U.S. Dividend Equity ETF",
  SPY: "SPDR S&P 500 ETF Trust",
  TSLA: "Tesla, Inc.",
  VOO: "Vanguard S&P 500 ETF",
};

function resolveHistoryCompanyName(entry: AnalysisHistoryRow): string | null {
  const explicit = String(entry.companyName || "").trim();
  if (explicit && explicit.toUpperCase() !== entry.ticker.trim().toUpperCase()) return explicit;
  const raw = entry.raw_card as Record<string, unknown> | undefined;
  const fromRaw = String(raw?.company_name || raw?.companyName || "").trim();
  if (fromRaw && fromRaw.toUpperCase() !== entry.ticker.trim().toUpperCase()) return fromRaw;
  const sym = entry.ticker.trim().toUpperCase();
  if (KNOWN_COMPANY_NAMES[sym]) return KNOWN_COMPANY_NAMES[sym];
  const snapshot = getTickerUniverseSnapshot();
  const match = snapshot?.find((item) => String(item.ticker || "").trim().toUpperCase() === sym);
  const fromUniverse = String(match?.title || "").trim();
  if (fromUniverse && fromUniverse.toLowerCase() !== "new holding") return fromUniverse;
  return null;
}

function decisionPillClass(label: string): string {
  const lower = label.trim().toLowerCase();
  if (lower === "buy") {
    return "border-emerald-500/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300";
  }
  if (lower === "sell" || lower === "reduce") {
    return "border-rose-500/30 bg-rose-500/15 text-rose-700 dark:text-rose-300";
  }
  if (lower === "hold" || lower === "watch") {
    return "border-amber-500/30 bg-amber-500/15 text-amber-800 dark:text-amber-300";
  }
  return "border-border/70 bg-muted/60 text-muted-foreground";
}

export type AnalysisHistoryRow = AnalysisHistoryEntry & {
  companyName?: string;
  searchText?: string;
};

type HistoryActions = {
  onOpen: (entry: AnalysisHistoryEntry) => void;
  onDelete: (entry: AnalysisHistoryEntry) => void;
};

function HistoryEntryRow({ entry, ...actions }: { entry: AnalysisHistoryRow } & HistoryActions) {
  const raw = entry.raw_card as Record<string, unknown> | undefined;
  const owns = typeof raw?.owns_position === "boolean" ? raw.owns_position : typeof raw?.is_position_owned === "boolean" ? raw.is_position_owned : null;
  const decision = toStockAnalysisDecisionLabel(entry.decision, owns, raw?.degraded_agents);
  const companyName = resolveHistoryCompanyName(entry);
  const time = Date.parse(entry.timestamp);
  const date = Number.isFinite(time) ? new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "Date unavailable";
  const confidence = Number.isFinite(entry.confidence) ? `${Math.round(entry.confidence > 1 ? entry.confidence : entry.confidence * 100)}% confidence (research agreement)` : "Agreement unavailable";
  return <div className={styles.historyRow}>
    <button type="button" className={cn(styles.historyPrimary, "flex-row items-center gap-3")} onClick={() => actions.onOpen(entry)} aria-label={`Open ${entry.ticker} analysis`}>
      <SymbolAvatar symbol={entry.ticker} name={companyName || entry.ticker} size="md" loading="eager" />
      <span className="min-w-0 flex-1 space-y-0.5 text-left">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 break-words text-sm font-semibold text-foreground">{entry.ticker}</span>
          <span
            data-testid={`history-decision-badge-${entry.ticker}`}
            className={cn(
              "inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-bold tracking-wide",
              decisionPillClass(decision.label),
            )}
          >
            {decision.label}
          </span>
          {raw?.analysis_degraded ? <span className="text-xs text-muted-foreground">{" · Limited analysis"}</span> : null}
        </span>
        {companyName ? <span className={cn("block min-w-0 break-words", styles.description)}>{companyName}</span> : null}
        <span className={cn("block", styles.description)}><span className="inline-block whitespace-nowrap">{date}</span>{decision.recommendationUnavailable ? null : " · " + confidence}</span>
      </span>
    </button>
    <DropdownMenu><DropdownMenuTrigger asChild><ShellActionSurface variant="icon" aria-label={`Actions for ${entry.ticker}`}><MoreHorizontal className="h-4 w-4" /></ShellActionSurface></DropdownMenuTrigger>
      <DropdownMenuContent data-one-type-scale="16-14-12" align="end" className={styles.detail}>
        <DropdownMenuItem onSelect={() => actions.onDelete(entry)}><Trash2 className="mr-2 h-4 w-4" />Delete this analysis</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

export function AnalysisHistoryList({ entries, ...actions }: { entries: AnalysisHistoryRow[] } & HistoryActions) {
  const [query, setQuery] = useState("");
  const [decision, setDecision] = useState("all");
  const filtered = useMemo(() => entries.filter(entry => {
    const resolvedCompany = resolveHistoryCompanyName(entry) || "";
    const matchesQuery = `${entry.ticker} ${resolvedCompany} ${entry.searchText || ""}`.toLowerCase().includes(query.trim().toLowerCase());
    if (!matchesQuery) return false;
    if (decision === "all") return true;
    const label = toStockAnalysisDecisionLabel(entry.decision, null, entry.raw_card?.degraded_agents).label.toLowerCase();
    if (decision === "sell") return label === "sell" || label === "reduce";
    return label === decision;
  }), [entries, query, decision]);
  const list = useLongList(filtered.length, `${query.trim().toLowerCase()}:${decision}`);
  return <div className={`${styles.detail} space-y-4 pt-2`} data-no-route-swipe data-testid="analysis-history-list">
    <div className={styles.toolbar}><div className="relative w-full min-w-0"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
      <Input type="search" aria-label="Search saved analyses" placeholder="Search ticker or company" className="pl-10" value={query} onChange={event => setQuery(event.target.value)} /></div></div>
    <Select value={decision} onValueChange={setDecision}><SelectTrigger aria-label="Saved decision" className="w-full whitespace-normal data-[size=default]:h-auto *:data-[slot=select-value]:line-clamp-none"><SelectValue /></SelectTrigger><SelectContent data-one-type-scale="16-14-12">
      {([['all', 'All decisions'], ['buy', 'Buy'], ['hold', 'Hold'], ['sell', 'Sell'], ['review', 'Review']] as const).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
    </SelectContent></Select>
    <SettingsGroup embedded>{filtered.slice(0, list.count).map(entry => <div key={entry.ticker} className="[contain-intrinsic-size:auto_4.5rem] [content-visibility:auto]"><HistoryEntryRow entry={entry} {...actions} /></div>)}
      {!filtered.length ? <p className="p-5 text-sm text-muted-foreground">No saved analyses match these filters.</p> : null}</SettingsGroup>
    <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
    <p className={styles.description}>{filtered.length} {filtered.length === 1 ? "company" : "companies"}</p>
  </div>;
}
