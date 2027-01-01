import { snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { clearCurrentNotificationDevice, notificationDeviceId } from "@/lib/notifications/preview-keys";
/** Unified registration and foreground/background delivery for web and native. */

import { Capacitor } from "@capacitor/core";
import { circleChatNotificationTarget } from "@/lib/circle-chat/routes";
import { calendarFollowupNotificationTapTarget } from "@/lib/calendar/calendar-followup-notification";
import { ApiService } from "@/lib/services/api-service";
import { ROUTES } from "@/lib/navigation/routes";
import { scheduledRunNotificationTarget } from "@/lib/navigation/scheduled-run-link";
import { isDurableAgentConversationId } from "@/lib/agent/agent-chat-turn-watch";
import { feedAttentionTapTarget } from "@/lib/agent/feed-attention";
import {
  buildConsentCenterHref,
  resolveConsentNavigationTarget,
} from "@/lib/consent/consent-sheet-route";
import {
  documentRequestSetupHref,
  isDocumentRequestSetupStep,
  type DocumentRequestSetupStep,
} from "@/lib/consent/document-request-setup";
import {
  documentShareNotificationCopy,
  documentShareNotificationRequestId,
  documentShareNotificationSelection,
  isDocumentShareNotificationCandidate,
  isDocumentShareNotificationType,
} from "@/lib/consent/document-share-consent";
import {
  assignWindowLocation,
  requestInternalAppNavigation,
} from "@/lib/utils/browser-navigation";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import {
  buildOneLocationWorkflowHref,
  isOneLocationSmsEmergencyAlert,
  resolveOneLocationNotificationHref,
} from "@/lib/one-location/notifications";
import { desktopNotifications } from "@/lib/desktop/notifications";
import { smsAlarmAcknowledgements } from "@/lib/notifications/sms-alarm-acknowledgements";

// The app bridge resolves only after native Firebase has removed its cached
// token. A subsequent account must wait before retrieving that installation's token.
let nativeTokenDeletion: Promise<void> = Promise.resolve();
async function nativeTokenAfterDeletion(messaging: { getToken(): Promise<{ token: string }> }) {
  await nativeTokenDeletion;
  return messaging.getToken();
}

export const FCM_MESSAGE_EVENT = "fcm-message";
const CONSENT_NOTIFICATION_ACTION_REVIEW = "CONSENT_REVIEW";
const CONSENT_NOTIFICATION_ACTION_APPROVE = "CONSENT_APPROVE";
const CONSENT_NOTIFICATION_ACTION_DENY = "CONSENT_DENY";
const ONE_LOCATION_SMS_OPEN_ACTION = "ONE_LOCATION_SMS_OPEN";
const IOS_DEFAULT_NOTIFICATION_ACTION =
  "com.apple.UNNotificationDefaultActionIdentifier";

/**
 * Generic fallback copy. Reviewed types use documentShareNotificationCopy;
 * never render a file name, recipient, request purpose, or provider copy.
 */
export const DOCUMENT_SHARE_NOTIFICATION_COPY = {
  title: "Someone asked for a file",
  body: "Tap to review the request and choose what to share.",
} as const;

function normalizedDocumentShareType(
  data: Record<string, unknown> | undefined,
): string {
  return typeof data?.type === "string" ? data.type.trim().toLowerCase() : "";
}

/**
 * The owner's unmet setup step on a document request push. Only this closed
 * value, on this one type with an exact request UUID, can choose a setup
 * screen; any other value is dropped and the tap keeps the review route.
 */
function documentShareNotificationSetup(
  data: Record<string, unknown> | undefined,
): DocumentRequestSetupStep | null {
  if (normalizedDocumentShareType(data) !== "document_share_request") return null;
  if (!documentShareNotificationRequestId(data)) return null;
  const setup = data?.setup;
  return isDocumentRequestSetupStep(setup) ? setup : null;
}

/**
 * A Drive-sharing transport payload is deliberately reduced before it crosses
 * the FCM boundary. The route is derived from the reviewed UUID alone; all
 * provider URLs and content fields are discarded.
 */
function sanitizeDocumentShareNotificationData(
  data: Record<string, unknown> | undefined,
): Record<string, string> | null {
  // Even an unknown `document_share_*` payload must not reach logs or UI
  // unchanged. It remains unacknowledged by the Consent provider below, but
  // the transport boundary still reduces it to the non-sensitive type.
  if (!isDocumentShareNotificationCandidate(data)) return null;

  const safe: Record<string, string> = {
    type: normalizedDocumentShareType(data),
  };
  if (!isDocumentShareNotificationType(data)) return safe;
  const requestId = documentShareNotificationRequestId(data);
  if (requestId) safe.request_id = requestId;
  const setup = documentShareNotificationSetup(data);
  if (setup) safe.setup = setup;

  // Retain only the addressed identity for the existing signed-in-user fence.
  // It is never rendered, logged here, or used to construct a URL.
  const userId = typeof data?.user_id === "string" ? data.user_id.trim() : "";
  if (userId && userId.length <= 128) safe.user_id = userId;
  return safe;
}

function sanitizeDocumentShareNotificationDetail<T>(detail: T): T {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    return detail;
  }
  const record = detail as Record<string, unknown>;
  const data =
    record.data &&
    typeof record.data === "object" &&
    !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : record.notification &&
          typeof record.notification === "object" &&
          !Array.isArray(record.notification) &&
          (record.notification as Record<string, unknown>).data &&
          typeof (record.notification as Record<string, unknown>).data ===
            "object" &&
          !Array.isArray((record.notification as Record<string, unknown>).data)
        ? ((record.notification as Record<string, unknown>).data as Record<
            string,
            unknown
          >)
        : undefined;
  const safeData = sanitizeDocumentShareNotificationData(data);
  if (!safeData) return detail;

  const notification =
    record.notification &&
    typeof record.notification === "object" &&
    !Array.isArray(record.notification)
      ? {
          ...(record.notification as Record<string, unknown>),
          data: safeData,
          ...documentShareNotificationCopy(safeData),
        }
      : record.notification;
  return {
    ...record,
    data: safeData,
    ...(notification ? { notification } : {}),
  } as T;
}

/**
 * Builds the only Drive-sharing click target. This intentionally does not
 * inspect request_url, deep_link, url, file names, or any provider payload.
 * Keep aligned with notificationTapTarget in public/firebase-messaging-sw.js.
 */
export function documentShareNotificationTapTarget(
  data: Record<string, unknown> | undefined,
): string | null {
  const type = normalizedDocumentShareType(data);
  if ((type === "document_share_payment_ready" || type === "document_share_payment_confirmed" ||
      type === "document_share_payment_refunded") &&
      documentShareNotificationRequestId(data)) return ROUTES.ONE_FEED;
  // An owner who must set something up first goes straight to that screen.
  const setup = documentShareNotificationSetup(data);
  if (setup) return documentRequestSetupHref(setup);
  const selection = documentShareNotificationSelection(data);
  if (!selection) return null;
  return buildConsentCenterHref("pending", { requestId: selection });
}

function incomingLocationShareTarget(
  data: Record<string, unknown> | undefined,
): string | null {
  const type = String(data?.type || "")
    .trim()
    .toLowerCase();
  // These alerts are sent only to the person receiving location access.
  // Open the list using current authorization, not stale grant/request intent.
  // Keep this allowlist aligned with notificationTapTarget in the web worker.
  if (
    type === "location_share_created" ||
    type === "location_access_approved"
  ) {
    return buildOneLocationWorkflowHref({ section: "shared" });
  }
  return null;
}

/**
 * "One replied" is a bare wake-up: type plus an opaque conversation id. The
 * tap opens that conversation at `/`; the chat loads it only after unlock and
 * only if it is in the owner's own history. `deep_link` is never trusted.
 * The server sends this type to native devices only, so the web worker's
 * `notificationTapTarget` deliberately has no case for it.
 */
export function oneReplyNotificationTapTarget(
  data: Record<string, unknown> | undefined,
): string | null {
  const type = String(data?.type || "")
    .trim()
    .toLowerCase();
  if (type !== "one_reply") return null;
  const conversationId = String(data?.conversation_id || "").trim();
  if (!isDurableAgentConversationId(conversationId)) return ROUTES.HOME;
  return `${ROUTES.HOME}?${new URLSearchParams({ conversation: conversationId }).toString()}`;
}

const INFORMATION_REQUEST_BUNDLE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "Your information request has an answer" is a bare wake-up for the person
 * who asked. It carries the request bundle id only; the app finds the
 * conversation that asked in the person's own sealed history after unlock and
 * continues it there. `deep_link` is never trusted.
 */
export function informationRequestAnswerTapTarget(
  data: Record<string, unknown> | undefined,
): string | null {
  const type = String(data?.type || "")
    .trim()
    .toLowerCase();
  if (type !== "information_request_updated") return null;
  const bundleId = String(data?.bundle_id || "").trim();
  if (!INFORMATION_REQUEST_BUNDLE_ID.test(bundleId)) return ROUTES.HOME;
  return `${ROUTES.HOME}?${new URLSearchParams({ informationRequest: bundleId }).toString()}`;
}

/** A direct-message push carries opaque ids only; the authenticated inbox reloads the body. */
export function directMessageNotificationTapTarget(
  data: Record<string, unknown> | undefined,
): string | null {
  const type = String(data?.type || "").trim().toLowerCase();
  if (type !== "direct_message") return null;
  const routeToken = String(data?.route_token || "");
  if (routeToken.startsWith("dm1.")) return `/one/messages?token=${encodeURIComponent(routeToken)}`;
  return ROUTES.ONE_MESSAGES;
}

const VALID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_OPAQUE_ITEM_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function safeOpaqueItemId(value: unknown): string | null {
  const cleaned = String(value || "").trim();
  if (!cleaned || cleaned.includes("..") || !SAFE_OPAQUE_ITEM_ID_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

const PROACTIVE_SUBAGENT_ROUTES: Record<string, string> = {
  one: ROUTES.HOME,
  connect: "/one/connect?tab=circles",
  mail: "/one/email",
  calendar: "/one/calendar",
  finance: "/one/finance",
  location: "/one/location",
  files: "/one/files",
  memory: "/one/pkm",
  wallet: "/one/wallet",
  consent: "/one/consent",
  career: "/one/career",
  scheduled: "/one/tasks",
  referrals: "/one/referrals",
};

/** Strictly allowlisted 1-tap subagent & proactive brief routing (never trusts arbitrary URLs). */
export function omnichannelSubagentTapTarget(
  data: Record<string, unknown> | undefined,
): string | null {
  const type = String(data?.type || "").trim().toLowerCase();
  if (!type) return null;
  if (type === "habit.morning_brief") return "/?brief=morning";
  if (type === "winback.7d") return "/?brief=weekly_return";
  if (type === "calendar.meeting_prep_15m") return "/one/calendar";
  if (type === "location.checkin_expired") return "/one/location?action=ratings";
  if (type === "wallet_card_request" || type === "wallet_card_shared" || type === "wallet_card_revoked") {
    const reqId = safeOpaqueItemId(data?.request_id);
    return reqId ? `/one/wallet?requestId=${encodeURIComponent(reqId)}` : "/one/wallet";
  }
  if (type === "kai_analysis_completed" || type === "portfolio_import_ready") {
    return "/one/finance";
  }
  if (type === "world_model_ready") {
    const draftId = safeOpaqueItemId(data?.draft_id);
    return draftId
      ? `/one/profile/world-model?draft_id=${encodeURIComponent(draftId)}`
      : "/one/profile/world-model";
  }
  if (type === "advisor_review_updated") {
    const reviewId = safeOpaqueItemId(data?.advisor_review_id);
    return reviewId
      ? `/one/connect?advisorReviewId=${encodeURIComponent(reviewId)}`
      : "/one/connect";
  }
  if (type === "answer_request_payment_ready") {
    const reqId = safeOpaqueItemId(data?.request_id);
    return reqId
      ? `${ROUTES.ONE_FEED}?answerPaymentRequestId=${encodeURIComponent(reqId)}`
      : ROUTES.ONE_FEED;
  }
  if (type === "answer_delivered") {
    const reqId = safeOpaqueItemId(data?.request_id);
    return reqId
      ? `${ROUTES.ONE_FEED}?answerRequestId=${encodeURIComponent(reqId)}`
      : ROUTES.ONE_FEED;
  }
  if (type === "career_resume_ready") return "/one/career";
  if (type === "referral_joined" || type === "referral_milestone_reached") return "/one/referrals";
  if (
    type === "personal_agent_ready" ||
    type === "personal_agent_updated" ||
    type === "personal_agent_failed"
  ) {
    return ROUTES.HOME;
  }
  if (type === "location_access_request") {
    const reqId = String(data?.request_id || "").trim();
    return VALID_UUID_RE.test(reqId)
      ? `/one/location?section=approvals&requestId=${encodeURIComponent(reqId)}`
      : null;
  }
  if (
    type === "location_circle_code_joined" ||
    type === "location_circle_member_invite_accepted" ||
    type === "location_circle_member_added"
  ) {
    const circleId = String(data?.circle_id || "").trim();
    return VALID_UUID_RE.test(circleId)
      ? `/one/location?view=people&action=circle-detail&circleId=${encodeURIComponent(circleId)}`
      : "/one/location?view=people";
  }
  if (type.startsWith("habit.") || type.startsWith("winback.") || type.startsWith("checkpoint.")) {
    const subagent = String(data?.subagent_key || "").trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(PROACTIVE_SUBAGENT_ROUTES, subagent)
      ? (PROACTIVE_SUBAGENT_ROUTES[subagent] ?? ROUTES.HOME)
      : ROUTES.HOME;
  }
  return null;
}

function reportNotificationClickedBestEffort(data: Record<string, unknown> | undefined): void {
  if (!data || !lastKnownSession?.idToken) return;
  const notificationType = String(data.type || "").trim();
  if (!notificationType) return;
  const payload = {
    delivery_id: typeof data.delivery_id === "string" ? data.delivery_id : undefined,
    outbox_id: typeof data.outbox_id === "string" ? data.outbox_id : undefined,
    dedup_key: typeof data.dedup_key === "string" ? data.dedup_key : undefined,
    notification_type: notificationType,
    subagent_key: typeof data.subagent_key === "string" ? data.subagent_key : undefined,
    platform: desktopNotifications() ? "desktop" : Capacitor.isNativePlatform() ? Capacitor.getPlatform() : "web",
  };
  void ApiService.apiFetch("/api/notifications/clicked", {
    method: "POST",
    keepalive: true,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${lastKnownSession.idToken}`,
    },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

export function buildNotificationTapTarget(
  data: Record<string, unknown> | undefined,
): string {
  const scheduledRunTarget = scheduledRunNotificationTarget(data);
  if (scheduledRunTarget) return scheduledRunTarget;
  const followupTarget = calendarFollowupNotificationTapTarget(data);
  if (followupTarget) return followupTarget;
  const circleTarget = circleChatNotificationTarget(data);
  if (circleTarget) return circleTarget;
  const directMessageTarget = directMessageNotificationTapTarget(data);
  if (directMessageTarget) return directMessageTarget;
  const oneReplyTarget = oneReplyNotificationTapTarget(data);
  if (oneReplyTarget) return oneReplyTarget;
  const answerTarget = informationRequestAnswerTapTarget(data);
  if (answerTarget) return answerTarget;
  const feedAttentionTarget = feedAttentionTapTarget(data);
  if (feedAttentionTarget) return feedAttentionTarget;
  const locationTarget = incomingLocationShareTarget(data);
  if (locationTarget) return locationTarget;
  const documentShareTarget = documentShareNotificationTapTarget(data);
  if (documentShareTarget) return documentShareTarget;
  const subagentTarget = omnichannelSubagentTapTarget(data);
  if (subagentTarget) return subagentTarget;
  if (
    String(data?.type || "")
      .trim()
      .toLowerCase() !== "consent_request"
  ) {
    return ROUTES.ONE_FEED;
  }
  const params = new URLSearchParams();
  const requestId = String(data?.request_id || "").trim();
  const bundleId = String(data?.bundle_id || "").trim();
  if (requestId) params.set("notificationRequestId", requestId);
  if (bundleId) params.set("notificationBundleId", bundleId);
  const search = params.toString();
  return search ? `${ROUTES.ONE_FEED}?${search}` : ROUTES.ONE_FEED;
}

function resolveNotificationClickTarget(
  value: unknown,
  data: Record<string, unknown> | undefined,
): string {
  const scheduledRunTarget = scheduledRunNotificationTarget(data);
  if (scheduledRunTarget) return scheduledRunTarget;
  const followupTarget = calendarFollowupNotificationTapTarget(data);
  if (followupTarget) return followupTarget;
  const circleTarget = circleChatNotificationTarget(data);
  if (circleTarget) return circleTarget;
  const directMessageTarget = directMessageNotificationTapTarget(data);
  if (directMessageTarget) return directMessageTarget;
  const oneReplyTarget = oneReplyNotificationTapTarget(data);
  if (oneReplyTarget) return oneReplyTarget;
  const answerTarget = informationRequestAnswerTapTarget(data);
  if (answerTarget) return answerTarget;
  const feedAttentionTarget = feedAttentionTapTarget(data);
  if (feedAttentionTarget) return feedAttentionTarget;
  const locationTarget = incomingLocationShareTarget(data);
  if (locationTarget) return locationTarget;
  const documentShareTarget = documentShareNotificationTapTarget(data);
  if (documentShareTarget) return documentShareTarget;
  const subagentTarget = omnichannelSubagentTapTarget(data);
  if (subagentTarget) return subagentTarget;
  const href = typeof value === "string" ? value.trim() : "";
  if (!href || /[\r\n]/.test(href)) return ROUTES.ONE_FEED;
  try {
    const parsed = new URL(href, "https://hushh.local");
    if (parsed.pathname !== ROUTES.ONE_FEED) return ROUTES.ONE_FEED;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return ROUTES.ONE_FEED;
  }
}

export type FCMInitStatus =
  | "push_active"
  | "push_not_requested"
  | "push_blocked"
  | "push_failed"
  | "unsupported";

export interface FCMInitResult {
  status: FCMInitStatus;
  detail?: string;
}

export type FCMInitOptions = {
  requestPermission?: boolean;
  /** AuthProvider owns native identity; the web Firebase observer may be empty. */
  getIdToken?: () => Promise<string>;
};

async function registrationIsAccepted(response: Response): Promise<boolean> {
  if (!response.ok) return false;
  const payload = await response.clone().json().catch(() => null) as {
    degraded?: boolean; registered?: boolean; success?: boolean; chatReady?: boolean;
  } | null;
  return !payload?.degraded && payload?.registered !== false && payload?.success !== false && payload?.chatReady !== false;
}

let nativeListenersConfigured = false;
let nativeListenersPromise: Promise<void> | null = null;
let webListenerConfigured = false;
let webServiceWorkerBridgeConfigured = false;
let desktopListener: (() => void) | null = null;
let lastKnownSession: { userId: string; firebaseUid: string; idToken: string; getIdToken?: () => Promise<string> } | null = null;
let notificationSessionGeneration = 0;
const pushCleanupControllers = new Set<AbortController>();
let pendingChatTaps: Array<Record<string, unknown>> = [];
async function routeChatTap(data: Record<string, unknown>) {
  const { activeNotificationKeyId } = await import("@/lib/notifications/preview-keys");
  const key = activeNotificationKeyId(lastKnownSession?.userId);
  if (!lastKnownSession || data.recipient_key_id && !key) {
    pendingChatTaps = [...pendingChatTaps.slice(-4), data];
    return;
  }
  if (data.recipient_key_id && data.recipient_key_id !== key || data.user_id && data.user_id !== lastKnownSession.userId) return;
  if (Number(data.chat_expires_at || 0) && Number(data.chat_expires_at) < Date.now() / 1000) return;
  dispatchFeedStateChanged("action");
  requestInternalAppNavigation({ href: buildNotificationTapTarget(data), scroll: false });
}
async function flushChatTaps() {
  if (!pendingChatTaps.length) return;
  const taps = pendingChatTaps;
  pendingChatTaps = [];
  for (const data of taps) await routeChatTap(data);
}
const FIREBASE_WEB_PUSH_DATABASES = [
  "firebase-messaging-database",
  "firebase-installations-database",
  "fcm_token_details_db",
  "fcm_vapid_details_db",
  "undefined",
] as const;
const FIREBASE_DEFAULT_WEB_PUSH_PUBLIC_KEY =
  "BDOU99-h67HcA6JeFXHbSNMu7e2yNNu3RzoMj8TM4W88jITfq7ZmPvIM1Iv-4_l2LxQcYwhqby2xGpWwzjfAnG4";
const FIREBASE_MESSAGING_SW_PATH = "/firebase-messaging-sw.js";

function hasValidWebMessagingConfig(app: {
  options?: {
    appId?: string;
    apiKey?: string;
    messagingSenderId?: string;
  };
}): boolean {
  return Boolean(
    app.options?.appId && app.options?.apiKey && app.options?.messagingSenderId,
  );
}

function arrayBufferToBase64Url(buffer: ArrayBuffer | null): string {
  if (!buffer) {
    return "";
  }
  const bytes = new Uint8Array(buffer);
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function base64UrlToArrayBuffer(value: string): ArrayBuffer {
  const normalized = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

function generateBrowserFid(): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const bytes = new Uint8Array(17);
  window.crypto.getRandomValues(bytes);
  const firstByte = bytes[0] ?? 0;
  bytes[0] = 112 + (firstByte % 16);

  let output = "";
  for (let index = 0; index < bytes.length; index += 1) {
    const nextByte = bytes[index] ?? 0;
    output += alphabet.charAt(nextByte % alphabet.length);
  }
  return output.slice(0, 22);
}

const WEB_PUSH_SW_TIMEOUT_MS = 8_000;
const WEB_PUSH_STEP_TIMEOUT_MS = 10_000;

function withStepTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function waitForWebPushRegistrationActive(registration: ServiceWorkerRegistration): Promise<void> {
  if (registration.active) return;
  await withStepTimeout(navigator.serviceWorker.ready, WEB_PUSH_SW_TIMEOUT_MS, "service_worker_ready_timeout");
}

function browserFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return window.fetch(input, init);
}

function formatManualRegistrationErrorBody(body: unknown): string {
  if (typeof body === "string") {
    return body;
  }
  if (body && typeof body === "object") {
    try {
      return JSON.stringify(body);
    } catch {
      return "[unserializable_error_body]";
    }
  }
  return "unknown";
}

async function ensureBrowserPushSubscription(
  registration: ServiceWorkerRegistration,
  publicKey: string,
): Promise<PushSubscription> {
  const existingSubscription = await withStepTimeout(
    registration.pushManager.getSubscription(),
    WEB_PUSH_STEP_TIMEOUT_MS,
    "push_subscription_read_timeout",
  );
  if (existingSubscription) {
    return existingSubscription;
  }

  return withStepTimeout(
    registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToArrayBuffer(publicKey),
    }),
    WEB_PUSH_STEP_TIMEOUT_MS,
    "push_subscription_timeout",
  );
}

type ManualInstallationsAuth = {
  authToken: string;
};

async function createInstallationsAuthToken(app: {
  options?: {
    appId?: string;
    apiKey?: string;
    projectId?: string;
  };
}): Promise<ManualInstallationsAuth> {
  const projectId = app.options?.projectId;
  const appId = app.options?.appId;
  const apiKey = app.options?.apiKey;

  if (!projectId || !appId || !apiKey) {
    throw new Error("missing_installations_app_config");
  }

  const response = await browserFetch(
    `https://firebaseinstallations.googleapis.com/v1/projects/${projectId}/installations`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        fid: generateBrowserFid(),
        appId,
        authVersion: "FIS_v2",
        sdkVersion: "w:0.6.19",
      }),
    },
  );

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload?.authToken?.token) {
    throw new Error(
      `installations_create_failed:${response.status}:${payload?.error?.message ?? "unknown"}`,
    );
  }

  return {
    authToken: String(payload.authToken.token),
  };
}

async function registerWebPushTokenManually(
  app: {
    options?: {
      appId?: string;
      apiKey?: string;
      projectId?: string;
      messagingSenderId?: string;
    };
  },
  registration: ServiceWorkerRegistration,
  publicKey: string,
  usesDefaultWebPushKey: boolean,
): Promise<string> {
  console.info("[FCM] Starting manual web push registration.", {
    usesDefaultWebPushKey,
    projectId: app.options?.projectId,
    projectNumber: app.options?.messagingSenderId,
  });
  const subscription = await ensureBrowserPushSubscription(
    registration,
    publicKey,
  );
  const auth = await createInstallationsAuthToken(app);
  const projectId = app.options?.projectId;
  const projectNumber = app.options?.messagingSenderId;
  const apiKey = app.options?.apiKey;

  if (!projectId || !projectNumber || !apiKey) {
    throw new Error("missing_messaging_registration_config");
  }

  const payload = {
    web: {
      endpoint: subscription.endpoint,
      auth: arrayBufferToBase64Url(subscription.getKey("auth")),
      p256dh: arrayBufferToBase64Url(subscription.getKey("p256dh")),
      ...(usesDefaultWebPushKey ? {} : { applicationPubKey: publicKey }),
    },
  };

  const registrationTargets = [
    `https://fcmregistrations.googleapis.com/v1/projects/${projectId}/registrations`,
    `https://fcmregistrations.googleapis.com/v1/projects/${projectNumber}/registrations`,
  ];

  let lastError = "unknown_manual_registration_error";
  for (const endpoint of registrationTargets) {
    console.info("[FCM] Manual registration attempt:", {
      endpoint,
      mode: usesDefaultWebPushKey ? "default_web_push_key" : "custom_vapid",
    });
    const response = await browserFetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-goog-api-key": apiKey,
        "x-goog-firebase-installations-auth": `FIS ${auth.authToken}`,
      },
      body: JSON.stringify(payload),
    });

    const responseText = await response.text().catch(() => "");
    let body: unknown = responseText;
    try {
      body = responseText ? (JSON.parse(responseText) as unknown) : {};
    } catch {
      body = responseText;
    }
    const manualToken =
      body &&
      typeof body === "object" &&
      "token" in body &&
      typeof (body as { token?: unknown }).token === "string"
        ? String((body as { token: string }).token)
        : null;

    if (response.ok && manualToken) {
      console.log("[FCM] Manual registration succeeded:", endpoint);
      return manualToken;
    }

    const errorMessage =
      body && typeof body === "object" && "error" in body
        ? typeof (body as { error?: { message?: unknown } }).error?.message ===
          "string"
          ? String((body as { error?: { message?: unknown } }).error?.message)
          : formatManualRegistrationErrorBody(
              (body as { error?: unknown }).error ?? body,
            )
        : formatManualRegistrationErrorBody(body);

    lastError = `manual_registration_failed:${response.status}:${endpoint}:${errorMessage}`;
    console.warn("[FCM] Manual registration attempt failed:", {
      endpoint,
      status: response.status,
      body,
    });
  }

  throw new Error(lastError);
}

async function clearFirebaseWebPushDatabases(): Promise<void> {
  if (!("indexedDB" in window)) {
    return;
  }

  await Promise.all(
    FIREBASE_WEB_PUSH_DATABASES.map(
      (dbName) =>
        new Promise<void>((resolve) => {
          try {
            const request = window.indexedDB.deleteDatabase(dbName);
            request.onsuccess = () => resolve();
            request.onerror = () => resolve();
            request.onblocked = () => resolve();
          } catch {
            resolve();
          }
        }),
    ),
  );

  console.log("[FCM] Cleared cached Firebase web push state.");
}

async function clearFirebaseWebPushState(
  registration: ServiceWorkerRegistration,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  try {
    const subscription = await registration.pushManager.getSubscription();
    if (signal?.aborted) return;
    if (subscription) {
      const endpoint = subscription.endpoint;
      await subscription.unsubscribe();
      console.log("[FCM] Cleared stale web push subscription:", endpoint);
    }
  } catch (error) {
    console.warn("[FCM] Failed to clear existing push subscription:", error);
  }

  if (!signal?.aborted) await clearFirebaseWebPushDatabases();
}

/**
 * Initialize FCM for current platform (web or native)
 *
 * @param userId - User ID for backend registration
 * @param idToken - Firebase ID token for authentication
 */
export async function initializeFCM(
  userId: string,
  idToken: string,
  options: FCMInitOptions = {},
): Promise<FCMInitResult> {
  const isNative = Capacitor.isNativePlatform();
  for (const cleanup of pushCleanupControllers) cleanup.abort();
  const principal = snapshotValidatedAuthSessionPrincipal();
  const firebaseUid = principal?.ownerId === userId ? principal.firebaseUid : userId;
  lastKnownSession = { userId, firebaseUid, idToken, ...(options.getIdToken ? { getIdToken: options.getIdToken } : {}) };
  smsAlarmAcknowledgements.flush(lastKnownSession?.userId);
  notificationSessionGeneration++;

  if (isNative) {
    return initializeNativeFCM(userId, idToken, options);
  }
  if (desktopNotifications()) {
    return initializeDesktopPush(userId, idToken);
  }
  return initializeWebFCM(userId, idToken, options);
}

export async function prepareFCMListeners(): Promise<void> {
  if (typeof window === "undefined") return;
  if (Capacitor.isNativePlatform()) {
    await setupNativeListeners();
    return;
  }
  const desktop = desktopNotifications();
  if (desktop) {
    desktopListener ??= desktop.onPush(receiveWorkerMessage);
    return;
  }
  setupWebServiceWorkerBridge();
}

function setupWebServiceWorkerBridge(): void {
  if (
    webServiceWorkerBridgeConfigured ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return;
  }

  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const message = event.data as WorkerMessage | undefined;
    if (!receiveWorkerMessage(message)) return;
    const source = event.source as {
      postMessage?: (value: unknown) => void;
    } | null;
    if (message?.click_id) {
      source?.postMessage?.({
        type: "hushh:fcm_notification_click_ack",
        click_id: message.click_id,
      });
    } else if (message?.delivery_id) {
      source?.postMessage?.({
        type: "hushh:fcm_push_ack",
        delivery_id: message.delivery_id,
      });
    }
  });
  webServiceWorkerBridgeConfigured = true;
}

type WorkerMessage = {
  type?: string;
  title?: string;
  body?: string;
  delivery_id?: string;
  click_id?: string;
  url?: string;
  data?: Record<string, string>;
};

/** Returns true once this page has shown the push or taken the tap. */
function receiveWorkerMessage(message: WorkerMessage | undefined): boolean {
  if (message?.type === "hushh:fcm_feed_changed") {
    // Hidden peer tabs defer work. Their shared Feed hook refreshes the
    // moment they become visible, avoiding one push fan-out becoming a
    // separate Feed/count/actionables request burst in every open tab.
    if (document.visibilityState === "visible") {
      dispatchFeedStateChanged("action");
    }
    return false;
  }
  if (message?.type === "hushh:fcm_notification_clicked") {
    smsAlarmAcknowledgements.acknowledge(message.data, lastKnownSession?.userId);
    reportNotificationClickedBestEffort(message.data);
    dispatchFeedStateChanged("action");
    requestInternalAppNavigation({
      href: resolveNotificationClickTarget(
        message.url ?? buildNotificationTapTarget(message.data),
        message.data,
      ),
      scroll: false,
    });
    return true;
  }
  if (message?.type !== "hushh:fcm_push_received") return false;

  // Visibility can change after the service worker chooses an owner. A tab
  // that became hidden must not consume the acknowledgement and suppress the
  // system notification that now owns presentation.
  const isEmergencySms = message.data?.type === "location_share_created" &&
    isOneLocationSmsEmergencyAlert({
      shareKind: message.data.share_kind,
      notificationProfile: message.data.notification_profile,
    });
  if (document.visibilityState !== "visible" || (isEmergencySms && !document.hasFocus())) {
    dispatchFeedStateChanged("action");
    return false;
  }
  const safeDocumentData = sanitizeDocumentShareNotificationData(
    message.data,
  );
  const data = safeDocumentData ?? message.data ?? {};
  const detail = {
    data,
    notification: {
      title: safeDocumentData
        ? documentShareNotificationCopy(safeDocumentData).title
        : message.title || "Notification",
      body: safeDocumentData
        ? documentShareNotificationCopy(safeDocumentData).body
        : message.body || "",
    },
    source: "service_worker",
    // The authenticated notification consumer flips this synchronously only
    // after it accepts the payload for the active identity. Merely having a
    // visible tab is not enough to suppress the worker's system fallback.
    accepted: false,
  };
  window.dispatchEvent(new CustomEvent(FCM_MESSAGE_EVENT, { detail }));
  // A push IS the server telling us there is new activity. Until this line
  // the Feed learned about it only from its own 45s timer, so an event that
  // had already lit up the phone's notification tray could still be missing
  // from the list the person opened to look at it.
  dispatchFeedStateChanged("arrived");
  return detail.accepted;
}

/**
 * Initialize FCM for native platforms (iOS/Android)
 */
async function initializeNativeFCM(
  userId: string,
  idToken: string,
  options: FCMInitOptions,
): Promise<FCMInitResult> {
  const generation = notificationSessionGeneration;
  const isCurrent = () => generation === notificationSessionGeneration && lastKnownSession?.userId === userId;
  try {
    if (
      typeof window !== "undefined" &&
      window.__HUSHH_NATIVE_TEST__?.enabled === true
    ) {
      return {
        status: "unsupported",
        detail: "native_test_notifications_skipped",
      };
    }

    console.log("[FCM] Initializing for native platform...");

    const { FirebaseMessaging } = await import("@capacitor-firebase/messaging");

    // Configure listeners before permission/token/backend work so a foreground
    // notification or tap cannot be lost during native startup.
    await setupNativeListeners();
    if (!isCurrent()) return { status: "unsupported", detail: "notification_session_changed" };

    // Permission prompts are product actions. Normal authentication and app
    // startup may re-register an already-granted token, but only an explicit
    // user action (Location permissions or notification settings) can request
    // authorization for the first time.
    let permissionResult = await FirebaseMessaging.checkPermissions();
    if (
      permissionResult.receive !== "granted" &&
      options.requestPermission === true &&
      permissionResult.receive !== "denied"
    ) {
      permissionResult = await FirebaseMessaging.requestPermissions();
    }
    console.log("[FCM] Permission result:", permissionResult);

    if (permissionResult.receive !== "granted") {
      console.warn("[FCM] Notification permission not granted");
      const notRequested =
        permissionResult.receive === "prompt" ||
        permissionResult.receive === "prompt-with-rationale";
      return {
        status: notRequested ? "push_not_requested" : "push_blocked",
        detail: `native_permission_${permissionResult.receive}`,
      };
    }

    if (options.requestPermission === true && Capacitor.getPlatform() === "ios") {
      try {
        const { HushhNotifications } = await import("@/lib/capacitor");
        await HushhNotifications.requestEmergencySmsAlarmPermission();
      } catch { /* Earlier installed wrappers retain their ordinary notification path. */ }
    }

    // Step 2: Get FCM token
    if (!isCurrent()) return { status: "unsupported", detail: "notification_session_changed" };
    const { token } = await nativeTokenAfterDeletion(FirebaseMessaging);
    if (!isCurrent()) return { status: "unsupported", detail: "notification_session_changed" };
    console.log("[FCM] Got push token");

    // Decouple cold-start tap routing from the backend token registration HTTP round-trip
    // so tapping a notification from a killed iOS/Android app routes on Frame 1.
    if (isCurrent()) void flushChatTaps();

    // Step 3: Register token with backend
    const platform = Capacitor.getPlatform() as "ios" | "android" | "web";
    const response = await ApiService.registerPushToken(
      userId,
      token,
      platform,
      idToken,
      isCurrent,
    );

    if (isCurrent()) await flushChatTaps();
    if (response.ok) {
      const payload = (await response
        .clone()
        .json()
        .catch(() => null)) as {
        degraded?: unknown;
        registered?: unknown;
        chatReady?: boolean;
      } | null;
      if (payload?.degraded || payload?.registered === false) {
        console.warn(
          "[FCM] Web push token was not registered because notifications backend is unavailable.",
        );
        return {
          status: "push_failed",
          detail: "backend_register_degraded",
        };
      }
      if (payload?.chatReady === false) {
        // Generic push registration can succeed while native preview custody
        // fails. Do not advertise working chat delivery; the existing retry
        // schedule repairs preparation without weakening recipient fences.
        return { status: "push_failed", detail: "native_chat_key_unavailable" };
      }
      console.log("[FCM] ✅ Token registered with backend");
    } else {
      const detail = await response.text().catch(() => "");
      const log = response.status >= 500 ? console.warn : console.error;
      log("[FCM] Failed to register token:", response.status, detail);
      return {
        status: "push_failed",
        detail: `backend_register_${response.status}`,
      };
    }

    // Firebase treats provisional iOS authorization and Android <33 as granted.
    // Preserve registration, but expose OS settings that can make alerts quiet.
    let detail: string | undefined;
    try {
      const { HushhNotifications } = await import("@/lib/capacitor");
      const settings = await HushhNotifications.getNotificationSettings();
      if (!settings.alertsEnabled) detail = "native_alerts_disabled";
      else if (settings.chatAlertsEnabled === false) detail = "native_chat_alerts_disabled";
      else if (settings.chatSoundsEnabled === false) detail = "native_chat_sound_disabled";
      else if (!settings.soundsEnabled) detail = "native_sound_disabled";
      else if (!settings.emergencySoundEnabled) detail = "native_emergency_sound_disabled";
      else if (settings.emergencyAlarmSupported && !settings.emergencyAlarmAuthorized) detail = "native_emergency_alarm_not_authorized";
    } catch { /* Earlier installed wrappers retain registration and their existing settings action. */ }
    if (!isCurrent()) return { status: "unsupported", detail: "notification_session_changed" };
    console.log("[FCM] ✅ Native initialization complete");
    return { status: "push_active", ...(detail ? { detail } : {}) };
  } catch (error) {
    console.error("[FCM] ❌ Native initialization failed:", error);
    return {
      status: "push_failed",
      detail: error instanceof Error ? error.message : "native_init_failed",
    };
  }
}

/** Register the desktop app, which reads its notifications from One itself. */
async function initializeDesktopPush(userId: string, idToken: string): Promise<FCMInitResult> {
  const generation = notificationSessionGeneration;
  const isCurrent = () => generation === notificationSessionGeneration && lastKnownSession?.userId === userId;
  try {
    const desktop = desktopNotifications()!;
    const { token } = await desktop.prepare({ userId, deviceId: await notificationDeviceId() });
    const response = await ApiService.registerPushToken(userId, token, "desktop", idToken, isCurrent);
    if (!isCurrent()) return { status: "unsupported", detail: "notification_session_changed" };
    if (!await registrationIsAccepted(response)) {
      return {
        status: "push_failed",
        detail: response.ok ? "backend_register_degraded" : `backend_register_${response.status}`,
      };
    }
    await desktop.start({ userId });
    return { status: "push_active" };
  } catch (error) {
    console.warn("[FCM] Desktop notification setup failed:", error);
    return { status: "push_failed", detail: "desktop_init_failed" };
  }
}

/**
 * Initialize FCM for web platform
 */
async function initializeWebFCM(
  userId: string,
  idToken: string,
  options: FCMInitOptions,
): Promise<FCMInitResult> {
  const generation = notificationSessionGeneration;
  const isCurrent = () => generation === notificationSessionGeneration && lastKnownSession?.userId === userId;
  try {
    console.log("[FCM] Initializing for web platform...");

    // Check for required env var
    const vapidKey = process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY;
    if (!vapidKey) {
      console.warn("[FCM] NEXT_PUBLIC_FIREBASE_VAPID_KEY not set");
      return { status: "push_failed", detail: "missing_vapid_key" };
    }

    // Request notification permission
    if (!("Notification" in window)) {
      console.warn("[FCM] Notifications not supported");
      return { status: "unsupported", detail: "notification_unsupported" };
    }

    if (Notification.permission === "denied") {
      console.warn("[FCM] Notification permission denied");
      return { status: "push_blocked", detail: "permission_denied" };
    }

    if (Notification.permission !== "granted") {
      if (options.requestPermission !== true) {
        return {
          status: "push_not_requested",
          detail: "permission_default",
        };
      }
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        console.warn("[FCM] Notification permission not granted");
        return { status: "push_blocked", detail: `permission_${permission}` };
      }
    }

    // Get FCM token
    const { getMessaging, getToken, onMessage } =
      await import("firebase/messaging");
    const { app } = await import("@/lib/firebase/config");
    console.log("[FCM] Firebase messaging modules loaded.");

    // Check for required Firebase config values before initializing messaging
    // The Firebase Web SDK requires appId for the Installations service (used by getToken)
    if (!hasValidWebMessagingConfig(app)) {
      console.warn(
        "[FCM] Missing required Firebase Messaging config (appId/apiKey/messagingSenderId). Skipping web FCM init.",
      );
      return {
        status: "push_failed",
        detail: "missing_firebase_messaging_config",
      };
    }

    if (!("serviceWorker" in navigator)) {
      console.warn("[FCM] Service workers not supported for web push");
      return { status: "unsupported", detail: "service_worker_unsupported" };
    }

    const registration = await withStepTimeout(
      navigator.serviceWorker.register(FIREBASE_MESSAGING_SW_PATH),
      WEB_PUSH_SW_TIMEOUT_MS,
      "service_worker_register_timeout",
    );
    console.log("[FCM] Service worker registered:", registration.scope);
    await waitForWebPushRegistrationActive(registration);
    console.log("[FCM] Service worker ready:", registration.scope);

    const messaging = getMessaging(app);
    const resolveWebToken = async (useCustomVapid: boolean) => {
      const options = useCustomVapid
        ? {
            vapidKey,
            serviceWorkerRegistration: registration,
          }
        : {
            serviceWorkerRegistration: registration,
          };
      return withStepTimeout(
        getToken(messaging, options),
        WEB_PUSH_STEP_TIMEOUT_MS,
        "fcm_get_token_timeout",
      );
    };

    let token: string | null = null;
    let usedDefaultVapidFallback = false;
    let recoveredStalePushState = false;

    try {
      console.log("[FCM] Attempting token with configured VAPID key.");
      token = await resolveWebToken(true);
    } catch (primaryError) {
      const primaryErrorCode =
        typeof primaryError === "object" &&
        primaryError &&
        "code" in primaryError
          ? String((primaryError as { code?: unknown }).code ?? "")
          : "";
      if (primaryErrorCode !== "messaging/token-subscribe-failed") {
        throw primaryError;
      }

      console.warn(
        "[FCM] Custom VAPID subscribe failed. Retrying with the project's default web push configuration.",
        primaryError,
      );

      try {
        await clearFirebaseWebPushState(registration);
        recoveredStalePushState = true;

        try {
          token = await resolveWebToken(true);
          console.log(
            "[FCM] Custom VAPID subscribe succeeded after clearing stale browser push state.",
          );
        } catch (retryCustomError) {
          console.warn(
            "[FCM] Custom VAPID retry still failed after clearing browser push state. Falling back to the project's default web push configuration.",
            retryCustomError,
          );
          await clearFirebaseWebPushState(registration);
          console.log(
            "[FCM] Attempting token with default project web push configuration.",
          );
          token = await resolveWebToken(false);
          usedDefaultVapidFallback = true;
          console.log(
            "[FCM] Default web push configuration succeeded after clearing stale browser push state.",
          );
        }
      } catch (fallbackError) {
        console.warn(
          "[FCM] Default web push configuration also failed. Attempting manual FCM registration against the current project.",
          fallbackError,
        );

        try {
          console.log(
            "[FCM] Attempting manual registration with configured VAPID key.",
          );
          token = await registerWebPushTokenManually(
            app,
            registration,
            vapidKey,
            false,
          );
          recoveredStalePushState = true;
          console.log(
            "[FCM] Manual web push registration succeeded after SDK subscribe failures using the configured VAPID key.",
          );
        } catch (manualCustomError) {
          console.warn(
            "[FCM] Manual registration with the configured VAPID key failed. Retrying with the project's default web push configuration.",
            manualCustomError,
          );
          try {
            console.log(
              "[FCM] Attempting manual registration with default project web push configuration.",
            );
            token = await registerWebPushTokenManually(
              app,
              registration,
              FIREBASE_DEFAULT_WEB_PUSH_PUBLIC_KEY,
              true,
            );
            usedDefaultVapidFallback = true;
            recoveredStalePushState = true;
            console.log(
              "[FCM] Manual web push registration succeeded with the project's default web push configuration.",
            );
          } catch (manualDefaultError) {
            const detail =
              manualDefaultError instanceof Error
                ? manualDefaultError.message
                : "manual_registration_failed";
            console.warn(
              "[FCM] Manual web push registration also failed. Check Firebase Console > Project Settings > Cloud Messaging > Web configuration for this project.",
              manualDefaultError,
            );
            return {
              status: "push_failed",
              detail,
            };
          }
        }
      }
    }

    if (!token) {
      console.warn("[FCM] Failed to get token");
      return { status: "push_failed", detail: "empty_push_token" };
    }

    console.log("[FCM] Got push token");

    // Register token with backend
    console.log("[FCM] Registering token with backend...");
    const response = await ApiService.registerPushToken(
      userId,
      token,
      "web",
      idToken,
      isCurrent,
    );

    if (await registrationIsAccepted(response)) {
      console.log("[FCM] ✅ Token registered with backend");
    } else {
      const detail = await response.text().catch(() => "");
      console.error(
        "[FCM] ❌ Failed to register token:",
        response.status,
        detail,
      );
      return {
        status: "push_failed",
        detail: response.ok ? "backend_register_degraded" : `backend_register_${response.status}`,
      };
    }

    // Set up foreground message listener
    if (!webListenerConfigured) {
      onMessage(messaging, (payload) => {
        const safePayload = sanitizeDocumentShareNotificationDetail(payload);
        if (safePayload !== payload) {
          console.log("[FCM] 📬 Document request notification received");
        } else {
          console.log("[FCM] Foreground notification received");
        }
        window.dispatchEvent(
          new CustomEvent(FCM_MESSAGE_EVENT, {
            detail: safePayload,
          }),
        );
        dispatchFeedStateChanged("arrived");
      });
      webListenerConfigured = true;
    }

    console.log("[FCM] ✅ Web initialization complete");
    return {
      status: "push_active",
      detail: usedDefaultVapidFallback
        ? "default_vapid_fallback"
        : recoveredStalePushState
          ? "stale_push_state_recovered"
          : undefined,
    };
  } catch (error) {
    const errorCode =
      typeof error === "object" && error && "code" in error
        ? String((error as { code?: unknown }).code ?? "")
        : "";
    const errorMessage =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : "";
    if (errorCode === "installations/request-failed") {
      console.warn(
        "[FCM] Web push init skipped: Firebase Installations rejected config. Check Firebase web app keys, API key referrer restrictions, and VAPID key for this domain.",
      );
      return {
        status: "push_failed",
        detail: "installations_request_failed",
      };
    }
    if (errorCode === "messaging/token-subscribe-failed") {
      console.warn(
        "[FCM] Web push subscribe failed. Check FCM Registration API, API key restrictions, and VAPID/project alignment.",
        errorMessage,
      );
      return {
        status: "push_failed",
        detail: "token_subscribe_failed",
      };
    }
    // Push registration being denied/aborted by the browser (incognito, denied
    // permission, unsupported Push API) is an expected, non-fatal outcome. Log
    // it as a warning instead of an error so it does not surface as a red
    // console error / Next.js dev overlay alarm. App functionality (vault,
    // consent, agent) does not depend on web push.
    const errorName = error instanceof Error ? error.name : "";
    const isExpectedPushDenial =
      errorName === "AbortError" ||
      errorName === "NotAllowedError" ||
      /permission denied|push service|registration failed/i.test(errorMessage);
    if (isExpectedPushDenial) {
      console.warn(
        "[FCM] Web push unavailable (permission denied / unsupported). Continuing without push notifications.",
        errorMessage || errorName,
      );
      return {
        status: "push_blocked",
        detail: "push_permission_denied",
      };
    }
    console.error("[FCM] ❌ Web initialization failed:", error);
    return {
      status: "push_failed",
      detail: errorCode || errorMessage || "web_init_failed",
    };
  }
}

/**
 * Set up message listeners for native platforms
 */
function setupNativeListeners(): Promise<void> {
  if (nativeListenersConfigured) return Promise.resolve();
  if (nativeListenersPromise) return nativeListenersPromise;

  const request = (async () => {
    const listeners: Array<{ remove: () => Promise<void> }> = [];
    try {
      const { FirebaseMessaging } =
        await import("@capacitor-firebase/messaging");

      listeners.push(
        await FirebaseMessaging.addListener(
          "notificationReceived",
          (notification) => {
            const safeNotification =
              sanitizeDocumentShareNotificationDetail(notification);
            if (safeNotification !== notification) {
              console.log("[FCM] Document request notification received");
            } else {
              console.log("[FCM] Foreground notification received");
            }

            window.dispatchEvent(
              new CustomEvent(FCM_MESSAGE_EVENT, {
                detail: safeNotification,
              }),
            );
            dispatchFeedStateChanged("arrived");
          },
        ),
      );

      listeners.push(
        await FirebaseMessaging.addListener(
          "notificationActionPerformed",
          (action) => {
            const receivedData = action.notification.data as
              Record<string, unknown> | undefined;
            const safeDocumentData =
              sanitizeDocumentShareNotificationData(receivedData);
            const data = safeDocumentData ?? receivedData;
            if (safeDocumentData) {
              console.log("[FCM] Document request notification tapped");
            } else {
              console.log("[FCM] Notification tapped");
            }
            const actionId = String(action.actionId || "tap").trim();

            if (actionId === "dismiss") {
              return;
            }
            smsAlarmAcknowledgements.acknowledge(data, lastKnownSession?.userId);

            if ((data?.recipient_key_id || data?.user_id) && ["direct_message", "location_circle_message"].includes(String(data?.type))) {
              void routeChatTap(data).catch(() => { /* Wait for a later initialization if key storage is unavailable. */ });
              return;
            }

            // Incoming share alerts open Shared with me; other body taps enter Feed.
            // Explicit consent action buttons retain their confirmation route.
            if (
              actionId === "tap" ||
              actionId === IOS_DEFAULT_NOTIFICATION_ACTION ||
              actionId === ""
            ) {
              reportNotificationClickedBestEffort(data);
              dispatchFeedStateChanged("action");
              requestInternalAppNavigation({
                href: buildNotificationTapTarget(data),
                scroll: false,
              });
              return;
            }

            // The explicit safety action is intentionally more direct than a
            // routine body tap: it opens the validated live-location surface.
            if (actionId === ONE_LOCATION_SMS_OPEN_ACTION) {
              dispatchFeedStateChanged("action");
              requestInternalAppNavigation({
                href: resolveOneLocationNotificationHref(data),
                scroll: false,
              });
              return;
            }

            if (
              data &&
              typeof data.type === "string" &&
              data.type === "consent_request"
            ) {
              const target = buildNativeConsentActionTarget(data, actionId);
              if (target.kind === "internal") {
                requestInternalAppNavigation({
                  href: target.href,
                  scroll: false,
                });
              } else {
                assignWindowLocation(
                  target.href || buildConsentTargetPath(data),
                );
              }
            } else {
              dispatchFeedStateChanged("action");
              requestInternalAppNavigation({
                href: ROUTES.ONE_FEED,
                scroll: false,
              });
            }
          },
        ),
      );

      listeners.push(
        await FirebaseMessaging.addListener("tokenReceived", async () => {
          console.log("[FCM] Push token refreshed");
          const platform = Capacitor.getPlatform() as "ios" | "android" | "web";
          try {
            const session = lastKnownSession;
            const generation = notificationSessionGeneration;
            if (session) {
              const auth = session.getIdToken ? null : (await import("@/lib/firebase/config")).auth;
              const user = auth?.currentUser;
              if (!session.getIdToken && (!user || user.uid !== session.firebaseUid)) return;
              // A refresh callback can contain a token being deleted for the
              // previous owner. Resolve the provider's current token only once
              // the native deletion barrier has completed.
              const { token } = await nativeTokenAfterDeletion(FirebaseMessaging);
              const freshToken = await (session.getIdToken ? session.getIdToken() : user!.getIdToken());
              const isCurrent = () => generation === notificationSessionGeneration && lastKnownSession === session && Boolean(session.getIdToken || auth?.currentUser?.uid === session.firebaseUid);
              if (!isCurrent()) return;
              const response = await ApiService.registerPushToken(
                session.userId,
                token,
                platform,
                freshToken,
                isCurrent,
              );
              if (!await registrationIsAccepted(response)) throw new Error("Notification registration unavailable");
              console.log("[FCM] Refreshed token re-registered with backend");
            }
          } catch (err) {
            console.warn("[FCM] Token refresh re-registration failed:", err);
          }
        }),
      );

      console.log("[FCM] Native listeners configured");
      nativeListenersConfigured = true;
    } catch (error) {
      console.warn("[FCM] Native listener setup failed:", error);
      await Promise.allSettled(listeners.map((listener) => listener.remove()));
      throw error;
    } finally {
      if (!nativeListenersConfigured) {
        nativeListenersPromise = null;
      }
    }
  })();
  nativeListenersPromise = request;
  return request;
}

function buildNativeConsentActionTarget(
  data: Record<string, unknown> | undefined,
  actionId: string,
) {
  const requestId =
    data && typeof data.request_id === "string" ? data.request_id : undefined;
  const bundleId =
    data && typeof data.bundle_id === "string" ? data.bundle_id : undefined;
  const baseTarget = resolveConsentNavigationTarget(
    (typeof data?.request_url === "string" && data.request_url) ||
      (typeof data?.deep_link === "string" && data.deep_link) ||
      null,
    "pending",
    {
      requestId,
      bundleId,
    },
  );
  if (baseTarget.kind !== "internal") {
    return baseTarget;
  }

  const nextUrl = new URL(baseTarget.href, "https://hushh.local");
  if (requestId) nextUrl.searchParams.set("requestId", requestId);
  if (bundleId) nextUrl.searchParams.set("bundleId", bundleId);

  if (actionId === CONSENT_NOTIFICATION_ACTION_APPROVE) {
    nextUrl.searchParams.set("notificationAction", "approve");
  } else if (actionId === CONSENT_NOTIFICATION_ACTION_DENY) {
    nextUrl.searchParams.set("notificationAction", "deny");
  } else if (
    actionId === CONSENT_NOTIFICATION_ACTION_REVIEW ||
    actionId === "tap"
  ) {
    nextUrl.searchParams.set("notificationAction", "review");
  }

  return {
    kind: "internal" as const,
    href: `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`,
    pathname: nextUrl.pathname,
  };
}

function buildConsentTargetPath(
  data: Record<string, unknown> | undefined,
): string {
  const requestId =
    data && typeof data.request_id === "string" ? data.request_id : undefined;
  const bundleId =
    data && typeof data.bundle_id === "string" ? data.bundle_id : undefined;
  return resolveConsentNavigationTarget(null, "pending", {
    requestId,
    bundleId,
  }).href;
}

/**
 * Get current FCM token (for debugging)
 */
export async function getFCMToken(): Promise<string | null> {
  const isNative = Capacitor.isNativePlatform();

  try {
    if (isNative) {
      const { FirebaseMessaging } =
        await import("@capacitor-firebase/messaging");
      const { token } = await nativeTokenAfterDeletion(FirebaseMessaging);
      return token;
    } else {
      const vapidKey = process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY;
      if (!vapidKey) return null;

      const { getMessaging, getToken } = await import("firebase/messaging");
      const { app } = await import("@/lib/firebase/config");
      if (!hasValidWebMessagingConfig(app)) {
        console.warn(
          "[FCM] Missing Firebase Messaging config. Skipping token retrieval.",
        );
        return null;
      }

      const messaging = getMessaging(app);
      const registration = await navigator.serviceWorker.register(
        FIREBASE_MESSAGING_SW_PATH,
      );
      const token = await getToken(messaging, {
        vapidKey,
        serviceWorkerRegistration: registration,
      });
      return token || null;
    }
  } catch (error) {
    console.error("[FCM] Failed to get token:", error);
    return null;
  }
}

export async function clearDeliveredConsentNotifications(options: {
  requestId?: string | null;
  bundleId?: string | null;
}): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;

  const requestId = String(options.requestId || "").trim();
  const bundleId = String(options.bundleId || "").trim();
  if (!requestId && !bundleId) return;

  try {
    const { FirebaseMessaging } = await import("@capacitor-firebase/messaging");
    const delivered = await FirebaseMessaging.getDeliveredNotifications();
    const matches = delivered.notifications.filter((notification) => {
      const data =
        notification.data && typeof notification.data === "object"
          ? (notification.data as Record<string, unknown>)
          : {};
      const notificationRequestId =
        typeof data.request_id === "string" ? data.request_id.trim() : "";
      const notificationBundleId =
        typeof data.bundle_id === "string" ? data.bundle_id.trim() : "";
      return (
        (requestId && notificationRequestId === requestId) ||
        (bundleId && notificationBundleId === bundleId)
      );
    });
    if (matches.length === 0) {
      return;
    }
    await FirebaseMessaging.removeDeliveredNotifications({
      notifications: matches,
    });
    console.log("[FCM] Cleared delivered consent notifications:", {
      requestId,
      bundleId,
      count: matches.length,
    });
  } catch (error) {
    console.warn(
      "[FCM] Failed to clear delivered consent notifications:",
      error,
    );
  }
}

/**
 * Delete FCM token (for logout).
 *
 * Removes the token from Firebase and also calls the backend to unregister
 * so no further pushes are attempted for this device.
 */
/**
 * The current session's owner when the caller names it by its owner or, once that
 * owner was withdrawn, by its Firebase UID; null when it names another session.
 */
function departingSessionOwner(userId?: string): string | undefined | null {
  if (!userId || !lastKnownSession) return userId ?? lastKnownSession?.userId;
  return lastKnownSession.userId === userId || lastKnownSession.firebaseUid === userId
    ? lastKnownSession.userId
    : null;
}

/**
 * Local preview privacy is independent of Firebase/network token cleanup.
 * Returns the owner it cleared (null for another session), because clearing ends
 * the session record that later push cleanup would resolve that owner from.
 */
export async function clearLocalChatNotificationState(userId?: string): Promise<string | undefined | null> {
  const departingOwner = departingSessionOwner(userId);
  if (departingOwner === null) return null;
  lastKnownSession = null;
  smsAlarmAcknowledgements.clear();
  notificationSessionGeneration++;
  pendingChatTaps = [];
  await clearCurrentNotificationDevice(departingOwner);
  return departingOwner;
}

export async function deleteFCMToken(
  userId?: string,
  idToken?: string,
  options?: { signal?: AbortSignal },
): Promise<void> {
  // The backend keyed the push token by the owner, so unregister under it.
  const departingOwner = departingSessionOwner(userId);
  if (departingOwner === null) return;
  const controller = new AbortController();
  const outerSignal = options?.signal;
  const abort = () => controller.abort();
  outerSignal?.addEventListener("abort", abort, { once: true });
  if (outerSignal?.aborted) controller.abort();
  const signal = controller.signal;
  pushCleanupControllers.add(controller);
  try {
  // Fence refresh callbacks before awaiting any network or imports.
  const localPrivacy = clearLocalChatNotificationState(userId);
  if (signal?.aborted) { await localPrivacy; return; }
  const isNative = Capacitor.isNativePlatform();

  // A stalled backend must not prevent removal of the device's push state.
  // Both operations start within the caller's budget, independently.
  if (signal?.aborted) return;
  const deviceId = await notificationDeviceId();
  if (signal.aborted) return;
  const unregister = userId && departingOwner && idToken
    ? ApiService.unregisterPushToken(departingOwner, idToken, undefined, signal, deviceId)
    : Promise.resolve();
  const clearLocalPushState = async () => {
    if (signal?.aborted) return;
    if (isNative) {
      const deletion = nativeTokenDeletion.catch(() => undefined).then(async () => {
        if (signal.aborted) return;
        const { HushhNotifications } = await import("@/lib/capacitor");
        if (signal.aborted) return;
        await HushhNotifications.deletePushToken();
      });
      nativeTokenDeletion = deletion.catch(() => undefined);
      await deletion;
    } else {
      const { app } = await import("@/lib/firebase/config");
      if (signal?.aborted) return;
      if (!hasValidWebMessagingConfig(app)) {
        console.warn(
          "[FCM] Missing Firebase Messaging config. Skipping token deletion.",
        );
        return;
      }

      // Logout only removes existing push state. Registering a worker here
      // could block teardown on a download and creates state we are removing.
      const registration = "serviceWorker" in navigator
        ? await navigator.serviceWorker.getRegistration(FIREBASE_MESSAGING_SW_PATH)
        : undefined;
      if (signal?.aborted) return;
      if (registration) {
        await clearFirebaseWebPushState(registration, signal);
      } else {
        await clearFirebaseWebPushDatabases();
      }
    }

  };
  const results = await Promise.allSettled([unregister, clearLocalPushState(), localPrivacy]);
  if (results.some((result) => result.status === "rejected")) {
    console.warn("[FCM] Push cleanup did not fully complete.");
  }
  } finally {
    pushCleanupControllers.delete(controller);
    outerSignal?.removeEventListener("abort", abort);
  }
}
