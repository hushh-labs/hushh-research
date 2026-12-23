import { ApiService } from "@/lib/services/api-service";
import {
  CacheService,
  CACHE_KEYS,
  CACHE_TTL,
} from "@/lib/services/cache-service";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { consentReadNeedsRevalidation, currentConsentInvalidationEpoch } from "@/lib/cache/consent-read-after-write";
import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import { DeviceResourceCacheService } from "@/lib/services/device-resource-cache-service";
import { normalizeConsentResponse } from "@/src/lib/consent/normalizeConsent";

export const CONSENT_CENTER_PAGE_SIZE = 20;

export type ConsentCenterActor = "investor" | "ria";
type ConsentCenterCacheActor = ConsentCenterActor | "one";
export type ConsentCenterMode = "consents" | "connections";
export type ConsentCenterView =
  "incoming" | "outgoing" | "active" | "history" | "invites" | "developer";

export interface ConsentCenterEntry {
  id: string;
  kind:
    | "incoming_request"
    | "outgoing_request"
    | "active_grant"
    | "history"
    | "invite"
    | "connection"
    | "connection_request";
  status: string;
  active?: boolean;
  granted?: boolean;
  action: string;
  scope?: string | null;
  scope_description?: string | null;
  scope_icon_name?: string | null;
  scope_color_hex?: string | null;
  counterpart_type: "ria" | "investor" | "person" | "developer" | "self";
  counterpart_id?: string | null;
  counterpart_label?: string | null;
  counterpart_email?: string | null;
  counterpart_secondary_label?: string | null;
  counterpart_image_url?: string | null;
  /** Presentation metadata for connected people, sourced from Connections. */
  counterpart_is_ria?: boolean;
  counterpart_connected_from_contacts?: boolean;
  counterpart_website_url?: string | null;
  request_id?: string | null;
  /** Owner-scoped presentation group; decisions still use each item's entry. */
  bundle_id?: string | null;
  /** Active person requests: the request's human labels, in order. */
  bundle_labels?: string[] | null;
  /** Active person requests: "Food preferences and Dietary constraints". */
  bundle_label?: string | null;
  bundle_complete?: boolean;
  bundle_items?: Array<{
    request_id: string;
    label: string;
    status: string;
    entry?: ConsentCenterEntry | null;
  }>;
  chain_key?: string | null;
  chain_request_count?: number | null;
  chain_request_ids?: string[] | null;
  latest_request_id?: string | null;
  normalized_scope?: string | null;
  consent_chain?: Array<{
    id?: string | null;
    request_id?: string | null;
    status?: string | null;
    action?: string | null;
    issued_at?: number | string | null;
    expires_at?: number | string | null;
    scope?: string | null;
    scope_description?: string | null;
  }> | null;
  identifier_key?: string | null;
  identifier_label?: string | null;
  trail_count?: number | null;
  event_count?: number | null;
  identifier_request_ids?: string[] | null;
  consent_trails?: Array<{
    id?: string | null;
    trail_key?: string | null;
    scope?: string | null;
    scope_description?: string | null;
    normalized_scope?: string | null;
    status?: string | null;
    action?: string | null;
    issued_at?: number | string | null;
    expires_at?: number | string | null;
    latest_request_id?: string | null;
    request_ids?: string[] | null;
    event_count?: number | null;
    events?: Array<{
      id?: string | null;
      request_id?: string | null;
      status?: string | null;
      action?: string | null;
      issued_at?: number | string | null;
      expires_at?: number | string | null;
      scope?: string | null;
      scope_description?: string | null;
    }> | null;
  }> | null;
  invite_id?: string | null;
  relationship_status?: string | null;
  relationship_state?: string | null;
  allowed_next_action?: string | null;
  issued_at?: number | string | null;
  expires_at?: number | string | null;
  approval_timeout_at?: number | string | null;
  request_url?: string | null;
  reason?: string | null;
  is_scope_upgrade?: boolean | null;
  existing_granted_scopes?: string[] | null;
  additional_access_summary?: string | null;
  technical_identity?: {
    user_id?: string | null;
  } | null;
  metadata?: Record<string, unknown> | null;
}

function consentCenterCacheActor(
  actor?: ConsentCenterActor,
): ConsentCenterCacheActor {
  return actor === "ria" || actor === "investor" ? actor : "one";
}

export interface PendingConsentLookupItem {
  request_id: string;
  developer?: string | null;
  agent_id?: string | null;
  requester_label?: string | null;
  requester_image_url?: string | null;
  requester_website_url?: string | null;
  scope: string;
  scope_description?: string | null;
  poll_timeout_at?: number | string | null;
  issued_at?: number | string | null;
  request_url?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown> | null;
  bundle_id?: string | null;
  bundle_label?: string | null;
  bundle_scope_count?: number | null;
  is_scope_upgrade?: boolean | null;
  existing_granted_scopes?: string[] | null;
  additional_access_summary?: string | null;
}

export interface PendingConsentLookupResponse {
  items: PendingConsentLookupItem[];
  missing_request_ids: string[];
}

export interface ConsentRequestorGroup {
  id: string;
  counterpart_type: "ria" | "investor" | "person" | "developer" | "self";
  counterpart_id?: string | null;
  counterpart_label?: string | null;
  latest_request_at?: number | string | null;
  status?: string | null;
  request_count: number;
  scopes: string[];
  entries: ConsentCenterEntry[];
}

export interface SelfActivitySummary {
  active_sessions: number;
  recent_operations_24h: number;
  last_activity_at?: number | string | null;
  recent: Array<{
    id: string;
    agent_id?: string | null;
    scope?: string | null;
    action: string;
    scope_description?: string | null;
    issued_at?: number | string | null;
    expires_at?: number | string | null;
    metadata?: Record<string, unknown> | null;
  }>;
}

export interface ConsentCenterSummary {
  incoming_requests: number;
  outgoing_requests: number;
  active_grants: number;
  invites: number;
  history: number;
  developer_requests: number;
  ria_roster: {
    total: number;
    approved: number;
    pending: number;
    invited: number;
  };
}

export interface ConsentCenterResponse {
  user_id: string;
  persona_state: {
    user_id: string;
    personas: Array<"investor" | "ria">;
    last_active_persona: "investor" | "ria";
    active_persona: "investor" | "ria";
    primary_nav_persona: "investor" | "ria";
    ria_setup_available: boolean;
    ria_switch_available: boolean;
    investor_marketplace_opt_in: boolean;
    iam_schema_ready: boolean;
    mode: "full" | "compat_investor";
  };
  ria_onboarding?: {
    exists: boolean;
    ria_profile_id?: string;
    verification_status: string;
    display_name?: string;
    legal_name?: string | null;
    finra_crd?: string | null;
    sec_iard?: string | null;
  } | null;
  summary: ConsentCenterSummary;
  incoming_requests: ConsentCenterEntry[];
  outgoing_requests: ConsentCenterEntry[];
  active_grants: ConsentCenterEntry[];
  history: ConsentCenterEntry[];
  invites: ConsentCenterEntry[];
  developer_requests: ConsentCenterEntry[];
  connection_requests?: ConsentCenterEntry[];
  requestor_groups: {
    pending: ConsentRequestorGroup[];
    active: ConsentRequestorGroup[];
    previous: ConsentRequestorGroup[];
  };
  self_activity_summary?: SelfActivitySummary | null;
}

export interface ConsentCenterPageSummary {
  user_id: string;
  actor: ConsentCenterActor;
  mode?: ConsentCenterMode;
  counts: {
    pending: number;
    active: number;
    previous: number;
  };
}

export interface ConsentCenterPageListResponse {
  source_read_verified?: boolean;
  user_id: string;
  actor: ConsentCenterActor;
  mode?: ConsentCenterMode;
  surface: "pending" | "active" | "previous";
  query: string;
  page: number;
  limit: number;
  total: number;
  has_more: boolean;
  items: ConsentCenterEntry[];
}

interface FetchCenterOptions {
  idToken: string;
  userId: string;
  actor?: ConsentCenterActor;
  view?: ConsentCenterView;
  force?: boolean;
}

interface CreateRequestOptions {
  idToken: string;
  userId: string;
  payload: {
    subject_user_id: string;
    requester_actor_type?: ConsentCenterActor;
    subject_actor_type?: ConsentCenterActor;
    scope_template_id: string;
    selected_scope?: string;
    duration_mode?: "preset" | "custom";
    duration_hours?: number;
    firm_id?: string;
    reason?: string;
  };
}

export interface HandshakeTimelineEntry {
  id: string;
  action: string;
  status: string;
  scope?: string | null;
  scope_description?: string | null;
  issued_at?: number | string | null;
  expires_at?: number | string | null;
  request_id?: string | null;
  actor: ConsentCenterActor;
  counterpart_id: string;
  metadata?: Record<string, unknown> | null;
}

export interface HandshakeHistoryResponse {
  user_id: string;
  counterpart_id: string;
  actor: ConsentCenterActor;
  page: number;
  limit: number;
  total: number;
  has_more: boolean;
  timeline: HandshakeTimelineEntry[];
}

interface HandshakeHistoryOptions {
  idToken: string;
  counterpartId: string;
  actor?: ConsentCenterActor;
  page?: number;
  limit?: number;
}

interface DisconnectRelationshipOptions {
  idToken: string;
  investor_user_id?: string;
  ria_profile_id?: string;
}

interface ErrorPayload {
  detail?: string;
  error?: string;
}

function normalizeConsentEntry(entry: ConsentCenterEntry): ConsentCenterEntry {
  // ── Local-override precedence matrix (inline) ─────────────────────────────
  // When entry.active is an explicit boolean it carries a local user decision
  // that must bypass every system-derived inference, including the
  // normalizeConsentResponse call below.
  //
  // explicit true  → immediate grant; status is promoted if necessary.
  // explicit false → immediate revocation; normalizeConsentResponse is
  //                  skipped entirely so a concurrent granted:true field
  //                  cannot re-open the entry through the system path.
  //
  // Only when active is absent (undefined) does execution fall through to the
  // original normalization logic — preserving backward compatibility.
  if (typeof entry.active === "boolean") {
    if (entry.active) {
      const status = ["approved", "active", "granted"].includes(entry.status)
        ? entry.status
        : entry.kind === "active_grant"
          ? "active"
          : "approved";
      return { ...entry, status };
    }
    // Explicit local revocation — return entry as-is, no promotion.
    return entry;
  }
  // ── End override matrix ───────────────────────────────────────────────────

  const normalized = normalizeConsentResponse({
    active: entry.active,
    granted: entry.granted,
    status: entry.status,
    permissions: entry.existing_granted_scopes || undefined,
    scopes: entry.scope ? [entry.scope] : undefined,
  });
  if (
    normalized.isGranted &&
    !["approved", "active", "granted"].includes(entry.status)
  ) {
    return {
      ...entry,
      status: entry.kind === "active_grant" ? "active" : "approved",
    };
  }
  return entry;
}

function normalizeConsentEntries(
  entries: ConsentCenterEntry[] | undefined,
): ConsentCenterEntry[] {
  return Array.isArray(entries) ? entries.map(normalizeConsentEntry) : [];
}

export class ConsentCenterService {
  static async getCenter(
    options: FetchCenterOptions,
  ): Promise<ConsentCenterResponse> {
    const {
      idToken,
      userId,
      actor = "investor",
      view = "incoming",
      force = false,
    } = options;
    const cacheKey = CACHE_KEYS.CONSENT_CENTER(userId, `${actor}:${view}`);
    const cache = CacheService.getInstance();

    if (!force) {
      const cached = cache.get<ConsentCenterResponse>(cacheKey);
      if (cached) return cached;
    }

    const query = new URLSearchParams({ actor, view });
    const response = await ApiService.apiFetch(
      `/api/consent/center?${query.toString()}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${idToken}`,
        },
      },
    );

    const payload = (await response
      .json()
      .catch(() => ({}))) as ConsentCenterResponse & {
      detail?: string;
      error?: string;
    };

    if (!response.ok) {
      const message =
        payload.detail || payload.error || `Request failed: ${response.status}`;
      throw new Error(message);
    }

    payload.requestor_groups = payload.requestor_groups || {
      pending: [],
      active: [],
      previous: [],
    };
    payload.incoming_requests = normalizeConsentEntries(
      payload.incoming_requests,
    );
    payload.outgoing_requests = normalizeConsentEntries(
      payload.outgoing_requests,
    );
    payload.active_grants = normalizeConsentEntries(payload.active_grants);
    payload.history = normalizeConsentEntries(payload.history);
    payload.invites = normalizeConsentEntries(payload.invites);
    payload.developer_requests = normalizeConsentEntries(
      payload.developer_requests,
    );
    payload.connection_requests = normalizeConsentEntries(
      payload.connection_requests,
    );
    payload.self_activity_summary = payload.self_activity_summary || null;

    cache.set(cacheKey, payload, CACHE_TTL.MEDIUM);
    cache.set(
      CACHE_KEYS.CONSENT_CENTER(userId, "all"),
      payload,
      CACHE_TTL.MEDIUM,
    );
    return payload;
  }

  static async listOutgoingRequests(
    idToken: string,
  ): Promise<{ items: ConsentCenterEntry[] }> {
    const response = await ApiService.apiFetch(
      "/api/consent/requests/outgoing",
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${idToken}`,
        },
      },
    );
    const payload = (await response.json().catch(() => ({ items: [] }))) as {
      items?: ConsentCenterEntry[];
      detail?: string;
      error?: string;
    };
    if (!response.ok) {
      throw new Error(
        payload.detail || payload.error || `Request failed: ${response.status}`,
      );
    }
    return { items: normalizeConsentEntries(payload.items) };
  }

  static async lookupPendingRequests(options: {
    vaultOwnerToken: string;
    userId: string;
    requestIds: string[];
  }): Promise<PendingConsentLookupResponse> {
    const uniqueRequestIds = Array.from(
      new Set(
        options.requestIds.map((requestId) => requestId.trim()).filter(Boolean),
      ),
    );
    if (uniqueRequestIds.length === 0) {
      return { items: [], missing_request_ids: [] };
    }
    const query = new URLSearchParams({ userId: options.userId });
    for (const requestId of uniqueRequestIds) {
      query.append("request_id", requestId);
    }
    const response = await ApiService.apiFetch(
      `/api/consent/pending/lookup?${query.toString()}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${options.vaultOwnerToken}`,
        },
      },
    );
    const payload = (await response
      .json()
      .catch(() => ({}))) as PendingConsentLookupResponse & ErrorPayload;
    if (!response.ok) {
      throw new Error(
        payload.detail || payload.error || `Request failed: ${response.status}`,
      );
    }
    return {
      items: Array.isArray(payload.items) ? payload.items : [],
      missing_request_ids: Array.isArray(payload.missing_request_ids)
        ? payload.missing_request_ids
        : [],
    };
  }

  static async getSummary(options: {
    idToken: string;
    userId: string;
    actor?: ConsentCenterActor;
    mode?: ConsentCenterMode;
    force?: boolean;
  }): Promise<ConsentCenterPageSummary> {
    const actor = options.actor;
    const cacheActor = consentCenterCacheActor(actor);
    const mode = options.mode || "consents";
    const cacheKey = CACHE_KEYS.CONSENT_CENTER_SUMMARY(
      options.userId,
      `${cacheActor}:${mode}`,
    );
    const deviceResourceKey = `consent_center_summary:${cacheActor}:${mode}`;
    const cache = CacheService.getInstance();
    const revalidate = consentReadNeedsRevalidation(options.userId);
    const generation = getAuthSessionGeneration();
    const version = currentConsentInvalidationEpoch(options.userId);
    const isCurrent = () => generation === getAuthSessionGeneration()
      && version === currentConsentInvalidationEpoch(options.userId);

    if (!options.force) {
      const cached = cache.get<ConsentCenterPageSummary>(cacheKey);
      if (cached) return cached;
    }

    const fetchFresh = async (): Promise<ConsentCenterPageSummary> => {
      const query = new URLSearchParams({ mode });
      if (actor) query.set("actor", actor);
      const response = await ApiService.apiFetch(
        `/api/consent/center/summary?${query.toString()}`,
        {
          method: "GET",
          isEffectCurrent: () => generation === getAuthSessionGeneration(),
          headers: {
            Authorization: `Bearer ${options.idToken}`,
            ...(revalidate ? { "Cache-Control": "no-cache" } : {}),
          },
        },
      );
      const payload = (await response
        .json()
        .catch(() => ({}))) as ConsentCenterPageSummary & ErrorPayload;
      if (!response.ok) {
        throw new Error(
          payload.detail ||
            payload.error ||
            `Request failed: ${response.status}`,
        );
      }
      if (isCurrent()) {
        cache.set(cacheKey, payload, CACHE_TTL.MEDIUM);
        void DeviceResourceCacheService.write({
          userId: options.userId,
          resourceKey: deviceResourceKey,
          value: payload,
          ttlMs: CACHE_TTL.SESSION,
        }).catch(() => undefined);
      }
      return payload;
    };

    const inflightKey = JSON.stringify([cacheKey, generation, version]);

    const startOrJoinInflight = (): Promise<ConsentCenterPageSummary> => {
      const existingInflight = this.summaryFetchInflight.get(inflightKey);
      if (existingInflight) return existingInflight;
      const requestPromise = fetchFresh().finally(() => {
        if (this.summaryFetchInflight.get(inflightKey) === requestPromise) {
          this.summaryFetchInflight.delete(inflightKey);
        }
      });
      this.summaryFetchInflight.set(inflightKey, requestPromise);
      return requestPromise;
    };

    // Stale-while-revalidate: on an in-memory miss, fall back to the persisted
    // IndexedDB device cache so a page reload after unlock returns the last
    // known summary instantly instead of blocking on a cold backend call.
    // The fresh fetch then runs in the background to update both tiers. Right
    // after the person's own consent change the stored copy predates it.
    if (!options.force && !revalidate) {
      const stored =
        await DeviceResourceCacheService.read<ConsentCenterPageSummary>({
          userId: options.userId,
          resourceKey: deviceResourceKey,
        });
      if (stored && isCurrent()) {
        cache.set(cacheKey, stored, CACHE_TTL.MEDIUM);
        void this.refreshSummaryInBackground(inflightKey, startOrJoinInflight);
        return stored;
      }
    }

    return startOrJoinInflight();
  }

  private static readonly summaryFetchInflight = new Map<
    string,
    Promise<ConsentCenterPageSummary>
  >();

  private static readonly listFetchInflight = new Map<
    string,
    Promise<ConsentCenterPageListResponse>
  >();

  private static readonly summaryRefreshInflight = new Map<
    string,
    Promise<void>
  >();

  private static refreshSummaryInBackground(
    cacheKey: string,
    fetchFresh: () => Promise<ConsentCenterPageSummary>,
  ): Promise<void> {
    const existing = this.summaryRefreshInflight.get(cacheKey);
    if (existing) return existing;
    const run = fetchFresh()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (this.summaryRefreshInflight.get(cacheKey) === run) {
          this.summaryRefreshInflight.delete(cacheKey);
        }
      });
    this.summaryRefreshInflight.set(cacheKey, run);
    return run;
  }

  static async sourceFence(idToken: string, userId: string): Promise<string> {
    const response = await ApiService.apiFetch(
      "/api/consent/center/source-fence",
      { cache: "no-store", headers: { Authorization: `Bearer ${idToken}` } },
    );
    if (!response.ok) throw new Error("Consent source inventory unavailable");
    const value = await response.json();
    if (
      value.user_id !== userId ||
      typeof value.fence !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.fence)
    )
      throw new Error("Consent inventory verification failed");
    return value.fence;
  }

  static async listEntries(options: {
    idToken: string;
    userId: string;
    actor?: ConsentCenterActor;
    mode?: ConsentCenterMode;
    surface: "pending" | "active" | "previous";
    requestView?: "received" | "sent";
    q?: string;
    page?: number;
    limit?: number;
    top?: number;
    force?: boolean;
    sourceRead?: boolean;
    signal?: AbortSignal;
  }): Promise<ConsentCenterPageListResponse> {
    options.signal?.throwIfAborted();
    const actor = options.actor;
    const cacheActor = consentCenterCacheActor(actor);
    const mode = options.mode || "consents";
    const requestView = options.requestView === "sent" ? "sent" : "received";
    const listScope = `${cacheActor}:${mode}${requestView === "sent" ? ":sent" : ""}`;
    const q = options.q || "";
    const previewTop =
      typeof options.top === "number"
        ? Math.max(1, Math.min(options.top, 10))
        : null;
    const page = previewTop ? 1 : options.page || 1;
    const limit = previewTop ?? (options.limit || CONSENT_CENTER_PAGE_SIZE);
    const cacheKey = previewTop
      ? CACHE_KEYS.CONSENT_CENTER_PREVIEW(
          options.userId,
          listScope,
          options.surface,
          previewTop,
        )
      : CACHE_KEYS.CONSENT_CENTER_LIST(
          options.userId,
          listScope,
          options.surface,
          q,
          page,
          limit,
        );
    const cache = CacheService.getInstance();
    if (!options.force && !options.sourceRead) {
      const cached = cache.get<ConsentCenterPageListResponse>(cacheKey);
      if (cached) return cached;
    }
    const generation = getAuthSessionGeneration();
    const version = currentConsentInvalidationEpoch(options.userId);
    const inflightKey =
      !options.signal && !options.sourceRead
        ? JSON.stringify([cacheKey, generation, version, Boolean(options.force)])
        : null;
    if (inflightKey) {
      const existingInflight = this.listFetchInflight.get(inflightKey);
      if (existingInflight) return existingInflight;
    }

    const fetchList = async (): Promise<ConsentCenterPageListResponse> => {
      const query = new URLSearchParams({
        mode,
        surface: options.surface,
      });
      if (options.sourceRead) query.set("source_read", "true");
      if (actor) query.set("actor", actor);
      if (requestView === "sent") query.set("request_view", "sent");
      if (previewTop) {
        query.set("top", String(previewTop));
      } else {
        query.set("page", String(page));
        query.set("limit", String(limit));
      }
      if (q.trim()) query.set("q", q.trim());
      const response = await ApiService.apiFetch(
        `/api/consent/center/list?${query.toString()}`,
        {
          method: "GET",
          signal: options.signal,
          isEffectCurrent: () => generation === getAuthSessionGeneration(),
          headers: {
            Authorization: `Bearer ${options.idToken}`,
            ...(consentReadNeedsRevalidation(options.userId)
              ? { "Cache-Control": "no-cache" }
              : {}),
          },
        },
      );
      const payload = (await response
        .json()
        .catch(() => ({}))) as ConsentCenterPageListResponse & ErrorPayload;
      options.signal?.throwIfAborted();
      if (!response.ok) {
        throw new Error(
          payload.detail || payload.error || `Request failed: ${response.status}`,
        );
      }
      payload.items = normalizeConsentEntries(payload.items);
      if (!options.sourceRead && generation === getAuthSessionGeneration()
        && version === currentConsentInvalidationEpoch(options.userId)) {
        cache.set(cacheKey, payload, CACHE_TTL.MEDIUM);
      }
      return payload;
    };

    if (!inflightKey) {
      return fetchList();
    }
    const requestPromise = fetchList().finally(() => {
      if (this.listFetchInflight.get(inflightKey) === requestPromise) {
        this.listFetchInflight.delete(inflightKey);
      }
    });
    this.listFetchInflight.set(inflightKey, requestPromise);
    return requestPromise;
  }

  static async createRequest(options: CreateRequestOptions) {
    const { idToken, userId, payload } = options;
    const response = await ApiService.apiFetch("/api/consent/requests", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        duration_mode: "preset",
        requester_actor_type: "ria",
        subject_actor_type: "investor",
        ...payload,
      }),
    });

    const body = (await response.json().catch(() => ({}))) as {
      detail?: string;
      error?: string;
      request_id?: string;
      scope?: string;
      status?: string;
      expires_at?: number;
    };

    if (!response.ok) {
      throw new Error(
        body.detail || body.error || `Request failed: ${response.status}`,
      );
    }

    CacheSyncService.onConsentMutated(userId);
    return body;
  }

  static async getHandshakeHistory(
    options: HandshakeHistoryOptions,
  ): Promise<HandshakeHistoryResponse> {
    const {
      idToken,
      counterpartId,
      actor = "investor",
      page = 1,
      limit = 50,
    } = options;
    const query = new URLSearchParams({
      counterpart_id: counterpartId,
      actor,
      page: String(page),
      limit: String(limit),
    });
    const response = await ApiService.apiFetch(
      `/api/consent/handshake/history?${query.toString()}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${idToken}`,
        },
      },
    );

    const payload = (await response
      .json()
      .catch(() => ({}))) as HandshakeHistoryResponse & ErrorPayload;
    if (!response.ok) {
      throw new Error(
        payload.detail || payload.error || `Request failed: ${response.status}`,
      );
    }
    payload.timeline = Array.isArray(payload.timeline) ? payload.timeline : [];
    return payload;
  }

  static async disconnectRelationship(options: DisconnectRelationshipOptions) {
    const response = await ApiService.apiFetch(
      "/api/consent/relationships/disconnect",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${options.idToken}`,
        },
        body: JSON.stringify({
          investor_user_id: options.investor_user_id,
          ria_profile_id: options.ria_profile_id,
        }),
      },
    );

    const body = (await response.json().catch(() => ({}))) as {
      detail?: string;
      error?: string;
      relationship_status?: string;
      revoked_scopes?: string[];
    };

    if (!response.ok) {
      throw new Error(
        body.detail || body.error || `Request failed: ${response.status}`,
      );
    }

    if (options.investor_user_id) {
      CacheSyncService.onConsentMutated(options.investor_user_id);
    }
    return body;
  }

  /** The server takes the owner from the sign-in; userId only refreshes caches. */
  static async clearHistory(options: { idToken: string; userId: string }) {
    const response = await ApiService.apiFetch("/api/consent/history/clear", {
      method: "POST",
      headers: { Authorization: `Bearer ${options.idToken}` },
    });
    if (!response.ok) throw new Error(`Request failed: ${response.status}`);
    CacheSyncService.onConsentMutated(options.userId);
  }

  static async clearSystemLogs(options: { idToken: string; userId?: string | null }) {
    const response = await ApiService.apiFetch(
      "/api/consent/history/clear-system-logs",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.idToken}`,
        },
      },
    );
    const body = (await response.json().catch(() => ({}))) as {
      detail?: string;
      error?: string;
      cleared?: number;
    };
    if (!response.ok) {
      throw new Error(
        body.detail || body.error || `Request failed: ${response.status}`,
      );
    }
    if (options.userId) {
      CacheSyncService.onConsentMutated(options.userId);
    }
    return body;
  }
}
