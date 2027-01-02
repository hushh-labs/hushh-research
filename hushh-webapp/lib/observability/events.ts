import { DESKTOP_TIME_ACTIONS, ONE_MEMORY_ACTIONS, ONE_WALLET_ACTIONS, ONE_CALENDAR_ACTIONS, ONE_KYC_ACTIONS, ONE_CRM_ACTIONS, ONE_CAREER_ACTIONS, ONE_DOCUMENT_REQUEST_ACTIONS, GMAIL_CONNECT_STARTED_ACTIONS, GMAIL_CONNECT_RESULT_ACTIONS, GMAIL_SYNC_RESULT_ACTIONS, type OneLocationJourneyAction, type OneLocationJourneyEntrySurface, type OneLocationJourneyTarget } from "./actions";
import type { LiveActivityConsolidationPayload } from "./live-activity-telemetry";
export * from "./actions";

import type { ObservabilityEnvironment } from "@/lib/observability/env";
import type { RouteId } from "@/lib/observability/route-map";
import type { LivingSourceInput } from "@/lib/pkm/living-source-records";

export type ObservabilityPlatform = "web" | "ios" | "android" | "desktop";
export type ObservabilityEventCategory = "funnel" | "feature" | "system";
export type GrowthJourney = "investor" | "ria" | "location";
export type GrowthEntrySurface =
  | "login"
  | "kai_home"
  | "one_setup"
  | "kai_import"
  | "marketplace"
  | "ria_home"
  | "ria_onboarding"
  | "one_location"
  | "one_location_onboarding"
  | "circle_join"
  | "public_location_link"
  | "unknown";
export type GrowthPortfolioSource = "statement" | "plaid";
export type GrowthWorkspaceSource =
  | "ria_home"
  | "ria_client_workspace"
  | "developer_activation"
  | "unknown";
export type GrowthInvestorStep =
  | "entered"
  | "auth_completed"
  | "vault_ready"
  | "onboarding_completed"
  | "portfolio_ready";
export type GrowthRiaStep =
  | "entered"
  | "auth_completed"
  | "profile_submitted"
  | "request_created"
  | "workspace_ready";
/**
 * The One Location acquisition funnel, ordered. Each step is emitted at most
 * once per user per journey so drop-off between adjacent steps is readable
 * directly as a ratio. `phone_verified` and `vault_unlocked` are the two gates
 * imposed by the One auth gate and are the funnel's known friction points.
 */
export type GrowthLocationStep =
  | "entered"
  | "auth_started"
  | "auth_completed"
  | "phone_verified"
  | "vault_unlocked"
  | "onboarding_started"
  | "onboarding_completed"
  | "circle_created"
  | "invite_shared"
  | "first_share_sent";
/** Which side of a share activated the user. */
export type GrowthLocationActivationPath = "share_sent" | "share_received";
/** How the user arrived at the location surface, for viral-loop attribution. */
export type GrowthLocationInviteSource =
  | "circle_code"
  | "circle_member_invite"
  | "public_link"
  | "invite_to_one"
  | "contact_sync"
  | "direct";

export type ObservabilityEventName =
  | "page_view"
  | "auth_started"
  | "auth_succeeded"
  | "auth_failed"
  | "onboarding_started"
  | "onboarding_step_completed"
  | "onboarding_completed"
  | "import_upload_started"
  | "import_parse_completed"
  | "import_quality_gate_passed"
  | "import_quality_gate_failed"
  | "import_save_completed"
  | "market_insights_loaded"
  | "portfolio_viewed"
  | "recommendation_viewed"
  | "profile_picks_loaded"
  | "analysis_stream_started"
  | "analysis_stream_terminal_decision"
  | "analysis_stream_aborted"
  | "analysis_stream_error"
  | "consent_pending_loaded"
  | "consent_action_submitted"
  | "consent_action_result"
  | "phone_verification_started"
  | "phone_verification_completed"
  | "persona_switched"
  | "ria_onboarding_submitted"
  | "ria_verification_status_changed"
  | "marketplace_profile_viewed"
  | "ria_request_created"
  | "ria_request_blocked_policy"
  | "ria_workspace_opened"
  | "mcp_ria_read_tool_called"
  | "profile_method_switch_result"
  | "vault_unlock_result"
  | "account_delete_requested"
  | "account_delete_completed"
  | "account_reset_requested"
  | "account_reset_completed"
  | "hushh_mail_signin_screen_view"
  | "gmail_connect_started"
  | "gmail_connect_result"
  | "gmail_disconnect_result"
  | "gmail_sync_requested"
  | "gmail_sync_result"
  | "gmail_receipts_loaded"
  | "growth_funnel_step_completed"
  | "investor_activation_completed"
  | "ria_activation_completed"
  | "api_request_completed"
  | "route_readiness_completed"
  | "cache_resource_resolved"
  | "route_refresh_completed"
  | "warmup_completed"
  | "startup_readiness_warmup_completed"
  | "agent_pkm_context_resolved"
  | "agent_pkm_context_unavailable"
  | "agent_pkm_save_confirmation_completed"
  | "puppy_setup_completed"
  | "one_memory_autowriter"
  | "one_wiki_projection_sync"
  | "one_connector_memory_saved"
  | "one_goal_task_progressed"
  | "live_memory_source_verified"
  | "live_activity_consolidation_completed"
  | "one_location_foreground_retry"
  | "one_location_share_confirmed"
  | "one_location_contact_signal_synced"
  | "one_location_request_sent"
  | "one_location_public_link_created"
  | "one_location_circle_invite_created"
  | "one_location_recommendation_selected"
  | "one_location_share_review_opened"
  | "one_location_onboarding_completed"
  | "one_location_activation_completed"
  | "one_location_setup_completed"
  | "one_location_check_in_completed"
  | "one_location_check_out_completed"
  | "one_location_visit_rated"
  | "one_location_review_handoff_opened"
  | "one_location_circle_created"
  | "one_location_sos_triggered"
  | "one_location_journey_action"
  | "one_memory_action"
  | "one_wallet_action"
  | "one_calendar_action"
  | "one_kyc_action"
  | "one_crm_action"
  | "one_career_action"
  | "one_document_request_action"
  | DesktopHealthEvent;

/** How the desktop app itself is doing. Each holds a result and a time range, nothing else. */
export type DesktopHealthEvent =
  | "desktop_engine_start"
  | "desktop_first_word"
  | "desktop_download"
  | "desktop_update";

export type StatusBucket = "2xx" | "3xx" | "4xx_expected" | "4xx_unexpected" | "5xx" | "network_error";

export const DURATION_BUCKETS = [
  "lt_100ms", "100ms_300ms", "300ms_1s", "1s_3s", "3s_10s", "gte_10s",
] as const;
export type DurationBucket = (typeof DURATION_BUCKETS)[number];
export const MEMORY_OPERATIONS = ["compile", "check", "commit"] as const;
export const MEMORY_INPUTS = ["chat", "edit", "import"] as const;
export const MEMORY_OUTCOMES = ["prepared", "rejected", "held", "declined", "saved", "unchanged", "conflict", "failed"] as const;
export const WIKI_PROJECTION_TRIGGERS = ["saved", "backfill"] as const;
export const WIKI_PROJECTION_OUTCOMES = ["synced", "unchanged", "error"] as const;
export const WIKI_PROJECTION_ERROR_CODES = [
  "none",
  "WIKI_PKM_INVALID_DOCUMENT",
  "WIKI_PKM_INVENTORY_INCOMPLETE",
  "WIKI_PKM_RETRACTION_INCOMPLETE",
  "WIKI_PKM_LOAD_FAILED",
  "WIKI_PKM_SYNC_FAILED",
] as const;
export const CONNECTOR_MEMORY_SOURCES = [
  "gmail",
  "calendar",
  "drive",
  "contacts",
  "plaid",
  "stripe",
  "location",
  "mcp",
] as const;
export const CONNECTOR_MEMORY_OUTCOMES = [
  "saved",
  "unchanged",
  "pending",
  "refused",
  "unavailable",
  "failed",
] as const;
export const GOAL_TASK_PROGRESSION_OUTCOMES = [
  "saved",
  "unchanged",
  "cleared",
  "conflict",
  "failed",
] as const;

/**
 * Minute-scale durations for background work that is measured in minutes,
 * not milliseconds. `unknown` is a duration nobody could measure, which is
 * not the same as a long one.
 */
export const MINUTE_DURATION_BUCKETS = [
  "lt_1m",
  "1m_5m",
  "5m_15m",
  "15m_1h",
  "gte_1h",
  "unknown",
] as const;
export type MinuteDurationBucket = (typeof MINUTE_DURATION_BUCKETS)[number];

/** Non-overlapping bands, with no exact count above one. `unknown` is a count nobody could take. */
export const COUNT_BUCKETS = ["0", "1", "2_5", "6_20", "gt_20", "unknown"] as const;
export type CountBucket = (typeof COUNT_BUCKETS)[number];

/** How a living source check ended: read in full, could not be read, or refused at a bound. */
export const LIVE_MEMORY_SOURCE_OUTCOMES = ["verified", "unavailable", "capped"] as const;
export type LiveMemorySourceOutcome = (typeof LIVE_MEMORY_SOURCE_OUTCOMES)[number];

/**
 * The admitted living source kinds. Never a record, a value or an owner.
 * Listed here so the schema can refuse any other value at runtime; a kind
 * admitted later fails to compile at the sync's emitter until it is added.
 */
export const LIVE_MEMORY_SOURCE_KINDS = [
  "profile",
  "consent",
  "connection",
  "curated_oauth_connector",
  "document_earning",
  "payout_activity",
  "document_request_payment",
] as const satisfies readonly LivingSourceInput["kind"][];
export type LiveMemorySourceKind = (typeof LIVE_MEMORY_SOURCE_KINDS)[number];

export type EventResult = "success" | "expected_error" | "error";
export type CacheTier =
  | "memory"
  | "secure_device"
  | "plain_device"
  | "network"
  | "none";
export type CacheFreshness = "fresh" | "stale" | "missing" | "locked" | "unsafe";
export type CacheResourceClass =
  | "public_static"
  | "auth_state"
  | "vault_metadata"
  | "pkm_metadata"
  | "pkm_projection"
  | "financial_resource"
  | "consent_list"
  | "market_data"
  | "ria_workspace"
  | "realtime_stream"
  | "unknown";
export type RouteRenderPath =
  | "fresh_memory"
  | "secure_device_stale"
  | "plain_device_stale"
  | "background_refresh"
  | "cold_loader"
  | "blocked_locked"
  | "realtime_patch";
export type RefreshTrigger =
  | "initial_load"
  | "route_change"
  | "focus"
  | "manual"
  | "mutation"
  | "warmup";
export type CacheFootprintBucket =
  | "none"
  | "lt_50kb"
  | "50kb_250kb"
  | "250kb_1mb"
  | "1mb_5mb"
  | "gte_5mb";
export type PkmFactCountBucket =
  | "none"
  | "1_9"
  | "10_49"
  | "50_249"
  | "250_plus";

/** Non-overlapping, and no exact non-zero count. */
export type ConsentPendingCountBucket =
  | "0"
  | "1_3"
  | "4_10"
  | "11_plus";
/** Whether a pending-consent load was a real screen view or a background warm. */
export type ConsentPendingLoadSurface = "screen" | "warm";
export type AuthMethod =
  | "google"
  | "apple"
  | "microsoft"
  | "email"
  | "enterprise_sso"
  | "reviewer"
  | "redirect"
  | "existing_session";
export type ConsentAction = "approve" | "deny" | "revoke";

export interface EventContext {
  env: ObservabilityEnvironment;
  platform: ObservabilityPlatform;
  event_category: ObservabilityEventCategory;
  app_version: string;
  app_build?: string;
  route_id?: RouteId;
}

const EVENT_CATEGORY_BY_NAME: Record<
  ObservabilityEventName,
  ObservabilityEventCategory
> = {
  page_view: "system",
  auth_started: "system",
  auth_succeeded: "system",
  auth_failed: "system",
  onboarding_started: "system",
  onboarding_step_completed: "system",
  onboarding_completed: "system",
  import_upload_started: "system",
  import_parse_completed: "system",
  import_quality_gate_passed: "system",
  import_quality_gate_failed: "system",
  import_save_completed: "system",
  market_insights_loaded: "feature",
  portfolio_viewed: "feature",
  recommendation_viewed: "feature",
  profile_picks_loaded: "feature",
  analysis_stream_started: "feature",
  analysis_stream_terminal_decision: "feature",
  analysis_stream_aborted: "feature",
  analysis_stream_error: "feature",
  consent_pending_loaded: "system",
  consent_action_submitted: "system",
  consent_action_result: "system",
  phone_verification_started: "system",
  phone_verification_completed: "system",
  persona_switched: "system",
  ria_onboarding_submitted: "system",
  ria_verification_status_changed: "system",
  marketplace_profile_viewed: "feature",
  ria_request_created: "system",
  ria_request_blocked_policy: "system",
  ria_workspace_opened: "system",
  mcp_ria_read_tool_called: "system",
  profile_method_switch_result: "system",
  vault_unlock_result: "system",
  account_delete_requested: "system",
  account_delete_completed: "system",
  account_reset_requested: "system",
  account_reset_completed: "system",
  hushh_mail_signin_screen_view: "system",
  gmail_connect_started: "system",
  gmail_connect_result: "system",
  gmail_disconnect_result: "system",
  gmail_sync_requested: "system",
  gmail_sync_result: "system",
  gmail_receipts_loaded: "system",
  growth_funnel_step_completed: "funnel",
  investor_activation_completed: "funnel",
  ria_activation_completed: "funnel",
  api_request_completed: "system",
  route_readiness_completed: "system",
  cache_resource_resolved: "system",
  route_refresh_completed: "system",
  warmup_completed: "system",
  startup_readiness_warmup_completed: "system",
  agent_pkm_context_resolved: "system",
  puppy_setup_completed: "feature",
  agent_pkm_context_unavailable: "system",
  agent_pkm_save_confirmation_completed: "system",
  one_memory_autowriter: "system",
  one_wiki_projection_sync: "system",
  one_connector_memory_saved: "system",
  one_goal_task_progressed: "system",
  live_memory_source_verified: "system",
  live_activity_consolidation_completed: "system",
  one_location_foreground_retry: "feature",
  one_location_share_confirmed: "feature",
  one_location_contact_signal_synced: "feature",
  one_location_onboarding_completed: "feature",
  one_location_request_sent: "feature",
  one_location_public_link_created: "feature",
  one_location_circle_invite_created: "feature",
  one_location_recommendation_selected: "feature",
  one_location_share_review_opened: "feature",
  one_location_activation_completed: "funnel",
  one_location_setup_completed: "funnel",
  one_location_check_in_completed: "feature",
  one_location_check_out_completed: "feature",
  one_location_visit_rated: "feature",
  one_location_review_handoff_opened: "feature",
  one_location_circle_created: "feature",
  one_location_sos_triggered: "feature",
  one_location_journey_action: "feature",
  one_memory_action: "feature",
  one_wallet_action: "feature",
  one_calendar_action: "feature",
  one_kyc_action: "feature",
  one_crm_action: "feature",
  one_career_action: "feature",
  one_document_request_action: "feature",
  desktop_engine_start: "system",
  desktop_first_word: "system",
  desktop_download: "system",
  desktop_update: "system",
};

export function resolveObservabilityEventCategory(
  eventName: ObservabilityEventName
): ObservabilityEventCategory {
  return EVENT_CATEGORY_BY_NAME[eventName];
}

export interface EventPayloadMap {
  desktop_engine_start: {
    action: (typeof DESKTOP_TIME_ACTIONS)[number];
    result: EventResult;
  };
  desktop_first_word: {
    action: (typeof DESKTOP_TIME_ACTIONS)[number];
    result: EventResult;
  };
  desktop_download: {
    action: (typeof DESKTOP_TIME_ACTIONS)[number];
    result: EventResult;
  };
  desktop_update: {
    action: (typeof DESKTOP_TIME_ACTIONS)[number];
    result: EventResult;
  };
  /** Operation results only: never resume, job, document, recipient or payment data. */
  one_career_action: { action: (typeof ONE_CAREER_ACTIONS)[number]; result: EventResult };
  one_document_request_action: { action: (typeof ONE_DOCUMENT_REQUEST_ACTIONS)[number]; result: EventResult };
  /** Deliberate feature actions only. Never include content, card data or workflow IDs. */
  one_memory_action: {
    route_id: RouteId;
    action: (typeof ONE_MEMORY_ACTIONS)[number];
    result: EventResult;
  };
  one_wallet_action: {
    route_id: RouteId;
    action: (typeof ONE_WALLET_ACTIONS)[number];
    result: EventResult;
  };
  one_calendar_action: {
    route_id: RouteId;
    action: (typeof ONE_CALENDAR_ACTIONS)[number];
    result: EventResult;
  };
  one_kyc_action: {
    route_id: RouteId;
    action: (typeof ONE_KYC_ACTIONS)[number];
    result: EventResult;
  };
  /** Development-only CRM owner actions; never a public-production KPI. */
  one_crm_action: {
    route_id: RouteId;
    action: (typeof ONE_CRM_ACTIONS)[number];
    result: EventResult;
  };
  page_view: {
    route_id: RouteId;
    nav_type?: "route_change" | "initial_load" | "redirect";
  };
  auth_started: {
    action: AuthMethod;
  };
  auth_succeeded: {
    action: AuthMethod;
    result: "success";
  };
  auth_failed: {
    action: AuthMethod;
    result: "error";
    error_class?: string;
  };
  onboarding_started: {
    source: "pre_vault" | "vault";
  };
  onboarding_step_completed: {
    action: "preferences" | "persona";
    result: EventResult;
  };
  onboarding_completed: {
    result: EventResult;
    action: "skip" | "complete";
  };
  import_upload_started: {
    result: EventResult;
  };
  import_parse_completed: {
    result: EventResult;
  };
  import_quality_gate_passed: {
    result: "success";
  };
  import_quality_gate_failed: {
    result: "error";
  };
  import_save_completed: {
    result: EventResult;
  };
  market_insights_loaded: {
    result: EventResult;
    status_bucket?: StatusBucket;
    duration_ms_bucket?: DurationBucket;
  };
  portfolio_viewed: {
    result: EventResult;
    portfolio_source?: GrowthPortfolioSource;
  };
  recommendation_viewed: {
    result: EventResult;
    portfolio_source?: GrowthPortfolioSource;
  };
  profile_picks_loaded: {
    result: EventResult;
    status_bucket?: StatusBucket;
    duration_ms_bucket?: DurationBucket;
  };
  analysis_stream_started: {
    result: "success";
  };
  analysis_stream_terminal_decision: {
    result: EventResult;
  };
  analysis_stream_aborted: {
    result: "expected_error";
    reason?: string;
  };
  analysis_stream_error: {
    result: "error";
    error_class?: string;
  };
  consent_pending_loaded: {
    result: EventResult;
    /**
     * Screen view or background prefetch. The warm orchestrator calls this
     * endpoint on every unlock, so without this the count is dominated by
     * loads for a screen nobody opened.
     */
    load_surface: ConsentPendingLoadSurface;
    /**
     * How many requests were waiting, bucketed.
     *
     * Without this the Consent Center is unfalsifiable. It loads 2,574 times
     * for 85 people a month and `consent_action_submitted` has never once
     * fired, and there is currently no way to tell whether that means people
     * are ignoring decisions put in front of them or opening a screen that had
     * nothing on it. Those two readings call for opposite work, and for a
     * consent-first product it is the wrong question to be unable to answer.
     */
    pending_count_bucket?: ConsentPendingCountBucket;
  };
  consent_action_submitted: {
    action: ConsentAction;
    result: "success";
  };
  consent_action_result: {
    action: ConsentAction;
    result: EventResult;
    status_bucket?: StatusBucket;
  };
  phone_verification_started: {
    action: "link" | "replace";
    result: EventResult;
  };
  phone_verification_completed: {
    action: "link" | "replace" | "existing";
    result: EventResult;
  };
  persona_switched: {
    action: "investor" | "ria";
    result: EventResult;
  };
  ria_onboarding_submitted: {
    result: EventResult;
  };
  ria_verification_status_changed: {
    action: "draft" | "submitted" | "verified" | "active" | "rejected";
    result: EventResult;
  };
  marketplace_profile_viewed: {
    action: "ria" | "investor";
    result: EventResult;
  };
  ria_request_created: {
    result: EventResult;
    status_bucket?: StatusBucket;
  };
  ria_request_blocked_policy: {
    result: "expected_error";
    error_class?: string;
  };
  ria_workspace_opened: {
    result: EventResult;
    status_bucket?: StatusBucket;
  };
  mcp_ria_read_tool_called: {
    action: "list_ria_profiles" | "get_ria_profile" | "list_marketplace_investors" | "get_ria_verification_status" | "get_ria_client_access_summary";
    result: EventResult;
  };
  profile_method_switch_result: {
    result: EventResult;
  };
  vault_unlock_result: {
    method: "passphrase" | "passkey_prf" | "native_passkey" | "native_biometric";
    result: EventResult;
    error_class?: string;
  };
  account_delete_requested: {
    result: "success";
  };
  account_delete_completed: {
    result: EventResult;
    status_bucket?: StatusBucket;
  };
  account_reset_requested: {
    result: "success";
  };
  account_reset_completed: {
    result: EventResult;
    status_bucket?: StatusBucket;
  };
  hushh_mail_signin_screen_view: {
    result: "success";
  };
  gmail_connect_started: {
    action: (typeof GMAIL_CONNECT_STARTED_ACTIONS)[number];
    result: "success";
  };
  gmail_connect_result: {
    action: (typeof GMAIL_CONNECT_RESULT_ACTIONS)[number];
    result: EventResult;
  };
  gmail_disconnect_result: {
    result: EventResult;
  };
  gmail_sync_requested: {
    action: "manual";
    result: "success";
  };
  gmail_sync_result: {
    action: (typeof GMAIL_SYNC_RESULT_ACTIONS)[number];
    result: EventResult;
  };
  gmail_receipts_loaded: {
    result: EventResult;
  };
  growth_funnel_step_completed: {
    journey: GrowthJourney;
    step: GrowthInvestorStep | GrowthRiaStep | GrowthLocationStep;
    entry_surface?: GrowthEntrySurface;
    auth_method?: AuthMethod;
    portfolio_source?: GrowthPortfolioSource;
    workspace_source?: GrowthWorkspaceSource;
    invite_source?: GrowthLocationInviteSource;
    app_version: string;
  };
  investor_activation_completed: {
    journey: "investor";
    entry_surface?: GrowthEntrySurface;
    auth_method?: AuthMethod;
    portfolio_source?: GrowthPortfolioSource;
    app_version: string;
  };
  ria_activation_completed: {
    journey: "ria";
    entry_surface?: GrowthEntrySurface;
    auth_method?: AuthMethod;
    workspace_source?: GrowthWorkspaceSource;
    app_version: string;
  };
  /**
   * The One Location north-star. A user is activated once location has actually
   * moved between two people — sent or received. Onboarding completion alone
   * does not count: a user who never shares has not used a sharing product.
   * Emitted at most once per user; see LOCATION_ACTIVATION_DEDUPE_KEY.
   */
  one_location_activation_completed: {
    journey: "location";
    /** Which side of the exchange activated them. */
    activation_path: GrowthLocationActivationPath;
    entry_surface?: GrowthEntrySurface;
    auth_method?: AuthMethod;
    /** How they originally arrived, so viral joins are separable from cold ones. */
    invite_source?: GrowthLocationInviteSource;
    /** Bucketed, never a raw recipient list. */
    recipient_count_bucket?: string;
    share_duration_bucket?: string;
    app_version: string;
  };
  api_request_completed: {
    route_id?: RouteId;
    endpoint_template: string;
    http_method: string;
    result: EventResult;
    status_bucket: StatusBucket;
    duration_ms_bucket: DurationBucket;
    retry_count?: number;
  };
  route_readiness_completed: {
    route_id: RouteId;
    result: EventResult;
    render_path: RouteRenderPath;
    cache_tier: CacheTier;
    resource_class: CacheResourceClass;
    duration_ms_bucket: DurationBucket;
    blocking_loader_shown: boolean;
    stale_rendered: boolean;
  };
  cache_resource_resolved: {
    route_id?: RouteId;
    result: EventResult;
    resource_class: CacheResourceClass;
    cache_tier: CacheTier;
    freshness: CacheFreshness;
    duration_ms_bucket: DurationBucket;
    footprint_bucket?: CacheFootprintBucket;
  };
  route_refresh_completed: {
    route_id: RouteId;
    result: EventResult;
    resource_class: CacheResourceClass;
    refresh_trigger: RefreshTrigger;
    duration_ms_bucket: DurationBucket;
    retry_count?: number;
  };
  warmup_completed: {
    route_id?: RouteId;
    result: EventResult;
    resource_class: CacheResourceClass;
    cache_tier: CacheTier;
    warm_priority: string;
    duration_ms_bucket: DurationBucket;
    footprint_bucket?: CacheFootprintBucket;
  };
  startup_readiness_warmup_completed: {
    result: EventResult;
    warm_priority: string;
    duration_ms: number;
    duration_ms_bucket: DurationBucket;
    onboarding_synced: boolean;
    metadata_warmed: boolean;
    financial_warmed: boolean;
    kai_market_warmed: boolean;
    dashboard_picks_warmed: boolean;
    consents_warmed: boolean;
    vault_status_warmed: boolean;
    agent_context_warmed: boolean;
  };
  agent_pkm_context_resolved: {
    route_id: "agent";
    result: "success";
    context_mode: "full";
    total_fact_count_bucket: PkmFactCountBucket;
    selected_fact_count_bucket: PkmFactCountBucket;
    context_clipped: boolean;
    inventory_only: boolean;
    safety_omitted: boolean;
    duration_ms_bucket: DurationBucket;
  };
  agent_pkm_context_unavailable: {
    route_id: "agent";
    result: "expected_error" | "error";
    reason: "vault_locked" | "load_failed";
  };
  agent_pkm_save_confirmation_completed: {
    route_id: "agent";
    result: EventResult;
    saved_count_bucket: PkmFactCountBucket;
    failed_count_bucket: PkmFactCountBucket;
    has_active_recipients: boolean;
  };
  /**
   * One living source was checked by the Live Memory background sync and the
   * encrypted store succeeded. At most one per kind per build. A source reused
   * from its freshness window, or left waiting on its retry delay, emits nothing,
   * and the always-read profile is reported only when the build wrote a change,
   * so a quiet wake emits nothing at all.
   *
   * Buckets only, each a closed set the schema enforces. No owner, record id,
   * value, timestamp or exact count may be added: the lag bucket already says
   * how long a committed change waited for its encrypted write, and that is the
   * whole measurement.
   */
  one_memory_autowriter: {
    operation: (typeof MEMORY_OPERATIONS)[number];
    source_kind: (typeof MEMORY_INPUTS)[number];
    outcome: (typeof MEMORY_OUTCOMES)[number];
    ops_bucket: CountBucket;
    duration_ms_bucket: DurationBucket;
  };
  one_wiki_projection_sync: {
    trigger: (typeof WIKI_PROJECTION_TRIGGERS)[number];
    outcome: (typeof WIKI_PROJECTION_OUTCOMES)[number];
    materialized_bucket: CountBucket;
    candidate_bucket: CountBucket;
    conflicted_bucket: CountBucket;
    retracted_bucket: CountBucket;
    error_code: (typeof WIKI_PROJECTION_ERROR_CODES)[number];
    duration_ms_bucket: DurationBucket;
  };
  one_connector_memory_saved: {
    connector: (typeof CONNECTOR_MEMORY_SOURCES)[number];
    outcome: (typeof CONNECTOR_MEMORY_OUTCOMES)[number];
    ops_bucket: CountBucket;
    duration_ms_bucket: DurationBucket;
  };
  one_goal_task_progressed: {
    outcome: (typeof GOAL_TASK_PROGRESSION_OUTCOMES)[number];
    completed_tasks_bucket: CountBucket;
    progressed_goals_bucket: CountBucket;
    duration_ms_bucket: DurationBucket;
  };
  live_memory_source_verified: {
    kind: LiveMemorySourceKind;
    outcome: LiveMemorySourceOutcome;
    /** Commit-to-encrypted-write lag of the oldest change this check cleared. */
    lag_bucket: MinuteDurationBucket;
    /** Committed changes waiting on this source when the build ran. */
    pending_bucket: CountBucket;
    /** Failed reads in a row before this one. */
    retry_bucket: CountBucket;
  };
  live_activity_consolidation_completed: LiveActivityConsolidationPayload;
  /** Pairing card first shown to the first local Puppy reply. Duration only. */
  puppy_setup_completed: {
    result: EventResult;
    duration_bucket: MinuteDurationBucket;
  };
  one_location_foreground_retry: {
    route_id: RouteId;
    operation: string;
    trigger: string;
    result: EventResult;
    attempt_count: number;
    retry_count: number;
    backoff_bucket: string;
    duration_ms_bucket: DurationBucket;
    error_class: string;
  };
  one_location_share_confirmed: {
    route_id: RouteId;
    result: EventResult;
    selected_count: number;
    success_count: number;
    failure_count: number;
    duration_bucket: string;
    review_required: boolean;
  };
  /**
   * Finished the full One Location setup, as distinct from finishing the
   * onboarding cards. Setup is the one-time lock — once complete the setup
   * screen becomes unreachable — so this is the honest "fully set up" signal.
   */
  one_location_setup_completed: {
    route_id: RouteId;
    result: EventResult;
    /**
     * How many times settlement had to be retried before it stuck. Non-zero
     * values mean people are pressing "finish" and being bounced back, which is
     * invisible in a plain completion count.
     */
    settlement_retries: number;
  };
  /**
   * A one-off "I'm here" reached at least one person. Separate from
   * `one_location_share_confirmed` because Check-In currently also emits that
   * event, which makes the two features indistinguishable in reporting — you
   * cannot tell whether people share live location or just check in.
   */
  one_location_check_in_completed: {
    route_id: RouteId;
    result: EventResult;
    selected_count: number;
    success_count: number;
    failure_count: number;
    /** Whether a Circle was the target rather than hand-picked people. */
    circle_targeted: boolean;
  };
  /** A confirmed end of an active Nearby presence, with no place or coordinates. */
  one_location_check_out_completed: {
    route_id: RouteId;
    result: EventResult;
  };
  /**
   * Somebody rated the place they just checked out of.
   *
   * `stars` and two booleans, and nothing else. A key named `note_text`,
   * `place_name` or `review_message` would match `DENYLIST_KEY_REGEX` and be
   * silently dropped by the sanitizer -- shipping an event that looks correct
   * and carries nothing, which is worse than not sending it.
   */
  one_location_visit_rated: {
    route_id: RouteId;
    result: EventResult;
    /** 1-5. The rating itself is not personal data; which place it was for is. */
    stars: number;
    /** Whether a note was written. Never the note. */
    has_note: boolean;
    /** Whether the Google hand-off could be offered at all. */
    has_place_id: boolean;
  };
  /**
   * The Google review composer was opened.
   *
   * Once they leave, nothing we can observe tells us whether they posted -- so
   * the tap is the only signal this integration will ever produce.
   */
  one_location_review_handoff_opened: {
    route_id: RouteId;
    /** Constant "google_maps" today; a second destination would need its own. */
    destination: string;
  };
  one_location_circle_created: {
    route_id: RouteId;
    result: EventResult;
    /** family | friends | other — the Circle kind, never its name. */
    circle_kind: string;
  };
  one_location_journey_action: {
    route_id: RouteId;
    action: OneLocationJourneyAction;
    result: EventResult;
    entry_surface: OneLocationJourneyEntrySurface;
    target_type: OneLocationJourneyTarget;
    /** family | friends | other | trusted | sms | unknown; never a Circle name. */
    circle_kind?: string;
    /** A low-cardinality volume band such as 1, 2_3, 4_10, 10_plus. */
    count_bucket?: string;
  };
  /**
   * An emergency alert was sent.
   *
   * Deliberately minimal. This records only that the safety feature fired and
   * whether it actually reached anyone — never the message, never the
   * coordinates, never who was contacted, not even a bucketed hint that could
   * narrow a household down. We instrument it because an emergency feature that
   * silently fails to alert anybody is the most important bug this product
   * could have, and `reached_count` of zero is how we would find out.
   */
  one_location_sos_triggered: {
    route_id: RouteId;
    result: EventResult;
    duration_ms_bucket?: DurationBucket;
    /** People selected to alert. */
    selected_count: number;
    /** People whose device was actually alerted. Zero means the alert failed. */
    reached_count: number;
    /** Selected but not alertable by push — notifications off, or no token. */
    unreachable_count: number;
    /**
     * Reached by the email fallback. Push and email are separate channels, and
     * an alert where every push failed but inboxes received it is not an alert
     * that reached nobody — recording it as one would send an investigation
     * after the wrong channel.
     */
    emailed_count: number;
    /** Whether a message accompanied the alert. Never the message itself. */
    has_note: boolean;
  };
  /**
   * Location onboarding reached its end. Without this the redesign is
   * unfalsifiable: there is no way to tell whether removing the contact picker
   * moved drop-off, or where people leave now.
   */
  one_location_onboarding_completed: {
    route_id: RouteId;
    result: EventResult;
    /** How they left: finished the last screen, or skipped from any screen. */
    exited_via: "complete" | "skip";
    /** Whether the share sheet was opened for the circle code. */
    code_shared: boolean;
    /** Whether the code was copied to the clipboard. */
    code_copied: boolean;
    /** How many screens were seen before leaving. */
    screens_seen: number;
    /** Contacts found to already be on One, 0 when the step was declined. */
    contacts_matched: number;
    /** How many of those matches were actually added. */
    contacts_added: number;
  };
  one_location_contact_signal_synced: {
    route_id: RouteId;
    result: EventResult;
    source_platform: string;
    contact_count_bucket: string;
    matched_count: number;
    invite_candidate_count: number;
    /** Region used to read national-format contact numbers. */
    contact_region?: string;
    /** Only a user-selected subset of the contact book was readable. */
    partial_access?: boolean;
    /** The contact book exceeded the read or lookup caps. */
    truncated?: boolean;
    /** Why a sync could not run: denied, restricted, unavailable, error. */
    failure_reason?: string;
  };
  one_location_request_sent: {
    route_id: RouteId;
    result: EventResult;
    selected_count: number;
    success_count: number;
    failure_count: number;
    has_note: boolean;
  };
  one_location_public_link_created: {
    route_id: RouteId;
    result: EventResult;
    duration_bucket: string;
    copied_to_clipboard: boolean;
    active_invite_count: number;
  };
  one_location_circle_invite_created: {
    route_id: RouteId;
    result: EventResult;
    duration_bucket: string;
    copied_to_clipboard: boolean;
    active_invite_count: number;
  };
  one_location_recommendation_selected: {
    route_id: RouteId;
    action: string;
    result: EventResult;
    selection_surface: string;
    recommendation_category: string;
    recommendation_tier: string;
    selected_count: number;
    can_receive_location: boolean;
  };
  one_location_share_review_opened: {
    route_id: RouteId;
    result: EventResult;
    selected_count: number;
    duration_bucket: string;
    has_permission_warning: boolean;
    has_professional_signal: boolean;
    has_setup_warning: boolean;
  };
}

export type EventPayloadFor<T extends ObservabilityEventName> = EventPayloadMap[T];
export type EventPayloadWithContextFor<T extends ObservabilityEventName> =
  EventContext & EventPayloadFor<T>;
export type PrimitiveEventValue = string | number | boolean | null;

export interface ObservabilityAdapter {
  readonly name: string;
  isAvailable(): boolean;
  track(
    eventName: ObservabilityEventName,
    payload: Record<string, PrimitiveEventValue>
  ): Promise<void>;
}
