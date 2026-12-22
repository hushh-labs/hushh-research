import type { FeedActivityQuery } from "@/lib/feed/activity-query";
export type { FeedActivityQuery } from "@/lib/feed/activity-query";
import { ApiService } from "@/lib/services/api-service";
import { bumpFeedPresentationRevision, currentFeedInvalidationEpoch } from "@/lib/cache/feed-invalidation-epoch";
import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import {
  CACHE_KEYS,
  CACHE_TTL,
  CacheService,
} from "@/lib/services/cache-service";

export type FeedSourceDomain =
  "consent" | "location" | "kai" | "kyc" | "connected_systems" | "connections" | "profile_discovery" | "pwm" | "calendar_email_followup";

/**
 * The private-agent lifecycle vocabulary, emitted by
 * `personal_agent_provisioning_service.py`.
 *
 * Held as a value, not only a type, so a test can iterate it — and so the one
 * check that matters can compare it against the backend's own constants at run
 * time. None of these were in `FeedEventType` at all, which meant the union
 * offered no protection whatsoever against a typo'd or unrendered event name:
 * `FeedItem.event_type` widens to `| string`, so everything compiled either way.
 */
export const PERSONAL_AGENT_EVENT_TYPES = [
  "personal_agent_reserved",
  "personal_agent_provisioning",
  "personal_agent_connecting",
  "personal_agent_ready",
  "personal_agent_failed",
  "personal_agent_provisioning_capped",
  "personal_agent_reaped",
  "personal_agent_updated",
] as const;

export type PersonalAgentEventType = (typeof PERSONAL_AGENT_EVENT_TYPES)[number];

export type FeedEventType =
  | PersonalAgentEventType
  | ProfileDiscoveryEventType
  | "pwm_research"
  | "consent_requested"
  | "consent_granted"
  | "consent_revoked"
  | "location_share_created"
  | "location_share_revoked"
  | "location_share_shortened"
  | "location_share_duration_changed"
  | "location_share_expired"
  | "location_share_viewed"
  | "location_access_request"
  | "location_access_approved"
  | "location_access_denied"
  | "location_access_request_withdrawn"
  | "location_referral_invite"
  | "location_public_invite_submitted"
  | "location_one_network_joined"
  | "location_circle_code_joined"
  | "location_circle_message"
  | "location_circle_member_invite_accepted"
  | "location_sms_contact_added"
  | "location_sms_contact_removed"
  | "circle_member_invited"
  | "circle_member_added"
  | "funding_transfer_status"
  | "kai_analysis_completed"
  | "kyc_status_changed"
  | "connected_systems_approved"
  | "connected_systems_connected"
  | "connected_systems_rejected"
  | "connected_systems_failed"
  | "calendar_connected"
  | "calendar_reconnect_required"
  | "calendar_disconnected"
  | "calendar_event_created"
  | "calendar_event_rescheduled"
  | "calendar_event_canceled"
  | "followup_reminder"
  | "mail_connected"
  | "mail_reconnect_required"
  | "mail_disconnected"
  | "mail_information_request_detected"
  | "mail_receipts_imported"
  | "mail_sync_completed"
  | "mail_sync_failed"
  | "mail_message_sent"
  | "mail_message_failed"
  | "mail_delivery_unconfirmed"
  | "connection_accepted"
  | "advisor_review_requested"
  | "advisor_review_accepted"
  | "advisor_review_updated"
  | "connection_rejected"
  | "connection_revoked"
  | "direct_message_received"
  | "calendar_action_failed"
  | "mail_mailbox_archive"
  | "mail_mailbox_trash"
  | "mail_mailbox_add_label"
  | "mail_mailbox_remove_label"
  | "mail_mailbox_mark_read"
  | "mail_mailbox_mark_unread"
  | "mail_mailbox_failed"
  | "connected_systems_mutation_succeeded"
  | "connected_systems_mutation_partial"
  | "connected_systems_disconnected"
  | "connector_connected"
  | "connector_reconnect_required"
  | "connector_disconnected"
  | "drive_search_completed"
  | "drive_search_limited"
  | "drive_search_failed"
  | "drive_search_stopped"
  | "document_share_request_sent"
  | "drive_share_succeeded"
  | "drive_share_failed"
  | "drive_share_unconfirmed"
  | "drive_trash_succeeded"
  | "drive_trash_failed"
  | "drive_trash_unconfirmed"
  | "drive_bulk_received"
  | "drive_bulk_completed"
  | "drive_bulk_partial"
  | "drive_bulk_failed"
  | "drive_bulk_stopped"
  | "drive_question_withdrawn"
  | "drive_question_retry_required"
  | "kai_analysis_failed"
  | "kai_analysis_canceled"
  | "kai_import_completed"
  | "kai_import_failed"
  | "kai_import_canceled"
  | "consent_denied"
  | "consent_cancelled"
  | "consent_timed_out"
  | "circle_invite_declined"
  | "circle_invite_cancelled"
  | "circle_member_left"
  | "circle_membership_ended"
  | "circle_deleted"
  | "connection_withdrawn";

export type ProfileDiscoveryEventType =
  | "profile_discovery_queued"
  | "profile_discovery_scanning"
  | "profile_discovery_needs_details"
  | "profile_discovery_ready"
  | "profile_discovery_failed"
  | "profile_discovery_claimed"
  | "profile_discovery_cancelled";

export type FeedItem = {
  /** Client-memory reading anchor, never sent to the API or persisted on disk. */
  presentationCreatedAt?: string;
  id: string;
  scope_id?: string;
  agent_label?: string;
  activity_group_id?: string;
  activity_revision?: string;
  subagent_id?: string;
  activity_kind?: "decision" | "outcome" | "routine";
  search_events?: string[];
  location_search_context?: { person: string; circle: string; check_in: boolean }[];
  source_domain: FeedSourceDomain;
  event_type: FeedEventType | string;
  actor_label: string | null;
  metadata: Record<string, unknown>;
  read: boolean;
  created_at: string;
};

export type FeedListResponse = {
  items: FeedItem[];
  next_cursor: string | null;
  unread_count: number;
  live_incidents?: { items: FeedItem[]; next_cursor: string | null };
  /** Opaque revision of the owner's history presentation. */
  history_revision?: string | null;
  clear_version?: string | null;
  read_snapshot?: { up_to_id: string | null; through_time: string | null; fingerprint?: string | null } | null;
};

export type FeedActivityDetail = {
  item: FeedItem;
  milestones: FeedItem[];
  more_milestones: boolean;
  next_cursor: string | null;
  state_source: "recorded_domain_outcomes";
};

/** A removal the server stored for this account. */
export type FeedDismissal = {
  /** The Undo version; a later Clear replaces it. */
  token: string;
  /**
   * Every row the server hid with this removal, including Drive rows the Feed
   * was folding behind the removed row. Null from a server that predates it.
   */
  itemIds: string[] | null;
};

type ErrorPayload = {
  detail?: string | { message?: unknown; code?: unknown };
  error?: string;
};

function feedRequestError(payload: ErrorPayload, status: number): Error {
  const { detail } = payload;
  const { message, code } = typeof detail === "string" ? { message: detail, code: undefined } : detail ?? {};
  const reason = typeof message === "string" ? message : payload.error;
  return Object.assign(new Error(reason || `Request failed: ${status}`), {
    code: typeof code === "string" ? code : undefined,
    status,
  });
}

async function authHeader(idToken: string): Promise<Record<string, string>> {
  return { Authorization: `Bearer ${idToken}` };
}

const unreadCountInFlight = new Map<
  string,
  { promise: Promise<number>; force: boolean; epoch: string }
>();

export class FeedService {
  /** Read-only owner activity; never updates the browse cache or read watermark. */
  static async searchActivity(options: {
    idToken: string; query: FeedActivityQuery; isEffectCurrent?: () => boolean;
  }): Promise<Pick<FeedListResponse, "items" | "next_cursor"> & { top_hit?: {kind:"activity";item:FeedItem}|{kind:"person"|"client";label:string;href:string}|null;suggestion?:string|null; matched_person_ref?: string|null }> {
    const response = await ApiService.apiFetch("/api/one/feed/search", {
      method: "POST", cache: "no-store", isEffectCurrent: options.isEffectCurrent,
      headers: { ...(await authHeader(options.idToken)), "Content-Type": "application/json" },
      body: JSON.stringify(options.query),
    });
    const payload = await response.json();
    if (!response.ok) throw feedRequestError(payload, response.status);
    if (options.isEffectCurrent && !options.isEffectCurrent()) throw new DOMException("Session changed", "AbortError");
    return payload;
  }

  static async activityDetail(options: {
    idToken: string; itemId: string; beforeId?: string; isEffectCurrent?: () => boolean; signal?: AbortSignal;
  }): Promise<FeedActivityDetail> {
    if (!/^[1-9][0-9]{0,18}$/.test(options.itemId)) throw new Error("Invalid activity");
    const response = await ApiService.apiFetch(`/api/one/feed/${encodeURIComponent(options.itemId)}/activity${options.beforeId ? `?before_id=${encodeURIComponent(options.beforeId)}` : ""}`, {
      method: "GET", cache: "no-store", isEffectCurrent: options.isEffectCurrent, signal: options.signal,
      headers: await authHeader(options.idToken),
    });
    const payload = await response.json();
    if (!response.ok) throw feedRequestError(payload, response.status);
    if (options.isEffectCurrent && !options.isEffectCurrent()) throw new DOMException("Session changed", "AbortError");
    return payload;
  }

  private static async postMutation<T>(options: {
    idToken: string;
    userId: string;
    path: string;
    body?: Record<string, string>;
    isEffectCurrent?: () => boolean;
  }): Promise<T> {
    const response = await ApiService.apiFetch(options.path, {
      method: "POST",
      headers: {
        ...(await authHeader(options.idToken)),
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      isEffectCurrent: options.isEffectCurrent,
    });
    const payload = (await response.json().catch(() => ({}))) as T &
      ErrorPayload;
    if (!response.ok) {
      throw feedRequestError(payload, response.status);
    }
    // Also advances the Feed epoch: an older in-flight list/count response
    // cannot refill the cache after this server mutation has settled.
    CacheSyncService.onFeedChanged(options.userId);
    bumpFeedPresentationRevision(options.userId);
    CacheService.getInstance().invalidate(CACHE_KEYS.FEED_PRESENTATION(options.userId));
    return payload as T;
  }

  static async dismiss(options: {
    idToken: string;
    userId: string;
    itemId: string;
    isEffectCurrent?: () => boolean;
  }): Promise<FeedDismissal | null> {
    const result = await this.postMutation<{
      dismissal_token?: unknown;
      dismissed_ids?: unknown;
    }>({
      ...options,
      path: `/api/one/feed/${encodeURIComponent(options.itemId)}/dismiss`,
    });
    if (typeof result.dismissal_token !== "string") return null;
    return {
      token: result.dismissal_token,
      itemIds: Array.isArray(result.dismissed_ids)
        ? result.dismissed_ids.filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          )
        : null,
    };
  }

  static async restore(options: {
    idToken: string;
    userId: string;
    itemId: string;
    dismissalToken: string;
    isEffectCurrent?: () => boolean;
  }): Promise<boolean> {
    const result = await this.postMutation<{ restored?: unknown }>({
      ...options,
      path: `/api/one/feed/${encodeURIComponent(options.itemId)}/restore`,
      body: { dismissal_token: options.dismissalToken },
    });
    return result.restored === true;
  }

  static async clear(options: {
    idToken: string;
    userId: string;
    upToId: string;
    throughTime?: string | null;
    snapshotFingerprint?: string | null;
    isEffectCurrent?: () => boolean;
  }): Promise<string | null> {
    const result = await this.postMutation<{ status: string; clear_version?: string | null; snapshot_changed?: boolean }>({
      idToken: options.idToken,
      userId: options.userId,
      isEffectCurrent: options.isEffectCurrent,
      path: "/api/one/feed/clear",
      // Preserve the full Postgres bigint on the wire.
      body: { up_to_id: options.upToId, ...(options.throughTime ? { through_time: options.throughTime } : {}),
        ...(options.snapshotFingerprint ? { snapshot_fingerprint: options.snapshotFingerprint } : {}) },
    });
    if (result.snapshot_changed) throw new Error("Activity changed. Refresh and try again.");
    return result.clear_version || null;
  }

  /**
   * Clear ended SOS cards from this account's Feed on every device. SOS cards
   * come from vault-gated Location state, so this takes the vault owner token.
   * Resolves with the ids the server holds as cleared; a live share is never
   * cleared.
   */
  static async clearSosCards(options: {
    vaultOwnerToken: string;
    grantIds: string[];
    isEffectCurrent?: () => boolean;
  }): Promise<string[]> {
    const response = await ApiService.apiFetch("/api/one/feed/sos-cards/clear", {
      method: "POST",
      ...(options.isEffectCurrent ? { isEffectCurrent: options.isEffectCurrent } : {}),
      headers: {
        ...(await authHeader(options.vaultOwnerToken)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ grant_ids: options.grantIds }),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      cleared_grant_ids?: unknown;
    } & ErrorPayload;
    if (!response.ok) {
      throw feedRequestError(payload, response.status);
    }
    return Array.isArray(payload.cleared_grant_ids)
      ? payload.cleared_grant_ids.filter(
          (id): id is string => typeof id === "string",
        )
      : [];
  }

  /**
   * The first page (no cursor) is the only page cached: it's what a revisit
   * needs to render instantly, and it's what the mutation/poll paths below
   * can coherently invalidate. Pagination ("load more") always calls this
   * with a cursor and a `userId`-less request, so it skips the cache.
   */
  static async list(options: {
    idToken: string;
    userId?: string;
    cursor?: string | null;
    limit?: number;
    force?: boolean;
    isEffectCurrent?: () => boolean;
  }): Promise<FeedListResponse> {
    const generation = getAuthSessionGeneration();
    const isCurrent = () => getAuthSessionGeneration() === generation
      && (options.isEffectCurrent?.() ?? true);
    if (!isCurrent()) throw new DOMException("The Feed session changed.", "AbortError");
    const isFirstPage = !options.cursor;
    const firstPageUserId = isFirstPage ? options.userId : undefined;
    const cacheKey = firstPageUserId
      ? CACHE_KEYS.FEED_LIST(firstPageUserId)
      : null;
    const cache = CacheService.getInstance();
    const epoch = firstPageUserId
      ? currentFeedInvalidationEpoch(firstPageUserId)
      : null;
    if (cacheKey && !options.force) {
      const cached = cache.get<FeedListResponse>(cacheKey);
      if (cached) return cached;
    }

    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit) query.set("limit", String(options.limit));
    const search = query.toString();
    const response = await ApiService.apiFetch(
      `/api/one/feed${search ? `?${search}` : ""}`,
      {
        method: "GET",
        headers: await authHeader(options.idToken),
        isEffectCurrent: isCurrent,
      },
    );
    const payload = (await response
      .json()
      .catch(() => ({}))) as FeedListResponse & ErrorPayload;
    if (!response.ok) {
      throw feedRequestError(payload, response.status);
    }
    if (
      isCurrent() && cacheKey &&
      firstPageUserId &&
      epoch === currentFeedInvalidationEpoch(firstPageUserId)
    ) {
      cache.set(cacheKey, payload, CACHE_TTL.SHORT);
      // The list response and bottom-nav badge describe the same snapshot.
      // Seed both keyed projections together so opening Feed does not launch a
      // redundant count request or briefly display an older badge.
      cache.set(
        CACHE_KEYS.FEED_UNREAD_COUNT(firstPageUserId),
        payload.unread_count,
        CACHE_TTL.SHORT,
      );
    }
    return payload;
  }

  static async liveIncidents(options: { idToken: string; cursor: string; isEffectCurrent: () => boolean }): Promise<{ items: FeedItem[]; next_cursor: string | null }> {
    const response = await ApiService.apiFetch(`/api/one/feed/live?cursor=${encodeURIComponent(options.cursor)}`, {
      method: "GET", headers: await authHeader(options.idToken), isEffectCurrent: options.isEffectCurrent,
    });
    if (!response.ok) throw new Error("Live alerts unavailable");
    return response.json();
  }

  static async unreadCount(options: {
    idToken: string;
    userId: string;
    force?: boolean;
  }): Promise<number> {
    const cacheKey = CACHE_KEYS.FEED_UNREAD_COUNT(options.userId);
    const cache = CacheService.getInstance();
    const epoch = currentFeedInvalidationEpoch(options.userId);
    const existing = unreadCountInFlight.get(cacheKey);
    if (!options.force) {
      const cached = cache.get<number>(cacheKey);
      if (cached != null) return cached;
      if (existing && existing.epoch === epoch) return existing.promise;
    } else if (existing && existing.force && existing.epoch === epoch) {
      return existing.promise;
    }
    const fetchUnread = async (): Promise<number> => {
      const response = await ApiService.apiFetch("/api/one/feed/unread-count", {
        method: "GET",
        headers: await authHeader(options.idToken),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        unread_count?: number;
      } & ErrorPayload;
      if (!response.ok) {
        throw feedRequestError(payload, response.status);
      }
      const count = payload.unread_count ?? 0;
      if (epoch === currentFeedInvalidationEpoch(options.userId))
        cache.set(cacheKey, count, CACHE_TTL.SHORT);
      return count;
    };
    const pending = fetchUnread().finally(() => {
      if (unreadCountInFlight.get(cacheKey)?.promise === pending) {
        unreadCountInFlight.delete(cacheKey);
      }
    });
    unreadCountInFlight.set(cacheKey, {
      promise: pending,
      force: Boolean(options.force),
      epoch,
    });
    return pending;
  }

  static async markRead(options: {
    idToken: string;
    upToId: string;
    throughTime?: string;
    snapshotFingerprint?: string | null;
    isEffectCurrent?: () => boolean;
  }): Promise<void> {
    const response = await ApiService.apiFetch("/api/one/feed/read", {
      method: "POST",
      headers: {
        ...(await authHeader(options.idToken)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        // Keep bigint identifiers as decimal strings in JavaScript. Pydantic
        // validates/coerces the request without crossing Number's 53-bit limit.
        up_to_id: options.upToId,
        ...(options.throughTime ? { through_time: options.throughTime } : {}),
        ...(options.snapshotFingerprint ? { snapshot_fingerprint: options.snapshotFingerprint } : {}),
      }),
      isEffectCurrent: options.isEffectCurrent,
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as ErrorPayload;
      throw feedRequestError(payload, response.status);
    }
  }
}
