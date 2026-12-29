"use client";

import { isSmsAlarmAcknowledged } from "@/lib/one-location/sms-alarm-state";
import { activeNotificationKeyId } from "@/lib/notifications/preview-keys";
import { chatAlertIsVisible } from "@/lib/notifications/chat-alert-visibility";
import { ChatSystemNotifications } from "@/lib/notifications/chat-system-notifications";
import { dispatchCircleChatChanged } from "@/lib/circle-chat/events";

/**
 * Consent Notification Provider
 * =============================
 *
 * Reconciles notification-driven state for all platforms (web + native).
 *
 * Architecture:
 * - Initialize FCM when user logs in
 * - FCM push arrives → refresh the durable Feed and owning domain state
 * - One-time fetch on vault unlock to catch requests that arrived while offline
 * - One Location reconciles on resume/focus and at a low-frequency safety interval
 *
 * Product rule:
 * - Routine notifications are Feed-only while the app is active.
 * - The operating system owns routine presentation while the app is inactive.
 * - Hydration and historical reconciliation never create popup UI.
 * - Emergency SMS remains the explicit safety exception and uses the shared
 *   foreground alarm surface without a duplicate iOS/browser banner.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { scheduledRunNotificationTarget } from "@/lib/navigation/scheduled-run-link";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { Capacitor } from "@capacitor/core";
import { useVault } from "@/lib/vault/vault-context";
import { type PendingConsent } from "@/lib/consent";
import { consentInformationLabel } from "@/lib/consent/consent-owner-copy";
import { buildConsentRequestSheetHref } from "@/lib/consent/consent-decision-contract";
import {
  IncomingConsentChatBanner,
  type IncomingConsentBannerItem,
} from "@/components/consent/incoming-consent-chat-banner";
import { ApiService } from "@/lib/services/api-service";
import { useAuth } from "@/hooks/use-auth";
import {
  initializeFCM,
  prepareFCMListeners,
  clearDeliveredConsentNotifications,
  FCM_MESSAGE_EVENT,
  type FCMInitStatus,
} from "@/lib/notifications";
import {
  CacheService,
  CACHE_KEYS,
  CACHE_TTL,
} from "@/lib/services/cache-service";
import {
  CONSENT_STATE_CHANGED_EVENT,
  dispatchConsentStateChanged,
} from "@/lib/consent/consent-events";
import {
  documentShareNotificationRequestId,
  documentShareNotificationSelection,
  isDocumentShareNotificationCandidate,
} from "@/lib/consent/document-share-consent";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { dispatchDirectMessagesUpdated } from "@/lib/direct-messages/direct-message-events";
import { subscribeToRemotePkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { subscribeToRemoteOneLocationStateChanges } from "@/lib/one-location/one-location-state-events";
import { resolveConsentRequesterLabel } from "@/lib/consent/consent-display";
import { parseSSEBlocks } from "@/lib/streaming/sse-parser";
import {
  getSessionItem,
  removeSessionItem,
  setSessionItem,
} from "@/lib/utils/session-storage";
import { ROUTES } from "@/lib/navigation/routes";
import {
  buildOneLocationNotificationHref,
  buildOneLocationWorkflowHref,
  dismissOneLocationShareNotification,
  hasSeenOneLocationNotification,
  isOneLocationGrantOpened,
  isOneLocationGrantUnwatched,
  isOneLocationSmsEmergencyAlert,
  locationShareNotificationCopy,
  locationWorkflowNotificationCopy,
  markOneLocationGrantOpened,
  markOneLocationNotificationSeen,
  oneLocationSectionForWorkflowNotificationType,
  privacySafeOneLocationNotificationBody,
  privacySafeOneLocationNotificationLabel,
  recordOneLocationShareNotification,
  recordOneLocationWorkflowNotification,
  type OneLocationWorkflowNotificationType,
} from "@/lib/one-location/notifications";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { buildOneLocationNotificationPayloads } from "@/lib/one-location/notification-reconciliation";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { useEmergencySmsAlarm, useEmergencySmsDeliveryRecovery } from "@/components/consent/use-emergency-sms-alarm";
import { EmergencySmsNotificationToast } from "@/components/one-location/emergency-sms-notification-toast";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import {
  markPeriodicTaskRan,
  registerPeriodicTask,
} from "@/lib/perf/idle-scheduler";

// ============================================================================
// Helpers
// ============================================================================

function isTransientFetchFailure(error: unknown): boolean {
  return error instanceof TypeError && /failed to fetch/i.test(error.message);
}

type ConsentOpenAcknowledgementResult =
  "acknowledged" | "retryable_failure" | "permanent_failure";

const CONSENT_OPEN_ACK_RETRY_DELAYS_MS = [
  1_000, 3_000, 10_000, 30_000,
] as const;

function isRetryableConsentOpenStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * Build a PendingConsent object from an FCM data payload.
 * The push is a bare wake-up (identifiers and the requester's name only); scope,
 * purpose and grant details are never in it and load after unlock from the
 * owner-scoped pending list, so the scope fields here are normally empty.
 */
function consentFromFCMPayload(
  data: Record<string, string>,
): PendingConsent | null {
  const requestId = data.request_id;
  if (!requestId) return null;
  return {
    id: requestId,
    developer: resolveConsentRequesterLabel({
      requesterLabel: data.requester_label,
      counterpartLabel: data.counterpart_label,
      developer: data.agent_label,
      counterpartEmail: data.requester_email,
      counterpartSecondaryLabel: data.requester_secondary_label,
      counterpartId: data.requester_entity_id,
      agentId: data.agent_id,
    }),
    developerImageUrl: data.requester_image_url || undefined,
    developerWebsiteUrl: data.requester_website_url || undefined,
    scope: data.scope || "",
    scopeDescription: data.scope_description || undefined,
    requestedAt: Date.now(),
    approvalTimeoutAt: data.approval_timeout_at
      ? Number(data.approval_timeout_at)
      : undefined,
    expiryHours: data.expiry_hours ? Number(data.expiry_hours) : undefined,
    bundleId: data.bundle_id || undefined,
    requestUrl: data.request_url || data.deep_link || undefined,
    reason: data.reason || undefined,
    isScopeUpgrade: data.is_scope_upgrade === "true",
    existingGrantedScopes: data.existing_granted_scopes
      ? String(data.existing_granted_scopes)
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined,
    additionalAccessSummary: data.additional_access_summary || undefined,
  };
}

const pendingConsentRequestByUser = new Map<
  string,
  Promise<PendingConsent[]>
>();

async function loadPendingConsentsOnce(
  userId: string,
  vaultOwnerToken: string,
  options?: { forceRefresh?: boolean },
): Promise<PendingConsent[]> {
  const forceRefresh = Boolean(options?.forceRefresh);
  const cache = CacheService.getInstance();
  const cacheKey = CACHE_KEYS.PENDING_CONSENTS(userId);
  if (!forceRefresh) {
    const cached = cache.get<PendingConsent[]>(cacheKey);
    if (Array.isArray(cached)) return cached;
  }

  const existing = pendingConsentRequestByUser.get(userId);
  if (existing) return existing;

  const request = (async () => {
    const response = await ApiService.getPendingConsents(
      userId,
      vaultOwnerToken,
    );
    if (!response.ok) return [];
    const json = await response.json().catch(() => ({}));
    const pending = Array.isArray(json.pending)
      ? (json.pending as PendingConsent[])
      : [];
    cache.set(cacheKey, pending, CACHE_TTL.MEDIUM);
    return pending;
  })().finally(() => {
    if (pendingConsentRequestByUser.get(userId) === request) {
      pendingConsentRequestByUser.delete(userId);
    }
  });

  pendingConsentRequestByUser.set(userId, request);
  return request;
}

export type ConsentNotificationDeliveryMode =
  "push_active" | "push_blocked" | "push_failed_fallback_active" | "inbox_only";

type ConsentNotificationStateValue = {
  deliveryMode: ConsentNotificationDeliveryMode;
  deliveryDetail: string | null;
  pendingCount: number;
  retryPushRegistration: () => void;
  isRetryingPushRegistration: boolean;
};

type PersistedDeliveryState = {
  status: FCMInitStatus;
  detail: string | null;
  updatedAt: number;
};

const DELIVERY_STATE_SESSION_KEY_PREFIX = "consent_delivery_state";
const QUEUED_PENDING_CONSENTS_SESSION_KEY_PREFIX = "queued_pending_consents";
const REVIEWED_PENDING_CONSENTS_SESSION_KEY_PREFIX =
  "reviewed_pending_consents";

function getDeliveryStateSessionKey(userId: string) {
  return `${DELIVERY_STATE_SESSION_KEY_PREFIX}:${userId}`;
}

function getQueuedPendingConsentsSessionKey(userId: string) {
  return `${QUEUED_PENDING_CONSENTS_SESSION_KEY_PREFIX}:${userId}`;
}

function getReviewedPendingConsentsSessionKey(userId: string) {
  return `${REVIEWED_PENDING_CONSENTS_SESSION_KEY_PREFIX}:${userId}`;
}

function deliveryModeFromInitStatus(
  status: FCMInitStatus,
): ConsentNotificationDeliveryMode {
  if (status === "push_active") return "push_active";
  if (status === "push_not_requested") return "inbox_only";
  if (status === "push_blocked") return "push_blocked";
  return "push_failed_fallback_active";
}

function readPersistedDeliveryState(
  userId: string,
): PersistedDeliveryState | null {
  try {
    const raw = getSessionItem(getDeliveryStateSessionKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedDeliveryState>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.status !== "string" ||
      typeof parsed.updatedAt !== "number"
    ) {
      return null;
    }
    return {
      status: parsed.status as FCMInitStatus,
      detail: typeof parsed.detail === "string" ? parsed.detail : null,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

function persistDeliveryState(userId: string, state: PersistedDeliveryState) {
  try {
    setSessionItem(getDeliveryStateSessionKey(userId), JSON.stringify(state));
  } catch {
    // Ignore session storage write failures.
  }
}

function clearPersistedDeliveryState(userId: string) {
  try {
    removeSessionItem(getDeliveryStateSessionKey(userId));
  } catch {
    // Ignore session storage cleanup failures.
  }
}

function readQueuedPendingConsents(userId: string): PendingConsent[] {
  try {
    const raw = getSessionItem(getQueuedPendingConsentsSessionKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PendingConsent[]) : [];
  } catch {
    return [];
  }
}

function writeQueuedPendingConsents(userId: string, pending: PendingConsent[]) {
  try {
    setSessionItem(
      getQueuedPendingConsentsSessionKey(userId),
      JSON.stringify(pending),
    );
  } catch {
    // Ignore session storage write failures.
  }
}

function queuePendingConsent(
  userId: string,
  consent: PendingConsent,
): PendingConsent[] {
  const existing = readQueuedPendingConsents(userId);
  const key = consent.bundleId || consent.id;
  const next = [
    ...existing.filter((item) => (item.bundleId || item.id) !== key),
    consent,
  ];
  writeQueuedPendingConsents(userId, next);
  return next;
}

function removeQueuedPendingConsent(
  userId: string,
  requestId?: string,
  bundleId?: string,
) {
  const next = readQueuedPendingConsents(userId).filter(
    (item) => item.id !== requestId && item.bundleId !== bundleId,
  );
  writeQueuedPendingConsents(userId, next);
  return next;
}

function clearQueuedPendingConsents(userId: string) {
  try {
    removeSessionItem(getQueuedPendingConsentsSessionKey(userId));
  } catch {
    // Ignore session storage cleanup failures.
  }
}

function reviewedConsentKeys(requestId?: string, bundleId?: string): string[] {
  const requestKey = String(requestId || "").trim();
  const bundleKey = String(bundleId || "").trim();
  if (requestKey && bundleKey) {
    return [requestKey, `${bundleKey}::${requestKey}`];
  }
  if (requestKey) {
    return [requestKey];
  }
  if (bundleKey) {
    return [`bundle::${bundleKey}`];
  }
  return [];
}

function markPendingConsentReviewed(
  _userId: string,
  requestId?: string,
  bundleId?: string,
  existing?: Set<string>,
): Set<string> {
  const next = new Set<string>(existing ?? []);
  for (const key of reviewedConsentKeys(requestId, bundleId)) {
    next.add(key);
  }
  return next;
}

function clearReviewedPendingConsents(userId: string) {
  try {
    removeSessionItem(getReviewedPendingConsentsSessionKey(userId));
  } catch {
    // Ignore session storage cleanup failures.
  }
}

function shouldPrioritizeConsentHydration(pathname: string): boolean {
  const normalized = String(pathname || "")
    .trim()
    .toLowerCase();
  if (!normalized) return false;
  return normalized.startsWith("/one/profile") || normalized.startsWith("/ria");
}

/** An SSE fetch that failed with a status worth keeping. */
class ConsentSseError extends Error {
  readonly status: number;

  constructor(message: string, status: number, readonly disabled = false, readonly retryAfterMs = 0) {
    super(message);
    this.name = "ConsentSseError";
    this.status = status;
  }
}

/**
 * Statuses that will not change on their own.
 *
 * 410 is handled separately: only CONSENT_SSE_DISABLED is permanent. An
 * expired stream can reconnect with refreshed authentication. 401 is absent
 * because a token can refresh, as are 408, 429 and every 5xx.
 */
const PERMANENT_SSE_STATUSES = new Set([400, 403, 404, 501]);

function isPermanentSseStatus(status: number): boolean {
  return PERMANENT_SSE_STATUSES.has(status);
}

/** 3s, 6s, 12s, 24s, 48s, then stop. */
const MAX_SSE_RECONNECT_ATTEMPTS = 5;
const MAX_SSE_RECONNECT_DELAY_MS = 60_000;

function shouldPrioritizeConsentRealtime(pathname: string): boolean {
  const normalized = String(pathname || "")
    .trim()
    .toLowerCase();
  if (!normalized) return false;
  return (
    normalized === ROUTES.HOME ||
    normalized.startsWith(ROUTES.CONSENTS) ||
    normalized.startsWith(ROUTES.LEGACY_CONSENTS) ||
    normalized.startsWith("/one") ||
    normalized.startsWith("/ria")
  );
}

function isConsentWorkspaceRoute(pathname: string): boolean {
  const normalized = String(pathname || "")
    .trim()
    .toLowerCase();
  return (
    normalized.startsWith(ROUTES.CONSENTS) ||
    normalized.startsWith(ROUTES.LEGACY_CONSENTS)
  );
}

function isOneLocationWorkspaceRoute(pathname: string): boolean {
  const normalized = String(pathname || "")
    .trim()
    .toLowerCase();
  return (
    normalized === ROUTES.ONE_LOCATION ||
    normalized.startsWith(`${ROUTES.ONE_LOCATION}/`)
  );
}

function isOneLocationNotificationType(value: unknown): boolean {
  return String(value || "")
    .trim()
    .toLowerCase()
    .startsWith("location_");
}

function isOneLocationWorkflowNotificationType(
  value: unknown,
): value is OneLocationWorkflowNotificationType {
  return (
    value === "location_share_created" ||
    value === "location_access_approved" ||
    value === "location_share_revoked" ||
    value === "location_share_shortened" ||
    value === "location_share_duration_changed" ||
    value === "location_share_expired" ||
    value === "location_access_request" ||
    value === "location_access_denied" ||
    value === "location_access_request_withdrawn" ||
    value === "location_referral_invite" ||
    value === "location_public_invite_submitted" ||
    value === "location_one_network_joined" ||
    value === "location_circle_member_invite" ||
    value === "location_circle_member_invite_accepted" ||
    value === "location_circle_member_invite_declined" ||
    value === "location_circle_member_invite_cancelled" ||
    value === "location_circle_code_joined" ||
    value === "location_circle_member_added" ||
    value === "location_circle_member_removed" ||
    value === "location_circle_member_left" ||
    value === "location_circle_renamed" ||
    value === "location_circle_deleted"
  );
}

function oneLocationOwnerLabel(data: Record<string, string>): string {
  return privacySafeOneLocationNotificationLabel(
    String(data.owner_display_label || "").trim() ||
      String(data.owner_label || "").trim(),
  );
}

function oneLocationRequesterLabel(data: Record<string, string>): string {
  return privacySafeOneLocationNotificationLabel(
    String(data.requester_display_label || "").trim() ||
      String(data.requester_label || "").trim(),
    "Someone",
  );
}

function oneLocationReferringLabel(data: Record<string, string>): string {
  return privacySafeOneLocationNotificationLabel(
    String(data.referring_display_label || "").trim(),
  );
}

function oneLocationVisitorLabel(data: Record<string, string>): string {
  return privacySafeOneLocationNotificationLabel(
    String(data.visitor_display_label || "").trim() ||
      String(data.visitor_label || "").trim(),
    "Someone",
  );
}

function oneLocationNetworkLabel(data: Record<string, string>): string {
  return privacySafeOneLocationNotificationLabel(
    String(data.network_display_label || "").trim() ||
      String(data.invitee_display_label || "").trim() ||
      String(data.inviter_display_label || "").trim() ||
      // Being added to a Circle names the person who did it. The key differs
      // because nobody was invited here -- and if this ladder cannot see it,
      // the toast says "A trusted person" while the banner beside it says the
      // name, which is the #5422 split all over again.
      String(data.added_by_label || "").trim(),
  );
}

function oneLocationNotificationId(data: Record<string, string>): string {
  const liveTransitionId =
    data.type === "location_circle_member_invite"
      ? ""
      : String(data.message_id || "").trim();
  const base =
    // Live delivery carries one id per transition. Prefer it over the entity
    // id so remove → re-add → remove is two real events, while the FCM and SSE
    // copies of either transition still collapse to one presentation. A
    // still-pending Circle invite is also reconstructed from state; retain its
    // invite id so that catch-up path cannot create a second Feed item.
    liveTransitionId ||
    String(data.grant_id || "").trim() ||
    String(data.approved_grant_id || "").trim() ||
    String(data.request_id || "").trim() ||
    String(data.submission_id || "").trim() ||
    String(data.referral_id || "").trim() ||
    String(data.connection_id || "").trim() ||
    String(data.invite_id || "").trim() ||
    String(data.notification_tag || "").trim();
  // A still-pending request whose ask CHANGED is a new event on the same row.
  // De-dup is keyed by (type, id) and persists in localStorage, so without the
  // revision somebody who asked for an hour and then for four would have the
  // second ask swallowed — and the owner would be left approving the first
  // number, having never been told it moved.
  const revision = String(data.notification_revision || "").trim();
  return base && revision && revision !== "1" ? `${base}#${revision}` : base;
}

function notificationEventDedupKey(
  msgType: string | undefined,
  data: Record<string, string>,
): string | null {
  const normalizedType = String(msgType || "unknown").trim() || "unknown";
  const messageId = String(data.message_id || "").trim();
  if (messageId) return `${normalizedType}:message:${messageId}`;

  const revision = String(
    data.notification_revision ||
      data.notification_sequence ||
      data.request_revision ||
      "",
  ).trim();
  const entityId = String(
    data.request_id ||
      data.bundle_id ||
      data.grant_id ||
      data.approved_grant_id ||
      data.submission_id ||
      data.referral_id ||
      data.connection_id ||
      data.invite_id ||
      data.transfer_id ||
      data.notification_tag ||
      "",
  ).trim();

  // An entity id identifies the subject, not the delivery. Repeated valid
  // events can target the same grant/request, so only pair it with an explicit
  // producer revision or sequence when suppressing a replay.
  if (!revision || !entityId) return null;
  return `${normalizedType}:entity:${entityId}:revision:${revision}`;
}

/**
 * Format an optional coordinate pair as a human-readable fallback, e.g.
 * "10.7904° N, 78.7047° E". Returns undefined unless both values are finite, so
 * a missing/partial point simply omits the coordinate fallback.
 */
function formatOptionalCoordinates(
  latRaw: unknown,
  lngRaw: unknown,
): string | undefined {
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  const latHemisphere = lat >= 0 ? "N" : "S";
  const lngHemisphere = lng >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(4)}° ${latHemisphere}, ${Math.abs(lng).toFixed(4)}° ${lngHemisphere}`;
}

function oneLocationPayloadRoute(
  data: Record<string, string>,
  fallback: string,
): string {
  const requestedRoute = String(
    data.request_url || data.deep_link || "",
  ).trim();
  if (
    requestedRoute === "/one/location" ||
    requestedRoute.startsWith("/one/location?") ||
    requestedRoute.startsWith("/one/location/")
  ) {
    return requestedRoute;
  }
  return fallback;
}

type SmsPresentation = boolean | "ended";

function rememberSmsPresentation(cache: Map<string, SmsPresentation>, grantId: string, state: SmsPresentation) {
  cache.set(grantId, state);
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
}

type OneLocationPresentationOptions = {
  present?: boolean;
  source?: "live" | "reconcile";
};

type QueuedOneLocationNotification = {
  data: Record<string, string>;
  present: boolean;
};

const ConsentNotificationStateContext =
  createContext<ConsentNotificationStateValue>({
    deliveryMode: "inbox_only",
    deliveryDetail: null,
    pendingCount: 0,
    retryPushRegistration: () => {},
    isRetryingPushRegistration: false,
  });

// ============================================================================
// Main Provider
// ============================================================================

export function ConsentNotificationProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const disabledSseUser = useRef<string | null>(null);
  const isNativePlatform = Capacitor.isNativePlatform();
  const router = useRouter();
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);
  const [chatShortcutBanner, setChatShortcutBanner] =
    useState<IncomingConsentBannerItem | null>(null);
  const searchParams = useSearchParams();
  const consentRouteRequestId = String(
    searchParams.get("requestId") || "",
  ).trim();
  const consentRouteBundleId = String(
    searchParams.get("bundleId") || "",
  ).trim();
  const notificationRequestId = String(
    searchParams.get("notificationRequestId") || "",
  ).trim();
  const notificationBundleId = String(
    searchParams.get("notificationBundleId") || "",
  ).trim();
  const { isVaultUnlocked, getVaultOwnerToken } = useVault();
  const [pendingCount, setPendingCount] = useState(0);
  const [deliveryMode, setDeliveryMode] =
    useState<ConsentNotificationDeliveryMode>("inbox_only");
  const [deliveryDetail, setDeliveryDetail] = useState<string | null>(null);
  const [fcmInitStatus, setFcmInitStatus] = useState<FCMInitStatus | null>(
    null,
  );
  const [fcmInitGeneration, setFcmInitGeneration] = useState(0);
  const [isRetryingPushRegistration, setIsRetryingPushRegistration] =
    useState(false);
  const { user, userId: applicationOwnerId } = useAuth();
  const requestPushPermissionRef = useRef(false);
  const pushRetryAttemptRef = useRef(0);
  const lastPushAttemptAtRef = useRef(0);
  const lastAuthenticatedUidRef = useRef<string | null>(null);
  // Track which message identities have already been ingested this session.
  const ingestedMessageIdsRef = useRef(new Set<string>());
  // Preserve the live presentation outcome if browser storage is unavailable.
  const smsPresentationRef = useRef(new Map<string, SmsPresentation>());
  const knownPendingConsentIdsRef = useRef(new Set<string>());
  const acknowledgedNotificationOpenIdsRef = useRef(new Set<string>());
  const notificationOpenAcksInFlightRef = useRef(new Set<string>());
  const reviewedIdsRef = useRef(new Set<string>());
  const queuedOneLocationNotificationsRef = useRef<
    QueuedOneLocationNotification[]
  >([]);
  const oneLocationReconcilePromiseRef = useRef<Promise<void> | null>(null);
  const lastOneLocationReconcileWarningRef = useRef(0);
  const consentReconcilePromiseRef = useRef<Promise<void> | null>(null);

  useEffect(() => {
    const userId = applicationOwnerId;
    if (!userId) return;
    return subscribeToRemotePkmDomainChanges((detail) => {
      if (detail.userId !== userId) return;
      CacheSyncService.onRemotePkmDomainChanged(detail);
    });
  }, [applicationOwnerId]);

  useEffect(() => {
    const userId = applicationOwnerId;
    if (!userId) return;
    return subscribeToRemoteOneLocationStateChanges((detail) => {
      if (detail.userId !== userId) return;
      CacheSyncService.onRemoteOneLocationStateChanged(detail);
    });
  }, [applicationOwnerId]);

  const acknowledgePendingConsent = useCallback(
    async (
      consent: Pick<PendingConsent, "id" | "bundleId">,
      openedVia: "review_button" | "consent_route" | "deep_link",
    ): Promise<ConsentOpenAcknowledgementResult> => {
      if (!applicationOwnerId) return "permanent_failure";
      const next = markPendingConsentReviewed(
        applicationOwnerId,
        consent.id,
        consent.bundleId,
        reviewedIdsRef.current,
      );
      reviewedIdsRef.current = next;
      const vaultOwnerToken = getVaultOwnerToken();
      if (!vaultOwnerToken) return "retryable_failure";
      try {
        const response = await ApiService.markPendingConsentOpened({
          userId: applicationOwnerId,
          vaultOwnerToken,
          requestId: consent.id,
          bundleId: consent.bundleId,
          openedVia,
        });
        if (response instanceof Response && !response.ok) {
          console.warn(
            `[NotificationProvider] Consent-open acknowledgement failed: ${response.status}`,
          );
          return isRetryableConsentOpenStatus(response.status)
            ? "retryable_failure"
            : "permanent_failure";
        }
        return "acknowledged";
      } catch (error) {
        console.warn(
          "[NotificationProvider] Failed to acknowledge pending consent:",
          error,
        );
        return "retryable_failure";
      } finally {
        if (isNativePlatform) {
          void clearDeliveredConsentNotifications({
            requestId: consent.id,
            bundleId: consent.bundleId,
          });
        }
      }
    },
    [getVaultOwnerToken, isNativePlatform, applicationOwnerId],
  );

  const { startEmergencySms, dismissEmergencySms } = useEmergencySmsAlarm(
    applicationOwnerId ?? undefined,
    isNativePlatform,
    isNativePlatform ? fcmInitStatus : null,
    isNativePlatform ? deliveryDetail : null,
  );

  const showOneLocationShareNotification = useCallback(
    (
      data: Record<string, string>,
      options: OneLocationPresentationOptions = {},
    ) => {
      if (!applicationOwnerId) return true;
      const grantId = String(data.grant_id || data.grantId || "").trim();
      if (!grantId) return true;
      // A delayed creation push cannot resurrect a share already known to end.
      if (smsPresentationRef.current.get(grantId) === "ended" ||
          hasSeenOneLocationNotification(applicationOwnerId, `share-ended:${grantId}`) ||
          hasSeenOneLocationNotification(applicationOwnerId, `location_share_revoked:${grantId}`) ||
          hasSeenOneLocationNotification(applicationOwnerId, `location_share_expired:${grantId}`)) return true;
      const isEmergencySms = isOneLocationSmsEmergencyAlert({
        shareKind: data.share_kind,
        notificationProfile: data.notification_profile,
      });
      // A sender-side synchronization echo must never sound their own SOS.
      if (isEmergencySms && data.owner_user_id === applicationOwnerId) return true;
      const expiry = String(data.expires_at || "").trim();
      if (isEmergencySms && expiry && (!Number.isFinite(Date.parse(expiry)) || Date.parse(expiry) <= Date.now())) {
        rememberSmsPresentation(smsPresentationRef.current, grantId, "ended");
        markOneLocationNotificationSeen(applicationOwnerId, `share-ended:${grantId}`);
        return true;
      }
      const ownerLabel = oneLocationOwnerLabel(data);
      recordOneLocationShareNotification({
        userId: applicationOwnerId,
        grantId,
        ownerLabel,
        expiresAt: data.expires_at,
        durationHours: data.duration_hours,
        shareKind: data.share_kind,
        shareMessage: data.share_message,
      });
      dispatchConsentStateChanged({
        source: "one_location_notification",
        requestId: grantId,
        notificationType: data.type || "location_share_created",
      });
      // Routine notification cards are owned by Feed. The only foreground
      // popup retained here is the safety-critical Save My Soul alarm.
      if (options.present === false || !isEmergencySms ||
          isSmsAlarmAcknowledged(applicationOwnerId, grantId) ||
          isOneLocationGrantOpened(applicationOwnerId, grantId) ||
          isOneLocationGrantUnwatched(applicationOwnerId, grantId)) return true;
      // Feed reconciliation is silent and must not consume the live alarm.
      const presentationId = `sms-presented:${grantId}`;
      const fallbackId = `sms-system-fallback:${grantId}`;
      // A toast without audio must keep requesting the system fallback until
      // the worker records successful presentation. Its retry can follow a
      // failed showNotification, even when this tab already ingested the event.
      if (smsPresentationRef.current.has(grantId) || hasSeenOneLocationNotification(applicationOwnerId, presentationId)) {
        return smsPresentationRef.current.get(grantId) !== false && !hasSeenOneLocationNotification(applicationOwnerId, fallbackId);
      }

      const toastKey = `one-location-share:${grantId}`;
      const href = oneLocationPayloadRoute(
        data,
        buildOneLocationNotificationHref(grantId),
      );
      const generatedCopy = locationShareNotificationCopy({
        ownerLabel,
        shareKind: data.share_kind,
        shareMessage: data.share_message,
      });
      const title =
        String(data.notification_title || "").trim() || generatedCopy.title;
      const description = privacySafeOneLocationNotificationBody(
        data.notification_body,
        generatedCopy.description,
      );
      // Forward-compatible last-known location for the emergency toast. The
      // share point is end-to-end encrypted, so these are only present when a
      // coarse locality is explicitly attached to the alert; when absent the
      // toast omits the location line entirely (never a broken/pending state).
      const emergencyAddress =
        String(
          data.last_known_address ||
            data.formatted_address ||
            data.share_location_label ||
            "",
        ).trim() || null;
      const emergencyCoordinatesFallback = formatOptionalCoordinates(
        data.share_point_lat,
        data.share_point_lng,
      );
      const sounded = startEmergencySms(grantId);
      rememberSmsPresentation(smsPresentationRef.current, grantId, sounded);
      if (!sounded) markOneLocationNotificationSeen(applicationOwnerId, fallbackId);
      markOneLocationNotificationSeen(applicationOwnerId, presentationId);

      toast(
        <EmergencySmsNotificationToast
          title={title}
          description={description}
          address={emergencyAddress}
          coordinatesFallback={emergencyCoordinatesFallback}
          onDismiss={() => dismissEmergencySms(grantId)}
          onOpen={() => {
            markOneLocationGrantOpened(applicationOwnerId, grantId);
            dismissEmergencySms(grantId);
            router.push(href, { scroll: false });
          }}
        />,
        {
          id: toastKey,
          duration: Infinity,
          dismissible: false,
          closeButton: false,
          position: "top-center",
          className:
            "one-location-emergency-toast !border-red-500 !bg-red-600 !text-white !shadow-xl !shadow-red-950/25 [&_[data-close-button]]:!hidden",
        },
      );
      return sounded;
    },
    [dismissEmergencySms, router, startEmergencySms, applicationOwnerId],
  );

  const showOneLocationWorkflowNotification = useCallback(
    (
      data: Record<string, string>,
      options: OneLocationPresentationOptions = {},
    ) => {
      if (!applicationOwnerId) return true;
      const msgType = data.type;
      if (!isOneLocationWorkflowNotificationType(msgType)) return true;

      const isCircleWorkflow = msgType.startsWith("location_circle_");
      let stateMutationPublished = false;
      const publishStateMutation = () => {
        if (stateMutationPublished || options.source !== "live") return;
        stateMutationPublished = true;
        // A live workflow notification is also a state transition. Publish it
        // through the shared Location channel so the current tab, sibling tabs
        // and native shells all repair from the same authoritative state.
        // Reconciliation payloads are intentionally excluded because their
        // state is already in the shared resource.
        CacheSyncService.onOneLocationStateMutated(
          applicationOwnerId,
          isCircleWorkflow
            ? ["workspace", "circles", "sms_roster"]
            : ["workspace"],
          {
            notificationType: msgType,
            circleId: String(data.circle_id || "").trim() || undefined,
            ...(String(data.member_user_id || "").trim()
              ? { memberUserId: String(data.member_user_id).trim() }
              : null),
            eventId: String(data.message_id || "").trim() || undefined,
          },
        );
      };

      if (isCircleWorkflow) {
        // The provider is mounted above both Connect and One Location, so it
        // is the one inbound owner that exists regardless of which route is
        // open. Publishing here prevents route-specific listeners from
        // disagreeing and gives the existing BroadcastChannel the same event
        // on web, iOS and Android.
        // Circle events do not have a request row to patch locally, so they can
        // publish immediately. The shared state event owns same-tab and
        // cross-tab repair even when this is a sync-only owner notification.
        publishStateMutation();
        // Owner-originated rename/delete events are still delivered to keep
        // the owner's other sessions current, but they must not create a
        // self-notification or duplicate Feed item.
        if (String(data.sync_only || "").toLowerCase() === "true") return true;
      }

      if (msgType === "location_share_created") {
        publishStateMutation();
        return showOneLocationShareNotification(data, options);
      }

      const grantId = String(
        data.grant_id || data.approved_grant_id || "",
      ).trim();
      const requestId = String(data.request_id || "").trim();
      const referralId = String(data.referral_id || "").trim();
      const submissionId = String(data.submission_id || "").trim();
      const connectionId = String(data.connection_id || "").trim();
      const inviteId = String(data.invite_id || "").trim();
      const id = oneLocationNotificationId(data);
      if (!id) return true;

      if (
        msgType === "location_share_revoked" ||
        msgType === "location_share_expired"
      ) {
        // Workflow Feed ids may use message_id. Keep terminal state keyed by
        // grant as well, so a delayed creation cannot sound a stopped alert.
        if (grantId) {
          rememberSmsPresentation(smsPresentationRef.current, grantId, "ended");
          markOneLocationNotificationSeen(applicationOwnerId, `share-ended:${grantId}`);
        }
        if (grantId && isOneLocationGrantUnwatched(applicationOwnerId, grantId)) {
          publishStateMutation();
          return true;
        }
        if (grantId) {
          // Ending access never acknowledges a recipient's emergency alarm.
          dismissOneLocationShareNotification(grantId);
        }
        const replacedGrant =
          msgType === "location_share_revoked" &&
          (String(data.reason || "").trim().toLowerCase() === "replaced" ||
            Boolean(String(data.replaced_by_grant_id || "").trim()));
        if (replacedGrant || String(data.sync_only || "").toLowerCase() === "true") {
          publishStateMutation();
          return true;
        }
      }
      if (msgType === "location_access_approved" && grantId) {
        toast.dismiss(`one-location-share:${grantId}`);
        dismissOneLocationShareNotification(grantId);
      }

      // These three outcomes are a status flip on a request the recipient's
      // cached state (if any) already has a row for. Patch it in place so the
      // screen agrees with what just happened as soon as the push arrives,
      // instead of waiting on the ~25-query full state reload every push
      // otherwise triggers (see dispatchConsentStateChanged below) -- that
      // reload still runs and reconciles anything this can't express, such as
      // the new grant an approval creates.
      if (
        requestId &&
        (msgType === "location_access_denied" ||
          msgType === "location_access_request_withdrawn" ||
          msgType === "location_access_approved")
      ) {
        OneLocationStateResource.mergeRequestStatus(applicationOwnerId, {
          id: requestId,
          status:
            msgType === "location_access_denied"
              ? "denied"
              : msgType === "location_access_request_withdrawn"
                ? "cancelled"
                : "approved",
          resolvedAt: new Date().toISOString(),
          ...(grantId ? { approvedGrantId: grantId } : null),
        });
      }
      // Patch a pushed request outcome before starting the authoritative read.
      // Otherwise the patch invalidates the generation that the broadcast just
      // started, and an approval can show its request status while omitting the
      // newly-created grant until the next focus/reconnect event.
      publishStateMutation();

      const generatedCopy = locationWorkflowNotificationCopy({
        type: msgType,
        ownerLabel: oneLocationOwnerLabel(data),
        requesterLabel: oneLocationRequesterLabel(data),
        referringLabel: oneLocationReferringLabel(data),
        visitorLabel: oneLocationVisitorLabel(data),
        networkLabel: oneLocationNetworkLabel(data),
        // Which Circle they were added to. Only the added-to-a-Circle line
        // uses it; everything else ignores it.
        circleName: data.circle_name || null,
        // How much time the ask is about. Both delivery paths carry these —
        // the FCM payload from the service, and the reconciliation payload
        // built from state — so the popup names the same number the feed and
        // the approvals card do.
        requestedDurationHours: data.requested_duration_hours || null,
        requestedDurationMode: data.requested_duration_mode || null,
        isExtension: String(data.is_extension || "").trim() === "true",
        extendsGrantExpiresAt: data.extends_grant_expires_at || null,
        grantedDurationHours: data.duration_hours || null,
        // Approving an extension ADDS to the running share, so the total above
        // is not the amount to put next to "more".
        addedDurationHours: data.added_duration_hours || null,
        grantedDurationMode: data.duration_mode || null,
        // Which lane ended. Stamped by the service on the revoke payload,
        // because the grant is gone by the time this arrives -- the client
        // cannot look the kind up from a share that no longer exists.
        shareKind: data.share_kind || null,
      });
      const copy = {
        title:
          String(data.notification_title || "").trim() || generatedCopy.title,
        description: privacySafeOneLocationNotificationBody(
          data.notification_body,
          generatedCopy.description,
        ),
      };
      const routeHref = oneLocationPayloadRoute(
        data,
        buildOneLocationWorkflowHref({
          grantId,
          requestId,
          referralId,
          submissionId,
          // Land the recipient on the section that owns this event - e.g. an
          // access request opens the Inbox "Needs your review" (approvals) section.
          section: oneLocationSectionForWorkflowNotificationType(msgType),
          openGrant: msgType === "location_access_approved",
        }),
      );

      recordOneLocationWorkflowNotification({
        userId: applicationOwnerId,
        notificationType: msgType,
        id,
        title: copy.title,
        description: copy.description,
        routeHref,
        metadata: {
          grantId: grantId || null,
          requestId: requestId || null,
          referralId: referralId || null,
          submissionId: submissionId || null,
          connectionId: connectionId || null,
          inviteId: inviteId || null,
          circleId: String(data.circle_id || "").trim() || null,
        },
      });
      dispatchConsentStateChanged({
        source: "one_location_notification",
        requestId:
          requestId ||
          grantId ||
          referralId ||
          submissionId ||
          connectionId ||
          inviteId,
        notificationType: msgType,
      });
      return true;
    },
    [showOneLocationShareNotification, applicationOwnerId],
  );

  useEffect(() => {
    if (!applicationOwnerId || queuedOneLocationNotificationsRef.current.length === 0)
      return;
    const queued = queuedOneLocationNotificationsRef.current;
    queuedOneLocationNotificationsRef.current = [];
    for (const notification of queued) {
      const targetUserId = String(notification.data.user_id || "").trim();
      if (targetUserId && targetUserId !== applicationOwnerId) continue;
      if (notification.data.type === "location_pkm_changed") {
        const domain = String(notification.data.domain || "").trim();
        if (domain === "location") {
          if (notification.data.operation === "cleared") {
            CacheSyncService.onPkmDomainCleared(applicationOwnerId, domain, {
              eventId:
                String(notification.data.message_id || "").trim() || undefined,
            });
          } else {
            const parsedVersion = Number(notification.data.data_version);
            CacheSyncService.onPkmDomainStored(applicationOwnerId, domain, {
              eventDataVersion: Number.isFinite(parsedVersion)
                ? parsedVersion
                : undefined,
              metadataTimestamp:
                String(notification.data.updated_at || "").trim() || undefined,
              writeThroughMetadata: false,
              eventId:
                String(notification.data.message_id || "").trim() || undefined,
            });
          }
        }
        continue;
      }
      if (notification.data.type === "location_settings_changed") {
        const setting = String(notification.data.setting || "").trim();
        CacheSyncService.onOneLocationStateMutated(
          applicationOwnerId,
          setting === "map_preferences" ? ["map_preferences"] : ["workspace"],
          {
            notificationType: notification.data.type,
            eventId:
              String(notification.data.message_id || "").trim() || undefined,
          },
        );
        continue;
      }
      showOneLocationWorkflowNotification(notification.data, {
        present: notification.present,
        source: "live",
      });
    }
  }, [showOneLocationWorkflowNotification, applicationOwnerId]);

  // Initialize FCM when user logs in (stable dependency: applicationOwnerId).
  // Important: use the authenticated user object from our auth context.
  // This app can sign into a dedicated Firebase auth app, so `getAuth().currentUser`
  // may be null even while `useAuth()` is correctly authenticated.
  const manualPushRetryRef = useRef(false);
  const manualPushRetryInFlightRef = useRef(false);

  const retryPushRegistration = useCallback(() => {
    if (!user || !applicationOwnerId) return;
    if (manualPushRetryInFlightRef.current) return;
    manualPushRetryInFlightRef.current = true;
    manualPushRetryRef.current = true;
    clearPersistedDeliveryState(applicationOwnerId);
    disabledSseUser.current = null;
    requestPushPermissionRef.current = true;
    pushRetryAttemptRef.current = 0;
    setIsRetryingPushRegistration(true);
    setFcmInitGeneration((current) => current + 1);
  }, [user, applicationOwnerId]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onRetryRequested = () => retryPushRegistration();
    window.addEventListener("hushh:retry_push_registration", onRetryRequested);
    return () => {
      window.removeEventListener("hushh:retry_push_registration", onRetryRequested);
    };
  }, [retryPushRegistration]);

  const lastHeartbeatAtRef = useRef<number>(0);
  const lastHeartbeatTzRef = useRef<string | null>(null);
  useEffect(() => {
    if (!user || !applicationOwnerId || typeof window === "undefined") return undefined;
    const subagentFromPath = (path: string | null): string | undefined => {
      const p = String(path || "").toLowerCase();
      if (p.startsWith("/one/connect")) return "connect";
      if (p.startsWith("/one/email")) return "mail";
      if (p.startsWith("/one/calendar")) return "calendar";
      if (p.startsWith("/one/finance")) return "finance";
      if (p.startsWith("/one/location")) return "location";
      if (p.startsWith("/one/files")) return "files";
      if (p.startsWith("/one/pkm") || p.startsWith("/one/profile/world-model")) return "memory";
      if (p.startsWith("/one/wallet")) return "wallet";
      if (p.startsWith("/one/consent")) return "consent";
      if (p.startsWith("/one/career")) return "career";
      if (p.startsWith("/one/tasks")) return "scheduled";
      if (p.startsWith("/one/referrals")) return "referrals";
      if (p === "/") return "one";
      return undefined;
    };

    const sendHeartbeat = async (force = false) => {
      try {
        const { detectLocalIanaTimeZone } = await import(
          "@/lib/services/lifecycle-email-preference-service"
        );
        const tz = detectLocalIanaTimeZone();
        const nowMs = Date.now();
        const tzChanged = Boolean(tz && tz !== lastHeartbeatTzRef.current);
        if (!force && !tzChanged && nowMs - lastHeartbeatAtRef.current < 15 * 60 * 1000) {
          return;
        }
        const token = await ApiService.getFirebaseIdTokenForOwner(applicationOwnerId);
        if (!token) return;
        lastHeartbeatAtRef.current = nowMs;
        if (tz) lastHeartbeatTzRef.current = tz;
        const platform = Capacitor.isNativePlatform()
          ? (Capacitor.getPlatform() as "ios" | "android")
          : "web";
        const touchedSubagent = subagentFromPath(pathname);
        await ApiService.apiFetch("/api/one/presence/heartbeat", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            ...(tz ? { timeZone: tz } : {}),
            ...(touchedSubagent ? { touchedSubagent } : {}),
            platform,
          }),
        }).catch(() => {});
      } catch {
        // Presence heartbeat is best-effort telemetry; never interrupt app flows.
      }
    };

    void sendHeartbeat(false);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void sendHeartbeat(false);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [user, applicationOwnerId, pathname]);

  useEffect(() => {
    void prepareFCMListeners().catch((error) => {
      console.warn(
        "[NotificationProvider] Push listener setup will retry:",
        error,
      );
    });
  }, []);

  useEffect(() => {
    if (!user || !applicationOwnerId) {
      if (lastAuthenticatedUidRef.current) {
        clearPersistedDeliveryState(lastAuthenticatedUidRef.current);
        clearQueuedPendingConsents(lastAuthenticatedUidRef.current);
        clearReviewedPendingConsents(lastAuthenticatedUidRef.current);
      }
      lastAuthenticatedUidRef.current = null;
      ingestedMessageIdsRef.current = new Set<string>();
      smsPresentationRef.current.clear();
      knownPendingConsentIdsRef.current = new Set<string>();
      acknowledgedNotificationOpenIdsRef.current = new Set<string>();
      notificationOpenAcksInFlightRef.current = new Set<string>();
      reviewedIdsRef.current = new Set<string>();
      manualPushRetryRef.current = false;
      manualPushRetryInFlightRef.current = false;
      setFcmInitStatus(null);
      setFcmInitGeneration(0);
      setDeliveryMode("inbox_only");
      setDeliveryDetail(null);
      setPendingCount(0);
      setIsRetryingPushRegistration(false);
      return;
    }

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const isManualRetry = manualPushRetryRef.current;
    manualPushRetryRef.current = false;
    const retryWatchdog = setTimeout(() => {
      if (!cancelled) {
        manualPushRetryInFlightRef.current = false;
        setIsRetryingPushRegistration(false);
      }
    }, 20_000);
    if (lastAuthenticatedUidRef.current !== applicationOwnerId) {
      pushRetryAttemptRef.current = 0;
      ingestedMessageIdsRef.current = new Set<string>();
      smsPresentationRef.current.clear();
      knownPendingConsentIdsRef.current = new Set<string>();
      acknowledgedNotificationOpenIdsRef.current = new Set<string>();
      notificationOpenAcksInFlightRef.current = new Set<string>();
    }
    lastAuthenticatedUidRef.current = applicationOwnerId;
    reviewedIdsRef.current = new Set<string>();

    const requestPermission = requestPushPermissionRef.current;
    requestPushPermissionRef.current = false;
    const scheduleRegistrationRetry = () => {
      const delay = [2_000, 10_000, 30_000][pushRetryAttemptRef.current++];
      if (delay === undefined || cancelled) return;
      retryTimer = setTimeout(() => {
        if (!cancelled) setFcmInitGeneration((value) => value + 1);
      }, delay);
    };
    const run = async () => {
      lastPushAttemptAtRef.current = Date.now();
      const shouldRestoreFromSession = fcmInitGeneration === 0;
      if (shouldRestoreFromSession) {
        const persisted = readPersistedDeliveryState(applicationOwnerId);
        if (persisted) {
          if (cancelled) return;
          setFcmInitStatus(persisted.status);
          setDeliveryDetail(persisted.detail);
          setDeliveryMode(deliveryModeFromInitStatus(persisted.status));
          console.info(
            "[NotificationProvider] Restored delivery state:",
            persisted,
          );
          console.info(
            "[NotificationProvider] Revalidating FCM delivery state after restore...",
          );
        }
      }

      try {
        const idToken = await user.getIdToken();
        if (cancelled) return;
        const result = await initializeFCM(applicationOwnerId, idToken, {
          requestPermission,
          ...(Capacitor.isNativePlatform() ? { getIdToken: () => user.getIdToken() } : {}),
        });
        if (cancelled) return;

        persistDeliveryState(applicationOwnerId, {
          status: result.status,
          detail: result.detail ?? null,
          updatedAt: Date.now(),
        });
        setFcmInitStatus(result.status);
        setDeliveryDetail(result.detail ?? null);
        setDeliveryMode(deliveryModeFromInitStatus(result.status));
        if (result.status === "push_failed") scheduleRegistrationRetry();
        else pushRetryAttemptRef.current = 0;
        if (isManualRetry) {
          if (result.status === "push_active") {
            toast.success("Notifications reconnected.");
          } else if (result.status === "push_blocked") {
            toast.error("Notifications are blocked in browser settings.");
          } else if (result.status === "unsupported") {
            toast.error("Notifications are not supported in this browser.");
          } else if (result.status === "push_failed") {
            toast.error("Could not reconnect notifications. Try again later.");
          }
        }
        console.info("[NotificationProvider] Delivery init:", result);
      } catch (err) {
        if (cancelled) return;
        const detail = err instanceof Error ? err.message : "fcm_init_failed";
        console.error("[NotificationProvider] FCM initialization failed:", err);
        persistDeliveryState(applicationOwnerId, {
          status: "push_failed",
          detail,
          updatedAt: Date.now(),
        });
        setFcmInitStatus("push_failed");
        setDeliveryMode("push_failed_fallback_active");
        setDeliveryDetail(detail);
        if (isManualRetry) {
          toast.error("Could not reconnect notifications. Try again later.");
        }
        scheduleRegistrationRetry();
      } finally {
        if (!cancelled) {
          manualPushRetryInFlightRef.current = false;
          setIsRetryingPushRegistration(false);
        }
      }
    };

    void run();

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      clearTimeout(retryWatchdog);
    };
  }, [fcmInitGeneration, user, applicationOwnerId]);

  useEffect(() => {
    if (!user || !applicationOwnerId) return;
    const refresh = () => {
      if (document.visibilityState !== "visible" || appInteractionCoordinator.getLifecycleSnapshot().state !== "active") return;
      // Focus, visibility and the shell lifecycle can describe the same resume.
      // Native Settings may change sound/alert settings even for an active token.
      const cooldown = !Capacitor.isNativePlatform() && fcmInitStatus === "push_active" ? 30_000 : 1_000;
      if (Date.now() - lastPushAttemptAtRef.current < cooldown) return;
      lastPushAttemptAtRef.current = Date.now();
      pushRetryAttemptRef.current = 0;
      setFcmInitGeneration((value) => value + 1);
    };
    const removeLifecycle = appInteractionCoordinator.subscribeLifecycle(() => {
      if (appInteractionCoordinator.getLifecycleSnapshot().state === "active") refresh();
    });
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    return () => {
      removeLifecycle();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [fcmInitStatus, user, applicationOwnerId]);

  const prioritizeConsentRealtime = shouldPrioritizeConsentRealtime(pathname);
  const sseCapabilityRef = useRef<{
    ownerId: string;
    enabled: boolean;
    checkedAt: number;
  } | null>(null);

  useEffect(() => {
    if (!user || !applicationOwnerId) {
      disabledSseUser.current = null;
      sseCapabilityRef.current = null;
      return;
    }
    if (Capacitor.isNativePlatform() || disabledSseUser.current === applicationOwnerId) return;
    const initStatus = fcmInitStatus;
    if (!initStatus || initStatus === "push_active") return;

    let cancelled = false;
    let reconnectAttempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let idleHandle: number | null = null;
    let delayedConnectTimer: ReturnType<typeof setTimeout> | null = null;
    const abortController = new AbortController();
    const prioritizeRealtime = prioritizeConsentRealtime;

    if (!prioritizeRealtime) {
      setDeliveryMode(
        initStatus === "push_blocked" ? "push_blocked" : "inbox_only",
      );
      return;
    }

    const connect = async () => {
      let connectedAt: number | null = null;
      try {
        const idToken = await user.getIdToken(reconnectAttempt > 0);
        const cachedCapability = sseCapabilityRef.current;
        const capabilityFresh =
          reconnectAttempt === 0 &&
          cachedCapability &&
          cachedCapability.ownerId === applicationOwnerId &&
          Date.now() - cachedCapability.checkedAt < 300_000;
        let sseEnabled: boolean;
        if (capabilityFresh) {
          sseEnabled = cachedCapability.enabled;
        } else {
          const availability = await ApiService.apiFetch(
            `/api/consent/events/${encodeURIComponent(applicationOwnerId)}?capabilities=1`,
            {
              method: "GET",
              headers: { Authorization: `Bearer ${idToken}` },
              signal: abortController.signal,
              cache: "no-store",
            },
          );
          if (!availability.ok) {
            throw new ConsentSseError("consent_delivery_discovery_failed", availability.status);
          }
          const capability = await availability.json() as { enabled?: unknown };
          if (cancelled || abortController.signal.aborted) return;
          if (typeof capability.enabled !== "boolean") {
            throw new ConsentSseError("consent_delivery_discovery_invalid", 502);
          }
          sseEnabled = capability.enabled;
          sseCapabilityRef.current = {
            ownerId: applicationOwnerId,
            enabled: sseEnabled,
            checkedAt: Date.now(),
          };
        }
        if (!sseEnabled) {
          disabledSseUser.current = applicationOwnerId;
          setDeliveryMode(initStatus === "push_blocked" ? "push_blocked" : "inbox_only");
          return;
        }
        const response = await ApiService.apiFetchStream(
          `/api/consent/events/${encodeURIComponent(applicationOwnerId)}`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${idToken}`,
            },
            signal: abortController.signal,
            cache: "no-store",
          },
        );

        if (!response.ok || !response.body) {
          let disabled = false;
          if (response.status === 410) {
            try {
              const body = JSON.parse(await response.text());
              disabled = body?.detail?.error_code === "CONSENT_SSE_DISABLED";
            } catch { /* An expired or unrecognized stream gets bounded recovery. */ }
          }
          const retryAfter = response.status === 503 ? response.headers?.get("retry-after") : null;
          const retryAfterMs = retryAfter && /^\d{1,4}$/.test(retryAfter)
            ? Math.min(Number(retryAfter) * 1000, MAX_SSE_RECONNECT_DELAY_MS) : 0;
          throw new ConsentSseError(`consent_sse_${response.status}`, response.status, disabled, retryAfterMs);
        }

        if (cancelled) return;

        connectedAt = Date.now();

        setDeliveryMode(
          initStatus === "push_blocked"
            ? "push_blocked"
            : "push_failed_fallback_active",
        );

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let remainder = "";

        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          const parsed = parseSSEBlocks(
            decoder.decode(value, { stream: true }),
            remainder,
          );
          remainder = parsed.remainder;

          for (const frame of parsed.events) {
            if (frame.event !== "consent_update") continue;
            try {
              const payload = JSON.parse(frame.data) as Record<string, string>;
              const normalizedAction = String(payload.action || "")
                .trim()
                .toUpperCase();
              const preservesConnectionType =
                payload.type === "connection_request" ||
                payload.type === "connection_request_cancelled" ||
                payload.type === "connection_request_resolved" ||
                payload.type === "connection_removed" ||
                payload.type === "connection_graph_changed";
              const preservesDomainType =
                preservesConnectionType ||
                payload.type === "information_request_updated" ||
                payload.type === "answer_request_changed" ||
                String(payload.type || "").startsWith("location_");
              const type = preservesDomainType
                ? payload.type
                : normalizedAction === "REQUESTED"
                  ? "consent_request"
                  : normalizedAction === "NOTIFICATION_OPENED"
                    ? "consent_opened"
                    : "consent_resolved";
              window.dispatchEvent(
                new CustomEvent(FCM_MESSAGE_EVENT, {
                  detail: {
                    notification: { title: payload.title || "", body: payload.body || "" },
                    data: {
                      ...payload,
                      type,
                    },
                  },
                }),
              );
            } catch (error) {
              console.warn(
                "[NotificationProvider] Failed to parse SSE payload:",
                error,
              );
            }
          }
        }

        if (!cancelled) {
          throw new Error("consent_sse_stream_closed");
        }
      } catch (error) {
        if (cancelled || abortController.signal.aborted) return;
        setDeliveryMode("inbox_only");
        setDeliveryDetail(
          error instanceof ConsentSseError
            ? `consent_sse_${error.status}`
            : "consent_sse_failed",
        );

        // A permanent refusal is an answer, not a blip. Consent SSE is off in
        // production by design (the backend returns 410 with
        // CONSENT_SSE_DISABLED and tells us to use FCM instead), and it will
        // return exactly that to attempt one and attempt ten thousand alike.
        // Reconnecting on a fixed 3s timer turned a settled configuration into
        // an endless request storm: two Cloud Run invocations, one logged
        // backend error and one failed api_request_completed metric every
        // three seconds, per open tab, for as long as the tab stayed open.
        if (
          error instanceof ConsentSseError &&
          (error.disabled || isPermanentSseStatus(error.status))
        ) {
          if (error.disabled) disabledSseUser.current = applicationOwnerId;
          return;
        }

        // Everything else may genuinely be transient, so keep trying -- but
        // back off, and give up rather than retry forever.
        // HTTP 200 alone is not recovery: an immediately closed stream must
        // consume the retry budget. Reset after a full maximum-backoff window
        // of connected time, allowing established streams to recover later.
        if (
          connectedAt !== null &&
          Date.now() - connectedAt >= MAX_SSE_RECONNECT_DELAY_MS
        ) {
          reconnectAttempt = 0;
        }
        reconnectAttempt += 1;
        if (reconnectAttempt > MAX_SSE_RECONNECT_ATTEMPTS) {
          console.warn(
            "[NotificationProvider] Consent SSE gave up after " +
              `${MAX_SSE_RECONNECT_ATTEMPTS} attempts; staying on inbox delivery.`,
          );
          return;
        }
        const delay = Math.max(
          error instanceof ConsentSseError ? error.retryAfterMs : 0,
          Math.min(3000 * 2 ** (reconnectAttempt - 1), MAX_SSE_RECONNECT_DELAY_MS),
        );
        reconnectTimer = globalThis.setTimeout(() => {
          void connect();
        }, delay);
      }
    };

    if (prioritizeRealtime) {
      void connect();
    } else if (
      typeof window !== "undefined" &&
      "requestIdleCallback" in window
    ) {
      const requestIdle = window.requestIdleCallback as (
        callback: IdleRequestCallback,
        options?: IdleRequestOptions,
      ) => number;
      const cancelIdle = window.cancelIdleCallback as (handle: number) => void;
      idleHandle = requestIdle(
        () => {
          void connect();
        },
        { timeout: 5000 },
      );

      return () => {
        cancelled = true;
        abortController.abort();
        if (reconnectTimer) {
          globalThis.clearTimeout(reconnectTimer);
        }
        if (idleHandle !== null) {
          cancelIdle(idleHandle);
        }
      };
    } else {
      delayedConnectTimer = globalThis.setTimeout(() => {
        void connect();
      }, 3000);
    }

    return () => {
      cancelled = true;
      abortController.abort();
      if (reconnectTimer) {
        globalThis.clearTimeout(reconnectTimer);
      }
      if (delayedConnectTimer) {
        globalThis.clearTimeout(delayedConnectTimer);
      }
    };
  }, [fcmInitStatus, prioritizeConsentRealtime, user, applicationOwnerId]);

  useEffect(() => {
    if (!user || !isVaultUnlocked) return;
    if (pathname !== ROUTES.CONSENTS) return;
    if (!consentRouteRequestId && !consentRouteBundleId) return;
    void acknowledgePendingConsent(
      {
        id: consentRouteRequestId,
        bundleId: consentRouteBundleId || undefined,
      },
      "consent_route",
    );
  }, [
    acknowledgePendingConsent,
    consentRouteBundleId,
    consentRouteRequestId,
    isVaultUnlocked,
    pathname,
    user,
    applicationOwnerId,
  ]);

  // A system-notification body tap still lands on Feed, but the consent
  // request identity rides along as non-sensitive query metadata. Waiting for
  // vault unlock here preserves cold-start behavior without persisting the
  // memory-only vault key or sending a reminder acknowledgement too early.
  useEffect(() => {
    if (!user || !isVaultUnlocked || pathname !== ROUTES.ONE_FEED) return;
    if (!notificationRequestId && !notificationBundleId) return;
    const acknowledgementId = `${applicationOwnerId}::${notificationBundleId}::${notificationRequestId}`;
    if (acknowledgedNotificationOpenIdsRef.current.has(acknowledgementId))
      return;

    let cancelled = false;
    let retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
    let retryIndex = 0;
    let canRetry = true;

    const clearRetryTimer = () => {
      if (retryTimer === null) return;
      globalThis.clearTimeout(retryTimer);
      retryTimer = null;
    };

    const scheduleRetry = (attempt: () => void, delayOverride?: number) => {
      if (
        cancelled ||
        !canRetry ||
        acknowledgedNotificationOpenIdsRef.current.has(acknowledgementId)
      ) {
        return;
      }
      clearRetryTimer();
      const delay =
        delayOverride ??
        CONSENT_OPEN_ACK_RETRY_DELAYS_MS[
          Math.min(retryIndex, CONSENT_OPEN_ACK_RETRY_DELAYS_MS.length - 1)
        ];
      if (delayOverride === undefined) retryIndex += 1;
      retryTimer = globalThis.setTimeout(attempt, delay);
    };

    const attemptAcknowledgement = async () => {
      if (
        cancelled ||
        !canRetry ||
        acknowledgedNotificationOpenIdsRef.current.has(acknowledgementId)
      ) {
        return;
      }
      if (notificationOpenAcksInFlightRef.current.has(acknowledgementId)) {
        scheduleRetry(() => void attemptAcknowledgement(), 250);
        return;
      }

      notificationOpenAcksInFlightRef.current.add(acknowledgementId);
      const result = await acknowledgePendingConsent(
        {
          id: notificationRequestId,
          bundleId: notificationBundleId || undefined,
        },
        "deep_link",
      );
      notificationOpenAcksInFlightRef.current.delete(acknowledgementId);

      if (result === "acknowledged") {
        acknowledgedNotificationOpenIdsRef.current.add(acknowledgementId);
        clearRetryTimer();
        return;
      }
      if (cancelled) return;
      if (result === "permanent_failure") {
        canRetry = false;
        clearRetryTimer();
        return;
      }
      scheduleRetry(() => void attemptAcknowledgement());
    };

    const handleOnline = () => {
      if (!canRetry) return;
      retryIndex = 0;
      clearRetryTimer();
      void attemptAcknowledgement();
    };

    window.addEventListener("online", handleOnline);
    void attemptAcknowledgement();
    return () => {
      cancelled = true;
      clearRetryTimer();
      window.removeEventListener("online", handleOnline);
    };
  }, [
    acknowledgePendingConsent,
    isVaultUnlocked,
    notificationBundleId,
    notificationRequestId,
    pathname,
    user,
    applicationOwnerId,
  ]);

  useEffect(() => {
    if (!user || !applicationOwnerId || isVaultUnlocked) return;
    setPendingCount(readQueuedPendingConsents(applicationOwnerId).length);
  }, [isVaultUnlocked, user, applicationOwnerId]);

  // Listen for FCM messages -- extract consent data directly from payload (no HTTP fetch)
  useEffect(() => {
    if (!user || !applicationOwnerId) return;

    const handleConsentStateChanged = (event: Event) => {
      const detail =
        (event as CustomEvent<Record<string, unknown>>).detail || {};
      const action = String(detail.action || "")
        .trim()
        .toLowerCase();
      if (action !== "approve" && action !== "deny" && action !== "cancel")
        return;

      const requestId = String(detail.requestId || "").trim();
      const bundleId = String(detail.bundleId || "").trim();
      const next = markPendingConsentReviewed(
        applicationOwnerId,
        requestId,
        bundleId,
        reviewedIdsRef.current,
      );
      reviewedIdsRef.current = next;
      if (requestId) knownPendingConsentIdsRef.current.delete(requestId);
      if (requestId || bundleId) {
        toast.dismiss(bundleId || requestId);
        if (Capacitor.isNativePlatform()) {
          void clearDeliveredConsentNotifications({
            requestId,
            bundleId,
          });
        }
      }
    };

    window.addEventListener(
      CONSENT_STATE_CHANGED_EVENT,
      handleConsentStateChanged,
    );
    return () =>
      window.removeEventListener(
        CONSENT_STATE_CHANGED_EVENT,
        handleConsentStateChanged,
      );
  }, [user, applicationOwnerId]);

  useEffect(() => {
    const handleFCMMessage = (event: Event) => {
      const customEvent = event as CustomEvent;
      const detail = customEvent.detail || {};

      // FCM web SDK puts data in detail.data, native in detail.notification.data or detail.data
      const data: Record<string, string> =
        detail.data || detail.notification?.data || {};

      const msgType = data.type;

      // The service worker only suppresses its system fallback when this
      // authenticated consumer accepts the message synchronously. A logged-out,
      // auth-loading, or wrong-account tab must leave it unacknowledged. Native
      // One Location delivery has no worker fallback, so retain its existing
      // auth-hydration queue and validate the target uid when that queue drains.
      if (!applicationOwnerId) {
        const canQueueNativeLocation =
          detail.source !== "service_worker" &&
          isOneLocationNotificationType(msgType);
        if (!canQueueNativeLocation) return;
      }
      if (
        applicationOwnerId &&
        data.user_id &&
        String(data.user_id).trim() !== applicationOwnerId
      ) {
        return;
      }

      if (msgType === "scheduled_run_update") {
        const target = scheduledRunNotificationTarget(data);
        const deliveryId = notificationEventDedupKey(msgType, data);
        if (!target || !deliveryId || !applicationOwnerId ||
            data.user_id !== applicationOwnerId || Capacitor.isNativePlatform()) return;
        detail.accepted = true;
        if (ingestedMessageIdsRef.current.has(deliveryId)) return;
        ingestedMessageIdsRef.current.add(deliveryId);
        const transition = String(data.transition || "").trim().toLowerCase();
        const outcome = String(data.outcome || "").trim().toLowerCase();
        const routineToastTitle =
          transition === "review"
            ? "Routine needs approval"
            : outcome === "failed"
              ? "Routine didn't finish"
              : transition === "finished" && outcome === "completed"
                ? "Your routine finished"
                : "Routine update";
        toast.info(routineToastTitle, {
          id: `scheduled-run:${data.occurrence_id}`,
          action: { label: "Open Tasks", onClick: () => router.push(target) },
        });
        return;
      }

      if (msgType === "answer_request_changed") {
        if (
          !applicationOwnerId ||
          !data.user_id ||
          data.user_id !== applicationOwnerId ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            data.request_id || "",
          )
        )
          return;
        detail.accepted = true;
        CacheSyncService.onConsentMutated(applicationOwnerId);
        dispatchConsentStateChanged({
          userId: applicationOwnerId,
          source: "answer_request_changed",
          requestId: `answer_request:${data.request_id}`,
          messageId: data.event_id,
        });
        dispatchFeedStateChanged("arrived");
        return;
      }

      // Closed allowlist for zero-PII open-ended request umbrella notifications
      // (sent with include_user_id=False). Copy stays strictly client-authored.
      const ANSWER_REQUEST_UMBRELLA_TOASTS: Record<string, string | null> = {
        answer_request_received: "New private request received.",
        answer_request_counter_offer: "New counter-offer received.",
        answer_request_offer_accepted: "Your offer was accepted. Ready to share.",
        answer_request_payment_ready: "Answer is priced and ready to review.",
        answer_delivered: "A shared reply is ready to open.",
        answer_request_declined: "Request was declined.",
        answer_request_not_found: "No matching file was found.",
        answer_request_revoked: "Shared access was removed.",
      };
      if (msgType && Object.prototype.hasOwnProperty.call(ANSWER_REQUEST_UMBRELLA_TOASTS, msgType)) {
        const rawReqId = String(data.request_id || data.resource_id || "").trim();
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawReqId)
        ) {
          return;
        }
        detail.accepted = true;
        if (applicationOwnerId) {
          CacheSyncService.onConsentMutated(applicationOwnerId);
        }
        dispatchConsentStateChanged({
          userId: applicationOwnerId || undefined,
          source: msgType,
          requestId: `answer_request:${rawReqId}`,
          messageId: data.event_id,
        });
        dispatchFeedStateChanged("arrived");
        const toastLine = ANSWER_REQUEST_UMBRELLA_TOASTS[msgType];
        if (toastLine && String(data.sync_only || "").toLowerCase() !== "true") {
          toast.info(toastLine, {
            id: `answer-request:${msgType}:${rawReqId}`,
          });
        }
        return;
      }

      // Drive-sharing notifications are an intentionally closed, opaque
      // vocabulary. A new `document_share_*` producer cannot make the client
      // refresh consent state or select a review until it is explicitly
      // allowlisted and carries the exact request UUID.
      const documentShareRequestId = documentShareNotificationRequestId(data);
      if (
        isDocumentShareNotificationCandidate(data) &&
        !documentShareRequestId
      ) {
        return;
      }

      // Validate typed payloads before acknowledging them to the web service
      // worker. An ACK suppresses the OS fallback, so malformed consent data
      // must remain unaccepted instead of disappearing from every surface.
      const parsedConsent =
        msgType === "consent_request" ? consentFromFCMPayload(data) : null;
      if (msgType === "consent_request" && !parsedConsent) return;
      // A reviewed Drive-sharing push stays unacknowledged on purpose: the
      // web worker then shows the normal system notification (with its sound)
      // even while One is open. The Consent Center still refreshes below.
      if (
        ["direct_message", "location_circle_message"].includes(msgType ?? "")
      ) {
        if (
          !applicationOwnerId ||
          (data.recipient_key_id &&
            data.recipient_key_id !== activeNotificationKeyId(applicationOwnerId)) ||
          (data.user_id && data.user_id !== applicationOwnerId)
        )
          return;
      }
      if (applicationOwnerId && !documentShareRequestId)
        detail.accepted = [
          "direct_message",
          "location_circle_message",
        ].includes(msgType ?? "")
          ? chatAlertIsVisible(data)
          : true;

      if (
        ["direct_message_read", "location_circle_chat_read"].includes(
          msgType ?? "",
        ) &&
        applicationOwnerId
      ) {
        const keyId = activeNotificationKeyId(applicationOwnerId);
        if (keyId && data.recipient_key_id === keyId)
          void ChatSystemNotifications.clearRead({
            threadId: String(data.circle_id || data.conversation_id || ""),
            keyId,
            ...(data.chat_sequence
              ? { sequence: Number(data.chat_sequence) }
              : {}),
            ...(data.chat_read_before
              ? { before: Number(data.chat_read_before) }
              : {}),
            ...(data.chat_read_message_id
              ? { messageId: String(data.chat_read_message_id) }
              : {}),
            ...(data.chat_badge_count !== undefined
              ? { badgeCount: Number(data.chat_badge_count) }
              : {}),
            ...(data.chat_badge_version !== undefined
              ? { badgeVersion: Number(data.chat_badge_version) }
              : {}),
          });
        CacheSyncService.onFeedExternalReadChanged(applicationOwnerId);
        if (msgType === "direct_message_read") {
          dispatchFeedStateChanged("action");
          return;
        }
      }

      // Suppress only identifiable replays. A bare grant/request id is the
      // notification's subject, not a delivery identity, and reusing it here
      // would swallow later valid events for that entity.
      const dedupKey = notificationEventDedupKey(msgType, data);
      const smsCreation = msgType === "location_share_created" &&
        isOneLocationSmsEmergencyAlert({ shareKind: data.share_kind, notificationProfile: data.notification_profile });
      if (!smsCreation && dedupKey && ingestedMessageIdsRef.current.has(dedupKey)) return;
      if (dedupKey) ingestedMessageIdsRef.current.add(dedupKey);

      if (msgType === "location_pkm_changed" && applicationOwnerId) {
        const domain = String(data.domain || "").trim();
        if (domain === "location") {
          if (data.operation === "cleared") {
            CacheSyncService.onPkmDomainCleared(applicationOwnerId, domain, {
              eventId: String(data.message_id || "").trim() || undefined,
            });
          } else {
            const parsedVersion = Number(data.data_version);
            CacheSyncService.onPkmDomainStored(applicationOwnerId, domain, {
              eventDataVersion: Number.isFinite(parsedVersion)
                ? parsedVersion
                : undefined,
              metadataTimestamp:
                String(data.updated_at || "").trim() || undefined,
              writeThroughMetadata: false,
              eventId: String(data.message_id || "").trim() || undefined,
            });
          }
        }
        return;
      }

      // Preference changes are silent sync doorbells for the owner's other
      // sessions. They are not Feed activity and carry no preference value;
      // mounted consumers repair from their authenticated resources.
      if (
        (msgType === "location_circle_message" ||
          msgType === "location_circle_chat_read" ||
          msgType === "location_circle_chat_receipts") &&
        applicationOwnerId
      ) {
        const circleId = String(data.circle_id || "").trim();
        const forOwner =
          data.user_id === applicationOwnerId ||
          (typeof data.recipient_key_id === "string" &&
            data.recipient_key_id === activeNotificationKeyId(applicationOwnerId));
        if (forOwner && /^[0-9a-f-]{36}$/i.test(circleId)) {
          dispatchCircleChatChanged(applicationOwnerId, circleId);
          if (msgType === "location_circle_chat_read")
            CacheSyncService.onFeedExternalReadChanged(applicationOwnerId);
          if (msgType !== "location_circle_chat_receipts")
            dispatchFeedStateChanged(
              msgType === "location_circle_chat_read" ? "action" : "arrived",
            );
        }
        return;
      }
      if (
        msgType === "location_circle_photo_updated" &&
        applicationOwnerId &&
        data.user_id === applicationOwnerId
      ) {
        const circleId = String(data.circle_id || "").trim();
        if (/^[0-9a-f-]{36}$/i.test(circleId))
          CacheSyncService.onOneLocationStateMutated(applicationOwnerId, ["circles"], {
            notificationType: msgType,
            circleId,
            eventId: String(data.message_id || "").trim() || undefined,
          });
        return;
      }
      if (msgType === "location_settings_changed" && applicationOwnerId) {
        const setting = String(data.setting || "").trim();
        CacheSyncService.onOneLocationStateMutated(
          applicationOwnerId,
          setting === "map_preferences" ? ["map_preferences"] : ["workspace"],
          {
            notificationType: msgType,
            eventId: String(data.message_id || "").trim() || undefined,
          },
        );
        return;
      }

      if (msgType === "information_request_updated") {
        // A requester-only doorbell, not a new Feed item or grant authority.
        // The matching Chat card rereads current status before local decrypt.
        if (applicationOwnerId && data.user_id === applicationOwnerId && data.bundle_id) {
          CacheSyncService.onConsentMutated(applicationOwnerId);
          dispatchConsentStateChanged({
            source: "information_request_updated",
            bundleId: data.bundle_id,
            requestId: data.request_id,
            action: data.action,
            messageId: data.message_id,
          });
        }
        return;
      }

      if (msgType === "direct_message" && applicationOwnerId) {
        // The push is only a metadata doorbell. The inbox/chat owner performs
        // an authenticated reread, so no message body crosses the FCM boundary.
        // The same committed message now has a recipient-only Feed projection;
        // refresh it without changing the push's visible notification behavior.
        dispatchDirectMessagesUpdated({
          userId: applicationOwnerId,
          conversationId:
            String(data.conversation_id || data.conversationId || "").trim() ||
            null,
          messageId:
            String(data.message_id || data.messageId || "").trim() || null,
          source: "fcm",
        });
        dispatchFeedStateChanged("arrived");
        return;
      }

      // Push is a wake-up signal; Feed remains the only routine in-app
      // presentation surface. This also covers notification families added in
      // the future even when they have no provider-specific branch yet.
      if (String(data.sync_only || "").toLowerCase() !== "true") {
        dispatchFeedStateChanged("action");
      }

      if (documentShareRequestId) {
        // Do not render push copy or invoke a sharing action. The canonical
        // Consent Center and its owner/Vault checks fetch the current review
        // after a person has opened the fixed local route.
        if (applicationOwnerId) {
          CacheSyncService.onConsentMutated(applicationOwnerId);
        }
        dispatchConsentStateChanged({
          source: "fcm_document_share",
          // A Drive question opens its own card; a share opens the request.
          requestId:
            documentShareNotificationSelection(data) ??
            `document_share_request:${documentShareRequestId}`,
          reconcile: true,
        });
        return;
      }

      if (isOneLocationNotificationType(msgType)) {
        const notification = detail.notification || detail;
        const locationData = {
          ...data,
          notification_title: String(notification.title || "").trim(),
          notification_body: String(notification.body || "").trim(),
        };
        const isEmergencySms = isOneLocationSmsEmergencyAlert({
          shareKind: data.share_kind,
          notificationProfile: data.notification_profile,
        });
        const shouldPresent =
          isEmergencySms &&
          (isNativePlatform ||
            (typeof document !== "undefined" &&
              document.visibilityState === "visible"));
        if (!applicationOwnerId) {
          queuedOneLocationNotificationsRef.current = [
            ...queuedOneLocationNotificationsRef.current.filter(
              (notification) =>
                !dedupKey ||
                notificationEventDedupKey(
                  notification.data.type,
                  notification.data,
                ) !== dedupKey,
            ),
            { data: locationData, present: shouldPresent },
          ].slice(-50);
          return;
        }
        const sounded = showOneLocationWorkflowNotification(locationData, {
          present: shouldPresent,
          source: "live",
        });
        // Unsounded alerts keep the OS fallback eligible after a display
        // failure. The worker owns successful system-presentation deduplication.
        if (!isNativePlatform && (sounded === false || (smsCreation && !shouldPresent))) {
          detail.accepted = false;
        }
        return;
      }

      if (msgType === "consent_request") {
        const consent = parsedConsent!;
        const isNewPendingRequest = !knownPendingConsentIdsRef.current.has(
          consent.id,
        );
        knownPendingConsentIdsRef.current.add(consent.id);

        // A remote request changes the canonical Consent Center even while its
        // page is open. Invalidate the shared cache and let the page perform
        // one retained-data background refresh; do not wait for a navigation.
        if (applicationOwnerId) {
          CacheSyncService.onConsentMutated(applicationOwnerId);
        }

        if (!isVaultUnlocked) {
          if (applicationOwnerId) {
            const queued = queuePendingConsent(applicationOwnerId, consent);
            setPendingCount(Math.max(queued.length, 1));
            dispatchConsentStateChanged({
              source: "fcm_queued",
              requestId: consent.id,
              reconcile: true,
            });
          } else {
            setPendingCount((prev) => prev + 1);
            dispatchConsentStateChanged({ source: "fcm_queued" });
          }
          return;
        }

        if (isNewPendingRequest) {
          setPendingCount((prev) => Math.max(prev, 0) + 1);
        }
        const activePath = String(pathnameRef.current || "").trim().toLowerCase();
        const showChatShortcut =
          isNewPendingRequest &&
          activePath !== ROUTES.HOME &&
          !isConsentWorkspaceRoute(activePath) &&
          activePath !== ROUTES.ONE_FEED;
        if (showChatShortcut) {
          const meta = consent.metadata ?? {};
          const rawBundleCoins = Number(
            meta.bundle_price_coins ?? data.bundle_price_coins ?? 0,
          );
          const rawRequestCoins = Number(
            meta.request_price_coins ?? data.request_price_coins ?? 0,
          );
          const priceCoins =
            Number.isFinite(rawBundleCoins) && rawBundleCoins > 0
              ? Math.round(rawBundleCoins)
              : Number.isFinite(rawRequestCoins) && rawRequestCoins > 0
                ? Math.round(rawRequestCoins)
                : 0;
          setChatShortcutBanner({
            requestId: consent.id,
            bundleId: consent.bundleId ?? null,
            requesterLabel:
              String(consent.developer || data.requester_label || "Someone").trim() || "Someone",
            scopeLabel: consentInformationLabel({
              scope: consent.scope,
              label: consent.scopeDescription || data.scope_description || data.human_label,
            }),
            ...(priceCoins > 0 ? { priceCoins } : {}),
          });
        }
        dispatchConsentStateChanged({
          source: "fcm_live",
          requestId: consent.id,
          reconcile: true,
        });
      } else if (msgType === "consent_opened") {
        const requestId = data.request_id;
        const bundleId =
          typeof data.bundle_id === "string" ? data.bundle_id : undefined;
        const toastKey = bundleId || requestId;
        if (applicationOwnerId) {
          const next = markPendingConsentReviewed(
            applicationOwnerId,
            requestId,
            bundleId,
            reviewedIdsRef.current,
          );
          for (const key of next) {
            reviewedIdsRef.current.add(key);
          }
          removeQueuedPendingConsent(applicationOwnerId, requestId, bundleId);
        }
        if (toastKey) {
          toast.dismiss(toastKey);
        }
        setChatShortcutBanner((current) =>
          current &&
          (current.requestId === requestId ||
            (bundleId && current.bundleId === bundleId))
            ? null
            : current,
        );
        if (isNativePlatform) {
          void clearDeliveredConsentNotifications({
            requestId,
            bundleId,
          });
        }
        dispatchConsentStateChanged({
          source: "fcm_opened",
          requestId,
          bundleId,
        });
      } else if (msgType === "consent_resolved") {
        // A consent was resolved (approved/denied/revoked) -- dismiss any matching toast
        const requestId = data.request_id;
        if (requestId) knownPendingConsentIdsRef.current.delete(requestId);
        const toastKey = data.bundle_id || requestId;
        if (applicationOwnerId) {
          CacheSyncService.onConsentMutated(applicationOwnerId);
          reviewedIdsRef.current = markPendingConsentReviewed(
            applicationOwnerId,
            requestId,
            data.bundle_id,
            reviewedIdsRef.current,
          );
        }
        if (toastKey) {
          toast.dismiss(toastKey);
          setPendingCount((prev) => Math.max(0, prev - 1));
        }
        setChatShortcutBanner((current) =>
          current &&
          (current.requestId === requestId ||
            (data.bundle_id && current.bundleId === data.bundle_id))
            ? null
            : current,
        );
        if (applicationOwnerId) {
          const queued = removeQueuedPendingConsent(
            applicationOwnerId,
            requestId,
            data.bundle_id,
          );
          setPendingCount((prev) =>
            Math.max(queued.length, Math.max(0, prev - 1)),
          );
        }
        if (isNativePlatform) {
          void clearDeliveredConsentNotifications({
            requestId,
            bundleId: data.bundle_id,
          });
        }
        dispatchConsentStateChanged({
          source: "fcm_resolved",
          requestId,
          reconcile: true,
        });
      } else if (msgType === "connection_request") {
        // Connection requests follow the same Feed-first foreground policy as
        // every other routine notification. Invalidate the owning data so both
        // Feed and the Consent Center can expose the actionable request.
        if (applicationOwnerId) {
          CacheSyncService.onConsentMutated(applicationOwnerId);
        }
        dispatchConsentStateChanged({
          source: "fcm_connection_request",
          reconcile: true,
        });
      } else if (msgType === "connection_request_cancelled") {
        // The requester withdrew before the addressee acted on it. Without
        // this the pending request just sat in their list until the next
        // reconcile, indistinguishable from one still awaiting a reply.
        if (applicationOwnerId) {
          CacheSyncService.onConsentMutated(applicationOwnerId);
        }
        dispatchConsentStateChanged({
          source: "fcm_connection_request_cancelled",
          reconcile: true,
        });
      } else if (msgType === "connection_request_resolved") {
        // The requester learning their own request was accepted/declined --
        // previously not pushed at all (accept/reject sent no notification),
        // so this only ever surfaced via the Feed's 45s foreground poll or the
        // next app open. Same shape as the sibling branch above: invalidate
        // and let Connect/Consent Center pick it up on their own refresh.
        if (applicationOwnerId) {
          // The resolution may have formed a real connection. Invalidate and
          // announce the graph, not only Consent Center, so Location recipient
          // pickers reconcile while they are already open.
          CacheSyncService.onConnectionGraphMutated(applicationOwnerId);
        }
        dispatchConsentStateChanged({
          source: "fcm_connection_request_resolved",
          reconcile: true,
        });
      } else if (msgType === "connection_removed") {
        // Disconnect changes every connection-backed projection. This branch
        // also runs on the actor's other devices because the backend emits a
        // silent data push to both sides after the transaction commits.
        if (applicationOwnerId) {
          CacheSyncService.onConnectionGraphMutated(applicationOwnerId);
        }
        dispatchConsentStateChanged({
          source: "fcm_connection_removed",
          action: "connection_removed",
          reconcile: true,
          connectionId: String(data.connection_id || "").trim() || undefined,
        });
      } else if (msgType === "connection_graph_changed") {
        // Silent post-commit wake-up for contact sync, invite-link linking and
        // the accepting person's other devices. Never surface an alert here.
        if (applicationOwnerId) {
          CacheSyncService.onConnectionGraphMutated(applicationOwnerId);
        }
      }
    };

    window.addEventListener(FCM_MESSAGE_EVENT, handleFCMMessage);
    return () =>
      window.removeEventListener(FCM_MESSAGE_EVENT, handleFCMMessage);
  }, [
    isNativePlatform,
    isVaultUnlocked,
    showOneLocationWorkflowNotification,
    applicationOwnerId,
    router,
  ]);

  useEmergencySmsDeliveryRecovery({
    userId: isVaultUnlocked ? applicationOwnerId ?? undefined : undefined,
    isNativePlatform,
    getVaultOwnerToken,
    present: (alert) => {
      if (!isVaultUnlocked || !applicationOwnerId || alert.user_id !== applicationOwnerId ||
          !alert.grant_id || smsPresentationRef.current.has(alert.grant_id) ||
          hasSeenOneLocationNotification(applicationOwnerId, `sms-presented:${alert.grant_id}`)) return;
      showOneLocationWorkflowNotification(alert, { present: true, source: "live" });
    },
  });

  const reconcileOneLocationNotifications = useCallback(async () => {
    if (!applicationOwnerId || !isVaultUnlocked || !fcmInitStatus) return;
    if (oneLocationReconcilePromiseRef.current) {
      return oneLocationReconcilePromiseRef.current;
    }

    const request = (async () => {
      const vaultOwnerToken = getVaultOwnerToken();
      if (!vaultOwnerToken) return;
      const state = await OneLocationStateResource.load(applicationOwnerId, () =>
        OneLocationService.getState(vaultOwnerToken),
      );
      // Feed may omit an ended grant when this owner has another live share.
      // Alarm suppression is per grant, so retain every authoritative ending
      // before the Feed projection filters those historical rows.
      for (const grant of state.receivedGrants ?? []) {
        if (grant.status === "revoked" || grant.status === "expired") {
          rememberSmsPresentation(smsPresentationRef.current, grant.id, "ended");
          markOneLocationNotificationSeen(applicationOwnerId, `share-ended:${grant.id}`);
        }
      }
      // Location owns a single memory-only server-state resource. Publishing
      // reconciliation results here lets the Location route update instantly
      // from the same push/resume read instead of issuing a second foreground
      // request and briefly falling back to a loader.
      // Reconciliation is a state-repair path, never a presentation source.
      // Historical rows must not become new popup notifications after a fresh
      // install, storage reset, resume, or visibility change.
      const payloads = buildOneLocationNotificationPayloads(state, applicationOwnerId, {
        isGrantUnwatched: (grantId) =>
          isOneLocationGrantUnwatched(applicationOwnerId, grantId),
      });
      for (const payload of payloads) {
        showOneLocationWorkflowNotification(payload, {
          present: false,
          source: "reconcile",
        });
      }
      dispatchFeedStateChanged("action");
    })()
      .catch((error) => {
        const now = Date.now();
        if (now - lastOneLocationReconcileWarningRef.current >= 60_000) {
          lastOneLocationReconcileWarningRef.current = now;
          console.warn(
            "[NotificationProvider] One Location catch-up failed:",
            error,
          );
        }
      })
      .finally(() => {
        if (oneLocationReconcilePromiseRef.current === request) {
          oneLocationReconcilePromiseRef.current = null;
        }
      });

    oneLocationReconcilePromiseRef.current = request;
    return request;
  }, [
    fcmInitStatus,
    getVaultOwnerToken,
    isVaultUnlocked,
    showOneLocationWorkflowNotification,
    applicationOwnerId,
  ]);

  useEffect(() => {
    // A full Location-state read is a Location-workspace repair operation, not
    // a global notification bootstrap. FCM continues to update Feed state on
    // every route; this fallback reconciliation waits until the owner opens
    // the workspace that consumes the state.
    if (
      !applicationOwnerId ||
      !isVaultUnlocked ||
      !fcmInitStatus ||
      !isOneLocationWorkspaceRoute(pathname)
    ) {
      return;
    }

    const reconcileWhenVisible = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState !== "visible"
      )
        return;
      markPeriodicTaskRan("consent:location-reconcile");
      void reconcileOneLocationNotifications();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") reconcileWhenVisible();
    };

    reconcileWhenVisible();
    window.addEventListener("focus", reconcileWhenVisible);
    window.addEventListener("online", reconcileWhenVisible);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const removeLifecycleListener =
      appInteractionCoordinator.subscribeLifecycle(() => {
        if (
          appInteractionCoordinator.getLifecycleSnapshot().state === "active"
        ) {
          reconcileWhenVisible();
        }
      });

    // On the shared idle clock: one wake with every other poll, after a
    // frame, never while hidden (lib/perf/idle-scheduler.ts).
    const intervalMs = deliveryMode === "push_active" ? 5 * 60_000 : 30_000;
    const unregister = registerPeriodicTask({
      id: "consent:location-reconcile",
      intervalMs,
      run: () => {
        void reconcileOneLocationNotifications();
      },
    });

    return () => {
      window.removeEventListener("focus", reconcileWhenVisible);
      window.removeEventListener("online", reconcileWhenVisible);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      unregister();
      removeLifecycleListener();
    };
  }, [
    deliveryMode,
    fcmInitStatus,
    isVaultUnlocked,
    pathname,
    reconcileOneLocationNotifications,
    applicationOwnerId,
  ]);

  // One-time state catch-up on vault unlock. Pending items stay in Feed and the
  // Consent Center; historical hydration never replays popup UI.
  useEffect(() => {
    if (!isVaultUnlocked) return;

    const uid = applicationOwnerId;
    if (!uid) return;

    let cancelled = false;

    const queuedPending = readQueuedPendingConsents(uid);
    // Do not erase a push that arrived between mount and this hydration
    // effect. The authoritative fetch below replaces the set once it returns;
    // until then, merge session/cache evidence with live ingress.
    const knownPendingIds = new Set(knownPendingConsentIdsRef.current);
    for (const consent of queuedPending) {
      if (consent.id) knownPendingIds.add(consent.id);
    }
    knownPendingConsentIdsRef.current = knownPendingIds;
    if (!cancelled && queuedPending.length > 0) {
      setPendingCount((prev) => Math.max(prev, queuedPending.length));
      dispatchConsentStateChanged({ source: "queued_pending" });
    }

    const cachedPending = CacheService.getInstance().peek<PendingConsent[]>(
      CACHE_KEYS.PENDING_CONSENTS(uid),
    );
    const hasCachedPending =
      Array.isArray(cachedPending?.data) && cachedPending.data.length > 0;
    if (!cancelled && Array.isArray(cachedPending?.data)) {
      for (const consent of cachedPending.data) {
        if (consent.id) knownPendingIds.add(consent.id);
      }
      knownPendingConsentIdsRef.current = knownPendingIds;
      setPendingCount(knownPendingIds.size);
      dispatchConsentStateChanged({ source: "cached_pending" });
    }

    const runFetch = async () => {
      try {
        const vaultOwnerToken = getVaultOwnerToken();
        if (!vaultOwnerToken) return;
        const pending = await loadPendingConsentsOnce(uid, vaultOwnerToken, {
          forceRefresh: true,
        });
        if (cancelled) return;
        clearQueuedPendingConsents(uid);
        knownPendingConsentIdsRef.current = new Set(
          pending.map((consent) => consent.id).filter(Boolean),
        );
        setPendingCount(pending.length);
        dispatchConsentStateChanged({ source: "hydrated_pending" });
        dispatchFeedStateChanged("action");
      } catch (err) {
        if (cancelled) return;
        if (isTransientFetchFailure(err)) {
          console.warn("[NotificationProvider] Initial fetch error:", err);
        } else {
          console.error("[NotificationProvider] Initial fetch error:", err);
        }
        if (queuedPending.length > 0) {
          clearQueuedPendingConsents(uid);
        }
      }
    };

    const prioritizeFetch =
      queuedPending.length > 0 || shouldPrioritizeConsentHydration(pathname);
    const shouldFetchInBackground =
      !isConsentWorkspaceRoute(pathname) &&
      (prioritizeFetch || hasCachedPending);

    if (prioritizeFetch && shouldFetchInBackground) {
      void runFetch();
      return () => {
        cancelled = true;
      };
    }

    if (!shouldFetchInBackground) {
      return () => {
        cancelled = true;
      };
    }

    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      const requestIdle = window.requestIdleCallback as (
        callback: IdleRequestCallback,
        options?: IdleRequestOptions,
      ) => number;
      const cancelIdle = window.cancelIdleCallback as (handle: number) => void;
      const handle = requestIdle(
        () => {
          void runFetch();
        },
        { timeout: 4000 },
      );

      return () => {
        cancelled = true;
        cancelIdle(handle);
      };
    }

    const timeoutId = globalThis.setTimeout(() => {
      void runFetch();
    }, 2000);

    return () => {
      cancelled = true;
      globalThis.clearTimeout(timeoutId);
    };
  }, [getVaultOwnerToken, isVaultUnlocked, pathname, applicationOwnerId]);

  // Push is authoritative when it is available. If a browser/device cannot
  // keep that channel, reconcile only while visible at a deliberately bounded
  // cadence. This writes the same memory cache the consent surfaces already
  // render from, so a missed push repairs state without a blocking route load.
  const reconcilePendingConsents = useCallback(async () => {
    if (!applicationOwnerId || !isVaultUnlocked) return;
    if (consentReconcilePromiseRef.current) {
      return consentReconcilePromiseRef.current;
    }
    const request = (async () => {
      const vaultOwnerToken = getVaultOwnerToken();
      if (!vaultOwnerToken) return;
      const pending = await loadPendingConsentsOnce(applicationOwnerId, vaultOwnerToken, {
        forceRefresh: true,
      });
      knownPendingConsentIdsRef.current = new Set(
        pending.map((consent) => consent.id).filter(Boolean),
      );
      setPendingCount(pending.length);
      dispatchConsentStateChanged({ source: "fallback_reconciled" });
    })()
      .catch((error) => {
        if (!isTransientFetchFailure(error)) {
          console.warn(
            "[NotificationProvider] Consent fallback reconciliation failed:",
            error,
          );
        }
      })
      .finally(() => {
        if (consentReconcilePromiseRef.current === request) {
          consentReconcilePromiseRef.current = null;
        }
      });
    consentReconcilePromiseRef.current = request;
    return request;
  }, [getVaultOwnerToken, isVaultUnlocked, applicationOwnerId]);

  useEffect(() => {
    if (!applicationOwnerId || !isVaultUnlocked || deliveryMode === "push_active") {
      return;
    }
    const reconcileWhenVisible = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState !== "visible"
      ) {
        return;
      }
      markPeriodicTaskRan("consent:pending-reconcile");
      void reconcilePendingConsents();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") reconcileWhenVisible();
    };
    window.addEventListener("focus", reconcileWhenVisible);
    window.addEventListener("online", reconcileWhenVisible);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const unregister = registerPeriodicTask({
      id: "consent:pending-reconcile",
      intervalMs: 5 * 60_000,
      run: () => {
        void reconcilePendingConsents();
      },
    });
    return () => {
      window.removeEventListener("focus", reconcileWhenVisible);
      window.removeEventListener("online", reconcileWhenVisible);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unregister();
    };
  }, [deliveryMode, isVaultUnlocked, reconcilePendingConsents, applicationOwnerId]);

  useEffect(() => {
    const normalized = String(pathname || "").trim().toLowerCase();
    if (
      !isVaultUnlocked ||
      normalized === ROUTES.HOME ||
      isConsentWorkspaceRoute(normalized) ||
      normalized === ROUTES.ONE_FEED
    ) {
      setChatShortcutBanner(null);
    }
  }, [isVaultUnlocked, pathname]);

  // The whole app is under this provider. A new object per render would redraw
  // every reader, the closed Profile pane included, on each tab switch.
  const notificationState = useMemo(
    () => ({
      deliveryMode,
      deliveryDetail,
      pendingCount,
      retryPushRegistration,
      isRetryingPushRegistration,
    }),
    [deliveryMode, deliveryDetail, pendingCount, retryPushRegistration, isRetryingPushRegistration],
  );

  return (
    <ConsentNotificationStateContext.Provider value={notificationState}>
      <IncomingConsentChatBanner
        item={chatShortcutBanner}
        onReview={(banner) => {
          setChatShortcutBanner(null);
          const from =
            pathname && !isConsentWorkspaceRoute(pathname)
              ? pathname
              : undefined;
          router.push(
            buildConsentRequestSheetHref({
              requestId: banner.requestId,
              bundleId: banner.bundleId,
              from,
            }),
          );
        }}
        onDismiss={() => setChatShortcutBanner(null)}
      />
      {children}
    </ConsentNotificationStateContext.Provider>
  );
}

// ============================================================================
// Pending Count Hook (pure push -- no polling)
// ============================================================================

/**
 * Returns the number of pending consent requests.
 * Count is maintained via FCM push events and the one-time initial fetch.
 * NO interval-based polling.
 */
export function usePendingConsentCount() {
  const context = useContext(ConsentNotificationStateContext);
  return context.pendingCount;
}

export function useConsentNotificationState() {
  return useContext(ConsentNotificationStateContext);
}
