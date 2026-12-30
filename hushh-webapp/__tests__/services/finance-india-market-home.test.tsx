import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useIndiaMarketHome } from "@/lib/finance/use-india-market-home";
import type { KaiHomeInsightsV2 } from "@/lib/services/api-service";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";

const boundary = vi.hoisted(() => ({
  fetch: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
}));

vi.mock("@/lib/auth/session-owner", () => ({
  subscribeAuthSessionGeneration: () => () => {},
  snapshotAuthSessionGeneration: () => ({ userId: "fixture-owner", generation: 1 }),
  isValidatedAuthSessionOwnerCurrent: () => true,
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getKaiMarketBaselineInsights: boundary.fetch },
}));
vi.mock("@/lib/services/device-resource-cache-service", () => ({
  DeviceResourceCacheService: { read: boundary.read, write: boundary.write },
}));

const saved = {
  movers: { gainers: [], losers: [], active: [], as_of: "2026-12-07T10:00:00Z" },
} as unknown as KaiHomeInsightsV2;
const fresh = {
  movers: { gainers: [], losers: [], active: [], as_of: "2026-12-08T10:00:00Z", stale: false },
} as unknown as KaiHomeInsightsV2;

describe("India Market Home hydration", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    CacheService.getInstance().clear();
    CacheService.getInstance().restore(CACHE_KEYS.KAI_MARKET_HOME_INDIA("fixture-owner", 7), saved, Date.now() - 60000);
    boundary.write.mockResolvedValue(undefined);
  });

  it("shows the saved observation and joins a manual refresh to the active request", async () => {
    let finish!: (value: KaiHomeInsightsV2) => void;
    boundary.fetch.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { result } = renderHook(() => useIndiaMarketHome("fixture-owner", true));

    await waitFor(() => expect(result.current.data?.movers).toMatchObject({
      as_of: saved.movers?.as_of, stale: true,
    }));
    expect(boundary.fetch).toHaveBeenCalledTimes(1);
    let latest: KaiHomeInsightsV2 | null = null;
    await act(async () => {
      const refresh = result.current.refresh({ force: true });
      expect(boundary.fetch).toHaveBeenCalledTimes(1);
      finish(fresh);
      latest = await refresh;
    });
    expect(latest).toEqual(fresh);
    expect(result.current.data?.movers).toMatchObject({ as_of: fresh.movers?.as_of, stale: false });
    expect(boundary.fetch).toHaveBeenCalledTimes(1);
    expect(boundary.read).not.toHaveBeenCalled();
    expect(boundary.write).not.toHaveBeenCalled();
  });

  it("keeps the saved prices when the request fails", async () => {
    boundary.fetch.mockRejectedValue(new Error("Provider unavailable"));
    const { result } = renderHook(() => useIndiaMarketHome("fixture-owner", true));

    await waitFor(() => expect(result.current.error).toBe("Provider unavailable"));
    expect(result.current.data?.movers).toMatchObject({ as_of: saved.movers?.as_of, stale: true });
    expect(boundary.write).not.toHaveBeenCalled();
  });
});
