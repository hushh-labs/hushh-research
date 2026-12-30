import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vaultEncryption from "@/lib/vault/encrypt";

const apiFetchMock = vi.fn();

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => false,
  },
}));

vi.mock("@/lib/capacitor", () => ({
  HushhPersonalKnowledgeModel: {},
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  },
}));

vi.mock("@/lib/firebase/config", () => ({
  auth: {
    currentUser: null,
  },
}));

import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { bumpPkmInvalidationEpoch } from "@/lib/cache/pkm-invalidation-epoch";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import {
  PersonalKnowledgeModelService,
  PkmScopeExposureError,
} from "@/lib/services/personal-knowledge-model-service";

describe("PKM cache behavior", () => {
  afterEach(() => { delete window.__HUSHH_NATIVE_TEST__; vi.restoreAllMocks(); });
  beforeEach(() => {
    vi.clearAllMocks();
    CacheService.getInstance().clear();
  });

  it("drops PKM summaries and refuses late responses across lock and account changes", async () => {
    const owner = "metadata-owner";
    const cache = CacheService.getInstance();
    const key = CACHE_KEYS.PKM_METADATA(owner);
    const response = () => new Response(JSON.stringify({
      user_id: owner, domains: [{ domain_key: "financial", readable_summary: "Private" }],
    }));
    publishValidatedAuthSessionOwner(owner);
    try {
      for (const retire of [() => advanceVaultSessionEpoch(), () => publishValidatedAuthSessionOwner("other")]) {
        apiFetchMock.mockResolvedValueOnce(response());
        const saved = await PersonalKnowledgeModelService.getMetadata(owner, false, "token");
        advanceVaultSessionEpoch({ renewal: true });
        expect(cache.get(key)).toEqual(saved);
        let finish!: (response: Response) => void;
        apiFetchMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        const pending = PersonalKnowledgeModelService.getMetadata(owner, true, "token");
        await Promise.resolve();
        retire();
        expect(cache.peek(key)).toBeNull();
        finish(response());
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(cache.peek(key)).toBeNull();
      }
    } finally {
      publishValidatedAuthSessionOwner(null);
    }
  });

  it("dedupes equivalent cold and forced metadata fetches", async () => {
    apiFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          user_id: "user-1",
          domains: [],
          total_attributes: 0,
          model_completeness: 0,
          suggested_domains: [],
          last_updated: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const [a, b] = await Promise.all([
      PersonalKnowledgeModelService.getMetadata("user-1", true, "vault-owner-token"),
      PersonalKnowledgeModelService.getMetadata("user-1", false, "vault-owner-token"),
    ]);

    expect(a.userId).toBe("user-1");
    expect(b.userId).toBe("user-1");
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps financial reads available without seeding tickers in restricted review and preserves authorized sync", async () => {
    const userId = "reviewer-ticker-owner";
    vi.spyOn(PersonalKnowledgeModelService, "getEncryptedData").mockResolvedValue(null);
    vi.spyOn(PersonalKnowledgeModelService, "getMetadata").mockResolvedValue({
      ...PersonalKnowledgeModelService.emptyMetadata(userId), domains: [{ key: "financial" }],
    } as Awaited<ReturnType<typeof PersonalKnowledgeModelService.getMetadata>>);
    vi.spyOn(PersonalKnowledgeModelService, "getDomainData").mockResolvedValue({
      ciphertext: "synthetic", iv: "synthetic", tag: "synthetic", storageMode: "domain",
    });
    vi.spyOn(vaultEncryption, "decryptData").mockResolvedValue(JSON.stringify({ holdings: [{ symbol: "TEST" }] }));
    apiFetchMock.mockResolvedValue(new Response(JSON.stringify({ seeded_rows: 0 }), { status: 200 }));
    for (const reviewerMutationPolicy of ["read_only", "preparation_only", "bounded_mutation"] as const) {
      CacheService.getInstance().clear();
      window.__HUSHH_NATIVE_TEST__ = { enabled: true, autoReviewerLogin: true, reviewerMutationPolicy };
      const blob = await PersonalKnowledgeModelService.loadFullBlob({ userId, vaultKey: "key", vaultOwnerToken: "token" });
      expect(blob.financial).toEqual({ holdings: [{ symbol: "TEST" }] });
      expect(apiFetchMock).not.toHaveBeenCalled();
    }
    CacheService.getInstance().clear();
    window.__HUSHH_NATIVE_TEST__!.reviewerMutationPolicy = "mutation_authorized";
    await PersonalKnowledgeModelService.loadFullBlob({ userId, vaultKey: "key", vaultOwnerToken: "token" });
    expect(apiFetchMock).toHaveBeenCalledOnce();
    const [path, request] = apiFetchMock.mock.calls[0]!;
    expect(path).toBe(`/api/tickers/sync-holdings/${userId}`);
    expect(request.isEffectCurrent()).toBe(true);
    window.__HUSHH_NATIVE_TEST__!.reviewerMutationPolicy = "read_only";
    expect(request.isEffectCurrent()).toBe(false);
  });

  it("forced domain reads bypass fresh ciphertext cache", async () => {
    const userId = "forced-owner";
    CacheService.getInstance().set(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "professional"),
      { ciphertext: "synthetic-old", iv: "synthetic", tag: "synthetic", algorithm: "aes-256-gcm" }, 60000);
    apiFetchMock.mockResolvedValue(new Response(JSON.stringify({ encrypted_blob: {
      ciphertext: "synthetic-current", iv: "synthetic", tag: "synthetic", algorithm: "aes-256-gcm",
    } }), { status: 200 }));
    const blob = await PersonalKnowledgeModelService.getDomainData(userId, "professional", "owner-token", undefined, true);
    expect(blob?.ciphertext).toBe("synthetic-current");
    expect(apiFetchMock).toHaveBeenCalledOnce();
    expect(apiFetchMock.mock.calls[0]![1].headers["Cache-Control"]).toBe("no-cache");
  });

  it("a renewed vault starts a fresh authoritative domain read", async () => {
    let finishOld!: (response: Response) => void;
    apiFetchMock.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }));
    const old = PersonalKnowledgeModelService.getDomainData("renewed-owner", "professional", "old-token", undefined, true);
    advanceVaultSessionEpoch();
    apiFetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ encrypted_blob: {
      ciphertext: "current-session", iv: "synthetic", tag: "synthetic",
    } }), { status: 200 }));
    const current = await PersonalKnowledgeModelService.getDomainData("renewed-owner", "professional", "current-token", undefined, true);
    expect(current?.ciphertext).toBe("current-session");
    expect(apiFetchMock).toHaveBeenCalledTimes(2);
    finishOld(new Response(JSON.stringify({ encrypted_blob: null }), { status: 200 }));
    await old;
    expect(PersonalKnowledgeModelService.peekCachedDomainBlob("renewed-owner", "professional")?.ciphertext).toBe("current-session");
  });

  it("a forced domain read never joins an ordinary read already in flight", async () => {
    let finishOrdinary!: (response: Response) => void;
    apiFetchMock.mockReturnValueOnce(new Promise(resolve => { finishOrdinary = resolve; }));
    apiFetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ encrypted_blob: {
      ciphertext: "synthetic-current", iv: "synthetic", tag: "synthetic", data_version: 2,
    } }), { status: 200 }));
    const ordinary = PersonalKnowledgeModelService.getDomainData("concurrent-owner", "professional", "owner-token");
    const fresh = await PersonalKnowledgeModelService.getDomainData("concurrent-owner", "professional", "owner-token", undefined, true);
    expect(fresh?.ciphertext).toBe("synthetic-current");
    expect(apiFetchMock).toHaveBeenCalledTimes(2);
    expect(apiFetchMock.mock.calls[1]![1].headers["Cache-Control"]).toBe("no-cache");
    finishOrdinary(new Response(JSON.stringify({ encrypted_blob: null }), { status: 200 }));
    await ordinary;
    expect(PersonalKnowledgeModelService.peekCachedDomainBlob("concurrent-owner", "professional")?.ciphertext)
      .toBe("synthetic-current");
  });

  it("an in-flight read cannot repopulate ciphertext after a PKM mutation", async () => {
    let finish!: (response: Response) => void;
    apiFetchMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const read = PersonalKnowledgeModelService.getDomainData("changed-owner", "professional", "owner-token");
    bumpPkmInvalidationEpoch("changed-owner");
    finish(new Response(JSON.stringify({ encrypted_blob: {
      ciphertext: "obsolete", iv: "synthetic", tag: "synthetic",
    } }), { status: 200 }));
    await read;
    expect(PersonalKnowledgeModelService.peekCachedDomainBlob("changed-owner", "professional")).toBeNull();
  });

  it.each([401, 403, 429, 503])("does not substitute cached metadata for current write authority on HTTP %s", async (status) => {
    const userId = "current-write-owner";
    const stale = { ...PersonalKnowledgeModelService.emptyMetadata(userId), totalAttributes: 1, lastUpdated: "2026-01-01T00:00:00Z" };
    CacheService.getInstance().set(CACHE_KEYS.PKM_METADATA(userId), stale, 60000);
    apiFetchMock.mockResolvedValue(new Response("unavailable", { status }));
    await expect(PersonalKnowledgeModelService.getMetadata(userId, false, "owner-token", { allowStaleFallback: false }))
      .rejects.toThrow(`HTTP ${status}`);
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    expect(CacheService.getInstance().peek(CACHE_KEYS.PKM_METADATA(userId))?.data).toEqual(stale);
  });

  it("falls back to stale metadata instead of caching an empty state on unauthorized responses", async () => {
    const userId = "user-1";
    const cache = CacheService.getInstance();
    const staleMetadata = {
      userId,
      domains: [
        {
          key: "financial",
          displayName: "Financial",
          icon: "wallet",
          color: "#123456",
          attributeCount: 12,
          summary: { readable_summary: "Portfolio imported" },
          availableScopes: ["attr.financial.*"],
          lastUpdated: "2026-04-14T12:00:00Z",
        },
      ],
      totalAttributes: 12,
      modelCompleteness: 20,
      modelVersion: 4,
      storedModelVersion: 4,
      effectiveModelVersion: 4,
      targetModelVersion: 4,
      upgradeStatus: "current",
      upgradableDomains: [],
      lastUpgradedAt: null,
      suggestedDomains: [],
      lastUpdated: "2026-04-14T12:00:00Z",
    };
    cache.set(CACHE_KEYS.PKM_METADATA(userId), staleMetadata, -1);

    apiFetchMock.mockResolvedValue(new Response("unauthorized", { status: 401 }));

    const result = await PersonalKnowledgeModelService.getMetadata(userId, false, "vault-owner-token");

    expect(result).toEqual(staleMetadata);
    expect(CacheService.getInstance().peek(CACHE_KEYS.PKM_METADATA(userId))?.data).toEqual(staleMetadata);
  });

  it("does not turn a cold temporary metadata failure into an empty PKM", async () => {
    apiFetchMock.mockResolvedValue(new Response("unavailable", { status: 503 }));

    await expect(
      PersonalKnowledgeModelService.getMetadata("user-1", false, "vault-owner-token"),
    ).rejects.toThrow("temporarily unavailable");

    expect(CacheService.getInstance().peek(CACHE_KEYS.PKM_METADATA("user-1"))).toBeNull();
  });

  it("does not trust a fresh empty metadata cache entry when a network fetch can return real domains", async () => {
    const userId = "user-1";
    const cache = CacheService.getInstance();
    cache.set(CACHE_KEYS.PKM_METADATA(userId), PersonalKnowledgeModelService.emptyMetadata(userId), 60_000);

    apiFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          user_id: userId,
          domains: [
            {
              domain_key: "financial",
              display_name: "Financial",
              icon_name: "wallet",
              color_hex: "#D4AF37",
              attribute_count: 19,
              summary: { item_count: 19 },
              available_scopes: ["attr.financial.*"],
              last_updated: "2026-04-15T10:00:00Z",
            },
          ],
          total_attributes: 19,
          model_completeness: 80,
          model_version: 4,
          target_model_version: 4,
          upgrade_status: "current",
          upgradable_domains: [],
          suggested_domains: [],
          last_updated: "2026-04-15T10:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const result = await PersonalKnowledgeModelService.getMetadata(userId, false, "vault-owner-token");

    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    expect(apiFetchMock).toHaveBeenCalledWith(
      `/api/pkm/metadata/${userId}`,
      expect.objectContaining({
        headers: expect.objectContaining({ "Cache-Control": "no-cache" }),
      }),
    );
    expect(result.domains).toHaveLength(1);
    expect(result.domains[0]?.key).toBe("financial");
    expect(result.totalAttributes).toBe(19);
  });

  it("reads encrypted user/domain blobs from cache on subsequent calls", async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/pkm/data/user-1")) {
        return new Response(
          JSON.stringify({
            ciphertext: "ciphertext-user",
            iv: "iv-user",
            tag: "tag-user",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/api/pkm/domain-data/user-1/financial")) {
        return new Response(
          JSON.stringify({
            encrypted_blob: {
              ciphertext: "ciphertext-domain",
              iv: "iv-domain",
              tag: "tag-domain",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const blobFirst = await PersonalKnowledgeModelService.getEncryptedData("user-1", "vault-owner-token");
    const blobSecond = await PersonalKnowledgeModelService.getEncryptedData("user-1", "vault-owner-token");
    expect(blobFirst?.ciphertext).toBe("ciphertext-user");
    expect(blobSecond?.ciphertext).toBe("ciphertext-user");

    const domainFirst = await PersonalKnowledgeModelService.getDomainData(
      "user-1",
      "financial",
      "vault-owner-token"
    );
    const domainSecond = await PersonalKnowledgeModelService.getDomainData(
      "user-1",
      "financial",
      "vault-owner-token"
    );
    expect(domainFirst?.ciphertext).toBe("ciphertext-domain");
    expect(domainSecond?.ciphertext).toBe("ciphertext-domain");

    expect(apiFetchMock).toHaveBeenCalledTimes(2);
  });

  it("short-caches missing domain data so empty PKM domains do not refetch immediately", async () => {
    apiFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          encrypted_blob: null,
          storage_mode: "domain",
          data_version: null,
          updated_at: null,
          manifest_revision: null,
          segment_ids: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const first = await PersonalKnowledgeModelService.getDomainData(
      "user-1",
      "ria",
      "vault-owner-token"
    );
    const second = await PersonalKnowledgeModelService.getDomainData(
      "user-1",
      "ria",
      "vault-owner-token"
    );

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    expect(
      CacheService.getInstance().peek(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB("user-1", "ria"))?.data
    ).toBeNull();
  });

  it("supports targeted segment reads for manifest-backed paths", async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/pkm/domain-data/user-1/health")) {
        return new Response(
          JSON.stringify({
            encrypted_blob: {
              ciphertext: "ciphertext-health",
              iv: "iv-health",
              tag: "tag-health",
              segments: {
                activities: {
                  ciphertext: "ciphertext-activities",
                  iv: "iv-activities",
                  tag: "tag-activities",
                },
              },
            },
            segment_ids: ["activities"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const manifest = {
      domain: "health",
      manifest_version: 1,
      summary_projection: {},
      top_level_scope_paths: ["activities"],
      externalizable_paths: ["activities.entities.mem_swim.summary"],
      paths: [
        {
          json_path: "activities",
          path_type: "object" as const,
          exposure_eligibility: true,
          segment_id: "activities",
        },
        {
          json_path: "activities.entities.mem_swim.summary",
          path_type: "leaf" as const,
          exposure_eligibility: true,
          segment_id: "activities",
        },
      ],
    };

    const segmentIds = PersonalKnowledgeModelService.resolveSegmentIdsForPaths({
      manifest,
      paths: ["activities.entities.mem_swim.summary"],
    });
    expect(segmentIds).toEqual(["activities"]);

    const domainBlob = await PersonalKnowledgeModelService.getDomainData(
      "user-1",
      "health",
      "vault-owner-token",
      segmentIds
    );

    expect(domainBlob?.segmentIds).toEqual(["activities"]);
    expect(apiFetchMock).toHaveBeenCalledWith(
      expect.stringContaining("segment_ids=activities"),
      expect.any(Object)
    );
  });

  it("caches domain manifests, including missing manifests, and supports forced refresh", async () => {
    apiFetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            domain: "financial",
            manifest_version: 3,
            summary_projection: {},
            top_level_scope_paths: ["portfolio"],
            externalizable_paths: [],
            paths: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            domain: "financial",
            manifest_version: 4,
            summary_projection: {},
            top_level_scope_paths: ["portfolio", "documents"],
            externalizable_paths: [],
            paths: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const first = await PersonalKnowledgeModelService.getDomainManifest(
      "user-1",
      "financial",
      "vault-owner-token"
    );
    const second = await PersonalKnowledgeModelService.getDomainManifest(
      "user-1",
      "financial",
      "vault-owner-token"
    );
    expect(first?.manifest_version).toBe(3);
    expect(second?.manifest_version).toBe(3);
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    CacheService.getInstance().invalidate(CACHE_KEYS.DOMAIN_MANIFEST("user-1", "financial"));
    const missing = await PersonalKnowledgeModelService.getDomainManifest(
      "user-1",
      "financial",
      "vault-owner-token"
    );
    expect(missing).toBeNull();
    expect(apiFetchMock).toHaveBeenCalledTimes(2);

    const cachedMissing = await PersonalKnowledgeModelService.getDomainManifest(
      "user-1",
      "financial",
      "vault-owner-token"
    );
    expect(cachedMissing).toBeNull();
    expect(apiFetchMock).toHaveBeenCalledTimes(2);

    const refreshed = await PersonalKnowledgeModelService.getDomainManifest(
      "user-1",
      "financial",
      "vault-owner-token",
      true
    );
    expect(refreshed?.manifest_version).toBe(4);
    expect(apiFetchMock).toHaveBeenCalledTimes(3);
  });

  it("writes returned manifests through cache after scope exposure updates", async () => {
    apiFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          manifest_version: 9,
          revoked_grant_count: 1,
          revoked_grant_ids: ["grant-1"],
          manifest: {
            domain: "financial",
            manifest_version: 9,
            summary_projection: {},
            top_level_scope_paths: ["portfolio"],
            externalizable_paths: [],
            paths: [],
            scope_registry: [
              {
                scope_handle: "financial.portfolio",
                scope_label: "Portfolio",
                segment_ids: ["portfolio"],
                exposure_enabled: false,
                summary_projection: {
                  top_level_scope_path: "portfolio",
                },
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const result = await PersonalKnowledgeModelService.updateScopeExposure({
      userId: "user-1",
      domain: "financial",
      vaultOwnerToken: "vault-owner-token",
      expectedManifestVersion: 8,
      changes: [
        {
          scopeHandle: "financial.portfolio",
          topLevelScopePath: "portfolio",
          exposureEnabled: false,
        },
      ],
    });

    expect(result.success).toBe(true);
    expect(result.manifestVersion).toBe(9);
    expect(
      CacheService.getInstance().get(CACHE_KEYS.DOMAIN_MANIFEST("user-1", "financial"))
    ).toEqual(result.manifest);
  });

  it("fences sharing dispatch and suppresses late cache publication without misreporting a committed result", async () => {
    let current = false;
    const beforeEffect = async () => { if (!current) throw new DOMException("Retired", "AbortError"); };
    const params = { userId: "user-1", domain: "financial", changes: [], beforeEffect, mayPublish: () => current };
    await expect(PersonalKnowledgeModelService.updateScopeExposure(params)).rejects.toMatchObject({ name: "AbortError" });
    expect(apiFetchMock).not.toHaveBeenCalled();
    let finish!: (response: Response) => void;
    apiFetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    current = true;
    const operation = PersonalKnowledgeModelService.updateScopeExposure(params);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(apiFetchMock.mock.calls[0]![1]).toMatchObject({ beforeDispatch: beforeEffect, isEffectCurrent: params.mayPublish });
    current = false;
    finish(new Response(JSON.stringify({ success: true, manifest: { domain: "financial" } }), { status: 200 }));
    await expect(operation).resolves.toMatchObject({ success: true });
    expect(CacheService.getInstance().get(CACHE_KEYS.DOMAIN_MANIFEST("user-1", "financial"))).toBeNull();
  });

  it("throws a typed conflict error for manifest version mismatches", async () => {
    apiFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          detail: {
            code: "PKM_MANIFEST_CONFLICT",
            message: "PKM manifest changed. Refresh and retry.",
            current_manifest_version: 12,
          },
        }),
        { status: 409, headers: { "Content-Type": "application/json" } }
      )
    );

    await expect(
      PersonalKnowledgeModelService.updateScopeExposure({
        userId: "user-1",
        domain: "financial",
        vaultOwnerToken: "vault-owner-token",
        expectedManifestVersion: 11,
        changes: [
          {
            scopeHandle: "financial.portfolio",
            topLevelScopePath: "portfolio",
            exposureEnabled: false,
          },
        ],
      })
    ).rejects.toMatchObject({
      name: "PkmScopeExposureError",
      status: 409,
      currentManifestVersion: 12,
    } satisfies Partial<PkmScopeExposureError>);
  });

  it("writes through and invalidates cache keys on PKM CRUD sync hooks", () => {
    const cache = CacheService.getInstance();
    const userId = "user-1";

    cache.set(CACHE_KEYS.PKM_METADATA(userId), {
      userId,
      domains: [],
      totalAttributes: 0,
      modelCompleteness: 0,
      suggestedDomains: [],
      lastUpdated: null,
    });

    CacheSyncService.onPkmDomainStored(userId, "financial", {
      portfolioData: {
        holdings: [{ symbol: "AAPL", name: "Apple", quantity: 10, price: 100, market_value: 1000 }],
      },
      encryptedBlob: {
        ciphertext: "cipher-blob",
        iv: "iv-blob",
        tag: "tag-blob",
      },
      domainSummary: {
        domain_key: "financial",
        holdings_count: 1,
      },
    });

    expect(cache.get(CACHE_KEYS.PORTFOLIO_DATA(userId))).toBeTruthy();
    expect(cache.get(CACHE_KEYS.PKM_BLOB(userId))).toBeNull();
    expect(cache.get(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "financial"))).toBeTruthy();
    expect(cache.get(CACHE_KEYS.PKM_METADATA(userId))).toBeTruthy();

    CacheSyncService.onPortfolioUpserted(
      userId,
      { holdings: [{ symbol: "MSFT", name: "Microsoft", quantity: 3, price: 10, market_value: 30 }] },
      { invalidateMetadata: false }
    );
    expect(cache.get(CACHE_KEYS.PKM_METADATA(userId))).toBeTruthy();

    CacheSyncService.onPkmDomainCleared(userId, "financial");
    expect(cache.get(CACHE_KEYS.PORTFOLIO_DATA(userId))).toBeNull();
    expect(cache.get(CACHE_KEYS.PKM_BLOB(userId))).toBeNull();
    expect(cache.get(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "financial"))).toBeNull();
    expect(cache.get(CACHE_KEYS.PKM_METADATA(userId))).toBeNull();
  });
});
