"use client";

import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { History } from "@/components/icons";
import { KaiControlSurface } from "@/components/app-ui/finance-control-surface";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { StocksBrowserSkeleton } from "@/components/finance/shared/finance-loading-skeletons";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { KAI_MARKET_PATH } from "@/lib/navigation/routes";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import { NativeFinanceLayer, useNativeFinancePaneActive } from "@/components/finance/native-finance-workspace";
import type { NativeWorkspaceSurfaceRow } from "@/lib/capacitor/native-workspace-surface";
import { RiaPicksList } from "@/components/finance/cards/renaissance-market-list";
import { useKaiMarketHome } from "@/components/finance/shared/finance-market-home-context";
import { marketSurfaceVariablesClassName } from "@/components/finance/shared/market-surface-theme";
import { useStockHistoryLoader } from "@/lib/finance/stock-history-resource";
import { useAuth } from "@/hooks/use-auth";
import { useOptionalVault } from "@/lib/vault/vault-context";
import type { SavedStockDecisions } from "@/lib/finance/use-saved-stock-decisions";
import { ApiService } from "@/lib/services/api-service";
import { loadPublicStockQuote } from "@/lib/services/public-stock-quote";

/** Stock browsing shares Finance's existing resource and source-selection owner. */
export function KaiStocksView({ onAnalyze, onSelectedSymbolChange, history, browseStocks = true, historyRequested = false, onHistoryClose, savedDecisions }: {
  onAnalyze?: (symbol: string, pickSource: string) => void;
  onSelectedSymbolChange?: (symbol: string | null) => void;
  history?: ReactNode;
  browseStocks?: boolean;
  historyRequested?: boolean;
  onHistoryClose?: () => void;
  savedDecisions?: SavedStockDecisions;
}) {
  const { userId } = useAuth();
  const vault = useOptionalVault();
  const nativeActive = useNativeFinancePaneActive("analysis");
  const searchParams = useSearchParams();
  const active = searchParams.get("tab") === "analysis";
  const [historyOpen, setHistoryOpen] = useState(false);
  const closeHistory = () => { setHistoryOpen(false); onHistoryClose?.(); };
  const isHistoryOpen = active && (historyOpen || historyRequested);
  useBackLayer(KAI_MARKET_PATH, isHistoryOpen ? 1 : 0, () => {
    closeHistory();
    return true;
  }, { tab: "analysis" });
  const { payload, loading, refreshing, error, activePickSource, handlePickSourceChange, loadInsights, loadCompanyNews } = useKaiMarketHome();
  const rows = useMemo(() => (payload?.renaissance_list ?? payload?.pick_rows ?? []).filter(row => Boolean(row?.symbol)), [payload]);
  const busy = loading || refreshing;
  // With rows on screen a refresh is quiet: the line at the top shows newer data.
  const firstLoad = busy && !rows.length;
  const unavailable = !payload && !firstLoad;
  const loadCompanyFacts = useCallback((symbols: string[], signal?: AbortSignal) => {
    if (!userId) return Promise.resolve({});
    return ApiService.getKaiMarketCompanyFacts({ userId, symbols, signal });
  }, [userId]);
  const loadHistory = useStockHistoryLoader(active ? userId : null);
  const historyButton = history ? <ShellActionSurface variant="pill" className="h-11 text-xs sm:text-xs" onClick={() => setHistoryOpen(true)}><History className="h-4 w-4" />History</ShellActionSurface> : null;

  const retryButton = (
    <ShellActionSurface
      variant="pill"
      className="h-11 text-sm sm:text-sm"
      aria-label="Retry loading stocks"
      data-voice-control-id="kai_stocks_retry"
      disabled={busy}
      onClick={() => void loadInsights({ manual: true })}
    >
      <span className="inline-grid place-items-center">
        <span className={busy ? "invisible col-start-1 row-start-1" : "col-start-1 row-start-1"} aria-hidden={busy || undefined}>
          Retry
        </span>
        <span className={busy ? "col-start-1 row-start-1" : "invisible col-start-1 row-start-1"} aria-hidden={!busy || undefined}>
          Retrying
        </span>
      </span>
    </ShellActionSurface>
  );

  const nativeStatus: NativeWorkspaceSurfaceRow[] = [
    ...(firstLoad || error || unavailable ? [{ key: "stock-status", label: firstLoad ? "Loading stocks" : rows.length ? "Some updates are temporarily unavailable." : "Stocks are temporarily unavailable.", pending: busy }] : []),
    ...(error || unavailable ? [{ key: "retry", label: "Retry loading stocks", enabled: !busy, run: () => loadInsights({ manual: true }) }] : []),
  ];
  const content = <section aria-label="US Stocks" className={`${marketSurfaceVariablesClassName} pb-[calc(var(--bottom-chrome-stack-height,148px)+40px)]`} data-testid="kai-stocks-browser">
    {browseStocks && payload && error ? <div className="flex flex-wrap items-center justify-between gap-3 py-4 text-sm text-muted-foreground">
      <p role="status" className="flex min-w-0 flex-1 items-center gap-2">
        {rows.length ? "Some updates are temporarily unavailable." : "Stocks are temporarily unavailable."}
      </p>
      {retryButton}
    </div> : null}
    {browseStocks && payload ? <RiaPicksList userId={userId} isVaultUnlocked={Boolean(vault?.isVaultUnlocked)} savedDecisions={savedDecisions} rows={rows} sources={payload.pick_sources ?? []} news={payload.news_tape ?? []}
      nativeStatus={nativeStatus} onHistory={history ? () => setHistoryOpen(true) : undefined} historyOpen={isHistoryOpen}
      activeSourceId={activePickSource} onSourceChange={handlePickSourceChange}
      controlMode="adaptive-surface" loadCompanyFacts={active ? loadCompanyFacts : undefined}
      loadHistory={active ? loadHistory : undefined} toolbarActions={historyButton}
      loadCompanyNews={active ? loadCompanyNews : undefined}
      loadQuote={active ? loadPublicStockQuote : undefined}
      onSelectedSymbolChange={onSelectedSymbolChange}
      onAnalyze={onAnalyze ? symbol => onAnalyze(symbol, activePickSource) : undefined} /> : browseStocks && firstLoad ? (
        <StocksBrowserSkeleton
          toolbarActions={historyButton}
          retryAction={error ? retryButton : undefined}
        />
      ) : browseStocks ? (
        <div className="space-y-4">
          {historyButton ? <div className="flex justify-end">{historyButton}</div> : null}
          <SurfaceCard>
            <SurfaceCardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="space-y-1">
                <p role="status" className="text-sm font-medium text-foreground">
                  Stocks are temporarily unavailable.
                </p>
                <p className="text-xs text-muted-foreground">
                  Try refreshing the list, or open History to review saved analysis.
                </p>
              </div>
              {retryButton}
            </SurfaceCardContent>
          </SurfaceCard>
        </div>
      ) : <div className="flex justify-end">{historyButton}</div>}
    <KaiControlSurface open={isHistoryOpen} onOpenChange={open => open ? setHistoryOpen(true) : closeHistory()} title="Saved analysis" surfaceClassName={financeStyles.detail} desktopMaxWidthClassName="sm:!max-w-[720px]">
      {isHistoryOpen ? history : null}
    </KaiControlSurface>
  </section>;
  if (!nativeActive || browseStocks && payload) return content;
  return <NativeFinanceLayer pane="analysis" active title="Stocks" sections={[{ key: "stock-status", rows: [...nativeStatus,
    ...(history ? [{ key: "history", label: "History", web: true, run: () => setHistoryOpen(true) }] : []),
    ...(!busy && !error ? [{ key: "empty", label: "Stocks are not available in the current list." }] : [])] }]} webChild={!browseStocks || isHistoryOpen} fallback={content} />;
}
