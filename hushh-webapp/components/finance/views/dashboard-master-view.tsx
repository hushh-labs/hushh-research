"use client";

import { NativeFinanceLayer, NativeFinanceReactOnly, useNativeFinancePaneActive, useFinancePaneSelected } from "../native-finance-workspace";
import type { NativeWorkspaceSurfaceSection, NativeWorkspaceSurfaceRow, NativeWorkspaceSurfaceConfirmation } from "@/lib/capacitor/native-workspace-surface";
import { normalizeStaticExportPathname } from "@/lib/navigation/routes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { usePathname } from "next/navigation";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { groupHoldingPositions, prepareHoldingEntryEdit } from "@/lib/finance/holding-positions";
import { applyStatementHoldingsEdit } from "@/lib/finance/brokerage/statement-holdings-edit";
import { getStatementPortfolio } from "@/lib/finance/brokerage/financial-sources";
import {
  Building2,
  Plus,
  Save,
  Search,
  Loader2,
  FileUp,
  MoreHorizontal,
} from "@/components/icons";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { AppPageContentRegion } from "@/components/app-ui/app-page-shell";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { KaiWorkspaceHeader } from "@/components/finance/finance-workspace-header";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceInset,
} from "@/components/app-ui/surfaces";
import { PortfolioReportAction } from "@/components/finance/cards/portfolio-report-action";
import { FinancePortfolioSharing, type FinancePortfolioPresentation } from "@/components/finance/sharing/finance-portfolio-sharing";
import { FinanceSharingHistoryAction } from "@/components/finance/sharing/finance-sharing-history-action";
import dynamic from "next/dynamic";
import { PortfolioHistoryChart } from "@/components/finance/charts/portfolio-history-chart";
import { PerformanceStrip } from "@/components/finance/performance/performance-strip";
import { ReviewEntriesSheet } from "@/components/finance/holdings/review-entries-sheet";
import { PortfolioDetailPlaceholder } from "@/components/finance/performance/performance-placeholder";
import { sinceBought } from "@/lib/finance/portfolio-performance";
import { formatStatementBalanceDate, overviewFacts, portfolioImportLabel } from "@/components/finance/views/portfolio-display-facts";
import { PortfolioPlaidSyncDate } from "@/components/finance/cards/portfolio-value-card";
import { allocationColor } from "@/lib/finance/allocation-colors";
import { nativeColorTokenHex, useNativeControlAppearance } from "@/lib/capacitor/native-control-appearance";
import { symbolAvatarFallback } from "@/components/finance/shared/symbol-avatar";
import { normalizePriceHistory } from "@/lib/finance/price-history";
import { useStockHistoryLoader } from "@/lib/finance/stock-history-resource";
import { PortfolioOverview, portfolioOverviewLayout } from "@/components/finance/views/portfolio-overview";
import { portfolioBriefingFacts, PortfolioBriefing } from "@/components/finance/views/portfolio-briefing";
import { useFinanceShareContext } from "@/lib/finance-sharing/use-finance-share-context";
import { usePortfolioReview } from "@/lib/finance-sharing/use-portfolio-review";
import { authorizeSelectedPortfolioReview, PORTFOLIO_REVIEW_DISCLOSURE } from "@/lib/finance-sharing/portfolio-review-authorization";
import { AdvisorReviewHub } from "@/components/finance/advisor/advisor-review-hub";
import {
  formatSavedPortfolioMoney,
  resolvePortfolioCurrency,
} from "@/lib/finance/market-value-format";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import { AllocationSection } from "@/components/finance/charts/allocation-section";
import { PortfolioAllocationBreakdown } from "@/components/finance/charts/portfolio-allocation-breakdown";
import { SectorAllocationChart } from "@/components/finance/charts/sector-allocation-chart";
import { HoldingDetailsDrawer } from "@/components/finance/holdings/holding-details-drawer";
import { savedDecisionForSymbol, useSavedStockDecisions } from "@/lib/finance/use-saved-stock-decisions";
import {
  repriceHoldingWithLiveQuote,
  repricePortfolioWithLiveQuotes,
  usePortfolioLiveQuotesStatus,
} from "@/lib/finance/use-portfolio-live-quotes";
import { finiteNumber, holdingsTotalForWeights, toHoldingViewModel } from "@/components/finance/holdings/holding-view-model";
import { HoldingGainLoss } from "@/components/finance/holdings/holding-gain-loss";
import { holdingTableColumns } from "@/components/finance/holdings/holding-table-columns";
import { EditHoldingModal } from "@/components/finance/modals/edit-holding-modal";
import { findHoldingValidationIssue, holdingValueIssue, isCashEquivalentHolding, type HoldingValidationIssue } from "@/lib/finance/holding-validation";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import type {
  Holding as PortfolioHolding,
  PortfolioData,
} from "@/components/finance/types/portfolio";
import {
  useCache,
  type PortfolioData as CachedPortfolioData,
} from "@/lib/cache/cache-context";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { Button } from "@/components/ui/button";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { Input } from "@/components/ui/input";
import { Icon } from "@hushh/morphy/ui";
import { DataTable } from "@/components/app-ui/data-table";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { cn } from "@/lib/utils";
import { useVault } from "@/lib/vault/vault-context";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import {
  getTickerUniverseSnapshot,
  preloadTickerUniverse,
} from "@/lib/finance/ticker-universe-cache";
import { resolveEquitySector } from "@/lib/finance/sector-classification";
import { derivePortfolioRiskBucket } from "@/lib/finance/portfolio-risk";
import { trackEvent } from "@/lib/observability/client";
import { type PortfolioSource } from "@/lib/finance/brokerage/portfolio-sources";
import {
  connectVaultPlaid,
  disconnectAllVaultPlaid,
  relinkVaultPlaid,
} from "@/lib/finance/plaid-vault/vault-sync";
import { usePortfolioSources } from "@/lib/finance/brokerage/use-portfolio-sources";
import { PortfolioSourceSwitcher } from "@/components/finance/portfolio-source-switcher";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import {
  buildPortfolioSharePayloadFromDashboardModel,
  exportPortfolioPdf,
} from "@/lib/portfolio-share/client";
import {
  usePublishVoiceSurfaceMetadata,
  useVoiceSurfaceControlTracking,
} from "@/lib/finance/actions/voice-surface-metadata";
import {
  buildKaiPortfolioSectionRoute,
  KAI_MARKET_PATH,
  type KaiPortfolioSection,
} from "@/lib/navigation/routes";

export type PortfolioDashboardSection = "overview" | KaiPortfolioSection;

interface DashboardMasterViewProps {
  userId: string;
  vaultOwnerToken: string;
  portfolioData?: PortfolioData | null;
  onReupload?: () => void;
  section?: PortfolioDashboardSection;
}

type ManagedHolding = PortfolioHolding & {
  pending_delete?: boolean;
  client_id: string;
  source_key?: string;
};

interface ComparableHolding {
  symbol: string;
  name: string;
  quantity: number;
  price: number;
  market_value: number;
  cost_basis: number | null;
  acquisition_date: string;
  asset_type: string;
}

const portfolioChipClassName =
  "inline-flex items-center rounded-full border px-2.5 py-1 text-one-action font-medium leading-none shadow-[var(--shadow-xs)]";
const portfolioChipTones = {
  neutral:
    "border-border/70 bg-foreground/[0.04] text-muted-foreground dark:border-white/10 dark:bg-white/[0.06]",
  blue: "border-accent-border bg-accent-surface text-accent-strong",
  orange:
    "border-orange-500/12 bg-orange-500/[0.08] text-orange-700 dark:border-orange-400/16 dark:bg-orange-400/[0.10] dark:text-orange-200",
  purple:
    "border-purple-500/12 bg-purple-500/[0.08] text-purple-700 dark:border-purple-400/16 dark:bg-purple-400/[0.10] dark:text-purple-200",
  green:
    "border-green-500/12 bg-green-500/[0.08] text-green-700 dark:border-green-400/16 dark:bg-green-400/[0.10] dark:text-green-200",
} as const;

const FINANCIAL_INTENT_MAP = [
  "portfolio",
  "profile",
  "documents",
  "analysis_history",
  "runtime",
  "analysis.decisions",
] as const;

function formatPercent(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)}%`;
}

function compareHoldingsByMarketValueDesc<
  T extends { market_value?: number | null; symbol?: string; name?: string },
>(left: T, right: T): number {
  const leftVal =
    typeof left.market_value === "number" && Number.isFinite(left.market_value)
      ? left.market_value
      : -Infinity;
  const rightVal =
    typeof right.market_value === "number" && Number.isFinite(right.market_value)
      ? right.market_value
      : -Infinity;
  if (rightVal !== leftVal) return rightVal - leftVal;
  const leftSymbol = String(left.symbol || left.name || "").trim();
  const rightSymbol = String(right.symbol || right.name || "").trim();
  return leftSymbol.localeCompare(rightSymbol, undefined, {
    sensitivity: "base",
    numeric: true,
  });
}

function deriveRiskBucket(holdings: ManagedHolding[], extraCashBalance = 0): string {
  return derivePortfolioRiskBucket(holdings, extraCashBalance);
}

function inferEquityTypeFromName(
  name: string | null | undefined,
): string | null {
  const hint = String(name || "")
    .trim()
    .toLowerCase();
  if (!hint) return null;
  if (hint.includes("emerging")) return "Emerging Markets Equity";
  if (hint.includes("eafe") || hint.includes("developed"))
    return "Developed Markets Equity";
  if (hint.includes("small cp")) return "Small Cap U.S. Equity";
  if (hint.includes("small cap")) return "Small Cap U.S. Equity";
  if (hint.includes("mid cp")) return "Mid Cap U.S. Equity";
  if (hint.includes("mid cap")) return "Mid Cap U.S. Equity";
  if (hint.includes("large cp")) return "Large Cap U.S. Equity";
  if (hint.includes("russell 1000") || hint.includes("large cap"))
    return "Large Cap U.S. Equity";
  if (hint.includes("growth")) return "Growth Equity";
  if (hint.includes("value")) return "Value Equity";
  return null;
}

function resolveEquitySectorLabel({
  symbol,
  holdingSector,
  tickerSector,
  assetType,
  name,
}: {
  symbol?: string | null;
  holdingSector?: string | null;
  tickerSector?: string | null;
  assetType?: string | null;
  name?: string | null;
}): string {
  return (
    resolveEquitySector({
      symbol,
      holdingSector,
      tickerSector,
      assetType,
      name,
    }) ||
    inferEquityTypeFromName(name) ||
    "Other Equity"
  );
}

function classifyNonEquityBucket({
  isCashEquivalent,
  assetBucket,
  holdingSector,
  tickerSector,
  assetType,
  name,
  symbol,
}: {
  isCashEquivalent?: boolean;
  assetBucket?: string | null;
  holdingSector?: string | null;
  tickerSector?: string | null;
  assetType?: string | null;
  name?: string | null;
  symbol?: string | null;
}): string {
  if (
    isCashEquivalent ||
    String(assetBucket || "")
      .trim()
      .toLowerCase() === "cash_equivalent"
  ) {
    return "Cash & Cash Equivalents";
  }
  const bucket = String(assetBucket || "")
    .trim()
    .toLowerCase();
  const hint =
    `${holdingSector || ""} ${tickerSector || ""} ${assetType || ""} ${name || ""} ${symbol || ""}`.toLowerCase();
  if (bucket === "fixed_income") {
    if (
      hint.includes("tax free") ||
      hint.includes("municipal") ||
      hint.includes("muni") ||
      hint.includes("non-taxable") ||
      hint.includes("tax-exempt")
    ) {
      return "Fixed Income Tax-Exempt";
    }
    return "Fixed Income Taxable";
  }
  if (bucket === "real_asset") {
    if (hint.includes("gold") || hint.includes("commodity")) {
      return "Commodities";
    }
    return "Real Assets";
  }
  if (hint.includes("gold") || hint.includes("commodity")) {
    return "Commodities";
  }
  if (hint.includes("real estate") || hint.includes("reit")) {
    return "Real Assets";
  }
  return "Other";
}

function normalizeComparableAssetType(holding: Partial<PortfolioHolding>): string {
  const raw = String(holding.asset_type || holding.asset_class || "").trim().toLowerCase();
  if (
    raw === "equity" ||
    raw === "fixed_income" ||
    raw === "cash_equivalent" ||
    raw === "real_asset" ||
    raw === "other"
  ) {
    return raw;
  }
  const normalizedHolding: PortfolioHolding = {
    symbol: String(holding.symbol || ""),
    name: String(holding.name || ""),
    quantity: Number(holding.quantity) || 0,
    price: Number(holding.price) || 0,
    market_value: Number(holding.market_value) || 0,
    is_cash_equivalent: holding.is_cash_equivalent,
    asset_type: holding.asset_type,
    asset_class: holding.asset_class,
    sector: holding.sector,
  };
  if (isCashEquivalentHolding(normalizedHolding)) return "cash_equivalent";
  if (raw.includes("cash") || raw.includes("money market") || raw.includes("sweep")) {
    return "cash_equivalent";
  }
  if (raw.includes("fixed income") || raw.includes("bond") || raw.includes("treasury") || raw.includes("municipal")) {
    return "fixed_income";
  }
  if (raw.includes("real asset") || raw.includes("real estate") || raw.includes("reit") || raw.includes("commod") || raw.includes("gold")) {
    return "real_asset";
  }
  return "equity";
}

function toComparableHolding(
  holding: Partial<PortfolioHolding>,
): ComparableHolding {
  return {
    symbol: String(holding.symbol || "")
      .trim()
      .toUpperCase(),
    name: String(holding.name || "").trim(),
    quantity: Number.isFinite(Number(holding.quantity))
      ? Number(holding.quantity)
      : 0,
    price: Number.isFinite(Number(holding.price)) ? Number(holding.price) : 0,
    market_value: Number.isFinite(Number(holding.market_value))
      ? Number(holding.market_value)
      : 0,
    cost_basis: finiteNumber(holding.cost_basis),
    acquisition_date: String(holding.acquisition_date || "").trim(),
    asset_type: normalizeComparableAssetType(holding),
  };
}

function comparableHoldingsEqual(
  a: ComparableHolding,
  b: ComparableHolding,
): boolean {
  return (
    a.symbol === b.symbol &&
    a.name === b.name &&
    Math.abs(a.quantity - b.quantity) < 0.0001 &&
    Math.abs(a.price - b.price) < 0.0001 &&
    Math.abs(a.market_value - b.market_value) < 0.01 &&
    (a.cost_basis === b.cost_basis || (a.cost_basis !== null && b.cost_basis !== null && Math.abs(a.cost_basis - b.cost_basis) < 0.01)) &&
    a.acquisition_date === b.acquisition_date &&
    a.asset_type === b.asset_type
  );
}

function createLocalHoldingId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `local-${crypto.randomUUID()}`;
  }
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function buildManagedHoldingsFromSource(sourceHoldings: PortfolioHolding[]): {
  managed: ManagedHolding[];
  baselineBySource: Map<string, ComparableHolding>;
} {
  const baselineBySource = new Map<string, ComparableHolding>();
  const managed = sourceHoldings.map((holding, index) => {
    const sourceKey = `source-${index}`;
    baselineBySource.set(sourceKey, toComparableHolding(holding));
    return {
      ...holding,
      pending_delete: false,
      client_id: holding.entry_id || holding.position_id || sourceKey,
      source_key: sourceKey,
    };
  });
  return { managed, baselineBySource };
}

const PortfolioDetailCards = dynamic(
  () => import("@/components/finance/performance/performance-cards").then((module) => module.PortfolioDetailCards),
  { ssr: false, loading: () => <PortfolioDetailPlaceholder /> },
);

export function DashboardMasterView({
  userId,
  vaultOwnerToken,
  portfolioData,
  onReupload,
  section = "overview",
}: DashboardMasterViewProps) {
  useNativeControlAppearance(); // Reproject palette values after CSS appearance commits.
  const nativeActive = useNativeFinancePaneActive("portfolio");
  const portfolioPaneSelected = useFinancePaneSelected("portfolio");
  const [presentationView, setPresentationView] = useState<FinancePortfolioPresentation["view"]>(null);
  const [chartsOpen, setChartsOpen] = useState(false);
  const [nativePage, setNativePage] = useState({ key: "", page: 0 });
  const presentation = { view: presentationView, change: setPresentationView };
  useEffect(() => { setPresentationView(null); setChartsOpen(false); }, [userId, section, portfolioPaneSelected]);
  const router = useRouter();
  const pathname = normalizeStaticExportPathname(usePathname() ?? KAI_MARKET_PATH);
  const { vaultKey } = useVault();
  const { setPortfolioData: setCachePortfolioData } = useCache();
  const baselineBySourceRef = useRef<Map<string, ComparableHolding>>(new Map());
  const portfolioViewedKeyRef = useRef<string | null>(null);
  const {
    isLoading: isSourcesLoading,
    error: sourcesError,
    plaidStatus,
    statementPortfolio,
    statementSnapshots,
    activeStatementSnapshotId,
    activeSource,
    availableSources,
    activePortfolio,
    freshness,
    isPlaidRefreshing,
    isChangingSource,
    isChangingStatementSnapshot,
    canChangePortfolioSource,
    changeActiveSource,
    changeActiveStatementSnapshot,
    deleteStatementSnapshot,
    refreshPlaid,
    reload,
  } = usePortfolioSources({
    userId,
    vaultOwnerToken,
    vaultKey,
    initialStatementPortfolio: portfolioData ?? null,
  });

  const [holdingsDraft, setHoldingsDraft] = useState<ManagedHolding[]>([]);
  const [tickerSectorLookup, setTickerSectorLookup] = useState<
    Map<string, { sector?: string; industry?: string }>
  >(() => {
    const rows = getTickerUniverseSnapshot() || [];
    const map = new Map<string, { sector?: string; industry?: string }>();
    for (const row of rows) {
      const ticker = String(row.ticker || "")
        .trim()
        .toUpperCase();
      if (!ticker) continue;
      const sector =
        String(row.sector || row.sector_primary || "").trim() || undefined;
      const industry =
        String(row.industry || row.industry_primary || "").trim() || undefined;
      if (!sector && !industry) continue;
      map.set(ticker, { sector, industry });
    }
    return map;
  });
  const [isSavingHoldings, setIsSavingHoldings] = useState(false);
  const [isHoldingsEditing, setIsHoldingsEditing] = useState(false);
  const holdingsEditBaseRef = useRef<PortfolioData | null>(null);
  const holdingsEditSnapshotRef = useRef<string | null>(null);
  const lastCommittedHoldingsPortfolioRef = useRef<{
    snapshotId: string | null;
    portfolio: PortfolioData;
  } | null>(null);
  const [committedHoldingsOverride, setCommittedHoldingsOverride] = useState<{
    snapshotId: string | null;
    baseRefAtCommit: PortfolioData | null;
    portfolio: PortfolioData;
  } | null>(null);
  const [holdingsSearch, setHoldingsSearch] = useState("");
  const [holdingsSortBy, setHoldingsSortBy] = useState<
    "value_desc" | "gain_pct_desc" | "gain_usd_desc" | "symbol_asc"
  >("value_desc");
  const [selectedHoldingId, setSelectedHoldingId] = useState<string | null>(null);
  const [entriesOpenedFrom, setEntriesOpenedFrom] = useState<"list" | "details" | null>(null);
  const [isDeletingImportedData, setIsDeletingImportedData] = useState(false);
  const [isDeletingStatementSnapshot, setIsDeletingStatementSnapshot] =
    useState(false);
  const [deleteImportedDialogOpen, setDeleteImportedDialogOpen] =
    useState(false);
  const [statementSnapshotDeleteId, setStatementSnapshotDeleteId] = useState<
    string | null
  >(null);
  const [editingHolding, setEditingHolding] = useState<ManagedHolding | null>(
    null,
  );
  const [holdingValidationIssue, setHoldingValidationIssue] = useState<HoldingValidationIssue | null>(null);
  const [editingHoldingId, setEditingHoldingId] = useState<string | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isLinkingPlaid, setIsLinkingPlaid] = useState(false);
  const [isSharingPortfolioPdf, setIsSharingPortfolioPdf] = useState(false);
  const [selectedAllocationName, setSelectedAllocationName] = useState<
    string | null
  >(null);
  const {
    activeControlId: activeVoiceControlId,
    lastInteractedControlId: lastVoiceControlId,
  } = useVoiceSurfaceControlTracking();
  const rawStatementEditablePortfolio =
    statementPortfolio ?? portfolioData ?? null;
  const statementEditablePortfolio =
    committedHoldingsOverride &&
    committedHoldingsOverride.snapshotId === activeStatementSnapshotId &&
    rawStatementEditablePortfolio === committedHoldingsOverride.baseRefAtCommit
      ? committedHoldingsOverride.portfolio
      : rawStatementEditablePortfolio;
  const canEditStatement =
    activeSource === "statement" && Boolean(statementEditablePortfolio);
  const displayedPortfolio =
    activeSource === "statement" ? statementEditablePortfolio : activePortfolio;
  const portfolioCurrency = resolvePortfolioCurrency(displayedPortfolio);
  const portfolioSource = useMemo(() => ({
    kind: activeSource, snapshotId: activeSource === "statement" ? activeStatementSnapshotId : null,
  }), [activeSource, activeStatementSnapshotId]);
  const { capture: captureReviewOwner, ready: reviewOwnerReady, session: reviewOwnerSession } = useFinanceShareContext();
  // Refresh the captured authority with each unlocked owner session.
  const reviewOwner = useMemo(() => ({
    session: reviewOwnerSession,
    context: reviewOwnerReady ? captureReviewOwner() : null,
  }), [captureReviewOwner, reviewOwnerReady, reviewOwnerSession]).context;
  const portfolioReview = usePortfolioReview(
    portfolioPaneSelected && displayedPortfolio && !isSourcesLoading ? reviewOwner : null,
    portfolioSource,
  );
  const isPlaidView = activeSource === "plaid";
  const hasPlaidConnections = (plaidStatus?.aggregate?.item_count || 0) > 0;
  const plaidConfigured = plaidStatus?.configured ?? true;
  const activePlaidItemIds = useMemo(
    () =>
      (plaidStatus?.items || [])
        .filter((item) =>
          ["active", "error", "relink_required", "permission_revoked"].includes(
            String(item.status || "active"),
          ),
        )
        .map((item) => String(item.item_id || "").trim())
        .filter(Boolean),
    [plaidStatus?.items],
  );
  const canDeletePlaid = isPlaidView && activePlaidItemIds.length > 0;
  const canDeletePortfolio = canEditStatement || canDeletePlaid;

  useEffect(() => {
    const holdingsCount = displayedPortfolio?.holdings?.length || 0;
    if (holdingsCount <= 0) return;

    const viewedKey = `${activeSource}:${holdingsCount}`;
    if (portfolioViewedKeyRef.current === viewedKey) return;
    portfolioViewedKeyRef.current = viewedKey;

    trackEvent(
      "portfolio_viewed",
      {
        result: "success",
        portfolio_source: activeSource,
      },
      {
        dedupeKey: `feature:portfolio_viewed:${viewedKey}`,
        dedupeWindowMs: 5_000,
      },
    );
  }, [activeSource, displayedPortfolio]);

  useEffect(() => {
    if (isHoldingsEditing) return;
    const sourceHoldings = (statementEditablePortfolio?.holdings ||
      []) as PortfolioHolding[];
    const { managed, baselineBySource } =
      buildManagedHoldingsFromSource(sourceHoldings);
    baselineBySourceRef.current = baselineBySource;
    setHoldingsDraft(managed);
  }, [statementEditablePortfolio, isHoldingsEditing]);

  useEffect(() => {
    if (activeSource === "statement" && (!isHoldingsEditing || holdingsEditSnapshotRef.current === activeStatementSnapshotId)) return;
    setIsHoldingsEditing(false);
    setSelectedHoldingId(null);
    setEntriesOpenedFrom(null);
    setIsModalOpen(false);
    setEditingHolding(null);
    setEditingHoldingId(null);
  }, [activeSource, activeStatementSnapshotId, isHoldingsEditing]);

  useEffect(() => {
    if (section !== "holdings") {
      setIsHoldingsEditing(false);
      setHoldingsSearch("");
    }
  }, [section]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const rows = await preloadTickerUniverse();
        if (cancelled) return;
        const map = new Map<string, { sector?: string; industry?: string }>();
        for (const row of rows) {
          const ticker = String(row.ticker || "")
            .trim()
            .toUpperCase();
          if (!ticker) continue;
          const sector =
            String(row.sector || row.sector_primary || "").trim() || undefined;
          const industry =
            String(row.industry || row.industry_primary || "").trim() ||
            undefined;
          if (!sector && !industry) continue;
          map.set(ticker, { sector, industry });
        }
        setTickerSectorLookup(map);
      } catch {
        // Keep statement payload values when ticker metadata is unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const activeHoldings = useMemo(
    () =>
      holdingsDraft
        .filter((holding) => !holding.pending_delete)
        .map((holding) => {
          const {
            pending_delete: _pendingDelete,
            client_id: _clientId,
            source_key: _sourceKey,
            ...rest
          } = holding;
          return { ...rest, entry_id: holding.entry_id || holding.position_id || holding.client_id };
        }),
    [holdingsDraft],
  );

  const holdingsChangeSummary = useMemo(() => {
    const baselineBySource = baselineBySourceRef.current;
    let added = 0;
    let edited = 0;
    let deleted = 0;

    for (const holding of holdingsDraft) {
      const baseline = holding.source_key
        ? baselineBySource.get(holding.source_key)
        : undefined;

      if (!baseline) {
        if (!holding.pending_delete) {
          added += 1;
        }
        continue;
      }

      if (holding.pending_delete) {
        deleted += 1;
        continue;
      }

      const currentComparable = toComparableHolding(holding);
      if (!comparableHoldingsEqual(currentComparable, baseline)) {
        edited += 1;
      }
    }

    return {
      added,
      edited,
      deleted,
      total: added + edited + deleted,
    };
  }, [holdingsDraft]);

  const hasHoldingsChanges = holdingsChangeSummary.total > 0;

  const workingPortfolioData = useMemo<PortfolioData>(() => {
    const sourcePortfolio = displayedPortfolio ?? statementEditablePortfolio;
    if (!sourcePortfolio) {
      return {
        holdings: [],
        transactions: [],
        cash_balance: 0,
        total_value: 0,
      };
    }

    if (activeSource !== "statement") {
      return sourcePortfolio;
    }

    if (!hasHoldingsChanges) {
      return {
        ...sourcePortfolio,
        holdings: activeHoldings,
      };
    }

    const cashHoldings = activeHoldings.filter(isCashEquivalentHolding);
    const cashBalance = cashHoldings.length ? cashHoldings.reduce((sum, holding) => sum + Number(holding.market_value), 0) : Number(
      sourcePortfolio.account_summary?.cash_balance ??
        sourcePortfolio.cash_balance ??
        0,
    );
    const holdingsTotalValue = activeHoldings.reduce(
      (sum, holding) => sum + Number(holding.market_value || 0),
      0,
    );
    const holdingsIncludeCash = cashHoldings.length > 0;
    const endingValue =
      holdingsTotalValue + (holdingsIncludeCash ? 0 : cashBalance) +
      (sourcePortfolio.account_summary?.pending_receivables ?? 0);
    const beginningValueRaw = Number(
      sourcePortfolio.account_summary?.beginning_value,
    );
    const beginningValue = Number.isFinite(beginningValueRaw)
      ? beginningValueRaw
      : endingValue;

    return {
      ...sourcePortfolio,
      holdings: activeHoldings,
      total_value: endingValue,
      cash_balance: cashBalance,
      account_summary: {
        ...sourcePortfolio.account_summary,
        ending_value: endingValue,
        cash_balance: cashBalance,
        equities_value: activeHoldings
          .filter((holding) => !isCashEquivalentHolding(holding))
          .reduce((sum, holding) => sum + Number(holding.market_value || 0), 0),
        change_in_value: endingValue - beginningValue,
      },
      ...(hasHoldingsChanges ? { analytics_v2: undefined } : {}),
    };
  }, [
    activeHoldings,
    activeSource,
    displayedPortfolio,
    hasHoldingsChanges,
    statementEditablePortfolio,
  ]);

  const { quotes: portfolioLiveQuotes, isSettling: isPortfolioLiveQuotesSettling } =
    usePortfolioLiveQuotesStatus(
      workingPortfolioData.holdings,
      !isHoldingsEditing,
    );
  const livePortfolioValuation = useMemo(
    () =>
      isHoldingsEditing
        ? {
            portfolio: workingPortfolioData,
            livePricedCount: 0,
            quotableCount: 0,
            statementPricedCount: workingPortfolioData.holdings?.length ?? 0,
            hasLivePricing: false,
            isFullyLive: false,
          }
        : repricePortfolioWithLiveQuotes(workingPortfolioData, portfolioLiveQuotes),
    [isHoldingsEditing, portfolioLiveQuotes, workingPortfolioData],
  );
  const livePortfolioData = livePortfolioValuation.portfolio;

  const statementDateShort = useMemo(() => {
    const rawDate = displayedPortfolio?.account_info?.statement_period_end;
    if (!rawDate || !Number.isFinite(Date.parse(rawDate))) return null;
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      timeZone: rawDate.length === 10 ? "UTC" : undefined,
    }).format(new Date(rawDate));
  }, [displayedPortfolio?.account_info?.statement_period_end]);

  const pricingBasisLabel = isPortfolioLiveQuotesSettling
    ? "Updating live prices…"
    : livePortfolioValuation.isFullyLive
      ? "Live prices"
      : livePortfolioValuation.hasLivePricing
        ? `Live (${livePortfolioValuation.livePricedCount}/${livePortfolioValuation.quotableCount}) · ${statementDateShort ? `Statement ${statementDateShort}` : "Statement"}`
        : statementDateShort
          ? `Statement · ${statementDateShort}`
          : "Saved statement";

  const model = useMemo(
    () => mapPortfolioToDashboardViewModel(livePortfolioData),
    [livePortfolioData],
  );
  const portfolioSharePayload = useMemo(
    () => buildPortfolioSharePayloadFromDashboardModel(model),
    [model],
  );
  const hasShareablePortfolioData = useMemo(
    () =>
      portfolioSharePayload.portfolioValue > 0 ||
      portfolioSharePayload.topHoldings.length > 0 ||
      portfolioSharePayload.allocationMix.length > 0 ||
      portfolioSharePayload.sectorAllocation.length > 0 ||
      portfolioSharePayload.performance.length > 0,
    [portfolioSharePayload],
  );

  const handleSourceChange = useCallback(
    (nextSource: PortfolioSource) => {
      const owner = captureReviewOwner();
      const operation = changeActiveSource(nextSource);
      if (owner) {
        void operation.then(() => authorizeSelectedPortfolioReview(owner, {
          kind: nextSource,
          snapshotId: nextSource === "statement" ? activeStatementSnapshotId : null,
        })).catch(() => undefined);
      }
      void morphyToast.promise(operation, {
        loading: "Changing active portfolio…",
        success: "Active portfolio updated.",
        error: "Could not update the active portfolio. Please try again.",
      });
      return operation;
    },
    [activeStatementSnapshotId, captureReviewOwner, changeActiveSource],
  );

  const handleRefreshPlaid = useCallback(() => {
    void refreshPlaid()
      .then((result) => {
        if (result.needsRelink.length > 0) {
          toast.info("A connected bank needs you to log in again. Open Manage connections to reconnect it.");
          return;
        }
        toast.success(result.refreshed > 0 ? "Your connected accounts are up to date." : "Already up to date.");
      })
      .catch(() => {
        toast.error("Could not refresh your connected accounts.");
      });
  }, [refreshPlaid]);

  const handleStatementSnapshotChange = useCallback(
    (snapshotId: string) => {
      const owner = captureReviewOwner();
      const operation = changeActiveStatementSnapshot(snapshotId);
      if (owner) {
        void operation.then(() => authorizeSelectedPortfolioReview(owner, {
          kind: "statement", snapshotId,
        })).catch(() => undefined);
      }
      void morphyToast.promise(operation, {
        loading: "Changing saved statement…",
        success: "Saved statement updated.",
        error: "Could not update the saved statement. Please try again.",
      });
      return operation;
    },
    [captureReviewOwner, changeActiveStatementSnapshot],
  );

  const handleDeleteStatementSnapshot = useCallback(
    async (snapshotId: string) => {
      if (!snapshotId || isDeletingStatementSnapshot) return;
      setIsDeletingStatementSnapshot(true);
      try {
        await deleteStatementSnapshot(snapshotId);
        toast.success("Statement deleted.");
        setStatementSnapshotDeleteId(null);
      } catch {
        toast.error("Could not delete that statement.");
      } finally {
        setIsDeletingStatementSnapshot(false);
      }
    },
    [deleteStatementSnapshot, isDeletingStatementSnapshot],
  );

  const [plaidLinkError, setPlaidLinkError] = useState<string | null>(null);

  const openPlaidLinkFlow = useCallback(
    async (itemId?: string) => {
      if (!vaultOwnerToken) {
        const msg = "Please unlock your Vault and try again.";
        setPlaidLinkError(msg);
        toast.error(msg);
        return;
      }

      setPlaidLinkError(null);

      if (!itemId) {
        // New connections are sealed in the person's vault: the token and
        // every record go into their encrypted financial memory, never to
        // Hussh's servers (founder decision 2026-09-23).
        setIsLinkingPlaid(true);
        try {
          const result = await connectVaultPlaid({ userId, vaultKey, vaultOwnerToken });
          if (result.status === "connected") {
            setPlaidLinkError(null);
            toast.success(
              result.institutionName
                ? `${result.institutionName} connected.`
                : "Bank connected with Plaid.",
            );
            void reload();
          } else if (result.status === "blocked") {
            setPlaidLinkError(result.reason);
            toast.error(result.reason);
          }
        } catch (error) {
          const msg =
            error instanceof Error && error.message.trim()
              ? error.message.trim()
              : "Could not open Plaid right now. Try again or upload a statement instead.";
          setPlaidLinkError(msg);
          toast.error(msg);
        } finally {
          setIsLinkingPlaid(false);
        }
        return;
      }

      // Repair a sealed connection in place (Plaid update mode).
      setIsLinkingPlaid(true);
      try {
        const result = await relinkVaultPlaid({ userId, vaultKey, vaultOwnerToken, itemId });
        if (result.status === "repaired") {
          setPlaidLinkError(null);
          toast.success("Plaid connection updated.");
          void reload();
        } else if (result.status === "blocked") {
          setPlaidLinkError(result.reason);
          toast.error(result.reason);
        }
      } catch (error) {
        const msg =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : "Could not update this Plaid connection.";
        setPlaidLinkError(msg);
        toast.error(msg);
      } finally {
        setIsLinkingPlaid(false);
      }
    },
    [reload, userId, vaultKey, vaultOwnerToken],
  );

  const sortedHoldingsDraft = useMemo(
    () => [...holdingsDraft].sort(compareHoldingsByMarketValueDesc),
    [holdingsDraft],
  );

  const sourceHoldingRows = useMemo<ManagedHolding[]>(() => {
    const baseRows: ManagedHolding[] =
      activeSource === "statement"
        ? sortedHoldingsDraft
        : [...((displayedPortfolio?.holdings || []) as PortfolioHolding[])]
            .sort(compareHoldingsByMarketValueDesc)
            .map((holding, index) => ({
              ...holding,
              pending_delete: false,
              client_id: `readonly-${activeSource}-${index}`,
            }));
    if (isHoldingsEditing) return baseRows;
    return baseRows
      .map((holding) => {
        const sym = String(holding.symbol || "").trim().toUpperCase();
        return repriceHoldingWithLiveQuote(holding, sym ? portfolioLiveQuotes[sym] : undefined);
      })
      .sort(compareHoldingsByMarketValueDesc);
  }, [activeSource, displayedPortfolio, isHoldingsEditing, portfolioLiveQuotes, sortedHoldingsDraft]);

  const syntheticCashPosition = useMemo(() => {
    if (isHoldingsEditing) return null;
    const cashAmount = model.canonicalModel.totals.cashValue;
    if (!Number.isFinite(cashAmount) || cashAmount <= 0) return null;
    const hasExplicitCash = sourceHoldingRows.some(
      (holding) =>
        !holding.pending_delete &&
        (holding.is_cash_equivalent === true ||
          String(holding.symbol || "").trim().toUpperCase() === "CASH"),
    );
    if (hasExplicitCash) return null;
    const syntheticCashEntry: ManagedHolding = {
      client_id: "synthetic-cash-balance",
      symbol: "CASH",
      name: "Cash & Money Market Sweep",
      quantity: cashAmount,
      price: 1,
      market_value: cashAmount,
      cost_basis: cashAmount,
      unrealized_gain_loss: 0,
      unrealized_gain_loss_pct: 0,
      is_cash_equivalent: true,
      asset_type: "Cash & Cash Equivalents",
      sector: "Cash & Cash Equivalents",
      currency: resolvePortfolioCurrency(displayedPortfolio),
      pending_delete: false,
    };
    return groupHoldingPositions([syntheticCashEntry])[0] ?? null;
  }, [
    displayedPortfolio,
    isHoldingsEditing,
    model.canonicalModel.totals.cashValue,
    sourceHoldingRows,
  ]);

  const syntheticReceivablesPosition = useMemo(() => {
    if (isHoldingsEditing) return null;
    const receivablesBucket = model.canonicalModel.allocation.find(
      (bucket) => bucket.key === "receivables",
    );
    const receivablesAmount = receivablesBucket?.value ?? 0;
    if (!Number.isFinite(receivablesAmount) || receivablesAmount <= 0) return null;
    const syntheticReceivablesEntry: ManagedHolding = {
      client_id: "synthetic-pending-receivables",
      symbol: "RECEIVABLES",
      name: "Pending Receivables & Accrued Dividends",
      quantity: 1,
      price: receivablesAmount,
      market_value: receivablesAmount,
      cost_basis: receivablesAmount,
      unrealized_gain_loss: 0,
      unrealized_gain_loss_pct: 0,
      is_cash_equivalent: false,
      asset_type: "Receivables",
      sector: "Receivables",
      currency: resolvePortfolioCurrency(displayedPortfolio),
      pending_delete: false,
    };
    return groupHoldingPositions([syntheticReceivablesEntry])[0] ?? null;
  }, [displayedPortfolio, isHoldingsEditing, model.canonicalModel.allocation]);

  const allocationFilteredHoldingRows = useMemo(() => {
    const positions = groupHoldingPositions(sourceHoldingRows).sort(
      compareHoldingsByMarketValueDesc,
    );
    if (!selectedAllocationName) {
      const extras = [syntheticCashPosition, syntheticReceivablesPosition].filter(
        (item): item is NonNullable<typeof item> => Boolean(item),
      );
      return extras.length > 0 ? [...positions, ...extras] : positions;
    }
    if (selectedAllocationName === "Receivables") {
      return syntheticReceivablesPosition ? [syntheticReceivablesPosition] : [];
    }
    const selectedSymbols = new Set(
      model.canonicalModel.positions
        .filter((position) => {
          if (selectedAllocationName === "Cash")
            return position.assetBucket === "cash_equivalent";
          if (selectedAllocationName === "Equities")
            return position.assetBucket === "equity";
          if (selectedAllocationName === "Fixed Income")
            return position.assetBucket === "fixed_income";
          if (selectedAllocationName === "Real Assets")
            return position.assetBucket === "real_asset";
          return position.assetBucket === "other";
        })
        .flatMap((position) => [
          position.rawSymbol,
          position.displaySymbol,
          ...position.aliases,
        ])
        .map((symbol) => symbol.trim().toUpperCase())
        .filter(Boolean),
    );

    const filtered = positions.filter((holding) =>
      selectedSymbols.has(
        String(holding.symbol || "")
          .trim()
          .toUpperCase(),
      ),
    );
    // If the user selected the Cash filter and cash is counted in the portfolio total
    // (via account_summary.cash_balance) without an explicit holding row, synthesize a
    // read-only Cash & Sweep row so the Cash tab never says "No results found".
    if (selectedAllocationName === "Cash" && filtered.length === 0 && syntheticCashPosition) {
      return [syntheticCashPosition];
    }
    return filtered;
  }, [
    model.canonicalModel.positions,
    selectedAllocationName,
    sourceHoldingRows,
    syntheticCashPosition,
    syntheticReceivablesPosition,
  ]);

  const mobileHoldingRows = useMemo(() => {
    const query = holdingsSearch.trim().toLowerCase();
    const filtered = !query
      ? allocationFilteredHoldingRows
      : allocationFilteredHoldingRows.filter((holding) =>
          [holding.symbol, holding.name].some((value) =>
            String(value || "")
              .toLowerCase()
              .includes(query),
          ),
        );
    const sorted = [...filtered];
    sorted.sort((a, b) => {
      if (holdingsSortBy === "symbol_asc") {
        return String(a.symbol || "").localeCompare(String(b.symbol || ""));
      }
      if (holdingsSortBy === "gain_pct_desc") {
        const aPct =
          typeof a.unrealized_gain_loss_pct === "number" && Number.isFinite(a.unrealized_gain_loss_pct)
            ? a.unrealized_gain_loss_pct
            : Number.NEGATIVE_INFINITY;
        const bPct =
          typeof b.unrealized_gain_loss_pct === "number" && Number.isFinite(b.unrealized_gain_loss_pct)
            ? b.unrealized_gain_loss_pct
            : Number.NEGATIVE_INFINITY;
        return bPct - aPct;
      }
      if (holdingsSortBy === "gain_usd_desc") {
        const aGain =
          typeof a.unrealized_gain_loss === "number" && Number.isFinite(a.unrealized_gain_loss)
            ? a.unrealized_gain_loss
            : Number.NEGATIVE_INFINITY;
        const bGain =
          typeof b.unrealized_gain_loss === "number" && Number.isFinite(b.unrealized_gain_loss)
            ? b.unrealized_gain_loss
            : Number.NEGATIVE_INFINITY;
        return bGain - aGain;
      }
      return compareHoldingsByMarketValueDesc(a, b);
    });
    return sorted;
  }, [allocationFilteredHoldingRows, holdingsSearch, holdingsSortBy]);

  const equitySectorChartHoldings = useMemo(
    () =>
      model.canonicalModel.positions
        .filter(
          (position) =>
            !position.isCashEquivalent && position.assetBucket === "equity",
        )
        .map((position) => {
          const enriched = tickerSectorLookup.get(
            String(position.displaySymbol || "")
              .trim()
              .toUpperCase(),
          );
          return {
            symbol: position.displaySymbol,
            name: position.name,
            market_value: position.marketValue,
            sector: resolveEquitySectorLabel({
              symbol: position.displaySymbol || position.rawSymbol,
              holdingSector: position.sector,
              tickerSector: enriched?.sector,
              assetType: position.assetType,
              name: position.name,
            }),
            asset_type: position.assetType || undefined,
          };
        }),
    [model.canonicalModel.positions, tickerSectorLookup],
  );

  const nonEquityAllocationChartHoldings = useMemo(
    () =>
      model.canonicalModel.positions
        .filter(
          (position) =>
            position.isCashEquivalent || position.assetBucket !== "equity",
        )
        .map((position) => {
          const enriched = tickerSectorLookup.get(
            String(position.displaySymbol || "")
              .trim()
              .toUpperCase(),
          );
          return {
            symbol: position.displaySymbol,
            name: position.name,
            market_value: position.marketValue,
            sector: classifyNonEquityBucket({
              isCashEquivalent: position.isCashEquivalent,
              assetBucket: position.assetBucket,
              holdingSector: position.sector,
              tickerSector: enriched?.sector,
              assetType: position.assetType,
              name: position.name,
              symbol: position.displaySymbol,
            }),
            asset_type: position.assetType || undefined,
          };
        }),
    [model.canonicalModel.positions, tickerSectorLookup],
  );

  const equitySectorCoveragePct = useMemo(() => {
    const equityPositions = model.canonicalModel.positions.filter(
      (position) =>
        !position.isCashEquivalent && position.assetBucket === "equity",
    );
    if (equityPositions.length === 0) return 1;
    const covered = equityPositions.filter((position) => {
      const enriched = tickerSectorLookup.get(
        String(position.displaySymbol || "")
          .trim()
          .toUpperCase(),
      );
      return Boolean(
        resolveEquitySector({
          symbol: position.displaySymbol || position.rawSymbol,
          holdingSector: position.sector,
          tickerSector: enriched?.sector,
          assetType: position.assetType,
          name: position.name,
        }),
      );
    }).length;
    return covered / equityPositions.length;
  }, [model.canonicalModel.positions, tickerSectorLookup]);

  const hasEquitySectorAllocation = equitySectorChartHoldings.length > 0;
  const hasNonEquityAllocation = nonEquityAllocationChartHoldings.length > 0;

  const statementSnapshotRows = useMemo(() => {
    const metrics = model.summaryMetrics;
    return [
      {
        key: "investment-results",
        label: "Investment Results",
        value: metrics.investmentGainLoss,
      },
      {
        key: "income-period",
        label: "Income (Period)",
        value: metrics.totalIncomePeriod,
      },
      {
        key: "income-ytd",
        label: "Income (YTD)",
        value: metrics.totalIncomeYtd,
      },
      {
        key: "fees",
        label: "Fees",
        value: metrics.totalFees,
      },
      {
        key: "net-deposits-period",
        label: "Net Deposits (Period)",
        value: metrics.netDepositsPeriod,
      },
      {
        key: "net-deposits-ytd",
        label: "Net Deposits (YTD)",
        value: metrics.netDepositsYtd,
      },
    ].filter((row) => typeof row.value === "number");
  }, [model.summaryMetrics]);

  const closeHoldingModal = useCallback(() => {
    setHoldingValidationIssue(null);
    setIsModalOpen(false);
    setEditingHolding(null);
    setEditingHoldingId(null);
  }, []);

  const cancelHoldingsEdit = useCallback(() => {
    const sourceHoldings = (statementEditablePortfolio?.holdings ||
      []) as PortfolioHolding[];
    const { managed, baselineBySource } =
      buildManagedHoldingsFromSource(sourceHoldings);
    baselineBySourceRef.current = baselineBySource;
    setHoldingsDraft(managed);
    closeHoldingModal();
    setSelectedHoldingId(null);
    setEntriesOpenedFrom(null);
    setIsHoldingsEditing(false);
  }, [closeHoldingModal, statementEditablePortfolio]);

  useBackLayer(pathname || KAI_MARKET_PATH, isHoldingsEditing || chartsOpen ? 1 : 0, () => {
    if (chartsOpen) { setChartsOpen(false); return true; }
    if (isSavingHoldings) return true;
    cancelHoldingsEdit();
    return true;
  });

  const openAddHoldingModal = useCallback((seed?: PortfolioHolding) => {
    if (!canEditStatement) {
      toast.info("Plaid holdings are read-only in Finance.");
      return;
    }
    setEditingHolding({
      symbol: seed?.symbol || "",
      name: seed?.name || "",
      security_id: seed?.security_id,
      symbol_cusip: seed?.symbol_cusip,
      identifier_type: seed?.identifier_type,
      account_id: seed?.account_id,
      persistent_account_id: seed?.persistent_account_id,
      source_id: seed?.source_id,
      source_type: seed?.source_type,
      currency: seed?.currency || seed?.iso_currency_code,
      instrument_kind: seed?.instrument_kind,
      asset_type: seed?.asset_type,
      position_side: seed?.position_side,
      is_short: seed?.is_short,
      is_short_position: seed?.is_short_position,
      is_liability_position: seed?.is_liability_position,
      is_cash_equivalent: seed?.is_cash_equivalent,
      quantity: 0,
      price: 0,
      market_value: 0,
      pending_delete: false,
      client_id: createLocalHoldingId(),
    });
    setEditingHoldingId(null);
    setIsModalOpen(true);
  }, [canEditStatement]);

  const persistHoldingsChanges = useCallback(async () => {
    if (!userId || !vaultKey || !statementEditablePortfolio) {
      toast.error("Unlock your Vault to save holdings.");
      return;
    }

    const invalid = findHoldingValidationIssue(holdingsDraft);
    if (invalid) {
      setHoldingValidationIssue(invalid.issue);
      setEditingHolding({ ...invalid.holding, pending_delete: false });
      setEditingHoldingId(invalid.holding.client_id);
      setIsModalOpen(true);
      return;
    }

    setIsSavingHoldings(true);
    try {
      const holdingsForSave = activeHoldings;
      const cashHoldings = holdingsForSave.filter(isCashEquivalentHolding);
      const cashBalance = cashHoldings.length ? cashHoldings.reduce((sum, holding) => sum + Number(holding.market_value), 0) : Number(
        statementEditablePortfolio.account_summary?.cash_balance ??
          statementEditablePortfolio.cash_balance ??
          0,
      );
      const holdingsTotalValue = holdingsForSave.reduce(
        (sum, holding) => sum + Number(holding.market_value || 0),
        0,
      );
      const holdingsIncludeCash = cashHoldings.length > 0;
      const endingValue =
        holdingsTotalValue + (holdingsIncludeCash ? 0 : cashBalance) +
        (statementEditablePortfolio.account_summary?.pending_receivables ?? 0);
      const beginningValueRaw = Number(
        statementEditablePortfolio.account_summary?.beginning_value,
      );
      const beginningValue = Number.isFinite(beginningValueRaw)
        ? beginningValueRaw
        : endingValue;
      const equitiesValue = holdingsForSave
        .filter((holding) => !isCashEquivalentHolding(holding))
        .reduce((sum, holding) => sum + Number(holding.market_value || 0), 0);

      const updatedPortfolioData: PortfolioData = {
        ...statementEditablePortfolio,
        holdings: holdingsForSave,
        account_summary: {
          ...statementEditablePortfolio.account_summary,
          ending_value: endingValue,
          equities_value: equitiesValue,
          cash_balance: cashBalance,
          change_in_value: endingValue - beginningValue,
        },
        total_value: endingValue,
        cash_balance: cashBalance,
      };

      const nowIso = new Date().toISOString();
      const riskBucket = deriveRiskBucket(holdingsForSave as ManagedHolding[]);
      let savedDomainSnapshot: Record<string, unknown> | null = null;
      const result = await PkmWriteCoordinator.saveMergedDomain({
        userId,
        domain: "financial",
        vaultKey,
        vaultOwnerToken: vaultOwnerToken || undefined,
        confirmation: {
          confirmedByUser: true,
          surface: "web",
          source: "kai_dashboard_portfolio_save",
        },
        build: (context) => {
          const existingFinancial =
            (context.currentDomainData as Record<string, unknown> | null) ?? {};
          const nextDomainData = applyStatementHoldingsEdit(
            existingFinancial,
            updatedPortfolioData,
            holdingsEditBaseRef.current || statementEditablePortfolio,
            holdingsEditSnapshotRef.current,
            nowIso,
          );
          savedDomainSnapshot = nextDomainData;
          return {
            domainData: nextDomainData,
            mergeDecision: { merge_mode: "replace_domain" },
            summary: {
              intent_source: "kai_dashboard_holdings",
              has_portfolio: true,
              holdings_count: groupHoldingPositions(holdingsForSave).length,
              last_statement_total_value: endingValue,
              portfolio_risk_bucket: riskBucket,
              risk_bucket: riskBucket,
              domain_contract_version: 2,
              intent_map: [...FINANCIAL_INTENT_MAP],
              last_updated: nowIso,
            },
          };
        },
      });

      if (!result.success) {
        throw new Error("Failed to save holdings");
      }

      const canonicalSavedPortfolio =
        (savedDomainSnapshot ? getStatementPortfolio(savedDomainSnapshot) : null) ??
        updatedPortfolioData;
      const canonicalHoldings = (canonicalSavedPortfolio.holdings ||
        holdingsForSave) as PortfolioHolding[];

      setCachePortfolioData(
        userId,
        canonicalSavedPortfolio as CachedPortfolioData,
      );
      CacheSyncService.onPortfolioUpserted(
        userId,
        canonicalSavedPortfolio as CachedPortfolioData,
      );
      holdingsEditBaseRef.current = canonicalSavedPortfolio;
      lastCommittedHoldingsPortfolioRef.current = {
        snapshotId: activeStatementSnapshotId,
        portfolio: canonicalSavedPortfolio,
      };
      setCommittedHoldingsOverride({
        snapshotId: activeStatementSnapshotId,
        baseRefAtCommit: rawStatementEditablePortfolio,
        portfolio: canonicalSavedPortfolio,
      });
      const { managed, baselineBySource } =
        buildManagedHoldingsFromSource(canonicalHoldings);
      baselineBySourceRef.current = baselineBySource;
      setHoldingsDraft(managed);
      setIsHoldingsEditing(false);
      await reload({ force: true }).catch(() => undefined);
      toast.success("Holdings updated");
    } catch (error) {
      console.error("[DashboardMasterView] Failed to save holdings:", error);
      toast.error("We could not save your holdings. Please try again.");
    } finally {
      setIsSavingHoldings(false);
    }
  }, [
    activeHoldings,
    activeStatementSnapshotId,
    holdingsDraft,
    rawStatementEditablePortfolio,
    reload,
    setCachePortfolioData,
    statementEditablePortfolio,
    userId,
    vaultKey,
    vaultOwnerToken,
  ]);

  const handleDeletePortfolioData = useCallback(async () => {
    if (!userId || !vaultKey || !vaultOwnerToken) {
      toast.error("Unlock your Vault to delete portfolio data.");
      return;
    }

    setIsDeletingImportedData(true);
    try {
      const nowIso = new Date().toISOString();

      if (activeSource === "plaid") {
        const { failed } = await disconnectAllVaultPlaid({ userId, vaultKey, vaultOwnerToken });
        if (failed > 0) {
          throw new Error("Some Plaid connections could not be disconnected.");
        }
        CacheSyncService.onPkmDomainCleared(userId, "financial");
        setDeleteImportedDialogOpen(false);
        toast.success("Plaid connections disconnected and removed.");
        return;
      }

      if (!statementEditablePortfolio) {
        toast.info("There is no statement portfolio to delete.");
        return;
      }

      const clearedPortfolioData: PortfolioData = {
        account_info: statementEditablePortfolio.account_info,
        account_summary: {
          beginning_value: 0,
          ending_value: 0,
          change_in_value: 0,
          cash_balance: 0,
          equities_value: 0,
        },
        holdings: [],
        transactions: [],
        asset_allocation: {
          cash_percent: 0,
          equities_percent: 0,
          bonds_percent: 0,
          other_percent: 0,
          cash_value: 0,
          equities_value: 0,
          bonds_value: 0,
          other_value: 0,
        },
        income_summary: {
          dividends_taxable: 0,
          interest_income: 0,
          total_income: 0,
        },
        realized_gain_loss: {
          short_term_gain: 0,
          long_term_gain: 0,
          net_realized: 0,
        },
        cash_balance: 0,
        total_value: 0,
      };

      const result = await PkmWriteCoordinator.saveMergedDomain({
        userId,
        domain: "financial",
        vaultKey,
        vaultOwnerToken,
        confirmation: {
          confirmedByUser: true,
          surface: "web",
          source: "kai_dashboard_portfolio_clear",
        },
        build: (context) => {
          const existingFinancial =
            (context.currentDomainData as Record<string, unknown> | null) ?? {};
          const existingDocumentsRaw = existingFinancial.documents;
          const existingDocuments =
            existingDocumentsRaw &&
            typeof existingDocumentsRaw === "object" &&
            !Array.isArray(existingDocumentsRaw)
              ? ({
                  ...(existingDocumentsRaw as Record<string, unknown>),
                } as Record<string, unknown>)
              : {};
          const existingSourcesRaw = existingFinancial.sources;
          const existingSources =
            existingSourcesRaw &&
            typeof existingSourcesRaw === "object" &&
            !Array.isArray(existingSourcesRaw)
              ? ({
                  ...(existingSourcesRaw as Record<string, unknown>),
                } as Record<string, unknown>)
              : {};

          const nextFinancialDomain = {
            ...existingFinancial,
            schema_version: 3,
            domain_intent: {
              primary: "financial",
              source: "domain_registry_prepopulate",
              contract_version: 2,
              updated_at: nowIso,
            },
            sources: {
              ...existingSources,
              active_source: hasPlaidConnections ? "plaid" : "statement",
              statement: {
                source_type: "statement",
                source_label: "Statement",
                is_editable: true,
                active_snapshot_id: null,
                snapshot_count: 0,
                snapshots: [],
                updated_at: nowIso,
              },
            },
            portfolio: {
              ...clearedPortfolioData,
              domain_intent: {
                primary: "financial",
                secondary: "portfolio",
                source: "kai_dashboard_delete_import",
                captured_sections: [
                  "account_info",
                  "account_summary",
                  "holdings",
                  "documents",
                ],
                updated_at: nowIso,
              },
            },
            documents: {
              ...existingDocuments,
              schema_version: 1,
              statements: [],
              documents_count: 0,
              last_statement_end: null,
              last_brokerage: null,
              parse_fallback_last_import: null,
              sparse_sections_last_import: [],
              last_updated: nowIso,
              domain_intent: {
                primary: "financial",
                secondary: "documents",
                source: "kai_dashboard_delete_import",
                updated_at: nowIso,
              },
            },
            updated_at: nowIso,
          };

          return {
            domainData: nextFinancialDomain as Record<string, unknown>,
            mergeDecision: {
              merge_mode: "replace_domain",
              target_domain: "financial",
            },
            summary: {
              intent_source: "kai_dashboard_delete_import",
              has_portfolio: false,
              holdings_count: 0,
              attribute_count: 0,
              item_count: 0,
              investable_positions_count: 0,
              cash_positions_count: 0,
              allocation_coverage_pct: 0,
              parser_quality_score: 0,
              last_statement_total_value: 0,
              documents_count: 0,
              last_statement_end: null,
              last_brokerage: null,
              parse_fallback_last_import: null,
              sparse_sections_last_import: [],
              domain_contract_version: 2,
              intent_map: [...FINANCIAL_INTENT_MAP],
              last_updated: nowIso,
            },
          };
        },
      });

      if (!result.success) {
        throw new Error("Failed to delete statement portfolio data");
      }

      CacheSyncService.onPkmDomainCleared(userId, "financial");
      baselineBySourceRef.current = new Map();
      setHoldingsDraft([]);
      setDeleteImportedDialogOpen(false);
      toast.success("Statement portfolio deleted.");
      await reload();

      if (hasPlaidConnections) {
        await changeActiveSource("plaid").catch(() => undefined);
      } else if (typeof onReupload === "function") {
        onReupload();
      }
    } catch (error) {
      console.error(
        "[DashboardMasterView] Failed to delete portfolio data:",
        error,
      );
      toast.error("We could not delete portfolio data. Please try again.");
    } finally {
      setIsDeletingImportedData(false);
    }
  }, [
    activeSource,
    changeActiveSource,
    hasPlaidConnections,
    onReupload,
    reload,
    statementEditablePortfolio,
    userId,
    vaultKey,
    vaultOwnerToken,
  ]);

  const handleEditHolding = useCallback(
    (holdingId: string) => {
      const row = holdingsDraft.find(
        (holding) => holding.client_id === holdingId,
      );
      if (!row) return;
      if (row.pending_delete) {
        toast.info("Restore this holding before editing.");
        return;
      }
      setHoldingValidationIssue(null);
      setEditingHolding({ ...row, pending_delete: false });
      setEditingHoldingId(holdingId);
      setIsModalOpen(true);
    },
    [holdingsDraft],
  );

  const handleSaveHolding = useCallback(
    (updatedHolding: PortfolioHolding) => {
      const quantity = Number(updatedHolding.quantity);
      const price = Number(updatedHolding.price);
      const marketValue = Number(updatedHolding.market_value);

      const issue = holdingValueIssue(updatedHolding);
      if (issue) { setHoldingValidationIssue(issue); return; }

      const oldEntry = holdingsDraft.find(row => row.client_id === editingHoldingId);
      const normalizedHolding: PortfolioHolding = prepareHoldingEntryEdit({
        ...updatedHolding,
        quantity,
        price,
        market_value: marketValue,
      }, oldEntry || editingHolding, holdingsDraft);

      setHoldingsDraft((prev) => {
        const next = [...prev];
        const targetIndex = editingHoldingId
          ? next.findIndex((holding) => holding.client_id === editingHoldingId)
          : -1;

        if (targetIndex >= 0) {
          const existing = next[targetIndex];
          if (!existing) return next;
          next[targetIndex] = {
            ...existing,
            ...normalizedHolding,
            pending_delete: false,
            client_id: existing.client_id,
            source_key: existing.source_key,
          };
        } else {
          next.push({
            ...normalizedHolding,
            pending_delete: false,
            client_id: createLocalHoldingId(),
          });
        }
        return next;
      });
      closeHoldingModal();
    },
    [closeHoldingModal, editingHoldingId, editingHolding, holdingsDraft],
  );

  const handleToggleDeleteHolding = useCallback((holdingId: string) => {
    setHoldingsDraft((prev) =>
      prev.map((holding) =>
        holding.client_id === holdingId
          ? { ...holding, pending_delete: !holding.pending_delete }
          : holding,
      ),
    );
  }, []);

  const holdingsTableDenominator = useMemo(
    () =>
      holdingsTotalForWeights(
        syntheticCashPosition ? [...sourceHoldingRows, syntheticCashPosition] : sourceHoldingRows,
      ),
    [sourceHoldingRows, syntheticCashPosition],
  );

  const selectedHolding = useMemo(() => {
    const holding =
      syntheticCashPosition && selectedHoldingId === syntheticCashPosition.client_id
        ? syntheticCashPosition
        : groupHoldingPositions(sourceHoldingRows).find((row) => row.client_id === selectedHoldingId);
    return holding ? toHoldingViewModel(holding, holdingsTableDenominator, {
      source: activeSource === "statement" ? "Statement" : "Linked account",
      valuationKind: activeSource === "statement" ? "statement" : "linked",
      statementAsOf: activeSource === "statement" ? displayedPortfolio?.account_info?.statement_period_end : null,
    }) : null;
  }, [sourceHoldingRows, selectedHoldingId, holdingsTableDenominator, activeSource, displayedPortfolio, syntheticCashPosition]);
  const selectedEntries = useMemo(() => {
    const position =
      syntheticCashPosition && selectedHoldingId === syntheticCashPosition.client_id
        ? syntheticCashPosition
        : groupHoldingPositions(sourceHoldingRows).find(row => row.client_id === selectedHoldingId);
    return (position?.entries ?? []).map(row => toHoldingViewModel(row, holdingsTableDenominator));
  }, [sourceHoldingRows, selectedHoldingId, holdingsTableDenominator, syntheticCashPosition]);
  const loadHoldingHistory = useStockHistoryLoader(userId);
  // Re-read on each open so a holding agrees with the latest analysis saved in Stocks.
  const savedStockDecisions = useSavedStockDecisions(userId, vaultKey, selectedHoldingId);
  const selectedSavedDecision = savedDecisionForSymbol(savedStockDecisions, selectedHolding?.symbol);

  const openHoldingEntries = useCallback((holdingId: string) => {
    setSelectedHoldingId(holdingId);
    setEntriesOpenedFrom("list");
  }, []);
  const showManageEntries = canEditStatement && isHoldingsEditing;
  const holdingsTableColumns = useMemo<ColumnDef<ManagedHolding>[]>(() => {
    return holdingTableColumns(
      holdingsTableDenominator,
      showManageEntries ? openHoldingEntries : undefined,
      statementDateShort,
    );
  }, [
    holdingsTableDenominator,
    openHoldingEntries,
    showManageEntries,
    statementDateShort,
  ]);

  const handleSharePortfolioPdf = useCallback(async () => {
    if (isSharingPortfolioPdf || !hasShareablePortfolioData) return;

    setIsSharingPortfolioPdf(true);
    try {
      const result = await exportPortfolioPdf(portfolioSharePayload, {
        source: activeSource === "statement" ? "Statement" : "Plaid",
        period: model.hero.statementPeriod || "Current portfolio snapshot",
        positions: groupHoldingPositions(livePortfolioData.holdings ?? []),
        ...overviewFacts(model, displayedPortfolio),
      });
      if (result === "download") {
        toast.success("Portfolio PDF exported.");
      } else {
        toast.success("Portfolio PDF shared.");
      }
    } catch (error) {
      const message = String((error as Error)?.message || "").toLowerCase();
      if (
        message.includes("cancel") ||
        message.includes("cancelled") ||
        message.includes("canceled")
      ) {
        return;
      }
      console.error(
        "[DashboardMasterView] Failed to share portfolio PDF:",
        error,
      );
      toast.error("Could not share portfolio PDF.");
    } finally {
      setIsSharingPortfolioPdf(false);
    }
  }, [activeSource, displayedPortfolio, livePortfolioData, model, hasShareablePortfolioData, isSharingPortfolioPdf, portfolioSharePayload]);

  const sourceDisplayLabel =
    activeSource === "statement" ? "Statement" : "Plaid";
  const dashboardVoiceSurfaceMetadata = useMemo(() => {
    const sections = [
      {
        id: "source_overview",
        title: "Source overview",
        purpose:
          "Shows the active portfolio source, current value, and performance evidence.",
      },
      {
        id: "allocation",
        title: "Allocation",
        purpose:
          "Shows real portfolio composition and can focus the visible holdings.",
      },
      {
        id: "holdings",
        title: "Holdings",
        purpose:
          "Shows current holdings, editability, and source-specific holding actions.",
      },
      {
        id: "detail",
        title: "Portfolio detail",
        purpose:
          "Shows additional evidence only when the active source has enough reliable data.",
      },
    ];
    const actions = [
      {
        id: "kai.portfolio.connect_plaid",
        label: hasPlaidConnections
          ? "Connect another brokerage"
          : "Connect Plaid",
        purpose: "Starts or updates the Plaid brokerage connection flow.",
        voiceAliases: ["connect plaid", "connect brokerage"],
      },
      {
        id: "kai.portfolio.refresh_plaid",
        label: "Refresh Plaid",
        purpose: "Refreshes the current brokerage snapshot from Plaid.",
        voiceAliases: ["refresh plaid", "refresh brokerage"],
      },
      {
        id: "kai.portfolio.share_pdf",
        label: "Share portfolio PDF",
        purpose: "Exports the current portfolio view as a shareable PDF.",
        voiceAliases: ["share portfolio pdf", "export pdf"],
      },
      ...(onReupload
        ? [
            {
              id: "kai.portfolio.import_statement",
              label: "Import portfolio",
              purpose:
                "Opens portfolio import to add a statement or brokerage.",
              voiceAliases: ["import portfolio", "upload statement"],
            },
          ]
        : []),
      ...(canDeletePortfolio
        ? [
            {
              id: "kai.portfolio.delete_portfolio",
              label: "Delete portfolio",
              purpose:
                activeSource === "plaid"
                  ? "Disconnects the Plaid brokerage portfolio and removes the local mirror."
                  : "Deletes the imported statement portfolio from Finance.",
              voiceAliases: ["delete portfolio", "delete imported data"],
            },
          ]
        : []),
    ];
    const controls = [
      {
        id: "share_portfolio_pdf",
        label: "Share portfolio PDF",
        purpose: "Exports the current portfolio as a shareable PDF.",
        actionId: "kai.portfolio.share_pdf",
        role: "button",
        voiceAliases: ["share portfolio pdf", "share pdf"],
      },
      {
        id: "connect_plaid",
        label: hasPlaidConnections
          ? "Connect another brokerage"
          : "Connect Plaid",
        purpose: "Starts or updates the Plaid brokerage connection flow.",
        actionId: "kai.portfolio.connect_plaid",
        role: "button",
        voiceAliases: ["connect plaid", "connect brokerage"],
      },
      ...(onReupload
        ? [
            {
              id: "import_portfolio",
              label: "Import portfolio",
              purpose:
                "Opens portfolio import to add a statement or brokerage.",
              actionId: "kai.portfolio.import_statement",
              role: "button",
            },
          ]
        : []),
      ...(canDeletePortfolio
        ? [
            {
              id: "delete_imported_data",
              label: "Delete portfolio",
              purpose:
                activeSource === "plaid"
                  ? "Disconnects the Plaid brokerage portfolio and removes the local mirror."
                  : "Deletes the imported statement portfolio from Finance.",
              actionId: "kai.portfolio.delete_portfolio",
              role: "button",
            },
          ]
        : []),
      ...(!canEditStatement
        ? [
            {
              id: "refresh_plaid",
              label: "Refresh Plaid",
              purpose: "Refreshes the current Plaid brokerage snapshot.",
              actionId: "kai.portfolio.refresh_plaid",
              role: "button",
            },
          ]
        : []),
    ];

    const visibleModules = displayedPortfolio
      ? section === "overview"
        ? ["Portfolio value", "Portfolio review", "Sharing", "Portfolio mix", "Holdings"]
        : ["Performance", "Allocation", "Current holdings", "Portfolio detail"]
      : ["Portfolio setup"];

    return {
      screenId: "kai_portfolio_dashboard",
      title: "Portfolio",
      purpose:
        "This screen is the holdings workspace for source switching, portfolio context, and optimization.",
      primaryEntity: sourceDisplayLabel,
      // `primary_entity` is redacted at the trust boundary because several
      // surfaces fill it with a person's name or email, so One knew it was on
      // Portfolio but could not say which one. This names the screen's subject
      // explicitly: the source label is a fixed "Statement" | "Plaid" literal,
      // never an institution or account identifier, so it is safe to say out
      // loud. Holdings and values deliberately stay behind the boundary.
      spokenSubject: displayedPortfolio
        ? `Portfolio, ${sourceDisplayLabel} source`
        : "Portfolio setup",
      sections,
      actions,
      controls,
      concepts: [
        {
          id: "portfolio",
          label: "Portfolio",
          explanation:
            "Portfolio is the holdings workspace for source switching, imported data, and optimization context.",
          aliases: ["portfolio", "holdings", "portfolio dashboard"],
        },
      ],
      activeSection: displayedPortfolio ? "Portfolio" : "Portfolio setup",
      activeTab: null,
      visibleModules,
      focusedWidget: displayedPortfolio ? "Performance" : "Portfolio setup",
      availableActions: actions.map((action) => action.label),
      activeControlId: activeVoiceControlId,
      lastInteractedControlId: lastVoiceControlId,
      busyOperations: [
        ...(isSourcesLoading ? ["portfolio_sources_load"] : []),
        ...(isChangingSource ? ["portfolio_source_change"] : []),
        ...(isChangingStatementSnapshot ? ["portfolio_statement_change"] : []),
        ...(isPlaidRefreshing ? ["plaid_refresh"] : []),
        ...(isLinkingPlaid ? ["plaid_link"] : []),
        ...(isSavingHoldings ? ["holdings_save"] : []),
        ...(isDeletingImportedData ? ["delete_imported_data"] : []),
        ...(isDeletingStatementSnapshot ? ["delete_statement_snapshot"] : []),
        ...(isSharingPortfolioPdf ? ["portfolio_share_pdf"] : []),
      ],
      screenMetadata: {
        source_label: sourceDisplayLabel,
        active_source: activeSource,
        allocation_filter: selectedAllocationName,
        has_displayed_portfolio: Boolean(displayedPortfolio),
        holdings_count: displayedPortfolio?.holdings?.length || 0,
        investable_holdings_count: model.hero.investableHoldingsCount,
        total_value: model.hero.totalValue,
        has_plaid_connections: hasPlaidConnections,
        plaid_connected_institution_count:
          plaidStatus?.aggregate?.item_count || 0,
        statement_snapshot_count: statementSnapshots.length,
        can_edit_statement: canEditStatement,
        plaid_refreshing: isPlaidRefreshing,
        plaid_view: isPlaidView,
        sync_status: freshness?.syncStatus || null,
        last_synced_at: freshness?.lastSyncedAt || null,
      },
    };
  }, [
    activeVoiceControlId,
    activeSource,
    canDeletePortfolio,
    canEditStatement,
    displayedPortfolio,
    freshness?.lastSyncedAt,
    freshness?.syncStatus,
    hasPlaidConnections,
    isDeletingImportedData,
    isDeletingStatementSnapshot,
    isChangingSource,
    isChangingStatementSnapshot,
    isLinkingPlaid,
    isPlaidView,
    isPlaidRefreshing,
    isSavingHoldings,
    isSharingPortfolioPdf,
    isSourcesLoading,
    lastVoiceControlId,
    model.hero.investableHoldingsCount,
    model.hero.totalValue,
    plaidStatus?.aggregate?.item_count,
    sourceDisplayLabel,
    statementSnapshots.length,
    selectedAllocationName, onReupload, section,
  ]);
  usePublishVoiceSurfaceMetadata(dashboardVoiceSurfaceMetadata);

  const deletePortfolioDialog = (
    <NativeFinanceReactOnly><AlertDialog
      open={deleteImportedDialogOpen}
      onOpenChange={(open) => {
        if (isDeletingImportedData) return;
        setDeleteImportedDialogOpen(open);
      }}
    >
      <TaskAlertDialogContent taskSize="confirm" data-one-type-scale="16-14-12">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {activeSource === "plaid"
              ? "Delete Plaid portfolio?"
              : "Delete statement portfolio?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {activeSource === "plaid"
              ? "This disconnects the Plaid brokerage portfolio and removes the local portfolio mirror from your Vault. Profile and consent data are kept."
              : "This removes imported holdings and statement snapshots from your Vault. Profile and consent data are kept."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel size="action" disabled={isDeletingImportedData}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={isDeletingImportedData}
            variant="destructive"
            size="flow"
            onClick={(event) => {
              event.preventDefault();
              void handleDeletePortfolioData();
            }}
          >
            {isDeletingImportedData ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                Deleting...
              </>
            ) : (
              "Delete Portfolio"
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </TaskAlertDialogContent>
    </AlertDialog></NativeFinanceReactOnly>
  );
  const statementSnapshotToDelete =
    statementSnapshots.find(
      (snapshot) => snapshot.id === statementSnapshotDeleteId,
    ) ?? null;
  const deleteStatementSnapshotDialog = (
    <NativeFinanceReactOnly><AlertDialog
      open={Boolean(statementSnapshotDeleteId)}
      onOpenChange={(open) => {
        if (isDeletingStatementSnapshot) return;
        if (!open) setStatementSnapshotDeleteId(null);
      }}
    >
      <TaskAlertDialogContent taskSize="confirm" data-one-type-scale="16-14-12">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete saved statement?</AlertDialogTitle>
          <AlertDialogDescription>
            This removes{" "}
            <span className="[overflow-wrap:anywhere]">
              {statementSnapshotToDelete?.label || "this statement"}
            </span>{" "}
            from your saved portfolio history. Your other saved statements and
            connected brokerages are kept.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel size="action" disabled={isDeletingStatementSnapshot}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={isDeletingStatementSnapshot || !statementSnapshotDeleteId}
            variant="destructive"
            size="flow"
            onClick={(event) => {
              event.preventDefault();
              if (statementSnapshotDeleteId) {
                void handleDeleteStatementSnapshot(statementSnapshotDeleteId);
              }
            }}
          >
            {isDeletingStatementSnapshot ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                Deleting...
              </>
            ) : (
              "Delete statement"
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </TaskAlertDialogContent>
    </AlertDialog></NativeFinanceReactOnly>
  );

  const renderContent = () => {
  if (isSourcesLoading && !displayedPortfolio) {
    return (
      <div className={cn(financeStyles.detail, "w-full min-w-0 max-w-full")}>
        <KaiWorkspaceHeader
          workspace="portfolio"
          title="Portfolio"
          description="Preparing your portfolio sources."
          actions={section === "overview" ? <FinanceSharingHistoryAction open={presentationView === "history"} onOpenChange={value => setPresentationView(value ? "history" : null)} /> : undefined}
        />
        <AppPageContentRegion>
          <SurfaceCard className="w-full">
            <SurfaceCardContent className="flex items-center justify-center gap-3 p-4 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading portfolio sources...
            </SurfaceCardContent>
          </SurfaceCard>
        </AppPageContentRegion>
      </div>
    );
  }

  if (!displayedPortfolio && section === "analysis") {
    return (
      <div className={cn(financeStyles.detail, "w-full min-w-0 max-w-full")}>
        <KaiWorkspaceHeader workspace="portfolio" title="Portfolio analysis" />
        <AppPageContentRegion className="space-y-3">
          <p className={financeStyles.description}>Add investment holdings to see portfolio charts.</p>
        </AppPageContentRegion>
      </div>
    );
  }

  if (!displayedPortfolio) {
    const sourceOptions = (
      <SettingsGroup
        embedded
        separatorInset
        testId="portfolio-source-options"
      >
        {plaidConfigured === true ? (
        <SettingsRow
          icon={Building2}
          iconTone="blue"
          title={
            isLinkingPlaid
              ? "Opening Plaid connection"
              : "Bank account (via Plaid)"
          }
          description="Read-only account sync"
          onClick={() =>
            void openPlaidLinkFlow()
          }
          disabled={isLinkingPlaid}
          chevron={!isLinkingPlaid}
          trailing={
            isLinkingPlaid ? (
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            ) : undefined
          }
          testId="portfolio-source-connect-plaid"
        />
        ) : null}
        <SettingsRow
          icon={FileUp}
          iconTone="accent"
          title="Upload a statement"
          description="PDF or CSV from your brokerage"
          onClick={onReupload}
          chevron
          testId="portfolio-source-upload-statement"
        />
      </SettingsGroup>
    );
    return (
      <div className={cn(financeStyles.detail, "w-full min-w-0 max-w-full")}>
        <KaiWorkspaceHeader
          workspace="portfolio"
          title="Portfolio"
          description="Choose how you want to begin."
        />
        <AppPageContentRegion className="space-y-3">
          {sourceOptions}
          {section === "overview" ? <FinancePortfolioSharing presentation={presentation} /> : null}
          {deletePortfolioDialog}
          {deleteStatementSnapshotDialog}
        </AppPageContentRegion>
      </div>
    );
  }

  if (section === "overview") {
    const statement = statementSnapshots.find(snapshot => snapshot.id === activeStatementSnapshotId);
    const statementBalanceDate = formatStatementBalanceDate(
      statement,
      displayedPortfolio.account_info?.statement_period_end,
    );
    const isLiveRepriced = livePortfolioValuation.hasLivePricing;
    const isFullyLive = livePortfolioValuation.isFullyLive && !isPortfolioLiveQuotesSettling;
    const resolvedImportLabel = portfolioImportLabel(
      activeSource,
      statementSnapshots,
      activeStatementSnapshotId,
      livePortfolioData,
    );
    const overviewSourceLabel = isFullyLive ? "Live" : "Portfolio";
    const statementPricedTickers = isLiveRepriced
      ? (livePortfolioData.holdings || [])
          .filter((h) => !h.is_cash_equivalent && h.price_basis !== "live" && String(h.symbol || "").trim())
          .map((h) => String(h.symbol || "").trim().toUpperCase())
          .filter((sym, idx, arr) => arr.indexOf(sym) === idx)
      : [];
    const statementReportedTotal =
      displayedPortfolio.account_summary?.ending_value ?? displayedPortfolio.total_value ?? null;
    const mixedLiveNote =
      isLiveRepriced && !livePortfolioValuation.isFullyLive && livePortfolioValuation.quotableCount > 0
        ? `Live prices for ${livePortfolioValuation.livePricedCount} of ${livePortfolioValuation.quotableCount} holdings`
        : "Live market prices";
    const liveReconciliationSummary =
      isLiveRepriced && statementReportedTotal && Math.abs(model.hero.totalValue - statementReportedTotal) >= 1 ? (
        <details className="mt-1 inline-block text-xs text-muted-foreground" data-testid="portfolio-live-reconciliation">
          <summary className="cursor-pointer font-medium text-foreground/80 hover:text-foreground">
            Compare live vs statement ({formatSavedPortfolioMoney(statementReportedTotal, portfolioCurrency)})
          </summary>
          <p className="mt-1 leading-relaxed">
            Statement total ({statementBalanceDate}):{" "}
            <strong>{formatSavedPortfolioMoney(statementReportedTotal, portfolioCurrency)}</strong> · Current live estimate:{" "}
            <strong>{formatSavedPortfolioMoney(model.hero.totalValue, portfolioCurrency)}</strong>
            {statementPricedTickers.length > 0
              ? `. Priced at statement value (${statementPricedTickers.length}): ${statementPricedTickers.slice(0, 8).join(", ")}${statementPricedTickers.length > 8 ? ` +${statementPricedTickers.length - 8} more` : ""}.`
              : ". All holdings priced with live quotes."}
          </p>
        </details>
      ) : null;
    const balanceDate = isPortfolioLiveQuotesSettling
      ? activeSource === "plaid"
        ? <>Updating live prices… · <PortfolioPlaidSyncDate syncedAt={freshness?.lastSyncedAt ?? null} /></>
        : `Updating live prices… · ${statementBalanceDate}`
      : activeSource === "plaid"
        ? isLiveRepriced
          ? <><span className="block">{mixedLiveNote} · <PortfolioPlaidSyncDate syncedAt={freshness?.lastSyncedAt ?? null} /></span>{liveReconciliationSummary}</>
          : <PortfolioPlaidSyncDate syncedAt={freshness?.lastSyncedAt ?? null} />
        : isLiveRepriced
          ? <><span className="block">{mixedLiveNote} · {statementBalanceDate}</span>{liveReconciliationSummary}</>
          : statementBalanceDate;
    return (
      <div className={cn(financeStyles.detail, "w-full min-w-0 max-w-full")}>
        <KaiWorkspaceHeader
          workspace="portfolio"
          title="Portfolio"
        />
        <AppPageContentRegion className="min-w-0 max-w-full space-y-4">
          <PortfolioOverview
            model={model}
            portfolio={livePortfolioData}
            source={overviewSourceLabel}
            importLabel={resolvedImportLabel}
            onImport={onReupload}
            briefing={<PortfolioBriefing
              review={portfolioReview.review}
              model={model ?? portfolioReview.input?.model}
              preferences={portfolioReview.input?.preferences}
              netDeposits={activeSource === "statement" ? model.summaryMetrics.netDepositsPeriod : null}
              reviewing={portfolioReview.state.status === "reviewing"}
              onOpen={() => router.push(buildKaiPortfolioSectionRoute("analysis"))}
            />}
            sharing={<FinancePortfolioSharing presentation={presentation} model={model} source={{ kind: activeSource, snapshotId: activeSource === "statement" ? activeStatementSnapshotId : null }} />}
            period={balanceDate}
            onOpenSection={section => router.push(buildKaiPortfolioSectionRoute(section))}
            action={<PortfolioReportAction presentation={presentation} className={financeStyles.portfolioHeroReportAction} model={model} source={sourceDisplayLabel} period={model.hero.statementPeriod || "Current portfolio snapshot"}
              disabled={!hasShareablePortfolioData} busy={isSharingPortfolioPdf} onExport={() => void handleSharePortfolioPdf()} />}
          />

          {deletePortfolioDialog}
          {deleteStatementSnapshotDialog}
        </AppPageContentRegion>
      </div>
    );
  }

  const detailTitle = {
    holdings: "Holdings",
    allocation: "Allocation",
    performance: "Performance",
    sources: "Portfolio source",
    analysis: "Portfolio analysis",
  }[section];

  return (
    <div className={cn(financeStyles.detail, "w-full min-w-0 max-w-full")}>
      <KaiWorkspaceHeader
        workspace="portfolio"
        title={detailTitle}
        titleVisuallyHidden={section !== "performance" && section !== "sources"}
        actions={
          section === "sources"
            ? undefined
            : <PortfolioReportAction presentation={presentation} model={model} source={sourceDisplayLabel} period={model.hero.statementPeriod || "Current portfolio snapshot"} sharingSource={{ kind: activeSource, snapshotId: activeSource === "statement" ? activeStatementSnapshotId : null }}
                disabled={!hasShareablePortfolioData} busy={isSharingPortfolioPdf} onExport={() => void handleSharePortfolioPdf()} />
        }
        actionsInlineMobile
      />
      <AppPageContentRegion className="min-w-0 max-w-full space-y-4">
        {section === "sources" ? (
          <PortfolioSourceSwitcher
            activeSource={activeSource}
            availableSources={availableSources}
            freshness={freshness}
            onSourceChange={handleSourceChange}
            statementSnapshots={statementSnapshots}
            activeStatementSnapshotId={activeStatementSnapshotId}
            onStatementSnapshotChange={handleStatementSnapshotChange}
            onDeleteStatementSnapshot={(snapshotId) =>
              setStatementSnapshotDeleteId(snapshotId)
            }
            onRefreshPlaid={
              hasPlaidConnections ? () => handleRefreshPlaid() : undefined
            }
            onManageConnections={
              plaidConfigured !== false
                ? () => void openPlaidLinkFlow()
                : undefined
            }
            onImportStatement={onReupload}
            onDeletePortfolio={
              canDeletePortfolio
                ? () => setDeleteImportedDialogOpen(true)
                : undefined
            }
            canChangePortfolioSource={canChangePortfolioSource}
            isChangingSource={isChangingSource}
            isChangingStatementSnapshot={isChangingStatementSnapshot}
            isRefreshing={isPlaidRefreshing}
            isLinkingPlaid={isLinkingPlaid}
            plaidError={plaidLinkError}
            isDeletingPortfolio={isDeletingImportedData}
            isDeletingStatementSnapshot={isDeletingStatementSnapshot}
          />
        ) : null}

        {sourcesError ? (
          <SurfaceCard tone="warning">
            <SurfaceCardContent className="p-4 text-sm text-muted-foreground">
              {sourcesError}
            </SurfaceCardContent>
          </SurfaceCard>
        ) : null}

        {section === "analysis" ? (
          <AdvisorReviewHub
            model={model}
            source={portfolioSource}
            portfolioReview={portfolioReview}
          />
        ) : null}

        {section === "performance" ? (
          <section className="space-y-4">
            <PerformanceStrip
              value={model.hero.totalValue}
              sinceBought={sinceBought(model.canonicalModel.positions)}
              invested={overviewFacts(model, displayedPortfolio).invested}
              cash={overviewFacts(model, displayedPortfolio).cash}
              period={model.hero.statementPeriod || "Current portfolio snapshot"}
              currency={portfolioCurrency}
            />
            {model.quality.historyReady && model.history.length >= 2 ? (
              <SurfaceCard className="min-w-0">
                <SurfaceCardContent className="p-4">
                  <PortfolioHistoryChart
                    data={model.history}
                    height={220}
                    currency={portfolioCurrency}
                    formatValue={(value, compact) =>
                      formatSavedPortfolioMoney(value, portfolioCurrency, compact)
                    }
                  />
                </SurfaceCardContent>
              </SurfaceCard>
            ) : null}
            <div className={cn(financeStyles.description, "flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4")}>
              <span>
                {model.hero.holdingsCount} positions
                {portfolioSource.kind === "plaid" && freshness?.lastSyncedAt
                  ? ` · Last synced ${new Date(freshness.lastSyncedAt).toLocaleString()}`
                  : ""}
              </span>
              <span>{model.hero.statementPeriod || "Current portfolio snapshot"}</span>
            </div>
          </section>
        ) : null}

        <div className="space-y-5">
          {section === "allocation" ? (
            <SurfaceCard className="gap-0">
              <AllocationSection title="Asset mix" embedded>
                <PortfolioAllocationBreakdown
                  data={model.allocation}
                  totalValue={model.hero.totalValue}
                  currency={portfolioCurrency}
                  selectedName={selectedAllocationName}
                  onSelectionChange={setSelectedAllocationName}
                />
              </AllocationSection>
              {hasEquitySectorAllocation ? (
                <SectorAllocationChart
                  embedded
                  className="min-w-0"
                  holdings={equitySectorChartHoldings}
                  currency={portfolioCurrency}
                  title="Equity sectors"
                  subtitle={equitySectorCoveragePct < 1 ? "Some equity holdings have no sector listed." : undefined}
                />
              ) : null}
              {hasNonEquityAllocation ? (
                <SectorAllocationChart
                  embedded
                  className="min-w-0"
                  holdings={nonEquityAllocationChartHoldings}
                  currency={portfolioCurrency}
                  title="Other assets"
                />
              ) : null}
            </SurfaceCard>
          ) : null}

          {section === "holdings" ? (
            <section className="min-w-0 space-y-4">
              <div className="flex min-h-10 items-center justify-between gap-3 px-0.5">
                <div>
                  <h2 data-one-type-role="heading" className="text-one-heading font-semibold text-foreground">
                    {isPlaidView ? "Brokerage holdings" : "Current holdings"}
                  </h2>
                  {!canEditStatement ? (
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Read-only brokerage snapshot
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  {isHoldingsEditing ? (
                    <>
                      <MorphyButton
                        variant="none"
                        effect="fade"
                        size="sm"
                        onClick={cancelHoldingsEdit}
                      >
                        Cancel
                      </MorphyButton>
                      <MorphyButton
                        variant="none"
                        effect="fade"
                        size="sm"
                        onClick={() => openAddHoldingModal()}
                        data-voice-control-id="add_holding"
                      >
                        <Icon icon={Plus} size="sm" className="mr-1" />
                        Add
                      </MorphyButton>
                    </>
                  ) : canEditStatement ? (
                    <MorphyButton
                      variant="none"
                      effect="fade"
                      size="sm"
                      onClick={() => {
                        const committed = lastCommittedHoldingsPortfolioRef.current;
                        holdingsEditBaseRef.current =
                          committed && committed.snapshotId === activeStatementSnapshotId
                            ? committed.portfolio
                            : statementEditablePortfolio;
                        holdingsEditSnapshotRef.current = activeStatementSnapshotId;
                        setIsHoldingsEditing(true);
                      }}
                    >
                      Edit
                    </MorphyButton>
                  ) : null}
                </div>
              </div>

              {isHoldingsEditing ? (
                <SurfaceInset className="px-4 py-3 text-[12px] leading-5 text-muted-foreground">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-foreground">
                        Change summary
                      </span>
                      <span
                        className={cn(
                          portfolioChipClassName,
                          holdingsChangeSummary.added > 0
                            ? portfolioChipTones.green
                            : portfolioChipTones.neutral,
                        )}
                      >
                        Added: {holdingsChangeSummary.added}
                      </span>
                      <span
                        className={cn(
                          portfolioChipClassName,
                          holdingsChangeSummary.edited > 0
                            ? portfolioChipTones.blue
                            : portfolioChipTones.neutral,
                        )}
                      >
                        Edited: {holdingsChangeSummary.edited}
                      </span>
                      <span
                        className={cn(
                          portfolioChipClassName,
                          holdingsChangeSummary.deleted > 0
                            ? portfolioChipTones.orange
                            : portfolioChipTones.neutral,
                        )}
                      >
                        Deleted: {holdingsChangeSummary.deleted}
                      </span>
                    </div>
                    {hasHoldingsChanges ? (
                      <Button
                        size="flow"
                        onClick={() => void persistHoldingsChanges()}
                        disabled={isSavingHoldings}
                        data-testid="holdings-top-save-btn"
                        data-voice-control-id="save_holdings_changes"
                        data-ui-primary=""
                      >
                        <Icon icon={Save} size="sm" className="mr-1.5" />
                        {isSavingHoldings ? "Saving…" : "Save changes"}
                      </Button>
                    ) : null}
                  </div>
                </SurfaceInset>
              ) : null}

              {!isHoldingsEditing && (model.allocation.length > 1 || Boolean(syntheticCashPosition)) ? (
                <div
                  className="flex flex-wrap items-center gap-1.5"
                  role="group"
                  aria-label="Filter holdings by asset class"
                  data-testid="holdings-bucket-filters"
                >
                  {[
                    { key: null as string | null, label: "All" },
                    ...Array.from(
                      new Set([
                        ...model.allocation.map((entry) => entry.name),
                        ...(syntheticCashPosition ? ["Cash"] : []),
                      ]),
                    ).map((bucket) => ({ key: bucket, label: bucket })),
                  ].map((option) => {
                    const active = selectedAllocationName === option.key;
                    return (
                      <button
                        key={option.label}
                        type="button"
                        onClick={() => setSelectedAllocationName(option.key)}
                        aria-pressed={active}
                        className={cn(
                          "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                          active
                            ? "border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)]"
                            : "border-border/70 bg-background/80 text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              ) : null}

              <div className="flex items-center gap-2 md:hidden">
                <div className="relative min-w-0 flex-1">
                  <Search className="pointer-events-none absolute left-3.5 top-1/2 z-10 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={holdingsSearch}
                    onChange={(event) => setHoldingsSearch(event.target.value)}
                    placeholder="Search holdings"
                    aria-label="Search holdings"
                    className="h-11 rounded-[var(--app-card-radius-compact)] bg-[color:var(--app-card-surface-default-solid)] pl-10"
                  />
                </div>
                <select
                  aria-label="Sort holdings"
                  value={holdingsSortBy}
                  onChange={(event) =>
                    setHoldingsSortBy(
                      event.target.value as
                        | "value_desc"
                        | "gain_pct_desc"
                        | "gain_usd_desc"
                        | "symbol_asc",
                    )
                  }
                  className="h-11 shrink-0 rounded-[var(--app-card-radius-compact)] border border-border/70 bg-[color:var(--app-card-surface-default-solid)] px-2.5 text-xs font-medium text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                >
                  <option value="value_desc">Sort: Value</option>
                  <option value="gain_pct_desc">Sort: Gain %</option>
                  <option value="gain_usd_desc">Sort: Gain $</option>
                  <option value="symbol_asc">Sort: A-Z</option>
                </select>
              </div>

              {mobileHoldingRows.length > 0 ? (
                <SettingsGroup
                  embedded
                  separatorInset
                  className="md:hidden"
                  testId="portfolio-holdings-mobile-list"
                >
                  {mobileHoldingRows.map((holding) => {
                    const view = toHoldingViewModel(holding, holdingsTableDenominator);
                    return (
                      <SettingsRow
                        key={holding.client_id}
                        leading={
                          <SymbolAvatar
                            symbol={holding.symbol}
                            name={holding.name}
                            isCash={holding.is_cash_equivalent === true}
                            size="sm"
                          />
                        }
                        title={holding.symbol || "Holding"}
                        description={`${holding.name || "Unnamed security"}${holding.entries.length > 1 ? ` · ${holding.entries.length} entries` : ""}`}
                        trailing={
                          showManageEntries ? (
                            <ShellActionSurface
                              variant="icon"
                              className="size-11 border-transparent bg-transparent shadow-none"
                              aria-label={`Manage entries for ${holding.symbol || "holding"}`}
                              aria-haspopup="dialog"
                              onClick={() => openHoldingEntries(holding.client_id)}
                            >
                              <MoreHorizontal className="size-4" aria-hidden="true" />
                            </ShellActionSurface>
                          ) : (
                            <span className="text-right">
                              <span className="block text-sm font-medium tabular-nums text-foreground">
                                {formatSavedPortfolioMoney(view.marketValue, view.currency || portfolioCurrency)}
                              </span>
                              <span className="block text-one-caption tabular-nums text-muted-foreground">
                                {!view.isCash && view.currentPrice !== null && view.currentPrice > 0 ? (
                                  <span>
                                    {formatSavedPortfolioMoney(view.currentPrice, view.currency || portfolioCurrency)} ·{" "}
                                  </span>
                                ) : null}
                                {formatPercent(view.portfolioWeightPct)}
                                {!view.isCash && view.priceBasis ? (
                                  <span
                                    className={cn(
                                      "ml-1.5 font-medium",
                                      view.priceBasis === "live"
                                        ? "text-emerald-600 dark:text-emerald-400"
                                        : "text-muted-foreground",
                                    )}
                                  >
                                    · {view.priceBasis === "live" ? "Live" : statementDateShort ? `Stmt ${statementDateShort}` : "Statement"}
                                  </span>
                                ) : null}
                              </span>
                              {!view.isCash && (
                                <HoldingGainLoss
                                  holding={view}
                                  showPercentage
                                  className="block text-[12px] font-medium leading-4 tabular-nums"
                                />
                              )}
                            </span>
                          )
                        }
                        trailingInteractive={showManageEntries}
                        onClick={() => setSelectedHoldingId(holding.client_id)}
                        ariaLabel={`View details for ${holding.symbol || "holding"}`}
                        className={cn(
                          financeStyles.mobileHoldingRow,
                          selectedHoldingId === holding.client_id && [financeStyles.interactiveRow, financeStyles.selectedRow],
                          holding.pending_delete &&
                            "bg-rose-500/5 opacity-60",
                        )}
                      />
                    );
                  })}
                </SettingsGroup>
              ) : (
                <div
                  className="md:hidden rounded-[var(--app-card-radius-standard)] border border-border/70 bg-[color:var(--app-card-surface-default-solid)] px-4 py-8 text-center text-sm text-muted-foreground"
                  data-testid="portfolio-holdings-mobile-empty"
                >
                  No results found
                </div>
              )}

              <HoldingDetailsDrawer
                open={Boolean(selectedHolding) && !isModalOpen && !entriesOpenedFrom}
                holding={selectedHolding}
                savedDecision={selectedSavedDecision}
                entries={selectedEntries}
                canManageHoldings={
                  canEditStatement && selectedHoldingId !== "synthetic-cash-balance"
                }
                onManageEntries={() => {
                  if (!isHoldingsEditing) {
                    const committed = lastCommittedHoldingsPortfolioRef.current;
                    holdingsEditBaseRef.current =
                      committed && committed.snapshotId === activeStatementSnapshotId
                        ? committed.portfolio
                        : statementEditablePortfolio;
                    holdingsEditSnapshotRef.current = activeStatementSnapshotId;
                    setIsHoldingsEditing(true);
                  }
                  setEntriesOpenedFrom("details");
                }}
                onEditEntry={handleEditHolding}
                onToggleDeleteEntry={handleToggleDeleteHolding}
                onAddEntry={() => {
                  const seed = groupHoldingPositions(sourceHoldingRows).find(row => row.client_id === selectedHoldingId);
                  openAddHoldingModal(seed?.entries[0]);
                }}
                loadHistory={loadHoldingHistory}
                onOpenChange={(open) => {
                  if (!open) setSelectedHoldingId(null);
                }}
              />
              <ReviewEntriesSheet open={Boolean(selectedHolding && entriesOpenedFrom) && !isModalOpen}
                position={selectedHolding ?? null} entries={selectedEntries ?? []}
                onOpenChange={(open) => {
                  if (open) return;
                  if (entriesOpenedFrom === "list") setSelectedHoldingId(null);
                  setEntriesOpenedFrom(null);
                }}
                onEditEntry={handleEditHolding} onToggleDeleteEntry={handleToggleDeleteHolding}
                onAddEntry={() => {
                  const seed = groupHoldingPositions(sourceHoldingRows).find(row => row.client_id === selectedHoldingId);
                  openAddHoldingModal(seed?.entries[0]);
                }} />

              <div className="hidden min-w-0 md:block">
                <DataTable
                  columns={holdingsTableColumns}
                  tableClassName="w-full [&_th]:px-2 [&_td]:px-2 [&_td]:align-middle"
                  data={allocationFilteredHoldingRows}
                  onRowClick={(holding) => setSelectedHoldingId(holding.client_id)}
                  searchKey="symbol"
                  globalSearchKeys={["symbol", "name"]}
                  searchPlaceholder="Search holdings by ticker or company"
                  paginate={false}
                  rowClassName={(holding) =>
                    cn(
                      financeStyles.interactiveRow,
                      selectedHoldingId === holding.client_id && financeStyles.selectedRow,
                      holding.pending_delete && "bg-rose-500/5 [&_td:not(:first-child)]:line-through",
                    )
                  }
                />
              </div>

            </section>
          ) : null}

          {section === "performance" &&
          (model.quality.gainLossReady ||
            model.quality.concentrationReady ||
            (activeSource === "statement" &&
              statementSnapshotRows.length > 0)) ? (
            <>
              <PortfolioDetailCards
                concentration={model.quality.concentrationReady ? model.concentration : []}
                concentrationLabel={model.hero.portfolioConcentrationLabel}
                bands={model.quality.gainLossReady ? model.gainLossDistribution : []}
                positions={model.canonicalModel.positions}
                metrics={model.summaryMetrics}
                showStatementMetrics={activeSource === "statement" && statementSnapshotRows.length > 0}
                currency={portfolioCurrency}
                pricingBasisLabel={pricingBasisLabel}
                onOpenHolding={setSelectedHoldingId}
              />
              <HoldingDetailsDrawer
                open={Boolean(selectedHolding) && !isModalOpen}
                holding={selectedHolding}
                savedDecision={selectedSavedDecision}
                entries={selectedEntries}
                canManageHoldings={false}
                loadHistory={loadHoldingHistory}
                onOpenChange={(open) => {
                  if (!open) setSelectedHoldingId(null);
                }}
              />
            </>
          ) : null}
        </div>

        <EditHoldingModal
          isOpen={isModalOpen}
          onClose={closeHoldingModal}
          holding={editingHolding}
          validationIssue={holdingValidationIssue}
          onSave={handleSaveHolding}
        />

        {deletePortfolioDialog}
        {deleteStatementSnapshotDialog}
      </AppPageContentRegion>
    </div>
  );
  };
  const content = renderContent();
  if (!nativeActive) return content;
  const title = { overview: "Portfolio", holdings: "Holdings", allocation: "Allocation", performance: "Performance", sources: "Portfolio source", analysis: "Portfolio analysis" }[section];
  const period = model.hero.statementPeriod || (freshness?.lastSyncedAt ? `Updated ${new Date(freshness.lastSyncedAt).toLocaleString()}` : "Current portfolio snapshot");
  const sourceBusy = isChangingSource || isChangingStatementSnapshot || isPlaidRefreshing || isLinkingPlaid || isDeletingImportedData || isDeletingStatementSnapshot;
  const activeStatement = statementSnapshots.find(snapshot => snapshot.id === (activeStatementSnapshotId || statementSnapshots[0]?.id));
  const sections: NativeWorkspaceSurfaceSection[] = [{ key: "portfolio-context", rows: [
    { key: "source-context", label: activeSource === "statement" ? activeStatement?.label || sourceDisplayLabel : `${freshness?.itemCount || 0} connected brokerages`, detail: `${period} · ${activeSource === "statement" ? "Editable, from a statement you uploaded." : "Read-only brokerage snapshot."}` },
    ...(sourcesError ? [{ key: "source-error", label: sourcesError }, { key: "source-retry", label: "Retry portfolio sources", run: reload }] : []),
  ] }];
  const actions: NativeWorkspaceSurfaceRow[] = [
    { key: "report", label: "Portfolio report", enabled: hasShareablePortfolioData && !isSharingPortfolioPdf, pending: isSharingPortfolioPdf, web: true, run: () => setPresentationView("report") },
    { key: "sharing", label: section === "overview" ? "Share portfolio" : "Share Finance with connections", web: true, run: () => setPresentationView("share") },
    ...(section === "overview" ? [{ key: "sharing-history", label: "Manage sharing", web: true, run: () => setPresentationView("history") }] : []),
  ];
  if (isSourcesLoading && !displayedPortfolio) sections.push({ key: "loading", rows: [{ key: "loading", label: "Loading portfolio sources…", pending: true }, { key: "sharing-history", label: "Sharing", web: true, run: () => setPresentationView("history") }] });
  else if (!displayedPortfolio) sections.push({ key: "no-source", rows: [
    { key: "source-empty", label: "Choose how you want to begin." },
    { key: "bank-connect", label: plaidConfigured === false ? "Bank connection unavailable" : isLinkingPlaid ? "Opening Plaid connection" : "Bank account (via Plaid)", detail: plaidConfigured === false ? "Use a statement instead" : "Read-only account sync", enabled: plaidConfigured !== false && !isLinkingPlaid, web: true, run: openPlaidLinkFlow },
    { key: "upload", label: "Upload a statement", detail: "PDF, CSV, or XLSX from your brokerage", run: onReupload },
    { key: "sharing-history", label: "Sharing", web: true, run: () => setPresentationView("history") },
  ] });
  else {
    const facts = overviewFacts(model, displayedPortfolio);
    if (["overview", "performance", "analysis"].includes(section)) sections.push({ key: "portfolio-value", title: "Portfolio value", rows: [
      { key: "total-value", label: formatSavedPortfolioMoney(model.hero.totalValue, portfolioCurrency), detail: `${model.hero.holdingsCount} positions · ${model.hero.portfolioConcentrationLabel}` },
      { key: "cash", label: "Cash", detail: facts.cash === null ? "Unavailable" : formatSavedPortfolioMoney(facts.cash, portfolioCurrency) },
      { key: "invested", label: "Invested", detail: facts.invested === null ? "Unavailable" : formatSavedPortfolioMoney(facts.invested, portfolioCurrency) },
      { key: "change", label: "Period balance change · includes cash flows", detail: facts.change === null ? "Unavailable" : `${formatSavedPortfolioMoney(facts.change, portfolioCurrency)}${facts.changePct === null ? "" : ` · ${facts.changePct.toFixed(2)}%`}` },
      { key: "history-ready", label: model.quality.historyReady ? "Dated portfolio balances are available to review." : "Dated balance history is unavailable for this source." },
    ] });
    if (section === "overview") {
      const { positions, allocations, allocationTotal, denominator } = portfolioOverviewLayout(model);
      const briefing = portfolioBriefingFacts(model, displayedPortfolio);
      sections.splice(1);
      sections.push({ key: "portfolio-value", rows: [{ key: "value", label: `${sourceDisplayLabel} portfolio value`, finance: {
        kind: "balance", value: formatSavedPortfolioMoney(model.hero.totalValue, portfolioCurrency), ...(facts.change === null ? {} : { change: `${formatSavedPortfolioMoney(facts.change, portfolioCurrency)}${facts.changePct === null ? "" : ` · ${facts.changePct.toFixed(2)}%`}` }),
        points: model.quality.historyReady ? normalizePriceHistory(model.history) : [], period,
        invested: facts.invested === null ? "Unavailable" : formatSavedPortfolioMoney(facts.invested, portfolioCurrency), cash: facts.cash === null ? "Unavailable" : formatSavedPortfolioMoney(facts.cash, portfolioCurrency),
      } }, ...actions.slice(0, 1)] }, { key: "briefing", rows: [{ key: "briefing", label: "Portfolio review", finance: {
        kind: "briefing", ...(briefing.largest ? { name: briefing.largest.name, ...(briefing.largest.symbol ? { symbol: briefing.largest.symbol } : {}), percent: briefing.largest.weightPct } : {}),
        cash: briefing.cashShare === null ? "Unavailable" : `${briefing.cashShare.toFixed(1)}%`, ...(briefing.leadingSector ? { sector: `${briefing.leadingSector.sector} share · ${briefing.leadingSector.pct.toFixed(1)}%` } : {}),
        history: model.quality.historyReady ? "Dated history available" : "No dated history",
      } }, ...(portfolioReview.review ? [{ key: "review-takeaway", label: portfolioReview.review.takeaway }]
        : portfolioReview.state.status === "reviewing" ? [{ key: "review-progress", label: "Reviewing your portfolio…", pending: true }] : []),
        { key: "analysis", label: "View analysis", run: () => router.push(buildKaiPortfolioSectionRoute("analysis")) }] },
      { key: "performance", title: "Performance", rows: [
        { key: "balance-change", label: "Reported balance change", detail: facts.change === null ? "Unavailable" : formatSavedPortfolioMoney(facts.change, portfolioCurrency) },
        { key: "dated-history", label: "Dated history", detail: model.quality.historyReady ? "Available" : "Not provided" },
        { key: "investment-return", label: "Investment return", detail: "Unavailable" },
        { key: "performance", label: "View performance", detail: "Balance changes can include cash flows; investment return is unavailable.", run: () => router.push(buildKaiPortfolioSectionRoute("performance")) },
      ] }, { key: "allocation", rows: [{ key: "allocation-chart", label: "Allocation", finance: { kind: "allocation", showBar: denominator > 0 && allocationTotal <= denominator * 1.001,
        slices: denominator > 0 ? allocations.map(item => ({ label: item.name, value: item.value / denominator * 100,
          colorHex: nativeColorTokenHex(allocationColor(item.name).slice(4, -1) as `--${string}`) ?? "" })) : [],
      } }, { key: "allocation", label: "View allocation", run: () => router.push(buildKaiPortfolioSectionRoute("allocation")) }] },
      { key: "top-holdings", title: "Holdings", rows: [{ key: "holdings", label: `All ${model.hero.holdingsCount}`, run: () => router.push(buildKaiPortfolioSectionRoute("holdings")) },
        ...(positions.length ? positions.slice(0, 3).map(position => ({ key: `position:${position.id}`, label: position.name || position.displaySymbol,
          finance: { kind: "security" as const, style: "holding" as const, symbol: position.displaySymbol || position.name, artwork: { ...symbolAvatarFallback(position.displaySymbol || position.name), glyph: (position.displaySymbol || position.name).slice(0, 2).toUpperCase() },
            price: formatSavedPortfolioMoney(position.marketValue, position.currency || portfolioCurrency), metadata: [position.displaySymbol, position.sector].filter(Boolean).join(" · ") || position.name,
            ...(model.hero.totalValue > 0 ? { note: `${(position.marketValue / model.hero.totalValue * 100).toFixed(1)}% of portfolio` } : {}) },
          run: () => router.push(buildKaiPortfolioSectionRoute("holdings")) })) : [{ key: "holdings-empty", label: "No positions are available in this source." }]),
      ] });
      actions.shift();
      actions.push({ key: "import", label: "Import portfolio", run: onReupload }, { key: "manage", label: "Manage portfolio", run: () => router.push(buildKaiPortfolioSectionRoute("sources")) });
    }
    if (section === "sources") {
      const rows: NativeWorkspaceSurfaceRow[] = [];
      if (availableSources.length > 1) rows.push({ key: "source-choice", label: "Portfolio source", detail: PORTFOLIO_REVIEW_DISCLOSURE, enabled: canChangePortfolioSource && !sourceBusy, pending: isChangingSource,
        choices: availableSources.map(source => ({ key: source, label: source === "statement" ? "Statement" : "Brokerage", selected: activeSource === source, run: () => handleSourceChange(source) })) });
      else rows.push({ key: "source-only", label: "Portfolio source", detail: sourceDisplayLabel });
      if (activeSource === "statement" && statementSnapshots.length > 1) rows.push({ key: "statement-choice", label: "Saved statement", detail: PORTFOLIO_REVIEW_DISCLOSURE, enabled: canChangePortfolioSource && !sourceBusy, pending: isChangingStatementSnapshot,
        choices: statementSnapshots.map(snapshot => ({ key: snapshot.id, label: snapshot.label, selected: snapshot.id === (activeStatementSnapshotId || statementSnapshots[0]?.id), run: () => handleStatementSnapshotChange(snapshot.id) })) });
      if (activeSource === "plaid" && hasPlaidConnections) rows.push({ key: "refresh-plaid", label: "Refresh connected accounts", enabled: !sourceBusy, pending: isPlaidRefreshing, run: handleRefreshPlaid });
      if (plaidConfigured !== false) rows.push({ key: "manage-banks", label: "Manage connections", enabled: !sourceBusy, pending: isLinkingPlaid, web: true, run: openPlaidLinkFlow });
      rows.push({ key: "import-statement", label: "Import statement", enabled: !sourceBusy, run: onReupload });
      if (canDeletePortfolio) rows.push({ key: "delete-portfolio", label: "Delete Portfolio", destructive: true, enabled: !sourceBusy, run: () => setDeleteImportedDialogOpen(true) });
      if (activeSource === "statement" && statementSnapshots.length > 1 && activeStatement) rows.push({ key: "delete-active-statement", label: "Delete this statement", detail: activeStatement.label, destructive: true, enabled: !sourceBusy, run: () => setStatementSnapshotDeleteId(activeStatement.id) });
      sections.push({ key: "sources", rows });
    }
    if (section === "holdings") {
      if (canEditStatement) actions.push({ key: "edit-holdings", label: "Edit", web: true, run: () => {
        const committed = lastCommittedHoldingsPortfolioRef.current;
        holdingsEditBaseRef.current = committed && committed.snapshotId === activeStatementSnapshotId ? committed.portfolio : statementEditablePortfolio;
        holdingsEditSnapshotRef.current = activeStatementSnapshotId;
        setIsHoldingsEditing(true);
      } });
      const key = `${activeSource}:${activeStatementSnapshotId}:${holdingsSearch}`, page = nativePage.key === key ? Math.min(nativePage.page, Math.max(0, Math.ceil(mobileHoldingRows.length / 40) - 1)) : 0;
      const rows: NativeWorkspaceSurfaceRow[] = mobileHoldingRows.slice(page * 40, (page + 1) * 40).map(holding => {
        const view = toHoldingViewModel(holding, holdingsTableDenominator);
        const entries = holding.entries.length > 1 ? ` · ${holding.entries.length} entries` : "";
        return {
          key: `holding:${holding.client_id}`,
          label: holding.symbol || "Holding",
          detail: `${view.name}${entries} · ${formatSavedPortfolioMoney(view.marketValue, view.currency || portfolioCurrency)} · ${formatPercent(view.portfolioWeightPct)}`,
          web: true,
          run: () => setSelectedHoldingId(holding.client_id),
        };
      });
      if (!rows.length) rows.push({ key: "holdings-empty", label: holdingsSearch ? "No matching holdings." : "No positions are available in this source." });
      if (page > 0) rows.push({ key: "holdings-previous", label: "Previous holdings", run: () => setNativePage({ key, page: page - 1 }) });
      if ((page + 1) * 40 < mobileHoldingRows.length) rows.push({ key: "holdings-next", label: "More holdings", run: () => setNativePage({ key, page: page + 1 }) });
      sections.push({ key: "holdings", title: isPlaidView ? "Brokerage holdings · read-only snapshot" : "Current holdings", rows });
    }
    if (section === "allocation" || section === "analysis") {
      sections.push({ key: "allocation", title: "Allocation", rows: model.quality.allocationReady && model.allocation.length ? model.allocation.map(row => ({ key: `allocation:${row.name}`, label: row.name, detail: `${formatSavedPortfolioMoney(row.value, portfolioCurrency)}${model.hero.totalValue > 0 ? ` · ${(row.value / model.hero.totalValue * 100).toFixed(1)}%` : ""}`, selected: selectedAllocationName === row.name,
        ...(section === "allocation" ? { run: () => setSelectedAllocationName(value => value === row.name ? null : row.name) } : {}) })) : [{ key: "allocation-empty", label: "Allocation is unavailable for this source." }] });
      if (section === "analysis" && model.quality.sectorReady) sections.push({ key: "equity-sectors", title: `Equity sectors · ${(model.allocation_quality.equityCoveragePct * 100).toFixed(0)}% of eligible equity holdings mapped`, rows: model.equity_sector_allocation.slice(0, 5).map(row => ({ key: `sector:${row.sector}`, label: row.sector, detail: `${row.pct.toFixed(1)}% of portfolio` })) });
    }
    if (section === "analysis" || section === "performance") {
      sections.push({ key: "history", title: "Value history", rows: [{ key: "history-status", label: model.quality.historyReady ? `${model.history.length} saved observations` : "Dated balance history is unavailable for this source.", detail: "Saved balance changes may include deposits and withdrawals; they are not investment returns." }] });
      if (section === "analysis") sections.push({ key: "concentration", title: "Position concentration", rows: model.canonicalModel.positions.length && model.hero.totalValue > 0 ? [...model.canonicalModel.positions].sort((a, b) => b.marketValue - a.marketValue).slice(0, 5).map(position => ({ key: `concentration:${position.id}`, label: position.name || position.displaySymbol, detail: `${formatSavedPortfolioMoney(position.marketValue, position.currency || portfolioCurrency)}${model.hero.totalValue > 0 ? ` · ${(position.marketValue / model.hero.totalValue * 100).toFixed(1)}%` : ""}` })) : [{ key: "concentration-unavailable", label: "Position concentration is unavailable for this source." }] });
    }
    if (section === "analysis") sections.push({ key: "source-limitations", rows: [
      { key: "basis", label: `Based on ${sourceDisplayLabel.toLowerCase()} information · ${period}.` },
      ...(!model.quality.sectorReady ? [{ key: "sector-unavailable", label: "Equity sector information is unavailable or incomplete." }] : []),
      { key: "limitations", label: "Figures reflect the available saved source and may not include other accounts or recent market changes. This is not a recommendation." },
    ] });
    if (["allocation", "performance", "analysis"].includes(section)) actions.push({ key: "detailed-charts", label: section === "allocation" ? "Allocation details and sector holdings" : "Detailed portfolio charts", web: true, run: () => setChartsOpen(true) });
    sections.push({ key: "portfolio-actions", rows: actions });
  }
  const confirmation: NativeWorkspaceSurfaceConfirmation | undefined = deleteImportedDialogOpen ? {
    title: activeSource === "plaid" ? "Delete Plaid portfolio?" : "Delete statement portfolio?",
    description: activeSource === "plaid" ? "This disconnects the Plaid brokerage portfolio and removes the local portfolio mirror from your Vault. Profile and consent data are kept." : "This removes imported holdings and statement snapshots from your Vault. Profile and consent data are kept.",
    confirm: { key: "confirm-delete-portfolio", label: "Delete Portfolio", destructive: true, enabled: !isDeletingImportedData, pending: isDeletingImportedData, run: handleDeletePortfolioData }, cancelLabel: "Cancel", cancel: () => setDeleteImportedDialogOpen(false),
  } : statementSnapshotDeleteId ? {
    title: "Delete saved statement?", description: `This removes ${statementSnapshotToDelete?.label || "this statement"} from your saved portfolio history. Your other saved statements and connected brokerages are kept.`,
    confirm: { key: "confirm-delete-statement", label: "Delete statement", destructive: true, enabled: !isDeletingStatementSnapshot, pending: isDeletingStatementSnapshot, run: () => handleDeleteStatementSnapshot(statementSnapshotDeleteId) }, cancelLabel: "Cancel", cancel: () => setStatementSnapshotDeleteId(null),
  } : undefined;
  return <NativeFinanceLayer pane="portfolio" active contentPresentation={section === "sources" || section === "overview" ? "native" : "rich"} title={title} sections={sections} confirmation={confirmation}
    viewKey={`${section}:${activeSource}:${activeStatementSnapshotId}:${nativePage.page}`}
    search={section === "holdings" ? { query: holdingsSearch, label: "Search holdings", change: setHoldingsSearch } : undefined}
    webChild={Boolean(chartsOpen || presentationView || isHoldingsEditing || selectedHoldingId || isModalOpen)} fallback={content} />;

}
