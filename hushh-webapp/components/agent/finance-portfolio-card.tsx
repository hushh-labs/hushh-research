"use client";

import dynamic from "next/dynamic";
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { PortfolioSourceDetails } from "@/components/agent/finance-portfolio-source-details";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { SurfaceCard, SurfaceCardContent, SurfaceInset } from "@/components/app-ui/surfaces";
import { BriefcaseBusiness, ChevronDown, TrendingDown, TrendingUp } from "@/components/icons";
import { PortfolioAllocationBar } from "@/components/finance/charts/portfolio-allocation-bar";
import { PortfolioHistoryChart } from "@/components/finance/charts/portfolio-history-chart";
import { PerformanceStrip } from "@/components/finance/performance/performance-strip";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { useAuth } from "@/hooks/use-auth";
import type { FinancePortfolioSection } from "@/lib/agent/finance-chat-experiences";
import type { FinanceSource } from "@/lib/finance-sharing/contract";
import type { PortfolioData } from "@/components/finance/types/portfolio";
import { getStatementSnapshots } from "@/lib/finance/brokerage/financial-sources";
import { KaiFinancialResourceService, type KaiFinancialResource } from "@/lib/finance/finance-financial-resource";
import { normalizeMarketSymbol } from "@/lib/finance/market-symbol";
import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { activePortfolioChatView, rememberPortfolioCard } from "@/lib/finance/portfolio-chat-context";
import {
  repricePortfolioWithLiveQuotes,
  usePortfolioLiveQuotesStatus,
} from "@/lib/finance/use-portfolio-live-quotes";
import { Button } from "@hushh/morphy/ui/button";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { cn } from "@/lib/utils";
import { useVault } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

const LazyFinancePortfolioReviewInline = dynamic(
  () => import("@/components/agent/finance-portfolio-review-inline").then(module => module.FinancePortfolioReviewInline),
  { ssr: false },
);

const titles: Record<FinancePortfolioSection, string> = {
  holdings: "Holdings", allocation: "Allocation", performance: "Performance", sources: "Portfolio sources",
};

const HOLDINGS_PREVIEW_COUNT = 5;
type PortfolioView = NonNullable<ReturnType<typeof activePortfolioChatView>>;

function computeHoldingGainPct(holding: PortfolioView["positions"][number]["position"], marketValue: number | null): number | null {
  if (typeof holding.unrealized_gain_loss_pct === "number" && Number.isFinite(holding.unrealized_gain_loss_pct)) {
    return holding.unrealized_gain_loss_pct;
  }
  const costBasis = typeof holding.cost_basis === "number" && Number.isFinite(holding.cost_basis) && holding.cost_basis > 0
    ? holding.cost_basis
    : null;
  if (costBasis !== null && marketValue !== null && marketValue > 0) {
    return ((marketValue - costBasis) / costBasis) * 100;
  }
  return null;
}

function HoldingsList({ positions, singleCurrency, totalValue, onFollowUpPrompt }: Pick<PortfolioView, "positions" | "singleCurrency"> & {
  totalValue?: number | null;
  onFollowUpPrompt?: (prompt: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const listId = useId();
  if (positions.length === 0) return <p className="ui-text-row-description">No holdings in this snapshot.</p>;

  const hasMore = positions.length > HOLDINGS_PREVIEW_COUNT;
  const visible = showAll ? positions : positions.slice(0, HOLDINGS_PREVIEW_COUNT);
  const countLabel = visible.length < positions.length
    ? `${visible.length} of ${positions.length} holdings`
    : positions.length === 1 ? "1 holding" : `${positions.length} holdings`;

  return (
    <div>
      <div className="flex justify-between gap-2 border-b border-border/60 pb-2 ui-text-row-description text-muted-foreground">
        <span>{countLabel}</span>
        <span>{singleCurrency ? "Market value" : "Market value by currency"}</span>
      </div>
      <ul id={listId} aria-label="Portfolio holdings" className="divide-y divide-border/60">
        {visible.map(({ position: holding, facts }) => {
          const { name, currency, market_value: value } = facts;
          const symbol = holding.symbol !== name ? holding.symbol : null;
          const ticker = normalizeMarketSymbol(holding.symbol);
          const hasPublicTicker = holding.identifier_type === "ticker" ||
            (holding.identifier_type === undefined && holding.is_sec_common_equity_ticker === true);
          const useCompanyLogo = hasPublicTicker && !holding.is_cash_equivalent &&
            ticker !== "CASH" && /^[A-Z]{1,5}(?:[.-][A-Z])?$/.test(ticker);
          const unavailable = value === null;
          const weightPct = !unavailable && totalValue && totalValue > 0 ? (value / totalValue) * 100 : null;
          const gainPct = !holding.is_cash_equivalent ? computeHoldingGainPct(holding, value) : null;
          return (
            <li key={holding.client_id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 py-2.5 sm:gap-3">
              <SymbolAvatar
                symbol={ticker}
                name={name}
                isCash={holding.is_cash_equivalent}
                logo={useCompanyLogo}
                className="size-8 rounded-xl"
              />
              <div className="min-w-0">
                <p title={name} className="break-words ui-text-row-label-emphasized text-foreground">{name}</p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {symbol ? <p title={symbol} className="break-words ui-text-row-description text-muted-foreground">{symbol}</p> : null}
                  {weightPct !== null ? (
                    <span className="text-[11px] tabular-nums text-muted-foreground">{weightPct.toFixed(1)}%</span>
                  ) : null}
                  {useCompanyLogo && onFollowUpPrompt ? (
                    <button
                      type="button"
                      aria-label={`Analyze ${ticker}`}
                      onClick={() => onFollowUpPrompt(`Run full stock analysis on ${ticker}`)}
                      className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary transition-colors hover:bg-primary/20"
                    >
                      Analyze
                    </button>
                  ) : null}
                  {!holding.is_cash_equivalent && onFollowUpPrompt ? (
                    <button
                      type="button"
                      aria-label={`Ask an Advisor about ${ticker || name}`}
                      data-testid={`holding-ask-advisor-${ticker || holding.client_id}`}
                      onClick={() =>
                        onFollowUpPrompt(
                          `Recommend a verified financial advisor to review my ${ticker || name} holding${gainPct !== null && gainPct < 0 ? ` (currently down ${Math.abs(gainPct).toFixed(1)}%)` : ""} and discuss next steps.`,
                        )
                      }
                      className={cn(
                        "rounded-full px-1.5 py-0.5 text-[10px] font-semibold transition-colors",
                        gainPct !== null && gainPct < 0
                          ? "bg-rose-500/12 text-rose-700 hover:bg-rose-500/20 dark:text-rose-300"
                          : "bg-foreground/[0.06] text-foreground/80 hover:bg-foreground/[0.12] dark:bg-white/[0.08]",
                      )}
                    >
                      Ask an Advisor
                    </button>
                  ) : null}
                </div>
              </div>
              <div className="text-right tabular-nums">
                <span className={cn(
                  "block whitespace-nowrap",
                  unavailable ? "ui-text-row-description text-muted-foreground" : "ui-text-row-label-emphasized text-foreground",
                )}>
                  {unavailable ? "Unavailable" : currency ? formatSavedPortfolioMoney(value, currency) :
                    `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value)} (currency unknown)`}
                </span>
                {gainPct !== null ? (
                  <span className={cn(
                    "inline-flex items-center justify-end gap-0.5 text-[11px] font-medium",
                    gainPct >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400",
                  )}>
                    {gainPct >= 0 ? <TrendingUp aria-hidden="true" className="size-3" /> : <TrendingDown aria-hidden="true" className="size-3" />}
                    {gainPct >= 0 ? "+" : ""}{gainPct.toFixed(1)}%
                  </span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {hasMore ? (
        <div className="border-t border-border/60 pt-2">
          <Button type="button" variant="plain" size="standard" className="w-full"
            aria-controls={listId} aria-expanded={showAll} onClick={() => setShowAll(value => !value)}>
            {showAll ? "Show fewer holdings" : `Show all ${positions.length} holdings`}
            <ChevronDown aria-hidden="true" className={cn("size-4", showAll && "rotate-180")} />
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function PortfolioConcentrationStrip({ view }: { view: PortfolioView }) {
  const totalValue = view.performance.value;
  if (!totalValue || totalValue <= 0) return null;
  const nonCash = view.positions.filter(({ position, facts }) => !position.is_cash_equivalent && (facts.market_value ?? 0) > 0);
  if (!nonCash.length) return null;
  const largest = nonCash[0]!;
  const largestWeight = ((largest.facts.market_value ?? 0) / totalValue) * 100;
  const top5Weight = (nonCash.slice(0, 5).reduce((sum, item) => sum + (item.facts.market_value ?? 0), 0) / totalValue) * 100;
  const cashShare = view.cash !== null && view.cash >= 0 ? (view.cash / totalValue) * 100 : null;
  return (
    <div className="grid grid-cols-3 gap-2" aria-label="Portfolio concentration metrics">
      <SurfaceInset className="space-y-0.5 px-2.5 py-2">
        <p className="text-[11px] text-muted-foreground">Largest</p>
        <p className="break-words text-xs font-semibold tabular-nums text-foreground">
          {largest.facts.ticker || largest.facts.name} · <span className="whitespace-nowrap">{largestWeight.toFixed(1)}%</span>
        </p>
      </SurfaceInset>
      <SurfaceInset className="space-y-0.5 px-2.5 py-2">
        <p className="text-[11px] text-muted-foreground">Top 5 stocks</p>
        <p className="text-xs font-semibold tabular-nums text-foreground">{top5Weight.toFixed(1)}%</p>
      </SurfaceInset>
      <SurfaceInset className="space-y-0.5 px-2.5 py-2">
        <p className="text-[11px] text-muted-foreground">Cash cushion</p>
        <p className="text-xs font-semibold tabular-nums text-foreground">
          {cashShare !== null ? `${cashShare.toFixed(1)}%` : "--"}
        </p>
      </SurfaceInset>
    </div>
  );
}

function PortfolioWinnersLosersStrip({ view }: { view: PortfolioView }) {
  const currency = view.currency;
  const stats = useMemo(() => {
    const rows = view.positions
      .filter(({ position }) => !position.is_cash_equivalent)
      .map(({ position, facts }) => {
        const gainPct = computeHoldingGainPct(position, facts.market_value);
        const hasCostBasisField = typeof position.cost_basis === "number" && Number.isFinite(position.cost_basis);
        const hasPositiveCostBasis = hasCostBasisField && position.cost_basis! > 0;
        const reportedGain =
          typeof position.unrealized_gain_loss === "number" && Number.isFinite(position.unrealized_gain_loss)
            ? position.unrealized_gain_loss
            : null;
        const gainAmt = hasPositiveCostBasis
          ? reportedGain ?? (facts.market_value !== null ? facts.market_value - position.cost_basis! : null)
          : !hasCostBasisField
            ? reportedGain
            : null;
        return {
          key: position.client_id,
          label: facts.ticker || facts.name,
          gainPct,
          gainAmt,
        };
      })
      .filter((row): row is { key: string; label: string; gainPct: number; gainAmt: number | null } => row.gainPct !== null);
    if (!rows.length) return null;
    const up = rows.filter(r => r.gainPct > 0.05).length;
    const down = rows.filter(r => r.gainPct < -0.05).length;
    const flat = rows.length - up - down;
    const best = rows.reduce((a, b) => (b.gainPct > a.gainPct ? b : a));
    const worst = rows.reduce((a, b) => (b.gainPct < a.gainPct ? b : a));
    return { up, down, flat, best, worst: worst.key !== best.key ? worst : null };
  }, [view.positions]);

  if (!stats) return null;
  const fmtAmt = (val: number | null) =>
    val !== null && currency ? `${val >= 0 ? "+" : "-"}${formatSavedPortfolioMoney(Math.abs(val), currency)}` : null;
  const toneForGain = (gainPct: number) =>
    gainPct > 0.05
      ? {
          container: "bg-emerald-500/[0.07]",
          value: "text-emerald-700 dark:text-emerald-400",
        }
      : gainPct < -0.05
        ? {
            container: "bg-rose-500/[0.07]",
            value: "text-rose-700 dark:text-rose-400",
          }
        : {
            container: "bg-muted/60",
            value: "text-muted-foreground",
          };
  // Losses lead (Finance report R23): the holding furthest below what was paid
  // comes first, then the best performer.
  const describe = (row: typeof stats.best, isWorst: boolean) => {
    const prefix =
      row.gainPct < -0.05
        ? isWorst ? "Biggest loss" : "Smallest loss"
        : row.gainPct > 0.05
          ? isWorst ? "Smallest gain" : "Biggest gain"
          : "Flat";
    const pct = `${row.gainPct >= 0 ? "+" : ""}${row.gainPct.toFixed(1)}%`;
    const amount = fmtAmt(row.gainAmt);
    return { key: row.key, label: `${prefix} · ${row.label}`, value: amount ? `${amount} (${pct})` : pct, tone: toneForGain(row.gainPct) };
  };
  const rows = stats.worst ? [describe(stats.worst, true), describe(stats.best, false)] : [describe(stats.best, false)];

  return (
    <SurfaceInset className="space-y-2 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold text-foreground">Losers &amp; winners</p>
        <p className="text-[11px] tabular-nums text-muted-foreground">
          {stats.down} down · {stats.flat} flat · {stats.up} up
        </p>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {rows.map(row => (
          <div key={row.key} className={cn("flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs", row.tone.container)}>
            <span className="break-words font-medium text-foreground">{row.label}</span>
            <span className={cn("shrink-0 font-semibold tabular-nums", row.tone.value)}>{row.value}</span>
          </div>
        ))}
      </div>
    </SurfaceInset>
  );
}

function PortfolioContent({ section, conversationId, onFollowUpPrompt }: {
  section: FinancePortfolioSection;
  conversationId?: string | null;
  onFollowUpPrompt?: (prompt: string) => void;
}) {
  const { userId } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const [sourceRevision, setSourceRevision] = useState(0);
  const pinnedSnapshotRef = useRef<{ snapshotId: string | null; captured: boolean }>({
    snapshotId: null,
    captured: false,
  });
  useEffect(() => subscribeToPkmDomainChanges(change => {
    if (change.userId === userId && change.domain === "financial") {
      setSourceRevision(revision => revision + 1);
    }
  }), [userId]);
  if (!userId || !isVaultUnlocked || !vaultKey || !vaultOwnerToken) {
    return <p>Sign in and unlock your vault to view your portfolio.</p>;
  }
  return <OpenPortfolioSnapshot key={JSON.stringify([userId, conversationId, epoch, sourceRevision])}
    {...{ section, conversationId, userId, vaultKey, vaultOwnerToken, epoch, onFollowUpPrompt, pinnedSnapshotRef }} />;
}

function OpenPortfolioSnapshot({ section, conversationId, userId, vaultKey, vaultOwnerToken, epoch, onFollowUpPrompt, pinnedSnapshotRef }: {
  section: FinancePortfolioSection;
  conversationId?: string | null;
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  epoch: number;
  onFollowUpPrompt?: (prompt: string) => void;
  pinnedSnapshotRef: React.MutableRefObject<{ snapshotId: string | null; captured: boolean }>;
}) {
  const [data, setData] = useState<KaiFinancialResource | null>();
  const [snapshotSuperseded, setSnapshotSuperseded] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  useEffect(() => {
    let mounted = true;
    const isCurrent = () => mounted && isVaultSessionEpochCurrent(epoch);
    void KaiFinancialResourceService.readForAnswer({ userId, vaultKey, vaultOwnerToken }, isCurrent)
      .then(read => {
        if (!isCurrent()) return;
        const resource = read?.isCurrent() ? read.resource : null;
        if (resource && section !== "sources") {
          const activeId =
            resource.activeSource === "statement"
              ? resource.activeStatementSnapshotId ?? null
              : "plaid";
          if (!pinnedSnapshotRef.current.captured) {
            pinnedSnapshotRef.current = { snapshotId: activeId, captured: true };
            setSnapshotSuperseded(false);
          } else if (
            pinnedSnapshotRef.current.snapshotId &&
            activeId !== pinnedSnapshotRef.current.snapshotId
          ) {
            const rawMatch = getStatementSnapshots(resource.financialDomain).find(
              (snap) => String(snap.id ?? "").trim() === pinnedSnapshotRef.current.snapshotId,
            );
            const rawPortfolio = (rawMatch?.canonical_v2 ?? rawMatch?.portfolio) as
              | PortfolioData
              | undefined;
            if (rawPortfolio && Array.isArray(rawPortfolio.holdings)) {
              setSnapshotSuperseded(false);
              setData({
                ...resource,
                activeSource: "statement",
                activeStatementSnapshotId: String(rawMatch?.id ?? pinnedSnapshotRef.current.snapshotId),
                activePortfolio: rawPortfolio,
              });
              return;
            }
            setSnapshotSuperseded(true);
            setData(resource);
            return;
          }
        }
        setData(resource);
      })
      .catch(() => {
        if (isCurrent()) setData(null);
      });
    return () => { mounted = false; };
  }, [userId, vaultKey, vaultOwnerToken, epoch, pinnedSnapshotRef, section]);
  useEffect(() => {
    if (!conversationId || section === "sources" || !data?.activePortfolio) return;
    void rememberPortfolioCard(conversationId, data).catch(() => {
      // A card can render when the device cannot capture a safe reference.
    });
  }, [conversationId, data, section]);
  const { quotes: portfolioLiveQuotes, isSettling: isLiveQuotesSettling } =
    usePortfolioLiveQuotesStatus(
      data?.activePortfolio?.holdings,
      Boolean(data?.activePortfolio?.holdings?.length) && section !== "sources",
    );
  const liveData = useMemo<KaiFinancialResource | null | undefined>(() => {
    if (!data || !data.activePortfolio) return data;
    const repriced = repricePortfolioWithLiveQuotes(data.activePortfolio, portfolioLiveQuotes);
    if (!repriced.hasLivePricing) return data;
    return {
      ...data,
      activePortfolio: repriced.portfolio,
    };
  }, [data, portfolioLiveQuotes]);
  const hasLivePricing = Boolean(
    liveData?.activePortfolio?.holdings?.some((holding) => holding.price_basis === "live"),
  );
  const dashboardModel = useMemo(
    () => (section === "performance" && healthOpen && liveData?.activePortfolio
      ? mapPortfolioToDashboardViewModel(liveData.activePortfolio)
      : undefined),
    [liveData, healthOpen, section],
  );
  const financeSource = useMemo<FinanceSource | undefined>(
    () => (liveData?.activePortfolio
      ? {
          kind: liveData.activeSource,
          snapshotId: liveData.activeSource === "statement" ? liveData.activeStatementSnapshotId : null,
        }
      : undefined),
    [liveData],
  );

  if (liveData === undefined || (section !== "sources" && isLiveQuotesSettling && !hasLivePricing)) {
    return <p role="status">Loading portfolio</p>;
  }
  if (!liveData) return <p role="status">Portfolio information is unavailable.</p>;
  if (snapshotSuperseded) {
    return (
      <div
        role="status"
        data-testid="portfolio-card-snapshot-superseded"
        className="space-y-2 rounded-xl border border-border/70 bg-muted/35 p-3 text-xs text-muted-foreground"
      >
        <p className="font-medium text-foreground">
          This card referred to an earlier portfolio snapshot that is no longer active in your vault.
        </p>
        <button
          type="button"
          onClick={() => {
            pinnedSnapshotRef.current = {
              snapshotId:
                liveData.activeSource === "statement"
                  ? liveData.activeStatementSnapshotId ?? null
                  : "plaid",
              captured: true,
            };
            setSnapshotSuperseded(false);
          }}
          className="font-semibold text-primary underline-offset-4 hover:underline"
        >
          Show current portfolio instead
        </button>
      </div>
    );
  }
  if (section === "sources") {
    if (liveData.activeSource === "plaid") return <PortfolioSourceDetails source={{ kind: "plaid" }} />;
    const statement = liveData.statementSnapshots.find(item => item.id === liveData.activeStatementSnapshotId);
    return (
      <PortfolioSourceDetails source={statement ? {
        kind: "statement", fileName: statement.fileName ?? null, importedAt: statement.importedAt ?? null,
      } : null} />
    );
  }
  const view = activePortfolioChatView(liveData);
  if (!view) return <p>No portfolio is available yet.</p>;
  const { as_of: asOf, currency, performance, allocation, gain } = view;
  const source = liveData.activeSource === "plaid" ? "Linked accounts" : "Statement";
  const asOfLabel = asOf ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" })
    .format(new Date(asOf)) : null;
  const period = hasLivePricing
    ? "Live market prices"
    : asOfLabel
      ? `${view.date_kind === "last_synced" ? "Last synced" : "Statement date"} ${asOfLabel}`
      : "Saved portfolio";
  const formatValue = (value: number) => currency ? formatSavedPortfolioMoney(value, currency) : "Unavailable";

  const quickActions =
    section === "holdings"
      ? [
          { label: "Allocation & concentration", prompt: "Show my portfolio allocation and concentration" },
          { label: "Performance & health score", prompt: "Review my portfolio performance, score, and risk" },
          { label: "Find an advisor", prompt: "Recommend a verified financial advisor for my portfolio" },
        ]
      : section === "allocation"
        ? [
            { label: "Show holdings", prompt: "Show my portfolio holdings" },
            { label: "Performance & health score", prompt: "Review my portfolio performance, score, and risk" },
            { label: "Find an advisor", prompt: "Recommend a verified financial advisor for my portfolio" },
          ]
        : [
            { label: "Show holdings", prompt: "Show my portfolio holdings" },
            { label: "Show allocation", prompt: "Show my portfolio allocation" },
            { label: "Find an advisor", prompt: "Recommend a verified financial advisor for my portfolio" },
          ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="ui-text-row-description text-muted-foreground">{source} · {period}{currency ? ` · ${currency}` : ""}</p>
        {view.is_stale ? (
          <span
            data-testid="portfolio-stale-badge"
            className="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300"
          >
            Outdated statement{view.stale_days ? ` (${view.stale_days}d old)` : ""}
          </span>
        ) : null}
        {view.is_synthetic_test ? (
          <span
            data-testid="portfolio-synthetic-badge"
            className="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300"
          >
            Sample data
          </span>
        ) : null}
      </div>
      {view.is_stale || view.is_synthetic_test ? (
        <div
          role="note"
          data-testid="portfolio-freshness-warning"
          className="rounded-xl border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2 text-xs leading-relaxed text-amber-900 dark:text-amber-200"
        >
          {view.is_synthetic_test
            ? "This snapshot appears to use sample or test portfolio data rather than a live brokerage statement."
            : `This statement is from ${asOfLabel ?? "an earlier date"} (${view.stale_days ?? "over 30"} days old). Upload a recent statement or sync a live brokerage account for current values.`}
        </div>
      ) : null}
      {section === "holdings" ? (
        <HoldingsList
          positions={view.positions}
          singleCurrency={view.singleCurrency}
          totalValue={performance.value}
          onFollowUpPrompt={onFollowUpPrompt}
        />
      ) : null}
      {section === "allocation" ? (
        <>
          {allocation?.length && performance.value !== null
            ? <SurfaceCard><PortfolioAllocationBar embedded data={allocation} totalValue={performance.value} formatValue={formatValue} /></SurfaceCard>
            : <p>Allocation is unavailable for this snapshot.</p>}
          <PortfolioConcentrationStrip view={view} />
        </>
      ) : null}
      {section === "performance" ? (
        <>
          {performance.value !== null || gain ? <PerformanceStrip value={performance.value} sinceBought={gain}
            invested={view.invested} cash={view.cash} period={period} formatValue={formatValue} />
            : <p>Performance summary is unavailable for this snapshot.</p>}
          {gain && performance.covered < performance.eligible ? (
            <p className="text-sm">Unrealized gain or loss covers {performance.covered} of {performance.eligible} positions.</p>
          ) : null}
          <PortfolioConcentrationStrip view={view} />
          <PortfolioWinnersLosersStrip view={view} />
          {performance.history_available && currency
            ? <SurfaceCard><SurfaceCardContent className="p-4"><PortfolioHistoryChart data={view.history} height={220}
              currency={currency} formatValue={(value, compact) => formatSavedPortfolioMoney(value, currency, compact)} /></SurfaceCardContent></SurfaceCard>
            : <p className="text-sm">History is unavailable for this snapshot.</p>}
          {financeSource ? (
            <div className="space-y-2 border-t border-border/60 pt-2.5">
              <Button
                type="button"
                variant={healthOpen ? "plain" : "muted"}
                size="sm"
                onClick={() => setHealthOpen(prev => !prev)}
              >
                {healthOpen ? "Hide health score & stress test" : "Open portfolio score, stress test & advisor match"}
              </Button>
              {healthOpen && dashboardModel ? (
                <LazyFinancePortfolioReviewInline source={financeSource} model={dashboardModel} />
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
      {onFollowUpPrompt ? (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5" role="group" aria-label="Portfolio follow-up actions">
          {quickActions.map((chip) => (
            <Button
              key={chip.label}
              type="button"
              variant="muted"
              size="sm"
              onClick={() => onFollowUpPrompt(chip.prompt)}
            >
              {chip.label}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function FinancePortfolioCard({ section, conversationId, defaultOpen = false, onFollowUpPrompt }: {
  section: FinancePortfolioSection;
  conversationId?: string | null;
  defaultOpen?: boolean;
  onFollowUpPrompt?: (prompt: string) => void;
}) {
  const [manualToggle, setManualToggle] = useState<{ section: FinancePortfolioSection; open: boolean } | null>(null);
  const open = manualToggle?.section === section ? manualToggle.open : Boolean(defaultOpen);
  return (
    <div className={ONE_CHAT_MUSE_CARD_CLASSNAME}>
      <details
        className="group"
        open={open}
        onToggle={(event) => {
          const nextOpen = event.currentTarget.open;
          if (nextOpen !== open) {
            setManualToggle({ section, open: nextOpen });
          }
        }}
      >
        <summary className="flex min-h-12 cursor-pointer list-none items-center gap-3 rounded-[inherit] px-[var(--surface-card-content-px)] py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          {section === "holdings" ? (
            <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <BriefcaseBusiness aria-hidden="true" className="size-4" />
            </span>
          ) : null}
          <span className="min-w-0 flex-1 ui-text-section-label text-foreground">{titles[section]}</span>
          <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
        </summary>
        {open ? (
          <SurfaceCardContent>
            <PortfolioContent section={section} conversationId={conversationId} onFollowUpPrompt={onFollowUpPrompt} />
          </SurfaceCardContent>
        ) : null}
      </details>
    </div>
  );
}
