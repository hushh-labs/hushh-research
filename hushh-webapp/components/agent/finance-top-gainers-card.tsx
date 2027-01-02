"use client";

import { useState } from "react";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { SurfaceCardContent } from "@/components/app-ui/surfaces";
import { OneMarketMovers } from "@/components/finance/cards/one-market-movers";
import { MarketMoverDetailSurface, type MarketMoverSelection } from "@/components/finance/cards/market-mover-detail-surface";
import { useStockHistoryLoader } from "@/lib/finance/stock-history-resource";
import { useAuth } from "@/hooks/use-auth";
import { CACHE_KEYS } from "@/lib/services/cache-service";
import { useStaleResource } from "@/lib/cache/use-stale-resource";
import { KaiMarketHomeResourceService } from "@/lib/finance/finance-market-home-resource";
import { toMoverGroups } from "@/lib/finance/market-mover-rows";
import { usMarketRefreshSession } from "@/lib/finance/use-market-live-refresh";
import { Button } from "@hushh/morphy/ui/button";

const marketViews = {
  gainers: { title: "Top Gainers", direction: "gain" },
  losers: { title: "Top Losers", direction: "lose" },
  movers: { title: "Market Movers", direction: undefined },
} as const;
type MarketView = keyof typeof marketViews;

function MarketMoversList({ userId, view }: { userId: string; view: MarketView }) {
  const [selection, setSelection] = useState<MarketMoverSelection | null>(null);
  const { data, snapshot, loading, refreshing, refresh } = useStaleResource({
    cacheKey: CACHE_KEYS.KAI_MARKET_HOME_BASELINE(userId, 7),
    resourceLabel: "kai_market_home_baseline",
    getRequestVersion: () => usMarketRefreshSession() ?? "closed",
    load: (options) => KaiMarketHomeResourceService.getBaselineStaleFirst({
      userId,
      daysBack: 7,
      forceRefresh: Boolean(options?.force),
      backgroundRefresh: !options?.force,
    }),
  });

  const historyLoader = useStockHistoryLoader(userId);
  const groups = toMoverGroups(data);
  const { direction, title } = marketViews[view];
  const availableDirection = direction ?? (!groups.gain.length ? "lose" : !groups.lose.length ? "gain" : undefined);
  const hasResults = availableDirection ? groups[availableDirection].length > 0 : true;
  if (!data?.movers || !hasResults) {
    const pending = loading || refreshing;
    return (
      <div className="space-y-2">
        <p role="status">{pending ? `Loading ${title.toLowerCase()}` : `${title} are unavailable right now.`}</p>
        <Button variant="muted" size="sm" disabled={pending} onClick={() => void refresh({ force: true })}>
          Retry
        </Button>
      </div>
    );
  }

  const saved = data.stale || data.movers.stale || snapshot?.isFresh === false;
  return (
    <>
      <OneMarketMovers historyLoader={historyLoader} groups={groups} direction={availableDirection} balanced={!availableDirection}
        note={saved ? "Saved prices" : undefined}
        onSelect={row => setSelection({ row, market: "US" })}
      />
      <MarketMoverDetailSurface historyLoader={historyLoader} selection={selection} userId={userId} onClose={() => setSelection(null)} />
    </>
  );
}

export function FinanceMarketMoversCard({ view, historical }: { view: MarketView; historical?: boolean }) {
  const { title } = marketViews[view];
  const { userId } = useAuth();
  return (
    <div className={ONE_CHAT_MUSE_CARD_CLASSNAME}>
      <SurfaceCardContent className="space-y-3 p-4">
        <div>
          <h2 className="ui-text-section-label">{title}</h2>
          <p className="ui-text-row-description text-muted-foreground">U.S. market</p>
        </div>
        {historical ? <p className="ui-text-row-description text-muted-foreground">This message requested {title.toLowerCase()}.</p>
          : userId ? <MarketMoversList key={JSON.stringify([userId, view])} userId={userId} view={view} />
          : <p>Sign in to see {title.toLowerCase()}.</p>}
      </SurfaceCardContent>
    </div>
  );
}

export function FinanceTopGainersCard({ historical }: { historical?: boolean }) {
  return <FinanceMarketMoversCard view="gainers" historical={historical} />;
}
