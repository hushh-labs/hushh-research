import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Children, useEffect, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KaiAnalysisPageContent } from "@/app/one/finance/analysis/page";
import { navigateTopShellBack } from "@/lib/navigation/top-shell-back";

// Keep the real Finance page, query subscription and shared Back resolver.
// Child views and provider/owner ports use synthetic observations only.
const state = vi.hoisted(() => {
  let href = "/one/finance?tab=analysis";
  const listeners = new Set<() => void>();
  const navigate = (next: string) => { href = next; listeners.forEach(fn => fn()); };
  return {
    navigate, getHref: () => href,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    router: { push: navigate, replace: navigate },
    tasks: [] as { runId: string; ticker: string; userId: string; status: string; startedAt: string }[],
    taskListeners: new Set<(value: { tasks: unknown[] }) => void>(),
    cancel: vi.fn(), setAnalysisParams: vi.fn(), setBusy: vi.fn(), context: vi.fn(), controllerMounts: 0, actions: new Map<string, () => unknown>(),
    loadPreview: vi.fn(),
    analysisParams: null as Record<string, unknown> | null, analysisParamsUpdatedAt: 0,
    entry: { ticker: "TEST", timestamp: "2026-10-20T14:00:00Z", final_statement: "Saved result", raw_card: { debate_run_id: "run-1", market_snapshot: {
      last_price: 186.5, change_pct: 1.45, observed_at: "2026-10-20T13:58:00Z", currency: "USD",
    } } },
  };
});
vi.mock("next/navigation", async () => {
  const React = await import("react");
  const useHref = () => React.useSyncExternalStore(state.subscribe, state.getHref);
  return {
    useRouter: () => state.router,
    usePathname: () => new URL(useHref(), "https://app.test").pathname,
    useSearchParams: () => {
      const href = useHref();
      return React.useMemo(() => new URL(href, "https://app.test").searchParams, [href]);
    },
  };
});
vi.mock("@/components/icons", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/icons")>(),
  ArrowLeft: () => null,
  X: () => null,
  ChevronDown: () => null,
  MessageCircle: () => null,
  Laptop: () => null,
  LayoutDashboard: () => null,
}));
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: { dismiss: vi.fn(), success: vi.fn(), loading: vi.fn(), info: vi.fn() } }));
vi.mock("@hushh/morphy/ui/button", () => ({ Button: ({ children, onClick, disabled }: { children: ReactNode; onClick?: () => void; disabled?: boolean }) => <button onClick={onClick} disabled={disabled}>{children}</button> }));
vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => ({ user: { uid: "synthetic-owner" }, userId: "synthetic-owner" }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: "synthetic-key", vaultOwnerToken: "synthetic-token" }) }));
vi.mock("@/lib/stores/finance-session-store", () => ({ useKaiSession: (select: (s: unknown) => unknown) => select({ analysisParams: state.analysisParams, analysisParamsUpdatedAt: state.analysisParamsUpdatedAt, setAnalysisParams: state.setAnalysisParams, setBusyOperation: state.setBusy }) }));
vi.mock("@/lib/services/debate-run-manager", () => ({ DebateRunManagerService: {
  subscribe: (fn: (s: { tasks: unknown[] }) => void) => { state.taskListeners.add(fn); fn({ tasks: state.tasks }); return () => { state.taskListeners.delete(fn); }; },
  resumeActiveRun: vi.fn().mockResolvedValue(null), cancelRun: state.cancel,
} }));
vi.mock("@/lib/services/finance-history-service", () => ({
  KaiHistoryService: { getAllHistory: vi.fn(async () => ({ TEST: [state.entry] })) },
  findAnalysisHistoryEntryByRouteId: () => state.entry,
  getAnalysisHistoryEntryRouteId: () => "run:run-1",
}));
vi.mock("@/lib/finance/market-snapshot", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/finance/market-snapshot")>(),
  extractTickerMarketSnapshotFromKaiHome: () => null,
  getLatestMarketSnapshotFromCache: () => null, fetchLatestMarketSnapshot: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/services/cache-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/cache-service")>()),
  CacheService: {
    getInstance: () => ({
      subscribe: () => () => undefined,
      peek: () => null,
      get: () => null,
      set: () => undefined,
    }),
  },
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getKaiStockPreview: state.loadPreview,
    getKaiStockPriceHistory: vi.fn().mockResolvedValue(null),
  },
}));
vi.mock("@/lib/services/finance-service", () => ({ getStockContext: state.context }));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({ usePublishVoiceSurfaceMetadata: vi.fn(), useVoiceSurfaceControlTracking: () => ({}) }));
vi.mock("@/lib/agent/local-onboarding-actions", () => ({ useLocalOnboardingActionHandler: (id: string, handler: () => unknown) => { state.actions.set(id, handler); } }));
vi.mock("@/lib/observability/client", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/observability/growth", () => ({ trackInvestorActivationCompleted: vi.fn() }));
vi.mock("@/components/finance/shared/finance-market-home-context", () => ({ useKaiMarketHome: () => ({ activePickSource: "default" }) }));
vi.mock("@/components/app-ui/app-page-shell", () => ({ APP_MEASURE_STYLES: {}, AppPageContentRegion: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/finance/finance-workspace-header", () => ({ KaiWorkspaceHeader: ({ title, actions }: { title: ReactNode; actions: ReactNode }) => <header>{title}{actions}</header> }));
vi.mock("@/components/app-ui/native-test-beacon", () => ({ NativeTestBeacon: () => null }));
vi.mock("@/components/app-ui/hushh-loader", () => ({ HushhLoader: () => <p>Loading</p> }));
vi.mock("@/components/app-ui/surfaces", () => {
  const Box = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return { SurfaceCard: Box, SurfaceCardContent: Box, SurfaceStack: Box };
});
vi.mock("@hushh/morphy/ui", () => ({ Icon: () => null, SegmentedTabs: () => null }));
vi.mock("@hushh/morphy/ui/swipe-views", () => ({ SwipeViews: ({ activeValue, children }: { activeValue: string; children: ReactNode }) => Children.toArray(children)[["debate", "summary", "detailed"].indexOf(activeValue)] }));
vi.mock("@/components/finance/shared/symbol-avatar", () => ({ SymbolAvatar: () => null }));
vi.mock("@/components/finance/charts/stock-history-panel", () => ({ StockHistoryPanel: () => null }));
vi.mock("@/components/finance/views/round-tabs-card", () => ({ RoundTabsCard: () => null }));
vi.mock("@/components/finance/views/finance-analysis-preview-view", () => ({ KaiAnalysisPreviewView: () => null }));
vi.mock("@/components/finance/views/history-detail-view", () => ({ HistoryDetailView: () => <p>Saved detail</p> }));
vi.mock("@/components/finance/views/analysis-summary-view", () => ({ AnalysisSummaryView: () => <p>Saved summary</p> }));
vi.mock("@/components/finance/views/analysis-history-dashboard", () => ({ AnalysisHistoryDashboard: () => <p>History entries</p> }));
vi.mock("@/components/finance/views/finance-stocks-view", () => ({ KaiStocksView: ({ browseStocks, historyRequested, onAnalyze }: { browseStocks: boolean; historyRequested: boolean; onAnalyze: (ticker: string, source: string) => void }) => <>{browseStocks ? <><p>Stock browser</p><button onClick={() => onAnalyze("TEST", "default")}>Analyze TEST</button></> : null}{historyRequested ? <p>Stock history</p> : null}</> }));
vi.mock("@/components/finance/cards/stock-comparison-preview", () => ({ StockComparisonPreview: () => <p>Preview details</p> }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/components/finance/debate-stream-view", () => ({ DebateStreamView: ({ onDecisionReady }: { onDecisionReady: (entry: unknown, meta: unknown) => void }) => {
  useEffect(() => { state.controllerMounts += 1; }, []);
  return <button onClick={() => onDecisionReady(state.entry, { runId: "run-1" })}>Finish synthetic analysis</button>;
} }));

function back() {
  act(() => {
    const url = new URL(state.getHref(), "https://app.test");
    navigateTopShellBack({ pathname: url.pathname, searchParams: url.searchParams, sectionOrigin: null, navigate: action => state.navigate(action.href) });
  });
}

beforeEach(() => {
  state.tasks = [];
  state.taskListeners.clear();
  state.cancel.mockClear();
  state.setAnalysisParams.mockClear();
  state.analysisParams = null;
  state.analysisParamsUpdatedAt = 0;
  state.setAnalysisParams.mockImplementation(value => {
    state.analysisParams = value;
    state.analysisParamsUpdatedAt = value ? Date.now() : 0;
  });
  state.context.mockReset();
  state.loadPreview.mockReset().mockResolvedValue({ symbol: "TEST" });
  state.controllerMounts = 0;
  state.actions.clear();
  state.navigate("/one/finance?tab=analysis");
});

describe("Finance shared Back with the mounted analysis page", () => {
  it("starts from a stock click without a second preview and ignores repeated pending clicks", async () => {
    let finish!: (value: { user_risk_profile: string }) => void;
    state.context.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    render(<KaiAnalysisPageContent />);
    const analyze = await screen.findByRole("button", { name: "Analyze TEST" });
    fireEvent.click(analyze);
    fireEvent.click(analyze);
    expect(state.context).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => { finish({ user_risk_profile: "balanced" }); });
    await waitFor(() => expect(state.setAnalysisParams).toHaveBeenCalledWith(expect.objectContaining({ ticker: "TEST", launchConfirmed: true, pickSource: "default" })));
    expect(new URL(state.getHref(), "https://app.test").searchParams.get("view")).toBe("summary");
  });

  it("keeps the active analysis controller mounted while opening and closing the detailed record", async () => {
    state.tasks = [{ runId: "run-1", ticker: "TEST", userId: "synthetic-owner", status: "running", startedAt: "2026-10-20T14:00:00Z" }];
    state.navigate("/one/finance?tab=analysis&focus=active&run_id=run-1");
    render(<KaiAnalysisPageContent />);
    await screen.findByRole("button", { name: "Finish synthetic analysis" });
    const mounts = state.controllerMounts;
    fireEvent.click(screen.getByRole("button", { name: "Detailed record and sources" }));
    fireEvent.click(screen.getByRole("button", { name: "Overview" }));
    expect(state.controllerMounts).toBe(mounts);
    expect(screen.getByRole("button", { name: "Finish synthetic analysis" })).toBeVisible();
    expect(state.cancel).not.toHaveBeenCalled();
  });
  it("still commits a confirmed preview launch while its screen remains selected", async () => {
    state.context.mockResolvedValue({ user_risk_profile: "balanced" });
    state.navigate("/one/finance?tab=analysis&ticker=TEST");
    render(<KaiAnalysisPageContent />);
    const start = await screen.findByRole("button", { name: "Start full analysis" });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await waitFor(() => expect(state.setAnalysisParams).toHaveBeenCalledWith(expect.objectContaining({ ticker: "TEST", launchConfirmed: true })));
    expect(new URL(state.getHref(), "https://app.test").searchParams.get("focus")).toBe("active");
  });

  it("closes the mobile stock preview and returns to the stock browser", async () => {
    state.navigate("/one/finance?tab=analysis&ticker=TEST");
    render(<KaiAnalysisPageContent />);

    fireEvent.click(await screen.findByRole("button", { name: "Close", exact: true }));

    expect(state.getHref()).toBe("/one/finance?tab=analysis");
    expect(screen.getByText("Stock browser")).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(state.context).not.toHaveBeenCalled();
  });

  it("blocks confirmation while the current preview loads, even if an earlier request finishes", async () => {
    let finishOld!: (value: { symbol: string }) => void;
    let finishCurrent!: (value: { symbol: string }) => void;
    state.loadPreview
      .mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishCurrent = resolve; }));
    state.navigate("/one/finance?tab=analysis&ticker=TEST");
    render(<KaiAnalysisPageContent />);
    const start = await screen.findByRole("button", { name: "Start full analysis" });
    act(() => state.navigate("/one/finance?tab=analysis&ticker=NEXT"));
    expect(state.loadPreview.mock.calls[0][0].signal.aborted).toBe(true);
    await act(async () => { finishOld({ symbol: "TEST" }); });
    expect(start).toBeDisabled();
    expect(state.actions.get("analysis.confirm_preview")?.()).toMatchObject({ status: "blocked" });
    expect(state.context).not.toHaveBeenCalled();
    await act(async () => { finishCurrent({ symbol: "NEXT" }); });
    expect(start).toBeEnabled();
  });

  it.each(["back", "tab"])("ignores a pending preview launch after leaving by %s", async (leave) => {
    let finish!: (value: { user_risk_profile: string }) => void;
    state.context.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    state.navigate("/one/finance?tab=analysis&ticker=TEST");
    render(<KaiAnalysisPageContent />);
    const start = await screen.findByRole("button", { name: "Start full analysis" });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    expect(screen.getByRole("button", { name: "Preparing analysis..." })).toBeDisabled();
    if (leave === "back") back();
    else act(() => state.navigate("/one/finance?tab=portfolio"));
    const destination = state.getHref();
    await act(async () => { finish({ user_risk_profile: "balanced" }); });
    expect(state.getHref()).toBe(destination);
    expect(state.setAnalysisParams).not.toHaveBeenCalledWith(expect.objectContaining({ launchConfirmed: true }));
    if (leave === "back") expect(screen.getByText("Stock browser")).toBeVisible();
  });

  it("returns from a running analysis to Stocks without cancelling, and explicitly resumes it", async () => {
    state.tasks = [{ runId: "run-1", ticker: "TEST", userId: "synthetic-owner", status: "running", startedAt: "2026-10-20T14:00:00Z" }];
    state.navigate("/one/finance?tab=analysis&focus=active&run_id=run-1");
    render(<KaiAnalysisPageContent />);
    await screen.findByTestId("kai-analysis-active-run");
    back();
    expect(state.getHref()).toBe("/one/finance?tab=analysis");
    expect(screen.queryByTestId("kai-analysis-active-run")).toBeNull();
    expect(screen.getByText("Stock browser")).toBeVisible();
    expect(state.cancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open active analysis" }));
    await screen.findByTestId("kai-analysis-active-run");
    expect(new URL(state.getHref(), "https://app.test").searchParams.get("run_id")).toBe("run-1");
    back();
    expect(screen.getByText("Stock browser")).toBeVisible();
    back();
    expect(state.getHref()).toBe("/one");
    expect(state.cancel).not.toHaveBeenCalled();
  });

  it("releases a newly completed result when Back returns to Stocks", async () => {
    state.tasks = [{ runId: "run-1", ticker: "TEST", userId: "synthetic-owner", status: "running", startedAt: "2026-10-20T14:00:00Z" }];
    state.navigate("/one/finance?tab=analysis&focus=active&run_id=run-1");
    render(<KaiAnalysisPageContent />);
    fireEvent.click(await screen.findByRole("button", { name: "Finish synthetic analysis" }));
    act(() => {
      state.tasks = [];
      state.taskListeners.forEach(fn => fn({ tasks: [] }));
    });
    await screen.findByText("Saved summary");
    back();
    await waitFor(() => expect(screen.getByText("Stock browser")).toBeVisible());
    expect(screen.queryByText("Saved summary")).toBeNull();
    expect(state.cancel).not.toHaveBeenCalled();
  });

  it("returns from a saved analysis to the browser on the same mounted page", async () => {
    state.navigate("/one/finance?tab=analysis&analysis_id=run%3Arun-1");
    render(<KaiAnalysisPageContent />);
    await screen.findByText("Saved summary");
    expect(screen.getByText("$186.50")).toBeVisible();
    expect(screen.getByText(/^Saved quote/)).toHaveAttribute("datetime", "2026-10-20T13:58:00Z");
    back();
    await screen.findByText("Stock browser");
    expect(screen.queryByText("Saved summary")).toBeNull();
  });

  it("keeps requested History open and lets the voice action explicitly reopen a running analysis", async () => {
    state.tasks = [{ runId: "run-1", ticker: "TEST", userId: "synthetic-owner", status: "running", startedAt: "2026-10-20T14:00:00Z" }];
    state.navigate("/one/finance?tab=analysis&focus=active&run_id=run-1");
    render(<KaiAnalysisPageContent />);
    await screen.findByTestId("kai-analysis-active-run");
    act(() => { state.actions.get("analysis.back_to_history")!(); });
    expect(screen.getByText("Stock history")).toBeVisible();
    expect(screen.queryByTestId("kai-analysis-active-run")).toBeNull();
    act(() => { state.actions.get("analysis.resume_active")!(); });
    await screen.findByTestId("kai-analysis-active-run");
    expect(screen.queryByText("Stock history")).toBeNull();
    expect(state.cancel).not.toHaveBeenCalled();
  });

  it("shows Loading live price instead of Price unavailable during early Round 1 live streaming", async () => {
    state.tasks = [{ runId: "run-tsla", ticker: "TSLA", userId: "synthetic-owner", status: "running", startedAt: "2026-12-18T07:39:00Z" }];
    state.navigate("/one/finance?tab=analysis&focus=active&run_id=run-tsla&view=summary");
    render(<KaiAnalysisPageContent />);
    await screen.findByTestId("kai-analysis-active-run");
    expect(screen.getByText("Loading live price...")).toBeVisible();
    expect(screen.queryByText(/Price unavailable/i)).toBeNull();
    expect(screen.queryByText(/Session change unavailable/i)).toBeNull();
  });
});
