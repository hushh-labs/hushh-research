"use client";

import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import {
  ConnectedSystemsService,
  type ConnectedSystemMcpResponse,
  type ConnectedSystemSchemaResponse,
  type ConnectedSystemsRegistryResponse,
} from "@/lib/services/connected-systems-service";
import {
  CacheService,
  CACHE_KEYS,
  CACHE_TTL,
} from "@/lib/services/cache-service";

const SAFE_METADATA_TTL_MS = 24 * 60 * 60 * 1000;
const UNAVAILABLE_MAPPING_TTL_MS = 60 * 1000;

export class ConnectedSystemsResourceService {
  private static registryInFlight = new Map<
    string,
    Promise<ConnectedSystemsRegistryResponse>
  >();
  private static schemaInFlight = new Map<string, Promise<ConnectedSystemSchemaResponse>>();
  private static bindingStatusInFlight = new Map<
    string,
    Promise<Array<{ systemId: string; objectType: string; status: string }>>
  >();
  private static bindingStatusByUser = new Map<
    string,
    Array<{ systemId: string; objectType: string; status: string }>
  >();
  private static liveRecordByUserSystem = new Map<
    string,
    { record: ConnectedSystemMcpResponse; cachedAt: number }
  >();

  static {
    subscribeAuthSessionGeneration(() => this.clearProtected());
    let unlock = snapshotVaultUnlockGeneration();
    subscribeVaultSessionEpoch(() => {
      const next = snapshotVaultUnlockGeneration();
      if (next === unlock) return;
      unlock = next;
      this.clearProtected();
    });
  }

  static registryCacheKey(userId: string): string {
    return CACHE_KEYS.CONNECTED_SYSTEMS_REGISTRY(userId);
  }

  static schemaCacheKey(params: {
    userId: string;
    systemId: string;
    objectType: string;
    configurationRevision: number;
  }): string {
    return CACHE_KEYS.CONNECTED_SYSTEM_SCHEMA(
      params.userId,
      params.systemId,
      `${params.objectType}_${params.configurationRevision}`
    );
  }

  static async hydrateRegistry(userId: string): Promise<ConnectedSystemsRegistryResponse | null> {
    if (!userId) return null;
    return CacheService.getInstance().get<ConnectedSystemsRegistryResponse>(this.registryCacheKey(userId));
  }

  private static invalidateMetadata(prefix: string): void {
    for (const key of this.schemaInFlight.keys()) {
      if (key.startsWith(prefix)) this.schemaInFlight.delete(key);
    }
    CacheService.getInstance().invalidatePattern(prefix);
  }

  static async loadRegistry(params: {
    userId: string;
    authToken: string;
  }): Promise<ConnectedSystemsRegistryResponse> {
    const existing = this.registryInFlight.get(params.userId);
    if (existing) return existing;
    const previous = CacheService.getInstance().get<ConnectedSystemsRegistryResponse>(
      this.registryCacheKey(params.userId)
    );
    const request = ConnectedSystemsService.getRegistry(params.authToken).then((registry) => {
      if (this.registryInFlight.get(params.userId) !== request) {
        throw new DOMException("Session changed", "AbortError");
      }
      const revisions = new Map(registry.systems.map(system => [system.systemId, system.configurationRevision]));
      for (const system of previous?.systems ?? []) {
        if (!revisions.has(system.systemId) ||
            (system.configurationRevision != null && system.configurationRevision !== revisions.get(system.systemId))) {
          this.invalidateMetadata(`connected_systems_${params.userId}_schema_${system.systemId}_`);
        }
      }
      CacheService.getInstance().set(this.registryCacheKey(params.userId), registry, CACHE_TTL.MEDIUM);
      return registry;
    });
    this.registryInFlight.set(params.userId, request);
    try {
      return await request;
    } finally {
      if (this.registryInFlight.get(params.userId) === request) this.registryInFlight.delete(params.userId);
    }
  }

  static async hydrateSchema(params: {
    userId: string;
    systemId: string;
    objectType: string;
    configurationRevision: number;
  }): Promise<ConnectedSystemSchemaResponse | null> {
    return CacheService.getInstance().get<ConnectedSystemSchemaResponse>(this.schemaCacheKey(params));
  }

  static async loadSchema(params: {
    userId: string;
    vaultOwnerToken: string;
    systemId: string;
    objectType: string;
    configurationRevision: number;
    forceRefresh?: boolean;
  }): Promise<ConnectedSystemSchemaResponse> {
    const cacheKey = this.schemaCacheKey(params);
    const existing = this.schemaInFlight.get(cacheKey);
    if (existing) return existing;
    const session = snapshotVaultUnlockGeneration();
    const owner = getAuthSessionGeneration();
    const request = ConnectedSystemsService.getSchema({
      vaultOwnerToken: params.vaultOwnerToken,
      systemId: params.systemId,
      objectType: params.objectType,
      forceRefresh: params.forceRefresh,
    }).then((schema) => {
      if (session !== snapshotVaultUnlockGeneration() || owner !== getAuthSessionGeneration()) {
        throw new DOMException("Session changed", "AbortError");
      }
      if (this.schemaInFlight.get(cacheKey) !== request) return schema;
      const ready =
        schema.schemaMappingStatus === "ready" &&
        schema.freshness !== "stale_display_only";
      CacheService.getInstance().set(
        cacheKey,
        schema,
        ready ? SAFE_METADATA_TTL_MS : UNAVAILABLE_MAPPING_TTL_MS
      );
      return schema;
    });
    this.schemaInFlight.set(cacheKey, request);
    try {
      return await request;
    } finally {
      if (this.schemaInFlight.get(cacheKey) === request) this.schemaInFlight.delete(cacheKey);
    }
  }

  static async warmBindingStatuses(params: {
    userId: string;
    vaultOwnerToken: string;
  }): Promise<Array<{ systemId: string; objectType: string; status: string }>> {
    const existing = this.bindingStatusInFlight.get(params.userId);
    if (existing) return existing;
    const request = ConnectedSystemsService.listRecordBindingStatuses(
      params.vaultOwnerToken
    ).then((result) => {
      if (this.bindingStatusInFlight.get(params.userId) !== request) {
        throw new DOMException("Session changed", "AbortError");
      }
      this.bindingStatusByUser.set(params.userId, result.bindings);
      return result.bindings;
    });
    this.bindingStatusInFlight.set(params.userId, request);
    try {
      return await request;
    } finally {
      if (this.bindingStatusInFlight.get(params.userId) === request) this.bindingStatusInFlight.delete(params.userId);
    }
  }

  static getBindingStatuses(
    userId: string
  ): Array<{ systemId: string; objectType: string; status: string }> {
    return this.bindingStatusByUser.get(userId) ?? [];
  }

  static rememberLiveRecord(
    userId: string,
    systemId: string,
    record: ConnectedSystemMcpResponse
  ): void {
    this.liveRecordByUserSystem.set(`${userId}:${systemId}`, {
      record,
      cachedAt: Date.now(),
    });
  }

  static forgetLiveRecord(userId: string, systemId: string): void {
    this.liveRecordByUserSystem.delete(`${userId}:${systemId}`);
  }

  static rememberBindingStatus(
    userId: string,
    nextStatus: { systemId: string; objectType: string; status: string }
  ): void {
    const current = this.bindingStatusByUser.get(userId) ?? [];
    this.bindingStatusByUser.set(userId, [
      ...current.filter(
        (candidate) =>
          candidate.systemId !== nextStatus.systemId ||
          candidate.objectType !== nextStatus.objectType
      ),
      nextStatus,
    ]);
  }

  static getLiveRecord(
    userId: string,
    systemId: string
  ): ConnectedSystemMcpResponse | null {
    return this.getLiveRecordSnapshot(userId, systemId)?.record ?? null;
  }

  static getLiveRecordSnapshot(
    userId: string,
    systemId: string
  ): { record: ConnectedSystemMcpResponse; cachedAt: number } | null {
    return this.liveRecordByUserSystem.get(`${userId}:${systemId}`) ?? null;
  }

  static clearProtected(userId?: string): void {
    if (userId === undefined) {
      this.registryInFlight.clear();
      this.bindingStatusInFlight.clear();
      this.bindingStatusByUser.clear();
      this.liveRecordByUserSystem.clear();
      this.invalidateMetadata("connected_systems_");
      return;
    }
    this.registryInFlight.delete(userId);
    this.bindingStatusInFlight.delete(userId);
    this.bindingStatusByUser.delete(userId);
    for (const key of this.liveRecordByUserSystem.keys()) {
      if (key.startsWith(`${userId}:`)) this.liveRecordByUserSystem.delete(key);
    }
    this.invalidateMetadata(`connected_systems_${userId}_`);
  }

  static async purgeUser(userId: string): Promise<void> {
    this.clearProtected(userId);
  }
}
