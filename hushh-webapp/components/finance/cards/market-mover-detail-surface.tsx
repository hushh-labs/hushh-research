"use client";

import { useCallback, useMemo, type ReactNode } from "react";
import { KaiControlSurface } from "@/components/app-ui/finance-control-surface";
import { StockDetailContent, type StockHistoryLoader } from "@/components/finance/cards/stock-detail-content";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import { toMoverQuoteRow, type OneMarketDisplayRow } from "@/lib/finance/market-mover-rows";
import { useKaiCompanyNews } from "@/lib/finance/use-finance-company-news";
import { useStockHistoryLoader } from "@/lib/finance/stock-history-resource";
import { loadPublicStockQuote, type StockQuoteLoader } from "@/lib/services/public-stock-quote";
import { useVault } from "@/lib/vault/vault-context";
import {
  savedDecisionForSymbol,
  useSavedStockDecisions,
} from "@/lib/finance/use-saved-stock-decisions";
import { useMoverCompanyFacts } from "@/lib/finance/use-mover-company-facts";

export type MarketMoverSelection = { row: OneMarketDisplayRow; market: "US" | "IN" };

export function MarketMoverDetailSurface({ selection, userId, onClose, footer, historyLoader }: {
  selection: MarketMoverSelection | null;
  userId: string | null | undefined;
  onClose: () => void;
  footer?: ReactNode;
  historyLoader?: StockHistoryLoader;
}) {
  const { vaultKey, vaultOwnerToken } = useVault();
  const savedDecisions = useSavedStockDecisions(userId, vaultKey, selection?.row.symbol);
  const market = selection?.market ?? "US";
  const { facts, loading } = useMoverCompanyFacts(userId, market, selection?.row.symbol);
  const loadData = useKaiCompanyNews(userId, vaultOwnerToken);
  const loadCompanyNews = useCallback((symbol: string, signal: AbortSignal) =>
    loadData(symbol, signal, market), [loadData, market]);
  const localHistory = useStockHistoryLoader(historyLoader ? undefined : userId, market);
  const loadMoverQuote = useMemo<StockQuoteLoader>(() => {
    const read = async (symbol: string, signal: AbortSignal, isLive: boolean) => {
      const providerSymbol =
        market === "IN" && !symbol.toUpperCase().endsWith(".NS") ? `${symbol}.NS` : symbol;
      const fn = isLive && loadPublicStockQuote.live ? loadPublicStockQuote.live : loadPublicStockQuote;
      const quote = await fn(providerSymbol, signal);
      return quote ? { ...quote, symbol } : null;
    };
    return Object.assign(
      (symbol: string, signal: AbortSignal) => read(symbol, signal, false),
      {
        live: (symbol: string, signal: AbortSignal) => read(symbol, signal, true),
      },
    );
  }, [market]);

  return (
    <KaiControlSurface
      open={Boolean(selection)}
      onOpenChange={open => { if (!open) onClose(); }}
      leading={
        selection ? (
          <SymbolAvatar
            symbol={selection.row.symbol}
            name={selection.row.companyName}
            size="lg"
            loading="eager"
            logo={market === "US"}
          />
        ) : null
      }
      title={selection?.row.companyName || "Stock detail"}
      description={selection ? selection.row.symbol + (market === "IN" ? " · NSE" : " · US market") : undefined}
      surfaceClassName={financeStyles.detail}
      desktopMaxWidthClassName="sm:!max-w-[720px]"
      headerTextOverflow="wrap"
      footer={footer}
    >
      {selection ? (
        <StockDetailContent
          key={JSON.stringify([userId, market, selection.row.symbol])}
          market={market}
          marketMover
          facts={facts}
          factsLoading={loading}
          quoteCurrency={selection.row.currency}
          row={toMoverQuoteRow(selection.row)}
          loadHistory={historyLoader ?? localHistory}
          loadQuote={loadMoverQuote}
          loadCompanyNews={loadCompanyNews}
          savedDecision={savedDecisionForSymbol(savedDecisions, selection.row.symbol)}
          userId={userId}
          isVaultUnlocked={Boolean(vaultKey || vaultOwnerToken)}
        />
      ) : null}
    </KaiControlSurface>
  );
}
