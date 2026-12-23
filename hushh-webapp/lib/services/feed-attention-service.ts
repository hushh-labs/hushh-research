import { ApiService } from "./api-service";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { bumpFeedPresentationRevision } from "@/lib/cache/feed-invalidation-epoch";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import type { FeedItem } from "./feed-service";

export type AttentionView = "for_you" | "following" | "needs_you" | "digest";
export type AttentionFeedback =
  | "seen"
  | "dismiss"
  | "mute_person"
  | "mute_category"
  | "not_interested"
  | "snooze"
  | "favourite_person"
  | "unfavourite_person"
  | "favourite_circle"
  | "unfavourite_circle";
export type AttentionSubagentTier = "default" | "digest" | "workspace";
export type AttentionMutedEntry = {
  kind: "mute_person" | "mute_category" | "not_interested";
  scope_key: string;
  updated_at: string;
};
export type AttentionPreferences = {
  digest_times: string[];
  quiet_hours_start: string | null;
  quiet_hours_end: string | null;
  focus_mode: boolean;
  subagent_tiers: Record<string, AttentionSubagentTier>;
  favourite_people: string[];
  favourite_circles: string[];
  muted: AttentionMutedEntry[];
  time_zone?: string | null;
  digest_enabled?: boolean;
  schedule_revision?: number;
  digest_available?: boolean;
};
export type AttentionPreferencesPatch = {
  digest_times?: string[];
  quiet_hours_start?: string | null;
  quiet_hours_end?: string | null;
  clear_quiet_hours?: boolean;
  focus_mode?: boolean;
  subagent_tiers?: Record<string, AttentionSubagentTier>;
  time_zone?: string;
  digest_enabled?: boolean;
};
export type AttentionCapabilities = { enabled: boolean; admitted?: boolean; revision: string; policy_revision: string; digest_mode?: "overflow_only" | "scheduled" };
export type AttentionChild = { source_id: string; receipt_id: string; operation_key: string; state: string; destination: string | null; item: FeedItem | null;
  location_grant?: { id: string; owned: boolean; active: boolean; expires_at: string | null; kind: string } | null };
export type AttentionMoney = { price_cents: number; hussh_fee_cents: number; hussh_fee_bps: number;
  processing_fee_cents: number | null; net_cents: number | null; currency: "usd" };
export type AttentionProof = { people_count: number; scope: string; money: AttentionMoney | null;
  actor_labels?: string[]; requested_access_days?: number | null; approved_access_days?: number | null;
  commerce_money?: { price_cents: number | null; processing_fee_micro_usd: number | null; net_earnings_micro_usd: number | null } | null;
  request_expires_at?: string | null;
  term_expires_at: string | null; payout_state: string | null; negotiation: string | null;
  history: { state: string; at: string }[] };
export type AttentionCase = {
  id: string; material_version: string; intent: string; object_id: string; session_id: string;
  agent: string; category: string; person_key: string | null; circle_key?: string | null; is_favourite?: boolean;
  is_favourite_person?: boolean; is_favourite_circle?: boolean; tier: number; why: string;
  state: string; needs_you: boolean; protected: boolean; at: string; expires_at: string | null;
  destination: string; next_action: string | null; child_count: number; children: AttentionChild[]; unread: boolean;
  proof?: AttentionProof;
  recorded_history?: FeedItem[];
  more_history?: boolean;
};
export type AttentionSellerDigest = {
  subscriber_count: number;
  earned_cents: number;
  scopes: string[];
  window_days: number;
};
export type AttentionPage = { items: AttentionCase[]; live: AttentionCase[]; next_cursor: string | null;
  revision: string; view: AttentionView; overflow_count: number; following_count?: number; needs_you_count: number; unread_count: number;
  needs_you_preview?: AttentionCase[];
  seller_digest?: AttentionSellerDigest | null;
  covered_operation_keys: string[]; config: { snooze_days: number; act_today_cap?: number } };
type RequestScope = { idToken: string; isCurrent: () => boolean; signal?: AbortSignal };

async function request<T>(
  path: string,
  scope: RequestScope,
  options?: { method?: "GET" | "POST" | "PATCH" | "DELETE"; body?: object },
): Promise<T> {
  if (!scope.isCurrent()) throw new DOMException("Session changed", "AbortError");
  const method = options?.method ?? (options?.body ? "POST" : "GET");
  const response = await ApiService.apiFetch(`/api/one/feed/attention${path}`, {
    method, cache: "no-store", signal: scope.signal,
    isEffectCurrent: scope.isCurrent,
    headers: { Authorization: `Bearer ${scope.idToken}`, ...(options?.body ? { "Content-Type": "application/json" } : {}) },
    ...(options?.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const value = await response.json().catch(() => null);
  if (!scope.isCurrent()) throw new DOMException("Session changed", "AbortError");
  if (!response.ok) throw Object.assign(new Error("Feed could not refresh."), { code: value?.detail?.code, status: response.status });
  return value as T;
}

export const FeedAttentionService = {
  capabilities: (scope: RequestScope) => request<AttentionCapabilities>("/capabilities", scope),
  page: (scope: RequestScope, view: AttentionView, cursor?: string | null) => {
    const query = new URLSearchParams({ view });
    if (cursor) query.set("cursor", cursor);
    return request<AttentionPage>(`?${query}`, scope);
  },
  detail: (scope: RequestScope, id: string) => request<AttentionCase>(`/${encodeURIComponent(id)}`, scope),
  feedback: async (scope: RequestScope, owner: string, item: AttentionCase, operation: AttentionFeedback) => {
    await request(`/${encodeURIComponent(item.id)}/feedback`, scope, {
      method: "POST",
      body: { material_version: item.material_version, operation },
    });
    if (!scope.isCurrent()) return;
    CacheSyncService.onFeedChanged(owner);
    bumpFeedPresentationRevision(owner);
    dispatchFeedStateChanged(operation === "seen" ? "read" : "action");
  },
  preferences: (scope: RequestScope) => request<AttentionPreferences>("/preferences", scope),
  updatePreferences: async (scope: RequestScope, owner: string, patch: AttentionPreferencesPatch) => {
    const updated = await request<AttentionPreferences>("/preferences", scope, {
      method: "PATCH",
      body: patch,
    });
    if (!scope.isCurrent()) return updated;
    CacheSyncService.onFeedChanged(owner);
    bumpFeedPresentationRevision(owner);
    dispatchFeedStateChanged("action");
    return updated;
  },
  deletePreference: async (
    scope: RequestScope,
    owner: string,
    kind: AttentionMutedEntry["kind"],
    scopeKey: string,
  ) => {
    await request(`/preferences/${encodeURIComponent(kind)}/${encodeURIComponent(scopeKey)}`, scope, {
      method: "DELETE",
    });
    if (!scope.isCurrent()) return;
    CacheSyncService.onFeedChanged(owner);
    bumpFeedPresentationRevision(owner);
    dispatchFeedStateChanged("action");
  },
};
