import { useSyncExternalStore } from "react";
import { isValidatedAuthSessionOwnerCurrent, snapshotAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { useStaleResource } from "@/lib/cache/use-stale-resource";
import { ApiService, type KaiHomeInsightsV2 } from "@/lib/services/api-service";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { DeviceResourceCacheService } from "@/lib/services/device-resource-cache-service";

const INDIA_DEVICE_RESOURCE_KEY = "kai_market_home_india:v1:7";
const INDIA_DEVICE_TTL_MS = 24 * 60 * 60 * 1000;
const INDIA_MEMORY_TTL_MS = 60_000;

/**
 * The India market view, loaded only while it is the selected market. It has its own
 * L1 memory + L2 device cache key and is kept out of the shared US market provider,
 * so US movers, picks and the dashboard KPI never see India data while switching
 * between US and India paints instantaneously from device cache.
 */
export function useIndiaMarketHome(userId: string | null | undefined, enabled: boolean) {
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, () => snapshotAuthSessionGeneration()?.generation ?? 0, () => 0);
  const owner = snapshotAuthSessionGeneration();
  const ownerCurrent = () => owner != null && owner.userId === userId && isValidatedAuthSessionOwnerCurrent(owner);
  const cacheKey = userId
    ? CACHE_KEYS.KAI_MARKET_HOME_INDIA(userId, 7)
    : "kai_market_home_india_guest";

  return useStaleResource<KaiHomeInsightsV2 | null>({
    cacheKey,
    requestScope: String(generation),
    isRequestCurrent: ownerCurrent,
    enabled: Boolean(userId && owner?.userId === userId) && enabled,
    resourceLabel: "kai_market_home_india",
    cacheTtlMs: INDIA_MEMORY_TTL_MS,
    load: async (options) => {
      if (!userId || !ownerCurrent()) return null;
      const cache = CacheService.getInstance();

      if (!options?.force && !cache.peek<KaiHomeInsightsV2>(cacheKey)?.data) {
        const stored = await DeviceResourceCacheService.read<KaiHomeInsightsV2>({
          userId,
          resourceKey: INDIA_DEVICE_RESOURCE_KEY,
        }).catch(() => null);
        if (!ownerCurrent()) return null;
        if (stored && !cache.peek<KaiHomeInsightsV2>(cacheKey)?.data) {
          cache.set(cacheKey, {
            ...stored,
            ...(stored.movers ? { movers: { ...stored.movers, stale: true } } : {}),
          }, 0);
        }
      }

      const fresh = await ApiService.getKaiMarketBaselineInsights({
        userId,
        daysBack: 7,
        market: "IN",
      });
      if (!ownerCurrent()) return null;
      if (!fresh) throw new Error("India market data is currently unavailable.");

      await DeviceResourceCacheService.write({
        userId,
        resourceKey: INDIA_DEVICE_RESOURCE_KEY,
        value: fresh,
        ttlMs: INDIA_DEVICE_TTL_MS,
      }).catch(() => undefined);
      return fresh;
    },
  });
}
