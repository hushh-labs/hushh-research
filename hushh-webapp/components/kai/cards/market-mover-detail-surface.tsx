"use client";

import { useCallback, type ReactNode } from "react";
import { KaiControlSurface } from "@/components/app-ui/kai-control-surface";
import { StockDetailContent, type StockHistoryLoader } from "@/components/kai/cards/stock-detail-content";
import financeStyles from "@/components/kai/shared/finance-workspace.module.css";
import { toMoverQuoteRow, type OneMarketDisplayRow } from "@/lib/kai/market-mover-rows";
import { useKaiCompanyNews } from "@/lib/kai/use-kai-company-news";
import { useMoverCompanyFacts } from "@/lib/kai/use-mover-company-facts";
import { useStockHistoryLoader } from "@/lib/kai/stock-history-resource";
import { loadPublicStockQuote } from "@/lib/services/public-stock-quote";
import { useVault } from "@/lib/vault/vault-context";

export type MarketMoverSelection = { row: OneMarketDisplayRow; market: "US" | "IN" };

export function MarketMoverDetailSurface({ selection, userId, onClose, footer, historyLoader }: {
  selection: MarketMoverSelection | null;
  userId: string | null | undefined;
  onClose: () => void;
  footer?: ReactNode;
  historyLoader?: StockHistoryLoader;
}) {
  const { vaultOwnerToken } = useVault();
  const market = selection?.market ?? "US";
  const { facts, loading } = useMoverCompanyFacts(userId, market, selection?.row.symbol);
  const loadData = useKaiCompanyNews(userId, vaultOwnerToken);
  const loadCompanyNews = useCallback((symbol: string, signal: AbortSignal) =>
    loadData(symbol, signal, market), [loadData, market]);
  const localHistory = useStockHistoryLoader(historyLoader ? undefined : userId, market);

  return (
    <KaiControlSurface
      open={Boolean(selection)}
      onOpenChange={open => { if (!open) onClose(); }}
      title={selection?.row.companyName || "Stock detail"}
      description={selection ? selection.row.symbol + (market === "IN" ? " · NSE" : " · US market") : undefined}
      surfaceClassName={financeStyles.detail}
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
          loadQuote={market === "US" ? loadPublicStockQuote : undefined}
          loadCompanyNews={loadCompanyNews}
        />
      ) : null}
    </KaiControlSurface>
  );
}
