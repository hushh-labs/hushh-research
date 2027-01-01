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
import { privateGoogleStatus } from "@/lib/services/private-google-connections";

const PRIVATE_GOOGLE_CONNECTOR_CHANGED_EVENT = "one:private-google-connector-changed";
const PRIVATE_MAIL_GRANTS_CHANGED_EVENT = "one:private-mail-grants-changed";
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

// Invalidation drops in-flight keys but cannot cancel an already running read.
const pendingReads = new Set<{ userId: string; vaultEpoch: number; rows: Set<GoogleConnector> }>();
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
      pendingReads.clear();
      const cache = CacheService.getInstance();
      cache?.invalidatePattern?.(PRIVATE_GOOGLE_PREFIX);
    };
    window.addEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED_EVENT, invalidate);
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED_EVENT, invalidate);
  }
}

type GoogleStatusRow = {
  status: PrivateGoogleConnectorStatusValue;
  managed: boolean;
  readable: boolean;
};

function rowKey(userId: string, epoch: number, connector: GoogleConnector) {
  return `${privateGoogleCacheKey(userId, epoch)}:${connector}`;
}

/** A late save changes one login without announcing sign-in to the new chat. */
export function invalidatePrivateGoogleConnectorStatus(
  userId: string,
  vaultEpoch: number,
  connector: GoogleConnector,
): void {
  if (!userId || !isVaultSessionEpochCurrent(vaultEpoch)) return;
  for (const read of pendingReads) {
    if (read.userId === userId && read.vaultEpoch === vaultEpoch) read.rows.delete(connector);
  }
  CacheService.getInstance()?.invalidate?.(rowKey(userId, vaultEpoch, connector));
}

function peekRow(userId: string, epoch: number, connector: GoogleConnector) {
  const cache = CacheService.getInstance();
  const key = rowKey(userId, epoch, connector);
  const row = cache?.peek?.<GoogleStatusRow>(key);
  if (row && row.ageMs > CONNECTOR_STATUS_STALE_WINDOW_MS) {
    cache.invalidate(key);
    return null;
  }
  return row ?? null;
}

function addRow(data: PrivateGoogleConnectorSnapshot, connector: GoogleConnector, row: GoogleStatusRow) {
  data.statuses[connector] = row.status;
  data.managed[connector] = row.managed;
  data.readable[connector] = row.readable;
}

/** A partial snapshot can paint completed rows but must never suppress an outstanding probe. */
export function peekPrivateGoogleConnectorStatuses(
  userId: string | null | undefined,
  vaultEpoch: number,
): PeekedConnectorStatuses | null {
  ensureEpochPurgeSubscription();
  if (!userId || !isVaultSessionEpochCurrent(vaultEpoch)) return null;
  const data: PrivateGoogleConnectorSnapshot = { statuses: {}, managed: {}, readable: {} };
  let ageMs = 0;
  let isFresh = true;
  let isStale = false;
  for (const connector of GOOGLE_CONNECTORS) {
    const row = peekRow(userId, vaultEpoch, connector);
    if (!row) {
      isFresh = false;
      continue;
    }
    addRow(data, connector, row.data);
    ageMs = Math.max(ageMs, row.ageMs);
    isFresh &&= row.isFresh;
    isStale ||= row.isStale;
  }
  return Object.keys(data.statuses).length ? { data, isFresh, isStale, ageMs } : null;
}

export function writePrivateGoogleConnectorStatuses(
  userId: string,
  vaultEpoch: number,
  snapshot: PrivateGoogleConnectorSnapshot,
): boolean {
  ensureEpochPurgeSubscription();
  if (!userId || !isVaultSessionEpochCurrent(vaultEpoch)) return false;
  const cache = CacheService.getInstance();
  if (typeof cache?.setIfChanged !== "function") return false;
  let changed = false;
  for (const connector of GOOGLE_CONNECTORS) {
    const status = snapshot.statuses[connector];
    if (!status) continue;
    const managed = !!snapshot.managed[connector];
    const readable = !!snapshot.readable[connector];
    if (cache.setIfChanged(
      rowKey(userId, vaultEpoch, connector),
      { status, managed, readable },
      CONNECTOR_STATUS_FRESH_TTL_MS,
      `${status}:${managed}:${readable}`,
    )) changed = true;
  }
  return changed;
}

/** Prewarm and detail share each provider flight. A slow sibling cannot age or delay another row. */
export async function fetchPrivateGoogleConnectorStatuses(
  userId: string,
  vaultEpoch: number,
  options: {
    force?: boolean;
    isCurrent?: () => boolean;
    connector?: GoogleConnector;
  } = {},
): Promise<PrivateGoogleConnectorSnapshot | null> {
  ensureEpochPurgeSubscription();
  const ownerCurrent = () => isVaultSessionEpochCurrent(vaultEpoch) && options.isCurrent?.() !== false;
  if (!userId || !ownerCurrent()) return null;
  const connectors = options.connector ? [options.connector] : GOOGLE_CONNECTORS;
  const read = { userId, vaultEpoch, rows: new Set(connectors) };
  const current = () => pendingReads.has(read) && ownerCurrent();
  const cache = CacheService.getInstance();
  const data: PrivateGoogleConnectorSnapshot = { statuses: {}, managed: {}, readable: {} };
  const load = async (connector: GoogleConnector) => {
    const warm = !options.force && peekRow(userId, vaultEpoch, connector);
    if (warm && warm.isFresh) {
      addRow(data, connector, warm.data);
      return;
    }
    const probe = async (): Promise<GoogleStatusRow> => {
      try {
        const { status, capabilities } = await privateGoogleStatus(connector);
        return { status, managed: !!capabilities.manage, readable: !!capabilities.read };
      } catch {
        return { status: "unavailable", managed: false, readable: false };
      }
    };
    const row = typeof cache?.dedupe === "function"
      ? await cache.dedupe(rowKey(userId, vaultEpoch, connector), probe)
      : await probe();
    if (!current() || !read.rows.has(connector)) return;
    addRow(data, connector, row);
    writePrivateGoogleConnectorStatuses(userId, vaultEpoch, {
      statuses: { [connector]: row.status },
      managed: { [connector]: row.managed },
      readable: { [connector]: row.readable },
    });
  };
  pendingReads.add(read);
  try {
    await Promise.all(connectors.map(load));
    // Unchanged siblings may still warm their own rows, but never publish a
    // snapshot that included a login changed while another row was pending.
    return current() && read.rows.size === connectors.length ? data : null;
  } finally {
    pendingReads.delete(read);
  }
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

/** Owner-scoped purge for explicit logout, disconnect reset, or tests. */
export function purgePrivateGoogleConnectorStatuses(userId?: string | null): void {
  for (const read of pendingReads) {
    if (!userId || read.userId === userId) pendingReads.delete(read);
  }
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
