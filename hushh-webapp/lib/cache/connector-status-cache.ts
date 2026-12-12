"use client";

/**
 * Vault-epoch-scoped SWR metadata cache for Private Connector statuses.
 *
 * Security boundary:
 * - Stores ONLY non-secret status enums and boolean capability flags
 *   (`read`, `manage`) in memory (`CacheService` bounded O(1) LRU).
 * - Never persists to localStorage, sessionStorage, or IndexedDB.
 * - Never holds OAuth tokens, refresh tokens, codes, emails, or grant IDs.
 * - Automatically purges all prior-epoch snapshots whenever the vault
 *   session epoch advances (lock, sign-out, or owner switch).
 */

import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import {
  PRIVATE_GOOGLE_CONNECTOR_CHANGED,
  PRIVATE_MAIL_GRANTS_CHANGED,
  privateGoogleStatus,
} from "@/lib/services/private-google-connections";

const PRIVATE_GOOGLE_CONNECTOR_CHANGED_EVENT = PRIVATE_GOOGLE_CONNECTOR_CHANGED;
const PRIVATE_MAIL_GRANTS_CHANGED_EVENT = PRIVATE_MAIL_GRANTS_CHANGED;
import { GOOGLE_CONNECTORS, type GoogleConnector } from "@/lib/one/connector-credential-seal";
import {
  isVaultSessionEpochCurrent,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

export type PrivateGoogleConnectorStatusValue =
  | "connected"
  | "needs_reauth"
  | "absent"
  | "unavailable";

export interface PrivateGoogleConnectorSnapshot {
  statuses: Partial<Record<GoogleConnector, PrivateGoogleConnectorStatusValue>>;
  managed: Partial<Record<GoogleConnector, boolean>>;
  readable: Partial<Record<GoogleConnector, boolean>>;
}

export type StripeConnectorStatusValue =
  | "unchecked"
  | "saved"
  | "connected"
  | "verified"
  | "sign_in_needed"
  | "unavailable";

export interface PeekedConnectorStatuses {
  data: PrivateGoogleConnectorSnapshot;
  isFresh: boolean;
  isStale: boolean;
  ageMs: number;
}

/** Fresh window before quiet background SWR revalidation triggers (matches CACHE_TTL.SHORT). */
export const CONNECTOR_STATUS_FRESH_TTL_MS = 60 * 1000; // 60s
/** Maximum stale fallback window rendered synchronously while revalidating. */
export const CONNECTOR_STATUS_STALE_WINDOW_MS = 10 * 60 * 1000; // 10m

const PRIVATE_GOOGLE_PREFIX = "private_google_connectors_";
const STRIPE_STATUS_PREFIX = "stripe_connector_status_";

function privateGoogleCacheKey(userId: string, vaultEpoch: number): string {
  return typeof CACHE_KEYS?.PRIVATE_GOOGLE_CONNECTOR_STATUSES === "function"
    ? CACHE_KEYS.PRIVATE_GOOGLE_CONNECTOR_STATUSES(userId, vaultEpoch)
    : `${PRIVATE_GOOGLE_PREFIX}${userId}_e${vaultEpoch}`;
}

function stripeStatusCacheKey(userId: string, vaultEpoch: number): string {
  return typeof CACHE_KEYS?.STRIPE_CONNECTOR_STATUS === "function"
    ? CACHE_KEYS.STRIPE_CONNECTOR_STATUS(userId, vaultEpoch)
    : `${STRIPE_STATUS_PREFIX}${userId}_e${vaultEpoch}`;
}

let epochWatcherBound = false;
let grantMutationWatcherBound = false;

function ensureEpochPurgeSubscription(): void {
  if (!epochWatcherBound) {
    epochWatcherBound = true;
    subscribeVaultSessionEpoch(() => {
      const cache = CacheService.getInstance();
      cache?.invalidatePattern?.(PRIVATE_GOOGLE_PREFIX);
      cache?.invalidatePattern?.(STRIPE_STATUS_PREFIX);
    });
  }
  if (!grantMutationWatcherBound && typeof window !== "undefined") {
    grantMutationWatcherBound = true;
    const invalidate = () => {
      const cache = CacheService.getInstance();
      cache?.invalidatePattern?.(PRIVATE_GOOGLE_PREFIX);
    };
    window.addEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED_EVENT, invalidate);
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED_EVENT, invalidate);
  }
}

function fingerprintGoogleSnapshot(snapshot: PrivateGoogleConnectorSnapshot): string {
  return GOOGLE_CONNECTORS.map(
    (connector) =>
      `${connector}:${snapshot.statuses[connector] ?? ""}:${snapshot.managed[connector] ? 1 : 0}:${snapshot.readable[connector] ? 1 : 0}`,
  ).join("|");
}

/**
 * Synchronous, render-safe O(1) L1 peek for private Google connector metadata.
 * Returns null if cold, expired past the 10-minute SWR window, or outside the
 * active vault session epoch.
 */
export function peekPrivateGoogleConnectorStatuses(
  userId: string | null | undefined,
  vaultEpoch: number,
): PeekedConnectorStatuses | null {
  ensureEpochPurgeSubscription();
  if (!userId || !isVaultSessionEpochCurrent(vaultEpoch)) return null;
  const cache = CacheService.getInstance();
  if (typeof cache?.peek !== "function") return null;
  const key = privateGoogleCacheKey(userId, vaultEpoch);
  const snapshot = cache.peek<PrivateGoogleConnectorSnapshot>(key);
  if (!snapshot) return null;
  if (snapshot.ageMs > CONNECTOR_STATUS_STALE_WINDOW_MS) {
    cache.invalidate(key);
    return null;
  }
  return {
    data: snapshot.data,
    isFresh: snapshot.isFresh,
    isStale: snapshot.isStale,
    ageMs: snapshot.ageMs,
  };
}

/**
 * Write-through update guarded by canonical snapshot fingerprint so unchanged
 * background polls never trigger redundant React subscriber updates.
 */
export function writePrivateGoogleConnectorStatuses(
  userId: string,
  vaultEpoch: number,
  snapshot: PrivateGoogleConnectorSnapshot,
): boolean {
  ensureEpochPurgeSubscription();
  if (!userId || !isVaultSessionEpochCurrent(vaultEpoch)) return false;
  const cache = CacheService.getInstance();
  if (typeof cache?.setIfChanged !== "function") return false;
  const key = privateGoogleCacheKey(userId, vaultEpoch);
  return cache.setIfChanged(
    key,
    snapshot,
    CONNECTOR_STATUS_FRESH_TTL_MS,
    fingerprintGoogleSnapshot(snapshot),
  );
}

/**
 * Batched, single-flight status fetch for all 4 Google Workspace connectors.
 * - Returns cached snapshot immediately when fresh and `force` is not set.
 * - Coalesces N concurrent mounts/row clicks/prewarms into 1 parallel batch.
 * - Drops results silently if owner or vault epoch changed mid-flight.
 */
export async function fetchPrivateGoogleConnectorStatuses(
  userId: string,
  vaultEpoch: number,
  options: {
    force?: boolean;
    isCurrent?: () => boolean;
  } = {},
): Promise<PrivateGoogleConnectorSnapshot | null> {
  ensureEpochPurgeSubscription();
  if (!userId || !isVaultSessionEpochCurrent(vaultEpoch)) return null;
  const { force = false, isCurrent } = options;
  if (!force) {
    const warm = peekPrivateGoogleConnectorStatuses(userId, vaultEpoch);
    if (warm?.isFresh) {
      return warm.data;
    }
  }
  const cache = CacheService.getInstance();
  const key = privateGoogleCacheKey(userId, vaultEpoch);
  const dedupeKey = force ? `${key}:force` : key;
  const runFetch = async (): Promise<PrivateGoogleConnectorSnapshot> => {
    const rows = await Promise.all(
      GOOGLE_CONNECTORS.map(async (connector) => {
        try {
          const status = await privateGoogleStatus(connector);
          return [
            connector,
            status.status as PrivateGoogleConnectorStatusValue,
            Boolean(status.capabilities.manage),
            Boolean(status.capabilities.read),
          ] as const;
        } catch {
          return [connector, "unavailable" as const, false, false] as const;
        }
      }),
    );
    return {
      statuses: Object.fromEntries(rows.map(([connector, status]) => [connector, status])),
      managed: Object.fromEntries(rows.map(([connector, , manage]) => [connector, manage])),
      readable: Object.fromEntries(rows.map(([connector, , , read]) => [connector, read])),
    };
  };
  const result =
    typeof cache?.dedupe === "function"
      ? await cache.dedupe<PrivateGoogleConnectorSnapshot>(dedupeKey, runFetch)
      : await runFetch();
  if (!isVaultSessionEpochCurrent(vaultEpoch) || isCurrent?.() === false) {
    return null;
  }
  writePrivateGoogleConnectorStatuses(userId, vaultEpoch, result);
  return result;
}

/**
 * Quiet fire-and-forget prewarm invoked after vault unlock or on Profile pane
 * pointer/focus prewarm. Never throws or surfaces errors.
 */
export function prewarmPrivateGoogleConnectorStatuses(
  userId: string | null | undefined,
  vaultEpoch: number,
): Promise<PrivateGoogleConnectorSnapshot | null> {
  if (!userId || !isVaultSessionEpochCurrent(vaultEpoch)) {
    return Promise.resolve(null);
  }
  const warm = peekPrivateGoogleConnectorStatuses(userId, vaultEpoch);
  if (warm?.isFresh) {
    return Promise.resolve(warm.data);
  }
  return fetchPrivateGoogleConnectorStatuses(userId, vaultEpoch).catch(() => null);
}

/** O(1) owner-scoped purge for explicit logout, disconnect reset, or tests. */
export function purgePrivateGoogleConnectorStatuses(userId?: string | null): void {
  const cache = CacheService.getInstance();
  if (userId) {
    cache?.invalidatePattern?.(`${PRIVATE_GOOGLE_PREFIX}${userId}_`);
    cache?.invalidatePattern?.(`${STRIPE_STATUS_PREFIX}${userId}_`);
    return;
  }
  cache?.invalidatePattern?.(PRIVATE_GOOGLE_PREFIX);
  cache?.invalidatePattern?.(STRIPE_STATUS_PREFIX);
}

export function peekStripeConnectorStatus(
  userId: string | null | undefined,
  vaultEpoch: number,
): StripeConnectorStatusValue | null {
  ensureEpochPurgeSubscription();
  if (!userId || !isVaultSessionEpochCurrent(vaultEpoch)) return null;
  const cache = CacheService.getInstance();
  if (typeof cache?.peek !== "function") return null;
  const key = stripeStatusCacheKey(userId, vaultEpoch);
  const snapshot = cache.peek<StripeConnectorStatusValue>(key);
  if (!snapshot || snapshot.ageMs > CONNECTOR_STATUS_STALE_WINDOW_MS) {
    if (snapshot) cache.invalidate(key);
    return null;
  }
  return snapshot.data;
}

export function writeStripeConnectorStatus(
  userId: string | null | undefined,
  vaultEpoch: number,
  status: StripeConnectorStatusValue,
): void {
  ensureEpochPurgeSubscription();
  if (!userId || !isVaultSessionEpochCurrent(vaultEpoch)) return;
  const cache = CacheService.getInstance();
  if (typeof cache?.setIfChanged !== "function") return;
  cache.setIfChanged(
    stripeStatusCacheKey(userId, vaultEpoch),
    status,
    CONNECTOR_STATUS_FRESH_TTL_MS,
    status,
  );
}

export function clearStripeConnectorStatus(
  userId: string | null | undefined,
  vaultEpoch: number,
): void {
  if (!userId) return;
  const cache = CacheService.getInstance();
  cache?.invalidate?.(stripeStatusCacheKey(userId, vaultEpoch));
}
