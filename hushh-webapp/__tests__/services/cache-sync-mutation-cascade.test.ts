import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false },
}));
vi.mock("@/lib/finance/finance-financial-resource", () => ({
  KaiFinancialResourceService: { invalidate: vi.fn() },
}));
vi.mock("@/lib/pkm/pkm-domain-resource", () => ({
  PkmDomainResourceService: { invalidateDomain: vi.fn() },
}));
vi.mock("@/lib/finance/finance-market-home-resource", () => ({
  KaiMarketHomeResourceService: { invalidateUser: vi.fn() },
}));
vi.mock("@/lib/finance/finance-market-news-resource", () => ({
  KaiMarketNewsResourceService: { invalidateUser: vi.fn() },
}));
vi.mock("@/lib/services/unlock-warm-orchestrator", () => ({
  UnlockWarmOrchestrator: { invalidateForUser: vi.fn() },
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { apiFetch: vi.fn() },
}));

import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import {
  CacheService,
  CACHE_KEYS,
  CACHE_TTL,
} from "@/lib/services/cache-service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { OneLocationMapPreferencesResource } from "@/lib/one-location/one-location-map-preferences-resource";
import {
  readLocationWorkspaceMemory,
  writeLocationWorkspaceMemory,
} from "@/lib/one-location/location-workspace-memory";
import { CONNECTION_GRAPH_CHANGED_EVENT, subscribeToConnectionGraphChanges } from "@/lib/connections/connection-graph-events";
import { ONE_LOCATION_STATE_CHANGED_EVENT } from "@/lib/one-location/one-location-state-events";
import { CONSENT_READ_AFTER_WRITE_WINDOW_MS } from "@/lib/cache/consent-read-after-write";
import { currentFeedInvalidationEpoch } from "@/lib/cache/feed-invalidation-epoch";
import { ApiService } from "@/lib/services/api-service";
import { ConsentCenterService } from "@/lib/services/consent-center-service";
import { PersonProfileService } from "@/lib/services/person-profile-service";

describe("CacheSyncService mutation cascades", () => {
  const userId = "test-user-123";
  let cache: CacheService;
  let spyInvalidate: ReturnType<typeof vi.spyOn>;
  let spyInvalidatePattern: ReturnType<typeof vi.spyOn>;
  let spyInvalidateUser: ReturnType<typeof vi.spyOn>;
  let spySet: ReturnType<typeof vi.spyOn>;
  let spyClear: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    cache = CacheService.getInstance();
    cache.clear();
    spyInvalidate = vi.spyOn(cache, "invalidate");
    spyInvalidatePattern = vi.spyOn(cache, "invalidatePattern");
    spyInvalidateUser = vi.spyOn(cache, "invalidateUser");
    spySet = vi.spyOn(cache, "set");
    spyClear = vi.spyOn(cache, "clear");
  });

  afterEach(() => {
    cache.clear();
    vi.restoreAllMocks();
  });

  // ---------- 1. onConsentMutated ----------
  it("remote Feed changes invalidate only Feed projections and fence pre-change reads", () => {
    const epoch = currentFeedInvalidationEpoch(userId);
    CacheSyncService.onFeedChanged(userId);
    expect(currentFeedInvalidationEpoch(userId)).not.toBe(epoch);
    expect(spyInvalidate.mock.calls.map(([key]) => key)).toEqual([
      CACHE_KEYS.FEED_LIST(userId), CACHE_KEYS.FEED_UNREAD_COUNT(userId),
    ]);
    expect(spyInvalidatePattern).not.toHaveBeenCalled();
  });

  it("onConsentMutated invalidates consent, RIA, and vault caches plus pattern prefixes", () => {
    CacheSyncService.onConsentMutated(userId);

    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.ACTIVE_CONSENTS(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.PENDING_CONSENTS(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.CONSENT_AUDIT_LOG(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.CONSENT_CENTER(userId, "all"));
    expect(invalidatedKeys).toContain(
      CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "investor"),
    );
    expect(invalidatedKeys).toContain(
      CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "ria"),
    );
    expect(invalidatedKeys).toContain(CACHE_KEYS.RIA_HOME(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.RIA_ROSTER_SUMMARY(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.VAULT_STATUS(userId));

    const patternArgs = spyInvalidatePattern.mock.calls.map((c) => c[0]);
    expect(patternArgs).toContain(`consent_center_${userId}_`);
    expect(patternArgs).toContain(`consent_center_summary_${userId}_`);
    expect(patternArgs).toContain(`consent_center_list_${userId}_`);
    expect(patternArgs).toContain(`ria_clients_${userId}_`);
    expect(patternArgs).toContain(`ria_client_detail_${userId}_`);
    expect(patternArgs).toContain(`ria_workspace_${userId}_`);
  });

  // Regression (localhost 2026-09-28): after Stop sharing, the refetch came
  // back in 17ms from the web proxy's hot copy of the pre-stop Active list.
  it("onConsentMutated makes the next Consent Center reads revalidate past the proxy", async () => {
    const reader = "consent-reader";
    const apiFetch = vi.mocked(ApiService.apiFetch).mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ items: [], total: 0, page: 1, limit: 20, has_more: false }),
          { status: 200 },
        ),
    );
    const readActive = async () => {
      await ConsentCenterService.listEntries({
        idToken: "id-token",
        userId: reader,
        surface: "active",
        force: true,
      });
      const init = apiFetch.mock.calls.at(-1)?.[1] as RequestInit;
      return (init.headers as Record<string, string>)["Cache-Control"];
    };
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      // Negative control: with no change of the person's own, polls keep the
      // proxy's hot copy.
      expect(await readActive()).toBeUndefined();

      CacheSyncService.onConsentMutated(reader);
      expect(await readActive()).toBe("no-cache");

      vi.setSystemTime(1_000_000 + CONSENT_READ_AFTER_WRITE_WINDOW_MS);
      expect(await readActive()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("onConnectionCapabilityMutated uses the same consent, RIA, and Market invalidation contract", () => {
    CacheSyncService.onConnectionCapabilityMutated(userId);

    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.CONSENT_CENTER(userId, "all"));
    expect(invalidatedKeys).toContain(CACHE_KEYS.RIA_HOME(userId));
    const patternArgs = spyInvalidatePattern.mock.calls.map((c) => c[0]);
    expect(patternArgs).toContain(`ria_clients_${userId}_`);
  });

  it("onConnectionCapabilityMutated also settles the incoming-request list", () => {
    // Answering a request resolves it, so the list it came from is stale too.
    // That list is a connections cache, not a consent one, so it does not ride
    // along on the consent cascade — left behind, the request the user just
    // accepted keeps rendering as though it were still waiting.
    CacheSyncService.onConnectionCapabilityMutated(userId);

    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.CONNECTIONS_INCOMING(userId));
  });

  it("onConnectionGraphMutated also invalidates the combined One Location projection", () => {
    const invalidateLocation = vi.spyOn(OneLocationStateResource, "invalidate");
    writeLocationWorkspaceMemory(userId, {
      myLocationPoint: {
        latitude: 1,
        longitude: 2,
        capturedAt: "2026-08-25T00:00:00Z",
        sourcePlatform: "web",
      },
      decryptedPoints: {},
    });

    CacheSyncService.onConnectionGraphMutated(userId);

    expect(invalidateLocation).toHaveBeenCalledWith(userId);
    const invalidatedKeys = spyInvalidate.mock.calls.map((call) => call[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.CONNECTIONS_INCOMING(userId));
    expect(readLocationWorkspaceMemory(userId).myLocationPoint).toBeNull();
  });

  it("evicts stale Connection and Directory pages and public profiles on a graph change", () => {
    const keys = [
      CACHE_KEYS.CONNECTIONS_FIRST_PAGE(userId, "all"),
      CACHE_KEYS.CONNECTIONS_FIRST_PAGE(userId, "ria"),
      CACHE_KEYS.CONNECT_DIRECTORY_FIRST_PAGE(userId, "all"),
      CACHE_KEYS.CONNECT_DIRECTORY_FIRST_PAGE(userId, "ria"),
      "person_public_retired-ref",
    ];
    for (const key of keys) cache.set(key, { items: ["retired"] });
    const otherOwnerKey = CACHE_KEYS.CONNECTIONS_FIRST_PAGE("other-owner", "all");
    cache.set(otherOwnerKey, { items: ["other-person"] });

    CacheSyncService.onConnectionGraphMutated(userId, { broadcast: false });

    for (const key of keys) expect(cache.peek(key)).toBeNull();
    expect(cache.peek(otherOwnerKey)?.data).toEqual({ items: ["other-person"] });
  });

  it("does not deduplicate a confirmed mutation behind a same-tick reconciliation hint", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    const listener = vi.fn();
    const stop = subscribeToConnectionGraphChanges(listener);
    try {
      CacheSyncService.onConnectionGraphMutated(userId, { broadcast: false, reason: "reconcile" });
      CacheSyncService.onConnectionGraphMutated(userId, { broadcast: false });
      clock.mockReturnValue(101);
      window.dispatchEvent(new CustomEvent(CONNECTION_GRAPH_CHANGED_EVENT, {
        detail: { userId, changedAt: 101, reason: "unknown" },
      }));
      expect(listener.mock.calls.map(([detail]) => detail.reason)).toEqual(["reconcile", undefined, undefined]);
    } finally {
      stop();
      clock.mockRestore();
    }
  });

  it("does not recache a profile from before the connection graph changed", async () => {
    let complete!: (response: Response) => void;
    vi.mocked(ApiService.apiFetch).mockImplementationOnce(
      () => new Promise(resolve => { complete = resolve; }),
    );
    const pending = PersonProfileService.getPublic("retired-ref");
    CacheSyncService.onConnectionGraphMutated(userId, { broadcast: false });
    complete(Response.json({ personRef: "retired-ref", displayName: "Old Person" }));
    await pending;
    expect(PersonProfileService.peekPublic("retired-ref")).toBeNull();
  });

  it("onConnectionGraphMutated announces the owner whose live consumers are stale", () => {
    const details: unknown[] = [];
    const listener = (event: Event) =>
      details.push((event as CustomEvent).detail);
    window.addEventListener(CONNECTION_GRAPH_CHANGED_EVENT, listener);

    CacheSyncService.onConnectionGraphMutated(userId);

    expect(details).toEqual([
      expect.objectContaining({ userId, changedAt: expect.any(Number) }),
    ]);
    window.removeEventListener(CONNECTION_GRAPH_CHANGED_EVENT, listener);
  });

  it("onOneLocationStateMutated invalidates and broadcasts the affected domains", () => {
    const invalidateLocation = vi.spyOn(OneLocationStateResource, "invalidate");
    const details: unknown[] = [];
    const listener = (event: Event) =>
      details.push((event as CustomEvent).detail);
    window.addEventListener(ONE_LOCATION_STATE_CHANGED_EVENT, listener);

    CacheSyncService.onOneLocationStateMutated(userId, [
      "workspace",
      "circles",
      "sms_roster",
    ]);

    expect(invalidateLocation).toHaveBeenCalledWith(userId);
    expect(details).toEqual([
      expect.objectContaining({
        userId,
        domains: ["workspace", "circles", "sms_roster"],
        changedAt: expect.any(Number),
      }),
    ]);
    window.removeEventListener(ONE_LOCATION_STATE_CHANGED_EVENT, listener);
  });

  it("invalidates map preferences at notification ingress before broadcasting", () => {
    const invalidateMapPreferences = vi.spyOn(
      OneLocationMapPreferencesResource,
      "invalidateFromEvent",
    );

    CacheSyncService.onOneLocationStateMutated(userId, ["map_preferences"], {
      eventId: "map-preferences:event-1",
    });

    expect(invalidateMapPreferences).toHaveBeenCalledWith(
      userId,
      "map-preferences:event-1",
    );
  });

  it("invalidates map preferences from a peer event without rebroadcasting", () => {
    const invalidateMapPreferences = vi.spyOn(
      OneLocationMapPreferencesResource,
      "invalidateFromEvent",
    );
    const listener = vi.fn();
    window.addEventListener(ONE_LOCATION_STATE_CHANGED_EVENT, listener);

    CacheSyncService.onRemoteOneLocationStateChanged({
      userId,
      domains: ["map_preferences"],
      changedAt: 123,
      eventId: "map-preferences:remote-1",
    });

    expect(invalidateMapPreferences).toHaveBeenCalledWith(
      userId,
      "map-preferences:remote-1",
    );
    expect(listener).not.toHaveBeenCalled();
    window.removeEventListener(ONE_LOCATION_STATE_CHANGED_EVENT, listener);
  });

  it("owns optimistic Feed read state and preserves rows above the watermark", () => {
    cache.set(
      CACHE_KEYS.FEED_LIST(userId),
      {
        items: [
          { id: "5", read: false },
          { id: "4", read: false },
          { id: "3", read: false },
        ],
        next_cursor: null,
        unread_count: 3,
      },
      CACHE_TTL.SHORT,
    );

    CacheSyncService.onFeedReadStarted(userId, "4");

    const list = cache.get<{
      items: Array<{ id: string; read: boolean }>;
      unread_count: number;
    }>(CACHE_KEYS.FEED_LIST(userId));
    expect(list?.items).toEqual([
      { id: "5", read: false },
      { id: "4", read: true },
      { id: "3", read: true },
    ]);
    expect(list?.unread_count).toBe(1);
    expect(cache.get(CACHE_KEYS.FEED_UNREAD_COUNT(userId))).toBe(1);

    CacheSyncService.onFeedReadSettled(userId);
    expect(cache.get(CACHE_KEYS.FEED_LIST(userId))).not.toBeNull();
    expect(cache.get(CACHE_KEYS.FEED_UNREAD_COUNT(userId))).toBeNull();
  });

  it("invalidates optimistic Feed projections when mark-read fails", () => {
    cache.set(CACHE_KEYS.FEED_LIST(userId), { items: [] }, CACHE_TTL.SHORT);
    cache.set(CACHE_KEYS.FEED_UNREAD_COUNT(userId), 0, CACHE_TTL.SHORT);

    CacheSyncService.onFeedReadFailed(userId);

    const invalidatedKeys = spyInvalidate.mock.calls.map((call) => call[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.FEED_LIST(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.FEED_UNREAD_COUNT(userId));
  });

  // ---------- 2. onPersonaStateChanged without preservePersonaState ----------
  it("onPersonaStateChanged invalidates PERSONA_STATE and RIA caches when preservePersonaState is falsy", () => {
    CacheSyncService.onPersonaStateChanged(userId);

    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.PERSONA_STATE(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.RIA_ONBOARDING_STATUS(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.RIA_HOME(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.RIA_ROSTER_SUMMARY(userId));
    const patternArgs = spyInvalidatePattern.mock.calls.map((c) => c[0]);
    expect(patternArgs).toContain(`consent_center_${userId}_`);
    expect(patternArgs).toContain(`consent_center_summary_${userId}_`);
  });

  // ---------- 3. onPersonaStateChanged with preservePersonaState ----------
  it("onPersonaStateChanged with preservePersonaState skips PERSONA_STATE but still clears RIA caches", () => {
    CacheSyncService.onPersonaStateChanged(userId, {
      preservePersonaState: true,
    });

    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).not.toContain(CACHE_KEYS.PERSONA_STATE(userId));

    // RIA caches must still be invalidated
    expect(invalidatedKeys).toContain(CACHE_KEYS.RIA_ONBOARDING_STATUS(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.RIA_HOME(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.RIA_ROSTER_SUMMARY(userId));
  });

  // ---------- 4. onAuthSignedOut(userId) ----------
  it("onAuthSignedOut with userId delegates to cache.invalidateUser", () => {
    OneLocationMapPreferencesResource.write(userId, {
      presenceMode: "foreground_private",
      rendererConsentVersion: null,
      updatedAt: null,
    });
    CacheSyncService.onAuthSignedOut(userId);

    expect(spyInvalidateUser).toHaveBeenCalledWith(userId);
    expect(spyClear).not.toHaveBeenCalled();
    expect(
      OneLocationMapPreferencesResource.readPresentation(userId),
    ).toBeNull();
  });

  // ---------- 5. onAuthSignedOut() (no userId) ----------
  it("onAuthSignedOut without userId calls cache.clear()", () => {
    CacheSyncService.onAuthSignedOut();

    expect(spyClear).toHaveBeenCalled();
    expect(spyInvalidateUser).not.toHaveBeenCalled();
  });

  // ---------- 6. onAccountDeleted ----------
  it("onAccountDeleted delegates to onAuthSignedOut(userId)", () => {
    CacheSyncService.onAccountDeleted(userId);

    expect(spyInvalidateUser).toHaveBeenCalledWith(userId);
  });

  // ---------- 7. onVaultStateChanged with hasVault: true ----------
  it("onVaultStateChanged(hasVault: true) sets VAULT_CHECK to SESSION TTL and invalidates VAULT_STATUS", () => {
    OneLocationMapPreferencesResource.write(userId, {
      presenceMode: "ghost",
      rendererConsentVersion: null,
      updatedAt: null,
    });
    CacheSyncService.onVaultStateChanged(userId, { hasVault: true });

    expect(spySet).toHaveBeenCalledWith(
      CACHE_KEYS.VAULT_CHECK(userId),
      true,
      CACHE_TTL.SESSION,
    );
    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.VAULT_STATUS(userId));
    expect(
      OneLocationMapPreferencesResource.readPresentation(userId),
    ).toBeNull();
  });

  // ---------- 8. onVaultStateChanged with hasVault: false ----------
  it("onVaultStateChanged(hasVault: false) sets VAULT_CHECK, invalidates VAULT_STATUS, and invalidates financial resource", () => {
    CacheSyncService.onVaultStateChanged(userId, { hasVault: false });

    expect(spySet).toHaveBeenCalledWith(
      CACHE_KEYS.VAULT_CHECK(userId),
      false,
      CACHE_TTL.SESSION,
    );
    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.VAULT_STATUS(userId));
    expect(invalidatedKeys).toContain(
      CACHE_KEYS.KAI_FINANCIAL_RESOURCE(userId),
    );
  });

  it("onVaultRekeyed invalidates stale PKM session state and domain prefixes", () => {
    cache.set(CACHE_KEYS.PKM_METADATA(userId), { userId }, CACHE_TTL.SESSION);
    cache.set(
      CACHE_KEYS.PKM_BLOB(userId),
      { ciphertext: "old" },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.PKM_DECRYPTED_BLOB(userId),
      { financial: {} },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "financial"),
      { ciphertext: "old" },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
      { holdings: [] },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.DOMAIN_MANIFEST(userId, "financial"),
      { domain: "financial" },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.PORTFOLIO_DATA(userId),
      { holdings: [] },
      CACHE_TTL.SESSION,
    );

    CacheSyncService.onVaultRekeyed(userId);

    expect(cache.get(CACHE_KEYS.PKM_METADATA(userId))).toBeNull();
    expect(cache.get(CACHE_KEYS.PKM_BLOB(userId))).toBeNull();
    expect(cache.get(CACHE_KEYS.PKM_DECRYPTED_BLOB(userId))).toBeNull();
    expect(
      cache.get(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "financial")),
    ).toBeNull();
    expect(cache.get(CACHE_KEYS.DOMAIN_DATA(userId, "financial"))).toBeNull();
    expect(
      cache.get(CACHE_KEYS.DOMAIN_MANIFEST(userId, "financial")),
    ).toBeNull();
    expect(cache.get(CACHE_KEYS.PORTFOLIO_DATA(userId))).toBeNull();
  });

  it("onPkmDomainRestored purges coherent-domain, upgrade, finance, and export caches", () => {
    cache.set(CACHE_KEYS.PKM_METADATA(userId), { userId }, CACHE_TTL.SESSION);
    cache.set(
      CACHE_KEYS.PKM_UPGRADE_STATUS(userId),
      { upgradeStatus: "running" },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "financial"),
      { ciphertext: "new" },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
      { portfolio: {} },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.DOMAIN_MANIFEST(userId, "financial"),
      { manifest_version: 7 },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.PORTFOLIO_DATA(userId),
      { holdings: [] },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.ANALYSIS_HISTORY(userId),
      { TEST: [] },
      CACHE_TTL.SESSION,
    );

    CacheSyncService.onPkmDomainRestored(userId, "financial");

    expect(cache.get(CACHE_KEYS.PKM_METADATA(userId))).toBeNull();
    expect(cache.get(CACHE_KEYS.PKM_UPGRADE_STATUS(userId))).toBeNull();
    expect(
      cache.get(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "financial")),
    ).toBeNull();
    expect(cache.get(CACHE_KEYS.DOMAIN_DATA(userId, "financial"))).toBeNull();
    expect(
      cache.get(CACHE_KEYS.DOMAIN_MANIFEST(userId, "financial")),
    ).toBeNull();
    expect(cache.get(CACHE_KEYS.PORTFOLIO_DATA(userId))).toBeNull();
    expect(cache.get(CACHE_KEYS.ANALYSIS_HISTORY(userId))).toBeNull();
    expect(spyInvalidatePattern).toHaveBeenCalledWith(
      `consent_export_${userId}_`,
    );
  });

  // ---------- 9. onPkmDomainStored (financial) ----------
  it("onPkmDomainStored for financial domain sets PORTFOLIO_DATA and DOMAIN_DATA to SESSION and invalidates PKM_DECRYPTED_BLOB", () => {
    const portfolioData = {
      holdings: [{ symbol: "AAPL", shares: 10 }],
    };

    CacheSyncService.onPkmDomainStored(userId, "financial", {
      portfolioData: portfolioData as any,
    });

    expect(spySet).toHaveBeenCalledWith(
      CACHE_KEYS.PORTFOLIO_DATA(userId),
      portfolioData,
      CACHE_TTL.SESSION,
    );
    expect(spySet).toHaveBeenCalledWith(
      CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
      portfolioData,
      CACHE_TTL.SESSION,
    );

    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.PKM_DECRYPTED_BLOB(userId));
  });

  it("invalidates lower Location caches before publishing a remote PKM doorbell", () => {
    cache.set(
      CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "location"),
      { ciphertext: "old", iv: "old", tag: "old" },
      CACHE_TTL.SESSION,
    );
    cache.set(
      CACHE_KEYS.DOMAIN_DATA(userId, "location"),
      { savedLocations: [{ id: "old" }] },
      CACHE_TTL.SESSION,
    );
    const received: unknown[] = [];
    const listener = (event: Event) =>
      received.push((event as CustomEvent<unknown>).detail);
    window.addEventListener("pkm-domain-changed", listener);

    CacheSyncService.onPkmDomainStored(userId, "location", {
      eventDataVersion: 8,
      metadataTimestamp: "2026-09-20T00:00:00Z",
      writeThroughMetadata: false,
    });

    expect(
      cache.get(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "location")),
    ).toBeNull();
    expect(cache.get(CACHE_KEYS.DOMAIN_DATA(userId, "location"))).toBeNull();
    expect(received).toEqual([
      expect.objectContaining({
        userId,
        domain: "location",
        dataVersion: 8,
        updatedAt: "2026-09-20T00:00:00Z",
        operation: "stored",
        eventId: expect.any(String),
      }),
    ]);
    window.removeEventListener("pkm-domain-changed", listener);
  });

  it("fans a peer-tab PKM clear out to window-only consumers without rebroadcasting", () => {
    const detail = {
      userId,
      domain: "location",
      dataVersion: null,
      updatedAt: "2026-09-20T00:00:00Z",
      operation: "cleared" as const,
    };
    const received: unknown[] = [];
    const listener = (event: Event) =>
      received.push((event as CustomEvent<unknown>).detail);
    window.addEventListener("pkm-domain-changed", listener);

    CacheSyncService.onRemotePkmDomainChanged(detail);

    expect(received).toEqual([detail]);
    window.removeEventListener("pkm-domain-changed", listener);
  });

  it("onPkmDomainStored keeps the full financial domain fresh after encrypted portfolio writes", () => {
    const portfolioData = {
      holdings: [{ symbol: "MSFT", shares: 2 }],
    };
    const domainData = {
      schema_version: 3,
      portfolio: portfolioData,
      documents: {
        statements: [{ id: "stmt-new", canonical_v2: portfolioData }],
      },
      sources: {
        active_source: "statement",
        statement: {
          active_snapshot_id: "stmt-new",
          snapshots: [{ id: "stmt-new", canonical_v2: portfolioData }],
        },
      },
    };

    CacheSyncService.onPkmDomainStored(userId, "financial", {
      portfolioData: portfolioData as any,
      domainData,
      encryptedBlob: {
        ciphertext: "ciphertext-new",
        iv: "iv-new",
        tag: "tag-new",
        dataVersion: 7,
        updatedAt: "2026-05-18T05:55:00.000Z",
      },
    });

    expect(cache.get(CACHE_KEYS.PORTFOLIO_DATA(userId))).toEqual(portfolioData);
    expect(cache.get(CACHE_KEYS.DOMAIN_DATA(userId, "financial"))).toEqual(
      domainData,
    );
    expect(
      cache.get(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "financial")),
    ).toMatchObject({
      dataVersion: 7,
      updatedAt: "2026-05-18T05:55:00.000Z",
    });
  });

  it("onPortfolioUpserted preserves a full financial domain already cached from PKM", () => {
    const thinPortfolio = {
      holdings: [{ symbol: "NVDA", shares: 3 }],
    };
    const fullFinancialDomain = {
      schema_version: 3,
      portfolio: {
        holdings: [{ symbol: "MSFT", shares: 2 }],
      },
      documents: {
        statements: [{ id: "stmt-existing" }],
      },
      sources: {
        active_source: "statement",
      },
    };

    cache.set(
      CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
      fullFinancialDomain,
      CACHE_TTL.SESSION,
    );

    CacheSyncService.onPortfolioUpserted(userId, thinPortfolio as any);

    expect(cache.get(CACHE_KEYS.PORTFOLIO_DATA(userId))).toEqual(thinPortfolio);
    expect(cache.get(CACHE_KEYS.DOMAIN_DATA(userId, "financial"))).toEqual(
      fullFinancialDomain,
    );
  });

  // ---------- 10. onPkmDomainCleared (financial) ----------
  it("onPkmDomainCleared invalidates domain data, encrypted blob, PKM blob, decrypted blob, metadata, and portfolio data for financial", () => {
    CacheSyncService.onPkmDomainCleared(userId, "financial");

    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).toContain(
      CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
    );
    expect(invalidatedKeys).toContain(
      CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "financial"),
    );
    expect(invalidatedKeys).toContain(CACHE_KEYS.PKM_BLOB(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.PKM_DECRYPTED_BLOB(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.PKM_METADATA(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.PORTFOLIO_DATA(userId));
  });

  // ---------- 11. onAnalysisHistoryMutated ----------
  it("onAnalysisHistoryMutated invalidates analysis history, PKM caches, financial domain, metadata, and STOCK_CONTEXT for given ticker", () => {
    CacheSyncService.onAnalysisHistoryMutated(userId, "AAPL");

    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.ANALYSIS_HISTORY(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.PKM_BLOB(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.PKM_DECRYPTED_BLOB(userId));
    expect(invalidatedKeys).toContain(
      CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "financial"),
    );
    expect(invalidatedKeys).toContain(
      CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
    );
    expect(invalidatedKeys).toContain(CACHE_KEYS.PKM_METADATA(userId));
    expect(invalidatedKeys).toContain(CACHE_KEYS.STOCK_CONTEXT(userId, "AAPL"));
  });

  // ---------- 12. onAnalysisHistoryStored ----------
  it("onAnalysisHistoryStored sets ANALYSIS_HISTORY to SESSION and invalidates STOCK_CONTEXT for given ticker", () => {
    const historyMap = { AAPL: [{ ts: 1 }] };

    CacheSyncService.onAnalysisHistoryStored(userId, historyMap, "AAPL");

    expect(spySet).toHaveBeenCalledWith(
      CACHE_KEYS.ANALYSIS_HISTORY(userId),
      historyMap,
      CACHE_TTL.SESSION,
    );
    const invalidatedKeys = spyInvalidate.mock.calls.map((c) => c[0]);
    expect(invalidatedKeys).toContain(CACHE_KEYS.STOCK_CONTEXT(userId, "AAPL"));
  });
});
