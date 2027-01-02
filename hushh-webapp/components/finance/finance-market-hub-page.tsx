"use client";

import { NativeFinanceReactOnly, NativeFinanceRoute } from "./native-finance-workspace";
import { useEffect, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";

import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { SurfaceStack } from "@/components/app-ui/surfaces";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { Skeleton } from "@/components/ui/skeleton";
import { KaiWorkspaceHeader } from "@/components/finance/finance-workspace-header";
import { StocksBrowserSkeleton } from "@/components/finance/shared/finance-loading-skeletons";
import { PageHeader } from "@/components/app-ui/page-sections";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import type { FlowState } from "@/components/finance/finance-flow";
import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { useAuth } from "@/lib/firebase/auth-context";
import { useStepProgress } from "@/lib/progress/step-progress-context";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { useVault } from "@/lib/vault/vault-context";
import {
  resolveRegisteredTopShellTabValue,
  TOP_SHELL_TAB_REGISTRY,
} from "@/lib/navigation/top-shell-tabs";
import { useTopShellTabSwipeState } from "@/lib/navigation/top-shell-tab-swipe-progress";
import { KAI_MARKET_PATH, ROUTES } from "@/lib/navigation/routes";
import { KaiPreviewRouter } from "@/components/finance/views/finance-preview-router";
import { KaiMarketHomeProvider } from "@/components/finance/shared/finance-market-home-context";
import { scheduleFinanceWorkspaceWarmup } from "@/lib/finance/finance-workspace-warmup";
import { beginRouteTransition } from "@hushh/morphy/ui/hooks/use-route-transition";
import { resetKaiBottomChromeVisibility } from "@/lib/navigation/finance-bottom-chrome-visibility";
import { scrollAppToTop, useScrollReset } from "@/lib/navigation/use-scroll-reset";
import marketBriefingStyles from "@/components/finance/shared/market-briefing.module.css";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";

const portfolioLoading = (
  <div className="flex min-h-64 w-full items-center justify-center">
    <HushhLoader variant="inline" label="Loading portfolio" />
  </div>
);
const stocksLoading = (
  <div className="w-full min-w-0 max-w-full">
    <KaiWorkspaceHeader
      workspace="analysis"
      title="Stocks"
      description="Browse companies and review saved analysis."
    />
    <AppPageContentRegion className="min-w-0 max-w-full">
      <SurfaceStack compact className="min-w-0 max-w-full">
        <section
          aria-label="US Stocks"
          className="pb-[calc(var(--bottom-chrome-stack-height,148px)+40px)]"
        >
          <StocksBrowserSkeleton
            toolbarActions={<Skeleton className="h-11 w-[96px] shrink-0 rounded-full" />}
          />
        </section>
      </SurfaceStack>
    </AppPageContentRegion>
  </div>
);

const LazyKaiFlow = dynamic(
  () => import("@/components/finance/finance-flow").then((mod) => mod.KaiFlow),
  { loading: () => portfolioLoading },
);

const LazyKaiAnalysisPageContent = dynamic(
  () => import("@/app/one/finance/analysis/page").then((mod) => mod.KaiAnalysisPageContent),
  { loading: () => stocksLoading },
);

const FINANCE_TAB_DEFINITION = TOP_SHELL_TAB_REGISTRY.finance;
type PortfolioTab = (typeof FINANCE_TAB_DEFINITION.tabs)[number]["value"];

// Embla owns the pager through settle, independently of Morphy springs.
// Only cold panels need to subscribe to those ownership changes.
function ColdFinancePanel({ active, onReady, children }: {
  active: boolean;
  onReady: (ready: true) => void;
  children: ReactNode;
}) {
  const { pagerOwned } = useTopShellTabSwipeState(FINANCE_TAB_DEFINITION.id);
  useEffect(() => {
    if (pagerOwned) return;
    let cancel: (() => void) | undefined;
    const mount = () => {
      if (isMotionActive()) cancel = afterMotion(mount);
      else onReady(true);
    };
    const timer = active ? undefined : window.setTimeout(mount, 1200);
    if (active) mount();
    return () => {
      window.clearTimeout(timer);
      cancel?.();
    };
  }, [active, onReady, pagerOwned]);

  return active ? children : null;
}

/** A tab that already has something to show opens without the loading line. */
function hasSavedCopy(owner: string | undefined, tab: PortfolioTab) {
  return Boolean(owner && CacheService.getInstance().peek(
    tab === "portfolio" ? CACHE_KEYS.PORTFOLIO_DATA(owner) : CACHE_KEYS.KAI_MARKET_HOME_BASELINE(owner, 7),
  )?.data);
}

/** Canonical query-tabbed Finance workspace. */
export function KaiMarketHubPage() {
  const { user, userId, loading: authLoading } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const { registerSteps, completeStep, reset } = useStepProgress();
  const router = useRouter();
  const searchParams = useSearchParams();
  const nativeFrame = useRef<HTMLDivElement | null>(null);
  const [initialized, setInitialized] = useState(false);
  const rawRequestedTab = String(
    searchParams.get(FINANCE_TAB_DEFINITION.queryParam) || "",
  )
    .trim()
    .toLowerCase();
  const activeTab = resolveRegisteredTopShellTabValue(
    FINANCE_TAB_DEFINITION,
    searchParams.get(FINANCE_TAB_DEFINITION.queryParam),
  ) as PortfolioTab;

  useEffect(() => {
    if (rawRequestedTab === "advisors") {
      router.replace(`${ROUTES.KAI_PORTFOLIO_ANALYSIS}?focus=advisors`);
    }
  }, [rawRequestedTab, router]);
  const [firstTab] = useState(activeTab);
  const [flowState, setFlowState] = useState<FlowState>(
    activeTab === "portfolio" ? "checking" : "dashboard",
  );
  const [visibleTab, setVisibleTab] = useState<PortfolioTab>(activeTab);
  useScrollReset(visibleTab, { afterLayout: true });
  const [portfolioMounted, setPortfolioMounted] = useState<boolean>(activeTab === "portfolio");
  const [analysisMounted, setAnalysisMounted] = useState<boolean>(activeTab === "analysis");

  // The tab this page last asked the router for. A soft navigation reaches
  // `useSearchParams` a round trip AFTER the pane has moved, so `activeTab`
  // alone cannot tell "already requested" from "not requested".
  const requestedTabRef = useRef<PortfolioTab | null>(null);

  const navigateToTab = (tab: PortfolioTab) => {
    const destination = FINANCE_TAB_DEFINITION.tabs.find(
      (candidate) => candidate.value === tab,
    );
    if (!destination) return;
    requestedTabRef.current = tab;
    beginRouteTransition(
      destination.href,
      () => {
        resetKaiBottomChromeVisibility();
        router.replace(destination.href);
      },
      "tap",
      "contextual",
    );
  };

  // A tab press is the selection: the pager follows `visibleTab`, so it has to
  // change with the press, not with the URL echo. Waiting for the echo left the
  // pager's self-heal reading the old tab as the selection and dragging the
  // pane back to it.
  const selectTab = (tab: PortfolioTab) => {
    scrollAppToTop();
    setVisibleTab(tab);
    navigateToTab(tab);
  };

  // Settling a pane (a swipe, or the press above) confirms the URL. It must not
  // ask the router again for a tab it is already on its way to, because a second
  // `replace` pre-empts the first and restarts its round trip.
  const commitTab = (tab: PortfolioTab) => {
    if (tab === (requestedTabRef.current ?? activeTab)) return;
    navigateToTab(tab);
  };

  useEffect(() => {
    requestedTabRef.current = null;
    setVisibleTab(activeTab);
    resetKaiBottomChromeVisibility();
  }, [activeTab]);

  useEffect(() => {
    if (authLoading) return;
    if (!initialized) {
      if (!hasSavedCopy(user?.uid, firstTab)) registerSteps(2);
      setInitialized(true);
    }
    if (user) completeStep();
    return () => reset();
  }, [firstTab, authLoading, completeStep, initialized, registerSteps, reset, user]);

  useEffect(() => {
    if (initialized && flowState !== "checking") completeStep();
  }, [completeStep, flowState, initialized]);

  useEffect(() => {
    if (!userId) return;
    return scheduleFinanceWorkspaceWarmup({
      userId,
      vaultKey,
      vaultOwnerToken,
      // The warmup primes every Finance panel. Do not cancel it merely because
      // a swipe changed the query selection before the browser became idle.
      activeTab: "market",
    });
  }, [userId, vaultKey, vaultOwnerToken]);

  if (authLoading || !user || !userId) return null;

  // Finance is a One workspace, not a dashboard canvas. Match Location's
  // agent column and let the shared shell own the only outer gutter.
  return (
    <NativeFinanceRoute frame={nativeFrame} model={{ owner: userId, view: visibleTab, rich: visibleTab === "portfolio" && !(["checking", "dashboard"] as FlowState[]).includes(flowState), navigation: { tabs: FINANCE_TAB_DEFINITION.tabs,
      select: value => { selectTab(value as PortfolioTab); } } }}><AppPageShell ref={nativeFrame}
      as="div"
      fitContent
      width="agent"
      headerContentSpacing="compact"
      className={`relative ${financeStyles.workspace}`}
      data-finance-workspace="true"
      data-one-type-scale="16-14-12"
      nativeTest={{
        routeId: KAI_MARKET_PATH,
        marker: "native-route-kai-home",
        authState: "authenticated",
        dataState: flowState === "checking" ? "loading" : "loaded",
      }}
    >
      <AppPageHeaderRegion
        className="space-y-[var(--page-header-section-gap)]"
        data-finance-workspace-header="true"
      >
        <PageHeader
          title="Finance"
          titleRole="agent"
          titleVisuallyHidden
        />
        <NativeFinanceReactOnly>
          <TopBarRouteExtension width="agent" className="pb-0">
            <div data-top-chrome-collapse-consumer="">
              <TopShellTabs
                tabSet={{ ...FINANCE_TAB_DEFINITION, activeValue: visibleTab }}
                onValueChange={(value) => selectTab(value as PortfolioTab)}
              />
            </div>
          </TopBarRouteExtension>
        </NativeFinanceReactOnly>
      </AppPageHeaderRegion>
      <KaiMarketHomeProvider>
      <div data-top-extension-tight="true" className="min-w-0">
      <SwipeViews
        tabSetId={FINANCE_TAB_DEFINITION.id}
        activeValue={visibleTab}
        options={FINANCE_TAB_DEFINITION.tabs}
        onSelectionChange={(value) => setVisibleTab(value as PortfolioTab)}
        onSelectionCommit={(value) => commitTab(value as PortfolioTab)}
        heightMode="active"
        holdHeightDuringTransition={false}
        panelInset="page"
        viewportMinHeight="fill"
      >
        <div className={`w-full min-w-0 max-w-full ${marketBriefingStyles.typography} ${financeStyles.workspace}`}>
          <AppPageContentRegion>
            <KaiPreviewRouter />
          </AppPageContentRegion>
        </div>
        <div className={`mx-auto w-full min-w-0 max-w-full ${financeStyles.workspace}`}>
          <AppPageContentRegion>
            {portfolioMounted ? (
              <LazyKaiFlow
                userId={userId}
                mode="dashboard"
                vaultOwnerToken={vaultOwnerToken ?? ""}
                onStateChange={setFlowState}
              />
            ) : (
              <ColdFinancePanel active={visibleTab === "portfolio"} onReady={setPortfolioMounted}>
                {portfolioLoading}
              </ColdFinancePanel>
            )}
          </AppPageContentRegion>
        </div>
        <div className={`mx-auto w-full min-w-0 max-w-full ${financeStyles.workspace}`}>
          <AppPageContentRegion>
            {analysisMounted ? <LazyKaiAnalysisPageContent /> : (
              <ColdFinancePanel active={visibleTab === "analysis"} onReady={setAnalysisMounted}>
                {stocksLoading}
              </ColdFinancePanel>
            )}
          </AppPageContentRegion>
        </div>
      </SwipeViews>
      </div>
      </KaiMarketHomeProvider>
    </AppPageShell></NativeFinanceRoute>
  );
}
