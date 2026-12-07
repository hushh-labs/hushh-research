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
  const cacheKey = userId
    ? CACHE_KEYS.KAI_MARKET_HOME_INDIA(userId, 7)
    : "kai_market_home_india_guest";

  return useStaleResource<KaiHomeInsightsV2 | null>({
    cacheKey,
    enabled: Boolean(userId) && enabled,
    resourceLabel: "kai_market_home_india",
    cacheTtlMs: INDIA_MEMORY_TTL_MS,
    load: async (options) => {
      if (!userId) return null;
      const cache = CacheService.getInstance();

      // Instant L2 device restore before network fetch when not forcing refresh.
      if (!options?.force && !cache.peek<KaiHomeInsightsV2>(cacheKey)?.data) {
        const stored = await DeviceResourceCacheService.read<KaiHomeInsightsV2>({
          userId,
          resourceKey: INDIA_DEVICE_RESOURCE_KEY,
        }).catch(() => null);
        if (stored) {
          cache.set(cacheKey, stored, INDIA_MEMORY_TTL_MS);
          void ApiService.getKaiMarketBaselineInsights({ userId, daysBack: 7, market: "IN" })
            .then((fresh) => {
              if (!fresh) return;
              cache.set(cacheKey, fresh, INDIA_MEMORY_TTL_MS);
              void DeviceResourceCacheService.write({
                userId,
                resourceKey: INDIA_DEVICE_RESOURCE_KEY,
                value: fresh,
                ttlMs: INDIA_DEVICE_TTL_MS,
              }).catch(() => undefined);
            })
            .catch(() => undefined);
          return stored;
        }
      }

      const fresh = await ApiService.getKaiMarketBaselineInsights({
        userId,
        daysBack: 7,
        market: "IN",
      });
      if (fresh) {
        void DeviceResourceCacheService.write({
          userId,
          resourceKey: INDIA_DEVICE_RESOURCE_KEY,
          value: fresh,
          ttlMs: INDIA_DEVICE_TTL_MS,
        }).catch(() => undefined);
      }
      return fresh;
    },
  });
}
