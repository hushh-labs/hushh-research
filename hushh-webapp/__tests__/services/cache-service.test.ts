import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CACHE_KEYS,
  CACHE_TTL,
  CacheService,
} from "@/lib/services/cache-service";

describe("CacheService", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-18T12:00:00.000Z"));
    CacheService.getInstance().clear();
  });

  afterEach(() => {
    CacheService.getInstance().clear();
    vi.useRealTimers();
  });

  it("reports fresh and stale cache snapshots without immediately evicting stale data", () => {
    const cache = CacheService.getInstance();

    cache.set("market-home", { ok: true }, 1_000);

    expect(cache.peek<{ ok: boolean }>("market-home")).toMatchObject({
      data: { ok: true },
      isFresh: true,
      isStale: false,
      ttl: 1_000,
    });

    vi.advanceTimersByTime(1_250);

    const staleSnapshot = cache.peek<{ ok: boolean }>("market-home");
    expect(staleSnapshot).toMatchObject({
      data: { ok: true },
      isFresh: false,
      isStale: true,
      ttl: 1_000,
    });
    expect(cache.getStats().size).toBe(1);
  });

  it("keeps the last copy for painting after a direct read finds it old", () => {
    const cache = CacheService.getInstance();

    cache.set("market-home", { ok: true }, 1_000);
    vi.advanceTimersByTime(1_250);

    expect(cache.get("market-home")).toBeNull();
    expect(cache.has("market-home")).toBe(false);
    expect(cache.peek("market-home")).toMatchObject({ data: { ok: true }, isStale: true });
  });
  it("preserves cache clear idempotency", () => {
    const cache = CacheService.getInstance();

    cache.set("market-home", { ok: true }, 1_000);

    cache.clear();
    cache.clear();

    expect(cache.get("market-home")).toBeNull();
    expect(cache.peek("market-home")).toBeNull();
    expect(cache.getStats().size).toBe(0);
  });

  it("preserves stale snapshot metadata across repeated stale reads", () => {
    const cache = CacheService.getInstance();

    cache.set("consent-cache", { synced: true }, 1_000);

    vi.advanceTimersByTime(1_250);

    const firstSnapshot = cache.peek<{ synced: boolean }>("consent-cache");
    const secondSnapshot = cache.peek<{ synced: boolean }>("consent-cache");

    expect(firstSnapshot).toMatchObject({
      isFresh: false,
      isStale: true,
      ttl: 1_000,
    });

    expect(secondSnapshot).toStrictEqual(firstSnapshot);
  });

  it("preserves snapshot value consistency for unchanged cache reads", () => {
    const cache = CacheService.getInstance();

    cache.set("portfolio-feed", { stable: true }, 5_000);

    const firstSnapshot = cache.peek<{ stable: boolean }>("portfolio-feed");
    const secondSnapshot = cache.peek<{ stable: boolean }>("portfolio-feed");

    expect(secondSnapshot).toStrictEqual(firstSnapshot);
  });

  it("clears a user's Location presentation snapshot with the rest of their session", () => {
    const cache = CacheService.getInstance();
    const userId = "location-cache-owner";
    const key = CACHE_KEYS.ONE_LOCATION_STATE(userId);

    cache.set(key, { recipients: [] }, CACHE_TTL.SHORT);
    cache.invalidateUser(userId);

    expect(cache.peek(key)).toBeNull();
  });

  it("clears one user's Mail Overview with the rest of their session, and leaves Memory and other people alone as before", () => {
    const cache = CacheService.getInstance();
    const mine = "mail-cache-owner";
    const other = "mail-cache-other";
    cache.set(`mail_overview_${mine}_account-1_recent`, { messages: [] }, CACHE_TTL.SHORT);
    cache.set(`mail_overview_${other}_account-1_recent`, { messages: [] }, CACHE_TTL.SHORT);
    // Memory's own cached domains for the same user were cleared by this call before Mail existed here, and still are.
    cache.set(`pkm_domain_resource_${mine}_identity`, { facts: 1 }, CACHE_TTL.SHORT);
    cache.set(`pkm_domain_resource_${other}_identity`, { facts: 1 }, CACHE_TTL.SHORT);

    cache.invalidateUser(mine);

    expect(cache.peek(`mail_overview_${mine}_account-1_recent`)).toBeNull();
    expect(cache.peek(`pkm_domain_resource_${mine}_identity`)).toBeNull();
    expect(cache.peek(`mail_overview_${other}_account-1_recent`)).not.toBeNull();
    expect(cache.peek(`pkm_domain_resource_${other}_identity`)).not.toBeNull();
  });
});
