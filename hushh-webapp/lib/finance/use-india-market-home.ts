import { useStaleResource } from "@/lib/cache/use-stale-resource";
import { ApiService, type KaiHomeInsightsV2 } from "@/lib/services/api-service";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { useMarketSession } from "./market-session";

const INDIA_MEMORY_TTL_MS = 60_000;

/**
 * The India market view, loaded only while it is the selected market. It has its own
 * sealed screen copy and is kept out of the shared US market provider,
 * so US movers, picks and the dashboard KPI never see India data while switching
 * between US and India paints instantaneously from device cache.
 */
export function useIndiaMarketHome(userId: string | null | undefined, enabled: boolean) {
  const session = useMarketSession(userId);
  const cacheKey = userId
    ? CACHE_KEYS.KAI_MARKET_HOME_INDIA(userId, 7)
    : "kai_market_home_india_guest";

  return useStaleResource<KaiHomeInsightsV2 | null>({
    cacheKey,
    ...session,
    enabled: Boolean(session.requestScope) && enabled,
    resourceLabel: "kai_market_home_india",
    load: async (options) => {
      if (!userId || !session.isRequestCurrent()) return null;
      const cache = CacheService.getInstance();

      const stored = cache.peek<KaiHomeInsightsV2>(cacheKey);
      if (!options?.force && stored?.isStale && stored.data.movers && !stored.data.movers.stale) {
        cache.set(cacheKey, { ...stored.data, movers: { ...stored.data.movers, stale: true } }, 0);
      }

      const fresh = await ApiService.getKaiMarketBaselineInsights({
        userId,
        daysBack: 7,
        market: "IN",
      });
      if (!session.isRequestCurrent()) return null;
      if (!fresh) throw new Error("India market data is currently unavailable.");

      cache.set(cacheKey, fresh, INDIA_MEMORY_TTL_MS);
      return fresh;
    },
  });
}
