"use client";

import { useMemo } from "react";

import type { PortfolioData } from "@/components/finance/types/portfolio";
import { logRequestAudit } from "@/lib/cache/request-audit-log";
import { useStaleResource } from "@/lib/cache/use-stale-resource";
import {
  getActiveStatementSnapshotId,
  getFinancialCompatibilityView,
  getStatementSnapshotOptions,
  getStoredActiveSource,
} from "@/lib/finance/brokerage/financial-sources";
import { resolveFinancePortfolio } from "@/lib/finance/brokerage/resolve-portfolio-source";
import { setMarketCurrencyRegion } from "@/lib/finance/market-currency-store";
import {
  clearRememberedPortfolioMarketRegion,
  isSampleOrDemoPortfolio,
  marketFromHoldings,
  readSelectedMarketRegion,
  storeRememberedPortfolioMarketRegion,
} from "@/lib/finance/market-region";
import { buildVaultPlaidStatus } from "@/lib/finance/plaid-vault/vault-sync";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import {
  hasPortfolioHoldings,
  resolveAvailableSources,
  resolvePortfolioFreshness,
  resolvePreferredPortfolioSource,
  type PlaidPortfolioStatusResponse,
  type PortfolioFreshness,
  type PortfolioSource,
  type StatementSnapshotOption,
} from "@/lib/finance/brokerage/portfolio-sources";
import { CacheService, CACHE_KEYS, CACHE_TTL } from "@/lib/services/cache-service";
import { SecureResourceCacheService } from "@/lib/services/secure-resource-cache-service";
import { currentPkmInvalidationEpoch } from "@/lib/cache/pkm-invalidation-epoch";

const SECURE_RESOURCE_KEY = "kai_financial_resource_v1";
const REQUEST_LABEL = "kai_financial_resource";
const DEVICE_TTL_MS = 24 * 60 * 60 * 1000;

const inflightNetworkLoads = new Map<string, Promise<KaiFinancialResource | null>>();
// Bumped by invalidate(); together with the PKM write epoch it marks a read
// that started before the latest change.
const invalidationGenerations = new Map<string, number>();

function readGeneration(userId: string): string {
  return `${currentPkmInvalidationEpoch(userId)}:${invalidationGenerations.get(userId) ?? 0}`;
}

interface KaiFinancialResourceRequest {
  userId: string;
  vaultOwnerToken?: string | null;
  vaultKey?: string | null;
  initialStatementPortfolio?: PortfolioData | null;
  skipEmptyFinancialProbe?: boolean;
}

interface KaiFinancialResourceAuditMeta {
  cacheTier: "memory" | "device" | "network";
  refreshedAt: string;
  source: "cache" | "secure_cache" | "network";
}

export interface KaiFinancialResource {
  userId: string;
  financialDomain: Record<string, unknown> | null;
  plaidStatus: PlaidPortfolioStatusResponse | null;
  statementPortfolio: PortfolioData | null;
  plaidPortfolio: PortfolioData | null;
  statementSnapshots: StatementSnapshotOption[];
  activeStatementSnapshotId: string | null;
  activeSource: PortfolioSource;
  availableSources: PortfolioSource[];
  activePortfolio: PortfolioData | null;
  freshness: PortfolioFreshness | null;
  hasFinancialData: boolean;
  holdingsCount: number;
  holdings: string[];
  audit: KaiFinancialResourceAuditMeta;
}

function logRequest(stage: string, detail: Record<string, unknown>): void {
  logRequestAudit(REQUEST_LABEL, stage, detail);
}

function toFinancialDomain(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickPreferredSource(params: {
  preferred: PortfolioSource | string | null | undefined;
  availableSources: PortfolioSource[];
}): PortfolioSource {
  const preferred = params.preferred;
  if (
    (preferred === "statement" || preferred === "plaid") &&
    params.availableSources.includes(preferred)
  ) {
    return preferred;
  }
  if (params.availableSources.includes("statement")) return "statement";
  if (params.availableSources.includes("plaid")) return "plaid";
  return "statement";
}

function extractHoldings(portfolio: PortfolioData | null | undefined): string[] {
  if (!Array.isArray(portfolio?.holdings)) {
    return [];
  }
  return portfolio.holdings
    .map((holding) => String(holding.symbol || "").trim().toUpperCase())
    .filter(Boolean);
}

function buildResource(params: {
  userId: string;
  financialDomain: Record<string, unknown> | null;
  plaidStatus: PlaidPortfolioStatusResponse | null;
  initialStatementPortfolio?: PortfolioData | null;
  cacheTier: KaiFinancialResourceAuditMeta["cacheTier"];
  source: KaiFinancialResourceAuditMeta["source"];
  requireSavedSelection?: boolean;
}): KaiFinancialResource {
  const compatibilityView = getFinancialCompatibilityView(params.financialDomain);
  const statementPortfolio =
    compatibilityView.statementPortfolio ??
    (params.initialStatementPortfolio && hasPortfolioHoldings(params.initialStatementPortfolio)
      ? params.initialStatementPortfolio
      : null);
  const statementSnapshots = getStatementSnapshotOptions(params.financialDomain);
  const activeStatementSnapshotId = getActiveStatementSnapshotId(params.financialDomain);
  const plaidPortfolio =
    compatibilityView.plaidPortfolio ??
    ((params.plaidStatus?.aggregate?.portfolio_data as PortfolioData | null | undefined) ?? null);
  const availableSources = resolveAvailableSources({
    statementPortfolio,
    plaidPortfolio,
  });
  const explicitStoredSource = getStoredActiveSource(params.financialDomain);
  const desiredSource = resolvePreferredPortfolioSource({
    storedActiveSource: explicitStoredSource,
    backendPreferredSource: params.plaidStatus?.source_preference,
    hasStatementPortfolio: hasPortfolioHoldings(statementPortfolio),
    hasPlaidPortfolio: hasPortfolioHoldings(plaidPortfolio),
  });
  // Respect the vault's explicit saved selection everywhere so a linked Plaid
  // account never flashes over an active saved statement during hydration.
  const selectedSource = params.requireSavedSelection ? explicitStoredSource : null;
  const activeSource = selectedSource ?? pickPreferredSource({ preferred: desiredSource, availableSources });
  let activePortfolio = activeSource === "plaid" ? plaidPortfolio : statementPortfolio;
  const isV7 = compatibilityView.storageContract === "v7";
  if (params.requireSavedSelection && activeSource === "statement" && params.financialDomain &&
      (activeStatementSnapshotId || isV7)) {
    const savedSnapshot = !activeStatementSnapshotId || statementSnapshots.some(({ id }) => id === activeStatementSnapshotId);
    activePortfolio = savedSnapshot ? resolveFinancePortfolio(params.financialDomain, {
      kind: "statement",
      snapshotId: activeStatementSnapshotId,
      ...(isV7 ? { representation: "current-v7" } : {}),
    }) : null;
  }
  const hasFinancialData =
    hasPortfolioHoldings(statementPortfolio) ||
    hasPortfolioHoldings(plaidPortfolio) ||
    statementSnapshots.length > 0;
  const holdings = extractHoldings(params.requireSavedSelection ? activePortfolio : activePortfolio ?? statementPortfolio ?? plaidPortfolio);

  return {
    userId: params.userId,
    financialDomain: params.financialDomain,
    plaidStatus: params.plaidStatus,
    statementPortfolio,
    plaidPortfolio,
    statementSnapshots,
    activeStatementSnapshotId,
    activeSource,
    availableSources,
    activePortfolio,
    freshness: resolvePortfolioFreshness(params.plaidStatus),
    hasFinancialData,
    holdingsCount: holdings.length,
    holdings,
    audit: {
      cacheTier: params.cacheTier,
      refreshedAt: new Date().toISOString(),
      source: params.source,
    },
  };
}

function primePortfolioCaches(resource: KaiFinancialResource): void {
  const cache = CacheService.getInstance();
  const preferredPortfolio = resource.activePortfolio ?? resource.statementPortfolio;
  if (preferredPortfolio) {
    cache.set(
      CACHE_KEYS.PORTFOLIO_DATA(resource.userId),
      preferredPortfolio,
      CACHE_TTL.SESSION
    );
  }
  if (resource.financialDomain) {
    cache.set(
      CACHE_KEYS.DOMAIN_DATA(resource.userId, "financial"),
      resource.financialDomain,
      CACHE_TTL.SESSION
    );
  }
  const isDemoPortfolio = isSampleOrDemoPortfolio(resource.activePortfolio);
  const detectedRegion = isDemoPortfolio
    ? null
    : marketFromHoldings(resource.activePortfolio?.holdings);
  if (detectedRegion) {
    storeRememberedPortfolioMarketRegion(resource.userId, detectedRegion);
    if (!readSelectedMarketRegion(resource.userId)) {
      setMarketCurrencyRegion(resource.userId, detectedRegion);
    }
  } else if (isDemoPortfolio || !resource.activePortfolio?.holdings?.length) {
    clearRememberedPortfolioMarketRegion(resource.userId);
  }
}

async function loadFinancialContext(
  params: KaiFinancialResourceRequest
): Promise<{
  fullBlob: Record<string, unknown>;
  financial: Record<string, unknown> | null;
  expectedDataVersion: number | undefined;
}> {
  const prepared = await PkmDomainResourceService.prepareDomainWriteContext({
    userId: params.userId,
    domain: "financial",
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken || undefined,
  });

  return {
    fullBlob: prepared.baseFullBlob,
    financial: toFinancialDomain(prepared.domainData),
    expectedDataVersion: prepared.expectedDataVersion,
  };
}

async function loadNetworkResource(
  params: KaiFinancialResourceRequest
): Promise<KaiFinancialResource | null> {
  // A write that lands while this read is in flight makes its result older
  // than what is stored; it is still returned, but must not overwrite caches.
  const startedAt = readGeneration(params.userId);
  // First-run statement import starts empty; everything else reads memory.
  const canUseSetupEmptyState =
    Boolean(params.skipEmptyFinancialProbe) &&
    !hasPortfolioHoldings(params.initialStatementPortfolio);
  const financialContext = canUseSetupEmptyState
    ? { financial: null }
    : await loadFinancialContext(params);

  // Plaid connections are sealed in the vault, so memory is the only source
  // of their status. Refresh on unlock is owned by UnlockWarmOrchestrator.
  const nextFinancial = financialContext.financial;
  const effectivePlaidStatus = buildVaultPlaidStatus(nextFinancial, params.userId);

  const resource = buildResource({
    userId: params.userId,
    financialDomain: nextFinancial,
    plaidStatus: effectivePlaidStatus,
    initialStatementPortfolio: params.initialStatementPortfolio,
    cacheTier: "network",
    source: "network",
  });

  if (readGeneration(params.userId) !== startedAt) {
    logRequest("stale_result_not_cached", { userId: params.userId });
    return resource;
  }
  const cache = CacheService.getInstance();
  cache.set(CACHE_KEYS.KAI_FINANCIAL_RESOURCE(params.userId), resource, CACHE_TTL.SESSION);
  primePortfolioCaches(resource);

  if (params.vaultKey) {
    await SecureResourceCacheService.write({
      userId: params.userId,
      resourceKey: SECURE_RESOURCE_KEY,
      value: resource,
      ttlMs: DEVICE_TTL_MS,
      vaultKey: params.vaultKey,
    });
  }

  return resource;
}

export class KaiFinancialResourceService {
  /** Resolve the active source from the exact saved domain the caller is reviewing. */
  static activeSavedSource(userId: string, financialDomain: Record<string, unknown>) {
    const resource = buildResource({
      userId,
      financialDomain,
      plaidStatus: buildVaultPlaidStatus(financialDomain, userId),
      cacheTier: "network",
      source: "network",
      requireSavedSelection: true,
    });
    if (!resource.activePortfolio) return null;
    const kind = resource.activeSource;
    return { kind, snapshotId: kind === "statement" ? resource.activeStatementSnapshotId : null };
  }

  /** A fresh, vault-fenced snapshot for a chat card or answer, with no cache publication. */
  static async readForAnswer(params: KaiFinancialResourceRequest, isCurrent: () => boolean) {
    if (!isCurrent()) return null;
    const generation = readGeneration(params.userId);
    const { financial } = await loadFinancialContext(params);
    if (!isCurrent() || generation !== readGeneration(params.userId)) return null;
    return {
      resource: buildResource({
        userId: params.userId,
        financialDomain: financial,
        plaidStatus: buildVaultPlaidStatus(financial, params.userId),
        cacheTier: "network",
        source: "network",
        requireSavedSelection: true,
      }),
      isCurrent: () => isCurrent() && generation === readGeneration(params.userId),
    };
  }

  static peek(userId: string) {
    return CacheService.getInstance().peek<KaiFinancialResource>(
      CACHE_KEYS.KAI_FINANCIAL_RESOURCE(userId)
    );
  }

  static primeFromFinancialDomain(params: {
    userId: string;
    financialDomain: Record<string, unknown> | null;
    initialStatementPortfolio?: PortfolioData | null;
    cacheTier?: KaiFinancialResourceAuditMeta["cacheTier"];
    source?: KaiFinancialResourceAuditMeta["source"];
  }): KaiFinancialResource | null {
    if (!params.financialDomain) {
      return null;
    }

    const resource = buildResource({
      userId: params.userId,
      financialDomain: params.financialDomain,
      plaidStatus: buildVaultPlaidStatus(params.financialDomain, params.userId),
      initialStatementPortfolio: params.initialStatementPortfolio,
      cacheTier: params.cacheTier ?? "memory",
      source: params.source ?? "cache",
    });
    CacheService.getInstance().set(
      CACHE_KEYS.KAI_FINANCIAL_RESOURCE(params.userId),
      resource,
      CACHE_TTL.SESSION
    );
    primePortfolioCaches(resource);
    return resource;
  }

  static async hydrateFromSecureCache(params: {
    userId: string;
    vaultKey?: string | null;
  }): Promise<KaiFinancialResource | null> {
    if (!params.vaultKey) {
      return null;
    }

    const resource = await SecureResourceCacheService.read<KaiFinancialResource>({
      userId: params.userId,
      resourceKey: SECURE_RESOURCE_KEY,
      vaultKey: params.vaultKey,
    });
    if (!resource) {
      logRequest("cache_miss", {
        tier: "device",
        userId: params.userId,
      });
      return null;
    }

    const normalizedDomain = toFinancialDomain(resource.financialDomain);
    const hydrated: KaiFinancialResource = normalizedDomain
      ? buildResource({
          userId: params.userId,
          financialDomain: normalizedDomain,
          plaidStatus:
            buildVaultPlaidStatus(normalizedDomain, params.userId) ?? resource.plaidStatus,
          initialStatementPortfolio: resource.statementPortfolio,
          cacheTier: "device",
          source: "secure_cache",
        })
      : {
          ...resource,
          audit: {
            cacheTier: "device",
            refreshedAt: new Date().toISOString(),
            source: "secure_cache",
          },
        };
    CacheService.getInstance().set(
      CACHE_KEYS.KAI_FINANCIAL_RESOURCE(params.userId),
      hydrated,
      CACHE_TTL.SESSION
    );
    primePortfolioCaches(hydrated);
    logRequest("cache_hit", {
      tier: "device",
      userId: params.userId,
    });
    return hydrated;
  }

  static async getStaleFirst(
    params: KaiFinancialResourceRequest & {
      forceRefresh?: boolean;
      backgroundRefresh?: boolean;
      awaitRefresh?: boolean;
    }
  ): Promise<KaiFinancialResource | null> {
    // The hook already paints a copy from the cache. Keep the refresh in its
    // load promise so an error reaches useStaleResource instead of escaping it.
    const fromCopy = (copy: KaiFinancialResource) => {
      if (params.backgroundRefresh === false) return copy;
      if (params.awaitRefresh) return this.refresh(params);
      void this.refresh(params);
      return copy;
    };
    const cache = CacheService.getInstance();
    const cacheKey = CACHE_KEYS.KAI_FINANCIAL_RESOURCE(params.userId);
    const memorySnapshot = cache.peek<KaiFinancialResource>(cacheKey);

    if (!params.forceRefresh && memorySnapshot?.isFresh) {
      logRequest("cache_hit", {
        tier: "memory",
        userId: params.userId,
      });
      return memorySnapshot.data;
    }

    if (!params.forceRefresh && memorySnapshot?.data) {
      logRequest("stale_hit", {
        tier: "memory",
        userId: params.userId,
      });
      return fromCopy(memorySnapshot.data);
    }

    logRequest("cache_miss", {
      tier: "memory",
      userId: params.userId,
    });

    if (!params.forceRefresh) {
      const secure = await this.hydrateFromSecureCache({
        userId: params.userId,
        vaultKey: params.vaultKey,
      });
      if (secure) {
        return fromCopy(secure);
      }

      const financialDomainSnapshot = await PkmDomainResourceService.getStaleFirst({
        userId: params.userId,
        domain: "financial",
        vaultKey: params.vaultKey,
        vaultOwnerToken: params.vaultOwnerToken,
        backgroundRefresh: false,
      }).catch(() => null);

      if (financialDomainSnapshot?.data) {
        const derivedFromDomain = this.primeFromFinancialDomain({
          userId: params.userId,
          financialDomain: financialDomainSnapshot.data,
          initialStatementPortfolio: params.initialStatementPortfolio,
          cacheTier:
            financialDomainSnapshot.audit.cacheTier === "device" ? "device" : "memory",
          source:
            financialDomainSnapshot.audit.source === "secure_cache"
              ? "secure_cache"
              : "cache",
        });
        if (derivedFromDomain) {
          logRequest(
            financialDomainSnapshot.audit.cacheTier === "device" ? "device_hit" : "cache_hit",
            {
              tier:
                financialDomainSnapshot.audit.cacheTier === "device" ? "pkm_domain_device" : "pkm_domain_memory",
              userId: params.userId,
            }
          );
          return fromCopy(derivedFromDomain);
        }
      }
    }

    return await this.refresh(params);
  }

  static async refresh(params: KaiFinancialResourceRequest): Promise<KaiFinancialResource | null> {
    const inflightKey = [
      params.userId,
      params.vaultOwnerToken ? "vault-owner" : "no-token",
      params.vaultKey ? "vault-key" : "no-key",
    ].join(":");
    const existing = inflightNetworkLoads.get(inflightKey);
    if (existing) {
      logRequest("inflight_dedupe_hit", {
        userId: params.userId,
      });
      return await existing;
    }

    logRequest("network_fetch", {
      userId: params.userId,
    });
    const request = loadNetworkResource(params).finally(() => {
      if (inflightNetworkLoads.get(inflightKey) === request) {
        inflightNetworkLoads.delete(inflightKey);
      }
    });
    inflightNetworkLoads.set(inflightKey, request);
    return await request;
  }

  static invalidate(userId: string, options?: { includeDevice?: boolean }): void {
    CacheService.getInstance().invalidate(CACHE_KEYS.KAI_FINANCIAL_RESOURCE(userId));
    invalidationGenerations.set(userId, (invalidationGenerations.get(userId) ?? 0) + 1);
    // A later refresh must read again rather than join a load that started
    // before the change.
    for (const key of inflightNetworkLoads.keys()) {
      if (key.startsWith(`${userId}:`)) inflightNetworkLoads.delete(key);
    }
    if (options?.includeDevice) {
      void SecureResourceCacheService.invalidateResource(userId, SECURE_RESOURCE_KEY);
    }
  }
}

export function useKaiFinancialResource(
  params: KaiFinancialResourceRequest & {
    enabled?: boolean;
    backgroundRefresh?: boolean;
  }
) {
  const cacheKey = useMemo(
    () =>
      params.userId
        ? CACHE_KEYS.KAI_FINANCIAL_RESOURCE(params.userId)
        : "kai_financial_resource_disabled",
    [params.userId]
  );
  const refreshKey = useMemo(
    () =>
      [
        params.userId || "no-user",
        params.vaultKey ? "vault-key" : "no-vault-key",
        params.vaultOwnerToken ? "vault-owner-token" : "no-vault-owner-token",
        params.backgroundRefresh === false ? "no-background-refresh" : "background-refresh",
        params.initialStatementPortfolio ? "has-initial-statement-snapshot" : "no-initial-statement-snapshot",
        params.skipEmptyFinancialProbe ? "skip-empty-financial-probe" : "probe-financial-domain",
      ].join(":"),
    [
      params.backgroundRefresh,
      params.initialStatementPortfolio,
      params.skipEmptyFinancialProbe,
      params.userId,
      params.vaultKey,
      params.vaultOwnerToken,
    ]
  );

  return useStaleResource<KaiFinancialResource | null>({
    cacheKey,
    enabled: Boolean(params.enabled ?? true) && Boolean(params.userId),
    resourceLabel: REQUEST_LABEL,
    refreshKey,
    load: (options) =>
      KaiFinancialResourceService.getStaleFirst({
        ...params,
        forceRefresh: options?.force,
        awaitRefresh: true,
      }),
  });
}
