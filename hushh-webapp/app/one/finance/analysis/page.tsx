"use client";

import { NativeFinanceLayer } from "@/components/finance/native-finance-workspace";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Loader2, X } from "@/components/icons";
import { ClientRedirect } from "@/components/navigation/client-redirect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";

import { AppPageContentRegion } from "@/components/app-ui/app-page-shell";
import { KaiWorkspaceHeader } from "@/components/finance/finance-workspace-header";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import { KaiControlSurface } from "@/components/app-ui/finance-control-surface";
import { SurfaceCard, SurfaceCardContent, SurfaceStack } from "@/components/app-ui/surfaces";
import { DebateStreamView } from "@/components/finance/debate-stream-view";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { AnalysisHistoryDashboard } from "@/components/finance/views/analysis-history-dashboard";
import { KaiStocksView } from "@/components/finance/views/finance-stocks-view";
import { useKaiMarketHome } from "@/components/finance/shared/finance-market-home-context";
import { KaiAnalysisPreviewView } from "@/components/finance/views/finance-analysis-preview-view";
import { AnalysisSummaryView } from "@/components/finance/views/analysis-summary-view";
import { HistoryDebateReplay } from "@/components/finance/views/history-debate-replay";
import { HistoryDetailView } from "@/components/finance/views/history-detail-view";
import { StockComparisonPreview } from "@/components/finance/cards/stock-comparison-preview";
import { StockHistoryPanel } from "@/components/finance/charts/stock-history-panel";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { Icon } from "@hushh/morphy/ui";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ChevronDown } from "@/components/icons";
import { useAuth } from "@/lib/firebase/auth-context";
import {
  findAnalysisHistoryEntryByRouteId,
  getAnalysisHistoryEntryRouteId,
  KaiHistoryService,
  type AnalysisHistoryEntry,
} from "@/lib/services/finance-history-service";
import { showDebateAlreadyRunningToast } from "@/lib/finance/debate-run-notifications";
import { trackEvent } from "@/lib/observability/client";
import { trackInvestorActivationCompleted } from "@/lib/observability/growth";
import { useKaiSession } from "@/lib/stores/finance-session-store";
import { useVault } from "@/lib/vault/vault-context";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import {
  DebateRunManagerService,
  type DebateRunTask,
} from "@/lib/services/debate-run-manager";
import {
  extractTickerMarketSnapshotFromKaiHome,
  fetchLatestMarketSnapshot,
  getLatestMarketSnapshotFromCache,
  pickPreferredMarketSnapshot,
  readAnalysisMarketSnapshot,
  type TickerMarketSnapshot,
} from "@/lib/finance/market-snapshot";
import { cn } from "@/lib/utils";
import { toInvestorLoading, toInvestorMessage } from "@/lib/copy/investor-language";
import { useStockPreview } from "@/lib/finance/use-stock-preview";
import { useStockHistoryLoader } from "@/lib/finance/stock-history-resource";
import { useSavedStockDecisions } from "@/lib/finance/use-saved-stock-decisions";
import { CacheService } from "@/lib/services/cache-service";
import {
  deriveAnalysisRouteIntent,
  pickCancelledAnalysisReturnEntry,
  shouldShowAnalysisPreview,
} from "@/lib/finance/analysis-route-intent";
import { getStockContext } from "@/lib/services/finance-service";
import {
  buildKaiAnalysisPreviewRoute,
  buildKaiMarketRoute,
  KAI_MARKET_PATH,
  ROUTES,
} from "@/lib/navigation/routes";
import { isLocalAnalysisPreviewRequest } from "@/components/finance/shared/local-market-preview";
import {
  usePublishVoiceSurfaceMetadata,
  useVoiceSurfaceControlTracking,
} from "@/lib/finance/actions/voice-surface-metadata";
import { useLocalOnboardingActionHandler } from "@/lib/agent/local-onboarding-actions";

import { formatNativeCurrency, inferListingCurrency } from "@/lib/finance/market-value-format";
import { formatOverviewAsOf } from "@/lib/finance/market-quote-time";
import { subscribePublicStockQuotes } from "@/lib/finance/public-quote-cache";
const ANALYSIS_INTENT_FRESH_MS = 15_000;
type WorkspaceTab = "debate" | "summary" | "detailed";

function extractDebateId(entry: AnalysisHistoryEntry | null): string | null {
  if (!entry || typeof entry !== "object") return null;
  const rawCard = (entry.raw_card || {}) as Record<string, unknown>;
  const debateRunId = rawCard.debate_run_id;
  if (typeof debateRunId === "string" && debateRunId.trim()) {
    return debateRunId.trim();
  }
  const diagnostics = rawCard.stream_diagnostics as Record<string, unknown> | undefined;
  const streamId = diagnostics?.stream_id;
  if (typeof streamId === "string" && streamId.trim()) {
    return streamId.trim();
  }
  return null;
}

export function KaiAnalysisPageContent() {
  const pageOpenedAtRef = useRef(Date.now());
  const workspaceTopRef = useRef<HTMLDivElement | null>(null);
  const summaryLoadingToastIdRef = useRef<string | number | null>(null);
  const {
    activeControlId: activeVoiceControlId,
    lastInteractedControlId: lastVoiceControlId,
  } = useVoiceSurfaceControlTracking();

  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const localAnalysisPreview = isLocalAnalysisPreviewRequest({
    pathname,
    searchParams,
    hostname: typeof window === "undefined" ? null : window.location.hostname,
  });

  const { user, userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const { activePickSource, payload: marketHomePayload } = useKaiMarketHome();

  const analysisParams = useKaiSession((s) => s.analysisParams);
  const analysisParamsUpdatedAt = useKaiSession((s) => s.analysisParamsUpdatedAt);
  const setAnalysisParams = useKaiSession((s) => s.setAnalysisParams);
  const setBusyOperation = useKaiSession((s) => s.setBusyOperation);

  const debateId = searchParams.get("debate_id");
  const analysisEntryId = searchParams.get("analysis_id");
  const stocksActive = pathname === KAI_MARKET_PATH && searchParams.get("tab") === "analysis";
  const workspaceSelected = Boolean(
    analysisEntryId || debateId || searchParams.get("focus") === "active" ||
    searchParams.get("run_id") ||
    ["debate", "summary", "detailed"].includes(searchParams.get("view") || ""),
  );
  const stocksLanding = stocksActive && !workspaceSelected && !searchParams.get("ticker");

  const [resolvedEntry, setResolvedEntry] = useState<AnalysisHistoryEntry | null>(null);
  const [resolvingEntry, setResolvingEntry] = useState(false);
  const [vaultDialogOpen, setVaultDialogOpen] = useState(false);
  // The `analysis_id`/`debate_id` a lookup finished without finding, e.g. a
  // Feed link to a result that expired, was deleted or never finished saving.
  const [missingEntryRouteId, setMissingEntryRouteId] = useState<string | null>(null);
  const [liveEntry, setLiveEntry] = useState<AnalysisHistoryEntry | null>(null);
  const [activeRunTask, setActiveRunTask] = useState<DebateRunTask | null>(null);
  const [focusedRunId, setFocusedRunId] = useState<string | null>(null);
  const [focusedRunTask, setFocusedRunTask] = useState<DebateRunTask | null>(null);
  const [showHistoryWhileActive, setShowHistoryWhileActive] = useState(false);
  const [historyCount, setHistoryCount] = useState(0);
  const [selectedStockSymbol, setSelectedStockSymbol] = useState<string | null>(null);
  const savedStockDecisions = useSavedStockDecisions(
    userId,
    vaultKey,
    `${historyCount}:${liveEntry?.timestamp ?? ""}:${stocksLanding ? 1 : 0}`,
  );
  // Landing shows the summary "table"; debate is its own ?view=debate route.
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("summary");
  const workspaceTabRef = useRef<WorkspaceTab>("summary");
  workspaceTabRef.current = workspaceTab;
  const lastFocusedRouteKeyRef = useRef<string | null>(null);
  const [headerSnapshotState, setHeaderSnapshot] = useState<TickerMarketSnapshot | null>(null);
  const [headerSnapshotLoading, setHeaderSnapshotLoading] = useState(false);
  const [headerQuoteSettledTicker, setHeaderQuoteSettledTicker] = useState<string | null>(null);
  const [previewPickSource, setPreviewPickSource] = useState("default");
  const [startingPreviewDebate, setStartingPreviewDebate] = useState(false);
  // The URL (as a string) at the moment a live debate was cancelled. While the
  // URL still reads the same, the cancelled run's `focus`/`ticker` must not
  // reopen the stock preview. Cleared as soon as the URL moves on.
  const [closingRouteKey, setClosingRouteKey] = useState<string | null>(null);
  const [liveStreamState, setLiveStreamState] = useState<"running" | "error" | "completed">("running");
  const closeNavigationRef = useRef(0);
  const previewStartRef = useRef(0);
  const launchPendingRef = useRef(false);

  useEffect(() => {
    setStartingPreviewDebate(false);
    launchPendingRef.current = false;
    return () => { previewStartRef.current += 1; };
  }, [pathname, searchParams, previewPickSource, userId, vaultOwnerToken]);

  const hasFreshAnalysisIntent =
    Boolean(analysisParams) &&
    Boolean(analysisParamsUpdatedAt) &&
    (analysisParamsUpdatedAt || 0) >= pageOpenedAtRef.current - ANALYSIS_INTENT_FRESH_MS;

  const localIntentReady =
    hasFreshAnalysisIntent &&
    analysisParams?.launchConfirmed === true &&
    Boolean(analysisParams?.userId) &&
    analysisParams?.userId !== "__pending__";
  const canStartNewRun =
    stocksActive && workspaceSelected &&
    localIntentReady &&
    !activeRunTask &&
    !focusedRunTask &&
    !liveEntry &&
    !resolvedEntry;
  const liveIntentReady = Boolean(activeRunTask) || canStartNewRun;

  useEffect(() => {
    // Back returns to the Stocks browser while this pane stays mounted. A
    // retained result or background task must not reopen the workspace there.
    // The task manager keeps running; only its presentation is released.
    if (!stocksLanding) return;
    setAnalysisParams(null);
    setLiveEntry(null);
    setResolvedEntry(null);
    setFocusedRunId(null);
    setFocusedRunTask(null);
    setLiveStreamState("running");
  }, [stocksLanding, setAnalysisParams]);

  const currentRunId = activeRunTask?.runId ?? focusedRunTask?.runId ?? null;
  const currentRunTicker = analysisParams?.ticker ?? activeRunTask?.ticker ?? focusedRunTask?.ticker ?? "";
  useEffect(() => {
    setLiveStreamState("running");
  }, [currentRunId, currentRunTicker]);

  const setDebateIdParam = useCallback(
    (nextDebateId?: string | null) => {
      const params = new URLSearchParams();
      if (nextDebateId) {
        params.set("debate_id", nextDebateId);
      }
      router.replace(buildKaiMarketRoute("analysis", Object.fromEntries(params.entries())));
    },
    [router]
  );

  useEffect(() => {
    const routeIntent = deriveAnalysisRouteIntent(new URLSearchParams(searchParams.toString()));
    if (!routeIntent.shouldApply) return;

    if (routeIntent.focusActive || routeIntent.runId) {
      const routeKey = routeIntent.runId
        ? `run:${routeIntent.runId}`
        : "focus:active";
      if (routeIntent.runId) {
        setFocusedRunId(routeIntent.runId);
      }
      setShowHistoryWhileActive(false);
      // Start with the overview; explicit legacy view links still open their section.
      setWorkspaceTab(routeIntent.workspaceTab ?? "summary");
      if (lastFocusedRouteKeyRef.current !== routeKey) {
        lastFocusedRouteKeyRef.current = routeKey;
        requestAnimationFrame(() => {
          workspaceTopRef.current?.scrollIntoView({ block: "start", behavior: "auto" });
        });
      }
    } else if (routeIntent.showHistory) {
      lastFocusedRouteKeyRef.current = null;
      setFocusedRunId(null);
      setShowHistoryWhileActive(true);
      setWorkspaceTab("debate");
    } else if (routeIntent.workspaceTab) {
      setFocusedRunId(null);
      setShowHistoryWhileActive(false);
      setWorkspaceTab(routeIntent.workspaceTab);
    }

  }, [router, searchParams]);

  useEffect(() => {
    if (!analysisParams) return;
    if (!userId) return;
    if (!analysisParams.userId || analysisParams.userId === "__pending__") {
      setAnalysisParams({
        ...analysisParams,
        userId,
      });
    }
  }, [analysisParams, setAnalysisParams, userId]);

  useEffect(() => {
    if (!analysisParams || !analysisParamsUpdatedAt) return;
    const isFresh = analysisParamsUpdatedAt >= pageOpenedAtRef.current - ANALYSIS_INTENT_FRESH_MS;
    if (!isFresh) {
      setAnalysisParams(null);
    }
  }, [analysisParams, analysisParamsUpdatedAt, setAnalysisParams]);

  useEffect(() => {
    if (!userId) {
      setActiveRunTask(null);
      setFocusedRunTask(null);
      return;
    }

    const unsubscribe = DebateRunManagerService.subscribe((state) => {
      const active = state.tasks
        .filter(
          (task) =>
            task.userId === userId &&
            task.status === "running" &&
            !task.dismissedAt
        )
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
      setActiveRunTask(active || null);
      if (focusedRunId) {
        const focused = state.tasks.find(
          (task) =>
            task.runId === focusedRunId &&
            task.userId === userId &&
            !task.dismissedAt
        );
        setFocusedRunTask(focused || null);
      } else {
        setFocusedRunTask(null);
      }
    });

    return unsubscribe;
  }, [focusedRunId, userId]);

  useEffect(() => {
    if (!userId || !vaultOwnerToken || !vaultKey) return;
    void DebateRunManagerService.resumeActiveRun({
      userId,
      vaultOwnerToken,
      vaultKey,
    }).catch(() => undefined);
  }, [userId, vaultKey, vaultOwnerToken]);

  useEffect(() => {
    setBusyOperation("stock_analysis_active", Boolean(liveIntentReady));
    return () => {
      setBusyOperation("stock_analysis_active", false);
    };
  }, [liveIntentReady, setBusyOperation]);

  useEffect(() => {
    // Arriving at a live run opens the debate view -- but this effect re-runs
    // on every render that touches the run, so without the guard it reverted a
    // deliberate switch (by hand or by voice) the instant it was made. A tab
    // named in the URL is the person's own choice and stands.
    if (searchParams.get("view")) return;
    if (!liveEntry && !resolvedEntry && liveIntentReady) {
      setWorkspaceTab("debate");
    }
  }, [liveEntry, liveIntentReady, resolvedEntry, searchParams]);

  useEffect(() => {
    if ((!debateId && !analysisEntryId) || !userId || !vaultKey) {
      setResolvedEntry(null);
      setResolvingEntry(false);
      setMissingEntryRouteId(null);
      return;
    }
    const resolvedUserId = userId;
    const resolvedVaultKey = vaultKey;

    let cancelled = false;
    setResolvingEntry(true);

    async function resolveEntry() {
      try {
        const allHistory = await KaiHistoryService.getAllHistory({
          userId: resolvedUserId,
          vaultKey: resolvedVaultKey,
          vaultOwnerToken: vaultOwnerToken || "",
        });
        if (cancelled) return;

        const match = analysisEntryId
          ? findAnalysisHistoryEntryByRouteId(allHistory, analysisEntryId)
          : Object.values(allHistory)
              .flat()
              .find((entry) => extractDebateId(entry) === debateId) ?? null;
        setResolvedEntry(match || null);
        setMissingEntryRouteId(match ? null : analysisEntryId || debateId);
      } finally {
        if (!cancelled) {
          setResolvingEntry(false);
        }
      }
    }

    void resolveEntry();

    return () => {
      cancelled = true;
    };
  }, [analysisEntryId, debateId, userId, vaultKey, vaultOwnerToken]);

  const searchParamsRef = useRef(new URLSearchParams(searchParams.toString()));
  useEffect(() => {
    searchParamsRef.current = new URLSearchParams(searchParams.toString());
  }, [searchParams]);

  const handleViewHistory = useCallback(
    (entry: AnalysisHistoryEntry) => {
      setAnalysisParams(null);
      setLiveEntry(null);
      setResolvedEntry(entry);
      setFocusedRunId(null);
      setFocusedRunTask(null);
      setShowHistoryWhileActive(false);
      setWorkspaceTab("summary");
      router.push(
        buildKaiMarketRoute("analysis", {
          analysis_id: getAnalysisHistoryEntryRouteId(entry),
        }),
        { scroll: false },
      );
    },
    [router, setAnalysisParams]
  );

  const handleCloseLiveDebate = useCallback(() => {
    const cancelledTicker = String(
      activeRunTask?.ticker || focusedRunTask?.ticker || analysisParams?.ticker || "",
    )
      .trim()
      .toUpperCase();
    if (activeRunTask && vaultOwnerToken) {
      void DebateRunManagerService.cancelRun({
        runId: activeRunTask.runId,
        userId: activeRunTask.userId,
        vaultOwnerToken,
      }).catch(() => undefined);
    }
    const closingKey = searchParams.toString();
    setClosingRouteKey(closingKey);
    setAnalysisParams(null);
    setLiveEntry(null);
    setFocusedRunId(null);
    setFocusedRunTask(null);
    setShowHistoryWhileActive(false);

    // Return to the analysis the person was on: the newest saved analysis for
    // this ticker, else the analysis landing. The target never names the
    // ticker, so the preview and its research-source picker cannot reopen.
    const token = ++closeNavigationRef.current;
    const loadHistory =
      cancelledTicker && userId && vaultKey
        ? KaiHistoryService.getAllHistory({
            userId,
            vaultKey,
            vaultOwnerToken: vaultOwnerToken || "",
          }).catch(() => ({}))
        : Promise.resolve({});
    void loadHistory.then((history) => {
      if (closeNavigationRef.current !== token) return;
      if (searchParamsRef.current.toString() !== closingKey) return;
      const entry = pickCancelledAnalysisReturnEntry(
        cancelledTicker,
        Object.values(history).flat(),
      );
      if (entry) setWorkspaceTab("summary");
      router.replace(
        buildKaiMarketRoute(
          "analysis",
          entry ? { analysis_id: getAnalysisHistoryEntryRouteId(entry) } : {},
        ),
        { scroll: false },
      );
    });
  }, [
    activeRunTask,
    analysisParams?.ticker,
    focusedRunTask?.ticker,
    router,
    searchParams,
    setAnalysisParams,
    userId,
    vaultKey,
    vaultOwnerToken,
  ]);

  useEffect(() => {
    if (closingRouteKey !== null && closingRouteKey !== searchParams.toString()) {
      setClosingRouteKey(null);
    }
  }, [closingRouteKey, searchParams]);

  useEffect(
    () => () => {
      // A pending cancel navigation must not pull the person back after they
      // have left the analysis surface.
      closeNavigationRef.current += 1;
    },
    [],
  );

  const handleReanalyze = useCallback(
    (ticker: string) => {
      const normalizedTicker = String(ticker || "").trim().toUpperCase();
      if (!normalizedTicker) return;
      setResolvedEntry(null);
      setLiveEntry(null);
      setFocusedRunId(null);
      setFocusedRunTask(null);
      setAnalysisParams(null);
      setShowHistoryWhileActive(false);
      setWorkspaceTab("debate");
      setDebateIdParam(null);
      router.push(
        buildKaiAnalysisPreviewRoute({
          ticker: normalizedTicker,
          pickSource: previewPickSource,
        })
      );
    },
    [previewPickSource, router, setAnalysisParams, setDebateIdParam]
  );

  const setWorkspaceView = useCallback(
    (value: WorkspaceTab) => {
      if (workspaceTabRef.current !== value) {
        workspaceTabRef.current = value;
        setWorkspaceTab(value);
      }
      const params = new URLSearchParams(searchParamsRef.current.toString());
      if (params.get("view") === value) return;
      params.set("view", value);
      // Keep disclosure state and legacy view URLs on the same route authority.
      searchParamsRef.current = new URLSearchParams(params.toString());
      if (value === "debate") {
        // Debate is its own back-navigable route under Analysis.
        router.push(
          buildKaiMarketRoute("analysis", Object.fromEntries(params.entries())),
          { scroll: false },
        );
      } else {
        // The table views name themselves in the URL too. They used to share
        // one bare URL, which left nothing to hold them: any re-render could
        // revert the tab, and the voice agent -- reading the same state -- saw
        // its own "open summary" undone and retried it in a loop. Replace, not
        // push, so summary <-> detailed does not stack history entries.
        router.replace(
          buildKaiMarketRoute("analysis", Object.fromEntries(params.entries())),
          { scroll: false },
        );
      }
    },
    [router],
  );

  const handleLiveDecisionReady = useCallback(
    (entry: AnalysisHistoryEntry, meta: { runId: string | null }) => {
      trackEvent(
        "recommendation_viewed",
        {
          result: "success",
          ...(analysisParams?.portfolioSource
            ? { portfolio_source: analysisParams.portfolioSource }
            : {}),
        },
        {
          dedupeKey: `feature:recommendation_viewed:${meta.runId || entry.ticker.toUpperCase()}`,
          dedupeWindowMs: 10_000,
        }
      );
      trackInvestorActivationCompleted({
        portfolioSource: analysisParams?.portfolioSource,
        dedupeKey: `growth:investor:activation:${meta.runId || entry.ticker.toUpperCase()}`,
        dedupeWindowMs: 10_000,
      });
      if (summaryLoadingToastIdRef.current !== null) {
        toast.dismiss(summaryLoadingToastIdRef.current);
        summaryLoadingToastIdRef.current = null;
      }
      setLiveEntry(entry);
      setAnalysisParams(null);
      setFocusedRunId(meta.runId);
      setShowHistoryWhileActive(false);
      setWorkspaceTab((prev) => (prev === "debate" ? "summary" : prev));
    },
    [analysisParams?.portfolioSource, setAnalysisParams]
  );

  const handleLiveDecisionPersisted = useCallback((entry: AnalysisHistoryEntry) => {
    setLiveEntry(entry);
    setResolvedEntry(entry);
    setShowHistoryWhileActive(false);
    setWorkspaceTab((prev) => (prev === "debate" ? "summary" : prev));
    // Unlike the fresh-context callers of setDebateIdParam (new ticker,
    // close), this fires mid-view while the user is still looking at the
    // run that just finished -- rebuilding params from scratch here wiped
    // out `focus`/`run_id`/`view` and, lacking `{ scroll: false }`, forced
    // an unflagged scroll-to-top right as the workspace pager was still
    // animating to the summary pane, producing the stuck/glitched layout.
    const params = new URLSearchParams(searchParamsRef.current.toString());
    const nextDebateId = extractDebateId(entry);
    if (nextDebateId) {
      params.set("debate_id", nextDebateId);
    } else {
      params.delete("debate_id");
    }
    router.replace(
      buildKaiMarketRoute("analysis", Object.fromEntries(params.entries())),
      { scroll: false },
    );
    if (summaryLoadingToastIdRef.current !== null) {
      toast.dismiss(summaryLoadingToastIdRef.current);
      summaryLoadingToastIdRef.current = null;
    }
  }, [router]);

  const hasFocusedRun = Boolean(focusedRunTask && !focusedRunTask.dismissedAt);
  const activeEntry = liveEntry || resolvedEntry;
  const previewTickerRaw = useMemo(
    () => String(searchParams.get("ticker") || "").trim().toUpperCase(),
    [searchParams]
  );
  const hasActiveRouteIntent = searchParams.get("focus") === "active";
  const hasRunRouteIntent = searchParams.has("run_id");
  const previewPickSourceFromQuery = useMemo(
    () => String(searchParams.get("pick_source") || "").trim(),
    [searchParams]
  );
  const hasConfirmedAnalysisIntent = analysisParams?.launchConfirmed === true;
  const shouldShowPreview = shouldShowAnalysisPreview({
    previewTicker: previewTickerRaw,
    hasRunRouteIntent,
    hasActiveRouteIntent,
    hasConfirmedAnalysisIntent,
    showHistoryWhileActive,
    hasDebateId: Boolean(debateId),
    hasActiveRun: Boolean(activeRunTask),
    hasFocusedRun,
    hasOpenEntry: Boolean(liveEntry || resolvedEntry),
    closingLiveDebate:
      closingRouteKey !== null && closingRouteKey === searchParams.toString(),
  });
  const showWorkspace =
    stocksActive && workspaceSelected &&
    !showHistoryWhileActive &&
    !shouldShowPreview &&
    Boolean(liveIntentReady || liveEntry || resolvedEntry || hasFocusedRun);
  const activeTicker = useMemo(() => {
    if (focusedRunTask?.ticker) {
      return String(focusedRunTask.ticker).trim().toUpperCase();
    }
    if (activeRunTask?.ticker) {
      return String(activeRunTask.ticker).trim().toUpperCase();
    }
    if (liveIntentReady && analysisParams?.ticker) {
      return String(analysisParams.ticker).trim().toUpperCase();
    }
    return activeEntry?.ticker ? String(activeEntry.ticker).trim().toUpperCase() : "";
  }, [activeEntry?.ticker, activeRunTask?.ticker, analysisParams?.ticker, focusedRunTask?.ticker, liveIntentReady]);
  const previewTickerFromQuery = useMemo(() => {
    const rawTicker = String(searchParams.get("ticker") || "").trim().toUpperCase();
    if (!rawTicker) return "";
    if (showWorkspace) return "";
    return rawTicker;
  }, [searchParams, showWorkspace]);
  const {
    preview: stockPreview,
    loading: stockPreviewLoading,
    error: stockPreviewError,
  } = useStockPreview({
    userId,
    vaultOwnerToken,
    ticker: previewTickerFromQuery,
    pickSource: previewPickSource,
  });
  const previewMarketSnapshot = previewTickerFromQuery
    ? extractTickerMarketSnapshotFromKaiHome(marketHomePayload, previewTickerFromQuery)
    : null;
  const previewCompany = [stockPreview?.quote?.company_name, previewMarketSnapshot?.company_name]
    .find((name) => name && name.toUpperCase() !== previewTickerFromQuery);
  const showStockBrowser = !showWorkspace && !previewTickerFromQuery && !analysisEntryId && !debateId && !resolvingEntry;

  useEffect(() => {
    if (!shouldShowPreview || !hasActiveRouteIntent || !previewTickerRaw) return;
    router.replace(
      buildKaiAnalysisPreviewRoute({
        ticker: previewTickerRaw,
        pickSource: previewPickSourceFromQuery || previewPickSource,
      })
    );
  }, [
    hasActiveRouteIntent,
    previewPickSource,
    previewPickSourceFromQuery,
    previewTickerRaw,
    router,
    shouldShowPreview,
  ]);
  const analysisVoiceSurfaceMetadata = useMemo(() => {
    const workspaceTabLabel =
      workspaceTab === "debate"
        ? "Full analysis"
        : workspaceTab === "summary"
          ? "Overview"
          : "Detailed record";
    const surfaceMode = showWorkspace ? "workspace" : "history";
    const actions = [
      // Starting an analysis is reachable from this screen in both states: the
      // ticker search that drives it lives in the shared Kai bottom bar, not in
      // the panel body. It has to be published because a mounted inventory
      // suppresses the route-contract fallback -- omitting it made One refuse
      // "analyse NVDA" while standing on the very screen that runs it. Gated to
      // mirror the action's own `analysis_idle_required` guard.
      ...(activeRunTask
        ? []
        : [
            {
              id: "analysis.start",
              actionId: "analysis.start",
              label: "Start stock analysis",
              purpose: "Open a stock preview so a debate can begin.",
            },
          ]),
      ...(showWorkspace
        ? [
            { id: "analysis.back_to_history", actionId: "analysis.back_to_history", label: "Back to history", purpose: "Return to saved analysis history." },
            { id: "analysis.open_debate_tab", actionId: "analysis.open_debate_tab", label: "Expand full analysis", purpose: "Expand the live or saved debate and research." },
            { id: "analysis.open_summary_tab", actionId: "analysis.open_summary_tab", label: "Show overview", purpose: "Show the analysis result and close expanded details." },
            { id: "analysis.open_detailed_tab", actionId: "analysis.open_detailed_tab", label: "Open detailed analysis", purpose: "Show the detailed review." },
            ...(liveIntentReady ? [{ id: "analysis.cancel_active", actionId: "analysis.cancel_active", label: "Cancel analysis", purpose: "Cancel the active analysis." }] : []),
          ]
        : [
            ...(stockPreview ? [{ id: "analysis.confirm_preview", actionId: "analysis.confirm_preview", label: "Start analysis debate from preview", purpose: "Confirm the visible preview before a debate begins." }] : []),
            ...(activeRunTask ? [{ id: "analysis.resume_active", actionId: "analysis.resume_active", label: "Open active analysis", purpose: "Resume the active analysis workspace." }] : []),
          ]),
    ];
    const sections = showWorkspace
      ? [
          {
            id: "debate",
            title: "Debate",
            purpose: "Shows the live or replayed analysis debate transcript.",
          },
          {
            id: "summary",
            title: "Summary",
            purpose: "Shows the current overall decision and compact analysis summary.",
          },
          {
            id: "detailed",
            title: "Detailed View",
            purpose: "Shows the deeper analysis breakdown and saved transcript context.",
          },
        ]
      : [
          ...(showStockBrowser ? [{ id: "stocks", title: "Stocks", purpose: "Browse stocks, compare company facts, and open a research preview." }] : []),
          {
            id: "history_dashboard",
            title: "Analysis history",
            purpose: "Shows saved debates, previews, and active-analysis return points.",
          },
        ];
    const controls = [
      ...(showStockBrowser && selectedStockSymbol && vaultKey ? [{ id: "analysis_stock_details_preview", label: `Analyze ${selectedStockSymbol}`, purpose: "Start analysis for the selected stock.", actionId: "analysis.start", role: "button" }] : []),
      ...(showWorkspace
        ? [
            { id: "analysis_back_to_history", label: "Back to history", purpose: "Return to history.", actionId: "analysis.back_to_history", role: "button" },
            { id: "analysis_tab_debate", label: "Full debate and research", purpose: "Expand the debate.", actionId: "analysis.open_debate_tab", role: "button" },
            { id: "analysis_tab_summary", label: "Overview", purpose: "Show the summary.", actionId: "analysis.open_summary_tab", role: "button" },
            { id: "analysis_tab_detailed", label: "Detailed record and sources", purpose: "Expand detailed analysis.", actionId: "analysis.open_detailed_tab", role: "button" },
            ...(liveIntentReady ? [{ id: "analysis_cancel", label: "Cancel analysis", purpose: "Cancel the active analysis.", actionId: "analysis.cancel_active", role: "button" }] : []),
          ]
        : [
            ...(stockPreview ? [{ id: "analysis_start_preview", label: "Start analysis debate", purpose: "Confirm the preview and begin the debate.", actionId: "analysis.confirm_preview", role: "button" }] : []),
            ...(activeRunTask ? [{ id: "analysis_open_active", label: "Open active analysis", purpose: "Resume the active analysis.", actionId: "analysis.resume_active", role: "button" }] : []),
          ]),
    ];
    const visibleModules = showWorkspace
      ? [
          "Ticker header",
          workspaceTabLabel,
          ...(workspaceTab === "debate"
            ? ["Debate workspace"]
            : workspaceTab === "summary"
              ? ["Summary workspace"]
              : ["Detailed review"]),
        ]
      : [
          ...(showStockBrowser ? ["Stocks"] : []),
          ...(previewTickerFromQuery ? ["Stock preview"] : []),
          ...(activeRunTask ? ["Active analysis banner"] : []),
          "Analysis history",
        ];

    return {
      screenId: showWorkspace ? "kai_analysis_workspace" : "kai_analysis_history",
      title: showWorkspace ? "Analysis" : "Stocks",
      purpose: showWorkspace
        ? "This workspace runs and reviews ticker analysis across debate, summary, and detailed views."
        : "Browse stocks and company facts, start stock research, and review saved analysis.",
      primaryEntity: activeTicker || previewTickerFromQuery || selectedStockSymbol || null,
      // A ticker is public and is the whole subject of this screen, so it is
      // safe to say aloud. Without it One knew it was on Analysis but not
      // which stock -- it could not answer "what am I looking at".
      spokenSubject: activeTicker || previewTickerFromQuery || selectedStockSymbol || null,
      sections,
      actions,
      controls,
      concepts: [
        {
          id: "analysis",
          label: "Stocks",
          explanation: "Stocks brings company facts, stock research, and saved debates together.",
          aliases: ["stocks", "analysis", "debate", "research"],
        },
      ],
      activeSection: showWorkspace ? workspaceTabLabel : showStockBrowser ? "Stocks" : "Analysis history",
      activeTab: showWorkspace ? workspaceTab : null,
      selectedEntity: activeTicker || previewTickerFromQuery || selectedStockSymbol || null,
      visibleModules,
      focusedWidget: showWorkspace ? workspaceTabLabel : showStockBrowser ? "Stocks" : "Analysis history",
      availableActions: actions.map((action) => action.label),
      activeControlId: activeVoiceControlId,
      lastInteractedControlId: lastVoiceControlId,
      busyOperations: [
        ...(resolvingEntry ? ["analysis_entry_resolution"] : []),
        ...(headerSnapshotLoading ? ["analysis_header_snapshot"] : []),
        ...(stockPreviewLoading ? ["analysis_stock_preview"] : []),
        ...(activeRunTask ? ["analysis_active_run"] : []),
      ],
      screenMetadata: {
        surface_mode: surfaceMode,
        workspace_tab: workspaceTab,
        active_ticker: activeTicker || null,
        active_run_id: activeRunTask?.runId || null,
        focused_run_id: focusedRunTask?.runId || focusedRunId || null,
        selected_history_debate_id: debateId || extractDebateId(activeEntry) || null,
        can_start_new_run: canStartNewRun,
        live_intent_ready: liveIntentReady,
        has_active_run: Boolean(activeRunTask),
        has_focused_run: hasFocusedRun,
        has_live_entry: Boolean(liveEntry),
        has_resolved_entry: Boolean(resolvedEntry),
        show_history_while_active: showHistoryWhileActive,
        resolving_entry: resolvingEntry,
        header_snapshot_loading: headerSnapshotLoading,
        stock_preview_loading: stockPreviewLoading,
        stock_preview_error: stockPreviewError,
      },
    };
  }, [
    activeVoiceControlId,
    activeEntry,
    activeRunTask,
    activeTicker,
    canStartNewRun,
    debateId,
    focusedRunId,
    focusedRunTask,
    hasFocusedRun,
    headerSnapshotLoading,
    lastVoiceControlId,
    liveEntry,
    liveIntentReady,
    previewTickerFromQuery,
    resolvedEntry,
    resolvingEntry,
    showHistoryWhileActive,
    showWorkspace,
    showStockBrowser,
    selectedStockSymbol,
    vaultKey,
    stockPreviewError,
    stockPreviewLoading,
    stockPreview,
    workspaceTab,
  ]);
  usePublishVoiceSurfaceMetadata(analysisVoiceSurfaceMetadata);
  const handleStartAnalysis = useCallback((ticker: string, pickSource = previewPickSource) => {
    const currentPreviewTicker = String(ticker || "").trim().toUpperCase();
    if (!currentPreviewTicker || !userId || showWorkspace || !vaultOwnerToken || launchPendingRef.current) return;
    if (activeRunTask?.runId) {
      showDebateAlreadyRunningToast(toast, {
        description: "Open the active debate before starting a new one.",
      });
      router.replace(buildKaiMarketRoute("analysis", { focus: "active" }));
      return;
    }
    launchPendingRef.current = true;
    const attempt = ++previewStartRef.current;
    setStartingPreviewDebate(true);
    void getStockContext(currentPreviewTicker, vaultOwnerToken)
      .then((context) => {
        // Back, a different stock or a tab change revokes this presentation's
        // pending launch. A late context response must not navigate back into it.
        if (previewStartRef.current !== attempt) return;
        setResolvedEntry(null);
        setLiveEntry(null);
        setFocusedRunId(null);
        setFocusedRunTask(null);
        setAnalysisParams({
          ticker: currentPreviewTicker,
          userId,
          riskProfile: context.user_risk_profile || "balanced",
          launchConfirmed: true,
          userContext: context,
          pickSource,
        });
        setShowHistoryWhileActive(false);
        setWorkspaceTab("summary");
        router.replace(
          buildKaiMarketRoute("analysis", {
            focus: "active",
            view: "summary",
            ticker: currentPreviewTicker,
          }),
        );
      })
      .catch(() => {
        if (previewStartRef.current === attempt) toast.error("Could not start debate.");
      })
      .finally(() => {
        if (previewStartRef.current === attempt) {
          launchPendingRef.current = false;
          setStartingPreviewDebate(false);
        }
      });
  }, [
    previewPickSource,
    activeRunTask?.runId,
    router,
    setAnalysisParams,
    showWorkspace,
    userId,
    vaultOwnerToken,
  ]);
  const handleStartDebateFromPreview = useCallback(() => handleStartAnalysis(previewTickerRaw), [handleStartAnalysis, previewTickerRaw]);
  const handleSelectTicker = handleStartAnalysis;
  const handleBrowseRecommendations = useCallback(() => {
    setAnalysisParams(null);
    setShowHistoryWhileActive(false);
    router.replace(buildKaiMarketRoute("analysis"), { scroll: false });
  }, [router, setAnalysisParams]);
  const handleBackToHistory = useCallback(() => {
    setAnalysisParams(null);
    setLiveEntry(null);
    setResolvedEntry(null);
    setFocusedRunId(null);
    setFocusedRunTask(null);
    setShowHistoryWhileActive(true);
    router.replace(buildKaiMarketRoute("analysis", { view: "history" }), { scroll: false });
  }, [router, setAnalysisParams]);
  const handleOpenActiveAnalysis = useCallback(() => {
    if (!activeRunTask) return;
    setFocusedRunId(activeRunTask.runId);
    setShowHistoryWhileActive(false);
    setWorkspaceTab("debate");
    router.push(buildKaiMarketRoute("analysis", {
      focus: "active", run_id: activeRunTask.runId, view: "debate",
    }), { scroll: false });
  }, [activeRunTask, router]);
  useLocalOnboardingActionHandler("analysis.back_to_history", () => {
    handleBackToHistory();
    return { status: "succeeded", summary: "Analysis history opened." };
  });
  useLocalOnboardingActionHandler("analysis.open_debate_tab", () => {
    setWorkspaceView("debate");
    return { status: "succeeded", summary: "Debate opened." };
  });
  useLocalOnboardingActionHandler("analysis.open_summary_tab", () => {
    setWorkspaceView("summary");
    return { status: "succeeded", summary: "Summary tab opened." };
  });
  useLocalOnboardingActionHandler("analysis.open_detailed_tab", () => {
    setWorkspaceView("detailed");
    return { status: "succeeded", summary: "Detailed analysis opened." };
  });
  useLocalOnboardingActionHandler("analysis.cancel_active", () => {
    if (!liveIntentReady) return { status: "blocked", summary: "There is no active analysis to cancel." };
    handleCloseLiveDebate();
    return { status: "succeeded", summary: "Analysis cancelled." };
  });
  useLocalOnboardingActionHandler("analysis.resume_active", () => {
    if (!activeRunTask) return { status: "blocked", summary: "There is no active analysis to resume." };
    handleOpenActiveAnalysis();
    return { status: "succeeded", summary: "Active analysis opened." };
  });
  useLocalOnboardingActionHandler("analysis.confirm_preview", () => {
    if (!stockPreview) return { status: "blocked", summary: "Wait for the current stock preview before starting a debate." };
    handleStartDebateFromPreview();
    return { status: "started", summary: "Starting the confirmed analysis debate." };
  });
  const activeRawCard = (activeEntry?.raw_card || {}) as Record<string, unknown>;
  const activeSnapshotRaw =
    activeRawCard.market_snapshot &&
    typeof activeRawCard.market_snapshot === "object" &&
    !Array.isArray(activeRawCard.market_snapshot)
      ? (activeRawCard.market_snapshot as Record<string, unknown>)
      : null;
  const savedHeaderSnapshot = readAnalysisMarketSnapshot(activeSnapshotRaw, activeTicker);
  const cachedHeaderSnapshot =
    showWorkspace && activeTicker && userId
      ? getLatestMarketSnapshotFromCache(userId, activeTicker)
      : null;
  const quoteObservedEpoch = savedHeaderSnapshot?.observed_at
    ? Date.parse(savedHeaderSnapshot.observed_at)
    : NaN;
  const analysisRunEpoch = activeEntry?.timestamp ? Date.parse(activeEntry.timestamp) : NaN;
  // Pin freshly completed analyses (within 10 minutes of completion or quote time)
  // to their exact analysis quote so header and opening sentence match even after hours.
  const freshestAnalysisEpoch =
    Number.isFinite(analysisRunEpoch) && Number.isFinite(quoteObservedEpoch)
      ? Math.max(analysisRunEpoch, quoteObservedEpoch)
      : Number.isFinite(analysisRunEpoch)
        ? analysisRunEpoch
        : quoteObservedEpoch;
  const pinToSavedAnalysisQuote =
    savedHeaderSnapshot !== null &&
    savedHeaderSnapshot.last_price !== null &&
    savedHeaderSnapshot.last_price > 0 &&
    Number.isFinite(freshestAnalysisEpoch) &&
    Math.abs(Date.now() - freshestAnalysisEpoch) <= 10 * 60 * 1000;
  const headerSnapshot = pinToSavedAnalysisQuote
    ? savedHeaderSnapshot
    : pickPreferredMarketSnapshot(
        pickPreferredMarketSnapshot(savedHeaderSnapshot, cachedHeaderSnapshot, activeTicker),
        headerSnapshotState,
        activeTicker,
      );
  const loadAnalysisHistory = useStockHistoryLoader(
    showWorkspace && activeTicker ? userId || null : null,
  );
  const activeDecisionAction = useMemo<"Buy" | "Hold" | "Sell" | null>(() => {
    const raw = String(activeEntry?.decision || "").trim().toLowerCase();
    if (raw === "buy" || raw === "strong_buy") return "Buy";
    if (raw === "sell" || raw === "reduce") return "Sell";
    if (raw === "hold") return "Hold";
    return null;
  }, [activeEntry?.decision]);
  const activeCompanyName = [
    typeof activeRawCard.company_name === "string" ? activeRawCard.company_name.trim() : "",
    typeof activeSnapshotRaw?.company_name === "string" ? activeSnapshotRaw.company_name.trim() : "",
    typeof headerSnapshot?.company_name === "string" ? headerSnapshot.company_name.trim() : "",
  ].find((name) => Boolean(name) && name.toUpperCase() !== activeTicker) || null;
  const hasHeaderPrice =
    typeof headerSnapshot?.last_price === "number" &&
    Number.isFinite(headerSnapshot.last_price) &&
    headerSnapshot.last_price > 0;
  const isLiveAnalysisStreaming =
    liveIntentReady &&
    !activeEntry &&
    liveStreamState === "running" &&
    (activeRunTask ?? focusedRunTask)?.status !== "failed" &&
    (activeRunTask ?? focusedRunTask)?.status !== "canceled";
  const isResolvingHeaderQuote =
    showWorkspace && Boolean(activeTicker) && headerQuoteSettledTicker !== activeTicker;
  const waitingForHeaderPrice =
    !hasHeaderPrice &&
    (headerSnapshotLoading || isResolvingHeaderQuote || isLiveAnalysisStreaming);
  const headerPriceLabel = hasHeaderPrice
    ? formatNativeCurrency(
        headerSnapshot?.last_price ?? null,
        headerSnapshot?.currency ?? savedHeaderSnapshot?.currency ?? inferListingCurrency(activeTicker),
      )
    : waitingForHeaderPrice
      ? "Loading live price..."
      : "Price unavailable";
  const headerChangePct = headerSnapshot?.change_pct ?? null;
  const observedQuoteTime = headerSnapshot?.observed_at ?? null;
  const showsSavedQuote = savedHeaderSnapshot !== null && headerSnapshot === savedHeaderSnapshot;

  useEffect(() => {
    if (!showWorkspace || !activeTicker || !userId) {
      setHeaderSnapshot(null);
      setHeaderSnapshotLoading(false);
      setHeaderQuoteSettledTicker(null);
      return;
    }

    let cancelled = false;
    const cache = CacheService.getInstance();
    const cached = getLatestMarketSnapshotFromCache(userId, activeTicker);
    setHeaderSnapshotLoading(!cached);
    if (!cancelled) {
      setHeaderSnapshot((prev) => pickPreferredMarketSnapshot(prev, cached, activeTicker));
    }

    const syncFromCachedQuotes = () => {
      if (cancelled) return;
      const next = getLatestMarketSnapshotFromCache(userId, activeTicker);
      if (!next) return;
      setHeaderSnapshot((prev) => pickPreferredMarketSnapshot(prev, next, activeTicker));
      setHeaderSnapshotLoading(false);
    };

    const unsubscribeCache = cache.subscribe((event) => {
      if (cancelled || event.type !== "set") return;
      if (!event.key.startsWith(`kai_market_home_${userId}_`)) return;
      syncFromCachedQuotes();
    });
    const unsubscribePublicQuotes = subscribePublicStockQuotes(syncFromCachedQuotes);

    void (async () => {
      try {
        const live = await fetchLatestMarketSnapshot({
          userId,
          ticker: activeTicker,
          vaultOwnerToken: vaultOwnerToken || "",
          daysBack: 7,
        });
        if (!cancelled) {
          setHeaderSnapshot((prev) => pickPreferredMarketSnapshot(prev, live, activeTicker));
        }
      } catch {
        // Keep best known cached value.
      } finally {
        if (!cancelled) {
          setHeaderSnapshotLoading(false);
          setHeaderQuoteSettledTicker(activeTicker);
        }
      }
    })();

    return () => {
      cancelled = true;
      unsubscribeCache();
      unsubscribePublicQuotes();
    };
  }, [activeTicker, showWorkspace, userId, vaultOwnerToken]);

  useEffect(() => {
    if (!userId) {
      setPreviewPickSource("default");
      return;
    }
    const querySource = previewPickSourceFromQuery;
    if (querySource) {
      setPreviewPickSource(querySource);
      return;
    }
    setPreviewPickSource(activePickSource);
  }, [activePickSource, previewPickSourceFromQuery, userId]);

  useEffect(() => {
    if (stockPreview?.active_pick_source) setPreviewPickSource(stockPreview.active_pick_source);
  }, [stockPreview]);

  useEffect(() => {
    if (
      summaryLoadingToastIdRef.current !== null &&
      workspaceTab === "summary" &&
      resolvedEntry
    ) {
      toast.dismiss(summaryLoadingToastIdRef.current);
      toast.success("Summary ready.");
      summaryLoadingToastIdRef.current = null;
    }
  }, [resolvedEntry, workspaceTab]);

  useEffect(
    () => () => {
      if (summaryLoadingToastIdRef.current !== null) {
        toast.dismiss(summaryLoadingToastIdRef.current);
        summaryLoadingToastIdRef.current = null;
      }
    },
    []
  );

  if (localAnalysisPreview) {
    return <KaiAnalysisPreviewView />;
  }

  if (!user || !userId) {
    return (
      <div className="flex min-h-96 w-full min-w-0 items-center justify-center">
        <NativeTestBeacon
          routeId={ROUTES.KAI_ANALYSIS}
          marker="native-route-kai-analysis"
          authState={user ? "authenticated" : "pending"}
          dataState="loading"
        />
        <HushhLoader variant="inline" label={toInvestorLoading("ANALYSIS")} />
      </div>
    );
  }

  if (!vaultKey) {
    return (
      <div className="w-full min-w-0 space-y-4">
        {showStockBrowser ? <KaiStocksView onSelectedSymbolChange={setSelectedStockSymbol} /> : null}
        <NativeTestBeacon
          routeId={ROUTES.KAI_ANALYSIS}
          marker="native-route-kai-analysis"
          authState={user ? "authenticated" : "pending"}
          dataState="unavailable-valid"
          errorCode="vault_locked"
          errorMessage="Vault locked"
        />
        <SurfaceCard>
          <SurfaceCardContent className="p-4 text-center">
          <h2 className="ui-text-section-label">Unlock your Vault to continue</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Your portfolio and saved analysis stay encrypted in Vault. Unlock it to reopen analysis,
            review history, or start a new debate with your stored holdings context.
          </p>
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            <MorphyButton onClick={() => setVaultDialogOpen(true)}>
              Unlock Vault
            </MorphyButton>
            <MorphyButton
              variant="none"
              effect="fade"
              onClick={() => router.push(ROUTES.KAI_HOME)}
            >
              Return to Market
            </MorphyButton>
          </div>
          </SurfaceCardContent>
        </SurfaceCard>
        <VaultUnlockDialog
          user={user}
          open={vaultDialogOpen}
          onOpenChange={setVaultDialogOpen}
          onSuccess={() => setVaultDialogOpen(false)}
          title="Unlock your Vault"
          description="Unlock to open saved analysis history and run stock research."
        />
      </div>
    );
  }

  return (
    <>
      {showWorkspace ? <NativeFinanceLayer pane="analysis" active title="Analysis" contentPresentation="rich" sections={[]} fallback={null} /> : null}
      {showWorkspace ? (
        <div
          className="w-full min-w-0 max-w-full"
          data-testid={liveIntentReady ? "kai-analysis-active-run" : "kai-analysis-primary"}
        >
          <NativeTestBeacon
            routeId={ROUTES.KAI_ANALYSIS}
            marker="native-route-kai-analysis"
            authState={user ? "authenticated" : "pending"}
            dataState="loaded"
          />
          <KaiWorkspaceHeader
              workspace="analysis"
              title="Analysis"
              description="Review the stock analysis and plain-English recommendation."
              actions={
                <>
                  {!liveIntentReady ? (
                    <MorphyButton
                      variant="none"
                      effect="fade"
                      size="sm"
                      onClick={handleBackToHistory}
                      data-voice-control-id="analysis_back_to_history"
                    >
                      <Icon icon={ArrowLeft} size="xs" className="mr-1" />
                      Back to history
                    </MorphyButton>
                  ) : null}
                  {liveIntentReady ? (
                    <MorphyButton
                      variant="none"
                      effect="fade"
                      size="sm"
                      onClick={handleCloseLiveDebate}
                      data-voice-control-id="analysis_cancel"
                    >
                      <Icon icon={X} size="xs" className="mr-1" />
                      Cancel
                    </MorphyButton>
                  ) : null}
                </>
              }
          />
          <AppPageContentRegion className="min-w-0 max-w-full">
            <div ref={workspaceTopRef} className="min-w-0 max-w-full scroll-mt-[var(--app-top-content-offset)]">
              <SurfaceStack compact className="min-w-0 max-w-full">
            <SurfaceCard>
              <SurfaceCardContent className="px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3">
                  <SymbolAvatar symbol={activeTicker} name={activeCompanyName || activeTicker} size="lg" loading="eager" />
                  <div className="min-w-0">
                    <div
                      role="heading"
                      aria-level={2}
                      className="ui-text-section-label"
                    >
                      {activeTicker}
                    </div>
                    {activeCompanyName ? (
                      <p className="truncate text-xs text-muted-foreground">{activeCompanyName}</p>
                    ) : null}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium tabular-nums text-muted-foreground">
                    {headerPriceLabel}
                  </span>
                  {headerChangePct !== null ? (
                    <span
                      className={cn(
                        "rounded px-1.5 py-0.5 text-xs font-medium tabular-nums",
                        headerChangePct >= 0
                          ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                          : "bg-rose-500/10 text-rose-600 dark:text-rose-400"
                      )}
                    >
                      {headerChangePct >= 0 ? "+" : ""}
                      {headerChangePct.toFixed(2)}%
                    </span>
                  ) : !waitingForHeaderPrice ? (
                    <span className="text-xs text-muted-foreground">Session change unavailable</span>
                  ) : null}
                  {observedQuoteTime ? (
                    <time dateTime={observedQuoteTime} className="text-xs text-muted-foreground">
                      {showsSavedQuote ? "Saved quote" : "Quoted"} {formatOverviewAsOf(observedQuoteTime)}
                    </time>
                  ) : showsSavedQuote ? (
                    <span className="text-xs text-muted-foreground">Saved quote</span>
                  ) : null}
                </div>
              </div>
              </SurfaceCardContent>
            </SurfaceCard>
            {activeTicker ? (
              <SurfaceCard>
                <SurfaceCardContent className="px-4 py-3">
                  <StockHistoryPanel
                    symbol={activeTicker}
                    loadHistory={loadAnalysisHistory}
                    market={inferListingCurrency(activeTicker) === "INR" ? "IN" : "US"}
                    liveQuote={
                      hasHeaderPrice && headerSnapshot?.last_price
                        ? {
                            symbol: activeTicker,
                            price: headerSnapshot.last_price,
                            changePct: headerChangePct,
                            quotedAt: observedQuoteTime,
                            source: headerSnapshot.source ?? null,
                            stale: false,
                            delayed: false,
                          }
                        : null
                    }
                    enableLiveIntraday={false}
                    decision={
                      activeDecisionAction
                        ? {
                            action: activeDecisionAction,
                            detail:
                              typeof activeEntry?.final_statement === "string"
                                ? activeEntry.final_statement
                                : undefined,
                          }
                        : null
                    }
                  />
                </SurfaceCardContent>
              </SurfaceCard>
            ) : null}
            <div className="min-w-0 space-y-3">
              <button type="button" data-voice-control-id="analysis_tab_summary" className="min-h-11 text-sm font-semibold" onClick={() => setWorkspaceView("summary")}>Overview</button>
              <div className="min-w-0 max-w-full">
                {activeEntry ? (
                  <div className="space-y-3">
                    {focusedRunTask?.persistenceState === "pending" ? (
                      <div className="rounded-2xl border border-amber-500/25 bg-amber-500/8 px-4 py-3 text-sm text-amber-700 dark:text-amber-300">
                        Saving this analysis to your private history...
                      </div>
                    ) : null}
                    {focusedRunTask?.persistenceState === "failed" ? (
                      <div className="rounded-2xl border border-rose-500/25 bg-rose-500/8 px-4 py-3 text-sm text-rose-700 dark:text-rose-300">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <span>{focusedRunTask.persistenceError || "History save failed for this debate."}</span>
                          <MorphyButton
                            size="sm"
                            data-voice-control-id="analysis_retry_save"
                            onClick={() => void DebateRunManagerService.retryTaskPersistence(focusedRunTask.runId)}
                          >
                            Retry save
                          </MorphyButton>
                        </div>
                      </div>
                    ) : null}
                    <AnalysisSummaryView
                      entry={activeEntry}
                      onReanalyze={handleReanalyze}
                      embedded
                      userId={userId}
                      vaultOwnerToken={vaultOwnerToken || undefined}
                      showHeader={false}
                    />
                  </div>
                ) : liveStreamState !== "error" &&
                  (activeRunTask ?? focusedRunTask)?.status !== "failed" &&
                  (activeRunTask ?? focusedRunTask)?.status !== "canceled" ? (
                  <SurfaceCard data-testid="analysis-in-progress-card">
                    <SurfaceCardContent className="space-y-3 p-4">
                      {(() => {
                        const progressSummary =
                          hasHeaderPrice && headerChangePct !== null
                            ? `${activeCompanyName || activeTicker} is trading at ${headerPriceLabel} (${headerChangePct >= 0 ? "+" : ""}${headerChangePct.toFixed(2)}% today). Checking filings, news, and valuation before issuing one final Buy, Hold, or Sell call.`
                            : hasHeaderPrice
                              ? `${activeCompanyName || activeTicker} is trading at ${headerPriceLabel}. Checking filings, news, and valuation before issuing one final Buy, Hold, or Sell call.`
                              : `Checking live pricing, filings, news, and valuation for ${activeCompanyName || activeTicker} before issuing one final Buy, Hold, or Sell call.`;
                        return (
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="space-y-0.5">
                                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                  Analysis in progress · {activeTicker || "Stock"}
                                </p>
                                <p className="text-base font-semibold leading-snug text-foreground">
                                  Preparing your verdict on {activeTicker || "this stock"}
                                </p>
                              </div>
                              <span
                                data-testid="analysis-pending-badge"
                                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-muted/60 px-3 py-1 text-xs font-semibold text-muted-foreground"
                              >
                                <Icon
                                  icon={Loader2}
                                  size="xs"
                                  className="shrink-0 animate-spin"
                                  aria-hidden="true"
                                />
                                Checking
                              </span>
                            </div>
                            <p className="text-sm leading-relaxed text-foreground/90">{progressSummary}</p>
                            <div className="flex items-center gap-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
                              <span>
                                Reviewing {activeTicker || "stock"} fundamentals, sentiment, and valuation - your final call will appear here once checks complete.
                              </span>
                            </div>
                          </div>
                        );
                      })()}
                    </SurfaceCardContent>
                  </SurfaceCard>
                ) : null}
              </div>
              <div className="min-w-0 max-w-full">
                {activeRunTask ? (
                  <DebateStreamView
                    runId={activeRunTask.runId}
                    ticker={activeRunTask.ticker}
                    userId={activeRunTask.userId}
                    riskProfile={analysisParams?.riskProfile || "balanced"}
                    vaultOwnerToken={vaultOwnerToken || ""}
                    vaultKey={vaultKey}
                    portfolioContextOverride={analysisParams?.portfolioContext || null}
                    portfolioSource={analysisParams?.portfolioSource}
                    pickSource={analysisParams?.pickSource}
                    onClose={handleCloseLiveDebate}
                    onDecisionReady={handleLiveDecisionReady}
                    onDecisionPersisted={handleLiveDecisionPersisted}
                    showHeader={false}
                    detailsExpanded={workspaceTab === "debate" || !activeEntry}
                    onDetailsExpandedChange={open => setWorkspaceView(open ? "debate" : "summary")}
                    onStreamStateChange={setLiveStreamState}
                  />
                ) : focusedRunTask ? (
                  <DebateStreamView
                    runId={focusedRunTask.runId}
                    ticker={focusedRunTask.ticker}
                    userId={focusedRunTask.userId}
                    riskProfile={analysisParams?.riskProfile || "balanced"}
                    vaultOwnerToken={vaultOwnerToken || ""}
                    vaultKey={vaultKey}
                    portfolioContextOverride={analysisParams?.portfolioContext || null}
                    portfolioSource={analysisParams?.portfolioSource}
                    pickSource={analysisParams?.pickSource}
                    onClose={handleCloseLiveDebate}
                    onDecisionReady={handleLiveDecisionReady}
                    onDecisionPersisted={handleLiveDecisionPersisted}
                    showHeader={false}
                    detailsExpanded={workspaceTab === "debate" || !activeEntry}
                    onDetailsExpandedChange={open => setWorkspaceView(open ? "debate" : "summary")}
                    onStreamStateChange={setLiveStreamState}
                  />
                ) : canStartNewRun && analysisParams ? (
                  <DebateStreamView
                    ticker={analysisParams.ticker}
                    userId={analysisParams.userId}
                    riskProfile={analysisParams.riskProfile}
                    vaultOwnerToken={vaultOwnerToken || ""}
                    vaultKey={vaultKey}
                    portfolioContextOverride={analysisParams?.portfolioContext || null}
                    portfolioSource={analysisParams?.portfolioSource}
                    pickSource={analysisParams?.pickSource}
                    onClose={handleCloseLiveDebate}
                    onDecisionReady={handleLiveDecisionReady}
                    onDecisionPersisted={handleLiveDecisionPersisted}
                    showHeader={false}
                    detailsExpanded={workspaceTab === "debate" || !activeEntry}
                    onDetailsExpandedChange={open => setWorkspaceView(open ? "debate" : "summary")}
                    onStreamStateChange={setLiveStreamState}
                  />
                ) : activeEntry ? (
                  <Collapsible open={workspaceTab === "debate"} onOpenChange={open => setWorkspaceView(open ? "debate" : "summary")}>
                    <CollapsibleTrigger asChild><button type="button" data-voice-control-id="analysis_tab_debate" className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl bg-card px-4 text-left text-sm font-medium">Full research breakdown<ChevronDown className="size-4" /></button></CollapsibleTrigger>
                    <CollapsibleContent><HistoryDebateReplay entry={activeEntry} /></CollapsibleContent>
                  </Collapsible>
                ) : (
                  <div className="rounded-2xl border border-dashed border-border/60 bg-background/80 p-4 text-sm text-muted-foreground">
                    {toInvestorMessage("ANALYSIS_UNAVAILABLE", { ticker: activeTicker })}
                  </div>
                )}
              </div>
              <Collapsible open={workspaceTab === "detailed"} onOpenChange={open => setWorkspaceView(open ? "detailed" : "summary")}>
                <CollapsibleTrigger asChild><button type="button" data-voice-control-id="analysis_tab_detailed" className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl bg-card px-4 text-left text-sm font-medium">Detailed record and sources<ChevronDown className="size-4" /></button></CollapsibleTrigger>
                <CollapsibleContent><div className="mt-3 min-w-0 max-w-full">
                {activeEntry ? (
                  <HistoryDetailView
                    entry={activeEntry}
                    onReanalyze={handleReanalyze}
                    embedded
                    userId={userId}
                    vaultOwnerToken={vaultOwnerToken || undefined}
                    showHeader={false}
                  />
                ) : (
                  <div className="rounded-2xl border border-dashed border-border/60 bg-background/80 p-4 text-sm text-muted-foreground">
                    Detailed analysis will appear once the first recommendation is complete.
                  </div>
                )}
              </div>
                </CollapsibleContent>
              </Collapsible>
            </div>
              </SurfaceStack>
            </div>
          </AppPageContentRegion>
        </div>
      ) : !resolvingEntry ? (
        <div className="w-full min-w-0 max-w-full" data-testid="kai-analysis-primary">
          <NativeTestBeacon
            routeId={ROUTES.KAI_ANALYSIS}
            marker="native-route-kai-analysis"
            authState={user ? "authenticated" : "pending"}
            dataState={stockPreviewLoading ? "loading" : "loaded"}
            errorCode={stockPreviewError ? "stock_preview" : null}
            errorMessage={stockPreviewError}
          />
          <KaiWorkspaceHeader
              workspace="analysis"
              title={
                <span className="inline-flex flex-wrap items-center gap-2">
                  Stocks
                  {historyCount > 0 ? (
                    <Badge variant="secondary" className="text-one-caption">{historyCount}</Badge>
                  ) : null}
                </span>
              }
              description="Browse companies and review saved analysis."
          />
          <AppPageContentRegion className="min-w-0 max-w-full">
            <SurfaceStack compact className="min-w-0 max-w-full">
          {startingPreviewDebate ? <p role="status" className="py-2 text-sm text-muted-foreground">Preparing analysis…</p> : null}
          <KaiStocksView savedDecisions={savedStockDecisions} browseStocks={showStockBrowser} historyRequested={showHistoryWhileActive} onHistoryClose={() => { setShowHistoryWhileActive(false); if (searchParams.get("view") === "history") { router.replace(buildKaiMarketRoute("analysis"), { scroll: false }); } }} onAnalyze={handleSelectTicker} onSelectedSymbolChange={setSelectedStockSymbol} history={<AnalysisHistoryDashboard
            userId={userId}
            vaultKey={vaultKey}
            vaultOwnerToken={vaultOwnerToken || ""}
            onSelectTicker={handleSelectTicker}
            onViewHistory={handleViewHistory}
            onHistoryCount={setHistoryCount}
            showDebateInputs={false}
          />} />
          {missingEntryRouteId && missingEntryRouteId === (analysisEntryId || debateId) ? (
            <SurfaceCard className="w-full" data-testid="kai-analysis-unavailable">
              <SurfaceCardContent className="p-4 text-center">
                <h2 className="ui-text-section-label">This analysis is no longer available</h2>
                <p className="mt-2 text-sm text-muted-foreground">
                  It may have expired, been deleted, or never finished saving to your history.
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <MorphyButton variant="none" effect="fade" onClick={handleBackToHistory}>
                    Back to history
                  </MorphyButton>
                </div>
              </SurfaceCardContent>
            </SurfaceCard>
          ) : null}
          <KaiControlSurface
            open={Boolean(previewTickerFromQuery)}
            onOpenChange={(open) => {
              if (open) return;
              handleBrowseRecommendations();
            }}
            leading={
              previewTickerFromQuery ? (
                <SymbolAvatar
                  symbol={previewTickerFromQuery}
                  name={previewCompany || previewTickerFromQuery}
                  size="lg"
                />
              ) : null
            }
            eyebrow="Stock analysis"
            title={previewCompany || previewTickerFromQuery || "Stock preview"}
            description={previewCompany ? previewTickerFromQuery : undefined}
            headerTextOverflow="wrap"
            surfaceClassName="app-type-compact !max-h-[calc(100dvh-var(--kb-height,0px))]"
            footer={
              <div className="flex w-full justify-center">
                <Button
                  size="standard"
                  onClick={handleStartDebateFromPreview}
                  disabled={stockPreviewLoading || startingPreviewDebate || !stockPreview}
                >
                  {startingPreviewDebate ? "Preparing analysis..." : "Start full analysis"}
                </Button>
              </div>
            }
          >
            <StockComparisonPreview
              preview={stockPreview}
              marketSnapshot={previewMarketSnapshot}
              loading={stockPreviewLoading}
              error={stockPreviewError}
              onStartDebate={handleStartDebateFromPreview}
              onBrowseRecommendations={handleBrowseRecommendations}
              activePickSource={previewPickSource}
              onPickSourceChange={setPreviewPickSource}
              compact
              starting={startingPreviewDebate}
              embeddedInDetailSurface
              showStartAction={false}
            />
          </KaiControlSurface>
          {activeRunTask ? (
            <SurfaceCard accent="sky" className="w-full">
              <SurfaceCardContent className="px-3 py-2 text-xs text-accent-strong">
              Analysis for <span className="font-semibold">{activeRunTask.ticker}</span> is still
              running in the background.
              <MorphyButton
                variant="none"
                effect="fade"
                size="sm"
                className="ml-2 h-7 px-2 text-xs"
                data-voice-control-id="analysis_open_active"
                onClick={handleOpenActiveAnalysis}
              >
                Open active analysis
              </MorphyButton>
              </SurfaceCardContent>
            </SurfaceCard>
          ) : null}

            </SurfaceStack>
          </AppPageContentRegion>
        </div>
      ) : null}

      {resolvingEntry ? (
        <div className="flex min-h-64 w-full min-w-0 items-center justify-center">
          <HushhLoader variant="inline" label="Loading saved analysis..." />
        </div>
      ) : null}
    </>
  );
}

export default function KaiAnalysisPage() {
  const searchParams = useSearchParams();
  const params = new URLSearchParams(searchParams.toString());
  const legacyTab = params.get("tab");
  if (legacyTab && ["history", "debate", "summary", "transcript"].includes(legacyTab)) {
    params.set("view", legacyTab);
  }
  params.delete("tab");
  return (
    <Suspense fallback={<HushhLoader label="Loading analysis..." variant="fullscreen" />}>
      <ClientRedirect to={buildKaiMarketRoute("analysis", Object.fromEntries(params.entries()))} />
    </Suspense>
  );
}
