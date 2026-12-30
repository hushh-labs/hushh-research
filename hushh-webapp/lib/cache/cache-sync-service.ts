import { feedIdAtOrBefore } from "@/lib/cache/feed-read-watermark";
import { advanceMailKycDisplayVersion } from "@/lib/gmail/mail-kyc-display-version";
import type { PortfolioData } from "@/lib/cache/cache-context";
import {
  CacheService,
  displayCopyPrefix,
  CACHE_KEYS,
  CACHE_TTL,
} from "@/lib/services/cache-service";
import { DeviceResourceCacheService } from "@/lib/services/device-resource-cache-service";
import { SecureResourceCacheService } from "@/lib/services/secure-resource-cache-service";
import { MessagesDraftService } from "@/lib/services/messages-draft-service";
import { RiaOnboardingStatusLocalService } from "@/lib/services/ria-onboarding-status-local-service";
import { bumpRiaInvalidationEpoch } from "@/lib/cache/ria-invalidation-epoch";
import { bumpFeedInvalidationEpoch, bumpFeedPresentationRevision } from "@/lib/cache/feed-invalidation-epoch";
import { bumpPkmInvalidationEpoch } from "@/lib/cache/pkm-invalidation-epoch";
import { noteConsentMutated } from "@/lib/cache/consent-read-after-write";
import {
  dispatchLocalPkmDomainChanged,
  dispatchPkmDomainChanged,
  type PkmDomainChangeDetail,
} from "@/lib/pkm/pkm-domain-change-events";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { OneLocationMapPreferencesResource } from "@/lib/one-location/one-location-map-preferences-resource";
import {
  clearAllLocationWorkspaceMemory,
  clearLocationWorkspaceMemory,
} from "@/lib/one-location/location-workspace-memory";
import {
  discardAllLocationChatDirectories,
  discardLocationChatDirectory,
  invalidateLocationChatDirectory,
} from "@/lib/agent/location-chat-cache-store";
import {
  clearAllOneLocationControlRuntime,
  clearOneLocationControlRuntime,
  forgetOneLocationControlPreference,
} from "@/lib/one-location/location-control-state";
import type { PersonalKnowledgeModelMetadata } from "@/lib/services/personal-knowledge-model-service";
import type { FeedListResponse } from "@/lib/services/feed-service";
import { dispatchConnectionGraphChanged } from "@/lib/connections/connection-graph-events";
import { PersonProfileService } from "@/lib/services/person-profile-service";
import {
  dispatchOneLocationStateChanged,
  type OneLocationStateChangedDetail,
  type OneLocationStateDomain,
} from "@/lib/one-location/one-location-state-events";
import { dispatchAgentChatHistoryInvalidated } from "@/lib/agent/agent-chat-history-events";
import { advanceGoogleConnectionEpoch } from "@/lib/cache/google-connection-epoch";

type DomainSummaryPatch = Record<string, unknown>;

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}


function deriveAttributeCount(
  domainSummary: DomainSummaryPatch | undefined,
  portfolioData: PortfolioData | undefined,
): number {
  const candidates = [
    domainSummary?.attribute_count,
    domainSummary?.holdings_count,
    domainSummary?.item_count,
  ];
  for (const candidate of candidates) {
    const parsed = toNumber(candidate);
    if (parsed !== null && parsed >= 0) {
      return parsed;
    }
  }

  const holdings =
    (Array.isArray(portfolioData?.holdings) && portfolioData?.holdings) || [];
  return holdings.length;
}

function sanitizeDomainSummary(
  summary: DomainSummaryPatch,
): Record<string, unknown> {
  const blocked = new Set([
    "holdings",
    "vault_key",
    "password",
    "risk_profile",
    "risk_bucket",
    "risk_score",
    "recent_decisions",
    "analysis_recent_decisions",
    "analysis_decisions",
    "decisions",
    "portfolio_total_value",
    "total_value",
  ]);
  const sanitized: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(summary)) {
    const normalized = key.toLowerCase();
    if (blocked.has(normalized)) continue;
    if (
      [
        "attribute_count",
        "holdings_count",
        "item_count",
        "path_count",
        "externalizable_path_count",
        "manifest_version",
        "top_level_scope_count",
        "domain_contract_version",
        "readable_summary_version",
      ].includes(normalized)
    ) {
      const parsed = toNumber(value);
      if (parsed !== null) {
        sanitized[normalized] = parsed;
      }
      continue;
    }
    if (
      typeof value === "boolean" &&
      (normalized.startsWith("has_") ||
        normalized.endsWith("_enabled") ||
        normalized.endsWith("_available"))
    ) {
      sanitized[normalized] = value;
      continue;
    }
    if (
      typeof value === "string" &&
      [
        "last_structured_at",
        "last_content_at",
        "storage_mode",
        "upgraded_at",
        "readable_summary",
        "readable_updated_at",
        "readable_source_label",
        "readable_event_summary",
      ].includes(normalized)
    ) {
      sanitized[normalized] = value;
      continue;
    }
    if (normalized === "readable_highlights" && Array.isArray(value)) {
      sanitized[normalized] = value
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter(Boolean)
        .slice(0, 5);
    }
  }

  return sanitized;
}

function isFullFinancialDomain(
  value: unknown,
): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const domain = value as Record<string, unknown>;
  return Boolean(
    domain.portfolio ||
    domain.documents ||
    domain.sources ||
    domain.schema_version ||
    domain.domain_intent,
  );
}

function patchMetadataDomain(
  cachedMetadata: PersonalKnowledgeModelMetadata,
  userId: string,
  domain: string,
  options?: {
    domainSummary?: DomainSummaryPatch;
    portfolioData?: PortfolioData;
    metadataTimestamp?: string;
  },
): PersonalKnowledgeModelMetadata {
  const sanitizedSummary = sanitizeDomainSummary(options?.domainSummary ?? {});
  const metadataTimestamp =
    options?.metadataTimestamp ??
    (typeof sanitizedSummary.last_updated === "string"
      ? sanitizedSummary.last_updated
      : new Date().toISOString());

  const existing = cachedMetadata.domains.find((entry) => entry.key === domain);
  const patchedDomain = {
    key: domain,
    displayName:
      (typeof options?.domainSummary?.display_name === "string"
        ? options.domainSummary.display_name
        : typeof options?.domainSummary?.displayName === "string"
          ? options.domainSummary.displayName
          : existing?.displayName) || domain,
    icon:
      (typeof options?.domainSummary?.icon === "string"
        ? options.domainSummary.icon
        : existing?.icon) || "database",
    color:
      (typeof options?.domainSummary?.color === "string"
        ? options.domainSummary.color
        : existing?.color) || "var(--brand-500)",
    attributeCount: deriveAttributeCount(
      options?.domainSummary,
      options?.portfolioData,
    ),
    summary: sanitizedSummary,
    availableScopes: existing?.availableScopes ?? [],
    lastUpdated: metadataTimestamp,
    readableSummary:
      (typeof options?.domainSummary?.readable_summary === "string"
        ? options.domainSummary.readable_summary
        : typeof options?.domainSummary?.readableSummary === "string"
          ? options.domainSummary.readableSummary
          : existing?.readableSummary) || null,
    readableHighlights:
      (Array.isArray(options?.domainSummary?.readable_highlights)
        ? options?.domainSummary?.readable_highlights
        : Array.isArray(options?.domainSummary?.readableHighlights)
          ? options?.domainSummary?.readableHighlights
          : existing?.readableHighlights) || [],
    readableUpdatedAt:
      (typeof options?.domainSummary?.readable_updated_at === "string"
        ? options.domainSummary.readable_updated_at
        : typeof options?.domainSummary?.readableUpdatedAt === "string"
          ? options.domainSummary.readableUpdatedAt
          : existing?.readableUpdatedAt) || metadataTimestamp,
    readableSourceLabel:
      (typeof options?.domainSummary?.readable_source_label === "string"
        ? options.domainSummary.readable_source_label
        : typeof options?.domainSummary?.readableSourceLabel === "string"
          ? options.domainSummary.readableSourceLabel
          : existing?.readableSourceLabel) || null,
    domainContractVersion:
      Number(
        options?.domainSummary?.domain_contract_version ??
          options?.domainSummary?.domainContractVersion ??
          existing?.domainContractVersion ??
          1,
      ) || 1,
    readableSummaryVersion:
      Number(
        options?.domainSummary?.readable_summary_version ??
          options?.domainSummary?.readableSummaryVersion ??
          existing?.readableSummaryVersion ??
          0,
      ) || 0,
    upgradedAt:
      (typeof options?.domainSummary?.upgraded_at === "string"
        ? options.domainSummary.upgraded_at
        : typeof options?.domainSummary?.upgradedAt === "string"
          ? options.domainSummary.upgradedAt
          : existing?.upgradedAt) || metadataTimestamp,
  };

  const domains = [...cachedMetadata.domains];
  const existingIndex = domains.findIndex((entry) => entry.key === domain);
  if (existingIndex >= 0) {
    domains[existingIndex] = patchedDomain;
  } else {
    domains.push(patchedDomain);
  }

  const totalAttributes = domains.reduce((sum, current) => {
    return (
      sum +
      (Number.isFinite(current.attributeCount) ? current.attributeCount : 0)
    );
  }, 0);

  return {
    ...cachedMetadata,
    userId,
    domains,
    totalAttributes,
    modelVersion: cachedMetadata.modelVersion,
    targetModelVersion: cachedMetadata.targetModelVersion,
    upgradeStatus: cachedMetadata.upgradeStatus,
    upgradableDomains: cachedMetadata.upgradableDomains,
    lastUpgradedAt: cachedMetadata.lastUpgradedAt,
    lastUpdated: metadataTimestamp,
  };
}

/**
 * Deterministic cache mutation coordinator for all DB-backed CRUD paths.
 * Services/components should call this instead of ad-hoc invalidation logic.
 */
export class CacheSyncService {
  private static invalidateKaiFinancialResource(
    userId: string,
    options?: { includeDevice?: boolean },
  ): void {
    const cache = CacheService.getInstance();
    cache.invalidate(CACHE_KEYS.KAI_FINANCIAL_RESOURCE(userId));
    void import("@/lib/finance/finance-financial-resource")
      .then(({ KaiFinancialResourceService }) => {
        KaiFinancialResourceService.invalidate(userId, {
          includeDevice: options?.includeDevice === true,
        });
      })
      .catch(() => undefined);
    void import("@/lib/pkm/pkm-domain-resource")
      .then(({ PkmDomainResourceService }) => {
        PkmDomainResourceService.invalidateDomain(userId, "financial", {
          includeDevice: options?.includeDevice === true,
        });
      })
      .catch(() => undefined);
  }

  private static onKaiMarketContextChanged(userId: string): void {
    const cache = CacheService.getInstance();
    cache.invalidatePattern(`kai_market_home_${userId}_`);
    cache.invalidatePattern(`kai_dashboard_profile_picks_${userId}_`);
    void import("@/lib/finance/finance-market-home-resource")
      .then(({ KaiMarketHomeResourceService }) => {
        KaiMarketHomeResourceService.invalidateUser(userId);
      })
      .catch(() => undefined);
    void import("@/lib/finance/finance-market-news-resource")
      .then(({ KaiMarketNewsResourceService }) => {
        KaiMarketNewsResourceService.invalidateUser(userId);
      })
      .catch(() => undefined);
    void import("@/lib/services/unlock-warm-orchestrator")
      .then(({ UnlockWarmOrchestrator }) => {
        UnlockWarmOrchestrator.invalidateForUser(userId);
      })
      .catch(() => undefined);
  }

  static onPkmDomainStored(
    userId: string,
    domain: string,
    options?: {
      portfolioData?: PortfolioData;
      domainData?: Record<string, unknown>;
      encryptedBlob?: {
        ciphertext: string;
        iv: string;
        tag: string;
        algorithm?: string;
        dataVersion?: number;
        updatedAt?: string;
      };
      domainSummary?: DomainSummaryPatch;
      metadataTimestamp?: string;
      writeThroughMetadata?: boolean;
      eventDataVersion?: number;
      emitEvent?: boolean;
      eventId?: string;
    },
  ): void {
    const emitDomainStoredEvent = () => {
      if (typeof window === "undefined" || options?.emitEvent === false) return;
      const detail = {
        userId,
        domain,
        dataVersion:
          options?.encryptedBlob?.dataVersion ??
          options?.eventDataVersion ??
          null,
        updatedAt:
          options?.encryptedBlob?.updatedAt ??
          options?.metadataTimestamp ??
          null,
      };
      window.dispatchEvent(new CustomEvent("pkm-domain-stored", { detail }));
      dispatchPkmDomainChanged({
        ...detail,
        operation: "stored",
        ...(options?.eventId ? { eventId: options.eventId } : null),
      });
    };
    bumpPkmInvalidationEpoch(userId, domain);
    const cache = CacheService.getInstance();
    const writeThroughMetadata = options?.writeThroughMetadata !== false;
    cache.invalidate(CACHE_KEYS.PKM_DECRYPTED_BLOB(userId));
    cache.invalidate(CACHE_KEYS.DOMAIN_MANIFEST(userId, domain));
    void SecureResourceCacheService.invalidateResourcePrefix(
      userId,
      "answer_scope_projection:v2:",
    ).catch(() => undefined);

    if (domain === "financial") {
      if (options?.portfolioData) {
        cache.set(
          CACHE_KEYS.PORTFOLIO_DATA(userId),
          options.portfolioData,
          CACHE_TTL.SESSION,
        );
      }
      if (options?.domainData) {
        cache.set(
          CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
          options.domainData,
          CACHE_TTL.SESSION,
        );
      } else if (options?.portfolioData) {
        cache.set(
          CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
          options.portfolioData,
          CACHE_TTL.SESSION,
        );
      }
      this.invalidateKaiFinancialResource(userId, {
        includeDevice: Boolean(options?.encryptedBlob),
      });
      this.onKaiMarketContextChanged(userId);
      // IMPORTANT: Preserve existing financial portfolio cache on profile-only
      // writes (e.g. onboarding/nav-tour sync). Invalidating here causes
      // transient "import portfolio" gating despite a successful save.
    } else {
      cache.invalidate(CACHE_KEYS.DOMAIN_DATA(userId, domain));
      if (domain === "one_todos") {
        cache.invalidate(CACHE_KEYS.GOALS_ACTION_COUNT(userId));
      }
    }
    cache.invalidate(`pkm_domain_resource_${userId}_available_scopes`);
    // Synchronously evict in-memory PkmDomainResource entries BEFORE emitting
    // domain-stored events so listeners (e.g. usePortfolioReview) never peek
    // stale pre-save preferences while the async dynamic import resolves.
    cache.invalidatePattern(`pkm_domain_resource_${userId}_${domain}_`);
    void import("@/lib/pkm/pkm-domain-resource")
      .then(({ PkmDomainResourceService }) => {
        PkmDomainResourceService.invalidateDomain(userId, domain, {
          includeDevice: Boolean(options?.encryptedBlob),
        });
      })
      .catch(() => undefined);

    if (options?.encryptedBlob) {
      cache.set(
        CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, domain),
        options.encryptedBlob,
        CACHE_TTL.SESSION,
      );
      cache.invalidate(CACHE_KEYS.PKM_BLOB(userId));
    } else {
      cache.invalidate(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, domain));
      cache.invalidate(CACHE_KEYS.PKM_BLOB(userId));
    }

    if (!writeThroughMetadata) {
      emitDomainStoredEvent();
      return;
    }

    const cachedMetadata = cache.get<PersonalKnowledgeModelMetadata>(
      CACHE_KEYS.PKM_METADATA(userId),
    );
    if (!cachedMetadata || !options?.domainSummary) {
      cache.invalidate(CACHE_KEYS.PKM_METADATA(userId));
      emitDomainStoredEvent();
      return;
    }

    const patched = patchMetadataDomain(cachedMetadata, userId, domain, {
      domainSummary: options.domainSummary,
      portfolioData: options.portfolioData,
      metadataTimestamp: options.metadataTimestamp,
    });
    cache.set(CACHE_KEYS.PKM_METADATA(userId), patched, CACHE_TTL.MEDIUM);
    emitDomainStoredEvent();
  }

  static onPkmDomainCleared(
    userId: string,
    domain: string,
    options?: { emitEvent?: boolean; eventId?: string },
  ): void {
    const cache = CacheService.getInstance();
    cache.invalidate(`pkm_domain_resource_${userId}_available_scopes`);
    cache.invalidate(CACHE_KEYS.DOMAIN_MANIFEST(userId, domain));
    cache.invalidate(CACHE_KEYS.DOMAIN_DATA(userId, domain));
    cache.invalidate(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, domain));
    cache.invalidate(CACHE_KEYS.PKM_BLOB(userId));
    cache.invalidate(CACHE_KEYS.PKM_DECRYPTED_BLOB(userId));
    cache.invalidate(CACHE_KEYS.PKM_METADATA(userId));
    void SecureResourceCacheService.invalidateResourcePrefix(
      userId,
      "answer_scope_projection:v2:",
    ).catch(() => undefined);
    void import("@/lib/pkm/pkm-domain-resource")
      .then(({ PkmDomainResourceService }) => {
        PkmDomainResourceService.invalidateDomain(userId, domain, {
          includeDevice: true,
        });
      })
      .catch(() => undefined);
    if (domain === "financial") {
      cache.invalidate(CACHE_KEYS.PORTFOLIO_DATA(userId));
      this.invalidateKaiFinancialResource(userId);
    } else if (domain === "one_todos") {
      cache.invalidate(CACHE_KEYS.GOALS_ACTION_COUNT(userId));
    }
    bumpPkmInvalidationEpoch(userId, domain);
    if (options?.emitEvent !== false) {
      dispatchPkmDomainChanged({
        userId,
        domain,
        dataVersion: null,
        updatedAt: null,
        operation: "cleared",
        ...(options?.eventId ? { eventId: options.eventId } : null),
      });
    }
  }

  /** Apply a peer-tab doorbell without rebroadcasting it back to the channel. */
  static onRemotePkmDomainChanged(detail: PkmDomainChangeDetail): void {
    if (detail.operation === "cleared") {
      this.onPkmDomainCleared(detail.userId, detail.domain, {
        emitEvent: false,
      });
    } else if (detail.operation === "restored") {
      this.onPkmDomainRestored(detail.userId, detail.domain, {
        emitEvent: false,
      });
    } else {
      this.onPkmDomainStored(detail.userId, detail.domain, {
        eventDataVersion: detail.dataVersion ?? undefined,
        metadataTimestamp: detail.updatedAt ?? undefined,
        writeThroughMetadata: false,
        emitEvent: false,
      });
    }
    // Window-only consumers in this tab still need the peer transition. Do not
    // rebroadcast it, otherwise tabs can echo the same doorbell indefinitely.
    dispatchLocalPkmDomainChanged(detail);
  }

  static onPkmDomainRestored(
    userId: string,
    domain: string,
    options?: { emitEvent?: boolean },
  ): void {
    const cache = CacheService.getInstance();
    cache.invalidateMany([
      CACHE_KEYS.DOMAIN_MANIFEST(userId, domain),
      CACHE_KEYS.DOMAIN_DATA(userId, domain),
      CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, domain),
      CACHE_KEYS.PKM_BLOB(userId),
      CACHE_KEYS.PKM_DECRYPTED_BLOB(userId),
      CACHE_KEYS.PKM_METADATA(userId),
      CACHE_KEYS.PKM_UPGRADE_STATUS(userId),
    ]);
    cache.invalidatePattern(`pkm_domain_resource_${userId}_${domain}_`);
    cache.invalidatePattern(`consent_export_${userId}_`);
    void SecureResourceCacheService.invalidateResourcePrefix(
      userId,
      "answer_scope_projection:v2:",
    ).catch(() => undefined);
    void import("@/lib/pkm/pkm-domain-resource")
      .then(({ PkmDomainResourceService }) => {
        PkmDomainResourceService.invalidateDomain(userId, domain, {
          includeDevice: true,
        });
      })
      .catch(() => undefined);
    if (domain === "financial") {
      cache.invalidate(CACHE_KEYS.PORTFOLIO_DATA(userId));
      cache.invalidate(CACHE_KEYS.ANALYSIS_HISTORY(userId));
      this.invalidateKaiFinancialResource(userId, { includeDevice: true });
      this.onKaiMarketContextChanged(userId);
    } else if (domain === "one_todos") {
      cache.invalidate(CACHE_KEYS.GOALS_ACTION_COUNT(userId));
    }
    bumpPkmInvalidationEpoch(userId, domain);
    if (options?.emitEvent !== false) {
      dispatchPkmDomainChanged({
        userId,
        domain,
        dataVersion: null,
        updatedAt: null,
        operation: "restored",
      });
    }
  }

  static onPortfolioUpserted(
    userId: string,
    portfolioData: PortfolioData,
    options?: {
      invalidateMetadata?: boolean;
    },
  ): void {
    const cache = CacheService.getInstance();
    cache.set(
      CACHE_KEYS.PORTFOLIO_DATA(userId),
      portfolioData,
      CACHE_TTL.SESSION,
    );
    const existingFinancialDomain = cache.get<Record<string, unknown>>(
      CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
    );
    if (!isFullFinancialDomain(existingFinancialDomain)) {
      cache.set(
        CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
        portfolioData,
        CACHE_TTL.SESSION,
      );
    }
    this.invalidateKaiFinancialResource(userId);
    this.onKaiMarketContextChanged(userId);
    if (options?.invalidateMetadata !== false) {
      cache.invalidate(CACHE_KEYS.PKM_METADATA(userId));
    }
  }

  static onPlaidSourceProjected(userId: string): void {
    // The device copy holds the same projection and would reopen stale.
    this.invalidateKaiFinancialResource(userId, { includeDevice: true });
    this.onKaiMarketContextChanged(userId);
  }

  static onTrustedDevicesMutated(userId: string): void {
    CacheService.getInstance().invalidate(CACHE_KEYS.TRUSTED_DEVICES(userId));
  }

  static onGoogleConnectionMutated(userId: string): void {
    advanceGoogleConnectionEpoch(userId);
    CacheService.getInstance().invalidatePattern(`google_connection_${userId}_`);
  }

  static onVaultStateChanged(
    userId: string,
    options?: {
      hasVault?: boolean;
    },
  ): void {
    const cache = CacheService.getInstance();
    this.onGoogleConnectionMutated(userId);
    // This invalidates any in-flight Location load before it can republish a
    // server snapshot after the vault security boundary changes.
    OneLocationStateResource.discard(userId);
    OneLocationMapPreferencesResource.discard(userId);
    clearLocationWorkspaceMemory(userId);
    discardLocationChatDirectory(userId);
    clearOneLocationControlRuntime(userId);
    if (typeof options?.hasVault === "boolean") {
      cache.set(
        CACHE_KEYS.VAULT_CHECK(userId),
        options.hasVault,
        CACHE_TTL.SESSION,
      );
    } else {
      cache.invalidate(CACHE_KEYS.VAULT_CHECK(userId));
    }
    cache.invalidate(CACHE_KEYS.VAULT_STATUS(userId));
    void import("@/lib/services/connected-systems-resource-service")
      .then(({ ConnectedSystemsResourceService }) => {
        ConnectedSystemsResourceService.clearProtected(userId);
      })
      .catch(() => undefined);
    if (options?.hasVault === false) {
      this.invalidateKaiFinancialResource(userId);
    }
  }

  static onVaultRekeyed(userId: string): void {
    const cache = CacheService.getInstance();
    cache.invalidateMany([
      CACHE_KEYS.VAULT_CHECK(userId),
      CACHE_KEYS.VAULT_STATUS(userId),
      CACHE_KEYS.PKM_METADATA(userId),
      CACHE_KEYS.PKM_BLOB(userId),
      CACHE_KEYS.PKM_DECRYPTED_BLOB(userId),
      CACHE_KEYS.PKM_UPGRADE_STATUS(userId),
      CACHE_KEYS.PORTFOLIO_DATA(userId),
      CACHE_KEYS.ANALYSIS_HISTORY(userId),
      CACHE_KEYS.KAI_FINANCIAL_RESOURCE(userId),
    ]);
    cache.invalidatePattern(`domain_manifest_${userId}_`);
    cache.invalidatePattern(`domain_data_${userId}_`);
    cache.invalidatePattern(`domain_blob_${userId}_`);
    cache.invalidatePattern(`pkm_domain_resource_${userId}_`);
    cache.invalidatePattern(`stock_context_${userId}_`);
    void SecureResourceCacheService.invalidateResourcePrefix(
      userId,
      "answer_scope_projection:v2:",
    ).catch(() => undefined);
    void import("@/lib/pkm/pkm-domain-resource")
      .then(({ PkmDomainResourceService }) => {
        if (typeof PkmDomainResourceService.invalidateAllForUser === "function") {
          PkmDomainResourceService.invalidateAllForUser(userId, {
            includeDevice: true,
            includeBackingCaches: true,
          });
        }
      })
      .catch(() => undefined);
    this.invalidateKaiFinancialResource(userId);
    this.onKaiMarketContextChanged(userId);
  }

  static availableScopesCacheKey(userId: string): string {
    return `pkm_domain_resource_${userId}_available_scopes`;
  }

  /** Retire this owner's pending reads before eviction notifies cache observers. */
  static invalidateScopeDiscovery(userId: string): void {
    noteConsentMutated(userId);
    CacheService.getInstance().invalidate(this.availableScopesCacheKey(userId));
  }

  static onConsentMutated(userId: string, publishManifest?: () => void): void {
    const cache = CacheService.getInstance();
    // Consent Center also uses this generation to revalidate the proxy's hot copy.
    this.invalidateScopeDiscovery(userId);
    publishManifest?.();
    this.onFeedChanged(userId);
    // Consent changes alter which lifecycle cards and safe descriptors are
    // authoritative. The Chat-history owner clears its own snapshot without
    // making this cache owner import native-capacitor modules.
    dispatchAgentChatHistoryInvalidated(userId);
    cache.invalidate(CACHE_KEYS.ACTIVE_CONSENTS(userId));
    cache.invalidate(CACHE_KEYS.PENDING_CONSENTS(userId));
    cache.invalidate(CACHE_KEYS.CONSENT_AUDIT_LOG(userId));
    cache.invalidate(CACHE_KEYS.CONSENT_CENTER(userId, "all"));
    cache.invalidate(CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "one:consents"));
    cache.invalidate(CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "investor"));
    cache.invalidate(CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "ria"));
    cache.invalidatePattern(`consent_center_${userId}_`);
    cache.invalidatePattern(`consent_center_summary_${userId}_`);
    cache.invalidatePattern(`consent_center_preview_${userId}_`);
    cache.invalidate(CACHE_KEYS.RIA_HOME(userId));
    cache.invalidate(CACHE_KEYS.RIA_ROSTER_SUMMARY(userId));
    cache.invalidatePattern(`consent_center_list_${userId}_`);
    cache.invalidatePattern(displayCopyPrefix(userId) + "adviser-client");
    cache.invalidatePattern(`ria_clients_${userId}_`);
    cache.invalidatePattern(`ria_client_detail_${userId}_`);
    cache.invalidatePattern(`ria_workspace_${userId}_`);
    cache.invalidate(CACHE_KEYS.VAULT_STATUS(userId));
    this.onKaiMarketContextChanged(userId);
  }

  /**
   * Optimistically settle Feed read state while the authoritative watermark is
   * posted. This is the sole cache owner for that mutation: components never
   * patch or invalidate Feed keys directly.
   */
  static onFeedReadStarted(userId: string, upToId: string): void {
    if (!userId || !upToId) return;
    bumpFeedInvalidationEpoch(userId);
    const cache = CacheService.getInstance();
    const listKey = CACHE_KEYS.FEED_LIST(userId);
    const snapshot = cache.peek<FeedListResponse>(listKey);
    let remainingUnread = 0;

    if (snapshot) {
      const items = snapshot.data.items.map((item) => {
        if (!item.read && feedIdAtOrBefore(item.id, upToId)) {
          return { ...item, read: true };
        }
        if (!item.read) remainingUnread += 1;
        return item;
      });
      cache.set(
        listKey,
        {
          ...snapshot.data,
          items,
          unread_count: remainingUnread,
        },
        CACHE_TTL.SHORT,
      );
    }

    cache.set(
      CACHE_KEYS.FEED_UNREAD_COUNT(userId),
      remainingUnread,
      CACHE_TTL.SHORT,
    );
  }

  /** A successful watermark keeps the optimistic list and recounts rows that
   * may have arrived concurrently after that watermark. */
  static onFeedReadSettled(userId: string): void {
    if (!userId) return;
    bumpFeedInvalidationEpoch(userId);
    CacheService.getInstance().invalidate(CACHE_KEYS.FEED_UNREAD_COUNT(userId));
  }

  /** Restore both projections from authority after a failed read mutation. */
  static onFeedReadFailed(userId: string): void {
    if (!userId) return;
    bumpFeedInvalidationEpoch(userId);
    const cache = CacheService.getInstance();
    cache.invalidate(CACHE_KEYS.FEED_LIST(userId));
    cache.invalidate(CACHE_KEYS.FEED_UNREAD_COUNT(userId));
  }

  /** Circle/cross-device reads settle only a subset of Feed. Recount without
   * applying the global Feed watermark to unrelated unread activity. */
  static onFeedExternalReadChanged(userId: string): void {
    this.onFeedReadFailed(userId);
  }

  /** Server activity invalidates both projections and fences older in-flight reads. */
  static onFeedChanged(userId: string): void {
    this.onFeedReadFailed(userId);
  }

  /** Removed history must not return through saved pages or a later unmount. */
  static onFeedHistoryMutated(userId: string): void {
    if (!userId) return;
    bumpFeedPresentationRevision(userId);
    CacheService.getInstance().invalidate(CACHE_KEYS.FEED_PRESENTATION(userId));
    this.onFeedChanged(userId);
  }

  static onFeedConnectionRequestsChanged(userId: string): void {
    noteConsentMutated(userId);
    CacheService.getInstance().invalidate(CACHE_KEYS.CONNECTIONS_INCOMING(userId));
  }

  /**
   * One-to-One requests can add, revoke, or leave capabilities unchanged.
   * Keep every affected surface on the same invalidation contract rather than
   * letting each request UI guess which RIA/Market resources it owns.
   */
  static onConnectionCapabilityMutated(userId: string): void {
    this.onDirectMessagesMutated(userId);
    this.onConsentMutated(userId);
    // Accepting or declining a request also settles the incoming-request list,
    // which is a connections cache rather than a consent one and so survives
    // the cascade above. Left stale, the request the user just answered keeps
    // rendering as still-pending until its TTL lapses.
    CacheService.getInstance().invalidate(
      CACHE_KEYS.CONNECTIONS_INCOMING(userId),
    );
  }

  /**
   * A contact sync can mutate the connection graph and every viewer-relative
   * provenance projection in the same request. Invalidate both the generic
   * connection/consent tiers and One Location's combined state resource.
   */
  static onConnectionGraphMutated(
    userId: string,
    options?: { broadcast?: boolean; reason?: "mutation" | "reconcile" },
  ): void {
    if (!userId) return;
    CacheService.getInstance().invalidateMany([
      CACHE_KEYS.CONNECTIONS_FIRST_PAGE(userId, "all"),
      CACHE_KEYS.CONNECTIONS_FIRST_PAGE(userId, "ria"),
      CACHE_KEYS.CONNECT_DIRECTORY_FIRST_PAGE(userId, "all"),
      CACHE_KEYS.CONNECT_DIRECTORY_FIRST_PAGE(userId, "ria"),
    ]);
    PersonProfileService.invalidatePublicProfiles();
    this.onConnectionCapabilityMutated(userId);
    OneLocationStateResource.invalidate(userId);
    clearLocationWorkspaceMemory(userId);
    invalidateLocationChatDirectory(userId);
    dispatchConnectionGraphChanged(userId, options);
  }

  /**
   * Invalidate One Location once, then fan the mutation out to every tab.
   * Consumers decide which bounded projections (for example the SMS roster)
   * need an additional authoritative read from the supplied domains.
   */
  static onOneLocationStateMutated(
    userId: string,
    domains: OneLocationStateDomain[] = ["workspace"],
    context: {
      notificationType?: string;
      circleId?: string;
      memberUserId?: string;
      eventId?: string;
    } = {},
  ): void {
    if (!userId) return;
    if (domains.some((domain) => domain !== "map_preferences")) {
      OneLocationStateResource.invalidate(userId);
      invalidateLocationChatDirectory(userId);
    }
    if (domains.includes("map_preferences")) {
      if (context.eventId) {
        OneLocationMapPreferencesResource.invalidateFromEvent(
          userId,
          context.eventId,
        );
      } else {
        OneLocationMapPreferencesResource.invalidate(userId);
      }
    }
    dispatchOneLocationStateChanged(userId, domains, context);
  }

  /** Apply a peer-tab state doorbell without rebroadcasting it. */
  static onRemoteOneLocationStateChanged(
    detail: OneLocationStateChangedDetail,
  ): void {
    if (detail.domains.some((domain) => domain !== "map_preferences")) {
      OneLocationStateResource.invalidate(detail.userId);
    }
    if (detail.domains.includes("map_preferences")) {
      if (detail.eventId) {
        OneLocationMapPreferencesResource.invalidateFromEvent(
          detail.userId,
          detail.eventId,
        );
      } else {
        OneLocationMapPreferencesResource.invalidate(detail.userId);
      }
    }
  }

  /**
   * Clear the persistent RIA tiers (IndexedDB device cache + native Preferences
   * hint) alongside the in-memory invalidations. Required now that the RIA
   * onboarding status is cached with SESSION (30m) TTL — otherwise a persona
   * switch / marketplace toggle / RIA delete could keep serving a stale
   * `exists`/profile from a persistent tier for up to 30 minutes. Fire-and-forget
   * so callers stay synchronous.
   */
  private static invalidateRiaPersistentCaches(userId: string): void {
    if (!userId) return;
    // Bump the RIA invalidation epoch FIRST so any in-flight status/persona
    // fetch dispatched before this clear has its write-back dropped (prevents a
    // stale exists:true from repopulating the persistent tiers after a delete).
    bumpRiaInvalidationEpoch(userId);
    CacheService.getInstance().invalidatePattern(displayCopyPrefix(userId) + "adviser-");
    void DeviceResourceCacheService.invalidateResourcePrefix(
      userId,
      "ria:",
    ).catch(() => undefined);
    void RiaOnboardingStatusLocalService.clear(userId).catch(() => undefined);
  }

  static onPersonaStateChanged(
    userId: string,
    options?: {
      preservePersonaState?: boolean;
    },
  ): void {
    const cache = CacheService.getInstance();
    if (!options?.preservePersonaState) {
      cache.invalidate(CACHE_KEYS.PERSONA_STATE(userId));
    }
    cache.invalidate(CACHE_KEYS.RIA_ONBOARDING_STATUS(userId));
    cache.invalidate(CACHE_KEYS.CONSENT_CENTER(userId, "all"));
    cache.invalidate(CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "one:consents"));
    cache.invalidate(CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "investor"));
    cache.invalidate(CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "ria"));
    cache.invalidatePattern(`consent_center_${userId}_`);
    cache.invalidatePattern(`consent_center_summary_${userId}_`);
    cache.invalidatePattern(`consent_center_preview_${userId}_`);
    cache.invalidate(CACHE_KEYS.RIA_HOME(userId));
    cache.invalidate(CACHE_KEYS.RIA_ROSTER_SUMMARY(userId));
    cache.invalidatePattern(`consent_center_list_${userId}_`);
    cache.invalidatePattern(`ria_clients_${userId}_`);
    cache.invalidatePattern(`ria_client_detail_${userId}_`);
    cache.invalidatePattern(`ria_workspace_${userId}_`);
    this.invalidateRiaPersistentCaches(userId);
    this.onKaiMarketContextChanged(userId);
  }

  static onMarketplaceVisibilityChanged(userId: string): void {
    const cache = CacheService.getInstance();
    cache.invalidate(CACHE_KEYS.PERSONA_STATE(userId));
    cache.invalidate(CACHE_KEYS.RIA_ONBOARDING_STATUS(userId));
    cache.invalidate(CACHE_KEYS.RIA_HOME(userId));
    cache.invalidatePattern("marketplace_rias_");
    cache.invalidatePattern("marketplace_investors_");
    this.invalidateRiaPersistentCaches(userId);
  }

  /**
   * Use this for out-of-band changes (e.g. future cross-device sync events).
   * Local CRUD should prefer onAnalysisHistoryStored() write-through updates.
   */
  static onAnalysisHistoryMutated(
    userId: string,
    ticker?: string,
    options?: { preserveHistoryCache?: boolean },
  ): void {
    const cache = CacheService.getInstance();
    if (!options?.preserveHistoryCache) {
      cache.invalidate(CACHE_KEYS.ANALYSIS_HISTORY(userId));
    }
    cache.invalidate(CACHE_KEYS.PKM_BLOB(userId));
    cache.invalidate(CACHE_KEYS.PKM_DECRYPTED_BLOB(userId));
    cache.invalidate(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, "financial"));
    cache.invalidate(CACHE_KEYS.DOMAIN_DATA(userId, "financial"));
    cache.invalidate(CACHE_KEYS.PKM_METADATA(userId));
    this.invalidateKaiFinancialResource(userId);
    if (ticker) {
      cache.invalidate(CACHE_KEYS.STOCK_CONTEXT(userId, ticker.toUpperCase()));
    }
  }

  static getAnalysisHistorySnapshot(
    userId: string,
  ): Record<string, unknown[]> | null {
    const cache = CacheService.getInstance();
    return (
      cache.get<Record<string, unknown[]>>(
        CACHE_KEYS.ANALYSIS_HISTORY(userId),
      ) ?? null
    );
  }

  static onAnalysisHistoryStored(
    userId: string,
    historyMap: Record<string, unknown[]>,
    ticker?: string,
  ): void {
    const cache = CacheService.getInstance();
    cache.set(
      CACHE_KEYS.ANALYSIS_HISTORY(userId),
      historyMap,
      CACHE_TTL.SESSION,
    );
    // Local write-through path:
    // keep history cache warm and avoid broad invalidation/refetch churn.
    if (ticker) {
      cache.invalidate(CACHE_KEYS.STOCK_CONTEXT(userId, ticker.toUpperCase()));
    }
  }

  /** Mail display metadata never grants submission authority. */
  static onMailKycChanged(userId: string | null): void {
    if (userId) {
      advanceMailKycDisplayVersion(userId);
      CacheService.getInstance().invalidatePattern(`mail_kyc_display_${userId}_`);
    }
  }

  /** Message events invalidate inactive snapshots; the active view reconciles in place. */
  static onDirectMessagesMutated(userId: string): void {
    CacheService.getInstance().invalidateMany([
      CACHE_KEYS.DIRECT_MESSAGE_INBOX(userId),
      CACHE_KEYS.DIRECT_MESSAGE_THREADS(userId),
      CACHE_KEYS.DIRECT_MESSAGE_SESSION(userId),
    ]);
  }

  static onAuthSignedOut(userId?: string | null): void {
    if (userId) void MessagesDraftService.clearForUser(userId).catch(() => undefined);
    else MessagesDraftService.clearAll();
    bumpFeedInvalidationEpoch(userId);
    const cache = CacheService.getInstance();
    if (userId) {
      OneLocationStateResource.discard(userId);
      OneLocationMapPreferencesResource.discard(userId);
      clearLocationWorkspaceMemory(userId);
      discardLocationChatDirectory(userId);
      clearOneLocationControlRuntime(userId);
      cache.invalidateUser(userId);
      void import("@/lib/services/connected-systems-resource-service")
        .then(({ ConnectedSystemsResourceService }) =>
          ConnectedSystemsResourceService.purgeUser(userId),
        )
        .catch(() => undefined);
      void import("@/lib/agent/agent-chat-history-cache")
        .then(({ clearAgentChatHistoryCache }) =>
          clearAgentChatHistoryCache(userId, { includeDevice: true }),
        )
        .catch(() => undefined);
      void import("@/lib/files/files-cache")
        .then(({ clearFilesCache }) =>
          clearFilesCache(userId, { includeDevice: true }),
        )
        .catch(() => undefined);
      void import("@/lib/storage/encrypted-owner-ui-cache")
        .then(({ purgeEncryptedOwnerUiRecords }) =>
          purgeEncryptedOwnerUiRecords(userId),
        )
        .catch(() => undefined);
      return;
    }
    OneLocationStateResource.discardAll();
    OneLocationMapPreferencesResource.discardAll();
    clearAllLocationWorkspaceMemory();
    discardAllLocationChatDirectories();
    clearAllOneLocationControlRuntime();
    cache.clear();
    void import("@/lib/agent/agent-chat-history-cache")
      .then(({ clearAgentChatHistoryCache }) =>
        clearAgentChatHistoryCache(undefined, { includeDevice: true }),
      )
      .catch(() => undefined);
    void import("@/lib/files/files-cache")
      .then(({ clearFilesCache }) =>
        clearFilesCache(undefined, { includeDevice: true }),
      )
      .catch(() => undefined);
    void import("@/lib/storage/encrypted-owner-ui-cache")
      .then(({ purgeEncryptedOwnerUiRecords }) =>
        purgeEncryptedOwnerUiRecords(),
      )
      .catch(() => undefined);
  }

  static onAccountDeleted(userId?: string | null): void {
    this.onAuthSignedOut(userId ?? null);
    if (userId) forgetOneLocationControlPreference(userId);
  }
}
