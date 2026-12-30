/**
 * CacheService - Global in-memory cache with TTL support
 *
 * Singleton pattern for caching API responses and computed data.
 * Reduces redundant API calls across page navigations.
 *
 * Usage:
 *   const cache = CacheService.getInstance();
 *   cache.set("key", data, 5 * 60 * 1000); // 5 min TTL
 *   const data = cache.get<MyType>("key");
 */

interface CacheEntry<T> {
  data: T;
  timestamp: number;
  ttl: number;
  fingerprint?: string;
  lastSnapshot?: CacheSnapshot<T>;
}

export interface CacheSnapshot<T> {
  data: T;
  timestamp: number;
  ttl: number;
  ageMs: number;
  expiresAt: number;
  isFresh: boolean;
  isStale: boolean;
}

type CacheEvent =
  | { type: "set"; key: string }
  | { type: "invalidate"; keys: string[] }
  | { type: "clear" }
  | { type: "invalidate_user"; userId: string; keys: string[] };

type CacheListener = (event: CacheEvent) => void;
/** Tells which keys were removed, also when memory held none of them. */
type RemovalListener = (matches: (key: string) => boolean) => void;
/** A saved value was replaced by a different object. The values are passed on, never kept. */
type ReplaceListener = (key: string, previous: unknown, next: unknown) => void;

// Default TTL: 5 minutes
const DEFAULT_TTL = 5 * 60 * 1000;
// Bounded L1 memory ceiling (O(1) LRU eviction via Map insertion order)
const DEFAULT_MAX_ENTRIES = 512;

class CacheService {
  private cache = new Map<string, CacheEntry<unknown>>();
  private inflight = new Map<string, Promise<unknown>>();
  private listeners = new Set<CacheListener>();
  private removalListeners = new Set<RemovalListener>();
  private replaceListeners = new Set<ReplaceListener>();
  private maxEntries = DEFAULT_MAX_ENTRIES;
  private static instance: CacheService | null = null;

  private constructor() {
    // Private constructor for singleton
  }

  /**
   * Get the singleton instance
   */
  static getInstance(): CacheService {
    if (!CacheService.instance) {
      CacheService.instance = new CacheService();
    }
    return CacheService.instance;
  }

  /**
   * Configure the bounded L1 LRU entry ceiling (primarily for tests/tuning).
   */
  setMaxEntries(limit: number): void {
    const normalized = Math.max(1, Math.floor(limit));
    this.maxEntries = normalized;
    this.enforceBounds();
  }

  getMaxEntries(): number {
    return this.maxEntries;
  }

  private promoteLru(key: string, entry: CacheEntry<unknown>): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
  }

  private enforceBounds(): void {
    while (this.cache.size > this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  private writeEntry<T>(key: string, entry: CacheEntry<T>): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.enforceBounds();
  }

  /**
   * Get cached data if not expired, promoting key to MRU in O(1).
   */
  get<T>(key: string): T | null {
    const entry = this.cache.get(key) as CacheEntry<T> | undefined;
    if (!entry) {
      return null;
    }
    const snapshot = this.peek<T>(key);
    if (!snapshot) {
      return null;
    }
    // Old is not gone: `peek()` still paints the last copy while a new one loads.
    if (snapshot.isStale) return null;
    this.promoteLru(key, entry);
    return snapshot.data;
  }

  /**
   * Inspect a cache entry without invalidating it or mutating order (render-safe).
   */
  peek<T>(key: string): CacheSnapshot<T> | null {
    const entry = this.cache.get(key) as CacheEntry<T> | undefined;
    if (!entry) {
      return null;
    }

    const ageMs = Math.max(0, Date.now() - entry.timestamp);
    const expiresAt = entry.timestamp + entry.ttl;
    const isFresh = ageMs <= entry.ttl;
    const previous = entry.lastSnapshot;
    if (
      previous &&
      Object.is(previous.data, entry.data) &&
      previous.timestamp === entry.timestamp &&
      previous.ttl === entry.ttl &&
      previous.ageMs === ageMs &&
      previous.isFresh === isFresh
    ) {
      return previous;
    }

    const snapshot: CacheSnapshot<T> = {
      data: entry.data,
      timestamp: entry.timestamp,
      ttl: entry.ttl,
      ageMs,
      expiresAt,
      isFresh,
      isStale: !isFresh,
    };
    entry.lastSnapshot = snapshot;
    return snapshot;
  }

  /**
   * Set cached data with optional TTL (bounded O(1) LRU insert/evict).
   */
  set<T>(key: string, data: T, ttlMs: number = DEFAULT_TTL, fingerprint?: string): void {
    const previous = this.cache.get(key);
    this.writeEntry(key, {
      data,
      timestamp: Date.now(),
      ttl: ttlMs,
      fingerprint,
    });
    this.emit({ type: "set", key });
    if (previous) this.announceReplaced(key, previous.data, data);
  }

  /**
   * Write only when the payload fingerprint (or Object.is identity) changed.
   * Refreshes TTL and LRU recency without emitting spurious subscriber updates
   * when background revalidation returns an unchanged snapshot.
   */
  setIfChanged<T>(
    key: string,
    data: T,
    ttlMs: number = DEFAULT_TTL,
    fingerprint?: string,
  ): boolean {
    const existing = this.cache.get(key) as CacheEntry<T> | undefined;
    const now = Date.now();
    if (
      existing &&
      ((fingerprint !== undefined && existing.fingerprint === fingerprint) ||
        (fingerprint === undefined && Object.is(existing.data, data)))
    ) {
      this.writeEntry(key, {
        ...existing,
        timestamp: now,
        ttl: ttlMs,
        lastSnapshot: undefined,
      });
      return false;
    }
    this.writeEntry(key, {
      data,
      timestamp: now,
      ttl: ttlMs,
      fingerprint,
    });
    this.emit({ type: "set", key });
    if (existing) this.announceReplaced(key, existing.data, data);
    return true;
  }

  /**
   * Coalesce N concurrent async reads for the same key into 1 in-flight request (O(1)).
   */
  dedupe<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }
    let started: Promise<T>;
    try {
      started = Promise.resolve(fetcher());
    } catch (error) {
      return Promise.reject(error);
    }
    const task = started.finally(() => {
      if (this.inflight.get(key) === task) {
        this.inflight.delete(key);
      }
    });
    this.inflight.set(key, task);
    return task;
  }

  /** Bring back a copy from an earlier run. It is always old, whatever its age. */
  restore<T>(key: string, data: T, savedAt: number): void {
    if (this.cache.has(key)) return;
    this.cache.set(key, { data, timestamp: Math.min(savedAt, Date.now()), ttl: -1 });
    this.enforceBounds();
    this.emit({ type: "set", key });
  }

  /**
   * Sweep expired entries on demand and return the count removed.
   */
  evictExpired(now: number = Date.now()): number {
    let evicted = 0;
    for (const [key, entry] of this.cache.entries()) {
      if (now - entry.timestamp > entry.ttl) {
        this.cache.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  /**
   * Check if key exists and is not expired
   */
  has(key: string): boolean {
    return this.get(key) !== null;
  }

  /**
   * Invalidate a specific key
   */
  invalidate(key: string): void {
    this.inflight.delete(key);
    this.announceRemoval((candidate) => candidate === key);
    const deleted = this.cache.delete(key);
    if (deleted) {
      this.emit({ type: "invalidate", keys: [key] });
    }
  }

  /**
   * Invalidate all keys matching a pattern (prefix match)
   */
  invalidatePattern(pattern: string): void {
    this.announceRemoval((candidate) => candidate.startsWith(pattern));
    const keysToDelete: string[] = [];

    this.cache.forEach((_, key) => {
      if (key.startsWith(pattern)) {
        keysToDelete.push(key);
      }
    });
    for (const key of this.inflight.keys()) {
      if (key.startsWith(pattern)) {
        this.inflight.delete(key);
      }
    }

    if (keysToDelete.length === 0) return;
    keysToDelete.forEach((key) => this.cache.delete(key));
    this.emit({ type: "invalidate", keys: keysToDelete });
  }

  /**
   * Invalidate a list of keys in one operation.
   */
  invalidateMany(keys: string[]): void {
    if (!keys.length) return;
    const removed = new Set(keys);
    this.announceRemoval((candidate) => removed.has(candidate));
    const deletedKeys: string[] = [];
    for (const key of keys) {
      this.inflight.delete(key);
      if (this.cache.delete(key)) {
        deletedKeys.push(key);
      }
    }
    if (deletedKeys.length > 0) {
      this.emit({ type: "invalidate", keys: deletedKeys });
    }
  }

  /**
   * Invalidate all cache entries scoped to a user.
   * This includes fixed keys + dynamic domain/stock prefixes.
   */
  invalidateUser(userId: string): void {
    this.announceRemoval((candidate) => candidate.includes(userId));
    const keysToDelete = new Set<string>([
      CACHE_KEYS.DIRECT_MESSAGE_INBOX(userId),
      CACHE_KEYS.DIRECT_MESSAGE_THREADS(userId),
      CACHE_KEYS.DIRECT_MESSAGE_ROUTES(userId),
      CACHE_KEYS.DIRECT_MESSAGE_SESSION(userId),
      CACHE_KEYS.DIRECT_MESSAGE_ROUTE_SESSION(userId),
      CACHE_KEYS.PKM_METADATA(userId),
      CACHE_KEYS.PKM_BLOB(userId),
      CACHE_KEYS.PKM_DECRYPTED_BLOB(userId),
      CACHE_KEYS.WALLET_PRESENTATIONS(userId),
      `pkm_memory_document_${userId}`,
      CACHE_KEYS.VAULT_STATUS(userId),
      CACHE_KEYS.VAULT_CHECK(userId),
      CACHE_KEYS.ACCOUNT_IDENTITY(userId),
      CACHE_KEYS.IDENTITY_VERIFICATION(userId),
      CACHE_KEYS.TRUSTED_DEVICES(userId),
      CACHE_KEYS.PRE_VAULT_BOOTSTRAP(userId),
      CACHE_KEYS.ACTIVE_CONSENTS(userId),
      CACHE_KEYS.PENDING_CONSENTS(userId),
      CACHE_KEYS.CONSENT_AUDIT_LOG(userId),
      CACHE_KEYS.CONSENT_CENTER(userId, "all"),
      CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "one:consents"),
      CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "investor"),
      CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "ria"),
      CACHE_KEYS.PORTFOLIO_DATA(userId),
      CACHE_KEYS.KAI_FINANCIAL_RESOURCE(userId),
      CACHE_KEYS.DEVELOPER_ACCESS(userId),
      CACHE_KEYS.PKM_UPGRADE_STATUS(userId),
      CACHE_KEYS.KAI_PROFILE(userId),
      CACHE_KEYS.ANALYSIS_HISTORY(userId),
      CACHE_KEYS.PERSONA_STATE(userId),
      CACHE_KEYS.RIA_ONBOARDING_STATUS(userId),
      CACHE_KEYS.RIA_ROSTER_SUMMARY(userId),
      CACHE_KEYS.RIA_HOME(userId),
      CACHE_KEYS.RIA_PICKS(userId),
      CACHE_KEYS.ONE_LOCATION_STATE(userId),
      CACHE_KEYS.CONNECTED_SYSTEMS_REGISTRY(userId),
      CACHE_KEYS.FEED_UNREAD_COUNT(userId),
      CACHE_KEYS.FEED_LIST(userId),
      CACHE_KEYS.FEED_PRESENTATION(userId),
      CACHE_KEYS.CONNECTIONS_INCOMING(userId),
      CACHE_KEYS.CONNECTOR_FEATURES(userId),
      CACHE_KEYS.GOALS_ACTION_COUNT(userId),
    ]);

    for (const key of this.cache.keys()) {
      if (
        isScreenCopy(key, userId) ||
        key.startsWith(`mail_kyc_display_${userId}_`) ||
        key.startsWith(`mail_kyc_intake_${userId}_`) ||
        key.startsWith(`pkm_domain_resource_${userId}_`) ||
        key.startsWith(`domain_manifest_${userId}_`) ||
        key.startsWith(`domain_data_${userId}_`) ||
        key.startsWith(`domain_blob_${userId}_`) ||
        key.startsWith(`kai_stock_history_${userId}_`) ||
        key.startsWith(`stock_context_${userId}_`) ||
        key.startsWith(`kai_market_home_${userId}_`) ||
        key.startsWith(`kai_market_news_${userId}_`) ||
        key.startsWith(`kai_market_company_facts_${userId}_`) ||
        key.startsWith(`consent_center_${userId}_`) ||
        key.startsWith(`consent_center_summary_${userId}_`) ||
        key.startsWith(`consent_center_preview_${userId}_`) ||
        key.startsWith(`consent_center_list_${userId}_`) ||
        key.startsWith(`ria_clients_${userId}_`) ||
        key.startsWith(`ria_client_detail_${userId}_`) ||
        key.startsWith(`ria_workspace_${userId}_`) ||
        key.startsWith(`marketplace_rias_`) ||
        key.startsWith(`marketplace_investors_`) ||
        key.startsWith(`connected_systems_${userId}_`) ||
        key.startsWith(`connections_first_page_${userId}_`) ||
        key.startsWith(`connect_directory_first_page_${userId}_`) ||
        key.startsWith(`google_connection_${userId}_`) ||
        key.startsWith(`private_google_connectors_${userId}_`) ||
        key.startsWith(`stripe_connector_status_${userId}_`) ||
        key.startsWith(`calendar_invitations_${userId}_`) ||
        key.startsWith(`calendar_insights_${userId}_`) ||
        key === `open_task_rows_${userId}` ||
        key.startsWith(unlockedCopyPrefix(userId)) ||
        key.startsWith(`drive_packet_${userId}_`)
        || key.startsWith(`referral_dashboard_${userId}_`)
      ) {
        keysToDelete.add(key);
      }
    }

    const deletedKeys: string[] = [];
    for (const key of keysToDelete) {
      this.inflight.delete(key);
      if (this.cache.delete(key)) {
        deletedKeys.push(key);
      }
    }
    for (const key of this.inflight.keys()) {
      if (
        key.startsWith(`private_google_connectors_${userId}_`) ||
        key.startsWith(`stripe_connector_status_${userId}_`) ||
        key.startsWith(`google_connection_${userId}_`)
      ) {
        this.inflight.delete(key);
      }
    }

    // Lifecycle listeners must also retire cold requests with no snapshot yet.
    this.emit({ type: "invalidate_user", userId, keys: deletedKeys });
  }

  /**
   * Clear all cached data
   */
  clear(): void {
    this.announceRemoval(() => true);
    this.inflight.clear();
    this.cache.clear();
    this.emit({ type: "clear" });
  }

  /**
   * Get cache statistics (for debugging)
   */
  getStats(): { size: number; maxEntries: number; inflight: number; keys: string[] } {
    return {
      size: this.cache.size,
      maxEntries: this.maxEntries,
      inflight: this.inflight.size,
      keys: Array.from(this.cache.keys()),
    };
  }

  /**
   * Subscribe to cache lifecycle events.
   * Returns an unsubscribe callback.
   */
  subscribe(listener: CacheListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Hear every removal, before memory changes. A sealed copy must go even when memory no longer holds it. */
  subscribeRemoval(listener: RemovalListener): () => void {
    this.removalListeners.add(listener);
    return () => {
      this.removalListeners.delete(listener);
    };
  }

  /** Hear when a saved value is replaced, with both values. */
  subscribeReplaced(listener: ReplaceListener): () => void {
    this.replaceListeners.add(listener);
    return () => this.replaceListeners.delete(listener);
  }

  private announceReplaced(key: string, previous: unknown, next: unknown): void {
    if (Object.is(previous, next)) return;
    for (const listener of this.replaceListeners) {
      try {
        listener(key, previous, next);
      } catch (error) {
        console.error("[CacheService] Replace listener error:", error);
      }
    }
  }

  private announceRemoval(matches: (key: string) => boolean): void {
    for (const listener of this.removalListeners) listener(matches);
  }

  private emit(event: CacheEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.warn("[CacheService] listener error:", error);
      }
    }
  }
}

/** What a screen shows, kept sealed across a restart by `lib/cache/last-copy-store`.
 * Sessions, tokens, vault and admission facts are not here. Neither is Location:
 * who shares, where, and invite codes stay in memory and are read again after a restart. */
const SCREEN_PREFIXES = [
  "calendar_schedule_",
  "connect_directory_first_page_", "connections_first_page_", "connections_incoming_",
  "consent_audit_log_", "consent_center_",
  "direct_message_inbox_", "direct_message_threads_",
  "feed_for_you_", "feed_list_", "feed_unread_count_",
  "goals_action_count_", "goals_view_", "todos_view_",
  "kai_financial_resource_", "kai_market_home_", "kai_market_news_", "kai_stock_history_",
  "person_view_", "referral_dashboard_", "trusted_devices_", "wallet_presentations_",
] as const;

/** Painted from memory only, so shown but never sealed. */
const MEMORY_SCREEN_PREFIXES = [
  "analysis_history_", "calendar_insights_", "calendar_invitations_", "connected_systems_",
  "display:", "mail_brief_", "mail_overview_", "one_location_state_", "open_task_rows_", "ria_", "shown:",
] as const;
const COUNT_KEY = /_count_|_counts_|_summary_|_onboarding_status_|_license_verify_/;

/** Content a person sees on a screen. Counts, sessions and access facts are not. */
export function isDisplayedCopy(key: string): boolean {
  return !COUNT_KEY.test(key) &&
    [...SCREEN_PREFIXES, ...MEMORY_SCREEN_PREFIXES].some((prefix) => key.startsWith(prefix));
}

export const displayCopyPrefix = (ownerId: string) => `display:${ownerId.length}:${ownerId}:`;
/** Kept in memory until the vault locks. Never sealed. */
export const unlockedCopyPrefix = (ownerId: string) => `shown:${ownerId.length}:${ownerId}:`;

export function isScreenCopy(key: string, ownerId: string): boolean {
  if (key.startsWith("display:")) return Boolean(ownerId) && key.startsWith(displayCopyPrefix(ownerId));
  if (key.startsWith("mail_")) {
    if (!ownerId || key.startsWith(`mail_overview_${ownerId}_folder_counts_`)) return false;
    return key.startsWith(`mail_overview_${ownerId}_`) || key.startsWith(`mail_brief_${ownerId}_`);
  }
  return SCREEN_PREFIXES.some((prefix) => key.startsWith(prefix)) && key.includes(ownerId);
}

// Cache key constants for consistency
export const CACHE_KEYS = {
  CONNECTOR_FEATURES: (userId: string) => `connector_features_${userId}`,
  PRIVATE_GOOGLE_CONNECTOR_STATUSES: (userId: string, vaultEpoch: number) =>
    `private_google_connectors_${userId}_e${vaultEpoch}`,
  STRIPE_CONNECTOR_STATUS: (userId: string, vaultEpoch: number) =>
    `stripe_connector_status_${userId}_e${vaultEpoch}`,
  WALLET_PRESENTATIONS: (userId: string) => `wallet_presentations_${userId}`,
  DIRECT_MESSAGE_INBOX: (userId: string) => `direct_message_inbox_${userId}`,
  DIRECT_MESSAGE_THREADS: (userId: string) => `direct_message_threads_${userId}`,
  DIRECT_MESSAGE_ROUTES: (userId: string) => `direct_message_routes_${userId}`,
  DIRECT_MESSAGE_SESSION: (userId: string) => `direct_message_session_${userId}`,
  DIRECT_MESSAGE_ROUTE_SESSION: (userId: string) => `direct_message_route_session_${userId}`,
  GOOGLE_CONNECTION: (userId: string, service: "drive" | "calendar", generation: number, vaultEpoch: number, revision: number) =>
    `google_connection_${userId}_${service}_${generation}_${vaultEpoch}_${revision}`,
  PKM_METADATA: (userId: string) => `pkm_metadata_${userId}`,
  PKM_BLOB: (userId: string) => `pkm_blob_${userId}`,
  PKM_DECRYPTED_BLOB: (userId: string) => `pkm_decrypted_blob_${userId}`,
  DOMAIN_MANIFEST: (userId: string, domain: string) => `domain_manifest_${userId}_${domain}`,
  VAULT_STATUS: (userId: string) => `vault_status_${userId}`,
  VAULT_CHECK: (userId: string) => `vault_check_${userId}`,
  ACCOUNT_IDENTITY: (userId: string) => `account_identity_${userId}`,
  IDENTITY_VERIFICATION: (userId: string) => `identity_verification_${userId}`,
  TRUSTED_DEVICES: (userId: string) => `trusted_devices_${userId}`,
  PRE_VAULT_BOOTSTRAP: (userId: string) => `pre_vault_bootstrap_${userId}`,
  DEVELOPER_ACCESS: (userId: string) => `developer_access_${userId}`,
  ACTIVE_CONSENTS: (userId: string) => `active_consents_${userId}`,
  PORTFOLIO_DATA: (userId: string) => `portfolio_data_${userId}`,
  KAI_FINANCIAL_RESOURCE: (userId: string) => `kai_financial_resource_${userId}`,
  KAI_MARKET_HOME_BASELINE: (userId: string, daysBack: number) =>
    `kai_market_home_${userId}_baseline_v6_${daysBack}`,
  KAI_STOCK_HISTORY: (userId: string, market: "US" | "IN", symbol: string) =>
    `kai_stock_history_${userId}_${market}_${symbol}_1y`,
  KAI_MARKET_FX_USD_INR: (userId: string) => `kai_market_fx_usd_inr_${userId}_v1`,
  KAI_MARKET_COMPANY_FACTS: (userId: string, market: "US" | "IN", symbol: string) =>
    `kai_market_company_facts_${userId}_${market}_${symbol}`,
  KAI_MARKET_HOME_INDIA: (userId: string, daysBack: number) =>
    `kai_market_home_${userId}_india_v1_${daysBack}`,
  KAI_MARKET_NEWS: (
    userId: string,
    scope: string,
    cursor: string | null,
    limit: number,
    daysBack: number,
  ) =>
    `kai_market_news_${userId}_${scope}_${daysBack}_${cursor || "first"}_${limit}`,
  PKM_DOMAIN_RESOURCE: (userId: string, domain: string, segmentSignature: string) =>
    `pkm_domain_resource_${userId}_${domain}_${segmentSignature}`,
  DOMAIN_DATA: (userId: string, domain: string) => `domain_data_${userId}_${domain}`,
  GOALS_ACTION_COUNT: (userId: string) => `goals_action_count_${userId}`,
  ENCRYPTED_DOMAIN_BLOB: (userId: string, domain: string) => `domain_blob_${userId}_${domain}`,
  PENDING_CONSENTS: (userId: string) => `pending_consents_${userId}`,
  CONSENT_AUDIT_LOG: (userId: string) => `consent_audit_log_${userId}`,
  CONSENT_CENTER: (userId: string, scopeKey: string) => `consent_center_${userId}_${scopeKey}`,
  CONSENT_CENTER_SUMMARY: (userId: string, actor: string) =>
    `consent_center_summary_${userId}_${actor}`,
  CONSENT_CENTER_PREVIEW: (userId: string, actor: string, surface: string, top: number) =>
    `consent_center_preview_${userId}_${actor}_${surface}_${top}`,
  CONSENT_CENTER_LIST: (
    userId: string,
    actor: string,
    surface: string,
    query: string,
    page: number,
    limit: number
  ) => `consent_center_list_${userId}_${actor}_${surface}_${query}_${page}_${limit}`,
  FEED_UNREAD_COUNT: (userId: string) => `feed_unread_count_${userId}`,
  FEED_PRESENTATION: (userId: string) => `feed_presentation_${userId}`,
  // First page only; "load more" pagination stays live/uncached so a
  // stale-while-revalidate render on revisit doesn't need to reason about
  // cursor-scoped entries beyond the initial view.
  FEED_FOR_YOU: (userId: string) => `feed_for_you_${userId}`,
  FEED_LIST: (userId: string) => `feed_list_${userId}`,
  // Incoming connection requests, read by the Feed's actionable ("Needs you")
  // zone so a revisit renders the pending Confirm/Decline rows instantly.
  CONNECTIONS_INCOMING: (userId: string) => `connections_incoming_${userId}`,
  // Connect's "My connections" first page, so a revisit paints the list at
  // once and refreshes behind it. Without it Connect opened on "My
  // connections (0) · No connections yet" and jumped when the list landed.
  CONNECTIONS_FIRST_PAGE: (userId: string, audience: string) =>
    `connections_first_page_${userId}_${audience}`,
  // Connect's People/Advisors first page (browse only). It paints a revisit at
  // once and, kept past its freshness, stands in for a read the server refused
  // so people already known are never replaced by an error.
  CONNECT_DIRECTORY_FIRST_PAGE: (userId: string, audience: string) =>
    `connect_directory_first_page_${userId}_${audience}`,
  PERSONA_STATE: (userId: string) => `persona_state_${userId}`,
  RIA_ONBOARDING_STATUS: (userId: string) => `ria_onboarding_status_${userId}`,
  // Cached licence-verify result, keyed by normalized regulator:license so a
  // reopen / stale-prefill repair returns instantly instead of re-scraping.
  RIA_LICENSE_VERIFY: (userId: string, licenseKey: string) =>
    `ria_license_verify_${userId}_${licenseKey}`,
  RIA_ROSTER_SUMMARY: (userId: string) => `ria_roster_summary_${userId}`,
  RIA_HOME: (userId: string) => `ria_home_${userId}`,
  RIA_CLIENTS: (userId: string, query: string, status: string, page: number, limit: number) =>
    `ria_clients_${userId}_${query}_${status}_${page}_${limit}`,
  RIA_CLIENT_DETAIL: (userId: string, investorUserId: string) =>
    `ria_client_detail_${userId}_${investorUserId}`,
  RIA_WORKSPACE: (userId: string, investorUserId: string) =>
    `ria_workspace_${userId}_${investorUserId}`,
  RIA_PICKS: (userId: string) => `ria_picks_${userId}`,
  KAI_PROFILE: (userId: string) => `kai_profile_${userId}`,
  ANALYSIS_HISTORY: (userId: string) => `analysis_history_${userId}`,
  ONE_LOCATION_STATE: (userId: string) => `one_location_state_${userId}`,
  CONNECTED_SYSTEMS_REGISTRY: (userId: string) => `connected_systems_${userId}_registry`,
  CONNECTED_SYSTEM_SCHEMA: (userId: string, systemId: string, objectType: string) =>
    `connected_systems_${userId}_schema_${systemId}_${objectType}`,
  PKM_UPGRADE_STATUS: (userId: string) => `pkm_upgrade_status_${userId}`,
  STOCK_CONTEXT: (userId: string, ticker: string) => `stock_context_${userId}_${ticker}`,
  KAI_MARKET_HOME: (
    userId: string,
    symbolsKey: string,
    daysBack: number,
    pickSource: string = "default"
  ) => `kai_market_home_${userId}_${symbolsKey}_${daysBack}_${pickSource}`,
  KAI_DASHBOARD_PROFILE_PICKS: (userId: string, symbolsKey: string, limit: number) =>
    `kai_dashboard_profile_picks_${userId}_${symbolsKey}_${limit}`,
  MARKETPLACE_RIAS_SEARCH: (queryKey: string) => `marketplace_rias_${queryKey}`,
  MARKETPLACE_INVESTORS_SEARCH: (queryKey: string) => `marketplace_investors_${queryKey}`,
} as const;

// TTL constants
export const CACHE_TTL = {
  SHORT: 1 * 60 * 1000, // 1 minute
  MEDIUM: 5 * 60 * 1000, // 5 minutes
  LONG: 15 * 60 * 1000, // 15 minutes
  SESSION: 30 * 60 * 1000, // 30 minutes
} as const;

export { CacheService };
