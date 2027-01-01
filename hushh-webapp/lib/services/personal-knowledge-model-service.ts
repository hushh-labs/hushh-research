import { canonicalPkmSegmentId, pkmStorageSegmentId } from "@/lib/personal-knowledge-model/segmentation";
import { assertWalletSecurityCodeWrite, type WalletSecurityCodeChange } from "@/lib/wallet/card-security-code";
/**
 * Personal Knowledge Model service for PKM operations.
 *
 * Provides platform-aware methods for:
 * - Fetching PKM metadata
 * - Storing encrypted domain data blobs (BYOK)
 * - Scope validation
 *
 * Tri-Flow compliant: uses HushhPersonalKnowledgeModel on native and ApiService.apiFetch() on web.
 *
 * IMPORTANT: This service MUST NOT use direct fetch("/api/...") calls.
 * All web requests go through ApiService.apiFetch() for consistent auth handling.
 *
 * Caching: uses CacheService for in-memory caching with TTL to reduce API calls.
 */

import { parsePkmSharingImpact } from "@/lib/personal-knowledge-model/sharing-impact";
import { mergeWithSupersedeHistory } from "@/lib/pkm/pkm-supersede-merge";
import type { LocationPkmFinalizeAuthorizationV1 } from "@/lib/services/one-location-onboarding-run-client";
import { locationFinalizeWire } from "@/lib/one-location/pkm-finalize-authorization";
import { pkmClientVersionHeaders } from "@/lib/vault/write-protocol-version";
import {
  RESERVED_ENFORCEMENT_MODE,
  ReservedBranchWriteBlocked,
  evaluateReservedWrite,
  assertReservedBranchesUntouched,
} from "@/lib/pkm/reserved-branches";
import { Capacitor } from "@capacitor/core";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import { HushhPersonalKnowledgeModel } from "@/lib/capacitor";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { currentConsentInvalidationEpoch } from "@/lib/cache/consent-read-after-write";
import { currentPkmInvalidationEpoch } from "@/lib/cache/pkm-invalidation-epoch";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import {
  snapshotVaultSessionEpoch, isVaultSessionEpochCurrent,
  snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { logRequestAudit } from "@/lib/cache/request-audit-log";
import type { PortfolioData as CachedPortfolioData } from "@/lib/cache/cache-context";
import { AuthService } from "./auth-service";
import { ApiService } from "./api-service";
import { PkmStoreDomainError } from "./pkm-store-domain-error";
import { CacheService, CACHE_KEYS, CACHE_TTL } from "./cache-service";
import {
  bindPkmManifestStorageRouting,
  buildPersonalKnowledgeModelStructureArtifacts,
  type DomainManifest,
  type PathDescriptor,
  type PkmScopeRegistryEntry,
  type StructureDecision,
} from "@/lib/personal-knowledge-model/manifest";
import {
  CURRENT_PKM_CONTRACT_VERSION,
  CURRENT_PKM_MODEL_VERSION,
  CURRENT_READABLE_SUMMARY_VERSION,
  CURRENT_READABLE_PROJECTION_VERSION,
  currentDomainContractVersion,
} from "@/lib/personal-knowledge-model/upgrade-contracts";
import {
  buildConfirmedPkmMutationPlanV2,
  sha256Hex,
  type KycReplyAuthorizationV1,
  type PkmMutationPlanV2,
  type PkmUserConfirmation,
} from "@/lib/personal-knowledge-model/mutation-plan";
import {
  runRuntimeSecretCommitWithRetry,
} from "@/lib/personal-knowledge-model/runtime-secret-retry";

// ==================== Types ====================

export interface DomainSummary {
  key: string;
  displayName: string;
  icon: string;
  color: string;
  attributeCount: number;
  summary: Record<string, unknown>;
  availableScopes: string[];
  lastUpdated: string | null;
  readableSummary?: string | null;
  readableHighlights?: string[];
  readableUpdatedAt?: string | null;
  readableSourceLabel?: string | null;
  domainContractVersion?: number;
  readableSummaryVersion?: number;
  upgradedAt?: string | null;
}

export interface PkmUpgradeDomainState {
  domain: string;
  currentDomainContractVersion: number;
  targetDomainContractVersion: number;
  currentReadableSummaryVersion: number;
  targetReadableSummaryVersion: number;
  currentPkmContractVersion?: string | null;
  targetPkmContractVersion?: string | null;
  currentReadableProjectionVersion?: string | null;
  targetReadableProjectionVersion?: string | null;
  capabilitiesApplied?: string[];
  blockedReasons?: string[];
  upgradedAt: string | null;
  needsUpgrade: boolean;
  unsupportedFutureVersion?: boolean;
}

export interface PersonalKnowledgeModelMetadata {
  userId: string;
  domains: DomainSummary[];
  totalAttributes: number;
  modelCompleteness: number;
  modelVersion: number;
  storedModelVersion: number;
  effectiveModelVersion: number;
  targetModelVersion: number;
  currentPkmContractVersion?: string | null;
  targetPkmContractVersion?: string | null;
  currentReadableProjectionVersion?: string | null;
  targetReadableProjectionVersion?: string | null;
  upgradeStatus: string;
  upgradableDomains: PkmUpgradeDomainState[];
  unsupportedDomains?: PkmUpgradeDomainState[];
  lastUpgradedAt: string | null;
  suggestedDomains: string[];
  lastUpdated: string | null;
}

export interface EncryptedValue {
  ciphertext: string;
  iv: string;
  tag: string;
  algorithm?: string;
  segments?: Record<string, EncryptedValue>;
}

export interface EncryptedUserBlob extends EncryptedValue {
  dataVersion?: number;
  updatedAt?: string;
}

export interface EncryptedDomainBlob extends EncryptedValue {
  storageMode?: "domain" | "legacy_full_blob";
  dataVersion?: number;
  updatedAt?: string;
  manifestRevision?: number;
  segmentIds?: string[];
}

export interface DomainSnapshotV1 {
  schemaVersion: "pkm_domain_snapshot.v1";
  userId: string;
  domain: string;
  encryptedBlob: EncryptedDomainBlob;
  contentRevision: number;
  manifest: DomainManifest | null;
  manifestRevision: number;
  paths: PathDescriptor[];
  scopes: PkmScopeRegistryEntry[];
  updatedAt: string | null;
  etag: string;
  segmentIds: string[];
}

export interface StoreDomainDataResult {
  idempotentReplay?: boolean;
  success: boolean;
  conflict?: boolean;
  message?: string;
  dataVersion?: number;
  updatedAt?: string;
  manifestRevision?: number;
  commitId?: string;
  locationRunRevision?: number;
  locationPlaceReceiptId?: string;
  archivedRevisionId?: string;
  preservationReceipt?: PreservationReceiptV1;
}

export const GEMINI_RUNTIME_CREDENTIAL_REF =
  "pkm:runtime_secrets.llm.gemini_api_key";
export const CLAUDE_RUNTIME_CREDENTIAL_REF =
  "pkm:runtime_secrets.llm.claude_api_key";
export const GROK_RUNTIME_CREDENTIAL_REF =
  "pkm:runtime_secrets.llm.grok_api_key";
export const OPENAI_RUNTIME_CREDENTIAL_REF =
  "pkm:runtime_secrets.llm.openai_api_key";
export const RUNTIME_CREDENTIAL_MODE_REF =
  "pkm:runtime_secrets.llm.credential_mode";
export const GEMINI_RUNTIME_TRANSPORT_REF =
  "pkm:runtime_secrets.llm.gemini_transport";
export const GEMINI_VERTEX_PROJECT_REF =
  "pkm:runtime_secrets.llm.gemini_vertex_project";
export const GEMINI_VERTEX_LOCATION_REF =
  "pkm:runtime_secrets.llm.gemini_vertex_location";
export type RuntimeCredentialMode = "byok" | "hushh_managed_vertex";
/** The selected endpoint for an encrypted Gemini BYOK credential. */
export type GeminiRuntimeTransport =
  | "developer_api"
  | "vertex_api_key";

export interface PkmUpgradeContext {
  schemaVersion: "pkm_upgrade_claim.v1";
  claimId: string;
  commitId: string;
  ownerUserId: string;
  runId: string;
  domain: string;
  sourceContentRevision: number;
  sourceManifestRevision: number;
  targetDomainContractVersion: number;
  targetReadableSummaryVersion: number;
  targetPkmContractVersion: string;
  targetReadableProjectionVersion: string;
  expiresAt: string;
  mode: "real";
}

export interface PreservationReceiptV1 {
  schemaVersion: "pkm_preservation_receipt.v1";
  totalSourceOccurrences: number;
  preserved: number;
  moved: number;
  equalValueDeduplicated: number;
  quarantined: number;
  rejected: number;
  complete: boolean;
}

export interface PkmSyncCheckpointMetadata {
  schemaVersion: "pkm_sync_checkpoint.v1";
  checkpointKey: string;
  domain: string;
  source: string;
  attempt: number;
  expectedDataVersion: number | null;
  resultDataVersion?: number | null;
  currentManifestVersion: number | null;
  targetManifestVersion: number | null;
  upgradedInSession: boolean;
  conflictRetry: boolean;
  upgradeRunId?: string | null;
}

export interface PkmMutationSharingImpact {
  activeRecipientCount: number;
  recipientLabels: string[];
  entersNextExportRevision: boolean;
  summary: string;
  affectedGrantIds: string[];
  affectedExportIds: string[];
}

type DecryptedFullBlobCacheEntry = {
  marker: string;
  blob: Record<string, unknown>;
};

export interface ScopeDiscovery {
  userId: string;
  availableDomains: {
    domain: string;
    displayName: string;
    scopes: string[];
  }[];
  allScopes: string[];
  wildcardScopes: string[];
  scopeEntries?: Array<Record<string, unknown>>;
}

export interface PkmMergeDecision {
  merge_mode?: string;
  target_domain?: string;
  target_entity_id?: string;
  target_entity_path?: string;
  match_confidence?: number;
  match_reason?: string;
}

export interface PkmWriteProjection {
  projectionType: string;
  projectionVersion?: number;
  payload: Record<string, unknown>;
}

/** Encrypted PKM consent posture. Public profile publication is a separate resource. */
export type PkmVisibilityPosture = "private" | "consent_required";

export interface PkmScopeExposureChange {
  scopeHandle?: string;
  topLevelScopePath?: string;
  exposureEnabled?: boolean;
  visibilityPosture?: PkmVisibilityPosture;
}

export interface PkmScopeExposureResult {
  success: boolean;
  message?: string;
  manifestVersion?: number;
  revokedGrantCount: number;
  revokedGrantIds: string[];
  manifest: DomainManifest | null;
}

export interface PkmPublicProfileProjectionResult {
  success: boolean;
  message?: string;
  projectionHash?: string | null;
  projectionUpdatedAt?: string | null;
  publicProfileHandle?: string | null;
  manifest: DomainManifest | null;
}

export interface PkmPublicProfileProjectionStatus {
  publicProfileHandle: string;
  scopeHandle: string | null;
  topLevelScopePath: string;
  projectionHash: string | null;
  publishedAt: string | null;
  updatedAt: string | null;
}

export interface PkmPreparedDomainValidationResult {
  success: boolean;
  message?: string;
  fullBlob: Record<string, unknown>;
}

export class PkmScopeExposureError extends Error {
  status: number;
  detail: string | null;
  currentManifestVersion?: number;

  constructor(params: {
    status: number;
    detail?: string | null;
    currentManifestVersion?: number;
  }) {
    super(
      params.detail
        ? `Failed to update PKM scope exposure (${params.status}): ${params.detail}`
        : `Failed to update PKM scope exposure: ${params.status}`
    );
    this.name = "PkmScopeExposureError";
    this.status = params.status;
    this.detail = params.detail ?? null;
    this.currentManifestVersion = params.currentManifestVersion;
  }
}

export class PkmDomainManifestError extends Error {
  status: number;
  detail: string | null;
  correlationId: string | null;
  requestId: string | null;
  traceId: string | null;
  route: string;
  userId: string;
  domain: string;

  constructor(params: {
    status: number;
    detail?: string | null;
    correlationId?: string | null;
    requestId?: string | null;
    traceId?: string | null;
    route: string;
    userId: string;
    domain: string;
  }) {
    super(
      params.detail
        ? `Failed to get domain manifest (${params.status}): ${params.detail}`
        : `Failed to get domain manifest: ${params.status}`
    );
    this.name = "PkmDomainManifestError";
    this.status = params.status;
    this.detail = params.detail ?? null;
    this.correlationId = params.correlationId ?? null;
    this.requestId = params.requestId ?? null;
    this.traceId = params.traceId ?? null;
    this.route = params.route;
    this.userId = params.userId;
    this.domain = params.domain;
  }
}

// ==================== Service ====================

export class PersonalKnowledgeModelService {
  private static readonly PKM_API_PREFIX = "/api/pkm";
  private static metadataInflight = new Map<string, Promise<PersonalKnowledgeModelMetadata>>();
  private static encryptedDataInflight = new Map<string, Promise<EncryptedUserBlob | null>>();
  private static domainDataInflight = new Map<string, Promise<EncryptedDomainBlob | null>>();
  // Publication tickets, not payloads: older reads cannot replace a fresh read.
  private static domainReadTickets = new Map<string, object>();
  private static domainManifestInflight = new Map<string, Promise<DomainManifest | null>>();
  private static domainSnapshotInflight = new Map<string, Promise<DomainSnapshotV1 | null>>();
  private static tickerSyncInflight = new Map<string, Promise<void>>();
  private static tickerSyncSignatureByUser = new Map<string, string>();
  private static tickerSyncLastAt = new Map<string, number>();
  private static migrationInflight = new Map<string, Promise<void>>();
  private static readonly TICKER_SYNC_THROTTLE_MS = 5 * 60 * 1000;

  static invalidateSessionStateAfterVaultRekey(userId: string): void {
    CacheSyncService.onVaultRekeyed(userId);
    for (const map of [
      this.metadataInflight,
      this.encryptedDataInflight,
      this.domainDataInflight,
      this.domainReadTickets,
      this.domainManifestInflight,
      this.domainSnapshotInflight,
      this.tickerSyncInflight,
      this.migrationInflight,
    ]) {
      for (const key of map.keys()) {
        if (key.includes(userId)) {
          map.delete(key);
        }
      }
    }
    this.tickerSyncSignatureByUser.delete(userId);
    this.tickerSyncLastAt.delete(userId);
  }

  private static async pause(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private static inflightKey(
    keyParts: Array<string | number | boolean | undefined | null>
  ): string {
    return keyParts.map((part) => (part ?? "null").toString()).join(":");
  }

  private static cloneRecord<T extends Record<string, unknown>>(value: T): T {
    if (typeof globalThis.structuredClone === "function") {
      try {
        return globalThis.structuredClone(value) as T;
      } catch {
        // Fall through to JSON clone.
      }
    }
    return JSON.parse(JSON.stringify(value)) as T;
  }

  private static isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  private static extractValidationMessages(entries: unknown): string[] {
    if (!Array.isArray(entries)) {
      return [];
    }
    return entries
      .map((entry) => {
        if (typeof entry === "string") {
          return entry.trim();
        }
        if (!this.isPlainObject(entry)) {
          return null;
        }
        const location = Array.isArray(entry.loc)
          ? entry.loc
              .map((part) => String(part ?? "").trim())
              .filter(Boolean)
              .join(".")
          : null;
        const message = typeof entry.msg === "string" ? entry.msg.trim() : null;
        if (location && message) {
          return `${location}: ${message}`;
        }
        return message || null;
      })
      .filter((item): item is string => Boolean(item));
  }

  private static extractResponseDetail(payload: unknown): string | null {
    if (typeof payload === "string") {
      const trimmed = payload.trim();
      return trimmed || null;
    }
    if (Array.isArray(payload)) {
      const items = payload
        .map((item) => this.extractResponseDetail(item))
        .filter((item): item is string => Boolean(item));
      return items.length > 0 ? items.join("; ") : null;
    }
    if (!this.isPlainObject(payload)) {
      return null;
    }
    const detail = payload.detail;
    if (typeof detail === "string") {
      const trimmed = detail.trim();
      return trimmed || null;
    }
    if (Array.isArray(detail)) {
      const items = this.extractValidationMessages(detail);
      return items.length > 0 ? items.join("; ") : null;
    }
    if (this.isPlainObject(detail)) {
      const nestedMessage = detail.message;
      const validationMessages = this.extractValidationMessages(detail.errors);
      if (typeof nestedMessage === "string" && nestedMessage.trim()) {
        const message = nestedMessage.trim();
        return validationMessages.length > 0
          ? `${message} ${validationMessages.join("; ")}`
          : message;
      }
      if (validationMessages.length > 0) {
        return validationMessages.join("; ");
      }
    }
    const message = payload.message;
    if (typeof message === "string") {
      const trimmed = message.trim();
      return trimmed || null;
    }
    return null;
  }

  private static async resolveMetadataAuthToken(
    vaultOwnerToken?: string,
    forceRefresh = false
  ): Promise<string | undefined> {
    if (vaultOwnerToken) {
      return vaultOwnerToken;
    }

    const attempts = forceRefresh ? [true, true] : [false, false, true];
    for (let index = 0; index < attempts.length; index += 1) {
      const token = (await AuthService.getIdToken(attempts[index]).catch(() => null)) || undefined;
      if (token) {
        return token;
      }
      if (index < attempts.length - 1) {
        await this.pause(200 * (index + 1));
      }
    }

    return undefined;
  }

  static emptyMetadata(userId: string): PersonalKnowledgeModelMetadata {
    return {
      userId,
      domains: [],
      totalAttributes: 0,
      modelCompleteness: 0,
      modelVersion: CURRENT_PKM_MODEL_VERSION,
      storedModelVersion: CURRENT_PKM_MODEL_VERSION,
      effectiveModelVersion: CURRENT_PKM_MODEL_VERSION,
      targetModelVersion: CURRENT_PKM_MODEL_VERSION,
      currentPkmContractVersion: CURRENT_PKM_CONTRACT_VERSION,
      targetPkmContractVersion: CURRENT_PKM_CONTRACT_VERSION,
      currentReadableProjectionVersion: CURRENT_READABLE_PROJECTION_VERSION,
      targetReadableProjectionVersion: CURRENT_READABLE_PROJECTION_VERSION,
      upgradeStatus: "current",
      upgradableDomains: [],
      lastUpgradedAt: null,
      suggestedDomains: [],
      lastUpdated: null,
    };
  }

  /**
   * Detects the native plugin's "no data for this user yet" rejection so the
   * NATIVE read paths can mirror the WEB branch's graceful empty return instead
   * of surfacing a raw error banner.
   *
   * A fresh user with no PKM data makes the backend raise
   * `HTTPException(404, "No … data found for user")`. The iOS (Swift
   * `executeRequest`) and Android (Kotlin `executeRequest`) plugins both reject
   * such non-2xx responses with a message that STARTS with `HTTP Error <code>: `.
   * The web branches already treat a 404 as an empty state (metadata ->
   * `emptyMetadata`, data/domain -> `null`); this lets native do the same.
   *
   * The match is intentionally strict — anchored on the `HTTP Error 404` prefix
   * and word-bounded — so that 401/403/408/429/5xx, `Network error: …`,
   * `JSON parsing error: …`, and any other rejection keep propagating and stay
   * visible to the user. (The plugins reject with a message only; there is no
   * structured `.code`, so the message is the sole reliable signal.)
   */
  private static isNativeNoDataError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /^HTTP Error 404\b/.test(message);
  }

  private static isAuthoritativeMetadataSnapshot(
    metadata: PersonalKnowledgeModelMetadata | null | undefined
  ): boolean {
    if (!metadata) return false;
    if ((metadata.domains || []).length > 0) return true;
    if (Number(metadata.totalAttributes || 0) > 0) return true;
    if (String(metadata.lastUpdated || "").trim()) return true;
    return false;
  }

  private static deepMergeRecords(
    base: Record<string, unknown>,
    incoming: Record<string, unknown>
  ): Record<string, unknown> {
    const merged: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(incoming)) {
      const current = merged[key];
      if (this.isPlainObject(current) && this.isPlainObject(value)) {
        merged[key] = this.deepMergeRecords(current, value);
      } else {
        merged[key] = value;
      }
    }
    return merged;
  }

  private static normalizePathSegments(path: string | undefined | null): string[] {
    return String(path || "")
      .split(".")
      .map((part) =>
        String(part)
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_]/g, "_")
          .replace(/^_+|_+$/g, "")
      )
      .filter(Boolean);
  }

  private static getValueAtPath(
    root: Record<string, unknown>,
    path: string | undefined | null
  ): unknown {
    const segments = this.normalizePathSegments(path);
    let cursor: unknown = root;
    for (const segment of segments) {
      if (!this.isPlainObject(cursor)) return undefined;
      cursor = cursor[segment];
    }
    return cursor;
  }

  private static ensureObjectAtPath(
    root: Record<string, unknown>,
    path: string | undefined | null
  ): Record<string, unknown> {
    const segments = this.normalizePathSegments(path);
    let cursor: Record<string, unknown> = root;
    for (const segment of segments) {
      if (!this.isPlainObject(cursor[segment])) {
        cursor[segment] = {};
      }
      cursor = cursor[segment] as Record<string, unknown>;
    }
    return cursor;
  }

  private static extractEntityPayload(
    domainData: Record<string, unknown>,
    mergeDecision?: PkmMergeDecision
  ): { scopePath: string; entityId: string; entity: Record<string, unknown> } | null {
    const explicitEntityPath = String(mergeDecision?.target_entity_path || "").trim();
    const explicitSegments = this.normalizePathSegments(explicitEntityPath);
    const entityIndex = explicitSegments.indexOf("entities");
    if (entityIndex >= 0 && explicitSegments[entityIndex + 1]) {
      const scopePath = explicitSegments.slice(0, entityIndex).join(".");
      const entityId = explicitSegments[entityIndex + 1] || "";
      const entityValue = this.getValueAtPath(domainData, explicitEntityPath);
      if (this.isPlainObject(entityValue)) {
        return {
          scopePath,
          entityId,
          entity: this.cloneRecord(entityValue),
        };
      }
    }

    for (const [scopeKey, scopeValue] of Object.entries(domainData || {})) {
      if (!this.isPlainObject(scopeValue)) continue;
      const entities = scopeValue.entities;
      if (!this.isPlainObject(entities)) continue;
      const [entityId, entityValue] = Object.entries(entities)[0] || [];
      if (!entityId || !this.isPlainObject(entityValue)) continue;
      return {
        scopePath: scopeKey,
        entityId,
        entity: this.cloneRecord(entityValue),
      };
    }
    return null;
  }

  private static extractMergeTarget(
    mergeDecision?: PkmMergeDecision
  ): { scopePath: string; entityId: string } | null {
    const explicitEntityPath = String(mergeDecision?.target_entity_path || "").trim();
    const explicitSegments = this.normalizePathSegments(explicitEntityPath);
    const entityIndex = explicitSegments.indexOf("entities");
    if (entityIndex >= 0 && explicitSegments[entityIndex + 1]) {
      const scopePath = explicitSegments.slice(0, entityIndex).join(".");
      const entityId = explicitSegments[entityIndex + 1] || "";
      if (scopePath && entityId) {
        return { scopePath, entityId };
      }
    }
    return null;
  }

  private static pruneEmptyEntityScope(
    root: Record<string, unknown>,
    scopePath: string
  ): void {
    const segments = this.normalizePathSegments(scopePath);
    if (!segments.length) return;

    let parent: Record<string, unknown> = root;
    for (const segment of segments.slice(0, -1)) {
      if (!this.isPlainObject(parent[segment])) return;
      parent = parent[segment] as Record<string, unknown>;
    }
    const scopeKey = segments[segments.length - 1];
    if (!scopeKey) return;
    const scopeObject = parent[scopeKey];
    if (!this.isPlainObject(scopeObject)) return;

    const entities = scopeObject.entities;
    if (this.isPlainObject(entities) && Object.keys(entities).length === 0) {
      delete scopeObject.entities;
    }
    if (Object.keys(scopeObject).length === 0) {
      delete parent[scopeKey];
    }
  }

  private static applyMergeDecisionToDomain(params: {
    existingDomainData: Record<string, unknown>;
    candidateDomainData: Record<string, unknown>;
    mergeDecision?: PkmMergeDecision;
  }): Record<string, unknown> {
    const mergeMode = String(params.mergeDecision?.merge_mode || "create_entity").trim().toLowerCase();
    if (mergeMode === "replace_domain") {
      return this.cloneRecord(params.candidateDomainData);
    }
    if (mergeMode === "no_op") {
      return this.cloneRecord(params.existingDomainData);
    }

    const existing = this.cloneRecord(params.existingDomainData);
    const candidate = this.cloneRecord(params.candidateDomainData);
    const mergeTarget = this.extractMergeTarget(params.mergeDecision);
    const incoming = this.extractEntityPayload(candidate, params.mergeDecision);

    if (mergeMode === "delete_entity") {
      const deleteTarget = mergeTarget || (incoming ? { scopePath: incoming.scopePath, entityId: incoming.entityId } : null);
      if (!deleteTarget) return existing;
      const scopeObject = this.getValueAtPath(existing, deleteTarget.scopePath);
      if (!this.isPlainObject(scopeObject) || !this.isPlainObject(scopeObject.entities)) {
        return existing;
      }
      delete scopeObject.entities[deleteTarget.entityId];
      this.pruneEmptyEntityScope(existing, deleteTarget.scopePath);
      return existing;
    }

    // A memory-pipeline decision (the merge agent chose create, extend or
    // correct) evolves stored information: a changed value stays current and
    // the earlier one is kept under `superseded`. Structured writers pass no
    // memory decision and keep their plain merge, so no connector or runtime
    // secret ever accumulates history.
    const evolvesMemory = Boolean(params.mergeDecision) &&
      (mergeMode === "create_entity" || mergeMode === "extend_entity" || mergeMode === "correct_entity");
    const nowIso = new Date().toISOString();

    if (!incoming) {
      if (evolvesMemory) {
        // A correction that is not entity-shaped used to be dropped here while
        // the save still reported success.
        return mergeWithSupersedeHistory(existing, candidate, {
          nowIso,
          mode: mergeMode === "correct_entity" ? "correct" : "extend",
        }).merged;
      }
      if (mergeMode === "correct_entity") {
        return existing;
      }
      return this.deepMergeRecords(existing, candidate);
    }

    const targetScope = mergeTarget?.scopePath || incoming.scopePath || "notes";
    const targetEntityId = mergeTarget?.entityId || incoming.entityId;
    const scopeObject = this.ensureObjectAtPath(existing, targetScope);
    if (!this.isPlainObject(scopeObject.entities)) {
      scopeObject.entities = {};
    }
    const entities = scopeObject.entities as Record<string, unknown>;
    const incomingEntity = this.cloneRecord(incoming.entity);
    if (!incomingEntity.entity_id) {
      incomingEntity.entity_id = targetEntityId;
    }
    if (!incomingEntity.created_at) {
      incomingEntity.created_at = nowIso;
    }
    incomingEntity.updated_at = nowIso;

    const existingEntity = this.isPlainObject(entities[targetEntityId])
      ? (this.cloneRecord(entities[targetEntityId] as Record<string, unknown>) as Record<string, unknown>)
      : null;

    if (mergeMode === "create_entity" || !existingEntity) {
      entities[targetEntityId] = {
        ...incomingEntity,
        entity_id: targetEntityId,
      };
      return existing;
    }

    if (mergeMode === "extend_entity") {
      const observations = Array.isArray(existingEntity.observations)
        ? [...existingEntity.observations]
        : [];
      const incomingObservations = Array.isArray(incomingEntity.observations)
        ? incomingEntity.observations
        : [];
      for (const observation of incomingObservations) {
        if (!observations.includes(observation)) {
          observations.push(observation);
        }
      }
      const { observations: _incomingObservations, ...incomingFields } = incomingEntity;
      entities[targetEntityId] = {
        ...mergeWithSupersedeHistory(existingEntity, incomingFields, { nowIso, mode: "extend" }).merged,
        entity_id: targetEntityId,
        observations,
        status: "active",
        updated_at: nowIso,
      };
      return existing;
    }

    if (mergeMode === "correct_entity") {
      entities[targetEntityId] = {
        ...mergeWithSupersedeHistory(existingEntity, incomingEntity, { nowIso, mode: "correct" }).merged,
        entity_id: targetEntityId,
        created_at: existingEntity.created_at || incomingEntity.created_at || nowIso,
        status: "active",
        updated_at: nowIso,
      };
      return existing;
    }

    return this.deepMergeRecords(existing, candidate);
  }

  private static buildEncryptedBlobMarker(blob: EncryptedUserBlob | EncryptedValue): string {
    const updatedAt =
      "updatedAt" in blob && typeof blob.updatedAt === "string" ? blob.updatedAt : "na";
    const dataVersion =
      "dataVersion" in blob && typeof blob.dataVersion === "number" ? blob.dataVersion : "na";
    const ciphertext = blob.ciphertext || "";
    const ciphertextSignature = `${ciphertext.length}:${ciphertext.slice(0, 24)}:${ciphertext.slice(-24)}`;
    return [
      blob.algorithm || "aes-256-gcm",
      dataVersion,
      updatedAt,
      blob.iv,
      blob.tag,
      ciphertextSignature,
    ].join("|");
  }

  private static cacheDecryptedBlob(params: {
    userId: string;
    marker: string;
    fullBlob: Record<string, unknown>;
  }): void {
    const cache = CacheService.getInstance();
    const cacheKey = CACHE_KEYS.PKM_DECRYPTED_BLOB(params.userId);
    const entry: DecryptedFullBlobCacheEntry = {
      marker: params.marker,
      blob: this.cloneRecord(params.fullBlob),
    };
    cache.set(cacheKey, entry, CACHE_TTL.SESSION);
  }

  private static buildCompositeBlobMarker(blobs: Array<EncryptedDomainBlob | EncryptedUserBlob>): string {
    const parts = blobs
      .map((blob) => this.buildEncryptedBlobMarker(blob))
      .sort();
    return `composed:${parts.join("||")}`;
  }

  private static canonicalSegmentId(segmentId: string): string {
    return canonicalPkmSegmentId(segmentId);
  }

  private static normalizeSegmentIds(segmentIds?: string[] | null): string[] {
    return [...new Set((segmentIds || []).map((segmentId) => this.canonicalSegmentId(segmentId)))];
  }

  private static normalizeSemanticVersion(value: unknown): string {
    const normalized = String(value || "").trim();
    return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(normalized)
      ? normalized
      : "0.0.0";
  }

  static resolveSegmentIdsForPaths(params: {
    manifest: DomainManifest | null | undefined;
    paths?: string[] | null;
  }): string[] {
    const manifest = params.manifest;
    if (!manifest) {
      return [];
    }
    const requestedPaths = [...new Set((params.paths || []).map((path) => this.normalizePathSegments(path).join(".")))].filter(Boolean);
    if (requestedPaths.length === 0) {
      return this.normalizeSegmentIds(manifest.segment_ids);
    }

    const matchedSegmentIds = new Set<string>();
    for (const descriptor of manifest.paths || []) {
      const jsonPath = this.normalizePathSegments(descriptor?.json_path).join(".");
      if (!jsonPath) continue;
      const matches = requestedPaths.some(
        (path) => jsonPath === path || jsonPath.startsWith(`${path}.`) || path.startsWith(`${jsonPath}.`)
      );
      if (!matches) continue;
      matchedSegmentIds.add(this.canonicalSegmentId(descriptor.segment_id || "root"));
    }

    if (matchedSegmentIds.size === 0) {
      return this.normalizeSegmentIds(manifest.segment_ids);
    }
    return [...matchedSegmentIds];
  }

  private static partitionDomainDataIntoSegments(domainData: Record<string, unknown>): Record<string, unknown> {
    const segmented: Record<string, unknown> = {};
    const rootPayload: Record<string, unknown> = Object.create(null);

    for (const [key, value] of Object.entries(domainData || {})) {
      const segmentId = pkmStorageSegmentId(key, value);
      if (segmentId === "root") {
        rootPayload[key] = value;
        continue;
      }
      segmented[segmentId] = value;
    }

    if (Object.keys(rootPayload).length > 0 || Object.keys(segmented).length === 0) {
      segmented.root = rootPayload;
    }

    return segmented;
  }

  private static async encryptDomainForStorage(params: {
    vaultKey: string;
    domainData: Record<string, unknown>;
  }): Promise<EncryptedValue> {
    const { HushhVault } = await import("@/lib/capacitor");
    const fullEncrypted = await HushhVault.encryptData({
      plaintext: JSON.stringify(params.domainData),
      keyHex: params.vaultKey,
    });

    const segmentedPayloads = this.partitionDomainDataIntoSegments(params.domainData);
    const segments: Record<string, EncryptedValue> = {};
    await Promise.all(
      Object.entries(segmentedPayloads).map(async ([segmentId, segmentValue]) => {
        const encrypted = await HushhVault.encryptData({
          plaintext: JSON.stringify(segmentValue),
          keyHex: params.vaultKey,
        });
        segments[segmentId] = {
          ciphertext: encrypted.ciphertext,
          iv: encrypted.iv,
          tag: encrypted.tag,
          algorithm: "aes-256-gcm",
        };
      })
    );

    return {
      ciphertext: fullEncrypted.ciphertext,
      iv: fullEncrypted.iv,
      tag: fullEncrypted.tag,
      algorithm: "aes-256-gcm",
      segments,
    };
  }

  private static async decryptDomainBlob(params: {
    vaultKey: string;
    domain: string;
    blob: EncryptedDomainBlob;
    segmentIds?: string[];
  }): Promise<Record<string, unknown>> {
    const { decryptData } = await import("@/lib/vault/encrypt");
    const segments = params.blob.segments || {};
    if (Object.keys(segments).length === 0) {
      const decrypted = await decryptData(
        {
          ciphertext: params.blob.ciphertext,
          iv: params.blob.iv,
          tag: params.blob.tag,
          encoding: "base64",
          algorithm: (params.blob.algorithm || "aes-256-gcm") as "aes-256-gcm",
        },
        params.vaultKey
      );
      return JSON.parse(decrypted) as Record<string, unknown>;
    }

    const domainData: Record<string, unknown> = {};
    const requestedSegmentIds = this.normalizeSegmentIds(params.segmentIds);
    const segmentEntries = Object.entries(segments).sort(([a], [b]) =>
      a === "root" ? -1 : b === "root" ? 1 : a.localeCompare(b)
    ).filter(([segmentId]) =>
      requestedSegmentIds.length === 0
        ? true
        : requestedSegmentIds.includes(this.canonicalSegmentId(segmentId))
    );
    for (const [segmentId, encryptedSegment] of segmentEntries) {
      const decrypted = await decryptData(
        {
          ciphertext: encryptedSegment.ciphertext,
          iv: encryptedSegment.iv,
          tag: encryptedSegment.tag,
          encoding: "base64",
          algorithm: (encryptedSegment.algorithm || "aes-256-gcm") as "aes-256-gcm",
        },
        params.vaultKey
      );
      const parsed = JSON.parse(decrypted);
      if (segmentId === "root" && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          Object.defineProperty(domainData, key, { value, enumerable: true, writable: true, configurable: true });
        }
        continue;
      }
      // Compatibility for private feature records written before exact-key
      // preservation. These domains have one authored `_private` authority;
      // never infer or rename user-authored keys in other domains.
      const recordKey = requestedSegmentIds.length === 0 && segmentId === "private" &&
        ["one_todos", "one_living_sources"].includes(params.domain) &&
        !Object.hasOwn(domainData, "_private") ? "_private" : segmentId;
      if (Object.hasOwn(domainData, recordKey)) {
        throw new Error("Encrypted memory has overlapping record segments. Review before saving.");
      }
      Object.defineProperty(domainData, recordKey, { value: parsed, enumerable: true, writable: true, configurable: true });
    }
    return domainData;
  }

  static peekCachedEncryptedBlob(userId: string): EncryptedUserBlob | null {
    const cache = CacheService.getInstance();
    const cacheKey = CACHE_KEYS.PKM_BLOB(userId);
    const cached = cache.get<EncryptedUserBlob>(cacheKey);
    if (!cached) return null;
    return { ...cached };
  }

  static peekCachedFullBlob(userId: string): {
    blob: Record<string, unknown>;
    dataVersion?: number;
    updatedAt?: string;
  } | null {
    const cache = CacheService.getInstance();
    const decryptedCacheKey = CACHE_KEYS.PKM_DECRYPTED_BLOB(userId);
    const cachedDecrypted = cache.get<DecryptedFullBlobCacheEntry>(decryptedCacheKey);
    if (!cachedDecrypted?.blob) {
      return null;
    }

    const cachedEncrypted = this.peekCachedEncryptedBlob(userId);
    if (cachedEncrypted) {
      const marker = this.buildEncryptedBlobMarker(cachedEncrypted);
      if (
        cachedDecrypted.marker !== marker &&
        !cachedDecrypted.marker.startsWith("composed:")
      ) {
        return null;
      }
    }

    return {
      blob: this.cloneRecord(cachedDecrypted.blob),
      dataVersion: cachedEncrypted?.dataVersion,
      updatedAt: cachedEncrypted?.updatedAt,
    };
  }

  private static isLikelyPortfolioData(value: unknown): value is CachedPortfolioData {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return false;
    }
    const record = value as Record<string, unknown>;
    const portfolio = record.portfolio;
    if (portfolio && typeof portfolio === "object" && !Array.isArray(portfolio)) {
      const portfolioRecord = portfolio as Record<string, unknown>;
      return Array.isArray(portfolioRecord.holdings);
    }
    return false;
  }

  private static resolvePortfolioDataForDomain(params: {
    domain: string;
    domainData: Record<string, unknown>;
  }): CachedPortfolioData | undefined {
    if (params.domain !== "financial" || !this.isLikelyPortfolioData(params.domainData)) {
      return undefined;
    }

    const domainRecord = params.domainData as Record<string, unknown>;
    if (Array.isArray(domainRecord.holdings)) {
      return params.domainData as CachedPortfolioData;
    }
    if (
      domainRecord.portfolio &&
      typeof domainRecord.portfolio === "object" &&
      !Array.isArray(domainRecord.portfolio)
    ) {
      return domainRecord.portfolio as CachedPortfolioData;
    }
    return undefined;
  }

  private static normalizeHoldingSymbolCandidate(value: unknown): string {
    const raw = String(value ?? "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9.\-]/g, "");
    if (!raw) return "";
    if (["CASH", "MMF", "SWEEP", "QACDS"].includes(raw)) return "CASH";
    if (!/^[A-Z][A-Z0-9.\-]{0,5}$/.test(raw)) return "";
    return raw;
  }

  private static extractHoldingsForTickerSync(fullBlob: Record<string, unknown>): Array<Record<string, unknown>> {
    const financial =
      fullBlob.financial && typeof fullBlob.financial === "object" && !Array.isArray(fullBlob.financial)
        ? (fullBlob.financial as Record<string, unknown>)
        : null;
    if (!financial) return [];

    const canonicalPortfolio =
      financial.portfolio &&
      typeof financial.portfolio === "object" &&
      !Array.isArray(financial.portfolio)
        ? (financial.portfolio as Record<string, unknown>)
        : null;

    const holdingsSource = Array.isArray(canonicalPortfolio?.holdings)
      ? canonicalPortfolio?.holdings
      : Array.isArray(financial.holdings)
        ? financial.holdings
        : [];

    if (!Array.isArray(holdingsSource)) return [];

    const out: Array<Record<string, unknown>> = [];
    for (const row of holdingsSource) {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        continue;
      }
      const holding = row as Record<string, unknown>;
      const symbol = this.normalizeHoldingSymbolCandidate(
        holding.symbol ??
          holding.ticker ??
          holding.ticker_symbol ??
          holding.display_ticker ??
          holding.security_symbol
      );
      if (!symbol) continue;
      out.push({
        symbol,
        ticker: symbol,
        name: holding.name ?? holding.description ?? holding.title ?? holding.company_name ?? symbol,
        sector: holding.sector ?? holding.sector_primary ?? holding.asset_category ?? holding.asset_type,
        industry: holding.industry ?? holding.industry_primary,
        asset_type: holding.asset_type ?? holding.asset_class ?? holding.instrument_kind,
        security_listing_status: holding.security_listing_status,
        instrument_kind: holding.instrument_kind,
        is_cash_equivalent: holding.is_cash_equivalent,
        is_investable: holding.is_investable,
      });
      if (out.length >= 250) {
        break;
      }
    }
    return out;
  }

  private static async maybeSyncTickersFromFinancialBlob(params: {
    userId: string;
    fullBlob: Record<string, unknown>;
    vaultOwnerToken?: string;
    isEffectCurrent?: () => boolean;
  }): Promise<void> {
    if (Capacitor.isNativePlatform() || shouldSkipReviewerBackgroundWritesForAutomation()) {
      return;
    }
    if (!params.vaultOwnerToken) {
      return;
    }

    const holdings = this.extractHoldingsForTickerSync(params.fullBlob);
    if (!holdings.length) {
      return;
    }

    const signature = holdings
      .map((row) => String(row.symbol || ""))
      .filter(Boolean)
      .sort()
      .join(",");
    if (!signature) {
      return;
    }

    const now = Date.now();
    const priorSignature = this.tickerSyncSignatureByUser.get(params.userId);
    const priorAt = this.tickerSyncLastAt.get(params.userId) || 0;
    if (
      priorSignature === signature &&
      now - priorAt < PersonalKnowledgeModelService.TICKER_SYNC_THROTTLE_MS
    ) {
      return;
    }

    const dedupeKey = this.inflightKey(["ticker_sync", params.userId, signature]);
    if (this.tickerSyncInflight.has(dedupeKey)) {
      return;
    }

    const request = (async () => {
      try {
        const response = await ApiService.apiFetch(
          `/api/tickers/sync-holdings/${encodeURIComponent(params.userId)}`,
          {
            method: "POST",
            isEffectCurrent: () => !shouldSkipReviewerBackgroundWritesForAutomation() && (params.isEffectCurrent?.() ?? true),
            headers: {
              "Content-Type": "application/json",
              ...this.getAuthHeaders(params.vaultOwnerToken),
            },
            body: JSON.stringify({
              holdings,
              max_symbols: 250,
              enrich_missing: true,
              refresh_cache: true,
            }),
          }
        );
        if (!response.ok) {
          console.warn(
            `[PersonalKnowledgeModelService] ticker sync failed (HTTP ${response.status}).`
          );
          return;
        }

        const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (params.isEffectCurrent && !params.isEffectCurrent()) return;
        const changeCount =
          Number(payload.seeded_rows || 0) +
          Number(payload.seed_updates || 0) +
          Number(payload.enrichment_updated || 0);
        if (changeCount > 0) {
          const { preloadTickerUniverse } = await import("@/lib/finance/ticker-universe-cache");
          if (params.isEffectCurrent && !params.isEffectCurrent()) return;
          await preloadTickerUniverse({ forceRefresh: true }).catch(() => undefined);
        }

        if (params.isEffectCurrent && !params.isEffectCurrent()) return;
        this.tickerSyncSignatureByUser.set(params.userId, signature);
        this.tickerSyncLastAt.set(params.userId, Date.now());
      } catch {
        console.warn("[PersonalKnowledgeModelService] ticker sync request did not complete.");
      }
    })();

    this.tickerSyncInflight.set(dedupeKey, request);
    try {
      await request;
    } finally {
      if (this.tickerSyncInflight.get(dedupeKey) === request) {
        this.tickerSyncInflight.delete(dedupeKey);
      }
    }
  }

  /**
   * Get auth headers for API requests.
   * 
   * SECURITY: Token must be passed explicitly from useVault() hook.
   * Never reads from sessionStorage (XSS protection).
   */
  private static getAuthHeaders(vaultOwnerToken?: string): HeadersInit {
    return vaultOwnerToken ? { Authorization: `Bearer ${vaultOwnerToken}` } : {};
  }

  private static getVaultOwnerToken(vaultOwnerToken?: string): string | undefined {
    // SECURITY: Only use explicitly passed token, no sessionStorage fallback
    return vaultOwnerToken;
  }

  private static parsePkmCredentialRef(
    credentialRef: string
  ): { domain: string; keys: string[] } | null {
    const prefix = "pkm:";
    const path = credentialRef.startsWith(prefix)
      ? credentialRef.slice(prefix.length)
      : credentialRef;
    const [domain, ...keys] = path
      .split(".")
      .map((part) => part.trim())
      .filter(Boolean);

    if (!domain || keys.length === 0) {
      return null;
    }

    return { domain, keys };
  }

  private static setValueAtNestedPath(
    target: Record<string, unknown>,
    keys: string[],
    value: string
  ): void {
    let cursor = target;
    for (const key of keys.slice(0, -1)) {
      if (!this.isPlainObject(cursor[key])) {
        cursor[key] = {};
      }
      cursor = cursor[key] as Record<string, unknown>;
    }
    const leafKey = keys[keys.length - 1];
    if (leafKey) {
      cursor[leafKey] = value;
    }
  }

  private static deleteValueAtNestedPath(
    target: Record<string, unknown>,
    keys: string[]
  ): boolean {
    const trail: Array<{ object: Record<string, unknown>; key: string }> = [];
    let cursor: Record<string, unknown> = target;
    for (const key of keys.slice(0, -1)) {
      if (!this.isPlainObject(cursor[key])) {
        return false;
      }
      trail.push({ object: cursor, key });
      cursor = cursor[key] as Record<string, unknown>;
    }

    const leafKey = keys[keys.length - 1];
    if (!leafKey || !(leafKey in cursor)) {
      return false;
    }
    delete cursor[leafKey];

    for (const { object, key } of trail.reverse()) {
      const value = object[key];
      if (this.isPlainObject(value) && Object.keys(value).length === 0) {
        delete object[key];
      }
    }
    return true;
  }

  private static buildRuntimeSecretsArtifacts(params: {
    domain: string;
    domainData: Record<string, unknown>;
    previousManifest?: DomainManifest | null;
    /** Opaque `s_…` handles per branch, matching the mutation-plan builder. */
    scopeHandles: Record<"llm" | "agent_memory" | "connectors", string>;
  }): {
    summary: Record<string, unknown>;
    structureDecision: StructureDecision;
    manifest: DomainManifest;
  } {
    const nowIso = new Date().toISOString();
    const domainContractVersion = currentDomainContractVersion(params.domain);
    const reusableHandle = (branch: string): string | undefined => {
      const handle = params.previousManifest?.scope_registry?.find(
        (entry) => String(entry.summary_projection?.top_level_scope_path || "") === branch,
      )?.scope_handle;
      return handle && /^(?:s|scope|pending)_[A-Za-z0-9_-]{6,128}$/.test(handle) ? handle : undefined;
    };
    const providerDescriptors = [
      {
        provider: "gemini",
        jsonPath: "llm.gemini_api_key",
        summaryKey: "has_gemini_api_key",
        consentLabel: "Gemini API key",
      },
      {
        provider: "claude",
        jsonPath: "llm.claude_api_key",
        summaryKey: "has_claude_api_key",
        consentLabel: "Claude API key",
      },
      {
        provider: "grok",
        jsonPath: "llm.grok_api_key",
        summaryKey: "has_grok_api_key",
        consentLabel: "Grok API key",
      },
      {
        provider: "openai",
        jsonPath: "llm.openai_api_key",
        summaryKey: "has_openai_api_key",
        consentLabel: "OpenAI API key",
      },
      {
        provider: "agent_memory",
        jsonPath: "agent_memory.auto_save_policy",
        summaryKey: "has_agent_memory_auto_save_policy",
        consentLabel: "Private agent memory auto-save preference",
      },
    ] as const;
    const providerPresence = providerDescriptors.map((descriptor) => ({
      ...descriptor,
      configured: this.getValueAtPath(params.domainData, descriptor.jsonPath) !== undefined,
    }));
    const credentialMode = this.getValueAtPath(params.domainData, "llm.credential_mode");
    const safeCredentialMode =
      credentialMode === "byok" || credentialMode === "hushh_managed_vertex"
        ? credentialMode
        : "byok";
    const configuredProviders = providerPresence
      .filter((descriptor) => descriptor.configured && descriptor.provider !== "agent_memory")
      .map((descriptor) => descriptor.provider);
    const manifestVersion = Math.max(1, params.previousManifest?.manifest_version || 0) + 1;
    const paths: PathDescriptor[] = [
      {
        json_path: "llm",
        parent_path: null,
        path_type: "object",
        exposure_eligibility: false,
        consent_label: "Runtime model credentials",
        sensitivity_label: "restricted",
        segment_id: "llm",
        scope_handle: "runtime_secrets.llm",
        source_agent: "runtime_secret_settings",
      },
      ...providerDescriptors.map(
        (descriptor): PathDescriptor => ({
          json_path: descriptor.jsonPath,
          parent_path: descriptor.jsonPath.startsWith("agent_memory.")
            ? "agent_memory"
            : "llm",
          path_type: "leaf",
          exposure_eligibility: false,
          consent_label: descriptor.consentLabel,
          sensitivity_label: "restricted",
          segment_id: descriptor.jsonPath.startsWith("agent_memory.") ? "agent_memory" : "llm",
          scope_handle: descriptor.jsonPath.startsWith("agent_memory.")
            ? "runtime_secrets.agent_memory"
            : "runtime_secrets.llm",
          source_agent: "runtime_secret_settings",
        }),
      ),
      {
        json_path: "llm.credential_mode",
        parent_path: "llm",
        path_type: "leaf",
        exposure_eligibility: false,
        consent_label: "Runtime model credential mode",
        sensitivity_label: "restricted",
        segment_id: "llm",
        scope_handle: "runtime_secrets.llm",
        source_agent: "runtime_secret_settings",
      },
      {
        json_path: "agent_memory",
        parent_path: null,
        path_type: "object",
        exposure_eligibility: false,
        consent_label: "Private agent memory preferences",
        sensitivity_label: "restricted",
        segment_id: "agent_memory",
        scope_handle: "runtime_secrets.agent_memory",
        source_agent: "runtime_secret_settings",
      },
      {
        // Only the fixed branch is metadata. Never enumerate connector IDs,
        // endpoints, names or credentials into the manifest.
        json_path: "connectors",
        parent_path: null,
        path_type: "object",
        exposure_eligibility: false,
        consent_label: "Private connector settings",
        sensitivity_label: "restricted",
        segment_id: "connectors",
        scope_handle: "runtime_secrets.connectors",
        source_agent: "runtime_secret_settings",
      },
    ];
    const summary = {
      domain_intent: params.domain,
      manifest_version: manifestVersion,
      domain_contract_version: domainContractVersion,
      readable_summary_version: CURRENT_READABLE_SUMMARY_VERSION,
      pkm_contract_version: CURRENT_PKM_CONTRACT_VERSION,
      readable_projection_version: CURRENT_READABLE_PROJECTION_VERSION,
      consumer_visible: false,
      internal_only: true,
      storage_mode: "encrypted_domain",
      configured_runtime_providers: configuredProviders,
      configured_provider_count: configuredProviders.length,
      ...Object.fromEntries(
        providerPresence.map((descriptor) => [
          descriptor.summaryKey,
          descriptor.configured,
        ]),
      ),
      credential_mode: safeCredentialMode,
    };
    const structureDecision: StructureDecision = {
      action: params.previousManifest ? "extend_domain" : "create_domain",
      target_domain: params.domain,
      json_paths: paths.map((path) => path.json_path),
      top_level_scope_paths: ["llm", "agent_memory", "connectors"],
      externalizable_paths: [],
      summary_projection: summary,
      sensitivity_labels: {
        llm: "restricted",
        ...Object.fromEntries(
          providerDescriptors.map((descriptor) => [descriptor.jsonPath, "restricted"]),
        ),
        "llm.credential_mode": "restricted",
        agent_memory: "restricted",
        "agent_memory.auto_save_policy": "restricted",
        connectors: "restricted",
      },
      confidence: 1,
      source_agent: "runtime_secret_settings",
      contract_version: 1,
    };
    const manifest: DomainManifest = {
      domain: params.domain,
      manifest_version: manifestVersion,
      domain_contract_version: domainContractVersion,
      readable_summary_version: CURRENT_READABLE_SUMMARY_VERSION,
      pkm_contract_version: CURRENT_PKM_CONTRACT_VERSION,
      readable_projection_version: CURRENT_READABLE_PROJECTION_VERSION,
      upgraded_at: nowIso,
      structure_decision: structureDecision,
      summary_projection: summary,
      top_level_scope_paths: ["llm", "agent_memory", "connectors"],
      externalizable_paths: [],
      segment_ids: ["llm", "agent_memory", "connectors"],
      path_count: paths.length,
      externalizable_path_count: 0,
      last_structured_at: nowIso,
      last_content_at: nowIso,
      paths,
      scope_registry: [
        {
          scope_handle: reusableHandle("connectors") || params.scopeHandles.connectors,
          scope_label: "Private connector settings",
          segment_ids: ["connectors"],
          sensitivity_tier: "restricted",
          scope_kind: "internal_secret",
          exposure_enabled: false,
          visibility_posture: "private",
          default_projection_ready: false,
          default_projection_updated_at: null,
          summary_projection: {
            top_level_scope_path: "connectors",
            consumer_visible: false,
            internal_only: true,
            visibility_reason: "Private connector settings are not shareable information.",
            storage_mode: "encrypted_domain",
          },
        },
        {
          // The plan builder copies this into target_scope_handle; the server
          // only accepts opaque handles, so a dotted label 422s the first write.
          scope_handle: reusableHandle("llm") || params.scopeHandles.llm,
          scope_label: "Runtime model credentials",
          segment_ids: ["llm"],
          sensitivity_tier: "restricted",
          scope_kind: "internal_secret",
          exposure_enabled: false,
          visibility_posture: "private",
          default_projection_ready: false,
          default_projection_updated_at: null,
          summary_projection: {
            top_level_scope_path: "llm",
            consumer_visible: false,
            internal_only: true,
            visibility_reason: "User-owned BYOK credentials stay private.",
            storage_mode: "encrypted_domain",
          },
        },
        {
          scope_handle: reusableHandle("agent_memory") || params.scopeHandles.agent_memory,
          scope_label: "Private agent memory preferences",
          segment_ids: ["agent_memory"],
          sensitivity_tier: "restricted",
          scope_kind: "internal_secret",
          exposure_enabled: false,
          visibility_posture: "private",
          default_projection_ready: false,
          default_projection_updated_at: null,
          summary_projection: {
            top_level_scope_path: "agent_memory",
            consumer_visible: false,
            internal_only: true,
            visibility_reason: "Private agent memory preferences stay private.",
            storage_mode: "encrypted_domain",
          },
        },
      ],
    };

    return { summary, structureDecision, manifest };
  }

  static {
    let unlock = snapshotVaultUnlockGeneration();
    const clearMetadata = () => {
      this.metadataInflight.clear();
      CacheService.getInstance().invalidatePattern(CACHE_KEYS.PKM_METADATA(""));
    };
    subscribeAuthSessionGeneration(clearMetadata);
    subscribeVaultSessionEpoch(() => {
      const next = snapshotVaultUnlockGeneration();
      if (next === unlock) return;
      unlock = next;
      clearMetadata();
    });
  }

  private static logMetadataRequest(stage: string, detail: Record<string, unknown>): void {
    logRequestAudit("pkm_metadata", stage, detail);
  }

  /**
   * True only when an authoritative cached PKM metadata snapshot exists for the
   * user and definitively shows `domain` is not stored in the vault yet.
   */
  static isDomainAbsentInCachedMetadata(userId: string, domain: string): boolean {
    const cached = CacheService.getInstance().peek<PersonalKnowledgeModelMetadata>(
      CACHE_KEYS.PKM_METADATA(userId),
    );
    if (
      !cached?.isFresh ||
      !cached.data ||
      !this.isAuthoritativeMetadataSnapshot(cached.data)
    ) {
      return false;
    }
    const domains = cached.data.domains;
    if (!Array.isArray(domains) || domains.length === 0) {
      return false;
    }
    return !domains.some((entry) => entry.key === domain);
  }

  /**
   * Get user PKM metadata for UI display.
   * This is the primary method for fetching profile data.
   *
   * Uses in-memory caching with 5-minute TTL to reduce API calls.
   *
   * @param userId - User's ID
   * @param forceRefresh - If true, bypasses cache and fetches fresh data
   */
  static async getMetadata(
    userId: string,
    forceRefresh = false,
    vaultOwnerToken?: string,
    options: { allowStaleFallback?: boolean; allowCloudDuringLocalWorkspace?: boolean } = {},
  ): Promise<PersonalKnowledgeModelMetadata> {
    const vaultEpoch = snapshotVaultSessionEpoch();
    const ownerGeneration = getAuthSessionGeneration();
    const mutation = currentPkmInvalidationEpoch(userId);
    const unlock = snapshotVaultUnlockGeneration();
    const requireCurrentSession = () => {
      if (getAuthSessionGeneration() !== ownerGeneration || snapshotVaultUnlockGeneration() !== unlock) {
        throw new DOMException("Session changed", "AbortError");
      }
    };
    const cache = CacheService.getInstance();
    const cacheKey = CACHE_KEYS.PKM_METADATA(userId);
    const staleMemorySnapshot = cache.peek<PersonalKnowledgeModelMetadata>(cacheKey);
    const shouldBypassProxyCache =
      forceRefresh ||
      !staleMemorySnapshot ||
      !this.isAuthoritativeMetadataSnapshot(staleMemorySnapshot.data);

    if (!forceRefresh && options.allowStaleFallback !== false && staleMemorySnapshot?.isFresh &&
        this.isAuthoritativeMetadataSnapshot(staleMemorySnapshot.data)) {
      this.logMetadataRequest("cache_hit", { tier: "memory", userId, cacheKey });
      return staleMemorySnapshot.data;
    }

    this.logMetadataRequest("cache_miss", { userId, cacheKey });

    const dedupeKey = this.inflightKey([
      "metadata",
      userId,
      Capacitor.isNativePlatform() ? "native" : "web",
      vaultOwnerToken ? "vault_owner" : "anonymous",
      shouldBypassProxyCache ? "refresh" : "cached",
      options.allowStaleFallback === false ? "authoritative" : "fallback_allowed",
      ownerGeneration, mutation, vaultEpoch,
    ]);
    const existingRequest = this.metadataInflight.get(dedupeKey);
    if (existingRequest) {
      return existingRequest;
    }

    const request = (async (): Promise<PersonalKnowledgeModelMetadata> => {
      let result: PersonalKnowledgeModelMetadata;
      let shouldCacheResult = true;
      const fallbackMetadata = staleMemorySnapshot?.data;

      if (Capacitor.isNativePlatform()) {
        const metadataToken = await this.resolveMetadataAuthToken(vaultOwnerToken);
        requireCurrentSession();
        // Use Capacitor plugin for native platforms
        // Native plugins return snake_case from backend - transform to camelCase
        let nativeResult: unknown = null;
        try {
          nativeResult = await HushhPersonalKnowledgeModel.getMetadata({
            userId,
            vaultOwnerToken: this.getVaultOwnerToken(metadataToken),
          });
        } catch (error) {
          // Fresh user with no PKM data: the backend 404 ("No … data found for
          // user") surfaces here as a native plugin rejection. Mirror the web
          // branch (below) and treat it as an empty model instead of a hard
          // error; any other error (auth / server / network) keeps propagating.
          if (!PersonalKnowledgeModelService.isNativeNoDataError(error)) {
            throw error;
          }
        }

        if (!nativeResult) {
          result = this.emptyMetadata(userId);
        } else {
         
          const raw = nativeResult as any;
          result = {
            userId: raw.user_id || raw.userId || userId,
            domains: (raw.domains || []).map((d: Record<string, unknown>) => ({
              key: (d.domain_key || d.key) as string,
              displayName: (d.display_name || d.displayName) as string,
              icon: (d.icon_name || d.icon) as string,
              color: (d.color_hex || d.color) as string,
              attributeCount: (d.attribute_count || d.attributeCount || 0) as number,
              summary: (d.summary || {}) as Record<string, unknown>,
              availableScopes: (d.available_scopes || d.availableScopes || []) as string[],
              lastUpdated: (d.last_updated || d.lastUpdated || null) as string | null,
              readableSummary: (d.readable_summary || d.readableSummary || null) as string | null,
              readableHighlights: Array.isArray(d.readable_highlights)
                ? (d.readable_highlights as string[])
                : Array.isArray(d.readableHighlights)
                  ? (d.readableHighlights as string[])
                  : [],
              readableUpdatedAt: (d.readable_updated_at ||
                d.readableUpdatedAt ||
                null) as string | null,
              readableSourceLabel: (d.readable_source_label ||
                d.readableSourceLabel ||
                null) as string | null,
              domainContractVersion: Number(
                d.domain_contract_version ??
                  d.domainContractVersion ??
                  currentDomainContractVersion(String(d.domain_key || d.key || ""))
              ),
              readableSummaryVersion: Number(
                d.readable_summary_version ?? d.readableSummaryVersion ?? 0
              ),
              upgradedAt: (d.upgraded_at || d.upgradedAt || null) as string | null,
            })),
            totalAttributes: raw.total_attributes || raw.totalAttributes || 0,
            modelCompleteness: raw.model_completeness || raw.modelCompleteness || 0,
            modelVersion: raw.model_version || raw.modelVersion || CURRENT_PKM_MODEL_VERSION,
            storedModelVersion:
              raw.stored_model_version ||
              raw.storedModelVersion ||
              raw.model_version ||
              raw.modelVersion ||
              CURRENT_PKM_MODEL_VERSION,
            effectiveModelVersion:
              raw.effective_model_version ||
              raw.effectiveModelVersion ||
              raw.model_version ||
              raw.modelVersion ||
              CURRENT_PKM_MODEL_VERSION,
            targetModelVersion:
              raw.target_model_version || raw.targetModelVersion || CURRENT_PKM_MODEL_VERSION,
            currentPkmContractVersion:
              (raw.current_pkm_contract_version || raw.currentPkmContractVersion || null) as string | null,
            targetPkmContractVersion:
              (raw.target_pkm_contract_version || raw.targetPkmContractVersion || null) as string | null,
            currentReadableProjectionVersion:
              (raw.current_readable_projection_version ||
                raw.currentReadableProjectionVersion ||
                null) as string | null,
            targetReadableProjectionVersion:
              (raw.target_readable_projection_version ||
                raw.targetReadableProjectionVersion ||
                null) as string | null,
            upgradeStatus: raw.upgrade_status || raw.upgradeStatus || "current",
            upgradableDomains: Array.isArray(raw.upgradable_domains || raw.upgradableDomains)
              ? ((raw.upgradable_domains || raw.upgradableDomains) as Array<Record<string, unknown>>).map(
                  (domain) => {
                    const capabilities = domain.capabilities_applied || domain.capabilitiesApplied;
                    const blockers = domain.blocked_reasons || domain.blockedReasons;
                    return {
                    domain: String(domain.domain || ""),
                    currentDomainContractVersion: Number(
                      domain.current_domain_contract_version ??
                        domain.currentDomainContractVersion ??
                        1
                    ),
                    targetDomainContractVersion: Number(
                      domain.target_domain_contract_version ??
                        domain.targetDomainContractVersion ??
                        1
                    ),
                    currentReadableSummaryVersion: Number(
                      domain.current_readable_summary_version ??
                        domain.currentReadableSummaryVersion ??
                        0
                    ),
                    targetReadableSummaryVersion: Number(
                      domain.target_readable_summary_version ??
                        domain.targetReadableSummaryVersion ??
                        CURRENT_READABLE_SUMMARY_VERSION
                    ),
                    currentPkmContractVersion:
                      (domain.current_pkm_contract_version ||
                        domain.currentPkmContractVersion ||
                        null) as string | null,
                    targetPkmContractVersion:
                      (domain.target_pkm_contract_version ||
                        domain.targetPkmContractVersion ||
                        null) as string | null,
                    currentReadableProjectionVersion:
                      (domain.current_readable_projection_version ||
                        domain.currentReadableProjectionVersion ||
                        null) as string | null,
                    targetReadableProjectionVersion:
                      (domain.target_readable_projection_version ||
                        domain.targetReadableProjectionVersion ||
                        null) as string | null,
                    capabilitiesApplied: Array.isArray(capabilities) ? capabilities.map(String) : [],
                    blockedReasons: Array.isArray(blockers) ? blockers.map(String) : [],
                    upgradedAt: (domain.upgraded_at || domain.upgradedAt || null) as string | null,
                    needsUpgrade: Boolean(domain.needs_upgrade ?? domain.needsUpgrade),
                  };
                  }
                )
              : [],
            lastUpgradedAt:
              (raw.last_upgraded_at || raw.lastUpgradedAt || null) as string | null,
            suggestedDomains: raw.suggested_domains || raw.suggestedDomains || [],
            lastUpdated: raw.last_updated || raw.lastUpdated || null,
          };
        }
      } else {
        // Web: Use ApiService.apiFetch() for tri-flow compliance
        let metadataToken = await this.resolveMetadataAuthToken(vaultOwnerToken);
        requireCurrentSession();
        this.logMetadataRequest("network_fetch", {
          userId,
          cacheKey,
          authMode: metadataToken === vaultOwnerToken ? "vault_owner" : "firebase",
        });
        const fetchMetadataResponse = async (token?: string) =>
          ApiService.apiFetch(`${this.PKM_API_PREFIX}/metadata/${userId}`, {
            headers: {
              ...pkmClientVersionHeaders(),
              ...this.getAuthHeaders(token),
              ...(shouldBypassProxyCache ? { "Cache-Control": "no-cache" } : {}),
            },
            ...(options.allowCloudDuringLocalWorkspace
              ? { allowCloudDuringLocalWorkspace: true }
              : {}),
          });

        let response = await fetchMetadataResponse(metadataToken);
        if ((response.status === 401 || response.status === 403) && !vaultOwnerToken) {
          const refreshedToken = await this.resolveMetadataAuthToken(undefined, true);
          requireCurrentSession();
          if (refreshedToken) {
            metadataToken = refreshedToken;
            response = await fetchMetadataResponse(refreshedToken);
          }
        }

        // Background writes need current version authority, not a stale
        // display fallback. An authoritative 404 still means a new owner.
        if (options.allowStaleFallback === false && !response.ok && response.status !== 404) {
          throw new Error(`PKM metadata unavailable (HTTP ${response.status}).`);
        }
        // Handle 404 as valid "no data" response for new users
        if (response.status === 404) {
          result = this.emptyMetadata(userId);
        } else if (response.status === 401 || response.status === 403) {
          // Token may be missing/expired/revoked during startup transitions.
          // Fall back to the last known good metadata and avoid caching a false empty state.
          console.warn(
            `[PersonalKnowledgeModelService] Metadata unauthorized for ${userId}; using fallback state when available (${response.status})`
          );
          shouldCacheResult = false;
          if (!fallbackMetadata) {
            throw new Error("Your saved details are temporarily unavailable. Please try again.");
          }
          result = fallbackMetadata;
        } else if (response.status === 408 || response.status === 429 || response.status >= 500) {
          // Upstream timeout / temporary backend issue.
          // Fall back to the last known good metadata and avoid caching a false empty state.
          console.warn(
            `[PersonalKnowledgeModelService] Metadata temporarily unavailable for ${userId}; using fallback state when available (${response.status})`
          );
          shouldCacheResult = false;
          if (!fallbackMetadata) {
            throw new Error("Your saved details are temporarily unavailable. Please try again.");
          }
          result = fallbackMetadata;
        } else if (!response.ok) {
          // Any remaining non-OK status should fail open for dashboard bootstrap.
          // Preserve the last known good metadata instead of caching a false empty state.
          console.warn(
            `[PersonalKnowledgeModelService] Metadata request failed for ${userId}; using fallback state when available (${response.status})`
          );
          shouldCacheResult = false;
          if (!fallbackMetadata) {
            throw new Error("Your saved details are temporarily unavailable. Please try again.");
          }
          result = fallbackMetadata;
        } else {
          const data = await response.json();

          result = {
            userId: data.user_id,
            domains: (data.domains || []).map((d: Record<string, unknown>) => ({
              key: (d.domain_key || d.key) as string,
              displayName: (d.display_name || d.displayName) as string,
              icon: (d.icon_name || d.icon) as string,
              color: (d.color_hex || d.color) as string,
              attributeCount: (d.attribute_count || d.attributeCount) as number,
              summary: (d.summary || {}) as Record<string, unknown>,
              availableScopes: (d.available_scopes || []) as string[],
              lastUpdated: (d.last_updated || null) as string | null,
              readableSummary: (d.readable_summary || null) as string | null,
              readableHighlights: Array.isArray(d.readable_highlights)
                ? (d.readable_highlights as string[])
                : [],
              readableUpdatedAt: (d.readable_updated_at || null) as string | null,
              readableSourceLabel: (d.readable_source_label || null) as string | null,
              domainContractVersion: Number(
                d.domain_contract_version ??
                  currentDomainContractVersion(String(d.domain_key || d.key || ""))
              ),
              readableSummaryVersion: Number(d.readable_summary_version ?? 0),
              upgradedAt: (d.upgraded_at || null) as string | null,
            })),
            totalAttributes: data.total_attributes || 0,
            modelCompleteness: data.model_completeness || 0,
            modelVersion: data.model_version || CURRENT_PKM_MODEL_VERSION,
            storedModelVersion:
              data.stored_model_version ??
              data.model_version ??
              CURRENT_PKM_MODEL_VERSION,
            effectiveModelVersion:
              data.effective_model_version ??
              data.model_version ??
              CURRENT_PKM_MODEL_VERSION,
            targetModelVersion: data.target_model_version || CURRENT_PKM_MODEL_VERSION,
            currentPkmContractVersion: (data.current_pkm_contract_version || null) as string | null,
            targetPkmContractVersion: (data.target_pkm_contract_version || null) as string | null,
            currentReadableProjectionVersion:
              (data.current_readable_projection_version || null) as string | null,
            targetReadableProjectionVersion:
              (data.target_readable_projection_version || null) as string | null,
            upgradeStatus: data.upgrade_status || "current",
            upgradableDomains: Array.isArray(data.upgradable_domains)
              ? (data.upgradable_domains as Array<Record<string, unknown>>).map((domain) => {
                  const capabilities = domain.capabilities_applied;
                  const blockers = domain.blocked_reasons;
                  return {
                  domain: String(domain.domain || ""),
                  currentDomainContractVersion: Number(
                    domain.current_domain_contract_version ?? 1
                  ),
                  targetDomainContractVersion: Number(
                    domain.target_domain_contract_version ?? 1
                  ),
                  currentReadableSummaryVersion: Number(
                    domain.current_readable_summary_version ?? 0
                  ),
                  targetReadableSummaryVersion: Number(
                    domain.target_readable_summary_version ?? CURRENT_READABLE_SUMMARY_VERSION
                  ),
                  currentPkmContractVersion:
                    (domain.current_pkm_contract_version || null) as string | null,
                  targetPkmContractVersion:
                    (domain.target_pkm_contract_version || null) as string | null,
                  currentReadableProjectionVersion:
                    (domain.current_readable_projection_version || null) as string | null,
                  targetReadableProjectionVersion:
                    (domain.target_readable_projection_version || null) as string | null,
                  capabilitiesApplied: Array.isArray(capabilities) ? capabilities.map(String) : [],
                  blockedReasons: Array.isArray(blockers) ? blockers.map(String) : [],
                  upgradedAt: (domain.upgraded_at || null) as string | null,
                  needsUpgrade: Boolean(domain.needs_upgrade),
                };
                })
              : [],
            lastUpgradedAt: (data.last_upgraded_at || null) as string | null,
            suggestedDomains: data.suggested_domains || [],
            lastUpdated: data.last_updated,
          };
        }
      }

      requireCurrentSession();
      if (shouldCacheResult && isVaultSessionEpochCurrent(vaultEpoch) && mutation === currentPkmInvalidationEpoch(userId)) {
        cache.set(cacheKey, result, CACHE_TTL.MEDIUM);
      }

      return result;
    })();

    this.metadataInflight.set(dedupeKey, request);
    try {
      return await request;
    } finally {
      if (this.metadataInflight.get(dedupeKey) === request) {
        this.metadataInflight.delete(dedupeKey);
      }
    }
  }

  /**
   * Store domain data (NEW blob-based architecture).
   *
   * This is the NEW method for storing user information following BYOK principles.
   * Client encrypts entire domain object and backend stores only ciphertext.
   *
   * @param params.userId - User's ID
   * @param params.domain - Domain key (e.g., "financial", "food")
   * @param params.encryptedBlob - Pre-encrypted data from client
   * @param params.summary - Non-sensitive metadata for pkm_index
   */
  /**
   * The light writer-versus-scope check at the last client step before the
   * network, for the paths that do not go through PkmWriteCoordinator's value
   * diff: the Wallet service and the runtime-secret commits. Judges the plan's
   * declared scope against contracts/pkm/reserved-branches.v1.json; throws
   * ReservedBranchWriteBlocked in enforce mode, counts nothing otherwise.
   */
  private static assertReservedWriterMayWrite(params: {
    domain: string;
    mutationPlan?: PkmMutationPlanV2;
    locationFinalizeAuthorization?: LocationPkmFinalizeAuthorizationV1;
    kycReplyAuthorization?: KycReplyAuthorizationV1;
  }): void {
    if (RESERVED_ENFORCEMENT_MODE !== "enforce" || !params.mutationPlan) return;
    // The declared scope only. A merged save's structure decision lists every
    // branch of the whole domain, changed or not, so judging it refused chat
    // saves into an agent_memory sibling. Coordinator writes also get the
    // value diff; the server judges structure paths against the stored manifest.
    const refusals = evaluateReservedWrite({
      domain: params.domain,
      paths: [params.mutationPlan.proposed_scope],
      writerId: params.mutationPlan.writer_id,
      authorizationMode: params.mutationPlan.confirmation_receipt.authorization_mode,
      capabilities: [
        ...(params.locationFinalizeAuthorization ? ["location_finalize_authorization"] : []),
        ...(params.kycReplyAuthorization ? ["information_request_id"] : []),
      ],
    });
    if (refusals.length) throw new ReservedBranchWriteBlocked(refusals);
  }

  static async storeDomainData(params: {
    userId: string;
    domain: string;
    encryptedBlob: EncryptedValue;
    summary: Record<string, unknown>;
    structureDecision?: Record<string, unknown>;
    manifest?: DomainManifest;
    writeProjections?: PkmWriteProjection[];
    portfolioData?: CachedPortfolioData;
    domainData?: Record<string, unknown>;
    expectedDataVersion?: number;
    upgradeContext?: PkmUpgradeContext;
    preservationReceipt?: PreservationReceiptV1;
    mutationPlan?: PkmMutationPlanV2;
    locationFinalizeAuthorization?: LocationPkmFinalizeAuthorizationV1;
    kycReplyAuthorization?: KycReplyAuthorizationV1;
    beforeEffect?: () => Promise<void>;
    mayPublish?: () => boolean;
    syncCheckpoint?: PkmSyncCheckpointMetadata;
    vaultOwnerToken?: string;
    allowCloudDuringLocalWorkspace?: boolean;
  }): Promise<StoreDomainDataResult> {
    this.assertReservedWriterMayWrite(params);
    const storageManifest = params.domainData && params.manifest
      ? bindPkmManifestStorageRouting(params.domainData, params.manifest)
      : params.manifest;
    const metadataTimestamp = new Date().toISOString();
    const normalizedSummary: Record<string, unknown> = {
      ...params.summary,
      domain_contract_version:
        Number(params.summary.domain_contract_version) || currentDomainContractVersion(params.domain),
      readable_summary_version:
        Number(params.summary.readable_summary_version) || CURRENT_READABLE_SUMMARY_VERSION,
      pkm_contract_version: this.normalizeSemanticVersion(
        params.summary.pkm_contract_version || params.manifest?.pkm_contract_version
      ),
      readable_projection_version: this.normalizeSemanticVersion(
        params.summary.readable_projection_version || params.manifest?.readable_projection_version
      ),
      upgraded_at:
        typeof params.summary.upgraded_at === "string" && params.summary.upgraded_at.trim().length > 0
          ? params.summary.upgraded_at
          : metadataTimestamp,
    };
    const manifestSummaryProjection = params.manifest?.summary_projection || {};
    const normalizedManifest: DomainManifest | undefined = storageManifest
      ? {
          ...storageManifest,
          domain_contract_version:
            Number(storageManifest.domain_contract_version) ||
            currentDomainContractVersion(params.domain),
          readable_summary_version:
            Number(storageManifest.readable_summary_version) ||
            CURRENT_READABLE_SUMMARY_VERSION,
          pkm_contract_version: this.normalizeSemanticVersion(
            storageManifest.pkm_contract_version
          ),
          readable_projection_version: this.normalizeSemanticVersion(
            storageManifest.readable_projection_version
          ),
          upgraded_at:
            typeof storageManifest.upgraded_at === "string" &&
            storageManifest.upgraded_at.trim().length > 0
              ? storageManifest.upgraded_at
              : metadataTimestamp,
          summary_projection: {
            ...manifestSummaryProjection,
            domain_contract_version:
              Number(manifestSummaryProjection.domain_contract_version) ||
              Number(storageManifest.domain_contract_version) ||
              currentDomainContractVersion(params.domain),
            readable_summary_version:
              Number(manifestSummaryProjection.readable_summary_version) ||
              Number(storageManifest.readable_summary_version) ||
              CURRENT_READABLE_SUMMARY_VERSION,
            pkm_contract_version: this.normalizeSemanticVersion(
              manifestSummaryProjection.pkm_contract_version ||
                storageManifest.pkm_contract_version
            ),
            readable_projection_version: this.normalizeSemanticVersion(
              manifestSummaryProjection.readable_projection_version ||
                storageManifest.readable_projection_version
            ),
            upgraded_at:
              typeof manifestSummaryProjection.upgraded_at === "string" &&
              manifestSummaryProjection.upgraded_at.trim().length > 0
                ? manifestSummaryProjection.upgraded_at
                : metadataTimestamp,
          },
        }
      : undefined;

    if (Capacitor.isNativePlatform()) {
      await params.beforeEffect?.();
      if (params.mayPublish && !params.mayPublish()) throw new DOMException("The effect session changed.", "AbortError");
      const result = await HushhPersonalKnowledgeModel.storeDomainData({
        userId: params.userId,
        domain: params.domain,
        encryptedBlob: {
          ciphertext: params.encryptedBlob.ciphertext,
          iv: params.encryptedBlob.iv,
          tag: params.encryptedBlob.tag,
          algorithm: params.encryptedBlob.algorithm || "aes-256-gcm",
          segments: params.encryptedBlob.segments,
        },
        summary: normalizedSummary,
        structureDecision: params.structureDecision,
        manifest: normalizedManifest,
        writeProjections: params.writeProjections,
        expectedDataVersion: params.expectedDataVersion,
        upgradeContext: params.upgradeContext,
        preservationReceipt: params.preservationReceipt,
        mutationPlan: params.mutationPlan,
        locationFinalizeAuthorization: params.locationFinalizeAuthorization ? locationFinalizeWire(params.locationFinalizeAuthorization) : undefined,
        kycReplyAuthorization: params.kycReplyAuthorization,
        syncCheckpoint: params.syncCheckpoint,
        vaultOwnerToken: this.getVaultOwnerToken(params.vaultOwnerToken),
      });

      const resolvedDataVersion =
        typeof result.dataVersion === "number" ? result.dataVersion : undefined;
      const resolvedUpdatedAt =
        typeof result.updatedAt === "string" ? result.updatedAt : undefined;
      const resolvedMessage =
        typeof result.message === "string" ? result.message : undefined;

      // Invalidate caches after successful native store
      if (result.success && !result.idempotentReplay && (params.mayPublish?.() ?? true)) {
        const enrichedEncryptedBlob: EncryptedUserBlob = {
          ...params.encryptedBlob,
          dataVersion: resolvedDataVersion,
          updatedAt: resolvedUpdatedAt,
        };
        CacheSyncService.onPkmDomainStored(params.userId, params.domain, {
          portfolioData: params.portfolioData,
          domainData: params.domainData,
          encryptedBlob: enrichedEncryptedBlob,
          domainSummary: normalizedSummary,
          metadataTimestamp,
        });
      }

      return {
        success: result.success,
        idempotentReplay: result.idempotentReplay,
        conflict: result.conflict === true,
        message: resolvedMessage,
        dataVersion: resolvedDataVersion,
        updatedAt: resolvedUpdatedAt,
        manifestRevision: result.manifestRevision,
        commitId: result.commitId,
        locationRunRevision: result.locationRunRevision,
        locationPlaceReceiptId: result.locationPlaceReceiptId,
        archivedRevisionId: result.archivedRevisionId,
        preservationReceipt: result.preservationReceipt,
      };
    }

    const payload: Record<string, unknown> = {
      user_id: params.userId,
      domain: params.domain,
      encrypted_blob: {
        ciphertext: params.encryptedBlob.ciphertext,
        iv: params.encryptedBlob.iv,
        tag: params.encryptedBlob.tag,
        algorithm: params.encryptedBlob.algorithm || "aes-256-gcm",
        segments: params.encryptedBlob.segments,
      },
      summary: normalizedSummary,
      structure_decision: params.structureDecision,
      manifest: normalizedManifest,
      write_projections: (params.writeProjections || []).map((projection) => ({
        projection_type: projection.projectionType,
        projection_version: projection.projectionVersion || 1,
        payload: projection.payload,
      })),
      mutation_plan: params.mutationPlan,
      location_finalize_authorization: params.locationFinalizeAuthorization ? locationFinalizeWire(params.locationFinalizeAuthorization) : undefined,
      kyc_reply_authorization: params.kycReplyAuthorization,
    };
    if (Number.isFinite(params.expectedDataVersion)) {
      payload.expected_data_version = Math.max(0, Number(params.expectedDataVersion));
    }
    if (params.upgradeContext?.runId) {
      payload.upgrade_claim = {
        schema_version: params.upgradeContext.schemaVersion,
        claim_id: params.upgradeContext.claimId,
        commit_id: params.upgradeContext.commitId,
        owner_user_id: params.upgradeContext.ownerUserId,
        run_id: params.upgradeContext.runId,
        domain: params.upgradeContext.domain,
        source_content_revision: params.upgradeContext.sourceContentRevision,
        source_manifest_revision: params.upgradeContext.sourceManifestRevision,
        target_domain_contract_version: params.upgradeContext.targetDomainContractVersion,
        target_readable_summary_version: params.upgradeContext.targetReadableSummaryVersion,
        target_pkm_contract_version: params.upgradeContext.targetPkmContractVersion,
        target_readable_projection_version:
          params.upgradeContext.targetReadableProjectionVersion,
        expires_at: params.upgradeContext.expiresAt,
        mode: params.upgradeContext.mode,
      };
      if (!params.preservationReceipt) {
        throw new Error("A preservation receipt is required for a PKM upgrade write.");
      }
      payload.preservation_receipt = {
        schema_version: params.preservationReceipt.schemaVersion,
        total_source_occurrences: params.preservationReceipt.totalSourceOccurrences,
        preserved: params.preservationReceipt.preserved,
        moved: params.preservationReceipt.moved,
        equal_value_deduplicated: params.preservationReceipt.equalValueDeduplicated,
        quarantined: params.preservationReceipt.quarantined,
        rejected: params.preservationReceipt.rejected,
        complete: params.preservationReceipt.complete,
      };
    }
    if (params.syncCheckpoint) {
      payload.sync_checkpoint = {
        schema_version: params.syncCheckpoint.schemaVersion,
        checkpoint_key: params.syncCheckpoint.checkpointKey,
        domain: params.syncCheckpoint.domain,
        source: params.syncCheckpoint.source,
        attempt: params.syncCheckpoint.attempt,
        expected_data_version: params.syncCheckpoint.expectedDataVersion,
        result_data_version: params.syncCheckpoint.resultDataVersion,
        current_manifest_version: params.syncCheckpoint.currentManifestVersion,
        target_manifest_version: params.syncCheckpoint.targetManifestVersion,
        upgraded_in_session: params.syncCheckpoint.upgradedInSession,
        conflict_retry: params.syncCheckpoint.conflictRetry,
        upgrade_run_id: params.syncCheckpoint.upgradeRunId,
      };
    }

    // Web: Use ApiService.apiFetch() for tri-flow compliance
    await params.beforeEffect?.();
    const response = await ApiService.apiFetch(`${this.PKM_API_PREFIX}/store-domain`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...this.getAuthHeaders(params.vaultOwnerToken),
      },
      body: JSON.stringify(payload),
      beforeDispatch: params.beforeEffect,
      isEffectCurrent: params.mayPublish,
      ...(params.allowCloudDuringLocalWorkspace
        ? { allowCloudDuringLocalWorkspace: true }
        : {}),
    });

    if (!response.ok) {
      if (response.status === 409) {
        let conflictPayload: unknown = null;
        try {
          conflictPayload = await response.json();
        } catch {
          // Ignore JSON parse errors and use a default conflict payload.
        }
        const detail =
          conflictPayload &&
          typeof conflictPayload === "object" &&
          "detail" in conflictPayload
            ? (conflictPayload as { detail?: unknown }).detail
            : conflictPayload;
        const detailRecord =
          detail && typeof detail === "object" ? (detail as Record<string, unknown>) : null;
        return {
          success: false,
          conflict: true,
          message:
            (detailRecord && typeof detailRecord.message === "string"
              ? detailRecord.message
              : null) ?? "PKM version conflict.",
          dataVersion:
            detailRecord && typeof detailRecord.current_data_version === "number"
              ? detailRecord.current_data_version
              : undefined,
          updatedAt:
            detailRecord && typeof detailRecord.updated_at === "string"
              ? detailRecord.updated_at
              : undefined,
        };
      }
      // The REQUEST payload contains encrypted material plus sensitive
      // manifest and summary metadata -- never copy that (or anything that
      // might echo it) into browser logs, error overlays, Feed, or
      // telemetry. The RESPONSE body on a non-409 failure is our own route's
      // structured error (a fixed code + message, e.g. PKM_STORE_DOMAIN_FAILED
      // / PKM_MUTATION_PLAN_INVALID / PKM_CONFIRMATION_REQUIRED), not an echo
      // of the request, so it's safe to read and surface -- and the only way
      // a bare "500"/"422" reaching the console (as it did before this) is
      // ever diagnosable without pulling server logs.
      let errorDetailPayload: unknown = null;
      try {
        errorDetailPayload = await response.json();
      } catch {
        // Ignore JSON parse errors and fall back to the bare status below.
      }
      const errorDetail =
        errorDetailPayload &&
        typeof errorDetailPayload === "object" &&
        "detail" in errorDetailPayload
          ? (errorDetailPayload as { detail?: unknown }).detail
          : errorDetailPayload;
      const errorDetailRecord =
        errorDetail && typeof errorDetail === "object" && !Array.isArray(errorDetail)
          ? (errorDetail as Record<string, unknown>)
          : null;
      let errorCode =
        errorDetailRecord && typeof errorDetailRecord.code === "string"
          ? errorDetailRecord.code
          : undefined;
      let errorMessage =
        errorDetailRecord && typeof errorDetailRecord.message === "string"
          ? errorDetailRecord.message
          : undefined;
      // FastAPI's OWN request-validation failures (a pydantic model on
      // StoreDomainRequest rejecting the body, e.g. structure_decision's
      // json_paths max_length cap) never reach our route code, so they carry
      // none of the {code, message} shape above -- `detail` is instead a
      // list of {loc, msg, type}. Read the first entry rather than falling
      // back to a bare status: this is exactly the shape a manifest that's
      // grown past the path cap fails with.
      if (!errorCode && !errorMessage && Array.isArray(errorDetail) && errorDetail.length > 0) {
        const firstError = errorDetail[0];
        if (firstError && typeof firstError === "object") {
          const record = firstError as Record<string, unknown>;
          errorCode = typeof record.type === "string" ? record.type : undefined;
          const loc = Array.isArray(record.loc)
            ? record.loc.filter((part) => typeof part === "string" || typeof part === "number").join(".")
            : undefined;
          const msg = typeof record.msg === "string" ? record.msg : undefined;
          errorMessage = [loc, msg].filter(Boolean).join(": ") || undefined;
        }
      }
      throw new PkmStoreDomainError(response.status,
        `Failed to store domain data: ${response.status}` +
          (errorCode || errorMessage
            ? ` - ${[errorCode, errorMessage].filter(Boolean).join(": ")}`
            : ""),
      );
    }

    const data = (await response.json()) as Record<string, unknown>;
    const resolvedDataVersion =
      typeof data.data_version === "number" ? data.data_version : undefined;
    const resolvedUpdatedAt = typeof data.updated_at === "string" ? data.updated_at : undefined;
    const resolvedMessage = typeof data.message === "string" ? data.message : undefined;
    const enrichedEncryptedBlob: EncryptedUserBlob = {
      ...params.encryptedBlob,
      dataVersion: resolvedDataVersion,
      updatedAt: resolvedUpdatedAt,
    };

    // Invalidate caches after successful store
    if (data.success !== false && data.idempotent_replay !== true && (params.mayPublish?.() ?? true)) CacheSyncService.onPkmDomainStored(params.userId, params.domain, {
      portfolioData: params.portfolioData,
      domainData: params.domainData,
      encryptedBlob: enrichedEncryptedBlob,
      domainSummary: normalizedSummary,
      metadataTimestamp,
    });

    return {
      success: data.success !== false,
      idempotentReplay: data.idempotent_replay === true,
      conflict: data.conflict === true,
      message: resolvedMessage,
      dataVersion: resolvedDataVersion,
      updatedAt: resolvedUpdatedAt,
      manifestRevision:
        typeof data.manifest_revision === "number" ? data.manifest_revision : undefined,
      commitId: typeof data.commit_id === "string" ? data.commit_id : undefined,
      locationRunRevision: typeof data.location_run_revision === "number" ? data.location_run_revision : undefined,
      locationPlaceReceiptId: typeof data.location_place_receipt_id === "string" ? data.location_place_receipt_id : undefined,
      archivedRevisionId:
        typeof data.archived_revision_id === "string" ? data.archived_revision_id : undefined,
      preservationReceipt:
        data.preservation_receipt && typeof data.preservation_receipt === "object"
          ? {
              schemaVersion: "pkm_preservation_receipt.v1",
              totalSourceOccurrences: Number(
                (data.preservation_receipt as Record<string, unknown>)
                  .total_source_occurrences || 0
              ),
              preserved: Number(
                (data.preservation_receipt as Record<string, unknown>).preserved || 0
              ),
              moved: Number((data.preservation_receipt as Record<string, unknown>).moved || 0),
              equalValueDeduplicated: Number(
                (data.preservation_receipt as Record<string, unknown>)
                  .equal_value_deduplicated || 0
              ),
              quarantined: Number(
                (data.preservation_receipt as Record<string, unknown>).quarantined || 0
              ),
              rejected: Number(
                (data.preservation_receipt as Record<string, unknown>).rejected || 0
              ),
              complete:
                (data.preservation_receipt as Record<string, unknown>).complete === true,
            }
          : undefined,
    };
  }

  /**
   * Get available scopes for a user (MCP discovery).
   */
  private static availableScopesInflight = new Map<string, Promise<ScopeDiscovery>>();

  static peekAvailableScopes(userId: string): ScopeDiscovery | null {
    if (!userId) return null;
    const snap = CacheService.getInstance().peek<{
      vaultEpoch: number;
      consentEpoch: number;
      discovery: ScopeDiscovery;
    }>(CacheSyncService.availableScopesCacheKey(userId));
    if (!snap?.isFresh || !isVaultSessionEpochCurrent(snap.data.vaultEpoch) ||
        snap.data.consentEpoch !== currentConsentInvalidationEpoch(userId)) {
      return null;
    }
    return snap.data.discovery;
  }

  static async getAvailableScopes(
    userId: string,
    vaultOwnerToken?: string,
    options?: { force?: boolean },
  ): Promise<ScopeDiscovery> {
    const vaultEpoch = snapshotVaultSessionEpoch();
    const consentEpoch = currentConsentInvalidationEpoch(userId);
    const assertCurrent = () => {
      if (!isVaultSessionEpochCurrent(vaultEpoch) ||
          currentConsentInvalidationEpoch(userId) !== consentEpoch) {
        throw new DOMException("Scope discovery changed.", "AbortError");
      }
    };
    const inflightKey = `${userId}:${vaultEpoch}:${consentEpoch}`;
    if (!options?.force) {
      const cached = this.peekAvailableScopes(userId);
      if (cached) return cached;
      const existing = this.availableScopesInflight.get(inflightKey);
      if (existing) {
        const result = await existing;
        assertCurrent();
        return result;
      }
    }
    const job = (async (): Promise<ScopeDiscovery> => {
      let discovery: ScopeDiscovery;
      if (Capacitor.isNativePlatform()) {
        const nativeResult = await HushhPersonalKnowledgeModel.getAvailableScopes({
          userId,
          vaultOwnerToken: this.getVaultOwnerToken(vaultOwnerToken),
        });

        const raw = nativeResult as any;
        discovery = {
          userId: raw.user_id || raw.userId || userId,
          availableDomains: (raw.available_domains || raw.availableDomains || []).map(
            (d: Record<string, unknown>) => ({
              domain: d.domain as string,
              displayName: (d.display_name || d.displayName) as string,
              scopes: (d.scopes || []) as string[],
            })
          ),
          allScopes: raw.all_scopes || raw.allScopes || [],
          wildcardScopes: raw.wildcard_scopes || raw.wildcardScopes || [],
          scopeEntries: raw.scope_entries || raw.scopeEntries || [],
        };
      } else {
        // Web: Use ApiService.apiFetch() for tri-flow compliance
        const response = await ApiService.apiFetch(`${this.PKM_API_PREFIX}/scopes/${userId}`, {
          headers: this.getAuthHeaders(vaultOwnerToken),
        });

        if (!response.ok) {
          throw new Error(`Failed to get scopes: ${response.status}`);
        }

        const data = await response.json();
        const rawScopes: string[] = Array.isArray(data.scopes)
          ? data.scopes
          : Array.isArray(data.all_scopes)
            ? data.all_scopes
            : [];
        const groupedDomains = new Map<string, string[]>();
        for (const scope of rawScopes) {
          const match = /^attr\.([a-zA-Z0-9_]+)/.exec(scope);
          if (!match) continue;
          const domain = match[1] ?? "";
          if (!domain) continue;
          const existing = groupedDomains.get(domain) || [];
          existing.push(scope);
          groupedDomains.set(domain, existing);
        }

        discovery = {
          userId: data.user_id,
          availableDomains:
            data.available_domains ||
            [...groupedDomains.entries()].map(([domain, scopes]) => ({
              domain,
              displayName: domain.replace(/_/g, " ").replace(/\b\w/g, (m) => m.toUpperCase()),
              scopes,
            })),
          allScopes: rawScopes,
          wildcardScopes:
            data.wildcard_scopes ||
            rawScopes.filter(
              (scope) => scope === "pkm.read" || scope.endsWith(".*")
            ),
          scopeEntries: Array.isArray(data.scope_entries) ? data.scope_entries : undefined,
        };
      }
      assertCurrent();
      CacheService.getInstance().set(
        CacheSyncService.availableScopesCacheKey(userId),
        { vaultEpoch, consentEpoch, discovery },
        CACHE_TTL.MEDIUM,
      );
      return discovery;
    })().finally(() => {
      if (this.availableScopesInflight.get(inflightKey) === job) {
        this.availableScopesInflight.delete(inflightKey);
      }
    });
    this.availableScopesInflight.set(inflightKey, job);
    const result = await job;
    assertCurrent();
    return result;
  }

  /**
   * Whether each of the owner's own writes already committed, in order.
   * Owner-scoped on the server; the answer is existence and the committed
   * revision only. Used when a write's response never arrived.
   */
  static async lookupMutationCommits(params: {
    userId: string;
    vaultOwnerToken: string;
    commits: ReadonlyArray<{ domain: string; planId: string }>;
  }): Promise<Array<{ exists: boolean; dataVersion: number | null }>> {
    if (!params.commits.length) return [];
    const response = await ApiService.apiFetch(`${this.PKM_API_PREFIX}/commits/lookup`, {
      method: "POST",
      headers: { ...this.getAuthHeaders(params.vaultOwnerToken), "Content-Type": "application/json" },
      body: JSON.stringify({
        user_id: params.userId,
        commits: params.commits.map((commit) => ({ domain: commit.domain, plan_id: commit.planId })),
      }),
    });
    if (!response.ok) {
      throw new Error("Saved details could not be confirmed. Try again.");
    }
    const payload = (await response.json()) as { commits?: Array<{ exists?: unknown; data_version?: unknown }> };
    const rows = Array.isArray(payload.commits) ? payload.commits : [];
    if (rows.length !== params.commits.length || rows.some(row => typeof row?.exists !== "boolean")) {
      throw new Error("Saved details could not be confirmed. Try again.");
    }
    return params.commits.map((_, index) => {
      const row = rows[index];
      const version = row?.data_version;
      return {
        exists: row?.exists === true,
        dataVersion: typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : null,
      };
    });
  }

  static async getMutationSharingImpact(params: {
    userId: string;
    domain: string;
    scopePath: string;
    vaultOwnerToken: string;
  }): Promise<PkmMutationSharingImpact> {
    const query = new URLSearchParams({ scope_path: params.scopePath });
    const response = await ApiService.apiFetch(
      `${this.PKM_API_PREFIX}/memory/mutation-impact/${encodeURIComponent(params.userId)}/${encodeURIComponent(params.domain)}?${query}`,
      { headers: this.getAuthHeaders(params.vaultOwnerToken) }
    );
    if (!response.ok) {
      throw new Error("Current sharing could not be verified. Refresh and try again.");
    }
    return parsePkmSharingImpact(await response.json());
  }

  static async getDomainManifest(
    userId: string,
    domain: string,
    vaultOwnerToken?: string,
    force = false,
    allowCloudDuringLocalWorkspace = false,
  ): Promise<DomainManifest | null> {
    const cache = CacheService.getInstance();
    const cacheKey = CACHE_KEYS.DOMAIN_MANIFEST(userId, domain);
    if (!force) {
      const cachedSnapshot = cache.peek<DomainManifest | null>(cacheKey);
      if (cachedSnapshot) {
        return cachedSnapshot.data;
      }
    } else {
      cache.invalidate(cacheKey);
    }

    const dedupeKey = this.inflightKey([
      "domain_manifest",
      userId,
      domain,
      vaultOwnerToken ? "vault_owner" : "anonymous",
      force ? "force" : "cached",
    ]);
    const existingRequest = this.domainManifestInflight.get(dedupeKey);
    if (existingRequest) {
      return existingRequest;
    }

    const request = (async (): Promise<DomainManifest | null> => {
      const route = `${this.PKM_API_PREFIX}/manifest/${userId}/${domain}`;
      const response = await ApiService.apiFetch(route, {
        headers: this.getAuthHeaders(vaultOwnerToken),
        ...(allowCloudDuringLocalWorkspace ? { allowCloudDuringLocalWorkspace: true } : {}),
      });

      if (!response.ok) {
        if (response.status === 404) {
          cache.set(cacheKey, null, CACHE_TTL.SHORT);
          return null;
        }
        let detail: string | null = null;
        try {
          const contentType = response.headers.get("content-type") || "";
          if (contentType.includes("application/json")) {
            detail = this.extractResponseDetail(await response.json());
          } else {
            detail = this.extractResponseDetail(await response.text());
          }
        } catch {
          detail = null;
        }
        throw new PkmDomainManifestError({
          status: response.status,
          detail,
          correlationId: response.headers.get("x-correlation-id"),
          requestId: response.headers.get("x-request-id"),
          traceId:
            response.headers.get("x-cloud-trace-context") ||
            response.headers.get("x-trace-id"),
          route,
          userId,
          domain,
        });
      }

      const manifest = (await response.json()) as DomainManifest;
      cache.set(cacheKey, manifest, CACHE_TTL.MEDIUM);
      return manifest;
    })();

    this.domainManifestInflight.set(dedupeKey, request);
    try {
      return await request;
    } finally {
      if (this.domainManifestInflight.get(dedupeKey) === request) {
        this.domainManifestInflight.delete(dedupeKey);
      }
    }
  }

  /**
   * Get the full encrypted PKM blob for a user.
   */
  static async getEncryptedData(
    userId: string,
    vaultOwnerToken?: string,
    allowCloudDuringLocalWorkspace = false,
  ): Promise<EncryptedUserBlob | null> {
    const cache = CacheService.getInstance();
    const cacheKey = CACHE_KEYS.PKM_BLOB(userId);
    const cached = cache.get<EncryptedUserBlob>(cacheKey);
    if (cached) {
      return cached;
    }

    const dedupeKey = this.inflightKey([
      "encrypted_blob",
      userId,
      Capacitor.isNativePlatform() ? "native" : "web",
      vaultOwnerToken ? "vault_owner" : "anonymous",
    ]);
    const existingRequest = this.encryptedDataInflight.get(dedupeKey);
    if (existingRequest) {
      return existingRequest;
    }

    const request = (async (): Promise<EncryptedUserBlob | null> => {
      let result: EncryptedUserBlob | null = null;

      if (Capacitor.isNativePlatform()) {
        let nativeResult: Awaited<
          ReturnType<typeof HushhPersonalKnowledgeModel.getEncryptedData>
        > | null = null;
        try {
          nativeResult = await HushhPersonalKnowledgeModel.getEncryptedData({
            userId,
            vaultOwnerToken: this.getVaultOwnerToken(vaultOwnerToken),
          });
        } catch (error) {
          // Fresh user (backend 404 "No data found for user") -> no blob yet.
          // Mirror the web branch's null return; other errors keep propagating.
          if (PersonalKnowledgeModelService.isNativeNoDataError(error)) {
            return null;
          }
          throw error;
        }
        if (nativeResult?.ciphertext && nativeResult?.iv && nativeResult?.tag) {
           
          const raw = nativeResult as any;
          result = {
            ciphertext: raw.ciphertext,
            iv: raw.iv,
            tag: raw.tag,
            algorithm: raw.algorithm || "aes-256-gcm",
            dataVersion:
              typeof raw.data_version === "number"
                ? raw.data_version
                : typeof raw.dataVersion === "number"
                  ? raw.dataVersion
                  : undefined,
            updatedAt:
              typeof raw.updated_at === "string"
                ? raw.updated_at
                : typeof raw.updatedAt === "string"
                  ? raw.updatedAt
                  : undefined,
          };
        }
      } else {
        const response = await ApiService.apiFetch(`${this.PKM_API_PREFIX}/data/${userId}`, {
          headers: this.getAuthHeaders(vaultOwnerToken),
          ...(allowCloudDuringLocalWorkspace ? { allowCloudDuringLocalWorkspace: true } : {}),
        });

        if (!response.ok) {
          if (response.status === 404) {
            return null;
          }
          throw new Error(`Failed to get encrypted data: ${response.status}`);
        }

        const data = await response.json();
        if (data?.ciphertext && data?.iv && data?.tag) {
          result = {
            ciphertext: data.ciphertext,
            iv: data.iv,
            tag: data.tag,
            algorithm: data.algorithm || "aes-256-gcm",
            dataVersion: typeof data.data_version === "number" ? data.data_version : undefined,
            updatedAt: typeof data.updated_at === "string" ? data.updated_at : undefined,
          };
        }
      }

      if (result) {
        cache.set(cacheKey, result, CACHE_TTL.SESSION);
      } else {
        cache.invalidate(cacheKey);
      }
      return result;
    })();

    this.encryptedDataInflight.set(dedupeKey, request);
    try {
      return await request;
    } finally {
      if (this.encryptedDataInflight.get(dedupeKey) === request) {
        this.encryptedDataInflight.delete(dedupeKey);
      }
    }
  }

  static async updateScopeExposure(params: {
    userId: string;
    domain: string;
    changes: PkmScopeExposureChange[];
    expectedManifestVersion?: number;
    revokeMatchingActiveGrants?: boolean;
    vaultOwnerToken?: string;
    beforeEffect?: () => Promise<void>;
    mayPublish?: () => boolean;
  }): Promise<PkmScopeExposureResult> {
    if (params.beforeEffect) await params.beforeEffect();
    const response = await ApiService.apiFetch(
      `${this.PKM_API_PREFIX}/domains/${encodeURIComponent(params.domain)}/scope-exposure`,
      {
        method: "POST",
        beforeDispatch: params.beforeEffect,
        isEffectCurrent: params.mayPublish,
        headers: {
          "Content-Type": "application/json",
          ...this.getAuthHeaders(params.vaultOwnerToken),
        },
        body: JSON.stringify({
          user_id: params.userId,
          expected_manifest_version: params.expectedManifestVersion,
          revoke_matching_active_grants: params.revokeMatchingActiveGrants !== false,
          changes: params.changes.map((change) => ({
            scope_handle: change.scopeHandle,
            top_level_scope_path: change.topLevelScopePath,
            exposure_enabled:
              typeof change.exposureEnabled === "boolean"
                ? change.exposureEnabled
                : change.visibilityPosture
                  ? change.visibilityPosture !== "private"
                  : undefined,
            visibility_posture: change.visibilityPosture,
          })),
        }),
      }
    );

    if (!response.ok) {
      let payload: unknown = null;
      let detail: string | null = null;
      let currentManifestVersion: number | undefined;
      try {
        const contentType = response.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
          payload = await response.json();
          detail = this.extractResponseDetail(payload);
          if (
            payload &&
            typeof payload === "object" &&
            typeof (payload as Record<string, unknown>).detail === "object"
          ) {
            const nested = (payload as Record<string, unknown>).detail as Record<string, unknown>;
            if (typeof nested.current_manifest_version === "number") {
              currentManifestVersion = nested.current_manifest_version;
            }
          }
        } else {
          detail = await response.text();
        }
      } catch {
        detail = null;
      }
      throw new PkmScopeExposureError({
        status: response.status,
        detail,
        currentManifestVersion,
      });
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const manifest =
      payload.manifest && typeof payload.manifest === "object"
        ? (payload.manifest as DomainManifest)
        : null;
    if (params.mayPublish?.() === false) {
      // The server committed, but the initiating view no longer owns this session.
      CacheSyncService.invalidateScopeDiscovery(params.userId);
    } else {
      CacheSyncService.onConsentMutated(params.userId, () => {
        if (params.mayPublish?.() === false) return;
        const cache = CacheService.getInstance();
        cache.set(CACHE_KEYS.DOMAIN_MANIFEST(params.userId, params.domain), manifest, CACHE_TTL.MEDIUM);
        cache.invalidate(CACHE_KEYS.PKM_METADATA(params.userId));
      });
    }
    return {
      success: payload.success === true,
      message: typeof payload.message === "string" ? payload.message : undefined,
      manifestVersion:
        typeof payload.manifest_version === "number" ? payload.manifest_version : undefined,
      revokedGrantCount:
        typeof payload.revoked_grant_count === "number" ? payload.revoked_grant_count : 0,
      revokedGrantIds: Array.isArray(payload.revoked_grant_ids)
        ? payload.revoked_grant_ids.filter(
            (value): value is string => typeof value === "string"
          )
        : [],
      manifest,
    };
  }

  static async publishPublicProfileProjection(params: {
    userId: string;
    domain: string;
    scopeHandle?: string | null;
    topLevelScopePath: string;
    projectionPayload: Record<string, unknown>;
    projectionVersion?: number;
    manifestVersion?: number;
    contentRevision?: number;
    sourceContentRevision?: number;
    sourceManifestRevision?: number;
    metadata?: Record<string, unknown>;
    vaultOwnerToken?: string;
  }): Promise<PkmPublicProfileProjectionResult> {
    const response = await ApiService.apiFetch(
      `${this.PKM_API_PREFIX}/domains/${encodeURIComponent(params.domain)}/public-profile-projection`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...this.getAuthHeaders(params.vaultOwnerToken),
        },
        body: JSON.stringify({
          user_id: params.userId,
          scope_handle: params.scopeHandle || undefined,
          top_level_scope_path: params.topLevelScopePath,
          projection_payload: params.projectionPayload,
          projection_version: params.projectionVersion || 1,
          manifest_version: params.manifestVersion,
          content_revision: params.contentRevision,
          source_content_revision: params.sourceContentRevision,
          source_manifest_revision: params.sourceManifestRevision,
          metadata: params.metadata || {},
        }),
      }
    );

    if (!response.ok) {
      let detail: string | null = null;
      try {
        const contentType = response.headers.get("content-type") || "";
        detail = contentType.includes("application/json")
          ? this.extractResponseDetail(await response.json())
          : await response.text();
      } catch {
        detail = null;
      }
      throw new Error(detail || `Failed to publish public profile projection: ${response.status}`);
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const manifest =
      payload.manifest && typeof payload.manifest === "object"
        ? (payload.manifest as DomainManifest)
        : null;
    const cache = CacheService.getInstance();
    cache.set(CACHE_KEYS.DOMAIN_MANIFEST(params.userId, params.domain), manifest, CACHE_TTL.MEDIUM);
    cache.invalidate(CACHE_KEYS.PKM_METADATA(params.userId));
    CacheSyncService.onConsentMutated(params.userId);
    return {
      success: payload.success === true,
      message: typeof payload.message === "string" ? payload.message : undefined,
      projectionHash:
        typeof payload.projection_hash === "string" ? payload.projection_hash : null,
      projectionUpdatedAt:
        typeof payload.projection_updated_at === "string"
          ? payload.projection_updated_at
          : null,
      publicProfileHandle:
        typeof payload.public_profile_handle === "string"
          ? payload.public_profile_handle
          : null,
      manifest,
    };
  }

  static async listPublicProfileProjections(params: {
    userId: string;
    domain: string;
    vaultOwnerToken?: string;
  }): Promise<PkmPublicProfileProjectionStatus[]> {
    const query = new URLSearchParams({ user_id: params.userId });
    const response = await ApiService.apiFetch(
      `${this.PKM_API_PREFIX}/domains/${encodeURIComponent(params.domain)}/public-profile-projections?${query}`,
      { headers: this.getAuthHeaders(params.vaultOwnerToken) },
    );
    if (!response.ok) {
      throw new Error(`Failed to load public profile status: ${response.status}`);
    }
    const payload = (await response.json()) as Record<string, unknown>;
    const rows = Array.isArray(payload.projections) ? payload.projections : [];
    return rows.flatMap((row) => {
      if (!row || typeof row !== "object") return [];
      const value = row as Record<string, unknown>;
      const handle = String(value.public_profile_handle || "").trim();
      const path = String(value.top_level_scope_path || "").trim();
      if (!handle || !path) return [];
      return [{
        publicProfileHandle: handle,
        scopeHandle: typeof value.scope_handle === "string" ? value.scope_handle : null,
        topLevelScopePath: path,
        projectionHash: typeof value.projection_hash === "string" ? value.projection_hash : null,
        publishedAt: typeof value.publication_confirmed_at === "string" ? value.publication_confirmed_at : null,
        updatedAt: typeof value.updated_at === "string" ? value.updated_at : null,
      }];
    });
  }

  static async unpublishPublicProfileProjection(params: {
    userId: string;
    domain: string;
    publicProfileHandle: string;
    vaultOwnerToken?: string;
  }): Promise<void> {
    const response = await ApiService.apiFetch(
      `${this.PKM_API_PREFIX}/domains/${encodeURIComponent(params.domain)}/public-profile-projection`,
      {
        method: "DELETE",
        headers: { "Content-Type": "application/json", ...this.getAuthHeaders(params.vaultOwnerToken) },
        body: JSON.stringify({
          user_id: params.userId,
          public_profile_handle: params.publicProfileHandle,
        }),
      },
    );
    if (!response.ok) {
      throw new Error(`Failed to unpublish public profile: ${response.status}`);
    }
  }

  /**
   * Decrypt and return the full PKM blob.
   * Returns empty object when user has no encrypted data.
   */
  static async loadFullBlob(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken?: string;
    allowCloudDuringLocalWorkspace?: boolean;
  }): Promise<Record<string, unknown>> {
    const cache = CacheService.getInstance();
    let metadata: PersonalKnowledgeModelMetadata | null = null;
    try {
      metadata = await this.getMetadata(params.userId, false, params.vaultOwnerToken, {
        allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
      });
    } catch {
      metadata = null;
    }
    const availableDomains = metadata?.domains.map((domain) => domain.key).filter(Boolean) || [];

    const legacyEncrypted = await this.getEncryptedData(
      params.userId,
      params.vaultOwnerToken,
      params.allowCloudDuringLocalWorkspace,
    );
    const domainBlobs = await Promise.all(
      availableDomains.map((domain) =>
        this.getDomainData(
          params.userId,
          domain,
          params.vaultOwnerToken,
          undefined,
          false,
          params.allowCloudDuringLocalWorkspace,
        ),
      )
    );
    const materializedDomainBlobs = domainBlobs.filter(
      (blob): blob is EncryptedDomainBlob => Boolean(blob)
    );

    if (!legacyEncrypted && materializedDomainBlobs.length === 0) {
      cache.invalidate(CACHE_KEYS.PKM_DECRYPTED_BLOB(params.userId));
      return {};
    }

    const marker = this.buildCompositeBlobMarker([
      ...(legacyEncrypted ? [legacyEncrypted] : []),
      ...materializedDomainBlobs,
    ]);
    const decryptedCacheKey = CACHE_KEYS.PKM_DECRYPTED_BLOB(params.userId);
    const cachedDecrypted = cache.get<DecryptedFullBlobCacheEntry>(decryptedCacheKey);
    if (cachedDecrypted?.marker === marker && cachedDecrypted.blob) {
      return this.cloneRecord(cachedDecrypted.blob);
    }

    let parsedBlob: Record<string, unknown> = {};

    const legacyBlobCandidate =
      materializedDomainBlobs.find((blob) => blob.storageMode === "legacy_full_blob") || legacyEncrypted;
    if (legacyBlobCandidate) {
      const { decryptData } = await import("@/lib/vault/encrypt");
      const decrypted = await decryptData(
        {
          ciphertext: legacyBlobCandidate.ciphertext,
          iv: legacyBlobCandidate.iv,
          tag: legacyBlobCandidate.tag,
          encoding: "base64",
          algorithm: (legacyBlobCandidate.algorithm || "aes-256-gcm") as "aes-256-gcm",
        },
        params.vaultKey
      );
      const parsed = JSON.parse(decrypted);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsedBlob = parsed as Record<string, unknown>;
      }
    }

    await Promise.all(
      availableDomains.map(async (domain, index) => {
        const blob = domainBlobs[index];
        if (!blob || blob.storageMode === "legacy_full_blob") {
          return;
        }
        parsedBlob[domain] = await this.decryptDomainBlob({
          vaultKey: params.vaultKey,
          domain,
          blob,
        });
      })
    );

    this.cacheDecryptedBlob({
      userId: params.userId,
      marker,
      fullBlob: parsedBlob,
    });
    void this.maybeMigrateLegacyBlobToPkm({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      legacyEncrypted,
      fullBlob: parsedBlob,
      metadata,
      fetchedDomains: availableDomains.map((domain, index) => ({
        domain,
        blob: domainBlobs[index] || null,
      })),
    });
    void this.maybeSyncTickersFromFinancialBlob({
      userId: params.userId,
      fullBlob: parsedBlob,
      vaultOwnerToken: params.vaultOwnerToken,
    });
    return this.cloneRecord(parsedBlob);
  }

  private static async maybeMigrateLegacyBlobToPkm(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken?: string;
    legacyEncrypted: EncryptedUserBlob | null;
    fullBlob: Record<string, unknown>;
    metadata: PersonalKnowledgeModelMetadata | null;
    fetchedDomains: Array<{ domain: string; blob: EncryptedDomainBlob | null }>;
  }): Promise<void> {
    // Zero-loss gate: the former background cutover wrote segmented domains
    // under a caller-created string. Keep the legacy ciphertext readable, but
    // do not mutate it until the upgrade orchestrator has obtained a
    // revision-bound server claim and preservation receipt.
    return;

    /* c8 ignore start -- retained temporarily as migration reference only */
    if (!params.legacyEncrypted) {
      return;
    }

    const candidateDomains = Object.keys(params.fullBlob).filter((domain) => {
      const value = params.fullBlob[domain];
      return Boolean(value && typeof value === "object" && !Array.isArray(value));
    });
    if (candidateDomains.length === 0) {
      return;
    }

    const hasDomainBlob = new Set(
      params.fetchedDomains
        .filter(({ blob }) => Boolean(blob && blob.storageMode === "domain"))
        .map(({ domain }) => domain)
    );
    const domainsToMigrate = candidateDomains.filter((domain) => !hasDomainBlob.has(domain));
    if (domainsToMigrate.length === 0) {
      return;
    }

    const dedupeKey = this.inflightKey([
      "pkm_migration",
      params.userId,
      params.legacyEncrypted?.updatedAt || "na",
      params.legacyEncrypted?.dataVersion || "na",
    ]);
    const existing = this.migrationInflight.get(dedupeKey);
    if (existing) {
      return existing;
    }

    const request = (async () => {
      for (const domain of domainsToMigrate) {
        const domainValue = params.fullBlob[domain];
        if (!domainValue || typeof domainValue !== "object" || Array.isArray(domainValue)) {
          continue;
        }
        const domainData = this.cloneRecord(domainValue as Record<string, unknown>);
        const previousManifest = await this.getDomainManifest(
          params.userId,
          domain,
          params.vaultOwnerToken
        ).catch(() => null);
        const structureArtifacts = buildPersonalKnowledgeModelStructureArtifacts({
          domain,
          domainData,
          previousManifest,
        });
        const summary =
          params.metadata?.domains.find((entry) => entry.key === domain)?.summary || {};
        const portfolioData = this.resolvePortfolioDataForDomain({
          domain,
          domainData,
        });
        const encryptedBlob = await this.encryptDomainForStorage({
          vaultKey: params.vaultKey,
          domainData,
        });
        await this.storeDomainData({
          userId: params.userId,
          domain,
          encryptedBlob,
          summary: {
            ...summary,
            ...structureArtifacts.manifest.summary_projection,
          },
          structureDecision: structureArtifacts.structureDecision,
          manifest: structureArtifacts.manifest,
          portfolioData,
          domainData,
          vaultOwnerToken: params.vaultOwnerToken,
        });
      }
    })();

    this.migrationInflight.set(dedupeKey, request);
    try {
      await request;
    } finally {
      if (this.migrationInflight.get(dedupeKey) === request) {
        this.migrationInflight.delete(dedupeKey);
      }
    }
    /* c8 ignore stop */
  }

  /**
   * Merge one domain into the full PKM blob, encrypt, and persist.
   */
  static async mergeAndEncryptFullBlob(params: {
    userId: string;
    vaultKey: string;
    domain: string;
    domainData: Record<string, unknown>;
    vaultOwnerToken?: string;
  }): Promise<{
    encryptedBlob: EncryptedValue;
    fullBlob: Record<string, unknown>;
  }> {
    const baseFullBlob = await this.loadFullBlob({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
    }).catch(() => ({} as Record<string, unknown>));

    return this.mergeAndEncryptPreparedBlob({
      baseFullBlob,
      vaultKey: params.vaultKey,
      domain: params.domain,
      domainData: params.domainData,
    });
  }

  private static async mergeAndEncryptPreparedBlob(params: {
    baseFullBlob: Record<string, unknown>;
    vaultKey: string;
    domain: string;
    domainData: Record<string, unknown>;
    mergeDecision?: PkmMergeDecision;
  }): Promise<{
    encryptedBlob: EncryptedValue;
    fullBlob: Record<string, unknown>;
    domainData: Record<string, unknown>;
  }> {
    const existing = params.baseFullBlob[params.domain];
    const mergedDomainData = this.applyMergeDecisionToDomain({
      existingDomainData: this.isPlainObject(existing) ? existing : {},
      candidateDomainData: params.domainData,
      mergeDecision: params.mergeDecision,
    });
    const fullBlob = {
      ...params.baseFullBlob,
      [params.domain]: mergedDomainData,
    };
    const encrypted = await this.encryptDomainForStorage({
      vaultKey: params.vaultKey,
      domainData: mergedDomainData,
    });

    return {
      encryptedBlob: encrypted,
      fullBlob,
      domainData: mergedDomainData,
    };
  }

  private static async loadTargetDomainBaseBlob(params: {
    userId: string;
    vaultKey: string;
    domain: string;
    vaultOwnerToken?: string;
    segmentIds?: string[];
  }): Promise<Record<string, unknown>> {
    const domainData = await this.loadDomainData({
      userId: params.userId,
      domain: params.domain,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      segmentIds: params.segmentIds,
    }).catch(() => null);

    if (!this.isPlainObject(domainData)) {
      return {};
    }

    return {
      [params.domain]: this.cloneRecord(domainData),
    };
  }

  /**
   * Merge one domain into full blob and persist via storeDomainData.
   */
  static async storeMergedDomain(params: {
    userId: string;
    vaultKey: string;
    domain: string;
    domainData: Record<string, unknown>;
    summary: Record<string, unknown>;
    mergeDecision?: PkmMergeDecision;
    manifest?: DomainManifest;
    expectedDataVersion?: number;
    upgradeContext?: PkmUpgradeContext;
    preservationReceipt?: PreservationReceiptV1;
    vaultOwnerToken?: string;
  }): Promise<{
    success: boolean;
    conflict?: boolean;
    message?: string;
    dataVersion?: number;
    updatedAt?: string;
    fullBlob: Record<string, unknown>;
  }> {
    const baseFullBlob = await this.loadTargetDomainBaseBlob({
      userId: params.userId,
      vaultKey: params.vaultKey,
      domain: params.domain,
      vaultOwnerToken: params.vaultOwnerToken,
    });

    return this.storeMergedDomainWithPreparedBlob({
      ...params,
      baseFullBlob,
      cacheFullBlob: false,
    });
  }

  /**
   * Merge one domain into a caller-provided decrypted blob and persist.
   * Use this to avoid an extra load/decrypt cycle when the caller already has the full blob.
   */
  static async storeMergedDomainWithPreparedBlob(params: {
    userId: string;
    vaultKey: string;
    domain: string;
    domainData: Record<string, unknown>;
    summary: Record<string, unknown>;
    baseFullBlob: Record<string, unknown>;
    mergeDecision?: PkmMergeDecision;
    manifest?: DomainManifest;
    writeProjections?: PkmWriteProjection[];
    wikiProjectionStates?: Record<
      string,
      {
        state: import("@/lib/personal-knowledge-model/manifest").PkmScopeMaterializationState;
        receipt_id?: string | null;
      }
    >;
    expectedDataVersion?: number;
    upgradeContext?: PkmUpgradeContext;
    preservationReceipt?: PreservationReceiptV1;
    mutationPlan?: PkmMutationPlanV2;
    locationFinalizeAuthorization?: LocationPkmFinalizeAuthorizationV1;
    kycReplyAuthorization?: KycReplyAuthorizationV1;
    beforeEffect?: () => Promise<void>;
    mayPublish?: () => boolean;
    syncCheckpoint?: PkmSyncCheckpointMetadata;
    vaultOwnerToken?: string;
    cacheFullBlob?: boolean;
    allowCloudDuringLocalWorkspace?: boolean;
  }): Promise<{
    success: boolean;
    conflict?: boolean;
    message?: string;
    dataVersion?: number;
    updatedAt?: string;
    commitId?: string;
    locationRunRevision?: number;
    locationPlaceReceiptId?: string;
    fullBlob: Record<string, unknown>;
  }> {
    const previousManifest = await this.getDomainManifest(
      params.userId,
      params.domain,
      params.vaultOwnerToken,
      false,
      params.allowCloudDuringLocalWorkspace,
    ).catch(() => null);
    const merged = await this.mergeAndEncryptPreparedBlob({
      baseFullBlob: params.baseFullBlob,
      vaultKey: params.vaultKey,
      domain: params.domain,
      domainData: params.domainData,
      mergeDecision: params.mergeDecision,
    });
    const structureArtifacts = params.manifest?.structure_decision
      ? { manifest: params.manifest, structureDecision: params.manifest.structure_decision }
      : buildPersonalKnowledgeModelStructureArtifacts({
      domain: params.domain,
      domainData: merged.domainData,
      previousManifest,
      semanticManifests: previousManifest
        && (!previousManifest.user_id || previousManifest.user_id === params.userId)
        ? [previousManifest] : [],
      wikiProjectionStates: params.wikiProjectionStates,
    });
    const nextManifest = params.manifest || structureArtifacts.manifest;
    const nextStructureDecision =
      (params.manifest?.structure_decision as Record<string, unknown> | undefined) ||
      structureArtifacts.structureDecision;

    const summaryWithIntent = {
      domain_intent: params.domain,
      ...params.summary,
      ...nextManifest.summary_projection,
    };
    const portfolioData = this.resolvePortfolioDataForDomain({
      domain: params.domain,
      domainData: merged.domainData,
    });

    const result = await this.storeDomainData({
      userId: params.userId,
      domain: params.domain,
      encryptedBlob: merged.encryptedBlob,
      summary: summaryWithIntent,
      structureDecision: nextStructureDecision,
      manifest: nextManifest,
      writeProjections: params.writeProjections,
      portfolioData,
      domainData: merged.domainData,
      expectedDataVersion: params.expectedDataVersion,
      upgradeContext: params.upgradeContext,
      preservationReceipt: params.preservationReceipt,
      mutationPlan: params.mutationPlan,
      locationFinalizeAuthorization: params.locationFinalizeAuthorization,
      kycReplyAuthorization: params.kycReplyAuthorization,
      beforeEffect: params.beforeEffect,
      mayPublish: params.mayPublish,
      syncCheckpoint: params.syncCheckpoint,
      vaultOwnerToken: params.vaultOwnerToken,
      allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
    });

    const mayPublish = params.mayPublish?.() ?? true;
    if (result.success && mayPublish && params.domain === "financial") {
      void this.maybeSyncTickersFromFinancialBlob({
        userId: params.userId,
        fullBlob: merged.fullBlob,
        vaultOwnerToken: params.vaultOwnerToken,
        isEffectCurrent: params.mayPublish,
      });
    }
    if (result.success && mayPublish && params.cacheFullBlob !== false) {
      const encryptedBlobForCache: EncryptedUserBlob = {
        ...merged.encryptedBlob,
        dataVersion: result.dataVersion,
        updatedAt: result.updatedAt,
      };
      this.cacheDecryptedBlob({
        userId: params.userId,
        marker: this.buildCompositeBlobMarker([encryptedBlobForCache]),
        fullBlob: merged.fullBlob,
      });
    }

    return {
      success: result.success,
      conflict: result.conflict,
      message: result.message,
      dataVersion: result.dataVersion,
      updatedAt: result.updatedAt,
      commitId: result.commitId,
      locationRunRevision: result.locationRunRevision,
      locationPlaceReceiptId: result.locationPlaceReceiptId,
      fullBlob: merged.fullBlob,
    };
  }

  /**
   * Persist a prepared PKM domain using caller-provided structure artifacts.
   * This is used by tools like PKM Agent Lab so the saved backend shape matches
   * the previewed domain, manifest, and scope plan exactly.
   */
  static async storePreparedDomain(params: {
    userId: string;
    vaultKey: string;
    domain: string;
    domainData: Record<string, unknown>;
    summary: Record<string, unknown>;
    mergeDecision?: PkmMergeDecision;
    structureDecision?: Record<string, unknown>;
    manifest?: DomainManifest | null;
    writeProjections?: PkmWriteProjection[];
    wikiProjectionStates?: Record<
      string,
      {
        state: import("@/lib/personal-knowledge-model/manifest").PkmScopeMaterializationState;
        receipt_id?: string | null;
      }
    >;
    expectedDataVersion?: number;
    upgradeContext?: PkmUpgradeContext;
    preservationReceipt?: PreservationReceiptV1;
    mutationPlan?: PkmMutationPlanV2;
    syncCheckpoint?: PkmSyncCheckpointMetadata;
    vaultOwnerToken?: string;
  }): Promise<{
    success: boolean;
    conflict?: boolean;
    message?: string;
    dataVersion?: number;
    updatedAt?: string;
    fullBlob: Record<string, unknown>;
  }> {
    const baseFullBlob = await this.loadTargetDomainBaseBlob({
      userId: params.userId,
      vaultKey: params.vaultKey,
      domain: params.domain,
      vaultOwnerToken: params.vaultOwnerToken,
    });

    return this.storePreparedDomainWithPreparedBlob({
      ...params,
      baseFullBlob,
      cacheFullBlob: false,
    });
  }

  static async storePreparedDomainWithPreparedBlob(params: {
    userId: string;
    vaultKey: string;
    domain: string;
    domainData: Record<string, unknown>;
    summary: Record<string, unknown>;
    baseFullBlob: Record<string, unknown>;
    mergeDecision?: PkmMergeDecision;
    structureDecision?: Record<string, unknown>;
    manifest?: DomainManifest | null;
    writeProjections?: PkmWriteProjection[];
    wikiProjectionStates?: Record<
      string,
      {
        state: import("@/lib/personal-knowledge-model/manifest").PkmScopeMaterializationState;
        receipt_id?: string | null;
      }
    >;
    expectedDataVersion?: number;
    upgradeContext?: PkmUpgradeContext;
    preservationReceipt?: PreservationReceiptV1;
    mutationPlan?: PkmMutationPlanV2;
    kycReplyAuthorization?: KycReplyAuthorizationV1;
    syncCheckpoint?: PkmSyncCheckpointMetadata;
    vaultOwnerToken?: string;
    cacheFullBlob?: boolean;
    beforeEffect?: () => Promise<void>;
    mayPublish?: () => boolean;
    allowCloudDuringLocalWorkspace?: boolean;
  }): Promise<{
    success: boolean;
    idempotentReplay?: boolean;
    conflict?: boolean;
    message?: string;
    dataVersion?: number;
    updatedAt?: string;
    fullBlob: Record<string, unknown>;
  }> {
    await params.beforeEffect?.();
    const previousManifest = await this.getDomainManifest(
      params.userId,
      params.domain,
      params.vaultOwnerToken,
      false,
      params.allowCloudDuringLocalWorkspace,
    ).catch(() => null);
    await params.beforeEffect?.();
    const merged = await this.mergeAndEncryptPreparedBlob({
      baseFullBlob: params.baseFullBlob,
      vaultKey: params.vaultKey,
      domain: params.domain,
      domainData: params.domainData,
      mergeDecision: params.mergeDecision,
    });
    const useCallerArtifacts = !params.mergeDecision;
    const fallbackArtifacts = useCallerArtifacts && params.manifest && params.structureDecision
      ? { manifest: params.manifest, structureDecision: params.structureDecision }
      : buildPersonalKnowledgeModelStructureArtifacts({
      domain: params.domain,
      domainData: merged.domainData,
      previousManifest,
      semanticManifests: [previousManifest, params.manifest].filter(
        (manifest): manifest is DomainManifest => manifest != null
          && (!manifest.user_id || manifest.user_id === params.userId)
      ),
      semanticDecision: params.structureDecision,
      wikiProjectionStates: params.wikiProjectionStates,
    });
    const manifest =
      useCallerArtifacts && params.manifest ? params.manifest : fallbackArtifacts.manifest;
    const structureDecision =
      useCallerArtifacts && params.structureDecision
        ? params.structureDecision
        : fallbackArtifacts.structureDecision;

    const summaryWithIntent = {
      domain_intent: params.domain,
      ...params.summary,
      ...(manifest?.summary_projection || {}),
    };
    const portfolioData = this.resolvePortfolioDataForDomain({
      domain: params.domain,
      domainData: merged.domainData,
    });

    const result = await this.storeDomainData({
      userId: params.userId,
      domain: params.domain,
      encryptedBlob: merged.encryptedBlob,
      summary: summaryWithIntent,
      structureDecision,
      manifest,
      writeProjections: params.writeProjections,
      portfolioData,
      domainData: merged.domainData,
      expectedDataVersion: params.expectedDataVersion,
      upgradeContext: params.upgradeContext,
      preservationReceipt: params.preservationReceipt,
      mutationPlan: params.mutationPlan,
      kycReplyAuthorization: params.kycReplyAuthorization,
      syncCheckpoint: params.syncCheckpoint,
      vaultOwnerToken: params.vaultOwnerToken,
      beforeEffect: params.beforeEffect,
      mayPublish: params.mayPublish,
      allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
    });

    // A confirmed write remains successful after a lock/account change.
    // Do not republish decrypted state into the replacement session.
    const mayPublish = !result.idempotentReplay && (params.mayPublish?.() ?? true);

    if (result.success && mayPublish && params.domain === "financial") {
      void this.maybeSyncTickersFromFinancialBlob({
        userId: params.userId,
        fullBlob: merged.fullBlob,
        vaultOwnerToken: params.vaultOwnerToken,
        isEffectCurrent: params.mayPublish,
      });
    }

    if (result.success && mayPublish && params.cacheFullBlob !== false) {
      const encryptedBlobForCache: EncryptedUserBlob = {
        ...merged.encryptedBlob,
        dataVersion: result.dataVersion,
        updatedAt: result.updatedAt,
      };
      this.cacheDecryptedBlob({
        userId: params.userId,
        marker: this.buildCompositeBlobMarker([encryptedBlobForCache]),
        fullBlob: merged.fullBlob,
      });
    }

    return {
      success: result.success,
      idempotentReplay: result.idempotentReplay,
      conflict: result.conflict,
      message: result.message,
      dataVersion: result.dataVersion,
      updatedAt: result.updatedAt,
      fullBlob: merged.fullBlob,
    };
  }

  static async validatePreparedDomainStore(params: {
    userId: string;
    vaultKey: string;
    domain: string;
    domainData: Record<string, unknown>;
    summary: Record<string, unknown>;
    manifest?: DomainManifest;
    structureDecision?: Record<string, unknown>;
    baseFullBlob?: Record<string, unknown>;
    writeProjections?: PkmWriteProjection[];
    expectedDataVersion?: number;
    upgradeContext?: PkmUpgradeContext;
    preservationReceipt?: PreservationReceiptV1;
    vaultOwnerToken?: string;
  }): Promise<PkmPreparedDomainValidationResult> {
    const baseFullBlob =
      params.baseFullBlob ||
      (await this.loadTargetDomainBaseBlob({
        userId: params.userId,
        vaultKey: params.vaultKey,
        domain: params.domain,
        vaultOwnerToken: params.vaultOwnerToken,
      }));
    const merged = await this.mergeAndEncryptPreparedBlob({
      baseFullBlob,
      vaultKey: params.vaultKey,
      domain: params.domain,
      domainData: params.domainData,
    });
    const storageManifest = params.manifest
      ? bindPkmManifestStorageRouting(merged.domainData, params.manifest)
      : undefined;
    const metadataTimestamp = new Date().toISOString();
    const normalizedSummary = {
      domain_intent: params.domain,
      ...params.summary,
      ...(params.manifest?.summary_projection || {}),
      domain_contract_version:
        Number(params.summary.domain_contract_version) ||
        Number(params.manifest?.domain_contract_version) ||
        currentDomainContractVersion(params.domain),
      readable_summary_version:
        Number(params.summary.readable_summary_version) ||
        Number(params.manifest?.readable_summary_version) ||
        CURRENT_READABLE_SUMMARY_VERSION,
      pkm_contract_version: this.normalizeSemanticVersion(
        params.summary.pkm_contract_version || params.manifest?.pkm_contract_version
      ),
      readable_projection_version: this.normalizeSemanticVersion(
        params.summary.readable_projection_version || params.manifest?.readable_projection_version
      ),
      upgraded_at:
        typeof params.summary.upgraded_at === "string" && params.summary.upgraded_at.trim().length > 0
          ? params.summary.upgraded_at
          : metadataTimestamp,
    };
    const manifestSummaryProjection = params.manifest?.summary_projection || {};
    const normalizedManifest: DomainManifest | undefined = storageManifest
      ? {
          ...storageManifest,
          domain_contract_version:
            Number(storageManifest.domain_contract_version) ||
            currentDomainContractVersion(params.domain),
          readable_summary_version:
            Number(storageManifest.readable_summary_version) ||
            CURRENT_READABLE_SUMMARY_VERSION,
          pkm_contract_version: this.normalizeSemanticVersion(
            storageManifest.pkm_contract_version
          ),
          readable_projection_version: this.normalizeSemanticVersion(
            storageManifest.readable_projection_version
          ),
          upgraded_at:
            typeof storageManifest.upgraded_at === "string" &&
            storageManifest.upgraded_at.trim().length > 0
              ? storageManifest.upgraded_at
              : metadataTimestamp,
          summary_projection: {
            ...manifestSummaryProjection,
            domain_contract_version:
              Number(manifestSummaryProjection.domain_contract_version) ||
              Number(storageManifest.domain_contract_version) ||
              currentDomainContractVersion(params.domain),
            readable_summary_version:
              Number(manifestSummaryProjection.readable_summary_version) ||
              Number(storageManifest.readable_summary_version) ||
              CURRENT_READABLE_SUMMARY_VERSION,
            pkm_contract_version: this.normalizeSemanticVersion(
              manifestSummaryProjection.pkm_contract_version ||
                storageManifest.pkm_contract_version
            ),
            readable_projection_version: this.normalizeSemanticVersion(
              manifestSummaryProjection.readable_projection_version ||
                storageManifest.readable_projection_version
            ),
            upgraded_at:
              typeof manifestSummaryProjection.upgraded_at === "string" &&
              manifestSummaryProjection.upgraded_at.trim().length > 0
                ? manifestSummaryProjection.upgraded_at
                : metadataTimestamp,
          },
        }
      : undefined;
    const payload: Record<string, unknown> = {
      user_id: params.userId,
      domain: params.domain,
      encrypted_blob: {
        ciphertext: merged.encryptedBlob.ciphertext,
        iv: merged.encryptedBlob.iv,
        tag: merged.encryptedBlob.tag,
        algorithm: merged.encryptedBlob.algorithm || "aes-256-gcm",
        segments: merged.encryptedBlob.segments || {},
      },
      summary: normalizedSummary,
      structure_decision: params.structureDecision || null,
      manifest: normalizedManifest || null,
      write_projections: (params.writeProjections || []).map((projection) => ({
        projection_type: projection.projectionType,
        projection_version: projection.projectionVersion || 1,
        payload: projection.payload,
      })),
    };
    if (Number.isFinite(params.expectedDataVersion)) {
      payload.expected_data_version = Math.max(0, Number(params.expectedDataVersion));
    }
    if (params.upgradeContext?.runId) {
      payload.upgrade_claim = {
        schema_version: params.upgradeContext.schemaVersion,
        claim_id: params.upgradeContext.claimId,
        commit_id: params.upgradeContext.commitId,
        owner_user_id: params.upgradeContext.ownerUserId,
        run_id: params.upgradeContext.runId,
        domain: params.upgradeContext.domain,
        source_content_revision: params.upgradeContext.sourceContentRevision,
        source_manifest_revision: params.upgradeContext.sourceManifestRevision,
        target_domain_contract_version: params.upgradeContext.targetDomainContractVersion,
        target_readable_summary_version: params.upgradeContext.targetReadableSummaryVersion,
        target_pkm_contract_version: params.upgradeContext.targetPkmContractVersion,
        target_readable_projection_version:
          params.upgradeContext.targetReadableProjectionVersion,
        expires_at: params.upgradeContext.expiresAt,
        mode: params.upgradeContext.mode,
      };
      if (params.preservationReceipt) {
        payload.preservation_receipt = {
          schema_version: params.preservationReceipt.schemaVersion,
          total_source_occurrences: params.preservationReceipt.totalSourceOccurrences,
          preserved: params.preservationReceipt.preserved,
          moved: params.preservationReceipt.moved,
          equal_value_deduplicated: params.preservationReceipt.equalValueDeduplicated,
          quarantined: params.preservationReceipt.quarantined,
          rejected: params.preservationReceipt.rejected,
          complete: params.preservationReceipt.complete,
        };
      }
    }

    const response = await ApiService.apiFetch(`${this.PKM_API_PREFIX}/store-domain/validate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...this.getAuthHeaders(params.vaultOwnerToken),
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const contentType = response.headers.get("content-type") || "";
      let detail: string | null = null;
      try {
        if (contentType.includes("application/json")) {
          detail = this.extractResponseDetail(await response.json());
        } else {
          detail = this.extractResponseDetail(await response.text());
        }
      } catch {
        detail = null;
      }
      throw new Error(
        detail
          ? `Dummy save validation failed (${response.status}): ${detail}`
          : `Dummy save validation failed: ${response.status}`
      );
    }

    const responsePayload = (await response.json()) as {
      success?: boolean;
      message?: string;
    };
    return {
      success: Boolean(responsePayload.success),
      message:
        typeof responsePayload.message === "string" ? responsePayload.message : undefined,
      fullBlob: merged.fullBlob,
    };
  }

  /**
   * Get encrypted domain data blob for decryption on client.
   * This retrieves the encrypted blob stored via storeDomainData().
   * 
   * @param userId - User's ID
   * @param domain - Domain key (e.g., "financial")
   * @returns Encrypted blob with ciphertext, iv, tag, algorithm or null if not found
   */
  static async getDomainData(
    userId: string,
    domain: string,
    vaultOwnerToken?: string,
    segmentIds?: string[],
    forceRefresh = false,
    allowCloudDuringLocalWorkspace = false,
  ): Promise<EncryptedDomainBlob | null> {
    const cache = CacheService.getInstance();
    const normalizedSegmentIds = this.normalizeSegmentIds(segmentIds);
    const vaultEpoch = snapshotVaultSessionEpoch();
    const canUseCache = normalizedSegmentIds.length === 0;
    const cacheKey = CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, domain);
    if (canUseCache && !forceRefresh) {
      const cached = cache.peek<EncryptedDomainBlob | null>(cacheKey);
      if (cached?.isFresh) {
        return cached.data;
      }
      if (cached?.isStale) {
        cache.invalidate(cacheKey);
      }
    }

    const readKeyParts = [
      "domain_blob",
      userId,
      domain,
      normalizedSegmentIds.join(",") || "all_segments",
      Capacitor.isNativePlatform() ? "native" : "web",
      vaultOwnerToken ? "vault_owner" : "anonymous",
      String(vaultEpoch),
    ];
    const authoritativeRequest = this.domainDataInflight.get(this.inflightKey([...readKeyParts, "authoritative"]));
    if (!forceRefresh && authoritativeRequest) return authoritativeRequest;
    const dedupeKey = this.inflightKey([...readKeyParts, forceRefresh ? "authoritative" : "normal"]);
    const existingRequest = this.domainDataInflight.get(dedupeKey);
    if (existingRequest) {
      return existingRequest;
    }

    const readTicket = {};
    const invalidationEpoch = currentPkmInvalidationEpoch(userId);
    if (canUseCache) this.domainReadTickets.set(cacheKey, readTicket);
    const request = (async (): Promise<EncryptedDomainBlob | null> => {
      let encryptedBlob: EncryptedDomainBlob | null = null;

      if (Capacitor.isNativePlatform()) {
        let nativeDomainResult: Awaited<
          ReturnType<typeof HushhPersonalKnowledgeModel.getDomainData>
        > | null = null;
        try {
          nativeDomainResult = await HushhPersonalKnowledgeModel.getDomainData({
            userId,
            domain,
            segmentIds: normalizedSegmentIds.length > 0 ? normalizedSegmentIds : undefined,
            vaultOwnerToken: this.getVaultOwnerToken(vaultOwnerToken),
          });
        } catch (error) {
          // Fresh user / no data for this domain (backend 404) -> mirror the web
          // branch's null return; other errors keep propagating.
          if (PersonalKnowledgeModelService.isNativeNoDataError(error)) {
            return null;
          }
          throw error;
        }
        if (!nativeDomainResult) {
          return null;
        }
        const result = nativeDomainResult;
        if (result.encrypted_blob) {
          const nativeSegments =
            result.encrypted_blob.segments && typeof result.encrypted_blob.segments === "object"
              ? Object.fromEntries(
                  Object.entries(result.encrypted_blob.segments).map(([segmentId, segmentBlob]) => [
                    segmentId,
                    {
                      ciphertext: (segmentBlob as Record<string, unknown>).ciphertext as string,
                      iv: (segmentBlob as Record<string, unknown>).iv as string,
                      tag: (segmentBlob as Record<string, unknown>).tag as string,
                      algorithm:
                        ((segmentBlob as Record<string, unknown>).algorithm as string) ||
                        "aes-256-gcm",
                    },
                  ])
                )
              : undefined;
          encryptedBlob = {
            ciphertext: result.encrypted_blob.ciphertext,
            iv: result.encrypted_blob.iv,
            tag: result.encrypted_blob.tag,
            algorithm: result.encrypted_blob.algorithm || "aes-256-gcm",
            segments: nativeSegments,
            storageMode:
              (result.storage_mode as "domain" | "legacy_full_blob" | undefined) || "domain",
            dataVersion:
              typeof result.data_version === "number" ? result.data_version : undefined,
            updatedAt:
              typeof result.updated_at === "string" ? result.updated_at : undefined,
            manifestRevision:
              typeof result.manifest_revision === "number" ? result.manifest_revision : undefined,
            segmentIds: Array.isArray(result.segment_ids)
              ? (result.segment_ids as string[])
              : undefined,
          };
        }
      } else {
        // Web: Use ApiService.apiFetch() for tri-flow compliance
        const response = await ApiService.apiFetch(
          `${this.PKM_API_PREFIX}/domain-data/${userId}/${domain}${
            normalizedSegmentIds.length > 0
              ? `?${normalizedSegmentIds
                  .map((segmentId) => `segment_ids=${encodeURIComponent(segmentId)}`)
                  .join("&")}`
              : ""
          }`,
          {
            headers: {
              ...this.getAuthHeaders(vaultOwnerToken),
              ...(forceRefresh ? { "Cache-Control": "no-cache" } : {}),
            },
            ...(allowCloudDuringLocalWorkspace
              ? { allowCloudDuringLocalWorkspace: true }
              : {}),
          }
        );

        if (!response.ok) {
          if (response.status === 404) {
            encryptedBlob = null;
          } else {
            throw new Error(`Failed to get domain data: ${response.status}`);
          }
        } else {
          const data = await response.json();
          if (data.encrypted_blob) {
            const segments =
              data.encrypted_blob.segments && typeof data.encrypted_blob.segments === "object"
                ? Object.fromEntries(
                    Object.entries(data.encrypted_blob.segments as Record<string, unknown>).map(
                      ([segmentId, segmentBlob]) => [
                        segmentId,
                        {
                          ciphertext: (segmentBlob as Record<string, unknown>).ciphertext as string,
                          iv: (segmentBlob as Record<string, unknown>).iv as string,
                          tag: (segmentBlob as Record<string, unknown>).tag as string,
                          algorithm:
                            ((segmentBlob as Record<string, unknown>).algorithm as string) ||
                            "aes-256-gcm",
                        },
                      ]
                    )
                  )
                : undefined;
            encryptedBlob = {
              ciphertext: data.encrypted_blob.ciphertext,
              iv: data.encrypted_blob.iv,
              tag: data.encrypted_blob.tag,
              algorithm: data.encrypted_blob.algorithm || "aes-256-gcm",
              segments,
              storageMode:
                (data.storage_mode as "domain" | "legacy_full_blob" | undefined) || "domain",
              dataVersion: typeof data.data_version === "number" ? data.data_version : undefined,
              updatedAt: typeof data.updated_at === "string" ? data.updated_at : undefined,
              manifestRevision:
                typeof data.manifest_revision === "number" ? data.manifest_revision : undefined,
              segmentIds: Array.isArray(data.segment_ids)
                ? (data.segment_ids as string[])
                : undefined,
            };
          }
        }
      }

      const canPublish = canUseCache && this.domainReadTickets.get(cacheKey) === readTicket &&
        currentPkmInvalidationEpoch(userId) === invalidationEpoch && isVaultSessionEpochCurrent(vaultEpoch);
      if (encryptedBlob && canPublish) {
        cache.set(cacheKey, encryptedBlob, CACHE_TTL.SESSION);
      } else if (!encryptedBlob && canPublish) {
        cache.set(cacheKey, null, CACHE_TTL.SESSION);
      }

      return encryptedBlob;
    })();

    this.domainDataInflight.set(dedupeKey, request);
    try {
      return await request;
    } finally {
      if (this.domainDataInflight.get(dedupeKey) === request) {
        this.domainDataInflight.delete(dedupeKey);
      }
    }
  }

  static async loadDomainData(params: {
    userId: string;
    domain: string;
    vaultKey: string;
    vaultOwnerToken?: string;
    segmentIds?: string[];
    allowCloudDuringLocalWorkspace?: boolean;
  }): Promise<Record<string, unknown> | null> {
    const loaded = await this.loadDomainDataWithBlob(params);
    return loaded.data;
  }

  static async loadRuntimeSecret(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    credentialRef: string;
  }): Promise<string | null> {
    const parsed = this.parsePkmCredentialRef(params.credentialRef);
    if (!parsed) {
      return null;
    }

    const data = await this.loadDomainData({
      userId: params.userId,
      domain: parsed.domain,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
    });

    let current: unknown = data;
    for (const key of parsed.keys) {
      if (!current || typeof current !== "object" || !(key in current)) {
        return null;
      }
      current = (current as Record<string, unknown>)[key];
    }

    return typeof current === "string" && current.trim() ? current : null;
  }

  static async storeRuntimeSecret(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    credentialRef: string;
    secret: string;
    confirmation: PkmUserConfirmation;
    expectedValue?: string | null;
    mayPublish?: () => boolean;
    beforeEffect?: () => Promise<void>;
  }): Promise<StoreDomainDataResult> {
    const parsed = this.parsePkmCredentialRef(params.credentialRef);
    const secret = params.secret.trim();
    if (!parsed) {
      throw new Error("Invalid PKM credential reference.");
    }
    if (!secret) {
      throw new Error("Runtime secret is required.");
    }

    const applyMutation = (base: Record<string, unknown>): Record<string, unknown> => {
      if (params.expectedValue !== undefined &&
          (this.getValueAtPath(base, parsed.keys.join(".")) ?? null) !== params.expectedValue) {
        throw new Error("These settings changed. Reload before saving again.");
      }
      const next = this.isPlainObject(base) ? this.cloneRecord(base) : {};
      this.setValueAtNestedPath(next, parsed.keys, secret);
      if (parsed.domain === "runtime_secrets" && parsed.keys[0] === "connectors" &&
          this.isPlainObject(next.connectors) && Object.keys(next.connectors).length > 32) {
        throw new Error("Remove a connector before adding another.");
      }
      return next;
    };

    const existing = await this.loadDomainSnapshot({
      userId: params.userId,
      domain: parsed.domain,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      force: true,
    });

    return this.commitRuntimeSecretsDomainWithRetry({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      domain: parsed.domain,
      scopePath: parsed.keys[0] || "llm",
      confirmation: params.confirmation,
      initialDomainData: applyMutation(this.runtimeSettingsBase(existing.data)),
      initialSnapshot: existing.snapshot,
      applyMutation,
      mayPublish: params.mayPublish,
      beforeEffect: params.beforeEffect,
    });
  }

  static async removeRuntimeSecret(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    credentialRef: string;
    confirmation: PkmUserConfirmation;
    expectedValue?: string | null;
    mayPublish?: () => boolean;
  }): Promise<StoreDomainDataResult> {
    const parsed = this.parsePkmCredentialRef(params.credentialRef);
    if (!parsed) {
      throw new Error("Invalid PKM credential reference.");
    }

    const applyMutation = (base: Record<string, unknown>): Record<string, unknown> => {
      if (params.expectedValue !== undefined &&
          (this.getValueAtPath(base, parsed.keys.join(".")) ?? null) !== params.expectedValue) {
        throw new Error("These settings changed. Reload before saving again.");
      }
      const next = this.isPlainObject(base) ? this.cloneRecord(base) : {};
      this.deleteValueAtNestedPath(next, parsed.keys);
      return next;
    };

    const existing = await this.loadDomainSnapshot({
      userId: params.userId,
      domain: parsed.domain,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      force: true,
    });

    return this.commitRuntimeSecretsDomainWithRetry({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      domain: parsed.domain,
      scopePath: parsed.keys[0] || "llm",
      confirmation: params.confirmation,
      initialDomainData: applyMutation(this.runtimeSettingsBase(existing.data)),
      initialSnapshot: existing.snapshot,
      applyMutation,
      mayPublish: params.mayPublish,
    });
  }

  private static runtimeSettingsBase(value: Record<string, unknown> | null): Record<string, unknown> {
    if (value === null) return {};
    if (!this.isPlainObject(value)) throw new Error("Saved settings could not be read. Try again.");
    return value;
  }

  /**
   * Build the exact `storeDomainData` payload for a runtime-secret commit:
   * use the manifest and content revision from the decrypted snapshot, encrypt the domain,
   * derive the summary/structure/manifest artifacts, and mint the mutation plan.
   *
   * Because the mutation plan id is random per build, each call yields a fresh
   * server commit id. Callers must therefore build ONCE for a given attempt and
   * reuse the returned payload for any transient replay; only a genuine conflict
   * should trigger a rebuild.
   */
  private static async buildRuntimeSecretsCommit(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    domain: string;
    domainData: Record<string, unknown>;
    scopePath: string;
    confirmation: PkmUserConfirmation;
    snapshot: DomainSnapshotV1 | null;
  }): Promise<Parameters<typeof PersonalKnowledgeModelService.storeDomainData>[0]> {
    const previousManifest = params.snapshot?.manifest ?? null;
    const sourceRevision = params.snapshot?.contentRevision ?? 0;
    const encryptedBlob = await this.encryptDomainForStorage({
      vaultKey: params.vaultKey,
      domainData: params.domainData,
    });
    const artifacts = this.buildRuntimeSecretsArtifacts({
      domain: params.domain,
      domainData: params.domainData,
      previousManifest,
      scopeHandles: {
        llm: `s_${(await sha256Hex(`${params.userId}:${params.domain}:llm`)).slice(0, 12)}`,
        agent_memory: `s_${(await sha256Hex(`${params.userId}:${params.domain}:agent_memory`)).slice(0, 12)}`,
        connectors: `s_${(await sha256Hex(`${params.userId}:${params.domain}:connectors`)).slice(0, 12)}`,
      },
    });
    const mutationPlan = await buildConfirmedPkmMutationPlanV2({
      userId: params.userId,
      domain: params.domain,
      currentManifest: previousManifest,
      targetManifest: artifacts.manifest,
      scopePath: params.scopePath,
      operation: previousManifest ? "update" : "create",
      explanation: "The owner confirmed this encrypted runtime credential change.",
      confirmation: params.confirmation,
      sourceRevision,
    });

    return {
      userId: params.userId,
      domain: params.domain,
      encryptedBlob,
      summary: artifacts.summary,
      structureDecision: artifacts.structureDecision,
      manifest: artifacts.manifest,
      mutationPlan,
      domainData: params.domainData,
      vaultOwnerToken: params.vaultOwnerToken,
      expectedDataVersion: sourceRevision,
    };
  }

  /**
   * Commit a runtime-secret domain mutation with a bounded, idempotent retry.
   *
   * Transient throws (5xx/429/408/network) replay the identical built artifacts
   * — the deterministic commit id makes this a safe server-side replay. A
   * genuine version conflict re-reads the domain fresh (cache-busted), re-applies
   * the leaf mutation, and rebuilds with a new plan id. The call resolves to a
   * successful result or throws; it never returns `{ success: false }`.
   */
  private static async commitRuntimeSecretsDomainWithRetry(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    domain: string;
    scopePath: string;
    confirmation: PkmUserConfirmation;
    initialDomainData: Record<string, unknown>;
    initialSnapshot: DomainSnapshotV1 | null;
    applyMutation: (base: Record<string, unknown>) => Record<string, unknown>;
    mayPublish?: () => boolean;
    beforeEffect?: () => Promise<void>;
  }): Promise<StoreDomainDataResult> {
    let built = await this.buildRuntimeSecretsCommit({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      domain: params.domain,
      domainData: params.initialDomainData,
      scopePath: params.scopePath,
      confirmation: params.confirmation,
      snapshot: params.initialSnapshot,
    });

    return runRuntimeSecretCommitWithRetry<StoreDomainDataResult>({
      send: async () => {
        await params.beforeEffect?.();
        if (params.mayPublish && !params.mayPublish()) throw new DOMException("The effect session changed.", "AbortError");
        return this.storeDomainData({ ...built, mayPublish: params.mayPublish, beforeEffect: params.beforeEffect });
      },
      rebuildAfterConflict: async () => {
        // A genuine version conflict: another writer advanced this domain. Drop
        // the cached copies, re-read the domain fresh, re-apply the leaf, and
        // rebuild with a new plan id + bumped manifest version.
        const cache = CacheService.getInstance();
        cache.invalidate(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(params.userId, params.domain));
        cache.invalidate(CACHE_KEYS.DOMAIN_DATA(params.userId, params.domain));
        const fresh = await this.loadDomainSnapshot({
          userId: params.userId,
          domain: params.domain,
          vaultKey: params.vaultKey,
          vaultOwnerToken: params.vaultOwnerToken,
          force: true,
        });
        const domainData = params.applyMutation(
          this.runtimeSettingsBase(fresh.data)
        );
        built = await this.buildRuntimeSecretsCommit({
          userId: params.userId,
          vaultKey: params.vaultKey,
          vaultOwnerToken: params.vaultOwnerToken,
          domain: params.domain,
          domainData,
          scopePath: params.scopePath,
          confirmation: params.confirmation,
          snapshot: fresh.snapshot,
        });
      },
      pause: (ms) => this.pause(ms),
      now: () => Date.now(),
    });
  }

  /**
   * Artifacts for the reserved `wallet` domain. The domain data has
   * owner branches: `summary` (masked metadata), `secrets` (PAN/name),
   * and optional private `artwork`, each keyed by card id. The
   * manifest paths line up with the two consent-requestable branch scopes and
   * the `secrets` key matches the memory-context prune pattern. The plaintext
   * index summary carries only the non-secret envelope the server validates.
   */
  private static buildWalletArtifacts(params: {
    domain: string;
    domainData: Record<string, unknown>;
    previousManifest?: DomainManifest | null;
    /** Opaque `s_…` handles per branch, matching the mutation-plan builder. */
    scopeHandles: Record<"summary" | "secrets", string>;
  }): {
    summary: Record<string, unknown>;
    structureDecision: StructureDecision;
    manifest: DomainManifest;
  } {
    const nowIso = new Date().toISOString();
    const domainContractVersion = currentDomainContractVersion(params.domain);
    const manifestVersion = Math.max(1, params.previousManifest?.manifest_version || 0) + 1;
    const scopeHandleFor = (
      manifest: DomainManifest | null | undefined,
      branch: string,
    ): string | undefined => {
      const handle = manifest?.scope_registry?.find(
        (entry) => String(entry.summary_projection?.top_level_scope_path || "") === branch,
      )?.scope_handle;
      return handle && /^(?:s|scope|pending)_[A-Za-z0-9_-]{6,128}$/.test(handle) ? handle : undefined;
    };
    const summaryBranch = this.isPlainObject(params.domainData.summary)
      ? (params.domainData.summary as Record<string, unknown>)
      : {};
    const cardSummaries = Object.entries(summaryBranch)
      .filter(([, value]) => this.isPlainObject(value))
      .map(([cardId, value]) => {
        const entry = value as Record<string, unknown>;
        return {
          card_id: cardId,
          brand: String(entry.brand ?? "other"),
          last4: String(entry.last4 ?? ""),
          expiry_month: Number(entry.expiry_month ?? 0),
          expiry_year: Number(entry.expiry_year ?? 0),
          issuing_region: String(entry.issuing_region ?? ""),
        };
      })
      .sort((a, b) => a.card_id.localeCompare(b.card_id));
    const summary = {
      domain_intent: params.domain,
      manifest_version: manifestVersion,
      domain_contract_version: domainContractVersion,
      readable_summary_version: CURRENT_READABLE_SUMMARY_VERSION,
      pkm_contract_version: CURRENT_PKM_CONTRACT_VERSION,
      readable_projection_version: CURRENT_READABLE_PROJECTION_VERSION,
      consumer_visible: false,
      internal_only: false,
      storage_mode: "encrypted_domain",
      card_count: cardSummaries.length,
      cards: cardSummaries,
    };
    const paths: PathDescriptor[] = [
      {
        json_path: "summary",
        parent_path: null,
        path_type: "object",
        exposure_eligibility: false,
        consent_label: "Card summaries",
        sensitivity_label: "confidential",
        segment_id: "summary",
        scope_handle: "wallet.summary",
        source_agent: "wallet_settings",
      },
      {
        json_path: "secrets",
        parent_path: null,
        path_type: "object",
        exposure_eligibility: false,
        consent_label: "Card secrets",
        sensitivity_label: "restricted",
        segment_id: "secrets",
        scope_handle: "wallet.secrets",
        source_agent: "wallet_settings",
      },
    ];
    if (this.isPlainObject(params.domainData.artwork)) paths.push({ json_path: "artwork", parent_path: null, path_type: "object", exposure_eligibility: false, consent_label: "Private card design", sensitivity_label: "restricted", segment_id: "artwork", source_agent: "wallet_settings" });
    const structureDecision: StructureDecision = {
      action: params.previousManifest ? "extend_domain" : "create_domain",
      target_domain: params.domain,
      json_paths: paths.map((path) => path.json_path),
      top_level_scope_paths: ["summary", "secrets"],
      externalizable_paths: ["summary", "secrets"],
      summary_projection: summary,
      sensitivity_labels: {
        summary: "confidential",
        secrets: "restricted",
      },
      confidence: 1,
      source_agent: "wallet_settings",
      contract_version: 1,
    };
    // The plan builder copies this handle into target_scope_handle, and the
    // server only accepts opaque `s_`/`scope_`/`pending_` handles - a dotted
    // label here produced a 422 on every first write (reviewer rehearsal,
    // 2026-09-02). Reuse the previous manifest's handle when it exists.
    const scopeRegistryEntry = (branch: "summary" | "secrets") => ({
      scope_handle: scopeHandleFor(params.previousManifest, branch) || params.scopeHandles[branch],
      scope_label: branch === "summary" ? "Card summaries" : "Card secrets",
      segment_ids: [branch],
      sensitivity_tier: branch === "summary" ? "confidential" : "restricted",
      scope_kind: "reserved_domain_branch",
      exposure_enabled: false,
      visibility_posture: "consent_required" as const,
      default_projection_ready: false,
      default_projection_updated_at: null,
      summary_projection: {
        top_level_scope_path: branch,
        consumer_visible: false,
        internal_only: false,
        visibility_reason:
          "Payment cards leave the vault only through an explicit owner-approved consent grant.",
        storage_mode: "encrypted_domain",
      },
    });
    const manifest: DomainManifest = {
      domain: params.domain,
      manifest_version: manifestVersion,
      domain_contract_version: domainContractVersion,
      readable_summary_version: CURRENT_READABLE_SUMMARY_VERSION,
      pkm_contract_version: CURRENT_PKM_CONTRACT_VERSION,
      readable_projection_version: CURRENT_READABLE_PROJECTION_VERSION,
      upgraded_at: nowIso,
      structure_decision: structureDecision,
      summary_projection: summary,
      top_level_scope_paths: ["summary", "secrets"],
      externalizable_paths: ["summary", "secrets"],
      segment_ids: this.isPlainObject(params.domainData.artwork) ? ["summary", "secrets", "artwork"] : ["summary", "secrets"],
      path_count: paths.length,
      externalizable_path_count: 2,
      last_structured_at: nowIso,
      last_content_at: nowIso,
      paths,
      scope_registry: [scopeRegistryEntry("summary"), scopeRegistryEntry("secrets")],
    };
    return { summary, structureDecision, manifest };
  }

  /**
   * Commit a wallet domain mutation with the same bounded, idempotent
   * retry contract as runtime secrets: transient throws replay the identical
   * built artifacts; a genuine version conflict re-reads fresh, re-applies the
   * mutation, and rebuilds with a new plan id.
   */
  static async storeWalletDomain(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    scopePath: "summary" | "secrets";
    explanation: string;
    confirmation: PkmUserConfirmation;
    securityCodeChange?: WalletSecurityCodeChange;
    applyMutation: (base: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
    mayPublish?: () => boolean;
  }): Promise<StoreDomainDataResult> {
    const domain = "wallet";
    const build = async (
      domainData: Record<string, unknown>,
      snapshot: DomainSnapshotV1 | null,
      before: Record<string, unknown>,
    ): Promise<Parameters<typeof PersonalKnowledgeModelService.storeDomainData>[0]> => {
      assertWalletSecurityCodeWrite(before, domainData, params.securityCodeChange,
        params.confirmation.confirmedByUser === true && params.confirmation.surface === "web" && params.confirmation.source === "one_wallet_add");
      // Retain only new, explicitly authorized manual codes; legacy CVV/PIN are
      // still scrubbed. Rebuilds pass the same comparison against fresh content.
      if (this.isPlainObject(domainData.secrets)) domainData = { ...domainData, secrets: Object.fromEntries(Object.entries(domainData.secrets).map(([id, value]) => {
        if (!this.isPlainObject(value)) throw new Error("Your saved cards could not be read. Please try again.");
        const allowed = ["pan", "cardholder_name", "share_receipts", "manual_cvv"];
        const projected = Object.fromEntries(allowed.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
        if (Array.isArray(projected.share_receipts)) projected.share_receipts = projected.share_receipts.filter(row => this.isPlainObject(row)).map(row => Object.fromEntries(["messageId", "conversationId", "recipientPersonRef", "recipientName", "sentAt"].filter(key => typeof row[key] === "string").map(key => [key, row[key]])));
        else delete projected.share_receipts;
        return [id, projected];
      })) };
      // Bind the write to the revision that was actually decrypted. Loading a
      // newer manifest separately can otherwise bless a stale card collection.
      const previousManifest = snapshot?.manifest ?? null;
      const sourceRevision = snapshot?.contentRevision ?? 0;
      const scopeHandles = {
        summary: `s_${(await sha256Hex(`${params.userId}:${domain}:summary`)).slice(0, 12)}`,
        secrets: `s_${(await sha256Hex(`${params.userId}:${domain}:secrets`)).slice(0, 12)}`,
      };
      const artifacts = this.buildWalletArtifacts({
        domain,
        domainData,
        previousManifest,
        scopeHandles,
      });
      const mutationPlan = await buildConfirmedPkmMutationPlanV2({
        userId: params.userId,
        domain,
        currentManifest: previousManifest,
        targetManifest: artifacts.manifest,
        scopePath: params.scopePath,
        operation: previousManifest ? "update" : "create",
        explanation: params.explanation,
        confirmation: params.confirmation,
        sourceRevision,
      });
      assertReservedBranchesUntouched({ domain, before, after: domainData,
        writerId: mutationPlan.writer_id, mergeMode: "replace_domain",
        authorizationMode: mutationPlan.confirmation_receipt.authorization_mode });
      const encryptedBlob = await this.encryptDomainForStorage({ vaultKey: params.vaultKey, domainData });
      return {
        userId: params.userId,
        domain,
        encryptedBlob,
        summary: artifacts.summary,
        structureDecision: artifacts.structureDecision,
        manifest: artifacts.manifest,
        mutationPlan,
        domainData,
        vaultOwnerToken: params.vaultOwnerToken,
        expectedDataVersion: sourceRevision,
      };
    };

    const walletBase = (data: Record<string, unknown> | null, snapshot: DomainSnapshotV1 | null): Record<string, unknown> => {
      if (data === null && snapshot === null) return {};
      if (!this.isPlainObject(data)) throw new Error("Your saved cards could not be read. Please try again.");
      for (const branch of ["summary", "secrets", "artwork"] as const) {
        if (Object.prototype.hasOwnProperty.call(data, branch) && !this.isPlainObject(data[branch])) {
          throw new Error("Your saved cards could not be read. Please try again.");
        }
      }
      return data;
    };
    const existing = await this.loadDomainSnapshot({
      userId: params.userId,
      domain,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      force: true,
    });
    const initialBase = walletBase(existing.data, existing.snapshot);
    let built = await build(await params.applyMutation(structuredClone(initialBase)), existing.snapshot, initialBase);

    return runRuntimeSecretCommitWithRetry<StoreDomainDataResult>({
      send: () => {
        if (params.mayPublish && !params.mayPublish()) throw new DOMException("The effect session changed.", "AbortError");
        return this.storeDomainData({ ...built, mayPublish: params.mayPublish });
      },
      rebuildAfterConflict: async () => {
        const cache = CacheService.getInstance();
        cache.invalidate(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(params.userId, domain));
        cache.invalidate(CACHE_KEYS.DOMAIN_DATA(params.userId, domain));
        const fresh = await this.loadDomainSnapshot({
          userId: params.userId,
          domain,
          vaultKey: params.vaultKey,
          vaultOwnerToken: params.vaultOwnerToken,
          force: true,
        });
        const freshBase = walletBase(fresh.data, fresh.snapshot);
        built = await build(await params.applyMutation(structuredClone(freshBase)), fresh.snapshot, freshBase);
      },
      pause: (ms) => this.pause(ms),
      now: () => Date.now(),
    });
  }

  static peekCachedDomainBlob(
    userId: string,
    domain: string
  ): EncryptedDomainBlob | null {
    const cache = CacheService.getInstance();
    const cached = cache.get<EncryptedDomainBlob>(CACHE_KEYS.ENCRYPTED_DOMAIN_BLOB(userId, domain));
    if (!cached) {
      return null;
    }
    return { ...cached };
  }

  static async getDomainSnapshot(params: {
    userId: string;
    domain: string;
    vaultOwnerToken?: string;
    segmentIds?: string[];
    force?: boolean;
    allowCloudDuringLocalWorkspace?: boolean;
  }): Promise<DomainSnapshotV1 | null> {
    const normalizedSegmentIds = this.normalizeSegmentIds(params.segmentIds);
    const dedupeKey = this.inflightKey([
      "domain_snapshot_v1",
      params.userId,
      params.domain,
      normalizedSegmentIds.join(",") || "all_segments",
      params.vaultOwnerToken ? "vault_owner" : "anonymous",
      params.force ? "force" : "normal",
    ]);
    const existing = this.domainSnapshotInflight.get(dedupeKey);
    if (existing) return existing;

    const request = (async (): Promise<DomainSnapshotV1 | null> => {
      const query = normalizedSegmentIds.length
        ? `?${normalizedSegmentIds
            .map((segmentId) => `segment_ids=${encodeURIComponent(segmentId)}`)
            .join("&")}`
        : "";
      let payload: Record<string, unknown>;
      let responseEtag = "";
      if (Capacitor.isNativePlatform()) {
        try {
          payload = await HushhPersonalKnowledgeModel.getDomainSnapshot({
            userId: params.userId,
            domain: params.domain,
            segmentIds: normalizedSegmentIds.length ? normalizedSegmentIds : undefined,
            vaultOwnerToken: params.vaultOwnerToken,
          });
        } catch (error) {
          if (/HTTP (?:Error )?404|\b404\b/i.test(String(error))) return null;
          throw error;
        }
      } else {
        const response = await ApiService.apiFetch(
          `${this.PKM_API_PREFIX}/domain-snapshot/${encodeURIComponent(params.userId)}/${encodeURIComponent(params.domain)}${query}`,
          {
            headers: {
              ...this.getAuthHeaders(params.vaultOwnerToken),
              ...(params.force ? { "Cache-Control": "no-cache" } : {}),
            },
            cache: "no-store",
            ...(params.allowCloudDuringLocalWorkspace
              ? { allowCloudDuringLocalWorkspace: true }
              : {}),
          }
        );
        if (response.status === 404) return null;
        if (!response.ok) {
          throw new Error(`Failed to load coherent PKM domain snapshot: ${response.status}`);
        }
        responseEtag = response.headers.get("etag") || "";
        payload = (await response.json()) as Record<string, unknown>;
      }
      const encryptedPayload = payload.encrypted_blob as Record<string, unknown> | undefined;
      if (!encryptedPayload || typeof encryptedPayload !== "object" || Array.isArray(encryptedPayload)) {
        throw new Error("Coherent PKM domain snapshot is missing its encrypted information.");
      }
      if (!Number.isSafeInteger(payload.content_revision) || Number(payload.content_revision) < 0) {
        throw new Error("Coherent PKM domain snapshot is missing its content revision.");
      }
      const rawSegments =
        encryptedPayload.segments && typeof encryptedPayload.segments === "object"
          ? (encryptedPayload.segments as Record<string, Record<string, unknown>>)
          : {};
      const segments = Object.fromEntries(
        Object.entries(rawSegments).map(([segmentId, segment]) => [
          segmentId,
          {
            ciphertext: String(segment.ciphertext || ""),
            iv: String(segment.iv || ""),
            tag: String(segment.tag || ""),
            algorithm: String(segment.algorithm || "aes-256-gcm"),
          },
        ])
      );
      const contentRevision = Math.max(0, Number(payload.content_revision) || 0);
      const manifestRevision = Math.max(0, Number(payload.manifest_revision) || 0);
      const etag = String(payload.etag || responseEtag || "");
      if (!etag) {
        throw new Error("Coherent PKM domain snapshot is missing its ETag.");
      }
      const encryptedBlob: EncryptedDomainBlob = {
        ciphertext: String(encryptedPayload.ciphertext || ""),
        iv: String(encryptedPayload.iv || ""),
        tag: String(encryptedPayload.tag || ""),
        algorithm: String(encryptedPayload.algorithm || "aes-256-gcm"),
        segments,
        storageMode:
          payload.storage_mode === "legacy_full_blob" ? "legacy_full_blob" : "domain",
        dataVersion: contentRevision,
        manifestRevision,
        updatedAt: typeof payload.updated_at === "string" ? payload.updated_at : undefined,
        segmentIds: Array.isArray(payload.segment_ids)
          ? payload.segment_ids.map(String).filter(Boolean)
          : Object.keys(segments).sort(),
      };
      const manifest =
        payload.manifest && typeof payload.manifest === "object"
          ? (payload.manifest as DomainManifest)
          : null;
      const paths = Array.isArray(payload.paths) ? (payload.paths as PathDescriptor[]) : [];
      const scopes = Array.isArray(payload.scopes)
        ? (payload.scopes as PkmScopeRegistryEntry[])
        : [];
      return {
        schemaVersion: "pkm_domain_snapshot.v1",
        userId: String(payload.user_id || params.userId),
        domain: String(payload.domain || params.domain),
        encryptedBlob,
        contentRevision,
        manifest: manifest ? { ...manifest, paths, scope_registry: scopes } : null,
        manifestRevision,
        paths,
        scopes,
        updatedAt: typeof payload.updated_at === "string" ? payload.updated_at : null,
        etag,
        segmentIds: encryptedBlob.segmentIds || [],
      };
    })();

    this.domainSnapshotInflight.set(dedupeKey, request);
    try {
      return await request;
    } finally {
      if (this.domainSnapshotInflight.get(dedupeKey) === request) {
        this.domainSnapshotInflight.delete(dedupeKey);
      }
    }
  }

  static async loadDomainSnapshot(params: {
    userId: string;
    domain: string;
    vaultKey: string;
    vaultOwnerToken?: string;
    segmentIds?: string[];
    force?: boolean;
    allowCloudDuringLocalWorkspace?: boolean;
  }): Promise<{ snapshot: DomainSnapshotV1 | null; data: Record<string, unknown> | null }> {
    const snapshot = await this.getDomainSnapshot(params);
    if (!snapshot) return { snapshot: null, data: null };
    return { snapshot, data: await this.decryptDomainSnapshot({ snapshot, vaultKey: params.vaultKey, segmentIds: params.segmentIds }) };
  }

  /** Decrypt the already revision-coherent read, without a second domain fetch. */
  static async decryptDomainSnapshot(params: {
    snapshot: DomainSnapshotV1;
    vaultKey: string;
    segmentIds?: string[];
  }): Promise<Record<string, unknown>> {
    const { snapshot } = params;
    const decrypted = await this.decryptDomainBlob({
      vaultKey: params.vaultKey,
      domain: snapshot.domain,
      blob: snapshot.encryptedBlob,
      segmentIds: params.segmentIds,
    });
    if (snapshot.encryptedBlob.storageMode === "legacy_full_blob") {
      const domainData = decrypted[snapshot.domain];
      return domainData && typeof domainData === "object" && !Array.isArray(domainData)
        ? domainData as Record<string, unknown> : {};
    }
    return decrypted;
  }

  static async loadDomainDataWithBlob(params: {
    userId: string;
    domain: string;
    vaultKey: string;
    vaultOwnerToken?: string;
    segmentIds?: string[];
    forceRefresh?: boolean;
    allowCloudDuringLocalWorkspace?: boolean;
  }): Promise<{
    data: Record<string, unknown> | null;
    blob: EncryptedDomainBlob | null;
  }> {
    const blob = await this.getDomainData(
      params.userId,
      params.domain,
      params.vaultOwnerToken,
      params.segmentIds,
      params.forceRefresh === true,
      params.allowCloudDuringLocalWorkspace,
    );
    if (!blob) {
      return {
        data: null,
        blob: null,
      };
    }

    if (blob.storageMode === "legacy_full_blob") {
      const fullBlob = await this.loadFullBlob({
        userId: params.userId,
        vaultKey: params.vaultKey,
        vaultOwnerToken: params.vaultOwnerToken,
        allowCloudDuringLocalWorkspace: params.allowCloudDuringLocalWorkspace,
      });
      const domainData = fullBlob[params.domain];
      if (!domainData || typeof domainData !== "object" || Array.isArray(domainData)) {
        return {
          data: {},
          blob,
        };
      }
      return {
        data: domainData as Record<string, unknown>,
        blob,
      };
    }

    return {
      data: await this.decryptDomainBlob({
        vaultKey: params.vaultKey,
        domain: params.domain,
        blob,
        segmentIds: params.segmentIds,
      }),
      blob,
    };
  }

  /**
   * Clear all data for a specific domain.
   * This removes the encrypted blob and updates the PKM index.
   *
   * @param userId - User's ID
   * @param domain - Domain key (e.g., "financial")
   * @returns Success status
   */
  static async clearDomain(
    userId: string,
    domain: string,
    vaultOwnerToken?: string
  ): Promise<boolean> {
    const invalidateDomainCaches = () => {
      CacheSyncService.onPkmDomainCleared(userId, domain);
    };

    if (Capacitor.isNativePlatform()) {
      const result = await HushhPersonalKnowledgeModel.clearDomain({
        userId,
        domain,
        vaultOwnerToken: this.getVaultOwnerToken(vaultOwnerToken),
      });
      if (result.success) {
        invalidateDomainCaches();
      }
      return result.success;
    }

    // Web: Use ApiService.apiFetch() for tri-flow compliance
    const response = await ApiService.apiFetch(
      `${this.PKM_API_PREFIX}/domain-data/${userId}/${domain}`,
      {
        method: "DELETE",
        headers: this.getAuthHeaders(vaultOwnerToken),
      }
    );

    if (!response.ok && response.status !== 404) {
      throw new Error(`Failed to clear domain: ${response.status}`);
    }

    invalidateDomainCaches();
    return true;
  }
}

export default PersonalKnowledgeModelService;
