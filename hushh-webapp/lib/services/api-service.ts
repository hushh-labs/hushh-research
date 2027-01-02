import { readActiveKaiDebateRun, type ActiveKaiDebateRequest } from "./finance-active-debate-read";
import { requestPhoneTransfer } from "./account-phone-api";
import { readPersonalAgentStatus, readCloudRemovalAvailability, readHostingInspection } from "./personal-agent-hosting";
import { marketInsightsQuery } from "@/lib/finance/market-insights-query";
/**
 * Platform-aware API routing. Web hub requests use Next.js proxies; native hub
 * requests use Cloud Run. Admitted owner-pod requests use their signed endpoint
 * directly, with session authorization and no cookies on every platform.
 * Add routes through their owning contracts and verify web/native parity.
 * Offline vault, consent and authentication retain their Capacitor owners.
 */

import { trackRead } from "@/lib/progress/refresh-activity";
import { answerLocally, isLocalSession } from "@/lib/services/local-transport";
import { reportNetworkReachable } from "@/lib/runtime/network-status";
import { MarketInsightsEmptyError, MarketNewsSnapshotChangedError } from "@/lib/services/market-errors";
export { MarketInsightsEmptyError, MarketNewsSnapshotChangedError, isMarketInsightsEmptyError } from "@/lib/services/market-errors";
import { readKaiCompanyFacts } from "@/lib/services/finance-company-facts-read";
import { readKaiStockHistory } from "@/lib/services/finance-stock-history-read";
import { combineAbortSignals } from "@/lib/utils/abort-signal";
import { Capacitor, CapacitorHttp } from "@capacitor/core";
import {
  HushhVault,
  HushhAuth,
  HushhConsent,
  HushhNotifications,
} from "@/lib/capacitor";
import {
  Kai,
  PORTFOLIO_STREAM_EVENT,
  KAI_STREAM_EVENT,
} from "@/lib/capacitor/kai";
import { isAnalyticsExemptRoute } from "@/lib/navigation/routes";
import type { PortfolioSharePayload } from "@/lib/portfolio-share/contract";
import {
  isKaiStreamEnvelope,
  type KaiStreamEnvelope,
} from "@/lib/streaming/finance-stream-types";
import { AuthService } from "@/lib/services/auth-service";
import { decodeFirebaseTokenSubject } from "@/lib/auth/firebase-token-subject";
import { isFirebaseSessionOwnerCurrent } from "@/lib/auth/firebase-session-owner";
import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import type { PersonalAgentStatus } from "@/lib/services/personal-agent-status";
import { isPrivateHostingMode, supportsPuppyRelay } from "@/lib/one/owner-cloud";
import * as AzureByoc from "@/lib/services/azure-byoc-contract";
import {
  extractHostedMigrationErrorMessage,
  parseHostedAzureMigrationResult,
  parseHostedAzureMigrationStatus,
  parseHostedSourceRetirementStatus,
  parseHostedUmbrellaCellsStatus,
  type HostedAzureMigrationResult,
  type HostedAzureMigrationStatus,
  type HostedSourceRetirementStatus,
  type HostedUmbrellaCellsStatus,
} from "@/lib/services/hosted-pod-migration";
import type { AppRuntimeState } from "@/lib/finance/actions/voice-types";
import {
  toDurationBucket,
  trackApiRequestCompleted,
  trackEvent,
} from "@/lib/observability/client";
import {
  getOrCreateRequestId,
  REQUEST_ID_HEADER,
  getOrCreateRequestTimestampMs,
  REQUEST_TIMESTAMP_HEADER,
} from "@/lib/observability/request-id";
import type {
  ConsentPendingCountBucket,
  ConsentPendingLoadSurface,
} from "@/lib/observability/events";
import { resolveRouteId } from "@/lib/observability/route-map";
import { resolveAppEnvironment } from "@/lib/app-env";
import { EnterpriseSsoRequestError } from "@/lib/auth/enterprise-sso";
import { resolveRuntimeBackendUrl } from "@/lib/runtime/settings";
import { shouldSkipFirstWelcomeForAutomation, shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import { sanitizeErrorMessage } from "@/lib/services/error-sanitizer";
import {
  AUTH_ACCOUNT_NOT_FOUND_BACKEND_CODE,
  authSessionInvalidationCodeFromBackendPayload,
  authSessionLandingCodeFromBackendPayload,
  authSessionInvalidationCodeFromFirebaseError,
  dispatchAuthSessionInvalidated,
  isAccountDeletionInProgressBackendPayload,
} from "@/lib/auth/session-invalidation";
import {
  type AuthSessionOwnerSnapshot,
  isValidatedAuthSessionOwnerCurrent,
  matchesValidatedFirebaseIdentity,
  snapshotValidatedAuthSessionOwner,
  snapshotValidatedAuthSessionPrincipal,
  snapshotAuthSessionGeneration,
  dispatchAuthSessionVerificationRequired,
} from "@/lib/auth/session-owner";
import { ACCOUNT_SESSION_STATUS_REQUEST_TIMEOUT_MS } from "@/lib/auth/account-session-policy";
import { base64ToBytes } from "@/lib/vault/base64";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { oneChatKeyHeaders } from "@/lib/vault/one-chat-key";
import { streamDirectPuppyTurn, fetchDirectPuppyStream, type PuppyPodTurnInput } from "./puppy-pod-stream";
import type { PuppyPodStreamResult } from "./puppy-pod-stream";

export { PUPPY_TURN_DEADLINE_MS, PUPPY_INFERENCE_DEADLINE_MS } from "./puppy-pod-stream";

const AUTH_REFRESH_RETRY_HEADER = "X-Hushh-Auth-Refresh-Retry";
const VAULT_LOCK_REQUESTED_EVENT = "vault-lock-requested";

type VaultOwnerAuthFailure = {
  shouldLockVault: boolean;
  verificationRequired?: boolean;
  reason: string | null;
};

const NATIVE_STREAM_VAULT_LOCK_CODES = new Set([
  "AUTH_VAULT_OWNER_INVALID",
]);

function nativeStreamBridgeErrorCode(error: unknown): string | null {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return null;
  try {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" && code.length <= 128 ? code : null;
  } catch {
    return null;
  }
}

function dispatchVaultLockRequestedForPath(path: string, reason: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(VAULT_LOCK_REQUESTED_EVENT, {
      detail: { reason, path },
    }),
  );
}

function snapshotVaultOwnerStreamSession() {
  const owner = snapshotValidatedAuthSessionOwner();
  return owner ? { ...owner, vaultEpoch: snapshotVaultSessionEpoch() } : null;
}

/**
 * Settle auth failures raised by a native SSE bridge. The owner snapshot binds
 * every side effect to the identity that started the stream, so a delayed
 * Account A failure cannot sign out or lock Account B after an auth switch.
 */
function handleNativeVaultOwnerStreamError(
  error: unknown,
  path: string,
  requestOwner: (AuthSessionOwnerSnapshot & { vaultEpoch: number }) | null,
): void {
  if (!requestOwner || !isValidatedAuthSessionOwnerCurrent(requestOwner)) {
    return;
  }

  const bridgeCode = nativeStreamBridgeErrorCode(error);
  const terminalCode =
    bridgeCode === AUTH_ACCOUNT_NOT_FOUND_BACKEND_CODE
      ? "account_not_found"
      : authSessionInvalidationCodeFromBackendPayload(error);
  if (terminalCode) {
    dispatchAuthSessionInvalidated({
      code: terminalCode,
      path,
      userId: requestOwner.userId,
    });
    return;
  }

  if (
    bridgeCode === "AUTH_ACCOUNT_STATUS_UNAVAILABLE" ||
    bridgeCode === "AUTH_ACCOUNT_DELETION_IN_PROGRESS" ||
    isAccountDeletionInProgressBackendPayload(error)
  ) {
    dispatchAuthSessionVerificationRequired(
      requestOwner,
      bridgeCode || "AUTH_ACCOUNT_DELETION_IN_PROGRESS",
    );
    return;
  }
  if (bridgeCode && NATIVE_STREAM_VAULT_LOCK_CODES.has(bridgeCode) &&
      isVaultSessionEpochCurrent(requestOwner.vaultEpoch)) {
    dispatchVaultLockRequestedForPath(
      path,
      bridgeCode || "AUTH_ACCOUNT_DELETION_IN_PROGRESS",
    );
  }
}

const getEnvBackendUrl = (): string => {
  return resolveRuntimeBackendUrl();
};

function isTokenForCurrentAuthUser(token: string): boolean {
  const currentUser = AuthService.getCurrentUser();
  if (!currentUser?.uid) {
    return false;
  }
  const tokenUid = decodeFirebaseTokenSubject(token);
  if (!tokenUid) {
    return false;
  }
  return tokenUid === currentUser.uid;
}

const LOCAL_NATIVE_HOSTS = new Set(["localhost", "127.0.0.1", "10.0.2.2"]);

function hostFromUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).hostname.trim().toLowerCase();
  } catch {
    return null;
  }
}

function isLocalNativeHost(host: string | null): boolean {
  return Boolean(host && LOCAL_NATIVE_HOSTS.has(host));
}

export function normalizeNativeBackendUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/$/, "");
  const platform = Capacitor.getPlatform();
  const backendHost = hostFromUrl(trimmed);
  // The iOS simulator prefers IPv6 for `localhost`. Our local FastAPI runtime
  // intentionally binds IPv4 loopback, so direct WebView/Capacitor requests
  // otherwise fail before setup can fetch its progress. Keep hosted and
  // physical-device builds untouched; only the local loopback spelling changes.
  if (platform === "ios" && backendHost === "localhost") {
    return trimmed.replace("localhost", "127.0.0.1");
  }
  if (platform !== "android") {
    return trimmed;
  }
  // Physical Android uses the same explicit ADB reverse transport as the
  // native build config. Emulator rewriting would bypass the forwarded port.
  if (process.env.NEXT_PUBLIC_ANDROID_LOCAL_BACKEND_MODE === "adb_reverse") {
    return trimmed;
  }
  if (backendHost === "localhost") {
    return trimmed.replace("localhost", "10.0.2.2");
  }
  if (backendHost === "127.0.0.1") {
    return trimmed.replace("127.0.0.1", "10.0.2.2");
  }
  return trimmed;
}

function detectHostedToLocalMismatch(apiBase: string): string | null {
  const backendHost = hostFromUrl(apiBase);
  if (!isLocalNativeHost(backendHost)) return null;

  if (typeof window === "undefined") return null;
  const origin = window.location.origin;
  const nativeServerOrigin =
    typeof origin === "string" && /^https?:\/\//i.test(origin)
      ? origin.replace(/\/$/, "")
      : null;
  const serverHost = hostFromUrl(nativeServerOrigin);
  const hostedServer = Boolean(serverHost && !isLocalNativeHost(serverHost));
  if (!hostedServer) return null;

  return `Hosted WebView origin (${nativeServerOrigin}) cannot use local backend (${apiBase}). Set NEXT_PUBLIC_BACKEND_URL to hosted backend before native build.`;
}

function updateNativePortfolioImportDebug(
  updates: Record<string, string | number | null | undefined>,
): void {
  if (typeof window === "undefined") return;
  const bridge = window.__HUSHH_NATIVE_TEST__;
  if (!bridge?.enabled) return;
  for (const [key, value] of Object.entries(updates)) {
    (bridge as unknown as Record<string, string | number | undefined>)[key] =
      value === null || value === undefined ? "" : value;
  }
}

// API Base URL configuration
const getApiBaseUrl = (): string => {
  if (Capacitor.isNativePlatform()) {
    // Native must target backend directly via env-configured URL.
    // Never fall back to frontend/webview origin for API resolution.
    const explicit = getEnvBackendUrl();
    if (explicit) {
      return normalizeNativeBackendUrl(explicit);
    }
    return "";
  }

  // Web: Use relative paths (local Next.js server)
  return "";
};

// Direct Backend URL for streaming (bypasses Next.js proxy)
export const getDirectBackendUrl = (): string => {
  if (Capacitor.isNativePlatform()) {
    return getApiBaseUrl(); // Native already points to backend
  }

  return getEnvBackendUrl();
};

function toResultFromStatus(
  status: number,
): "success" | "expected_error" | "error" {
  if (status >= 200 && status < 400) return "success";
  if (status >= 400 && status < 500) return "expected_error";
  return "error";
}

function toStatusBucketFromStatus(
  status: number,
): "2xx" | "3xx" | "4xx_expected" | "4xx_unexpected" | "5xx" | "network_error" {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx_unexpected";
  if (status >= 500) return "5xx";
  return "network_error";
}

/**
 * Bucketed so the Consent Center reports the shape of a queue, never a
 * per-user request count.
 *
 * No exact non-zero label: `"1"` would state precisely that this person had one
 * consent request waiting at that moment, which is a per-user fact about their
 * consent activity in the same payload where the schema deliberately denylists
 * request ids and requester names. Matches the house convention set by
 * `toPkmFactCountBucket` and `contactCountBucket`, and the ranges do not
 * overlap — 10 belongs to exactly one label.
 */
export function consentPendingCountBucket(
  count: number,
): ConsentPendingCountBucket {
  if (count <= 0) return "0";
  if (count <= 3) return "1_3";
  if (count <= 10) return "4_10";
  return "11_plus";
}

/**
 * Reads how many consent requests came back, without disturbing the caller.
 *
 * Returns null — meaning "unknown", so the dimension is omitted — rather than
 * a confident zero whenever we cannot actually see the queue. That covers a
 * non-OK response, an unparseable body, and the API route's degraded fallback,
 * which serves `{ pending: [], degraded: true }` with HTTP 200 when the backend
 * is unreachable. Counting that as an empty inbox would make every outage look
 * like "people opened a screen with nothing on it" — the precise misreading
 * this dimension exists to prevent.
 *
 * Works on a clone: the body can be read only once, and a tracking call must
 * never change what the caller receives.
 */
export async function readPendingConsentCount(
  response: Response,
): Promise<number | null> {
  if (!response.ok) return null;
  try {
    const body = (await response.clone().json()) as {
      pending?: unknown;
      degraded?: unknown;
    };
    if (body?.degraded === true) return null;
    return Array.isArray(body?.pending) ? body.pending.length : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the client's IANA timezone (e.g. "America/New_York") so the backend
 * can pick a region-appropriate market exchange. Returns null when unavailable
 * (e.g. SSR or older runtimes), in which case the backend defaults to US.
 */
function resolveClientTimezone(): string | null {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz.trim() ? tz.trim() : null;
  } catch {
    return null;
  }
}

async function classifyVaultOwnerAuthFailure(
  response: Response,
): Promise<VaultOwnerAuthFailure> {
  try {
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const payload = (await response.json().catch(() => null)) as {
        code?: unknown;
        error?: unknown;
        detail?: unknown;
        details?: unknown;
      } | null;
      const detail = payload?.detail;
      const code = typeof payload?.code === "string" ? payload.code :
        detail && typeof detail === "object" && "code" in detail ? String(detail.code) : null;
      if (code === "AUTH_ACCOUNT_STATUS_UNAVAILABLE" || code === "AUTH_ACCOUNT_DELETION_IN_PROGRESS") {
        return { shouldLockVault: false, verificationRequired: true, reason: code };
      }
      if (code === "AUTH_VAULT_OWNER_INVALID") {
        return { shouldLockVault: true, reason: code };
      }
      const reasonCandidates = [
        typeof payload?.error === "string" ? payload.error : null,
        typeof payload?.detail === "string" ? payload.detail : null,
        typeof payload?.details === "string" ? payload.details : null,
      ].filter(Boolean) as string[];
      const reason = reasonCandidates[0] ?? null;
      const normalized = (reason || "").toLowerCase();
      return {
        shouldLockVault:
          normalized.includes("token has been revoked") ||
          normalized.includes("invalid token") ||
          normalized.includes("token validation failed"),
        reason,
      };
    }

    const raw = await response.text().catch(() => "");
    const normalized = raw.toLowerCase();
    return {
      shouldLockVault:
        normalized.includes("token has been revoked") ||
        normalized.includes("invalid token") ||
        normalized.includes("token validation failed"),
      reason: raw || null,
    };
  } catch {
    return { shouldLockVault: false, reason: null };
  }
}

/**
 * Platform-aware fetch wrapper
 * Automatically adds base URL and common headers
 *
 * Wrapped with API progress tracking so the route progress bar can reflect
 * real network activity across the app.
 */
/**
 * Ceiling for a browser `fetch`. Above the Next proxy's own 45s upstream
 * timeout so the proxy's 504 still wins and `apiJsonWithRetry` keeps working —
 * this only ever bounds a request the proxy itself could not bound.
 */
const WEB_FETCH_TIMEOUT_MS = 60_000;
// The Location proposal proxy can take up to 140 s; let its structured
// response arrive before the browser or native transport gives up.
const LOCATION_COMMAND_PROPOSAL_FETCH_TIMEOUT_MS = 150_000;
const KYC_SCAN_WEB_FETCH_TIMEOUT_MS = 95_000;
// A scale-to-zero owner pod may need longer than a hub request to wake and
// answer its first admission request. Keep the longer ceiling on these exact
// direct routes; normal app and hub requests retain the 60-second bound.
const OWNER_POD_WAKE_FETCH_TIMEOUT_MS = 120_000;
const LIVE_GMAIL_RECEIPT_FETCH_TIMEOUT_MS = 80_000;
// One's mailbox check reads the mailbox and waits for one model answer, so it outlasts a scan (the proxy allows 90 s).
const RECEIPT_NOTICE_FETCH_TIMEOUT_MS = 95_000;

/**
 * Keep the browser alive long enough to receive the KYC scan proxy's bounded
 * response. The extra five seconds ensure a proxy 504 remains a structured,
 * retryable API response rather than becoming a client-side abort.
 */
const LONG_DRIVE_SHARING_PATH =
  /^\/api\/connectors\/google_drive\/(?:searches|sharing\/(?:bulk|requests\/[0-9a-f-]{36}\/prepare|queries\/[0-9a-f-]{36}\/(?:allow|share)|owner-shares(?:\/[0-9a-f-]{36}\/share)?))$/;

/** Above the connector proxy's 170 s budget for synchronous Drive work. */
function isLongDriveSharingPath(path: string): boolean {
  return LONG_DRIVE_SHARING_PATH.test(path.split("?", 1)[0] ?? "");
}

const LIVE_GMAIL_RECEIPT_POD_PATH =
  /^(?:\/u\/[^/]+)?\/api\/one\/pod\/connectors\/gmail\/accounts\/[^/]+\/receipts\/(?:scan|detail|resolve)$/;

const RECEIPT_NOTICE_POD_PATH =
  /^(?:\/u\/[^/]+)?\/api\/one\/pod\/connectors\/gmail\/accounts\/[^/]+\/receipts\/notice(?:-source)?$/;

function normalizeFetchPathname(path: string): string {
  return /^https?:\/\//i.test(path)
    ? new URL(path).pathname
    : path.split("?", 1)[0] ?? "";
}

function isLiveGmailReceiptPath(path: string): boolean {
  const pathname = normalizeFetchPathname(path);
  return (
    pathname === "/api/kai/gmail/receipts/scan" ||
    pathname === "/api/kai/gmail/receipts/detail" ||
    pathname === "/api/kai/gmail/receipts/resolve" ||
    LIVE_GMAIL_RECEIPT_POD_PATH.test(pathname)
  );
}

function isReceiptNoticePath(path: string): boolean {
  const pathname = normalizeFetchPathname(path);
  return (
    pathname === "/api/kai/gmail/receipts/notice" ||
    pathname === "/api/kai/gmail/receipts/notice/source" ||
    RECEIPT_NOTICE_POD_PATH.test(pathname)
  );
}

/**
 * Account deletion is one transaction whose duration grows with round-trip
 * latency to the database (about 1 s deployed, minutes through a local Cloud SQL
 * proxy). Aborting it early turns a committing deletion into an "uncertain"
 * outcome and a safety sign-out, so the browser waits well past the backend's
 * worst case instead.
 */
const ACCOUNT_DELETE_WEB_FETCH_TIMEOUT_MS = 180_000;

function isMemoryRewritePath(path: string): boolean {
  const pathname = /^https?:\/\//i.test(path) ? new URL(path).pathname : path.split("?", 1)[0];
  return pathname === "/api/pkm/memory/rewrite" || pathname === "/api/one/pod/memory/rewrite";
}

export function webFetchTimeoutMsForPath(path: string): number {
  const pathname = /^https?:\/\//i.test(path)
    ? new URL(path).pathname
    : path.split("?", 1)[0] ?? "";
  // Memory inference has a 90-second backend budget; allow its response to arrive.
  if (isMemoryRewritePath(path)) return 100_000;
  if (/^(?:\/u\/[^/]+)?\/api\/one\/pod\/(?:status|session\/(?:challenge|admit|renew)|agent-chat(?:\/capabilities)?)$/.test(pathname)) {
    return OWNER_POD_WAKE_FETCH_TIMEOUT_MS;
  }
  if (pathname === "/api/one/agent-chat/proposals") return LOCATION_COMMAND_PROPOSAL_FETCH_TIMEOUT_MS;
  if (pathname === "/api/pkm/store-domain") return 180_000;
  if (isLongDriveSharingPath(path) || pathname === "/api/one/world-model/source-reviews") return 180_000;
  if (pathname === "/api/one/information-exchange/prepare") return 100_000;
  if (pathname === "/api/account/delete" || pathname === "/api/account/delete-lost-vault") {
    return ACCOUNT_DELETE_WEB_FETCH_TIMEOUT_MS;
  }
  if (isReceiptNoticePath(path)) return RECEIPT_NOTICE_FETCH_TIMEOUT_MS;
  if (isLiveGmailReceiptPath(path)) return LIVE_GMAIL_RECEIPT_FETCH_TIMEOUT_MS;
  return pathname === "/api/one/email/information-requests/scan"
    ? KYC_SCAN_WEB_FETCH_TIMEOUT_MS
    : WEB_FETCH_TIMEOUT_MS;
}

/**
 * Pod turns may use a slow, owner-local model. Keep a client ceiling above the
 * hub and pod route ceilings so typed backend timeouts reach the caller.
 */
export const POD_TURN_FETCH_TIMEOUT_MS = 170_000;

/**
 * `fetch` has no default timeout. A request that never receives a response
 * leaves its promise pending for as long as the tab lives, and every caller
 * awaiting it spins with no error and no way back. The native branch of
 * `apiFetch` bounds itself for exactly this reason; the web branch relied on
 * the Next proxy, which bounds only ITS upstream call and cannot help when the
 * proxy is the slow hop.
 *
 * Composed manually rather than with `AbortSignal.any`, which is not available
 * in every WKWebView this app runs in.
 */
export async function fetchWithWebTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number = WEB_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const callerSignal = init.signal ?? null;

  const abortFromCaller = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else
      callerSignal.addEventListener("abort", abortFromCaller, { once: true });
  }

  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(
        `Request timed out after ${timeoutMs}ms`,
        "TimeoutError",
      ),
    );
  }, timeoutMs);

  let isStreamingResponse = false;
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    // Keep callerSignal wired for the body lifetime of SSE / chunked streams so
    // aborting a stream controller closes the underlying HTTP stream immediately.
    isStreamingResponse = contentType.includes("text/event-stream");
    return response;
  } finally {
    clearTimeout(timer);
    if (!isStreamingResponse) {
      callerSignal?.removeEventListener("abort", abortFromCaller);
    }
  }
}

export type ApiFetchOptions = RequestInit & {
  timeoutMs?: number;
  /** An explicit action-proof operation reconciles by GET, never transport replay. */
  authRefreshRetry?: "never";
  /** Lifecycle orchestration settles its own response before changing authentication. */
  accountLifecycleOwnsAuthOutcome?: boolean;
  /** Native HTTP returns binary bodies as base64; decode them before blob(). */
  responseType?: "arraybuffer";
  /** Revalidate effect authority after async transport setup, including retries. */
  beforeDispatch?: () => Promise<void>;
  /** Synchronous final check: no await may separate authority from dispatch. */
  isEffectCurrent?: () => boolean;
  /**
   * Explicit opt-in for signed-in cloud migration and placement checks that
   * must reach the cloud while the local workspace is active. Ignored when
   * signed out; normal local-workspace calls continue failing closed with 501.
   */
  allowCloudDuringLocalWorkspace?: boolean;
};

function withCurrentOwnerEffect(options: ApiFetchOptions, isCurrent?: () => boolean): ApiFetchOptions {
  if (!isCurrent) return options;
  return { ...options, isEffectCurrent: () => isCurrent() && (options.isEffectCurrent?.() ?? true) };
}

/** Parse an SSO endpoint response; refusals carry a stable code and a fixed message. */
async function readEnterpriseSsoResponse<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => null)) as
    | (T & { detail?: { code?: unknown; message?: unknown } | string })
    | null;
  if (response.ok && body) return body;
  const detail = body && typeof body.detail === "object" ? body.detail : undefined;
  throw new EnterpriseSsoRequestError(
    typeof detail?.code === "string" ? detail.code : "sso_unavailable",
    typeof detail?.message === "string"
      ? detail.message
      : "Single sign-on is temporarily unavailable.",
  );
}

function apiFetch(
  path: string,
  options: ApiFetchOptions = {},
  streaming = false,
): Promise<Response> {
  const signedIn = AuthService.getCurrentUser() !== null;
  const allowCloud = options.allowCloudDuringLocalWorkspace === true && signedIn;
  if (!allowCloud && isLocalSession(signedIn)) return answerLocally(path, options);
  const response = performApiFetch(path, options, streaming);
  const isRead = !streaming && (options.method || "GET").toUpperCase() === "GET";
  return isRead ? trackRead(response) : response;
}

async function performApiFetch(
  path: string,
  options: ApiFetchOptions,
  streaming: boolean,
): Promise<Response> {
  const { beforeDispatch, isEffectCurrent, allowCloudDuringLocalWorkspace: _allowCloud, timeoutMs: requestTimeoutMs, responseType, accountLifecycleOwnsAuthOutcome, authRefreshRetry, ...fetchOptions } = options;
  const lifecyclePath = /^\/api\/account\/deletion-cleanup\?operation_id=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(path)
    ? "/api/account/deletion-cleanup" : path;
  if (accountLifecycleOwnsAuthOutcome && ![
    "/api/account/session-status", "/api/account/delete", "/api/account/delete-lost-vault",
    "/api/account/deletion-cleanup", "/api/account/registration-status", "/api/account/start-fresh",
  ].includes(lifecyclePath)) throw new Error("Unsupported account lifecycle transport.");
  const assertEffectCurrent = () => {
    if (isEffectCurrent && isEffectCurrent() !== true) {
      throw new DOMException("The effect session changed.", "AbortError");
    }
  };
  const initiatingAuthUser = AuthService.getCurrentUser();
  // Native auth may intentionally live only in the Capacitor SDK. Bind its
  // refresh to the central validated owner generation, not an absent JS user.
  const initiatingNativeOwner =
    !initiatingAuthUser && Capacitor.isNativePlatform()
      ? snapshotValidatedAuthSessionPrincipal()
      : null;
  const apiBase = getApiBaseUrl();
  // An absolute path is already fully resolved. Native builds use this to reach
  // a Next.js-only route on the web origin, which `apiBase` (the Python
  // backend) does not host.
  const url = /^https?:\/\//i.test(path) ? path : `${apiBase}${path}`;
  const requestStartedAt = Date.now();
  const httpMethod = (options.method || "GET").toUpperCase();
  const routeId =
    typeof window !== "undefined"
      ? resolveRouteId(window.location.pathname)
      : undefined;
  const requestId = getOrCreateRequestId(options.headers);
  const requestTimestampMs = getOrCreateRequestTimestampMs(options.headers);

  const mergedHeaders: Record<string, string> = {};
  if (options.headers) {
    if (options.headers instanceof Headers) {
      options.headers.forEach((value, key) => {
        mergedHeaders[key] = value;
      });
    } else if (Array.isArray(options.headers)) {
      for (const [key, value] of options.headers) {
        mergedHeaders[String(key)] = String(value);
      }
    } else {
      for (const [key, value] of Object.entries(options.headers)) {
        if (value === undefined || value === null) continue;
        mergedHeaders[key] = String(value);
      }
    }
  }
  if (!(options.body instanceof FormData) && !new Headers(mergedHeaders).has("Content-Type")) {
    mergedHeaders["Content-Type"] = "application/json";
  }

  mergedHeaders[REQUEST_ID_HEADER] = requestId;
  mergedHeaders[REQUEST_TIMESTAMP_HEADER] = String(requestTimestampMs);

  const getAuthorizationBearer = () => {
    const authorization =
      mergedHeaders.Authorization || mergedHeaders.authorization || "";
    return authorization.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length).trim()
      : "";
  };

  // Bind every auth side effect to the principal that actually authorized
  // this request. A delayed response from account A must never invalidate or
  // replay its request under a newly authenticated account B.
  const requestAuthorizationBearer = getAuthorizationBearer();
  const requestEpisode = snapshotAuthSessionGeneration();
  const requestPrincipal = snapshotValidatedAuthSessionPrincipal();
  const requestFirebaseUid = decodeFirebaseTokenSubject(requestAuthorizationBearer);
  const requestVaultEpoch = snapshotVaultSessionEpoch();
  const isVaultOwnerRequest = requestAuthorizationBearer.startsWith("HCT:");
  const requestSessionOwner = isVaultOwnerRequest
    ? snapshotValidatedAuthSessionOwner()
    : requestPrincipal?.firebaseUid === requestFirebaseUid ? requestPrincipal : null;
  const requestAuthUserId =
    requestSessionOwner?.userId ??
    requestFirebaseUid ??
    null;

  const requestEpisodeIsCurrent = () => !requestEpisode || isValidatedAuthSessionOwnerCurrent(requestEpisode);

  const vaultOwnerRequestStillBelongsToSession = () =>
    !requestSessionOwner ||
    isValidatedAuthSessionOwnerCurrent(requestSessionOwner);

  const shouldAttemptFirebaseAuthRecovery = () => {
    const bearer = getAuthorizationBearer();
    if (!bearer) return false;
    if (bearer.startsWith("HCT:")) return false;
    if (!requestAuthUserId) return false;
    return mergedHeaders[AUTH_REFRESH_RETRY_HEADER] !== "1";
  };

  const terminalAuthCodeFromResponse = async (response: Response) => {
    if (response.status !== 401) return null;
    const body = await response
      .clone()
      .text()
      .catch(() => "");
    return authSessionLandingCodeFromBackendPayload(body);
  };

  const dispatchTerminalAuthCodeFromResponse = async (response: Response) => {
    const code = await terminalAuthCodeFromResponse(response);
    if (!code || !requestAuthUserId || !requestEpisodeIsCurrent()) return false;
    if (
      isVaultOwnerRequest &&
      (!requestSessionOwner || !vaultOwnerRequestStillBelongsToSession())
    ) {
      return false;
    }
    dispatchAuthSessionInvalidated({ code, path, userId: requestAuthUserId, generation: requestEpisode?.generation });
    return true;
  };

  const dispatchVaultLockRequested = (reason: string) => {
    if (!isVaultSessionEpochCurrent(requestVaultEpoch)) return;
    dispatchVaultLockRequestedForPath(path, reason);
  };

  const handleVaultOwnerAuthFailure = async (response: Response) => {
    if (
      ![401, 403, 423, 503].includes(response.status) ||
      !isVaultOwnerRequest ||
      !vaultOwnerRequestStillBelongsToSession()
    ) {
      return;
    }

    const failure = await classifyVaultOwnerAuthFailure(response.clone());
    if (!vaultOwnerRequestStillBelongsToSession()) return;
    if (failure.verificationRequired && requestSessionOwner) {
      dispatchAuthSessionVerificationRequired(requestSessionOwner, failure.reason!);
      return;
    }
    if (failure.shouldLockVault) {
      dispatchVaultLockRequested(
        failure.reason || "Vault access token is no longer valid",
      );
    }
  };

  const retryWithFreshFirebaseToken = async (): Promise<Response | null> => {
    if (!shouldAttemptFirebaseAuthRecovery()) {
      return null;
    }

    const initiatingBearer = getAuthorizationBearer();
    const initiatingSubject = decodeFirebaseTokenSubject(initiatingBearer);
    const initiatingSessionIsCurrent = () => {
      if (!requestEpisodeIsCurrent()) return false;
      if (initiatingAuthUser?.uid) {
        return (
          initiatingSubject === initiatingAuthUser.uid &&
          AuthService.getCurrentUser() === initiatingAuthUser
        );
      }
      return Boolean(
        initiatingNativeOwner &&
        initiatingSubject === initiatingNativeOwner.firebaseUid &&
        !AuthService.getCurrentUser() &&
        isValidatedAuthSessionOwnerCurrent(initiatingNativeOwner),
      );
    };
    const tokenBelongsToInitiatingSession = (token: string) =>
      isTokenForCurrentAuthUser(token) ||
      Boolean(
        initiatingNativeOwner &&
        initiatingSessionIsCurrent() &&
        decodeFirebaseTokenSubject(token) === initiatingNativeOwner.firebaseUid,
      );
    // A previous account's request can receive its 401 after a replacement
    // session signs in. Do not refresh or invalidate that replacement session.
    if (!initiatingSessionIsCurrent()) return null;

    try {
      const freshToken = await AuthService.getIdToken(true);
      if (!freshToken || freshToken === initiatingBearer) {
        if (
          initiatingSessionIsCurrent() &&
          (!initiatingBearer ||
            !tokenBelongsToInitiatingSession(initiatingBearer))
        ) {
          if (requestAuthUserId) {
            dispatchAuthSessionInvalidated({
              code: "session_invalid",
              path,
              userId: requestAuthUserId,
              generation: requestEpisode?.generation,
            });
          }
        }
        return null;
      }

      const refreshedSubject = decodeFirebaseTokenSubject(freshToken);
      if (
        !initiatingSessionIsCurrent() ||
        !initiatingSubject ||
        !refreshedSubject ||
        initiatingSubject !== refreshedSubject ||
        !tokenBelongsToInitiatingSession(freshToken)
      ) {
        // A 401 refresh may finish after an account switch. Replaying the
        // original body with the replacement account's token would turn an
        // A-owned mutation (including contact proofs) into a B-owned write.
        // Return the original 401; the new session remains valid and must not
        // be invalidated because an old request completed late.
        return null;
      }

      const retryHeaders = new Headers(mergedHeaders);
      retryHeaders.set("Authorization", `Bearer ${freshToken}`);
      retryHeaders.set(AUTH_REFRESH_RETRY_HEADER, "1");
      return apiFetch(path, {
        ...options,
        headers: retryHeaders,
      }, streaming);
    } catch (error) {
      console.warn("[ApiService] Firebase auth refresh failed:", error);
      const code = authSessionInvalidationCodeFromFirebaseError(error);
      if (code && requestAuthUserId && initiatingSessionIsCurrent()) {
        dispatchAuthSessionInvalidated({
          code,
          path,
          userId: requestAuthUserId,
          generation: requestEpisode?.generation,
        });
      }
      return null;
    }
  };

  const responseLooksLikeAuthServiceUnavailable = async (
    response: Response,
  ) => {
    if (response.status !== 401 && response.status !== 503) return false;
    const text = await response
      .clone()
      .text()
      .catch(() => "");
    const normalized = text.toLowerCase();
    return (
      normalized.includes("firebase validation unavailable") ||
      normalized.includes("firebase id token verification timed out") ||
      normalized.includes("auth/network-request-failed") ||
      normalized.includes("network-request-failed")
    );
  };

  const recordApiRequestMetric = (statusCode: number | null) => {
    // Analytics-exempt routes are exempt for every request they make, not just
    // their page view. A Wallet Profile visitor is a stranger holding someone
    // else's QR; ObservabilityRouteObserver already bails for them, and letting
    // api_request_completed through here would put the scanned card's route id
    // into the dataLayer anyway.
    if (
      typeof window !== "undefined" &&
      isAnalyticsExemptRoute(window.location.pathname)
    ) {
      return;
    }
    trackApiRequestCompleted({
      path,
      httpMethod,
      statusCode,
      durationMs: Math.max(0, Date.now() - requestStartedAt),
      routeId,
    });
  };

  const settleAuthenticatedResponse = async (
    response: Response,
  ): Promise<Response> => {
    reportNetworkReachable();
    if (accountLifecycleOwnsAuthOutcome) {
      recordApiRequestMetric(response.status);
      return response;
    }
    await handleVaultOwnerAuthFailure(response);
    if (await dispatchTerminalAuthCodeFromResponse(response)) {
      recordApiRequestMetric(response.status);
      return response;
    }
    if (
      response.status === 401 && authRefreshRetry !== "never" &&
      !(await responseLooksLikeAuthServiceUnavailable(response))
    ) {
      const retryResponse = await retryWithFreshFirebaseToken();
      if (retryResponse) return retryResponse;
    }
    recordApiRequestMetric(response.status);
    return response;
  };

  // Dynamically import tracker to avoid creating a hard dependency for environments
  // that don't care about progress (e.g., certain server-side usage).
  let trackStart: (() => void) | undefined;
  let trackEnd: (() => void) | undefined;
  try {
    const tracker = await import("../motion/api-progress-tracker");
    trackStart = tracker.trackRequestStart;
    trackEnd = tracker.trackRequestEnd;
  } catch {
    // If tracker cannot be loaded, we silently ignore and continue.
  }

  trackStart?.();
  try {
    if (Capacitor.isNativePlatform()) {
      if (!apiBase) {
        throw new Error(
          `Native API base URL is missing for route ${path}. Configure NEXT_PUBLIC_BACKEND_URL for native builds.`,
        );
      }
      const mismatchMessage = detectHostedToLocalMismatch(apiBase);
      if (mismatchMessage) {
        throw new Error(mismatchMessage);
      }
      if (options.signal?.aborted) {
        throw new Error("Request aborted");
      }

      if (streaming) {
        // CapacitorHttp returns a completed body. Keep the shared auth/retry
        // boundary while the native byte bridge delivers events as they arrive.
        const { nativeStreamFetch } = await import("./native-sse-fetch");
        await beforeDispatch?.();
        assertEffectCurrent();
        const response = await nativeStreamFetch(url, {
          ...fetchOptions,
          headers: mergedHeaders,
        }, "caller");
        return await settleAuthenticatedResponse(response);
      }

      const method = (options.method || "GET").toUpperCase();
      // CapacitorHttp has no per-request AbortSignal or default timeout, so a
      // slow backend hangs the native request indefinitely (the web path has
      // its own ceiling — see fetchWithWebTimeout). Bound it explicitly: a
      // generous ceiling for the RIA scrape routes, a tight one otherwise.
      const isLongRunningRoute =
        path.includes("/ria/onboarding/") ||
        path.includes("/ria/profile/refresh-license") ||
        path === "/api/one/email/information-requests/scan";
      // 90s ceiling for the RIA scrape routes; a generous 60s otherwise so we
      // only ever bound a genuinely hung request (native calls were previously
      // unbounded — keep legitimately-slow uploads/downloads working).
      // Synchronous Drive work can take longer on web and native.
      const readTimeoutMs = requestTimeoutMs ?? (isLongDriveSharingPath(path) || path.split("?", 1)[0] === "/api/one/world-model/source-reviews"
          ? 180_000
          : /^(?:\/u\/[^/]+)?\/api\/one\/pod\/(?:status|session\/(?:challenge|admit|renew)|agent-chat(?:\/capabilities)?)$/.test(path.split("?", 1)[0] ?? "")
            ? OWNER_POD_WAKE_FETCH_TIMEOUT_MS
          : path.split("?", 1)[0] === "/api/one/agent-chat/proposals"
            ? LOCATION_COMMAND_PROPOSAL_FETCH_TIMEOUT_MS
          : isReceiptNoticePath(path)
            ? RECEIPT_NOTICE_FETCH_TIMEOUT_MS
          : isLiveGmailReceiptPath(path)
            ? LIVE_GMAIL_RECEIPT_FETCH_TIMEOUT_MS
          : isMemoryRewritePath(path)
            ? 100_000
          : isLongRunningRoute
            ? 90_000
            : 60_000);
      const request: {
        url: string;
        method: string;
        headers?: Record<string, string>;
        data?: unknown;
        dataType?: "file" | "formData";
        connectTimeout?: number;
        readTimeout?: number;
        responseType?: "arraybuffer";
      } = {
        url,
        method,
        headers: mergedHeaders,
        // Capacitor iOS uses connectTimeout as the entire URLRequest timeout,
        // taking precedence over readTimeout. Preserve the response budget on
        // iOS; Android supports a separate connection timeout.
        connectTimeout: Capacitor.getPlatform() === "ios" ? readTimeoutMs : 15_000,
        readTimeout: readTimeoutMs,
        ...(responseType ? { responseType } : {}),
      };

      if (
        options.body !== undefined &&
        options.body !== null &&
        method !== "GET"
      ) {
        if (options.body instanceof FormData) {
          // Multipart uploads route through native plugins; keep fetch fallback for safety.
          await beforeDispatch?.();
          assertEffectCurrent();
          const formResponse = await fetchWithWebTimeout(url, {
            ...fetchOptions,
            credentials: options.credentials ?? "include",
            headers: mergedHeaders,
          }, requestTimeoutMs ?? webFetchTimeoutMsForPath(path));
          return await settleAuthenticatedResponse(formResponse);
        }
        if (typeof options.body === "string") {
          const contentType =
            mergedHeaders["Content-Type"] ||
            mergedHeaders["content-type"] ||
            "";
          if (contentType.includes("application/json")) {
            try {
              request.data = JSON.parse(options.body);
            } catch {
              request.data = options.body;
            }
          } else {
            request.data = options.body;
          }
        } else if (options.body instanceof URLSearchParams) {
          request.data = options.body.toString();
        } else if (
          options.body instanceof Blob ||
          options.body instanceof ArrayBuffer ||
          ArrayBuffer.isView(options.body)
        ) {
          // CapacitorHttp JSON-serializes raw Blob/ArrayBuffer objects to "{}" unless
          // base64-encoded with `dataType: "file"` (decoded natively on both iOS & Android).
          const rawBytes =
            options.body instanceof Blob
              ? new Uint8Array(await options.body.arrayBuffer())
              : options.body instanceof ArrayBuffer
                ? new Uint8Array(options.body)
                : new Uint8Array(
                    options.body.buffer,
                    options.body.byteOffset,
                    options.body.byteLength,
                  );
          const chunkSize = 0x8000;
          let binaryStr = "";
          for (let offset = 0; offset < rawBytes.length; offset += chunkSize) {
            binaryStr += String.fromCharCode(...rawBytes.subarray(offset, offset + chunkSize));
          }
          request.data = btoa(binaryStr);
          request.dataType = "file";
        } else {
          request.data = options.body as unknown;
        }
      }

      const toResponse = (
        nativeResponse: Awaited<ReturnType<typeof CapacitorHttp.request>>,
      ) => {
        const responseHeaders = new Headers();
        Object.entries(nativeResponse.headers || {}).forEach(([key, value]) => {
          if (Array.isArray(value)) {
            responseHeaders.set(key, value.join(","));
          } else if (value !== undefined && value !== null) {
            responseHeaders.set(key, String(value));
          }
        });
        // Both native adapters parse JSON error bodies before responseType.
        const responseBody = responseType === "arraybuffer" && typeof nativeResponse.data === "string" && !responseHeaders.get("content-type")?.includes("json")
          ? base64ToBytes(nativeResponse.data)
          : typeof nativeResponse.data === "string" ? nativeResponse.data : JSON.stringify(nativeResponse.data ?? null);
        return new Response(responseBody, {
          status: nativeResponse.status,
          headers: responseHeaders,
        });
      };

      // Race the native request against the caller's AbortSignal so a client
      // timeout (e.g. the 90s licence-verify abort) actually returns control —
      // CapacitorHttp can't cancel, so the in-flight native request is abandoned.
      // The abort listener is removed on completion (finally) so a request that
      // wins the race doesn't leak a listener + closure on the signal.
      await beforeDispatch?.();
      assertEffectCurrent();
      const signal = options.signal;
      if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      let nativeResponse: Awaited<ReturnType<typeof CapacitorHttp.request>>;
      if (signal) {
        let onAbort: (() => void) | undefined;
        const abortPromise = new Promise<never>((_, reject) => {
          onAbort = () =>
            reject(
              new DOMException("The operation was aborted.", "AbortError"),
            );
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          nativeResponse = await Promise.race([
            CapacitorHttp.request(request),
            abortPromise,
          ]);
        } finally {
          if (onAbort) {
            signal.removeEventListener("abort", onAbort);
          }
        }
      } else {
        nativeResponse = await CapacitorHttp.request(request);
      }
      const response = toResponse(nativeResponse);
      return await settleAuthenticatedResponse(response);
    }

    await beforeDispatch?.();
    assertEffectCurrent();
    const response = await fetchWithWebTimeout(url, {
      ...fetchOptions,
      credentials: options.credentials ?? "include",
      headers: mergedHeaders,
    }, requestTimeoutMs ?? webFetchTimeoutMsForPath(path));
    return await settleAuthenticatedResponse(response);
  } catch (error) {
    recordApiRequestMetric(null);
    throw error;
  } finally {
    trackEnd?.();
  }
}

export interface KaiHomeSparkPoint {
  t: number;
  p: number;
}

export interface KaiHomeHero {
  total_value: number | null;
  day_change_value: number | null;
  day_change_pct: number | null;
  sparkline_points: KaiHomeSparkPoint[];
  as_of: string | null;
  source_tags: string[];
  degraded: boolean;
  holdings_count?: number | null;
  portfolio_value_bucket?: string | null;
}

export interface KaiHomeWatchlistItem {
  symbol: string;
  symbol_quality?: string;
  company_name: string;
  price: number | null;
  change_pct: number | null;
  volume: number | null;
  market_cap: number | null;
  sector?: string | null;
  recommendation: string;
  recommendation_detail?: string | null;
  source_tags: string[];
  degraded: boolean;
  as_of: string | null;
}

export type KaiUsdInrRate = {
  base: "USD";
  quote: "INR";
  /** Rupees per dollar. */
  rate: number;
  /** Day the rate was quoted (ISO date). */
  as_of: string | null;
  stale: boolean;
};

export interface KaiMarketCompanyFacts {
  symbol: string;
  market?: "US" | "IN";
  provider_symbol?: string;
  currency?: string | null;
  partial?: boolean;
  market_cap?: number | null;
  pe_ratio?: number | null;
  pb_ratio?: number | null;
  /** Total debt / equity as a multiple, not a percentage. */
  debt_to_equity?: number | null;
  summary?: string | null;
  financial_period_end?: string | null;
  ratio_basis?: string | null;
  source?: string | null;
  retrieved_at?: string | null;
  stale?: boolean;
  unavailable?: boolean;
}

export interface KaiHomeRenaissanceItem {
  symbol: string;
  input_symbol?: string | null;
  quote_symbol?: string | null;
  company_name: string;
  sector?: string | null;
  tier?: string | null;
  tier_rank?: number | null;
  conviction_weight?: number | null;
  recommendation_bias?: string | null;
  investment_thesis?: string | null;
  fcf_billions?: number | null;
  company_facts?: KaiMarketCompanyFacts;
  price: number | null;
  change_pct: number | null;
  volume: number | null;
  market_cap: number | null;
  source_tags: string[];
  degraded: boolean;
  alias_repaired?: boolean;
  quote_provider?: string | null;
  quoted_at?: string | null;
  quote_status?: string | null;
  filtered_out_reason?: string | null;
  as_of: string | null;
}

export interface KaiHomePickSource {
  id: string;
  label: string;
  kind: "default" | "ria";
  state: "ready" | "pending" | "unavailable";
  is_default: boolean;
  share_status?: string | null;
  share_origin?: string | null;
  share_granted_at?: string | null;
}

export interface KaiStockPreviewQuote {
  price: number | null;
  currency?: string | null;
  change_pct: number | null;
  as_of: string | null;
  company_name: string;
  sector?: string | null;
  market_cap?: number | null;
  volume?: number | null;
  source_tags: string[];
  degraded: boolean;
}

export interface KaiStockPreviewListMatch {
  in_list: boolean;
  source_id: string;
  label: string;
  company_name?: string | null;
  sector?: string | null;
  tier?: string | null;
  tier_rank?: number | null;
  conviction_weight?: number | null;
  recommendation_bias?: string | null;
  investment_thesis?: string | null;
  fcf_billions?: number | null;
}

export interface KaiStockPreviewAdvisorSummary {
  source_id: string;
  source_label: string;
  kind: "default" | "ria";
  state: "ready" | "pending" | "unavailable";
  package_note?: string | null;
  top_pick_count: number;
  avoid_count: number;
  screening_section_count: number;
  screening_row_count: number;
  ticker_status:
    | "included"
    | "excluded"
    | "screened"
    | "not_listed"
    | "pending"
    | "unavailable";
  avoid_reason?: string | null;
  resolved_with_fallback: boolean;
}

export interface KaiStockPreviewResponse {
  symbol: string;
  active_pick_source: string;
  pick_sources: KaiHomePickSource[];
  quote: KaiStockPreviewQuote;
  list_match: KaiStockPreviewListMatch;
  advisor_summary?: KaiStockPreviewAdvisorSummary | null;
}

export interface KaiHomeMover {
  symbol: string;
  market_cap?: number | null;
  currency?: string | null;
  company_name: string;
  price: number | null;
  change_pct: number | null;
  volume: number | null;
  source_tags: string[];
  degraded: boolean;
  as_of: string | null;
  /**
   * Optional real recent daily-close series (chronological). When absent
   * the UI must not invent a chart shape.
   */
  sparkline?: number[] | null;
}

export interface KaiHomeMovers {
  gainers: KaiHomeMover[];
  losers: KaiHomeMover[];
  active: KaiHomeMover[];
  as_of: string | null;
  source_tags: string[];
  degraded: boolean;
  stale?: boolean;
  /** India only: how many large NSE stocks the movers were ranked from. */
  universe_size?: number | null;
}

export interface KaiHomeSectorItem {
  sector: string;
  change_pct: number | null;
  change_1w_pct?: number | null;
  period_start_1d?: string | null;
  period_start_1w?: string | null;
  period_end?: string | null;
  basis?: string | null;
  as_of: string | null;
  source_tags: string[];
  degraded: boolean;
}

export interface KaiHomeNewsItem {
  symbol: string;
  title: string;
  summary?: string | null;
  image_url?: string | null;
  image_thumbnail_url?: string | null;
  /** The publisher's mark, for feeds that carry no article image (India). */
  source_logo_url?: string | null;
  url: string;
  published_at: string;
  source_name: string;
  provider: string;
  sentiment_hint?: string | null;
  degraded: boolean;
}

export interface KaiMarketNewsPage {
  items: KaiHomeNewsItem[];
  next_cursor: string | null;
  has_more: boolean;
  snapshot_id: string;
  generated_at: string;
  stale: boolean;
  cache: {
    tier: "memory" | "postgres" | "live";
    age_seconds: number;
    hit: boolean;
  };
  provider_status: Record<string, string>;
}

export interface KaiHomeSignal {
  id: string;
  title: string;
  summary: string;
  confidence: number;
  source_tags: string[];
  supporting_items?: Array<{
    symbol: string;
    company_name?: string;
  }>;
  degraded: boolean;
}

export interface KaiHomeOverviewItem {
  symbol?: string;
  label: string;
  value: string | number | null;
  delta_pct: number | null;
  as_of: string | null;
  /** Provider quote time is as_of; retrieval time does not establish freshness. */
  retrieved_at?: string | null;
  is_delayed?: boolean;
  quote_delay_minutes?: number | null;
  market_state?: "open" | "closed" | null;
  source: string;
  degraded: boolean;
  /**
   * Optional real intraday series (chronological closes) for an honest
   * sparkline. When absent the UI must not invent a chart shape.
   */
  sparkline?: number[] | null;
  sparkline_points?: Array<{ t: number; p: number }> | null;
}

export interface KaiHomeSpotlightItem {
  symbol: string;
  company_name: string;
  price: number | null;
  change_pct: number | null;
  recommendation: string;
  recommendation_detail?: string | null;
  recommendation_source?: string | null;
  story?: string | null;
  confidence?: number | null;
  headline?: string | null;
  headline_url?: string | null;
  headline_source?: string | null;
  source_tags: string[];
  as_of: string | null;
  degraded: boolean;
}

export interface KaiHomeThemeItem {
  title: string;
  subtitle: string;
  symbol?: string;
  change_pct?: number | null;
  headline?: string | null;
  source_tags: string[];
  degraded: boolean;
}

export interface KaiHomeMeta {
  stale: boolean;
  stale_reason?: string;
  cache_age_seconds: number;
  cache_tier?: "memory" | "postgres" | "live";
  cache_hit?: boolean;
  warm_source?: "startup" | "unlock" | "request";
  market_mode?: "baseline" | "personalized";
  baseline_cache_tier?: "memory" | "postgres" | "live" | null;
  personalized_cache_tier?: "memory" | "postgres" | "live" | null;
  provider_cooldowns?: Record<string, number>;
  provider_status: Record<string, string>;
  symbol_quality?: {
    requested_count: number;
    accepted_count: number;
    filtered_count: number;
  };
  filtered_symbols?: Array<{
    input_symbol: string;
    normalized_symbol: string;
    reason: string;
    trust_tier: string;
  }>;
}

export interface KaiHomeInsightsV2 {
  layout_version?: string;
  user_id?: string;
  generated_at?: string;
  stale?: boolean;
  stale_reason?: string;
  cache_age_seconds?: number;
  provider_status?: Record<string, string>;
  hero?: KaiHomeHero;
  watchlist?: KaiHomeWatchlistItem[];
  pick_sources?: KaiHomePickSource[];
  active_pick_source?: string;
  pick_rows?: KaiHomeRenaissanceItem[];
  renaissance_list?: KaiHomeRenaissanceItem[];
  movers?: KaiHomeMovers;
  sector_rotation?: KaiHomeSectorItem[];
  news_tape?: KaiHomeNewsItem[];
  signals?: KaiHomeSignal[];
  meta?: KaiHomeMeta;
  // Backward-compatible fields still supported during transition.
  market_overview?: KaiHomeOverviewItem[];
  spotlights?: KaiHomeSpotlightItem[];
  themes?: KaiHomeThemeItem[];
}

export interface KaiDashboardProfilePick {
  symbol: string;
  company_name: string;
  sector?: string | null;
  tier?: string | null;
  conviction_weight: number;
  price?: number | null;
  change_percent?: number | null;
  recommendation_bias?: string | null;
  rationale: string;
  source_tags: string[];
  degraded: boolean;
  as_of?: string | null;
}

export interface KaiDashboardProfilePicksResponse {
  user_id: string;
  generated_at: string;
  risk_profile: string;
  picks: KaiDashboardProfilePick[];
  context?: Record<string, unknown>;
}

export interface AccountIdentity {
  user_id?: string;
  display_name?: string | null;
  email?: string | null;
  phone_number?: string | null;
  photo_url?: string | null;
  email_verified?: boolean;
  phone_verified?: boolean;
  source?: string | null;
  last_synced_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface AccountPhoneClaimResponse {
  success: boolean;
  user_id: string;
  identity: AccountIdentity | null;
  phone_verified: boolean;
  phone_session_cleanup?: string;
}

export interface AccountPhoneTestStartResponse {
  success: boolean;
  eligible: boolean;
  verification_id?: string;
  reason?: string;
}

/**
 * The web route's answer for a consent call the native plugin rejected: the server's own
 * status and code, or 504 when no answer came back, so nobody mistakes "lost" for "refused".
 */
function nativeConsentFailure(error: unknown, context: string): Response {
  const { message: text, code } = (error ?? {}) as { message?: unknown; code?: unknown };
  const status = Number(/HTTP Error: ([45]\d{2})\b/.exec(String(text ?? ""))?.[1] ?? 504);
  const { message } = sanitizeErrorMessage(error, status, context);
  return new Response(
    JSON.stringify({ error: message, ...(typeof code === "string" && code ? { code } : {}) }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

/**
 * API Service for platform-aware API calls
 */
export class ApiService {
  private static readonly appReviewModeSessions = new Map<string, Promise<{ token: string }>>();

  private static routingHostingBurstCache: {
    key: string;
    fnRef: unknown;
    expiresAt: number;
    value: PersonalAgentStatus;
  } | null = null;

  static clearRoutingHostingBurstCache(): void {
    ApiService.routingHostingBurstCache = null;
  }

  private static readonly dashboardProfilePicksInflight = new Map<
    string,
    Promise<KaiDashboardProfilePicksResponse>
  >();

  private static dashboardProfilePicksKey(data: {
    userId: string;
    symbols?: string[];
    limit?: number;
  }): string {
    const symbolsKey =
      Array.isArray(data.symbols) && data.symbols.length > 0
        ? [...data.symbols]
            .map((symbol) =>
              String(symbol || "")
                .trim()
                .toUpperCase(),
            )
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b))
            .join(",")
        : "default";
    const limit =
      typeof data.limit === "number" && Number.isFinite(data.limit)
        ? data.limit
        : 3;
    return `${data.userId}:${symbolsKey}:${limit}`;
  }

  // ==================== Auth Helpers ====================

  /**
   * Get auth headers for API requests.
   *
   * SECURITY: Token must be passed explicitly from useVault() hook.
   * Never reads from sessionStorage (XSS protection).
   *
   * @param vaultOwnerToken - The VAULT_OWNER token (optional, for protected routes)
   * @returns HeadersInit object with Authorization header if token provided
   */
  static getAuthHeaders(vaultOwnerToken?: string): HeadersInit {
    return vaultOwnerToken
      ? { Authorization: `Bearer ${vaultOwnerToken}` }
      : {};
  }

  /**
   * Get the vault owner token.
   *
   * DEPRECATED: Use useVault() hook directly in components.
   * This method exists only for backward compatibility.
   *
   * @returns null - Token should be passed explicitly from useVault()
   */
  static getVaultOwnerToken(): string | null {
    console.warn(
      "[ApiService] getVaultOwnerToken() is deprecated. Use useVault() hook and pass token explicitly.",
    );
    return null;
  }

  /**
   * Platform-aware fetch wrapper (exposed for other services)
   * Automatically adds base URL and common headers
   */
  static async apiFetch(
    path: string,
    options: ApiFetchOptions = {},
  ): Promise<Response> {
    return apiFetch(path, options);
  }

  /**
   * Platform-aware fetch wrapper for Streaming/SSE
   * Returns the raw Response object for stream consumption.
   */
  static async apiFetchStream(
    path: string,
    options: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(options.headers);
    headers.set("Accept", "text/event-stream");
    return apiFetch(path, {
      ...options,
      headers,
    }, true);
  }

  /**
   * Get direct backend URL (bypassing proxy)
   */
  static getDirectBackendUrl(): string {
    return getDirectBackendUrl();
  }

  static async composeKaiVoiceReply(data: {
    userId: string;
    vaultOwnerToken: string;
    transcript: string;
    response: Record<string, unknown>;
    appState?: AppRuntimeState;
    context?: Record<string, unknown>;
    structuredContext?: unknown;
    turnId?: string;
    responseId?: string;
    mode?: string;
    actionId?: string | null;
    slots?: Record<string, unknown>;
    guards?: string[];
    replyStrategy?: string;
    clarification?: Record<string, unknown> | null;
    actionCompletion?: string | null;
    actionResult?: Record<string, unknown> | null;
    memoryShort?: unknown[];
    memoryRetrieved?: unknown[];
    voiceTurnId?: string;
    signal?: AbortSignal;
  }): Promise<Response> {
    return apiFetch("/api/kai/voice/compose", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
        ...(data.voiceTurnId ? { "X-Voice-Turn-Id": data.voiceTurnId } : {}),
      },
      body: JSON.stringify({
        user_id: data.userId,
        transcript: data.transcript,
        response: data.response,
        app_state: data.appState,
        context: data.context || {},
        context_structured: data.structuredContext || {},
        turn_id: data.turnId,
        response_id: data.responseId,
        mode: data.mode,
        action_id: data.actionId,
        slots: data.slots || {},
        guards: data.guards || [],
        reply_strategy: data.replyStrategy,
        clarification: data.clarification ?? null,
        action_completion: data.actionCompletion ?? null,
        action_result: data.actionResult ?? null,
        memory_short: data.memoryShort || [],
        memory_retrieved: data.memoryRetrieved || [],
      }),
      signal: data.signal,
    });
  }

  static async planOneVoiceIntent(data: {
    userId: string;
    vaultOwnerToken: string;
    transcript: string;
    context?: Record<string, unknown>;
    appState?: AppRuntimeState;
    plannerV2?: {
      turnId: string;
      transcriptFinal: string;
      structuredContext?: unknown;
      memoryShort?: unknown[];
      memoryRetrieved?: unknown[];
    };
    voiceTurnId?: string;
    signal?: AbortSignal;
  }): Promise<Response> {
    return apiFetch("/api/one/voice/plan", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
        ...(data.voiceTurnId ? { "X-Voice-Turn-Id": data.voiceTurnId } : {}),
      },
      body: JSON.stringify({
        user_id: data.userId,
        transcript: data.transcript,
        context: data.context || {},
        app_state: data.appState,
        turn_id: data.plannerV2?.turnId,
        transcript_final: data.plannerV2?.transcriptFinal,
        context_structured: data.plannerV2?.structuredContext,
        memory_short: data.plannerV2?.memoryShort || [],
        memory_retrieved: data.plannerV2?.memoryRetrieved || [],
      }),
      signal: data.signal,
    });
  }

  static async beginByocAuthorize(input: {
    projectId: string;
    filesEnabled?: boolean;
  }): Promise<{ authUrl: string }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/authorize/begin", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ projectId: input.projectId, filesEnabled: input.filesEnabled ?? false }),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const detail = payload?.detail;
      if (detail?.code === "BYOC_UNAVAILABLE") {
        throw new Error("Cloud setup is unavailable in this environment. Your existing setup is unchanged.");
      }
      if (["FILES_SETUP_UNAVAILABLE", "FILES_RECOVERY_CONTRACT_UNAVAILABLE", "POD_ASSIGNMENT_PRESERVED", "INVALID_PROJECT_ID"].includes(detail?.code)) {
        const reason = detail.message ?? detail.reason;
        if (typeof reason === "string" && reason.length <= 240) throw new Error(reason);
      }
      throw new Error("BYOC_AUTHORIZE_BEGIN_FAILED");
    }
    return response.json();
  }

  static async completeByocAuthorize(input: {
    code: string;
    state: string;
  }): Promise<{ jobId: string; projectId: string; status: "running" }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/authorize/complete", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(input),
    });
    if (!response.ok) throw new Error("BYOC_AUTHORIZE_FAILED");
    return response.json();
  }

  static async checkByocProject(projectId: string): Promise<{
    projectId: string;
    valid: boolean;
    available: boolean | null;
    reason: string;
  }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/project/check", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ projectId }),
    });
    if (!response.ok) throw new Error("BYOC_CHECK_FAILED");
    return response.json();
  }

  static async planByocProject(input: {
    projectId: string;
    displayName?: string;
    parentType?: "organization" | "folder";
    parentId?: string;
  }): Promise<{
    guided: {
      mode: string;
      projectId: string;
      consoleUrl: string;
      cliCommand: string;
      billingNote: string;
      whatHushhGets: string;
    };
    delegated: Record<string, string>;
  }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/project/plan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        projectId: input.projectId,
        displayName: input.displayName ?? "",
        parentType: input.parentType ?? null,
        parentId: input.parentId ?? "",
      }),
    });
    if (!response.ok) throw new Error("BYOC_PLAN_FAILED");
    return response.json();
  }

  static async suggestByocProject(): Promise<{
    projectId: string;
    displayName: string;
    editable: boolean;
    rationale: string;
    creationModes: string[];
    filesAvailable?: boolean;
  }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/project/suggest", {
      method: "GET",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error("BYOC_SUGGESTION_UNAVAILABLE");
    return response.json();
  }

  static async saveByocProject(input: {
    projectId: string;
    region?: string;
    bootstrapServiceAccountId?: string;
  }): Promise<{
    projectId: string;
    region: string;
    bootstrapServiceAccount: string;
    authorized: boolean;
    hushhCaller: string;
    nextStep: string;
  }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/project/save", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        projectId: input.projectId,
        region: input.region ?? "us-central1",
        bootstrapServiceAccountId: input.bootstrapServiceAccountId ?? "one-bootstrap",
      }),
    });
    if (!response.ok) throw new Error("BYOC_SAVE_FAILED");
    return response.json();
  }

  static async getByocSetupStatus(): Promise<{
    status: "none" | "running" | "recorded" | "failed";
    stage: string;
    stages: Array<{ stage: string; at: string; enabled?: boolean }>;
    projectId: string;
    jobId?: string; // the record's job ("" when none); absent from an older hub
    errorCode: string | null;
    errorMessage: string | null;
    stale: boolean;
    updatedAt: string | null;
  }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/setup/status", {
      method: "GET",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error("BYOC_SETUP_STATUS_FAILED");
    return response.json();
  }

  static async getByocAuthorizationInstructions(): Promise<{
    projectId: string;
    bootstrapServiceAccount: string;
    hushhCaller: string;
    disclosure: {
      grants_to_bootstrap_sa?: Array<{ role: string; why: string; scope?: string }>;
      grants_to_hushh?: Array<{ role: string; on: string; why: string }>;
      hushh_never_receives?: string[];
      revocation?: string;
    };
    script: string;
    scriptFilename: string;
    revokeCommand: string;
    authorized: boolean;
  }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/authorize/instructions", {
      method: "GET",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error("BYOC_AUTHORIZATION_INSTRUCTIONS_FAILED");
    return response.json();
  }

  /** Connect Azure (contract: azure-byoc-contract.ts): the setup sign-in, optionally for one subscription. */
  static async beginAzureByocAuthorize(input: { subscriptionId?: string; filesEnabled?: boolean } = {}): Promise<AzureByoc.AzureAuthorizationStart> {
    const body = { ...(input.subscriptionId ? { subscriptionId: input.subscriptionId } : {}),
      ...(input.filesEnabled !== undefined ? { filesEnabled: input.filesEnabled } : {}) };
    return AzureByoc.parseAzureAuthorizationStart(await ApiService.postAzureByoc("authorize/begin", body, "AZURE_AUTHORIZE_BEGIN_FAILED"));
  }

  static async completeAzureByocAuthorize(input: { code: string; state: string }): Promise<AzureByoc.AzureAuthorizeCompletion> {
    const body = { code: input.code, state: input.state };
    return AzureByoc.parseAzureAuthorizeCompletion(await ApiService.postAzureByoc("authorize/complete", body, "AZURE_AUTHORIZE_COMPLETE_FAILED"));
  }

  static async beginAzureByocUpgrade(): Promise<AzureByoc.AzureAuthorizationStart> {
    return AzureByoc.parseAzureAuthorizationStart(await ApiService.postAzureByoc("upgrade/begin", {}, "AZURE_UPGRADE_BEGIN_FAILED"));
  }

  /** The owner-approved rebuild of an Azure hosting space Microsoft removed. */
  static async beginAzureByocRebuild(): Promise<AzureByoc.AzureAuthorizationStart> {
    return AzureByoc.parseAzureAuthorizationStart(await ApiService.postAzureByoc("rebuild/begin", {}, "AZURE_REBUILD_BEGIN_FAILED"));
  }

  /** What the hub's standing read says about this owner's Azure hosting space. */
  static async getAzureHosting(options?: { signal?: AbortSignal }): Promise<AzureByoc.AzureHosting> {
    return AzureByoc.parseAzureHosting(await ApiService.postAzureByoc("hosting", null, "AZURE_HOSTING_UNAVAILABLE", options?.signal));
  }

  /** One Azure route; a null body is a GET. */
  private static async postAzureByoc(path: AzureByoc.AzureByocPath, body: Record<string, string | boolean> | null, failure: AzureByoc.AzureByocFailure, signal?: AbortSignal): Promise<unknown> {
    const token = await ApiService.getFirebaseToken();
    const auth: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    const response = await apiFetch(`/api/one/runtime/byoc/azure/${path}`, body === null ? { method: "GET", headers: auth, signal }
      : { method: "POST", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify(body) });
    return AzureByoc.readAzureByocResponse(response, failure);
  }

  static async selectHostedCloud(): Promise<{
    deploymentTarget: string;
    assurance: string;
    migratable: boolean;
    nextStep: string;
  }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/hosted/select", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({}),
    });
    if (!response.ok) throw new Error("HOSTED_SELECT_FAILED");
    return response.json();
  }

  static async getHostedUmbrellaCellsStatus(options?: {
    signal?: AbortSignal;
  }): Promise<HostedUmbrellaCellsStatus> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/hosted/cells/status", {
      method: "GET",
      cache: "no-store",
      signal: options?.signal,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error("HOSTED_CELLS_STATUS_UNAVAILABLE");
    return parseHostedUmbrellaCellsStatus(await response.json());
  }

  static async getHostedAzureMigrationStatus(options?: {
    signal?: AbortSignal;
  }): Promise<HostedAzureMigrationStatus> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/hosted/azure/migrate/status", {
      method: "GET",
      cache: "no-store",
      signal: options?.signal,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error("HOSTED_MIGRATION_STATUS_UNAVAILABLE");
    return parseHostedAzureMigrationStatus(await response.json());
  }

  static async migrateToHostedAzure(options?: {
    cellId?: string;
    allowFreshPodLog?: boolean;
    isEffectCurrent?: () => boolean;
  }): Promise<HostedAzureMigrationResult> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/hosted/azure/migrate", {
      method: "POST",
      isEffectCurrent: options?.isEffectCurrent,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        ...(options?.cellId ? { cellId: options.cellId } : {}),
        ...(options?.allowFreshPodLog ? { allowFreshPodLog: true } : {}),
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(
        extractHostedMigrationErrorMessage(payload, "Could not move your pod right now. Your current setup is unchanged."),
      );
    }
    return parseHostedAzureMigrationResult(payload);
  }

  static async getHostedSourceRetirementStatus(options?: {
    signal?: AbortSignal;
  }): Promise<HostedSourceRetirementStatus> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/hosted/source-retirement/status", {
      method: "GET",
      cache: "no-store",
      signal: options?.signal,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error("HOSTED_SOURCE_RETIREMENT_UNAVAILABLE");
    return parseHostedSourceRetirementStatus(await response.json());
  }

  static async confirmHostedSourceRetirement(options?: {
    placementId?: string;
    isEffectCurrent?: () => boolean;
  }): Promise<HostedSourceRetirementStatus> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/byoc/hosted/source-retirement/confirm", {
      method: "POST",
      isEffectCurrent: options?.isEffectCurrent,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(options?.placementId ? { placementId: options.placementId } : {}),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(
        extractHostedMigrationErrorMessage(
          payload,
          "Could not confirm your new pod right now. Your safety window is unchanged.",
        ),
      );
    }
    return parseHostedSourceRetirementStatus(payload);
  }

  static async switchHostingMode(options: {
    target: "own_cloud";
    isEffectCurrent?: () => boolean;
  }): Promise<{
    hostingMode: string;
    detachedPriorHost: boolean;
  }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/hosting/switch", {
      method: "POST",
      isEffectCurrent: options.isEffectCurrent,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ target: options.target }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(
        extractHostedMigrationErrorMessage(
          payload,
          "Could not switch hosting right now. Your existing setup is unchanged.",
        ),
      );
    }
    ApiService.clearRoutingHostingBurstCache();
    return payload;
  }

  static async adoptPooledSandbox(options?: {
    allowCleanSlate?: boolean;
    removePriorCloudResources?: boolean;
    isEffectCurrent?: () => boolean;
  }): Promise<{
    status: string;
    hostingMode: string;
    deploymentTarget: string;
    hushhId: string;
    podUrl: string;
    detachedPriorHost: boolean;
    migrationMode?: string;
    syncedRecordCount?: number;
    backgroundCleanupQueued?: boolean;
  }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/pooled-sandbox/adopt", {
      method: "POST",
      isEffectCurrent: options?.isEffectCurrent,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        allowCleanSlate: options?.allowCleanSlate === true,
        ...(options?.removePriorCloudResources === true
          ? { removePriorCloudResources: true }
          : {}),
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(
        extractHostedMigrationErrorMessage(
          payload,
          "Could not switch to Hussh Private Sandbox right now. Your existing setup is unchanged.",
        ),
      );
    }
    ApiService.clearRoutingHostingBurstCache();
    try {
      const { snapshotValidatedAuthSessionPrincipal } = await import("@/lib/auth/session-owner");
      const principal = snapshotValidatedAuthSessionPrincipal();
      if (principal?.ownerId) {
        const ownerPod = await import("./owner-pod-endpoint");
        await ownerPod.clearPinnedPodEndpoint(principal.ownerId);
      }
    } catch {
      // Best-effort local pin refresh before re-admitting the newly adopted sandbox.
    }
    return payload;
  }

  static async selectManagedGeminiRuntime(isEffectCurrent?: () => boolean): Promise<{
    status: "ready";
    model: string;
    location: string;
    agentScheduled: boolean;
    agentReason: string;
  }> {
    const token = await this.getFirebaseToken();
    const response = await apiFetch("/api/one/runtime/managed/select", {
      method: "POST", isEffectCurrent,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({}),
    });
    if (!response.ok) throw new Error("MANAGED_RUNTIME_NOT_READY");
    return response.json();
  }

  // ==================== App Config ====================

  /**
   * Runtime app-review-mode config served from backend env (not frontend build env).
   *
   * Web: hits Next.js proxy route `/api/app-config/review-mode`
   * Native: hits backend directly (API_BASE points at backend)
   *
   * A production build never asks. Review mode on production is backend-only:
   * the App Store reviewer signs in like anyone else with a dedicated account,
   * so no reviewer affordance may render and the backend refuses regardless.
   */
  static async getAppReviewModeConfig(): Promise<{ enabled: boolean }> {
    if (resolveAppEnvironment() === "production") return { enabled: false };
    try {
      const response = await apiFetch("/api/app-config/review-mode", {
        method: "GET",
        cache: "no-store",
      });

      if (!response.ok) return { enabled: false };

      const data = (await response.json().catch(() => ({}))) as {
        enabled?: unknown;
      };

      return { enabled: data.enabled === true };
    } catch (error) {
      console.warn("[ApiService] getAppReviewModeConfig failed:", error);
      return { enabled: false };
    }
  }

  /**
   * One Live Voice readiness: the single server-owned flag the app reads to
   * decide which voice owner mounts. Never a build-time flag. Fails closed.
   *
   * Web: `/api/one/voice/readiness` through the Next.js proxy (forwards the
   * Firebase bearer). Native: backend directly.
   */
  static async getOneVoiceReadiness(): Promise<{
    enabled: boolean;
    status: "ready" | "disabled" | "not_configured" | "provider_unavailable";
    model: string | null;
    location: string | null;
    wsPath: string;
  }> {
    const closed = {
      enabled: false,
      status: "disabled" as const,
      model: null,
      location: null,
      wsPath: "/api/one/voice/live",
    };
    try {
      const authToken = await this.getFirebaseToken();
      if (!authToken) return closed;
      const response = await apiFetch("/api/one/voice/readiness?playback=1", {
        method: "GET",
        cache: "no-store",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!response.ok) return closed;
      const data = (await response.json().catch(() => ({}))) as {
        enabled?: unknown;
        status?: unknown;
        model?: unknown;
        location?: unknown;
        ws_path?: unknown;
      };
      const status = data.status;
      return {
        enabled: data.enabled === true,
        status:
          status === "ready" ||
          status === "disabled" ||
          status === "not_configured" ||
          status === "provider_unavailable"
            ? status
            : "disabled",
        model: typeof data.model === "string" ? data.model : null,
        location: typeof data.location === "string" ? data.location : null,
        wsPath: typeof data.ws_path === "string" ? data.ws_path : "/api/one/voice/live",
      };
    } catch (error) {
      console.warn("[ApiService] getOneVoiceReadiness failed:", error);
      return closed;
    }
  }

  static async authorizeTrustedDevice(data: {
    redirect_uri: string;
    code_challenge: string;
    code_challenge_method: string;
    device_public_key: string;
    device_name: string;
    platform: string;
    state: string;
    replaces_device_id?: string;
    vault_handoff_public_key?: string;
  }): Promise<Response> {
    const authToken = await this.getFirebaseToken();
    if (!authToken) {
      return new Response(
        JSON.stringify({ error: "Missing Firebase ID token" }),
        {
          status: 401,
        },
      );
    }
    return apiFetch("/api/account/trusted-device-authorizations", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(data),
    });
  }

  /** Approve one desktop sign-in; returns the one-time code for the app on this computer. */
  static async approveDesktopSignIn(codeChallenge: string): Promise<string> {
    const authToken = await this.getFirebaseToken();
    const response = await apiFetch("/api/auth/desktop/approve", {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken ?? ""}` },
      cache: "no-store",
      body: JSON.stringify({ code_challenge: codeChallenge }),
    });
    const body = await response.json().catch(() => null);
    if (response.ok && typeof body?.code === "string") return body.code;
    if (response.status === 404) throw new Error("Desktop sign-in is not available here.");
    throw new Error(
      typeof body?.detail?.message === "string"
        ? body.detail.message
        : "Couldn’t approve this sign-in. Try again.",
    );
  }

  static async attachTrustedDeviceVaultHandoff(
    authorizationId: string,
    data: {
      vault_handoff_wrapped_key: string;
      vault_handoff_iv: string;
      vault_handoff_tag: string;
      vault_handoff_sender_public_key: string;
      vault_handoff_alg: "X25519-AES256-GCM";
      vault_handoff_vault_key_hash: string;
      vault_handoff_wrapper_id: string;
      vault_handoff_rp_id: string;
    },
  ): Promise<Response> {
    const authToken = await this.getFirebaseToken();
    if (!authToken) {
      return new Response(
        JSON.stringify({ error: "Missing Firebase ID token" }),
        {
          status: 401,
        },
      );
    }
    return apiFetch(
      `/api/account/trusted-device-authorizations/${encodeURIComponent(authorizationId)}/vault-handoff`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(data),
      },
    );
  }

  static async listTrustedDevices(options?: { signal?: AbortSignal; isCurrentOwner?: () => boolean } | (() => boolean)): Promise<Response> {
    const isCurrentOwner = typeof options === "function" ? options : options?.isCurrentOwner;
    const signal = typeof options === "function" ? undefined : options?.signal;
    signal?.throwIfAborted();
    const authToken = await this.getFirebaseToken();
    if (isCurrentOwner && !isCurrentOwner()) return new Response(null, { status: 409 });
    if (!authToken) {
      return new Response(
        JSON.stringify({ error: "Missing Firebase ID token" }),
        {
          status: 401,
        },
      );
    }
    return apiFetch("/api/account/trusted-devices", {
      method: "GET",
      isEffectCurrent: isCurrentOwner,
      headers: { Authorization: `Bearer ${authToken}` },
      cache: "no-store",
      signal,
    });
  }

  static async revokeTrustedDevice(deviceId: string, isCurrentOwner?: () => boolean, proof?: import("./phone-recovery-service").DeviceRevocationProof): Promise<Response> {
    const authToken = await this.getFirebaseToken();
    if (isCurrentOwner && !isCurrentOwner()) return new Response(null, { status: 409 });
    if (!authToken) {
      return new Response(
        JSON.stringify({ error: "Missing Firebase ID token" }),
        {
          status: 401,
        },
      );
    }
    return apiFetch(
      `/api/account/trusted-devices/${encodeURIComponent(deviceId)}`,
      {
        method: "DELETE",
        authRefreshRetry: "never",
        isEffectCurrent: isCurrentOwner,
        headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
        ...(proof ? { body: JSON.stringify(proof) } : {}),
        signal: AbortSignal.timeout(30_000),
      },
    );
  }

  static async pruneWebTrustedDevices(
    keepDeviceId: string | null,
    isCurrentOwner?: () => boolean,
  ): Promise<Response> {
    const authToken = await this.getFirebaseToken();
    if (isCurrentOwner && !isCurrentOwner()) return new Response(null, { status: 409 });
    if (!authToken) {
      return new Response(
        JSON.stringify({ error: "Missing Firebase ID token" }),
        {
          status: 401,
        },
      );
    }
    return apiFetch("/api/account/trusted-devices/prune-web", {
      method: "POST",
      authRefreshRetry: "never",
      isEffectCurrent: isCurrentOwner,
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(keepDeviceId ? { keepDeviceId } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  }

  /**
   * Request a backend-minted Firebase custom token for reviewer login.
   * Only available when app-review mode is enabled server-side, and never
   * from a production build (the backend refuses there too).
   */
  static async createAppReviewModeSession(
    subject: "reviewer" = "reviewer",
    options?: { smokePassphrase?: string | null; reviewerUid?: string | null },
  ): Promise<{ token: string }> {
    if (resolveAppEnvironment() === "production") {
      throw new Error("Reviewer login unavailable");
    }
    const identityKey = `${subject}:${options?.reviewerUid ?? "default"}`;
    const existing = this.appReviewModeSessions.get(identityKey);
    if (existing) return existing;

    const request = (async () => {
      const response = await apiFetch("/api/app-config/review-mode/session", {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          subject,
          smoke_passphrase:
            typeof options?.smokePassphrase === "string" &&
            options.smokePassphrase.trim().length > 0
              ? options.smokePassphrase
              : undefined,
          reviewer_uid:
            typeof options?.reviewerUid === "string" &&
            options.reviewerUid.trim().length > 0
              ? options.reviewerUid.trim()
              : undefined,
        }),
      });

      const payload = (await response.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      if (!response.ok) {
        const msg =
          (typeof payload.error === "string" && payload.error) ||
          (typeof payload.detail === "string" && payload.detail) ||
          "Reviewer login unavailable";
        throw new Error(msg);
      }

      const token = payload.token;
      if (typeof token !== "string" || token.length === 0) {
        throw new Error("Invalid reviewer session token");
      }

      return { token };
    })();

    this.appReviewModeSessions.set(identityKey, request);
    try {
      return await request;
    } finally {
      this.appReviewModeSessions.delete(identityKey);
    }
  }

  // ==================== Auth ====================

  /** Email login is web-only until native transport/return paths are accepted. */
  static async emailAuthRequest<T>(action: "capabilities" | "request" | "verify" | "enroll",
    body?: Record<string, string | boolean>): Promise<T> {
    if (Capacitor.isNativePlatform()) {
      throw new Error("Email sign-in is currently available in the web app.");
    }
    const response = await apiFetch(`/api/auth/email/${action}`, {
      method: action === "capabilities" ? "GET" : "POST",
      cache: "no-store",
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const parsed = await response.json().catch(() => ({}));
    const payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    if (!response.ok || response.status === 202) {
      const { EmailAuthRequestError } = await import("@/lib/auth/email-auth-contracts");
      throw new EmailAuthRequestError(
        typeof payload.error === "string" ? payload.error : "email_auth_unavailable",
        typeof payload.message === "string" ? payload.message : "Email sign-in is unavailable. Try again.",
        response.status,
      );
    }
    const opaque = (value: unknown) => typeof value === "string" && value.length >= 20 && value.length <= 4096;
    const { parseAccountRegistrationRecovery } = await import("@/lib/auth/account-registration");
    const recovery = action === "verify" && payload.status === "registration_required"
      ? parseAccountRegistrationRecovery(payload.registration) : null;
    const valid = action === "capabilities"
      ? typeof payload.enabled === "boolean" && typeof payload.microsoft === "boolean"
      : action === "request"
        ? payload.status === "accepted" && opaque(payload.challenge_id)
          && typeof payload.destination === "string" && payload.destination.length <= 254
          && typeof payload.expires_at === "string" && Number.isFinite(Date.parse(payload.expires_at))
          && typeof payload.resend_at === "number" && Number.isFinite(payload.resend_at)
        : (payload.status === "authenticated" && opaque(payload.custom_token))
          || (action === "verify" && recovery !== null &&
            (recovery.state !== "ready" || (typeof payload.enrollment_ticket === "string"
              && /^[A-Za-z0-9_-]{43,128}$/.test(payload.enrollment_ticket))));
    if (!valid) {
      const { EmailAuthRequestError } = await import("@/lib/auth/email-auth-contracts");
      throw new EmailAuthRequestError("invalid_auth_response", "Restart email sign-in and try again.", 502);
    }
    return payload as T;
  }

  /**
   * Create/update session (web-only Next.js httpOnly cookie route).
   * Native static builds authenticate directly against `consent-protocol`,
   * where `/api/auth/session` is intentionally not a backend route.
   */
  static async createSession(data: {
    userId: string;
    email: string;
    idToken?: string;
    displayName?: string;
    photoUrl?: string;
    emailVerified?: boolean;
    phoneNumber?: string;
  }): Promise<Response> {
    if (Capacitor.isNativePlatform()) {
      return new Response(null, { status: 204 });
    }
    return apiFetch("/api/auth/session", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /** Start enterprise SSO for a work email. Resolves the org server-side; no session needed. */
  static async startEnterpriseSso(email: string): Promise<{
    authorization_url: string;
    state: string;
    organization: { name: string };
  }> {
    // The callback must return to the origin the person started on (the app is served on several
    // hostnames); the backend only honours origins on its allowlist.
    const origin =
      typeof window !== "undefined" && window.location.origin.startsWith("http")
        ? window.location.origin
        : undefined;
    // POST with a body: a work email must not travel in a URL.
    const response = await apiFetch("/api/auth/sso/start", {
      method: "POST",
      cache: "no-store",
      body: JSON.stringify({ email: email.trim(), ...(origin ? { origin } : {}) }),
    });
    return readEnterpriseSsoResponse(response);
  }

  /** Redeem the one-time WorkOS code for a Firebase custom token. */
  static async exchangeEnterpriseSso(input: { code: string; state: string }): Promise<{
    custom_token: string;
    user_id: string;
    is_new_account: boolean;
    organization: { name: string };
  }> {
    const response = await apiFetch("/api/auth/sso/exchange", {
      method: "POST",
      cache: "no-store",
      body: JSON.stringify(input),
    });
    return readEnterpriseSsoResponse(response);
  }

  /** Ask the account authority for the first-account welcome; routine sign-ins skip. */
  static async notifyFirstWelcome(options?: { idToken?: string }): Promise<boolean> {
    if (shouldSkipFirstWelcomeForAutomation()) return false;

    try {
      const idToken = options?.idToken || (await this.getFirebaseToken());
      if (!idToken) return false;

      const response = await apiFetch("/api/account/welcome", {
        method: "POST",
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!response.ok) return false;
      const result = (await response.json().catch(() => null)) as { status?: string } | null;
      return result?.status === "sent";
    } catch {
      return false;
    }
  }

  static async refreshAccountIdentityShadow(
    idToken?: string,
    options?: { force?: boolean; requireSuccess?: boolean; verifiedPhoneNumber?: string; readOnly?: boolean },
  ): Promise<Response> {
    const firebaseIdToken = idToken || (await this.getFirebaseToken());
    if (!firebaseIdToken) {
      return new Response(
        JSON.stringify({ error: "Missing Firebase ID token" }),
        {
          status: 401,
        },
      );
    }

    const force = options?.force ?? true;
    const path = options?.readOnly === true
      ? "/api/account/identity"
      : options?.requireSuccess === true
      ? "/api/account/identity/refresh?require_success=true"
      : force
      ? "/api/account/identity/refresh"
      : "/api/account/identity/refresh?force=false";

    return apiFetch(path, {
      method: options?.readOnly ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
      },
      ...(!options?.readOnly && options?.verifiedPhoneNumber ? {
        body: JSON.stringify({ verified_phone_number: options.verifiedPhoneNumber }),
      } : {}),
    });
  }

  /**
   * Upload a user-chosen profile picture (small square data-URL, produced by
   * the client). Persists an app-owned avatar that survives Firebase syncs;
   * the returned identity's `photo_url` is the effective (custom) photo.
   */
  static async uploadAvatar(
    imageDataUrl: string,
    idToken?: string,
  ): Promise<{ success: boolean; identity: AccountIdentity | null }> {
    const firebaseIdToken = idToken || (await this.getFirebaseToken());
    if (!firebaseIdToken) {
      throw new Error("Missing Firebase ID token");
    }
    const response = await apiFetch("/api/account/avatar", {
      method: "POST",
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
      body: JSON.stringify({ image_data_url: imageDataUrl }),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      identity?: AccountIdentity | null;
      detail?: unknown;
      error?: unknown;
    };
    if (!response.ok) {
      const message =
        typeof payload.detail === "string"
          ? payload.detail
          : typeof payload.error === "string"
            ? payload.error
            : `Avatar upload failed with HTTP ${response.status}`;
      throw new Error(message);
    }
    return {
      success: payload.success === true,
      identity: payload.identity ?? null,
    };
  }

  /** Remove the custom profile picture and revert to the Firebase photo. */
  static async removeAvatar(
    idToken?: string,
  ): Promise<{ success: boolean; identity: AccountIdentity | null }> {
    const firebaseIdToken = idToken || (await this.getFirebaseToken());
    if (!firebaseIdToken) {
      throw new Error("Missing Firebase ID token");
    }
    const response = await apiFetch("/api/account/avatar", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    });
    const payload = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      identity?: AccountIdentity | null;
    };
    if (!response.ok) {
      throw new Error(`Avatar removal failed with HTTP ${response.status}`);
    }
    return {
      success: payload.success === true,
      identity: payload.identity ?? null,
    };
  }

  static async claimAccountPhone(
    phoneIdToken: string,
    idToken?: string,
    expectedUserId?: string,
    isCurrent?: () => boolean,
    authRefreshRetry?: "never",
  ): Promise<AccountPhoneClaimResponse> {
    const normalizedPhoneIdToken = String(phoneIdToken || "").trim();
    if (!normalizedPhoneIdToken) {
      throw new Error("Missing phone verification token");
    }

    const firebaseIdToken = idToken || (await this.getFirebaseToken());
    if (!firebaseIdToken) {
      throw new Error("Missing Firebase ID token");
    }

    const response = await apiFetch("/api/account/phone/claim", {
      method: "POST",
      isEffectCurrent: isCurrent,
      // A linked-deletion claim carries a one-time proof. Its owner must
      // reconcile an uncertain result rather than replay the mutation.
      authRefreshRetry,
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
      },
      body: JSON.stringify({
        phone_id_token: normalizedPhoneIdToken,
        expected_user_id: expectedUserId,
      }),
    });

    const payload = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (!response.ok) {
      const detail = payload.detail;
      const message =
        typeof detail === "object" &&
        detail !== null &&
        typeof (detail as Record<string, unknown>).message === "string"
          ? String((detail as Record<string, unknown>).message)
          : typeof detail === "string"
            ? detail
            : typeof payload.error === "string"
              ? payload.error
              : `Phone claim failed with HTTP ${response.status}`;
      const { ApiError } = await import("./api-client");
      throw new ApiError(message, response.status, payload);
    }

    return payload as unknown as AccountPhoneClaimResponse;
  }

  static phoneTransferRequest = <T>(path: string, idToken: string, body?: Record<string, unknown>): Promise<T> => requestPhoneTransfer<T>(apiFetch, path, idToken, body);

  static async startUatPhoneTestVerification(
    phoneNumber: string,
    idToken?: string,
    isCurrent?: () => boolean,
  ): Promise<AccountPhoneTestStartResponse> {
    const firebaseIdToken = idToken || (await this.getFirebaseToken());
    if (!firebaseIdToken) {
      return {
        success: false,
        eligible: false,
        reason: "missing_firebase_id_token",
      };
    }

    const response = await apiFetch("/api/account/phone/uat-test/start", {
      method: "POST",
      isEffectCurrent: isCurrent,
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
      },
      body: JSON.stringify({
        phone_number: phoneNumber,
      }),
    });
    const payload = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;

    if (!response.ok) {
      const { ApiError } = await import("./api-client");
      throw new ApiError("Phone verification is temporarily unavailable. Please retry.", response.status, payload);
    }

    if (
      !payload || typeof payload !== "object" || Array.isArray(payload) ||
      payload.success !== true || typeof payload.eligible !== "boolean" ||
      (payload.eligible && (
        typeof payload.verification_id !== "string" ||
        !AuthService.isUatPhoneTestVerificationId(payload.verification_id)
      ))
    ) {
      const { ApiError } = await import("./api-client");
      throw new ApiError("Phone verification is temporarily unavailable. Please retry.", 502,
        { code: "PHONE_TEST_START_INVALID_RESPONSE", response: payload });
    }
    return {
      success: true,
      eligible: payload.eligible,
      verification_id:
        typeof payload.verification_id === "string"
          ? payload.verification_id
          : undefined,
      reason: typeof payload.reason === "string" ? payload.reason : undefined,
    };
  }

  static async confirmUatPhoneTestVerification(
    phoneNumber: string,
    verificationCode: string,
    verificationId: string,
    idToken?: string,
    expectedUserId?: string,
    isCurrent?: () => boolean,
    authRefreshRetry?: "never",
  ): Promise<AccountPhoneClaimResponse> {
    const firebaseIdToken = idToken || (await this.getFirebaseToken());
    if (!firebaseIdToken) {
      throw new Error("Missing Firebase ID token");
    }

    const response = await apiFetch("/api/account/phone/uat-test/confirm", {
      method: "POST",
      isEffectCurrent: isCurrent,
      authRefreshRetry,
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
      },
      body: JSON.stringify({
        phone_number: phoneNumber,
        verification_code: verificationCode,
        verification_id: verificationId,
        expected_user_id: expectedUserId,
      }),
    });

    const payload = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (!response.ok) {
      const detail = payload?.detail;
      const message =
        typeof detail === "object" &&
        detail !== null &&
        typeof (detail as Record<string, unknown>).message === "string"
          ? String((detail as Record<string, unknown>).message)
          : typeof detail === "string"
            ? detail
            : typeof payload?.error === "string"
              ? payload.error
              : `UAT phone test verification failed with HTTP ${response.status}`;
      const { ApiError } = await import("./api-client");
      throw new ApiError(message, response.status, payload);
    }

    return payload as unknown as AccountPhoneClaimResponse;
  }

  /**
   * Delete session (logout)
   */
  static async deleteSession(idToken?: string | null): Promise<Response> {
    const headers: Record<string, string> = idToken ? { Authorization: `Bearer ${idToken}` } : {};
    return apiFetch("/api/auth/session", { method: "DELETE", headers });
  }

  /**
   * Confirm that a cached Firebase identity still represents a live account.
   * Run this before a forced refresh because Firebase collapses remote account
   * deletion into a generic `user-token-expired` client error, while the
   * backend can return the explicit `AUTH_ACCOUNT_NOT_FOUND` lifecycle code.
   */
  static async getAccountSessionStatus(idToken: string): Promise<Response> {
    return ApiService.getAccountLifecycleStatus("/api/account/session-status", idToken);
  }

  /** Side-effect-free outcome read; the captured deletion attempt owns settlement. */
  static async getAccountDeletionStatus(idToken: string): Promise<Response> {
    return ApiService.getAccountLifecycleStatus("/api/account/session-status", idToken, true);
  }

  static async getAccountRegistrationStatus(idToken: string): Promise<Response> {
    return ApiService.getAccountLifecycleStatus("/api/account/registration-status", idToken);
  }

  static async startFreshAccount(
    idToken: string,
    review: import("@/lib/auth/account-registration").AccountRegistrationReview,
    isCurrent: () => boolean,
  ): Promise<Response> {
    return apiFetch("/api/account/start-fresh", {
      method: "POST", timeoutMs: ACCOUNT_SESSION_STATUS_REQUEST_TIMEOUT_MS,
      cache: "no-store", isEffectCurrent: isCurrent, accountLifecycleOwnsAuthOutcome: true,
      headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json", [AUTH_REFRESH_RETRY_HEADER]: "1" },
      body: JSON.stringify({ previous_generation: review.previous_generation,
        cleanup_operation: review.cleanup_operation, enrollment_operation: review.enrollment_operation,
        accepted_review_digest: review.digest, confirmed: true }),
    });
  }

  static async getAccountCleanupStatus(idToken: string, operationId?: string): Promise<Response> {
    return ApiService.getAccountLifecycleStatus("/api/account/deletion-cleanup", idToken, true, operationId);
  }

  static async continueAccountCleanup(
    idToken: string,
    operation: { id: string; inventory_sha256: string },
    acceptLocalErasure: boolean,
    isCurrent: () => boolean,
  ): Promise<Response> {
    return apiFetch("/api/account/deletion-cleanup/continue", {
      method: "POST", timeoutMs: ACCOUNT_SESSION_STATUS_REQUEST_TIMEOUT_MS,
      cache: "no-store", isEffectCurrent: isCurrent,
      headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json", [AUTH_REFRESH_RETRY_HEADER]: "1" },
      body: JSON.stringify({ operation_id: operation.id, inventory_sha256: operation.inventory_sha256, accept_local_erasure: acceptLocalErasure }),
    });
  }

  private static async getAccountLifecycleStatus(
    path: "/api/account/session-status" | "/api/account/deletion-cleanup" | "/api/account/registration-status",
    idToken: string,
    accountLifecycleOwnsAuthOutcome = true,
    operationId?: string,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = globalThis.setTimeout(() => {
      controller.abort(
        new DOMException(
          "Account session validation timed out.",
          "TimeoutError",
        ),
      );
    }, ACCOUNT_SESSION_STATUS_REQUEST_TIMEOUT_MS);

    try {
      const target = operationId ? `${path}?operation_id=${encodeURIComponent(operationId)}` : path;
      return await apiFetch(target, {
        method: "GET",
        accountLifecycleOwnsAuthOutcome,
        cache: "no-store",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${idToken}`,
          "Cache-Control": "no-store",
          // Session validation owns its refresh/re-probe sequence so a generic
          // cached-token 401 cannot be collapsed into a terminal result here.
          [AUTH_REFRESH_RETRY_HEADER]: "1",
        },
      });
    } finally {
      globalThis.clearTimeout(timeout);
    }
  }

  // ==================== Consent ====================

  /**
   * Get session token for consent protocol
   */
  static async getSessionToken(data: {
    userId: string;
    scope: string;
    agentId?: string;
  }): Promise<Response> {
    const firebaseIdToken = await this.getFirebaseToken();
    if (!firebaseIdToken) {
      return new Response(
        JSON.stringify({ error: "Missing Firebase ID token" }),
        { status: 401 },
      );
    }
    return apiFetch("/api/consent/session-token", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
      },
      body: JSON.stringify(data),
    });
  }

  /**
   * Logout from consent protocol
   */
  static async consentLogout(data: { token: string }): Promise<Response> {
    return apiFetch("/api/consent/logout", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Approve pending consent
   * Requires VAULT_OWNER token for authentication.
   */
  static async approvePendingConsent(data: {
    token?: string;
    requestId?: string;
    userId: string;
    vaultOwnerToken: string;
    encryptedData?: string;
    encryptedIv?: string;
    encryptedTag?: string;
    wrappedExportKey?: string;
    wrappedKeyIv?: string;
    wrappedKeyTag?: string;
    senderPublicKey?: string;
    wrappingAlg?: string;
    connectorKeyId?: string;
    sourceContentRevision?: number;
    sourceManifestRevision?: number;
    durationHours?: number;
    modelProcessingAllowed?: boolean;
    exportEnvelope?: import("@/lib/consent/export-envelope-v2").ConsentExportEnvelopeSubmissionV2;
    beforeEffect?: () => Promise<void>;
    isEffectCurrent?: () => boolean;
  }): Promise<Response> {
    await data.beforeEffect?.();
    if (data.isEffectCurrent && !data.isEffectCurrent()) throw new Error("CONSENT_OWNER_CHANGED");
    const requestId = data.requestId || data.token;
    const vaultOwnerToken = data.vaultOwnerToken;
    trackEvent("consent_action_submitted", {
      action: "approve",
      result: "success",
    });

    if (!vaultOwnerToken) {
      const response = new Response(
        JSON.stringify({ error: "Vault must be unlocked" }),
        { status: 401 },
      );
      trackEvent("consent_action_result", {
        action: "approve",
        result: "error",
        status_bucket: "4xx_unexpected",
      });
      return response;
    }

    if (Capacitor.isNativePlatform()) {
      try {
        const { HushhConsent } = await import("@/lib/capacitor");

        const { success } = await HushhConsent.approve({
          requestId: requestId!,
          userId: data.userId,
          encryptedData: data.encryptedData,
          encryptedIv: data.encryptedIv,
          encryptedTag: data.encryptedTag,
          wrappedExportKey: data.wrappedExportKey,
          wrappedKeyIv: data.wrappedKeyIv,
          wrappedKeyTag: data.wrappedKeyTag,
          senderPublicKey: data.senderPublicKey,
          wrappingAlg: data.wrappingAlg,
          connectorKeyId: data.connectorKeyId,
          sourceContentRevision: data.sourceContentRevision,
          sourceManifestRevision: data.sourceManifestRevision,
          durationHours: data.durationHours,
          modelProcessingAllowed: data.modelProcessingAllowed === true,
          exportEnvelope: data.exportEnvelope,
          vaultOwnerToken,
        });
        if (success !== true) throw new Error("Approval was not confirmed");

        const response = new Response(JSON.stringify({ success: true }), {
          status: 200,
        });
        trackEvent("consent_action_result", {
          action: "approve",
          result: "success",
          status_bucket: "2xx",
        });
        return response;
      } catch (e) {
        console.error("[ApiService] Native approvePendingConsent error:", e);
        const response = nativeConsentFailure(e, "approvePendingConsent");
        trackEvent("consent_action_result", {
          action: "approve",
          result: "error",
          status_bucket: toStatusBucketFromStatus(response.status),
        });
        return response;
      }
    }

    const response = await apiFetch("/api/consent/pending/approve", {
      method: "POST",
      beforeDispatch: data.beforeEffect,
      isEffectCurrent: data.isEffectCurrent,
      headers: {
        Authorization: `Bearer ${vaultOwnerToken}`,
      },
      body: JSON.stringify({
        userId: data.userId,
        requestId,
        encryptedData: data.encryptedData,
        encryptedIv: data.encryptedIv,
        encryptedTag: data.encryptedTag,
        wrappedExportKey: data.wrappedExportKey,
        wrappedKeyIv: data.wrappedKeyIv,
        wrappedKeyTag: data.wrappedKeyTag,
        senderPublicKey: data.senderPublicKey,
        wrappingAlg: data.wrappingAlg,
        connectorKeyId: data.connectorKeyId,
        sourceContentRevision: data.sourceContentRevision,
        sourceManifestRevision: data.sourceManifestRevision,
        durationHours: data.durationHours,
        modelProcessingAllowed: data.modelProcessingAllowed === true,
        exportEnvelope: data.exportEnvelope,
      }),
    });
    trackEvent("consent_action_result", {
      action: "approve",
      result: toResultFromStatus(response.status),
      status_bucket: toStatusBucketFromStatus(response.status),
    });
    return response;
  }

  /**
   * Deny pending consent
   * Requires VAULT_OWNER token for authentication.
   */
  static async denyPendingConsent(data: {
    token?: string;
    requestId?: string;
    userId: string;
    vaultOwnerToken: string;
  }): Promise<Response> {
    const requestId = data.requestId || data.token;
    const vaultOwnerToken = data.vaultOwnerToken;
    trackEvent("consent_action_submitted", {
      action: "deny",
      result: "success",
    });

    if (!vaultOwnerToken) {
      const response = new Response(
        JSON.stringify({ error: "Vault must be unlocked" }),
        { status: 401 },
      );
      trackEvent("consent_action_result", {
        action: "deny",
        result: "error",
        status_bucket: "4xx_unexpected",
      });
      return response;
    }

    if (Capacitor.isNativePlatform()) {
      try {
        const { HushhConsent } = await import("@/lib/capacitor");

        const { success } = await HushhConsent.deny({
          requestId: requestId!,
          userId: data.userId,
          vaultOwnerToken,
        });
        // Earlier iPhone builds resolve a refused or lost decline as success: false.
        if (success !== true) throw new Error("Decline was not confirmed");

        const response = new Response(JSON.stringify({ success: true }), {
          status: 200,
        });
        trackEvent("consent_action_result", {
          action: "deny",
          result: "success",
          status_bucket: "2xx",
        });
        return response;
      } catch (e) {
        console.error("[ApiService] Native denyPendingConsent error:", e);
        const response = nativeConsentFailure(e, "denyPendingConsent");
        trackEvent("consent_action_result", {
          action: "deny",
          result: "error",
          status_bucket: toStatusBucketFromStatus(response.status),
        });
        return response;
      }
    }

    const response = await apiFetch("/api/consent/pending/deny", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${vaultOwnerToken}`,
      },
      body: JSON.stringify({ userId: data.userId, requestId }),
    });
    trackEvent("consent_action_result", {
      action: "deny",
      result: toResultFromStatus(response.status),
      status_bucket: toStatusBucketFromStatus(response.status),
    });
    return response;
  }

  /**
   * Revoke consent
   * Route: POST /api/consent/revoke
   */
  static async revokeConsent(data: {
    token: string;
    userId: string;
    scope?: string;
    requestId?: string;
  }): Promise<Response> {
    const vaultOwnerToken = data.token;
    trackEvent("consent_action_submitted", {
      action: "revoke",
      result: "success",
    });
    if (!vaultOwnerToken) {
      const response = new Response(
        JSON.stringify({ error: "Vault must be unlocked" }),
        { status: 401 },
      );
      trackEvent("consent_action_result", {
        action: "revoke",
        result: "error",
        status_bucket: "4xx_unexpected",
      });
      return response;
    }

    // Scope is required by backend. On native we enforce + normalize to prevent
    // silent failures (e.g. sending scope="").
    const rawScope = (data.scope || "").trim();
    if (!rawScope) {
      const response = new Response(
        JSON.stringify({ error: "Missing required parameter: scope" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
      trackEvent("consent_action_result", {
        action: "revoke",
        result: "error",
        status_bucket: "4xx_unexpected",
      });
      return response;
    }

    const normalizedScope =
      rawScope === "VAULT_OWNER" || rawScope === "ConsentScope.VAULT_OWNER"
        ? "vault.owner"
        : rawScope;

    if (Capacitor.isNativePlatform()) {
      try {
        // Use revokeConsent that calls the backend and returns lockVault flag
        const result = await HushhConsent.revokeConsent({
          userId: data.userId,
          scope: normalizedScope,
          requestId: data.requestId,
          vaultOwnerToken,
        });

        // Pass through the lockVault flag from native plugin response
        const response = new Response(
          JSON.stringify({
            success: true,
            lockVault: result.lockVault ?? false,
          }),
          { status: 200 },
        );
        trackEvent("consent_action_result", {
          action: "revoke",
          result: "success",
          status_bucket: "2xx",
        });
        return response;
      } catch (e) {
        console.error("[ApiService] Native revokeConsent error:", e);
        const response = nativeConsentFailure(e, "revokeConsent");
        trackEvent("consent_action_result", {
          action: "revoke",
          result: "error",
          status_bucket: toStatusBucketFromStatus(response.status),
        });
        return response;
      }
    }

    const response = await apiFetch("/api/consent/revoke", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${vaultOwnerToken}`,
      },
      body: JSON.stringify({ ...data, scope: normalizedScope }),
    });
    trackEvent("consent_action_result", {
      action: "revoke",
      result: toResultFromStatus(response.status),
      status_bucket: toStatusBucketFromStatus(response.status),
    });
    return response;
  }

  /**
   * Get pending consent requests
   * Route: GET /api/consent/pending?userId=xxx
   * Requires VAULT_OWNER token for authentication.
   */
  static async getPendingConsents(
    userId: string,
    vaultOwnerToken: string,
    /**
     * Which surface asked. This endpoint is called both when someone opens the
     * Consent Center and, on every unlock, by the warm orchestrator. Without a
     * way to tell them apart the pending-count dimension is dominated by
     * background prefetches for a screen nobody looked at, and the question it
     * was added to answer -- are people ignoring decisions, or opening an empty
     * screen -- stays unanswerable.
     */
    options?: { loadSurface?: ConsentPendingLoadSurface },
  ): Promise<Response> {
    const loadSurface: ConsentPendingLoadSurface =
      options?.loadSurface ?? "screen";
    if (!vaultOwnerToken) {
      const response = new Response(
        JSON.stringify({ error: "Vault must be unlocked" }),
        { status: 401 },
      );
      trackEvent("consent_pending_loaded", {
        result: "error",
        load_surface: loadSurface,
      });
      return response;
    }

    if (Capacitor.isNativePlatform()) {
      try {
        const { consents } = await HushhConsent.getPending({
          userId,
          vaultOwnerToken,
        });
        const response = new Response(
          JSON.stringify({ pending: consents || [] }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
        trackEvent("consent_pending_loaded", {
          result: "success",
          // Omitted rather than reported as "0" when the plugin returns no
          // array: an unreadable native response and a genuinely empty inbox
          // must not share a bucket, or the two platforms are not comparable.
          ...(Array.isArray(consents)
            ? {
                pending_count_bucket: consentPendingCountBucket(
                  consents.length,
                ),
              }
            : {}),
          load_surface: loadSurface,
        });
        return response;
      } catch (e) {
        console.warn("[ApiService] Native getPendingConsents error:", e);
        const { message } = sanitizeErrorMessage(e, 500, "getPendingConsents");
        const response = new Response(JSON.stringify({ error: message }), {
          status: 500,
        });
        trackEvent("consent_pending_loaded", {
          result: "error",
          load_surface: loadSurface,
        });
        return response;
      }
    }
    const response = await apiFetch(
      `/api/consent/pending?userId=${encodeURIComponent(userId)}`,
      {
        headers: {
          Authorization: `Bearer ${vaultOwnerToken}`,
        },
      },
    );
    // Cloned so the count can be read without consuming the body the caller is
    // about to read. A tracking call must never change what the caller receives.
    const pendingCount = await readPendingConsentCount(response);
    trackEvent("consent_pending_loaded", {
      result: toResultFromStatus(response.status),
      ...(pendingCount === null
        ? {}
        : { pending_count_bucket: consentPendingCountBucket(pendingCount) }),
      load_surface: loadSurface,
    });
    return response;
  }

  static async markPendingConsentOpened(data: {
    userId: string;
    vaultOwnerToken: string;
    requestId?: string;
    bundleId?: string;
    openedVia?: string;
  }): Promise<Response> {
    if (!data.vaultOwnerToken) {
      return new Response(JSON.stringify({ error: "Vault must be unlocked" }), {
        status: 401,
      });
    }

    return apiFetch("/api/consent/pending/opened", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
      },
      body: JSON.stringify({
        userId: data.userId,
        requestId: data.requestId,
        bundleId: data.bundleId,
        openedVia: data.openedVia,
      }),
    });
  }

  /**
   * Register push notification token (FCM/APNs) for consent notifications.
   * Route: POST /api/notifications/register
   * Requires Firebase ID token in Authorization (Bearer).
   */
  static async registerPushToken(
    userId: string,
    token: string,
    platform: "web" | "ios" | "android" | "desktop",
    idToken: string,
    isCurrent?: () => boolean,
  ): Promise<Response> {
    if (isCurrent && !isCurrent()) throw new Error("Notification session changed");
    const { prepareNotificationDevice, notificationDeviceId, activeNotificationKeyId } = await import("@/lib/notifications/preview-keys");
    if (isCurrent && !isCurrent()) throw new Error("Notification session changed");
    let device: { deviceId: string; keyId?: string; publicKey?: string };
    try { device = await prepareNotificationDevice(userId); }
    catch { device = { deviceId: await notificationDeviceId() }; }
    if (isCurrent && !isCurrent() || device.keyId && activeNotificationKeyId() !== device.keyId) throw new Error("Notification session changed");
    const { detectLocalIanaTimeZone } = await import("@/lib/services/lifecycle-email-preference-service");
    const detectedTimeZone = detectLocalIanaTimeZone() ?? undefined;
    if (Capacitor.isNativePlatform() && platform !== "desktop") {
      try {
        const backendUrl = this.getDirectBackendUrl();
        const result = await HushhNotifications.registerPushToken({
          userId,
          token,
          platform,
          idToken,
          backendUrl,
          deviceId: device.deviceId,
          previewKeyId: device.keyId,
          previewPublicKey: device.publicKey,
          ...(detectedTimeZone ? { timeZone: detectedTimeZone } : {}),
        });
        return new Response(JSON.stringify({ ...result, chatReady: Boolean(device.keyId && device.publicKey) }), {
          status: result.success ? 200 : 500,
          headers: { "Content-Type": "application/json" },
        });
      } catch (e) {
        console.warn("[ApiService] Native registerPushToken error:", e);
        return new Response(
          JSON.stringify({ error: (e as Error).message || "Native error" }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
    }
    return apiFetch("/api/notifications/register", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        user_id: userId,
        token,
        platform,
        device_id: device.deviceId,
        preview_key_id: device.keyId,
        preview_public_key: device.publicKey,
        ...(detectedTimeZone ? { time_zone: detectedTimeZone } : {}),
      }),
    });
  }

  /**
   * Unregister push notification tokens (logout flow).
   * Route: DELETE /api/notifications/unregister
   */
  static async unregisterPushToken(
    userId: string,
    idToken: string,
    platform?: "web" | "ios" | "android",
    signal?: AbortSignal,
    deviceId?: string,
  ): Promise<Response> {
    if (Capacitor.isNativePlatform()) {
      try {
        const backendUrl = this.getDirectBackendUrl();
        const result = await HushhNotifications.unregisterPushToken({
          userId,
          idToken,
          ...(platform ? { platform } : {}),
          backendUrl,
          deviceId,
        });
        return new Response(JSON.stringify(result), {
          status: result.success ? 200 : 500,
          headers: { "Content-Type": "application/json" },
        });
      } catch (e) {
        console.warn("[ApiService] Native unregisterPushToken error:", e);
        const { message } = sanitizeErrorMessage(e, 500, "unregisterPushToken");
        return new Response(JSON.stringify({ error: message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }
    return apiFetch("/api/notifications/unregister", {
      method: "DELETE",
      signal,
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        user_id: userId,
        ...(platform ? { platform } : {}),
        ...(deviceId ? { device_id: deviceId } : {}),
      }),
    });
  }

  /**
   * Get active consents
   * Route: GET /api/consent/active?userId=xxx
   */
  static async getActiveConsents(
    userId: string,
    vaultOwnerToken: string,
  ): Promise<Response> {
    if (!vaultOwnerToken) {
      return new Response(JSON.stringify({ error: "Vault must be unlocked" }), {
        status: 401,
      });
    }

    if (Capacitor.isNativePlatform()) {
      try {
        const { consents } = await HushhConsent.getActive({
          userId,
          vaultOwnerToken,
        });
        return new Response(JSON.stringify({ active: consents || [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (e) {
        console.warn("[ApiService] Native getActiveConsents error:", e);
        const { message } = sanitizeErrorMessage(e, 500, "getActiveConsents");
        return new Response(JSON.stringify({ error: message }), {
          status: 500,
        });
      }
    }

    return apiFetch(
      `/api/consent/active?userId=${encodeURIComponent(userId)}`,
      {
        headers: {
          Authorization: `Bearer ${vaultOwnerToken}`,
        },
      },
    );
  }

  /**
   * Get consent history/audit log
   * Route: GET /api/consent/history?userId=xxx&page=1&limit=50
   */
  static async getConsentHistory(
    userId: string,
    vaultOwnerToken: string,
    page: number = 1,
    limit: number = 50,
  ): Promise<Response> {
    if (!vaultOwnerToken) {
      return new Response(JSON.stringify({ error: "Vault must be unlocked" }), {
        status: 401,
      });
    }

    if (Capacitor.isNativePlatform()) {
      try {
        const { items } = await HushhConsent.getHistory({
          userId,
          vaultOwnerToken,
          page,
          limit,
        });
        return new Response(JSON.stringify({ items: items || [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (e) {
        console.warn("[ApiService] Native getConsentHistory error:", e);
        const { message } = sanitizeErrorMessage(e, 500, "getConsentHistory");
        return new Response(JSON.stringify({ error: message }), {
          status: 500,
        });
      }
    }
    return apiFetch(
      `/api/consent/history?userId=${encodeURIComponent(
        userId,
      )}&page=${page}&limit=${limit}`,
      {
        headers: {
          Authorization: `Bearer ${vaultOwnerToken}`,
        },
      },
    );
  }

  /**
   * Cancel consent request
   * Route: POST /api/consent/cancel
   */
  static async cancelConsent(data: {
    userId: string;
    requestId: string;
  }): Promise<Response> {
    return apiFetch("/api/consent/cancel", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  // ==================== Vault ====================
  // Mirrors: /api/vault/* routes

  /**
   * Check if user has a vault
   * Route: GET /api/vault/check?userId=xxx
   * Web callers resolve through bootstrap-state so placeholder rows stay current.
   */
  static async checkVault(userId: string): Promise<Response> {
    return apiFetch(`/api/vault/check?userId=${encodeURIComponent(userId)}`);
  }

  /**
   * Get vault key data
   * Route: GET /api/vault/get?userId=xxx
   */
  static async getVault(userId: string): Promise<Response> {
    return apiFetch(`/api/vault/get?userId=${encodeURIComponent(userId)}`);
  }

  /**
   * Setup vault for new user
   * Route: POST /api/vault/setup
   */
  static async setupVault(data: {
    userId: string;
    authMethod?: string;
    encryptedVaultKey: string;
    salt: string;
    iv: string;
    recoveryEncryptedVaultKey: string;
    recoverySalt: string;
    recoveryIv: string;
  }): Promise<Response> {
    return apiFetch("/api/vault/setup", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Get vault status (domain counts without encrypted data)
   * Requires VAULT_OWNER token
   *
   * Platform routing:
   * - Native: Direct backend call → /db/vault/status
   * - Web: Next.js proxy → Backend
   *
   * Route: GET /api/vault/status (web) or POST /db/vault/status (native)
   */
  static async getVaultStatus(
    userId: string,
    vaultOwnerToken: string,
  ): Promise<Response> {
    if (Capacitor.isNativePlatform()) {
      try {
        // Native: Prefer plugin proxy to avoid fetch/env/cert inconsistencies
        const authToken = await this.getFirebaseToken();
        if (!authToken) {
          return new Response(
            JSON.stringify({ error: "Missing Firebase auth token" }),
            { status: 401 },
          );
        }

        const result = await HushhVault.getVaultStatus({
          userId,
          vaultOwnerToken,
          authToken,
        });

        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (error) {
        console.error("[ApiService] Native getVaultStatus error:", error);
        return new Response(
          JSON.stringify({ error: (error as Error).message }),
          {
            status: 500,
          },
        );
      }
    }

    // Web: Use Next.js proxy
    const firebaseIdToken = await this.getFirebaseToken();
    if (!firebaseIdToken) {
      return new Response(
        JSON.stringify({ error: "Missing Firebase ID token" }),
        { status: 401 },
      );
    }
    return apiFetch("/api/vault/status", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ userId, consentToken: vaultOwnerToken }),
    });
  }

  /**
   * Store preferences to vault (generic)
   * Route: POST /api/vault/store-preferences
   */
  static async storePreferences(data: {
    userId: string;
    domain?: string;
    preferences: Record<string, any>;
    consentToken: string;
  }): Promise<Response> {
    if (Capacitor.isNativePlatform()) {
      try {
        const authToken = await this.getFirebaseToken();
        const promises = [];

        // Iterate through all preference keys and store them individually
        // This maps to the /api/$domain/preferences/store endpoint via the plugin
        for (const [key, value] of Object.entries(data.preferences)) {
          const domain = data.domain || "general";
          promises.push(
            HushhVault.storePreferencesToCloud({
              userId: data.userId,
              domain: domain,
              fieldName: key,
              ciphertext: value.ciphertext,
              iv: value.iv,
              tag: value.tag || "",
              consentToken: data.consentToken,
              authToken: authToken,
            }),
          );
        }

        await Promise.all(promises);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      } catch (e) {
        console.error("❌ [ApiService] Native storePreferences error:", e);
        return new Response(JSON.stringify({ error: (e as Error).message }), {
          status: 500,
        });
      }
    }

    return apiFetch("/api/vault/store-preferences", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  // ==================== Helpers ====================

  /**
   * Get the configured API base URL
   */
  static getBaseUrl(): string {
    return getApiBaseUrl();
  }

  static isNative(): boolean {
    return Capacitor.isNativePlatform();
  }

  // Helper to get Firebase ID Token for Native calls
  /** Public accessor for callers outside this class (voice session tickets). */
  static async getFirebaseIdToken(): Promise<string | undefined> {
    return this.getFirebaseToken();
  }

  /** Correlate a token with the initiating owner; the backend verifies it. */
  static async getFirebaseIdTokenForOwner(userId: string): Promise<string | undefined> {
    const session = snapshotAuthSessionGeneration();
    if (session?.userId && session.userId !== userId) return undefined;
    const firebaseUid = snapshotValidatedAuthSessionPrincipal()?.firebaseUid ?? userId;
    const token = await this.getFirebaseToken();
    if (session && !isValidatedAuthSessionOwnerCurrent(session)) return undefined;
    return token && decodeFirebaseTokenSubject(token) === firebaseUid ? token : undefined;
  }

  private static async getFirebaseToken(): Promise<string | undefined> {
    if (Capacitor.isNativePlatform()) {
      try {
        const result = await HushhAuth.getIdToken();
        const nativeToken = typeof result?.idToken === "string" ? result.idToken.trim() : "";
        if (nativeToken) {
          return nativeToken;
        }
      } catch (e) {
        console.warn("[ApiService] Failed to get native ID token:", e);
      }
    }
    const token = await AuthService.getIdToken().catch(() => null);
    const normalized = typeof token === "string" ? token.trim() : "";
    return normalized || undefined;
  }

  // ==================== Kai Agent Methods ====================

  /**
   * Grant Kai Consent
   */
  static async kaiGrantConsent(data: {
    userId: string;
    scopes?: string[];
  }): Promise<Response> {
    // Uses dynamic attr.* scopes instead of legacy vault wildcard scopes.
    const scopes = data.scopes || [
      "attr.financial.risk_profile",
      "agent.kai.analyze",
    ];

    const authToken = await this.getFirebaseToken();
    if (!authToken) {
      return new Response(
        JSON.stringify({ error: "Missing Firebase ID token" }),
        {
          status: 401,
        },
      );
    }

    if (Capacitor.isNativePlatform()) {
      try {
        const result = await Kai.grantConsent({
          userId: data.userId,
          scopes,
          authToken,
        });

        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (error) {
        console.error("[ApiService] Native kaiGrantConsent error:", error);
        return new Response(
          JSON.stringify({ error: (error as Error).message }),
          {
            status: 500,
          },
        );
      }
    }

    return apiFetch("/api/finance/consent/grant", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ user_id: data.userId, scopes }),
    });
  }

  /**
   * Analyze stock ticker
   */
  static async kaiAnalyze(data: {
    userId: string;
    ticker: string;
    consentToken: string;
    riskProfile: string;
    processingMode: string;
  }): Promise<Response> {
    if (Capacitor.isNativePlatform()) {
      try {
        const vaultOwnerToken = this.getVaultOwnerToken() || undefined;
        const result = await Kai.analyze({
          userId: data.userId,
          ticker: data.ticker,
          consentToken: data.consentToken,
          riskProfile: data.riskProfile,
          processingMode: data.processingMode,
          vaultOwnerToken,
        });

        return new Response(JSON.stringify(result.decision), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (error) {
        console.error("[ApiService] Native kaiAnalyze error:", error);
        return new Response(
          JSON.stringify({ error: (error as Error).message }),
          {
            status: 500,
          },
        );
      }
    }

    const vaultOwnerToken = this.getVaultOwnerToken();
    if (!vaultOwnerToken) {
      return new Response(JSON.stringify({ error: "Vault must be unlocked" }), {
        status: 401,
      });
    }

    return apiFetch("/api/finance/analyze", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${vaultOwnerToken}`,
      },
      body: JSON.stringify({
        user_id: data.userId,
        ticker: data.ticker,
        consent_token: data.consentToken,
        risk_profile: data.riskProfile,
        processing_mode: data.processingMode,
      }),
    });
  }

  /**
   * Send message to Kai chat agent
   *
   * This is the primary method for conversational interaction with Kai.
   * Supports persistent chat history and insertable UI components.
   *
   * Authentication: Requires VAULT_OWNER token (consent-first architecture).
   */
  static async sendKaiMessage(data: {
    userId: string;
    message: string;
    conversationId?: string;
    vaultOwnerToken: string;
  }): Promise<Response> {
    if (Capacitor.isNativePlatform()) {
      try {
        const result = await Kai.chat({
          userId: data.userId,
          message: data.message,
          conversationId: data.conversationId,
          vaultOwnerToken: data.vaultOwnerToken,
        });

        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (error) {
        console.error("[ApiService] Native sendKaiMessage error:", error);
        return new Response(
          JSON.stringify({ error: (error as Error).message }),
          {
            status: 500,
          },
        );
      }
    }

    // Web: Use VAULT_OWNER token for consent-gated access
    return apiFetch("/api/finance/chat", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
      },
      body: JSON.stringify({
        user_id: data.userId,
        message: data.message,
        conversation_id: data.conversationId,
      }),
    });
  }

  static async createOneAdkRelaySession(data?: {
    signal?: AbortSignal;
  }): Promise<{
    relay_ticket: string;
    expires_at: number;
    model: string;
    tier: string;
    /** Server-minted opaque greeting scope; never a Firebase UID. */
    voice_session_scope: string | null;
  }> {
    void data;
    throw new Error("ONE_LIVE_RETIRED: use Talk to One commands.");
  }

  /**
   * Prove a Gemini key can complete a bounded generation before encrypted
   * vault storage. The key is request-bounded and never persisted by this API.
   */
  static async validateGeminiRuntimeCredential(input: {
    credential: string;
    transport: "developer_api" | "vertex_api_key";
    vertexProject?: string | null;
    vertexLocation?: string | null;
  }): Promise<{
    status: "ready";
  }> {
    const firebaseIdToken = await this.getFirebaseToken();
    const response = await ApiService.apiFetch(
      "/api/one/runtime/gemini/validate",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(firebaseIdToken
            ? { Authorization: `Bearer ${firebaseIdToken}` }
            : {}),
        },
        body: JSON.stringify({
          credential: input.credential,
          transport: input.transport,
          vertex_project: input.vertexProject || undefined,
          vertex_location: input.vertexLocation || undefined,
        }),
      },
    );
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as {
        detail?: { status?: string };
      } | null;
      const status = payload?.detail?.status;
      if (status === "invalid_key") {
        throw new Error("Gemini could not accept that API key.");
      }
      if (status === "quota_exhausted") {
        throw new Error(
          "This Gemini key has no available quota or is currently rate limited.",
        );
      }
      if (status === "billing_required") {
        throw new Error("This Gemini key needs an active billing setup.");
      }
      if (status === "invalid_vertex_configuration") {
        throw new Error(
          "Check the Google Cloud project ID and Vertex location.",
        );
      }
      if (status === "permission_denied") {
        throw new Error(
          "This Google account needs Vertex AI User access for that project.",
        );
      }
      if (status === "api_not_enabled") {
        throw new Error(
          "Enable the Vertex AI API in this Google Cloud project, then try again.",
        );
      }
      if (status === "unsupported_model") {
        throw new Error("This Gemini key cannot access the model One uses.");
      }
      throw new Error("Gemini could not be reached to validate this key.");
    }
    return response.json() as Promise<{ status: "ready" }>;
  }

  /**
   * Bounded pre-save probe for an OpenAI key when no enrolled pod is reachable yet.
   * Throws `OPENAI_VALIDATE_ROUTE_UNAVAILABLE` on 404/405 so callers can fall back to pod checks.
   */
  static async validateOpenAiRuntimeCredential(input: {
    credential: string;
    model?: string | null;
  }): Promise<{ status: "ready" }> {
    const firebaseIdToken = await this.getFirebaseToken();
    const response = await ApiService.apiFetch(
      "/api/one/runtime/openai/validate",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(firebaseIdToken
            ? { Authorization: `Bearer ${firebaseIdToken}` }
            : {}),
        },
        body: JSON.stringify({
          credential: input.credential,
          ...(input.model ? { model: input.model } : {}),
        }),
      },
    );
    if (response.status === 404 || response.status === 405) {
      throw new Error("OPENAI_VALIDATE_ROUTE_UNAVAILABLE");
    }
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as {
        detail?: { status?: string; code?: string };
      } | null;
      const status = payload?.detail?.status ?? payload?.detail?.code;
      if (status === "invalid_key" || status === "KEY_REFUSED") {
        throw new Error("OpenAI could not accept that API key.");
      }
      if (status === "quota_exhausted" || status === "QUOTA_EXCEEDED") {
        throw new Error(
          "This OpenAI key has no available quota or is currently rate limited.",
        );
      }
      if (status === "unsupported_model" || status === "MODEL_UNAVAILABLE") {
        throw new Error("This OpenAI key cannot access the model One uses.");
      }
      throw new Error("OpenAI could not be reached to validate this key.");
    }
    return response.json() as Promise<{ status: "ready" }>;
  }

  static async getOneAdkLiveRelaySession(data?: {
    signal?: AbortSignal;
  }): Promise<{
    relayUrl: string;
    voiceSessionScope: null;
  }> {
    void data;
    throw new Error("ONE_LIVE_RETIRED: use Talk to One commands.");
  }

  static async getOneAdkLiveRelayUrl(data?: {
    signal?: AbortSignal;
  }): Promise<string> {
    void data;
    throw new Error("ONE_LIVE_RETIRED: use Talk to One commands.");
  }

  /** Route private chat only to its admitted pod; unknown hosting never grants Shared. */
  static async agentChatRequest(path: string, init: RequestInit, streaming = false,
    onChatAdmission?: (hushhId: string) => void, isCurrent?: () => boolean): Promise<Response> {
    if (isCurrent && !isCurrent()) throw new Error("POD_OWNER_CHANGED");
    const principal = snapshotValidatedAuthSessionPrincipal();
    if (!principal || !isFirebaseSessionOwnerCurrent(principal)) {
      throw new Error("PRIVATE_AGENT_SIGN_IN_REQUIRED");
    }
    const vaultEpoch = snapshotVaultSessionEpoch();
    const current = () => isFirebaseSessionOwnerCurrent(principal)
      && isVaultSessionEpochCurrent(vaultEpoch) && (isCurrent?.() ?? true);
    const access = await import("./pod-app-access");
    const fetchTurn = streaming ? (await import("./native-sse-fetch")).nativeStreamFetch : apiFetch;
    return access.agentChatRequest(path, init, {
      hosting: () => this.getPersonalAgentStatusForRouting(),
      fetch: (url, options) => fetchTurn(url, withCurrentOwnerEffect(options, current)),
      direct: (route, options) => this.ownerPodRequest(route, options, streaming, onChatAdmission, undefined, current),
      isCurrent: current,
    });
  }

  static async listAgentChatConversations(data: {
    userId: string;
    vaultOwnerToken: string;
    /** Unlocked vault key; only its derived chat key is sent. */
    vaultKey: string;
    limit?: number;
  }): Promise<Response> {
    const query = new URLSearchParams();
    if (data.limit) query.set("limit", String(data.limit));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return ApiService.agentChatRequest(
      `/api/one/agent-chat/conversations/${encodeURIComponent(data.userId)}${suffix}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${data.vaultOwnerToken}`,
          ...(await oneChatKeyHeaders(data.vaultKey)),
        },
      },
    );
  }

  static async searchAgentChatHistory(data: {
    query: string; cursor?: string; vaultOwnerToken: string; vaultKey: string; signal?: AbortSignal;
  }): Promise<Response> {
    return ApiService.agentChatRequest("/api/one/agent-chat/search", {
      method: "POST", signal: data.signal,
      headers: { Authorization: `Bearer ${data.vaultOwnerToken}`,
        "Content-Type": "application/json", ...(await oneChatKeyHeaders(data.vaultKey)) },
      body: JSON.stringify({ query: data.query, ...(data.cursor ? { cursor: data.cursor } : {}) }),
    });
  }

  static async getAgentChatHistory(data: {
    conversationId: string;
    vaultOwnerToken: string;
    /** Unlocked vault key; only its derived chat key is sent. */
    vaultKey: string;
    limit?: number;
    before?: string;
    restoreReviews?: boolean;
    transport?: "native-adk-v1";
  }): Promise<Response> {
    const query = new URLSearchParams();
    if (data.limit) query.set("limit", String(data.limit));
    if (data.before) query.set("before", data.before);
    if (data.restoreReviews) query.set("restore_reviews", "true");
    if (data.transport) query.set("transport", data.transport);
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return ApiService.agentChatRequest(
      `/api/one/agent-chat/history/${encodeURIComponent(data.conversationId)}${suffix}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${data.vaultOwnerToken}`,
          ...(await oneChatKeyHeaders(data.vaultKey)),
        },
      },
    );
  }

  static async renameAgentChatConversation(data: {
    undoTitleRevision?: string;
    conversationId: string;
    title?: string;
    category?: string | null;
    vaultOwnerToken: string;
    /** Unlocked vault key; only its derived chat key is sent. */
    vaultKey: string;
  }): Promise<Response> {
    const body: Record<string, unknown> = {};
    if (data.undoTitleRevision !== undefined) {
      if ("title" in data || "category" in data || !data.undoTitleRevision) throw new Error("CHAT_UNDO_INVALID");
      body.undo_title_revision = data.undoTitleRevision;
    }
    if (data.title !== undefined) body.title = data.title;
    if ("category" in data) body.category = data.category ?? null;
    return ApiService.agentChatRequest(
      `/api/one/agent-chat/conversations/${encodeURIComponent(data.conversationId)}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${data.vaultOwnerToken}`,
          ...(await oneChatKeyHeaders(data.vaultKey)),
        },
        body: JSON.stringify(body),
      },
    );
  }

  static async deleteAgentChatConversation(data: {
    conversationId: string;
    vaultOwnerToken: string;
    vaultKey: string;
  }): Promise<Response> {
    return ApiService.agentChatRequest(
      `/api/one/agent-chat/conversations/${encodeURIComponent(data.conversationId)}`,
      {
        method: "DELETE",
        headers: {
          ...(await oneChatKeyHeaders(data.vaultKey)),
          Authorization: `Bearer ${data.vaultOwnerToken}`,
        },
      },
    );
  }

  static async clearMainAgentChatConversation(data: {
    conversationId: string;
    vaultOwnerToken: string;
    vaultKey: string;
  }): Promise<Response> {
    return ApiService.agentChatRequest(
      `/api/one/agent-chat/conversations/${encodeURIComponent(data.conversationId)}/clear`,
      {
        method: "POST",
        headers: {
          ...(await oneChatKeyHeaders(data.vaultKey)),
          Authorization: `Bearer ${data.vaultOwnerToken}`,
        },
      },
    );
  }

  static async provisionPersonalAgent(input: {
    vaultOwnerToken: string;
    signal?: AbortSignal;
  }): Promise<{ success?: boolean; status?: string; capped?: boolean; hushhId?: string | null }> {
    const response = await ApiService.apiFetch("/api/one/personal-agent/provision", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...ApiService.getAuthHeaders(input.vaultOwnerToken),
      },
      body: JSON.stringify({}),
      signal: input.signal,
    });
    if (!response.ok) throw new Error(`AGENT_PROVISION_FAILED:${response.status}`);
    ApiService.clearRoutingHostingBurstCache();
    return response.json();
  }

  static async reapprovePersonalAgentStandingRead(options?: {
    signal?: AbortSignal;
  }): Promise<{ success?: boolean; scope?: string; expiresAt?: number }> {
    const idToken = await ApiService.getFirebaseToken();
    const headers: Record<string, string> = {};
    if (idToken) {
      headers.Authorization = `Bearer ${idToken}`;
    }
    const response = await ApiService.apiFetch(
      "/api/one/personal-agent/standing-read/reapprove",
      {
        method: "POST",
        headers,
        signal: options?.signal,
      },
    );
    if (!response.ok) {
      throw new Error(`STANDING_READ_REAPPROVE_FAILED:${response.status}`);
    }
    return response.json();
  }

  static async getPersonalAgentStatus(options?: {
    signal?: AbortSignal;
    allowCloudDuringLocalWorkspace?: boolean;
  }): Promise<PersonalAgentStatus> {
    const allowCloud = options?.allowCloudDuringLocalWorkspace === true;
    const fetchStatus = allowCloud
      ? (path: string, init?: ApiFetchOptions) =>
          ApiService.apiFetch(path, { ...init, allowCloudDuringLocalWorkspace: true })
      : ApiService.apiFetch;
    return readPersonalAgentStatus(await ApiService.getFirebaseToken(), fetchStatus, options);
  }

  private static routingHostingKey(
    principal: NonNullable<ReturnType<typeof snapshotValidatedAuthSessionPrincipal>>,
    vaultEpoch: number,
  ): string {
    return `${principal.firebaseUid}:${principal.ownerId}:${principal.accountGeneration}:${principal.generation}:${vaultEpoch}`;
  }

  private static cachedRoutingStatus(key: string): PersonalAgentStatus | null {
    const cached = ApiService.routingHostingBurstCache;
    return cached?.key === key && cached.fnRef === this.getPersonalAgentStatus && Date.now() < cached.expiresAt
      ? cached.value
      : null;
  }

  /** Passive only. Never start a hosting lookup or reuse another unlock's placement. */
  static peekRoutingHostingMode(ownerId: string): PersonalAgentStatus["hostingMode"] {
    const principal = snapshotValidatedAuthSessionPrincipal();
    if (!principal || principal.ownerId !== ownerId || !isFirebaseSessionOwnerCurrent(principal)) return undefined;
    return this.cachedRoutingStatus(this.routingHostingKey(principal, snapshotVaultSessionEpoch()))?.hostingMode;
  }

  /**
   * Reuse settled agent hosting mode across short client routing bursts
   * (prewarm + composer + first turn) while always honoring principal,
   * vault-epoch, mutation invalidation, and explicit status polling.
   */
  static async getPersonalAgentStatusForRouting(options?: {
    fresh?: boolean;
    signal?: AbortSignal;
    allowCloudDuringLocalWorkspace?: boolean;
  }): Promise<PersonalAgentStatus> {
    const principal = snapshotValidatedAuthSessionPrincipal();
    if (!principal || !isFirebaseSessionOwnerCurrent(principal)) throw new Error("PRIVATE_AGENT_SIGN_IN_REQUIRED");
    options?.signal?.throwIfAborted();
    const vaultEpoch = snapshotVaultSessionEpoch();
    const current = () => isFirebaseSessionOwnerCurrent(principal)
      && isVaultSessionEpochCurrent(vaultEpoch) && !options?.signal?.aborted;
    const key = this.routingHostingKey(principal, vaultEpoch);
    const cacheAllowed = !options?.fresh && !options?.signal;
    const cached = cacheAllowed ? this.cachedRoutingStatus(key) : null;
    if (cached) return cached;
    let status: PersonalAgentStatus;
    if (Capacitor.isNativePlatform()) {
      const token = await this.getFirebaseIdTokenForOwner(principal.ownerId);
      if (!current()) throw new Error("POD_OWNER_CHANGED");
      if (!token) throw new Error("PRIVATE_AGENT_SIGN_IN_REQUIRED");
      // A scoped fetch cannot join a status request from an earlier auth episode.
      status = await readPersonalAgentStatus(token, (path, init) => {
        if (!current()) throw new Error("POD_OWNER_CHANGED");
        return this.apiFetch(
          path,
          withCurrentOwnerEffect(
            options?.allowCloudDuringLocalWorkspace
              ? { ...init, allowCloudDuringLocalWorkspace: true }
              : init,
            current,
          ),
        );
      }, options);
    } else {
      // An explicit signal avoids joining a status read from a retired episode.
      status = await this.getPersonalAgentStatus({
        signal: options?.signal ?? new AbortController().signal,
        allowCloudDuringLocalWorkspace: options?.allowCloudDuringLocalWorkspace,
      });
    }
    if (!current()) throw new Error("POD_OWNER_CHANGED");
    const settled =
      (status.hostingMode === "hussh_pods" || status.hostingMode === "byoc") &&
      status.state === "active";
    if (settled && cacheAllowed) {
      ApiService.routingHostingBurstCache = {
        key,
        fnRef: this.getPersonalAgentStatus,
        expiresAt: Date.now() + 5_000,
        value: status,
      };
    } else {
      // A fresh or signal-bound read must retire a contradictory hint even
      // though its own response is never shared across requests.
      const previous = this.cachedRoutingStatus(key);
      if (previous && (!settled || previous.hostingMode !== status.hostingMode)) {
        ApiService.clearRoutingHostingBurstCache();
      }
    }
    return status;
  }

  static async getPersonalAgentCloudRemovalAvailability(options?: { signal?: AbortSignal }) {
    return readCloudRemovalAvailability(await ApiService.getFirebaseToken(), ApiService.apiFetch, options);
  }

  static async inspectPersonalAgentHosting() {
    return readHostingInspection(await ApiService.getFirebaseToken(), ApiService.apiFetch);
  }

  static async approvePersonalAgentUpdate(input: {
    releaseId: string;
    idempotencyKey: string;
    capabilityPlanDigest?: string;
    browserPlanDigest?: string;
  }): Promise<{ operationId: string; releaseId: string; status: "scheduled" }> {
    return ApiService.postPersonalAgentUpdate("approve", input);
  }

  static async deferPersonalAgentUpdate(input: {
    releaseId: string;
  }): Promise<{ releaseId: string; status: "deferred"; remindAt: string }> {
    return ApiService.postPersonalAgentUpdate("defer", input);
  }

  static async reportPersonalAgentUpdateFailure(input: {
    operationId: string;
  }): Promise<{ reportId: string; status: "received"; excerptCount: number }> {
    const token = await ApiService.getFirebaseToken();
    const response = await ApiService.apiFetch("/api/one/personal-agent/update/failure-report", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(input),
    });
    if (!response.ok) throw new Error(`AGENT_UPDATE_REPORT_FAILED:${response.status}`);
    return response.json();
  }

  private static async postPersonalAgentUpdate(
    action: "approve" | "defer",
    input: { releaseId: string; idempotencyKey?: string; capabilityPlanDigest?: string; browserPlanDigest?: string },
  ): Promise<any> {
    const token = await ApiService.getFirebaseToken();
    const response = await ApiService.apiFetch(`/api/one/personal-agent/update/${action}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        releaseId: input.releaseId,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(input.capabilityPlanDigest ? { capabilityPlanDigest: input.capabilityPlanDigest } : {}),
        ...(input.browserPlanDigest ? { browserPlanDigest: input.browserPlanDigest } : {}),
      }),
    });
    if (!response.ok) throw new Error(`AGENT_UPDATE_${action.toUpperCase()}_FAILED:${response.status}`);
    ApiService.clearRoutingHostingBurstCache();
    return response.json();
  }

  static async getPersonalAgentFilesPlan(): Promise<{
    releaseId: string; capabilityPlanDigest: string; summary: string;
    changes: string[]; modelProcessing: string;
  }> {
    const token = await ApiService.getFirebaseToken();
    const response = await ApiService.apiFetch("/api/one/personal-agent/update/files-plan", {
      method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error(`FILES_ACTIVATION_UNAVAILABLE:${response.status}`);
    return response.json();
  }

  static async getPersonalAgentBrowserPlan(): Promise<{
    releaseId: string; browserPlanDigest: string; summary: string; changes: string[];
    publicPolicy: { page_urls: string[]; static_prefixes: string[]; interactive_origins?: string[] };
    model: string; resources: Record<string, string>;
  }> {
    const token = await ApiService.getFirebaseToken();
    const response = await ApiService.apiFetch("/api/one/personal-agent/update/browser-plan", {
      method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error(`BROWSER_ACTIVATION_UNAVAILABLE:${response.status}`);
    return response.json();
  }

  private static wakePodInFlight: Map<number, Promise<{ state: "awake" | "waking" | "gone"; etaMs: number; needsFreshSetup?: boolean }>> = new Map();
  private static wakePodLastResult: Map<number, { value: { state: "awake" | "waking" | "gone"; etaMs: number; needsFreshSetup?: boolean }; expiresAt: number }> = new Map();
  private static readonly WAKE_POD_COOLDOWN_MS = 10_000;

  static resetWakePodCacheForTest(): void {
    ApiService.wakePodInFlight.clear();
    ApiService.wakePodLastResult.clear();
  }

  static async wakePod(options?: { isEffectCurrent?: () => boolean; force?: boolean }): Promise<{ state: "awake" | "waking" | "gone"; etaMs: number; needsFreshSetup?: boolean }> {
    const generation = getAuthSessionGeneration() ?? 0;
    if (!options?.force) {
      const cached = ApiService.wakePodLastResult.get(generation);
      if (cached && cached.expiresAt > Date.now()) {
        if (options?.isEffectCurrent && !options.isEffectCurrent())
          throw new DOMException("The connection session changed.", "AbortError");
        return cached.value;
      }
      const inflight = ApiService.wakePodInFlight.get(generation);
      if (inflight) {
        const result = await inflight;
        if (options?.isEffectCurrent && !options.isEffectCurrent())
          throw new DOMException("The connection session changed.", "AbortError");
        return result;
      }
    }
    const run = (async () => {
      const token = await ApiService.getFirebaseToken();
      if (options?.isEffectCurrent && !options.isEffectCurrent())
        throw new DOMException("The connection session changed.", "AbortError");
      const response = await ApiService.apiFetch("/api/one/pod/wake", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        isEffectCurrent: options?.isEffectCurrent,
      });
      if (!response.ok) throw new Error(`pod wake failed: HTTP ${response.status}`);
      const value = await response.json() as { state: "awake" | "waking" | "gone"; etaMs: number; needsFreshSetup?: boolean };
      if ((getAuthSessionGeneration() ?? 0) === generation && value.state !== "gone") {
        ApiService.wakePodLastResult.set(generation, {
          value,
          expiresAt: Date.now() + ApiService.WAKE_POD_COOLDOWN_MS,
        });
      }
      return value;
    })().finally(() => {
      if (ApiService.wakePodInFlight.get(generation) === run) {
        ApiService.wakePodInFlight.delete(generation);
      }
    });
    ApiService.wakePodInFlight.set(generation, run);
    return run;
  }

  static async adoptOrphanPod(options?: { isEffectCurrent?: () => boolean }): Promise<{ adopted: boolean; status?: string; hushhId?: string }> {
    const token = await ApiService.getFirebaseToken();
    const response = await ApiService.apiFetch("/api/one/personal-agent/adopt", {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      isEffectCurrent: options?.isEffectCurrent,
    });
    if (!response.ok) throw new Error(`pod adopt failed: HTTP ${response.status}`);
    const result = await response.json();
    if (options?.isEffectCurrent && !options.isEffectCurrent())
      throw new DOMException("The connection session changed.", "AbortError");
    return result;
  }

  static async getPodInfo(hushhId: string): Promise<{ hushhId: string; podStatus: number; pod: unknown }> {
    const token = await ApiService.getFirebaseToken();
    const response = await ApiService.apiFetch(`/api/one/u/${encodeURIComponent(hushhId)}/info`, {
      method: "GET",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error(`pod info failed: HTTP ${response.status}`);
    return response.json();
  }

  static async getPodLifecycle(options: { cursor: number; signal?: AbortSignal }): Promise<{
    snapshot?: Record<string, unknown>;
    events?: Array<Record<string, unknown>>;
    nextCursor?: number;
    terminal?: boolean;
  }> {
    const token = await ApiService.getFirebaseToken();
    const response = await ApiService.apiFetch(`/api/one/pod/lifecycle?cursor=${Math.max(0, options.cursor)}`, {
      method: "GET",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: options.signal,
    });
    if (!response.ok) throw new Error(`pod lifecycle read failed: HTTP ${response.status}`);
    return response.json();
  }

  static async openPodLifecycleStream(options: { cursor: number; signal?: AbortSignal }): Promise<Response> {
    const token = await ApiService.getFirebaseToken();
    return ApiService.apiFetchStream(`/api/one/pod/lifecycle/stream?cursor=${Math.max(0, options.cursor)}`, {
      method: "GET",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: options.signal,
    });
  }

  static async getPodMemoryStatus(hushhId: string): Promise<{
    hushhId: string;
    records?: number;
    facts?: number;
    tombstones?: number;
    unreviewed?: number;
    provider?: { consent?: "absent" | "granted" | "revoked"; bank?: boolean; stale?: boolean };
  } | null> {
    const principal = snapshotValidatedAuthSessionPrincipal();
    const vaultEpoch = snapshotVaultSessionEpoch();
    const initialJsUid = AuthService.getCurrentUser()?.uid;
    const isNativePlatform = Capacitor.isNativePlatform();
    const current = () => Boolean(
      principal &&
      isValidatedAuthSessionOwnerCurrent(principal) &&
      matchesValidatedFirebaseIdentity(principal.firebaseUid, AuthService.getCurrentUser()?.uid, {
        isNative: isNativePlatform,
        initialJsFirebaseUid: initialJsUid,
      }) &&
      isVaultSessionEpochCurrent(vaultEpoch),
    );
    const response = await ApiService.ownerPodRequest(
      "memory/status", { method: "GET", cache: "no-store" }, false, undefined, hushhId, current,
    );
    if (!current()) throw new Error("POD_OWNER_CHANGED");
    if (!response.ok) return null;
    const result = await response.json().catch(() => null);
    if (!current()) throw new Error("POD_OWNER_CHANGED");
    return result ? { ...result, hushhId } : null;
  }

  static async setPodMemoryProviderConsent(
    hushhId: string,
    granted: boolean,
  ): Promise<{ hushhId: string; provider?: { consent?: string } } | null> {
    const principal = snapshotValidatedAuthSessionPrincipal();
    const vaultEpoch = snapshotVaultSessionEpoch();
    const initialJsUid = AuthService.getCurrentUser()?.uid;
    const isNativePlatform = Capacitor.isNativePlatform();
    const current = () => Boolean(
      principal &&
      isValidatedAuthSessionOwnerCurrent(principal) &&
      matchesValidatedFirebaseIdentity(principal.firebaseUid, AuthService.getCurrentUser()?.uid, {
        isNative: isNativePlatform,
        initialJsFirebaseUid: initialJsUid,
      }) &&
      isVaultSessionEpochCurrent(vaultEpoch),
    );
    if (!current()) throw new Error("PRIVATE_AGENT_SIGN_IN_REQUIRED");
    let providerConsentToken: string | undefined;
    if (granted) {
      const token = await ApiService.getFirebaseToken();
      if (!current()) throw new Error("POD_OWNER_CHANGED");
      const issuance = await ApiService.apiFetch(
        `/api/one/u/${encodeURIComponent(hushhId)}/memory/provider-grant`,
        { method: "POST", cache: "no-store", isEffectCurrent: current,
          headers: token ? { Authorization: `Bearer ${token}` } : {} },
      );
      if (!issuance.ok) throw new Error(`memory processing approval failed: HTTP ${issuance.status}`);
      const grant = await issuance.json();
      if (!current()) throw new Error("POD_OWNER_CHANGED");
      if (grant.hushhId !== hushhId || typeof grant.providerConsentToken !== "string"
          || !grant.providerConsentToken.trim() || typeof grant.expiresAt !== "number"
          || !Number.isFinite(grant.expiresAt) || grant.expiresAt <= Date.now()) {
        throw new Error("MEMORY_PROVIDER_GRANT_INVALID");
      }
      providerConsentToken = grant.providerConsentToken;
    }
    if (!current()) throw new Error("POD_OWNER_CHANGED");
    const response = await ApiService.ownerPodRequest(
      "memory/provider-consent",
      { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ granted, ...(providerConsentToken ? { providerConsentToken } : {}) }) },
      false, undefined, hushhId, current,
    );
    if (!response.ok) throw new Error(`memory provider consent failed: HTTP ${response.status}`);
    const result = await response.json().catch(() => null);
    return result ? { ...result, hushhId } : null;
  }

  private static async activatePuppyWhenIdle(deviceId: string, vaultOwnerToken?: string, signal?: AbortSignal, hushhId?: string): Promise<void> {
    const owner = snapshotValidatedAuthSessionPrincipal();
    const epoch = snapshotVaultSessionEpoch();
    const activation = await import("./pod-activation");
    if (!owner || !isValidatedAuthSessionOwnerCurrent(owner) || !isVaultSessionEpochCurrent(epoch))
      throw new Error("POD_OWNER_CHANGED");
    const key = JSON.stringify([owner.ownerId, owner.generation, epoch, hushhId, deviceId, !!vaultOwnerToken]);
    return activation.joinPuppyActivation(key, signal, shared => activation.activatePuppyWhenIdle(
      deviceId, vaultOwnerToken, shared,
      {
        isCurrent: () => isValidatedAuthSessionOwnerCurrent(owner) && isVaultSessionEpochCurrent(epoch),
        status: (id) => this.ownerDirectPuppyStatus(id, shared),
        hub: (url, init) => this.apiFetch(url, init),
      }));
  }

  static async issuePuppyInferenceGrant(deviceId: string): Promise<{
    device_id: string;
    scope: "cap.puppy.inference";
    token: string;
    expires_at: number;
  }> {
    const token = await ApiService.getFirebaseToken();
    const response = await ApiService.apiFetch(
      `/api/account/trusted-devices/${encodeURIComponent(deviceId)}/puppy-inference-grant`,
      { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {} },
    );
    if (!response.ok) throw new Error(`PUPPY_INFERENCE_GRANT_UNAVAILABLE:${response.status}`);
    return response.json();
  }

  static async getPuppyAccess(deviceId: string, vaultOwnerToken: string): Promise<boolean> {
    const response = await ApiService.apiFetch(
      `/api/account/trusted-devices/${encodeURIComponent(deviceId)}/puppy-access`,
      { method: "GET", headers: { Authorization: `Bearer ${vaultOwnerToken}` }, cache: "no-store" },
    );
    if (!response.ok) throw new Error(`PUPPY_ACCESS_UNAVAILABLE:${response.status}`);
    const choice = await response.json() as { enabled?: boolean; withdrawalAvailable?: boolean };
    return choice.enabled === true || choice.withdrawalAvailable === true;
  }

  static async setPuppyAccess(
    deviceId: string,
    enabled: boolean,
    vaultOwnerToken: string,
    isCurrentOwner: () => boolean = () => true,
    expectedOwnerId?: string,
  ): Promise<{ enabled: boolean; revocationPending: boolean }> {
    const uid = expectedOwnerId ?? snapshotValidatedAuthSessionPrincipal()?.ownerId;
    if (!isCurrentOwner() || !uid || !vaultOwnerToken) throw new Error("PRIVATE_AGENT_UNLOCK_REQUIRED");
    const ownerPod = await import("./owner-pod-endpoint");
    const transport = await ApiService.ownerPodTransport();
    const status = await ApiService.getPersonalAgentStatus();
    if (!isCurrentOwner()) throw new Error("OWNER_CHANGED");
    if (!status.hushhId || (enabled
      ? !supportsPuppyRelay(status) || status.state !== "active"
      : !isPrivateHostingMode(status.hostingMode))) {
      throw new Error("PUPPY_REQUIRES_BYOC_POD");
    }
    let revocationPending = false;
    if (enabled) {
      const pin = await ownerPod.refreshEndpointFromHub(uid, transport);
      if (pin.hushhId !== status.hushhId) throw new Error("POD_OWNER_CHANGED");
    }
    if (!isCurrentOwner()) throw new Error("OWNER_CHANGED");
    const response = await ApiService.apiFetch(
      `/api/account/trusted-devices/${encodeURIComponent(deviceId)}/puppy-access`,
      {
        method: "PUT",
        isEffectCurrent: isCurrentOwner,
        headers: { Authorization: `Bearer ${vaultOwnerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        detail?: { code?: unknown };
      } | null;
      if (body?.detail?.code === "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM") {
        throw new Error("TRUSTED_DEVICE_UNSUPPORTED_PLATFORM");
      }
      throw new Error(`PUPPY_ACCESS_CHANGE_FAILED:${response.status}`);
    }
    if (!enabled) {
      const changed = (await response.json()) as { bindingVersion?: number };
      if (changed.bindingVersion === 0) return { enabled, revocationPending: false };
      const atVersion = Number(changed.bindingVersion);
      if (!Number.isInteger(atVersion) || atVersion < 1) {
        throw new Error("PUPPY_ACCESS_DISABLED_REVOCATION_RETRY_REQUIRED");
      }
      if (!isCurrentOwner()) return { enabled, revocationPending: true };
      try {
        // Admit the app before withdrawing from a new browser.
        if (!await ownerPod.loadPinnedEndpoint(uid)) await ownerPod.refreshEndpointFromHub(uid, transport, "if-missing");
        if (!isCurrentOwner()) return { enabled, revocationPending: true };
        const connection = await ownerPod.currentPodConnection(uid, transport);
        if (!isCurrentOwner() || connection.endpoint.hushhId !== status.hushhId) {
          return { enabled, revocationPending: true };
        }
        const revoked = await ownerPod.revokeAtPod(uid, deviceId, transport, {
          atVersion,
          reason: "owner_withdrew_puppy_access",
          hushhId: status.hushhId,
        });
        revocationPending = !revoked.delivered;
      } catch {
        // New grants are disabled at the hub. The UI must report that the old
        // pod session still needs a signed revocation, not claim completion.
        revocationPending = true;
      }
    }
    return { enabled, revocationPending };
  }

  static async getPuppyRelayStatus(deviceId: string): Promise<{
    device_id: string;
    state: "revoked" | "ready" | "busy" | "offline" | "unavailable";
    linked: boolean;
    inference_ready: boolean;
    execution_target: "puppy" | "unavailable";
    relay?: {
      connected: boolean;
      state: string;
      busy: boolean;
      generation: number | null;
      last_seen_age_seconds?: number;
      model?: string;
      capabilities?: Record<string, boolean>;
      probe_mode?: string;
    };
  }> {
    const pinnedStatus = await ApiService.ownerDirectPuppyStatus(deviceId);
    if (pinnedStatus) return pinnedStatus;
    throw new Error("PUPPY_DIRECT_UNAVAILABLE");
  }

  static async revokeTrustedDeviceEverywhere(deviceId: string, expectedOwnerId?: string,
    isCurrentOwner: () => boolean = () => true,
    options?: { proof?: import("./phone-recovery-service").DeviceRevocationProof; receipt?: Response }
  ): Promise<import("./trusted-device-settlement").DeviceRevocationSettlement> {
    const { settleTrustedDeviceRevocation } = await import("./trusted-device-settlement");
    const uid = expectedOwnerId ?? snapshotValidatedAuthSessionPrincipal()?.ownerId;
    const hub = options?.receipt ?? await ApiService.revokeTrustedDevice(deviceId, isCurrentOwner, options?.proof);
    return settleTrustedDeviceRevocation(hub, deviceId, uid, isCurrentOwner, () => ApiService.ownerPodTransport(), !!(options?.proof || options?.receipt));
  }

  private static rewriteLocalDevSandboxUrl(url: string): string {
    if (process.env.NODE_ENV !== "development") return url;
    const rawOverride = (process.env.NEXT_PUBLIC_LOCAL_SANDBOX_EDGE_URL ?? "").trim();
    if (!rawOverride) return url;
    try {
      const localBase = new URL(rawOverride);
      if (
        (localBase.protocol !== "http:" && localBase.protocol !== "https:") ||
        (localBase.hostname !== "127.0.0.1" && localBase.hostname !== "localhost")
      ) {
        return url;
      }
      const parsed = new URL(url);
      if (!parsed.pathname.startsWith("/u/")) return url;
      return `${localBase.origin}${parsed.pathname}${parsed.search}`;
    } catch {
      return url;
    }
  }

  private static async ownerPodTransport(allowCloudDuringLocalWorkspace = false): Promise<
    import("./owner-pod-endpoint").OwnerPodTransport
  > {
    const principal = snapshotValidatedAuthSessionPrincipal();
    if (!principal || !isFirebaseSessionOwnerCurrent(principal)) throw new Error("PRIVATE_AGENT_SIGN_IN_REQUIRED");
    const current = () => isFirebaseSessionOwnerCurrent(principal);
    const firebaseIdToken = await ApiService.getFirebaseIdTokenForOwner(principal.ownerId);
    if (!current()) throw new Error("POD_OWNER_CHANGED");
    const cloudFlag = allowCloudDuringLocalWorkspace ? { allowCloudDuringLocalWorkspace: true } : undefined;
    return {
      hub: (path, init) => {
        if (!current()) throw new Error("POD_OWNER_CHANGED");
        if (!firebaseIdToken) throw new Error("PRIVATE_AGENT_SIGN_IN_REQUIRED");
        const headers = new Headers(init.headers);
        headers.set("Authorization", `Bearer ${firebaseIdToken}`);
        return apiFetch(path, withCurrentOwnerEffect({ ...init, headers, ...cloudFlag }, current));
      },
      // Pods authenticate signed sessions, never hub/browser cookies.
      direct: (url, init) =>
        apiFetch(
          ApiService.rewriteLocalDevSandboxUrl(url),
          withCurrentOwnerEffect({ ...init, credentials: "omit", ...cloudFlag }, current),
        ),
    };
  }

  /** Persist only the task's server-observed, content-free activity receipt. */
  static async syncBrowserActivity(input: { conversationId: string; taskId: string; podId: string; vaultKey: string; isCurrent: () => boolean }) {
    const { parseCompactActivityReceipt } = await import("@/lib/agent/compact-activity-receipt");
    if (!input.isCurrent()) throw new Error("POD_OWNER_CHANGED");
    if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(input.conversationId)) throw new Error("BROWSER_ACTIVITY_UNCONFIRMED");
    const chatHeaders = await oneChatKeyHeaders(input.vaultKey);
    if (!input.isCurrent()) throw new Error("POD_OWNER_CHANGED");
    const response = await this.ownerPodRequest("agent-chat/browser-activity", { method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json", ...chatHeaders }, body: JSON.stringify({ conversation_id: input.conversationId, task_id: input.taskId }) },
    false, undefined, input.podId, input.isCurrent);
    if (!input.isCurrent() || !response.ok) throw new Error("BROWSER_ACTIVITY_UNCONFIRMED");
    const value = await response.json() as Record<string, unknown>;
    const receipt = parseCompactActivityReceipt(value.receipt);
    if (!input.isCurrent() || Object.keys(value).sort().join(",") !== "conversation_id,message_id,receipt" ||
      value.conversation_id !== input.conversationId || typeof value.message_id !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(value.message_id) ||
      !receipt || receipt.task_id !== input.taskId) throw new Error("BROWSER_ACTIVITY_UNCONFIRMED");
    return { conversationId: input.conversationId, messageId: value.message_id, receipt };
  }

  /** Exact app routes only; content never falls back to the shared hub. */
  static async ownerPodRequest(path: string, init: ApiFetchOptions = {}, streaming = false,
    onChatAdmission?: (hushhId: string) => void, expectedHushhId?: string, isCurrent?: () => boolean): Promise<Response> {
    const principal = snapshotValidatedAuthSessionPrincipal();
    if (!principal || !isFirebaseSessionOwnerCurrent(principal)) throw new Error("PRIVATE_AGENT_SIGN_IN_REQUIRED");
    const vaultEpoch = snapshotVaultSessionEpoch();
    const current = () => isFirebaseSessionOwnerCurrent(principal)
      && isVaultSessionEpochCurrent(vaultEpoch) && (isCurrent?.() ?? true);
    if (!current()) throw new Error("POD_OWNER_CHANGED");
    const allowCloud = init.allowCloudDuringLocalWorkspace === true;
    const access = await import("./pod-app-access");
    const fetchRequest = streaming ? (await import("./native-sse-fetch")).nativeStreamFetch : apiFetch;
    if (!current()) throw new Error("POD_OWNER_CHANGED");
    return access.ownerPodRequest(path, init, {
      transport: () => this.ownerPodTransport(allowCloud),
      fetch: (url, options) =>
        fetchRequest(
          ApiService.rewriteLocalDevSandboxUrl(url),
          withCurrentOwnerEffect(
            allowCloud ? { ...options, allowCloudDuringLocalWorkspace: true } : options,
            current,
          ),
        ),
      onChatAdmission,
      isCurrent: current,
    }, expectedHushhId, principal.ownerId, vaultEpoch);
  }

  /**
   * Resolve the authenticated direct pod WebSocket base URL and short-lived
   * pod-session bearer token for low-latency binary browser frame streaming.
   */
  static async resolveOwnerPodBrowserStreamSession(
    expectedHushhId: string,
    isCurrent?: () => boolean,
  ): Promise<{ wsBaseUrl: string; bearerToken: string } | null> {
    if (typeof WebSocket === "undefined") return null;
    const principal = snapshotValidatedAuthSessionPrincipal();
    if (!principal || !isFirebaseSessionOwnerCurrent(principal)) return null;
    const vaultEpoch = snapshotVaultSessionEpoch();
    const current = () =>
      isFirebaseSessionOwnerCurrent(principal) &&
      isVaultSessionEpochCurrent(vaultEpoch) &&
      (isCurrent?.() ?? true);
    if (!current()) return null;
    try {
      const ownerPod = await import("./owner-pod-endpoint");
      const transport = await this.ownerPodTransport();
      if (!current()) return null;
      const connection = await ownerPod.currentPodConnection(principal.ownerId, transport);
      if (!current() || connection.endpoint.hushhId !== expectedHushhId) return null;
      const rewritten = ApiService.rewriteLocalDevSandboxUrl(connection.endpoint.url);
      if (!/^https?:\/\//i.test(rewritten)) return null;
      const wsBaseUrl = rewritten.replace(/^http/i, "ws").replace(/\/+$/, "");
      const token = connection.session.session;
      if (!token) return null;
      return { wsBaseUrl, bearerToken: `Bearer ${token}` };
    } catch {
      return null;
    }
  }

  /**
   * Best-effort app-load pre-warming of private agent pod connection,
   * standing capability grants, and container wake state.
   */
  static async prewarmOwnerPodChatAccess(): Promise<void> {
    const principal = snapshotValidatedAuthSessionPrincipal();
    if (!principal || !isFirebaseSessionOwnerCurrent(principal)) {
      return;
    }
    const access = await import("./pod-app-access");
    await access.prewarmOwnerPodChatAccess({
      hosting: () => this.getPersonalAgentStatusForRouting(),
      transport: () => this.ownerPodTransport(),
      fetch: (url, init) => apiFetch(ApiService.rewriteLocalDevSandboxUrl(url), init),
    });
  }

  /** Public identity only, after signed endpoint verification and app admission. */
  static async getComputerUseAdmission(signal?: AbortSignal): Promise<{
    ownerId: string; podId: string; environment: string;
  } | null> {
    const principal = snapshotValidatedAuthSessionPrincipal();
    const uid = principal?.ownerId;
    const vaultEpoch = snapshotVaultSessionEpoch();
    if (!uid || signal?.aborted) throw new Error("BROWSER_OWNER_UNAVAILABLE");
    const initialJsUid = AuthService.getCurrentUser()?.uid;
    const isNativePlatform = Capacitor.isNativePlatform();
    const current = () => {
      if (
        signal?.aborted ||
        !principal ||
        !isValidatedAuthSessionOwnerCurrent(principal) ||
        !matchesValidatedFirebaseIdentity(principal.firebaseUid, AuthService.getCurrentUser()?.uid, {
          isNative: isNativePlatform,
          initialJsFirebaseUid: initialJsUid,
        }) ||
        !isVaultSessionEpochCurrent(vaultEpoch)
      ) {
        throw new Error("BROWSER_OWNER_CHANGED");
      }
    };
    const access = await import("./pod-app-access");
    current();
    if (!(await access.usesOwnerPod(() => this.getPersonalAgentStatus({ signal })))) return null;
    current();
    const ownerPod = await import("./owner-pod-endpoint");
    current();
    const transport = await this.ownerPodTransport();
    current();
    const pin = await ownerPod.loadPinnedEndpoint(uid);
    current();
    let connection: Awaited<ReturnType<typeof ownerPod.currentPodConnection>>;
    if (!pin) {
      await ownerPod.refreshEndpointFromHub(uid, transport, "if-missing");
      current();
      connection = await ownerPod.currentPodConnection(uid, transport);
    } else {
      try {
        connection = await ownerPod.currentPodConnection(uid, transport);
      } catch (error) {
        if (!access.isStalePinnedEndpointAdmissionError(error)) throw error;
        current();
        const refreshed = await ownerPod.refreshEndpointFromHub(uid, transport);
        current();
        if (!refreshed || refreshed.endpointVersion < pin.endpointVersion) {
          throw error;
        }
        if (refreshed.endpointVersion === pin.endpointVersion) {
          const message = error instanceof Error ? error.message : "";
          const canReopenSameVersionSession =
            refreshed.hushhId === pin.hushhId &&
            refreshed.podKeyId === pin.podKeyId &&
            refreshed.url === pin.url &&
            typeof ownerPod.openPodSession === "function" &&
            (message.startsWith("POD_CHALLENGE_REFUSED:") ||
              message.startsWith("POD_ADMISSION_REFUSED:"));
          if (!canReopenSameVersionSession) {
            throw error;
          }
          await ownerPod.openPodSession(uid, transport, true);
          current();
        }
        connection = await ownerPod.currentPodConnection(uid, transport);
      }
    }
    current();
    if (connection.session.role !== "app") {
      throw new Error("BROWSER_OWNER_CHANGED");
    }
    return { ownerId: uid, podId: connection.endpoint.hushhId, environment: connection.endpoint.environment };
  }

  static async testPuppyRelay(deviceId: string, vaultOwnerToken: string, signal: AbortSignal, current: () => boolean) {
    const status = await this.getPersonalAgentStatus({ signal });
    if (!current() || !status.hushhId || !supportsPuppyRelay(status) || status.state !== "active") {
      throw new Error("PRIVATE_AGENT_UNAVAILABLE");
    }
    const catalog = await this.getPuppyDirectModels(status.hushhId, deviceId, vaultOwnerToken, signal);
    if (!current() || signal.aborted) throw new Error("POD_OWNER_CHANGED");
    if (catalog.status === "unavailable" && typeof catalog.receivedAt === "number") return "no-model";
    if (catalog.status !== "available") return "offline";
    const response = await this.ownerPodRequest(
      `puppy/probe?deviceId=${encodeURIComponent(deviceId)}`,
      { method: "POST", signal, cache: "no-store" }, false, undefined, status.hushhId, current,
    );
    if (!response.ok) throw new Error("PUPPY_PROBE_UNAVAILABLE");
    const result = await response.json() as { state?: string };
    return result.state;
  }

  static async getPuppyDirectModels(hushhId: string, deviceId: string, vaultOwnerToken: string, signal?: AbortSignal, onAgentAnswered?: () => void): Promise<{
    status: "available" | "unavailable" | "offline";
    defaultModel: string;
    models: Array<{ id: string }>;
    catalogVersion: string;
    observedAt: number | null;
    receivedAt: number | null;
  }> {
    const read = () => this.ownerPodRequest(`puppy/models?deviceId=${encodeURIComponent(deviceId)}`, { method: "GET", signal, cache: "no-store" }, false, undefined, hushhId);
    // Establish the owner session first (it wakes a sleeping pod, granting the device no broader
    // authority); activation then asks the existing trusted device to publish its live catalog.
    const first = await read();
    if (!first.ok) throw new Error(`PUPPY_MODELS_UNAVAILABLE:${first.status}`);
    onAgentAnswered?.(); // awake: any further wait is the machine sharing its list
    const catalog = await first.json() as Awaited<ReturnType<typeof ApiService.getPuppyDirectModels>>;
    if (catalog.status === "available") return catalog;
    // Asking the device to wake is saved with the owner's agent, so a read-only review shows what is known.
    if (shouldSkipReviewerBackgroundWritesForAutomation()) return catalog;
    await this.activatePuppyWhenIdle(deviceId, vaultOwnerToken, signal, hushhId);
    const deadline = Date.now() + 20_000;
    let last = catalog;
    do {
      if (signal?.aborted) throw signal.reason;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, 1_500);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      const response = await read();
      if (!response.ok) throw new Error(`PUPPY_MODELS_UNAVAILABLE:${response.status}`);
      last = await response.json() as typeof catalog;
      if (last.status === "available") return last;
    } while (Date.now() < deadline);
    return last;
  }

  static async getPuppyModelSelection(deviceId: string, vaultOwnerToken: string): Promise<{
    version: number;
    status: string;
    id?: string;
    model?: string;
    catalogVersion?: string;
    reason?: string;
  }> {
    const response = await this.apiFetch(`/api/account/trusted-devices/${encodeURIComponent(deviceId)}/puppy-model-selection`, {
      method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${vaultOwnerToken}` },
    });
    if (!response.ok) throw new Error(`PUPPY_MODEL_SELECTION_UNAVAILABLE:${response.status}`);
    return response.json();
  }

  static async setPuppyGlobalModel(input: {
    deviceId: string;
    vaultOwnerToken: string;
    model: string;
    catalogVersion: string;
    expectedVersion: number;
    requestId: string;
  }): Promise<{ id: string; version: number; status: string; model: string }> {
    const response = await this.apiFetch(`/api/account/trusted-devices/${encodeURIComponent(input.deviceId)}/puppy-model-selection`, {
      method: "POST",
      headers: { Authorization: `Bearer ${input.vaultOwnerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: input.requestId, model: input.model,
        catalogVersion: input.catalogVersion, expectedVersion: input.expectedVersion }),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { detail?: { code?: string } } | null;
      throw new Error(payload?.detail?.code ?? `PUPPY_MODEL_SELECTION_FAILED:${response.status}`);
    }
    return response.json();
  }

  static async reconnectOwnerPod(): Promise<void> {
    const access = await import("./pod-app-access");
    return access.reconnectOwnerPod({ transport: () => this.ownerPodTransport(), fetch: apiFetch,
      hosting: () => this.getPersonalAgentStatusForRouting() });
  }

  private static async ownerDirectPodResponse(
    hushhId: string,
    body: string,
    signal?: AbortSignal,
    puppy?: { deviceId: string; vaultOwnerToken?: string; saved?: PuppyPodTurnInput["saved"] },
    stream = false,
    requestId?: string,
    onDispatch?: () => void,
  ): Promise<Response | null> {
    const principal = snapshotValidatedAuthSessionPrincipal();
    const uid = principal?.ownerId;
    const initialJsUid = AuthService.getCurrentUser()?.uid;
    const isNativePlatform = Capacitor.isNativePlatform();
    const ownerIsCurrent = () => Boolean(
      principal &&
      isValidatedAuthSessionOwnerCurrent(principal) &&
      matchesValidatedFirebaseIdentity(principal.firebaseUid, AuthService.getCurrentUser()?.uid, {
        isNative: isNativePlatform,
        initialJsFirebaseUid: initialJsUid,
      }),
    );
    if (!uid || !ownerIsCurrent()) return null;
    const savedOwner = puppy?.saved?.owner;
    if (savedOwner && (uid !== savedOwner.ownerId || !isVaultSessionEpochCurrent(savedOwner.epoch)))
      throw new Error("POD_OWNER_CHANGED");
    const ownerPod = await import("./owner-pod-endpoint");
    let pin = await ownerPod.loadPinnedEndpoint(uid);
    if (!pin) {
      const hosting = await ApiService.getPersonalAgentStatus();
      if (!isPrivateHostingMode(hosting.hostingMode) || hosting.state !== "active") return null;
      if (hosting.hushhId !== hushhId) throw new Error("POD_DIRECT_UNAVAILABLE:OWNER_MISMATCH");
      const transport = await ApiService.ownerPodTransport();
      try {
        pin = await ownerPod.refreshEndpointFromHub(uid, transport, "if-missing");
      } catch (error) {
        const unavailable = error instanceof ownerPod.OwnerPodError &&
          ["ENDPOINT_UNAVAILABLE:404", "ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY"].includes(error.code);
        if (unavailable) return null;
        const code = error instanceof Error ? error.message : "unknown";
        throw new Error(`POD_DIRECT_UNAVAILABLE:${code}`);
      }
    }
    if (pin.hushhId !== hushhId) throw new Error("POD_DIRECT_UNAVAILABLE:OWNER_MISMATCH");
    signal?.throwIfAborted();
    if (!ownerIsCurrent() || (savedOwner && !isVaultSessionEpochCurrent(savedOwner.epoch)))
      throw new Error("POD_OWNER_CHANGED");
    // Admission and activation run concurrently. A failed admission releases
    // only this turn's share of the wake, even if the catalog is still waiting.
    const wake = puppy && new AbortController();
    const puppyActivationSignal = wake
      ? combineAbortSignals([signal, wake.signal])
      : null;
    if (stream) globalThis.performance?.mark?.("puppy.turn.admission-started");
    const activation = puppy && wake && puppyActivationSignal && ApiService.activatePuppyWhenIdle(
      puppy.deviceId, puppy.vaultOwnerToken, puppyActivationSignal.signal, hushhId,
    ).finally(() => {
      puppyActivationSignal.cleanup();
    }).then(() => {
      if (stream && !wake.signal.aborted && !signal?.aborted)
        globalThis.performance?.mark?.("puppy.turn.relay-ready");
      return null;
    }, (error: unknown) => ({ error }));
    let session: import("./owner-pod-endpoint").PodSessionRecord;
    try {
      const connection = await ownerPod.currentPodConnection(uid, await ApiService.ownerPodTransport());
      if (connection.endpoint.hushhId !== hushhId || !ownerIsCurrent()) throw new Error("POD_OWNER_CHANGED");
      pin = connection.endpoint;
      session = connection.session;
      signal?.throwIfAborted();
      if (stream) globalThis.performance?.mark?.("puppy.turn.session-admitted");
    } catch (error) {
      wake?.abort();
      const code = error instanceof Error ? error.message : "unknown";
      throw new Error(`POD_DIRECT_UNAVAILABLE:${code}`);
    }
    if (puppy) {
      const result = await activation;
      if (result) throw result.error;
      if (!ownerIsCurrent()) throw new Error("POD_OWNER_CHANGED");
    }
    const url = `${pin.url}/api/one/pod/turn${stream ? "/stream" : ""}`;
    const chatHeaders = savedOwner ? await oneChatKeyHeaders(savedOwner.vaultKey) : {};
    if (!ownerIsCurrent() || (savedOwner && !isVaultSessionEpochCurrent(savedOwner.epoch)))
      throw new Error("POD_OWNER_CHANGED");
    const headers = {
      ...chatHeaders,
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.session}`,
      ...(stream ? {
        Accept: "text/event-stream",
        [REQUEST_ID_HEADER]: requestId ?? getOrCreateRequestId(null),
        [REQUEST_TIMESTAMP_HEADER]: String(getOrCreateRequestTimestampMs(null)),
      } : {}),
    };
    const init = {
      method: "POST",
      credentials: "omit",
      headers,
      body,
      signal,
    } as const;
    // A streaming response has already returned its headers when the owner
    // presses Cancel. The ordinary web fetch wrapper releases its caller-abort
    // listener at that point, so use the browser fetch directly for this one
    // admitted stream. The Puppy stream consumer owns the full-body deadline.
    if (signal?.aborted) throw signal.reason;
    if (!ownerIsCurrent()) throw new Error("POD_OWNER_CHANGED");
    onDispatch?.();
    const response = stream
      ? await fetchDirectPuppyStream(url, init)
      : await apiFetch(url, { ...init, timeoutMs: POD_TURN_FETCH_TIMEOUT_MS, isEffectCurrent: ownerIsCurrent });
    if (!ownerIsCurrent()) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("POD_OWNER_CHANGED");
    }
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as {
        detail?: { code?: string; reason?: string } | string;
      } | null;
      const detail = payload?.detail;
      const code = detail && typeof detail === "object" ? String(detail.code ?? "") : "";
      if (code === "PUPPY_OFFLINE") throw new Error("PUPPY_OFFLINE");
      if (code === "PUPPY_THREAD_CHANGED") throw new Error(code);
      if (code === "POD_TURN_TIMEOUT") throw new Error("AGENT_UNREACHABLE");
      if (response.status === 401 || response.status === 403) {
        throw new Error(code ? `AGENT_NOT_YOURS:${code}` : "AGENT_NOT_YOURS");
      }
      throw new Error(code ? `POD_DIRECT_UNAVAILABLE:${code}` : "AGENT_UNREACHABLE");
    }
    if (stream) globalThis.performance?.mark?.("puppy.turn.stream-opened");
    return response;
  }

  /** Direct BYOC Puppy stream. The pod owns admission and terminal truth. */
  static streamPuppyPodTurn(input: PuppyPodTurnInput): Promise<PuppyPodStreamResult> {
    const epoch = input.saved?.owner.epoch ?? snapshotVaultSessionEpoch();
    return streamDirectPuppyTurn(input, {
      rejoin: async (requestId, after, signal) => {
        const current = () => isVaultSessionEpochCurrent(epoch);
        if (!current()) throw new Error("POD_OWNER_CHANGED");
        const query = new URLSearchParams({
          requestId, puppyDeviceId: input.puppyDeviceId, after: String(after), saved: String(!!input.saved),
        });
        const headers = input.saved ? await oneChatKeyHeaders(input.saved.owner.vaultKey) : {};
        return ApiService.ownerPodRequest(`turn/stream?${query}`, {
          method: "GET", headers: { ...headers, Accept: "text/event-stream" }, signal, cache: "no-store",
        }, true, undefined, input.hushhId, current);
      },
      stop: async (requestId) => {
        const response = await ApiService.ownerPodRequest("turn/cancel", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId, puppyDeviceId: input.puppyDeviceId }),
          signal: AbortSignal.timeout(12_000),
        }, false, undefined, input.hushhId);
        return response.ok && (await response.json()).state === "stopped";
      },
      open: (body, signal, requestId, dispatched) => ApiService.ownerDirectPodResponse(
        input.hushhId, body, signal,
        { deviceId: input.puppyDeviceId, vaultOwnerToken: input.vaultOwnerToken, saved: input.saved },
        true, requestId, dispatched,
      ),
    });
  }

  private static async ownerDirectPuppyStatus(deviceId: string, signal?: AbortSignal): Promise<{
    device_id: string;
    state: "revoked" | "ready" | "busy" | "offline" | "unavailable";
    linked: boolean;
    inference_ready: boolean;
    execution_target: "puppy" | "unavailable";
  } | null> {
    const principal = snapshotValidatedAuthSessionPrincipal();
    const uid = principal?.ownerId;
    const initialJsUid = AuthService.getCurrentUser()?.uid;
    const isNativePlatform = Capacitor.isNativePlatform();
    const ownerIsCurrent = () => Boolean(
      principal &&
      isValidatedAuthSessionOwnerCurrent(principal) &&
      matchesValidatedFirebaseIdentity(principal.firebaseUid, AuthService.getCurrentUser()?.uid, {
        isNative: isNativePlatform,
        initialJsFirebaseUid: initialJsUid,
      }),
    );
    if (!uid || !ownerIsCurrent()) return null;
    const ownerPod = await import("./owner-pod-endpoint");
    if (!(await ownerPod.loadPinnedEndpoint(uid).catch(() => null))) return null;
    const { endpoint: pin, session } = await ownerPod.currentPodConnection(
      uid, await ApiService.ownerPodTransport(),
    );
    if (!ownerIsCurrent()) throw new Error("POD_OWNER_CHANGED");
    const response = await apiFetch(`${pin.url}/api/one/pod/status`, {
      method: "GET",
      isEffectCurrent: ownerIsCurrent,
      credentials: "omit",
      headers: { Authorization: `Bearer ${session.session}` },
      cache: "no-store",
      signal,
    });
    if (!response.ok) throw new Error(`PUPPY_STATUS_UNAVAILABLE:${response.status}`);
    const status = (await response.json()) as {
      subjects?: Array<{ subjectId: string; state: string; scopes?: string[] }>;
      puppy?: { links?: Array<{ deviceId: string; state?: string; busy: boolean }> };
    };
    const subject = (status.subjects ?? []).find((s) => s.subjectId === deviceId);
    const link = (status.puppy?.links ?? []).find((entry) => entry.deviceId === deviceId);
    const trusted = Boolean(subject && subject.state === "trusted");
    const inferenceScoped = Boolean(subject?.scopes?.includes("puppy.inference"));
    const state: "revoked" | "ready" | "busy" | "offline" | "unavailable" =
      subject
        ? subject.state === "revoked"
          ? "revoked"
          : link?.state === "ready" || link?.state === "busy"
            ? link.busy || link.state === "busy" ? "busy" : "ready"
            : "offline"
        : "unavailable";
    return {
      device_id: deviceId,
      state,
      linked: trusted,
      inference_ready: trusted && inferenceScoped && state === "ready",
      execution_target: trusted && (state === "ready" || state === "busy") ? "puppy" : "unavailable",
    };
  }

  /**
   * Import portfolio from brokerage statement
   *
   * Accepts CSV or PDF files and returns portfolio analysis with losers.
   * Uses the Kai plugin for tri-flow architecture compliance.
   *
   * Authentication: Requires VAULT_OWNER token (consent-first architecture).
   */
  /**
   * Import portfolio via streaming endpoint (SSE).
   * Tri-flow compliant: use this instead of direct fetch() in components.
   */
  static async importPortfolioStream(params: {
    formData: FormData;
    vaultOwnerToken: string;
    signal?: AbortSignal;
  }): Promise<Response> {
    const headers: HeadersInit = {
      Authorization: `Bearer ${params.vaultOwnerToken}`,
      Accept: "text/event-stream",
    };

    // Native: use Kai plugin for real-time SSE (WKWebView buffers fetch() response body)
    if (Capacitor.isNativePlatform()) {
      const nativeStreamPath = "/api/finance/portfolio/import/stream";
      const requestOwner = snapshotVaultOwnerStreamSession();
      try {
        const file = params.formData.get("file") as File;
        const userId = params.formData.get("user_id") as string;
        if (!file || !userId) {
          return new Response(
            JSON.stringify({ error: "Missing file or user_id in formData" }),
            { status: 400 },
          );
        }
        const fileBase64 = await this.fileToBase64(file);
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            let sawTerminalEvent = false;
            let closed = false;
            let listener: { remove: () => void } | null = null;

            const cleanup = () => {
              if (listener) {
                listener.remove();
                listener = null;
              }
            };
            const close = () => {
              if (closed) return;
              closed = true;
              cleanup();
              controller.close();
            };
            const toSafeStreamError = (error: unknown): Error => {
              const raw =
                error instanceof Error
                  ? String(error.message || "")
                  : String(error || "");
              if (
                /native import stream ended without terminal event|stream ended without terminal event/i.test(
                  raw,
                )
              ) {
                return new Error("Stream ended without terminal event");
              }
              if (
                /network connection was lost|stream error|failed to fetch|network error/i.test(
                  raw,
                )
              ) {
                return new Error(
                  "Connection was interrupted while importing. Reopen import to continue.",
                );
              }
              return error instanceof Error ? error : new Error(String(error));
            };
            const fail = (error: unknown) => {
              if (closed) return;
              closed = true;
              cleanup();
              controller.error(toSafeStreamError(error));
            };
            const handleAbort = () => {
              fail(new DOMException("Aborted", "AbortError"));
            };

            try {
              params.signal?.addEventListener("abort", handleAbort, {
                once: true,
              });
              listener = await Kai.addListener(
                PORTFOLIO_STREAM_EVENT,
                (event: Record<string, unknown>) => {
                  if (closed) return;
                  const eventType =
                    typeof event.event === "string" ? event.event : null;
                  const envelopeCandidate = event.data;
                  if (!eventType || !isKaiStreamEnvelope(envelopeCandidate)) {
                    fail(new Error("Invalid native portfolio stream event"));
                    return;
                  }

                  const envelope = envelopeCandidate as KaiStreamEnvelope;
                  if (envelope.event !== eventType) {
                    fail(new Error("Native SSE event mismatch"));
                    return;
                  }
                  const nativeBridge =
                    typeof window !== "undefined"
                      ? window.__HUSHH_NATIVE_TEST__
                      : undefined;
                  if (nativeBridge?.enabled) {
                    nativeBridge.portfolioStreamEventCount =
                      (nativeBridge.portfolioStreamEventCount || 0) + 1;
                    nativeBridge.portfolioStreamLastEvent = envelope.event;
                    nativeBridge.portfolioStreamLastSeq = String(envelope.seq);
                    nativeBridge.portfolioStreamLastError = "";
                  }

                  controller.enqueue(
                    encoder.encode(
                      `event: ${eventType}\ndata: ${JSON.stringify(envelope)}\n\n`,
                    ),
                  );

                  if (envelope.terminal) {
                    sawTerminalEvent = true;
                  }
                },
              );

              await Kai.streamPortfolioImport({
                userId,
                fileBase64,
                fileName: file.name,
                mimeType: file.type || "application/octet-stream",
                vaultOwnerToken: params.vaultOwnerToken,
              });

              if (!sawTerminalEvent) {
                const error = new Error(
                  "Native import stream ended without terminal event",
                );
                const nativeBridge =
                  typeof window !== "undefined"
                    ? window.__HUSHH_NATIVE_TEST__
                    : undefined;
                if (nativeBridge?.enabled) {
                  nativeBridge.portfolioStreamLastError = error.message;
                }
                fail(error);
                return;
              }
              close();
            } catch (error) {
              handleNativeVaultOwnerStreamError(
                error,
                nativeStreamPath,
                requestOwner,
              );
              const nativeBridge =
                typeof window !== "undefined"
                  ? window.__HUSHH_NATIVE_TEST__
                  : undefined;
              if (nativeBridge?.enabled) {
                nativeBridge.portfolioStreamLastError =
                  error instanceof Error ? error.message : String(error);
              }
              fail(error);
            } finally {
              params.signal?.removeEventListener("abort", handleAbort);
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      } catch (error) {
        console.error(
          "[ApiService] Native importPortfolioStream error:",
          error,
        );
        throw error;
      }
    }

    // Web: use Next.js proxy
    return apiFetch("/api/finance/portfolio/import/stream", {
      method: "POST",
      body: params.formData,
      headers,
      signal: params.signal,
    });
  }

  static async startPortfolioImportRun(params: {
    formData: FormData;
    vaultOwnerToken: string;
    signal?: AbortSignal;
  }): Promise<Response> {
    updateNativePortfolioImportDebug({
      portfolioImportStartState: "requesting",
      portfolioImportStartStatus: "",
      portfolioImportStartRunId: "",
      portfolioImportStartError: "",
      portfolioStreamState: "",
      portfolioStreamRunId: "",
      portfolioStreamEventCount: 0,
      portfolioStreamLastEvent: "",
      portfolioStreamLastSeq: "",
      portfolioStreamLastError: "",
    });
    try {
      const response = await apiFetch("/api/finance/portfolio/import/run/start", {
        method: "POST",
        body: params.formData,
        headers: {
          Authorization: `Bearer ${params.vaultOwnerToken}`,
        },
        signal: params.signal,
      });
      updateNativePortfolioImportDebug({
        portfolioImportStartState: response.ok ? "ok" : "http_error",
        portfolioImportStartStatus: String(response.status),
      });
      void response
        .clone()
        .json()
        .then((payload: unknown) => {
          const runId =
            payload &&
            typeof payload === "object" &&
            typeof (payload as Record<string, unknown>).run_id === "string"
              ? ((payload as Record<string, unknown>).run_id as string)
              : "";
          updateNativePortfolioImportDebug({
            portfolioImportStartRunId: runId,
          });
        })
        .catch(() => {
          updateNativePortfolioImportDebug({
            portfolioImportStartRunId: "",
          });
        });
      trackEvent("import_upload_started", {
        result: toResultFromStatus(response.status),
      });
      return response;
    } catch (error) {
      updateNativePortfolioImportDebug({
        portfolioImportStartState: "error",
        portfolioImportStartError:
          error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  static async getActivePortfolioImportRun(params: {
    userId: string;
    vaultOwnerToken: string;
    signal?: AbortSignal;
  }): Promise<Response> {
    const query = new URLSearchParams({ user_id: params.userId });
    return apiFetch(
      `/api/finance/portfolio/import/run/active?${query.toString()}`,
      {
        method: "GET",
        signal: params.signal,
        headers: {
          Authorization: `Bearer ${params.vaultOwnerToken}`,
        },
      },
    );
  }

  static async streamPortfolioImportRun(params: {
    runId: string;
    userId: string;
    vaultOwnerToken: string;
    cursor?: number;
    signal?: AbortSignal;
  }): Promise<Response> {
    updateNativePortfolioImportDebug({
      portfolioStreamState: "requested",
      portfolioStreamRunId: params.runId,
      portfolioStreamEventCount: 0,
      portfolioStreamLastEvent: "",
      portfolioStreamLastSeq: "",
      portfolioStreamLastError: "",
    });
    if (Capacitor.isNativePlatform()) {
      const nativeStreamPath = `/api/finance/portfolio/import/run/${encodeURIComponent(params.runId)}/stream`;
      const requestOwner = snapshotVaultOwnerStreamSession();
      try {
        const vaultOwnerToken = params.vaultOwnerToken;
        if (!vaultOwnerToken) {
          updateNativePortfolioImportDebug({
            portfolioStreamState: "missing_token",
            portfolioStreamLastError: "Vault must be unlocked",
          });
          return new Response(
            JSON.stringify({ error: "Vault must be unlocked" }),
            { status: 401 },
          );
        }

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            let sawTerminalEvent = false;
            let closed = false;
            let listener: { remove: () => void } | null = null;

            const cleanup = () => {
              if (listener) {
                listener.remove();
                listener = null;
              }
            };
            const close = () => {
              if (closed) return;
              closed = true;
              cleanup();
              controller.close();
            };
            const fail = (error: unknown) => {
              if (closed) return;
              closed = true;
              cleanup();
              controller.error(
                error instanceof Error ? error : new Error(String(error)),
              );
            };
            const handleAbort = () => {
              updateNativePortfolioImportDebug({
                portfolioStreamState: "aborted",
                portfolioStreamLastError: "Aborted",
              });
              fail(new DOMException("Aborted", "AbortError"));
            };

            try {
              params.signal?.addEventListener("abort", handleAbort, {
                once: true,
              });
              updateNativePortfolioImportDebug({
                portfolioStreamState: "attaching_listener",
              });
              listener = await Kai.addListener(
                PORTFOLIO_STREAM_EVENT,
                (event: Record<string, unknown>) => {
                  if (closed) return;
                  const eventType =
                    typeof event.event === "string" ? event.event : null;
                  const envelopeCandidate = event.data;
                  if (!eventType || !isKaiStreamEnvelope(envelopeCandidate)) {
                    fail(new Error("Invalid native portfolio stream event"));
                    return;
                  }

                  const envelope = envelopeCandidate as KaiStreamEnvelope;
                  if (envelope.event !== eventType) {
                    fail(new Error("Native SSE event mismatch"));
                    return;
                  }
                  updateNativePortfolioImportDebug({
                    portfolioStreamState: "event_received",
                    portfolioStreamEventCount:
                      ((typeof window !== "undefined" &&
                        window.__HUSHH_NATIVE_TEST__
                          ?.portfolioStreamEventCount) ||
                        0) + 1,
                    portfolioStreamLastEvent: envelope.event,
                    portfolioStreamLastSeq: String(envelope.seq),
                    portfolioStreamLastError: "",
                  });

                  controller.enqueue(
                    encoder.encode(
                      `event: ${eventType}\ndata: ${JSON.stringify(envelope)}\n\n`,
                    ),
                  );

                  if (envelope.terminal) {
                    sawTerminalEvent = true;
                    updateNativePortfolioImportDebug({
                      portfolioStreamState: "terminal_seen",
                    });
                  }
                },
              );
              updateNativePortfolioImportDebug({
                portfolioStreamState: "listener_attached",
              });

              updateNativePortfolioImportDebug({
                portfolioStreamState: "plugin_invoking",
              });
              await Kai.streamPortfolioImportRun({
                runId: params.runId,
                userId: params.userId,
                cursor: Math.max(0, params.cursor ?? 0),
                vaultOwnerToken,
              });
              updateNativePortfolioImportDebug({
                portfolioStreamState: "plugin_returned",
              });

              if (!sawTerminalEvent) {
                const error = new Error("Stream ended without terminal event");
                updateNativePortfolioImportDebug({
                  portfolioStreamState: "missing_terminal",
                  portfolioStreamLastError: error.message,
                });
                fail(error);
                return;
              }
              updateNativePortfolioImportDebug({
                portfolioStreamState: "closed",
              });
              close();
            } catch (error) {
              handleNativeVaultOwnerStreamError(
                error,
                nativeStreamPath,
                requestOwner,
              );
              updateNativePortfolioImportDebug({
                portfolioStreamState: "error",
                portfolioStreamLastError:
                  error instanceof Error ? error.message : String(error),
              });
              fail(error);
            } finally {
              params.signal?.removeEventListener("abort", handleAbort);
            }
          },
        });

        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      } catch (error) {
        console.error(
          "[ApiService] Native streamPortfolioImportRun error:",
          error,
        );
        updateNativePortfolioImportDebug({
          portfolioStreamState: "response_error",
          portfolioStreamLastError: (error as Error).message,
        });
        return new Response(
          JSON.stringify({ error: (error as Error).message }),
          {
            status: 500,
          },
        );
      }
    }

    const query = new URLSearchParams({
      user_id: params.userId,
      cursor: String(Math.max(0, params.cursor ?? 0)),
    });
    return apiFetch(
      `/api/finance/portfolio/import/run/${encodeURIComponent(params.runId)}/stream?${query.toString()}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${params.vaultOwnerToken}`,
          Accept: "text/event-stream",
        },
        signal: params.signal,
      },
    );
  }

  static async cancelPortfolioImportRun(params: {
    runId: string;
    userId: string;
    vaultOwnerToken: string;
  }): Promise<Response> {
    const query = new URLSearchParams({ user_id: params.userId });
    return apiFetch(
      `/api/finance/portfolio/import/run/${encodeURIComponent(params.runId)}/cancel?${query.toString()}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${params.vaultOwnerToken}`,
        },
      },
    );
  }

  static async createPortfolioShareLink(data: {
    payload: PortfolioSharePayload;
  }): Promise<Response> {
    return apiFetch("/api/portfolio/share-link", {
      method: "POST",
      body: JSON.stringify({
        payload: data.payload,
      }),
    });
  }

  static async importPortfolio(data: {
    userId: string;
    file: File;
    vaultOwnerToken: string;
  }): Promise<Response> {
    trackEvent("import_upload_started", {
      result: "success",
    });
    // Use VAULT_OWNER token for consent-gated access
    if (!data.vaultOwnerToken) {
      const response = new Response(
        JSON.stringify({ error: "Vault must be unlocked to import portfolio" }),
        { status: 401 },
      );
      trackEvent("import_quality_gate_failed", {
        result: "error",
      });
      return response;
    }

    try {
      // Convert File to base64 for plugin compatibility
      const fileBase64 = await this.fileToBase64(data.file);

      // Import the Kai plugin
      const { Kai } = await import("@/lib/capacitor/kai");

      // Use Kai plugin for both web and native (tri-flow compliant)
      const result = await Kai.importPortfolio({
        userId: data.userId,
        fileBase64,
        fileName: data.file.name,
        mimeType: data.file.type || "application/octet-stream",
        vaultOwnerToken: data.vaultOwnerToken,
      });

      // Wrap result in Response for backward compatibility
      const response = new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
      trackEvent("import_parse_completed", {
        result: "success",
      });
      trackEvent("import_quality_gate_passed", {
        result: "success",
      });
      trackEvent("import_save_completed", {
        result: "success",
      });
      return response;
    } catch (error) {
      console.error("[ApiService] importPortfolio error:", error);
      const { message } = sanitizeErrorMessage(error, 500, "importPortfolio");
      const response = new Response(
        JSON.stringify({
          success: false,
          error: message,
        }),
        { status: 500 },
      );
      trackEvent("import_parse_completed", {
        result: "error",
      });
      trackEvent("import_quality_gate_failed", {
        result: "error",
      });
      trackEvent("import_save_completed", {
        result: "error",
      });
      return response;
    }
  }

  /**
   * Convert a File object to base64 string
   */
  private static async fileToBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        // Remove data URL prefix (e.g., "data:application/pdf;base64,")
        const base64 = result.split(",")[1] || "";
        resolve(base64);
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  /**
   * Get portfolio summary from PKM
   */
  static async getPortfolioSummary(data: {
    userId: string;
    vaultOwnerToken: string;
  }): Promise<Response> {
    return apiFetch(`/api/finance/portfolio/summary/${data.userId}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
      },
    });
  }

  /** Public company facts require sign-in, without vault access. */
  static async getKaiMarketCompanyFacts(data: {
    userId: string;
    symbols: string[];
    market?: "US" | "IN";
    signal?: AbortSignal;
  }): Promise<Record<string, KaiMarketCompanyFacts>> {
    const authToken = await this.getFirebaseToken();
    if (!authToken) throw new Error("Missing authentication for company facts");
    return readKaiCompanyFacts(data, authToken, apiFetch);
  }

  /** Rupees per dollar for the India display mode. Throws when no rate exists, so callers keep dollars. */
  static async getKaiUsdInrRate(data: { userId: string; signal?: AbortSignal }): Promise<KaiUsdInrRate> {
    const authToken = await this.getFirebaseToken();
    if (!authToken) throw new Error("Missing authentication for the exchange rate");
    const response = await apiFetch(`/api/finance/market/fx/usd-inr/${data.userId}`, {
      method: "GET",
      signal: data.signal,
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!response.ok) throw new Error(`Exchange rate unavailable: ${response.status}`);
    const body = (await response.json()) as Partial<KaiUsdInrRate>;
    if (typeof body.rate !== "number" || !Number.isFinite(body.rate) || body.rate <= 0) {
      throw new Error("Exchange rate unavailable: unusable rate");
    }
    return {
      base: "USD",
      quote: "INR",
      rate: body.rate,
      as_of: typeof body.as_of === "string" ? body.as_of : null,
      stale: Boolean(body.stale),
    };
  }

  static async getKaiStockPriceHistory(userId: string, symbol: string, signal?: AbortSignal, market: "US" | "IN" = "US", period: "1d" | "1mo" | "1y" = "1y"): Promise<import("@/lib/finance/price-history").StockPriceHistory> {
    const authToken = await this.getFirebaseToken();
    if (!authToken) throw new Error("Missing authentication for price history");
    return readKaiStockHistory(userId, symbol, authToken, apiFetch, signal, market, period);
  }

  static async getKaiMarketBaselineInsights(data: {
    userId: string;
    daysBack?: number;
    /** India view. Omitted for the US view, which stays the default. */
    market?: "US" | "IN";
    signal?: AbortSignal;
  }): Promise<KaiHomeInsightsV2> {
    const startedAt = Date.now();
    const authToken = await this.getFirebaseToken();
    if (!authToken) {
      throw new Error("Missing Firebase ID token for market baseline");
    }

    const query = new URLSearchParams();
    if (typeof data.daysBack === "number" && Number.isFinite(data.daysBack)) {
      query.set("days_back", String(data.daysBack));
    }
    if (data.market === "IN") query.set("market", "IN");
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const path = `/api/finance/market/insights/baseline/${data.userId}${suffix}`;

    const response = await apiFetch(path, {
      method: "GET",
      signal: data.signal,
      headers: {
        Authorization: `Bearer ${authToken}`,
      },
    });
    const durationMs = Math.max(0, Date.now() - startedAt);
    trackEvent("market_insights_loaded", {
      result: toResultFromStatus(response.status),
      status_bucket: toStatusBucketFromStatus(response.status),
      duration_ms_bucket: toDurationBucket(durationMs),
    });
    if (!response.ok) {
      if (response.status === 404) {
        throw new MarketInsightsEmptyError();
      }
      throw new Error(
        `Failed to load baseline market insights: ${response.status}`,
      );
    }
    return (await response.json()) as KaiHomeInsightsV2;
  }

  /**
   * Fetch cached live market insights for Kai home.
   */
  static async getKaiMarketInsights(data: {
    userId: string;
    vaultOwnerToken: string;
    symbols?: string[];
    daysBack?: number;
    pickSource?: string;
    signal?: AbortSignal;
  }): Promise<KaiHomeInsightsV2> {
    const startedAt = Date.now();
    const suffix = marketInsightsQuery(data, resolveClientTimezone());
    const path = `/api/finance/market/insights/${data.userId}${suffix}`;

    const response = await apiFetch(path, {
      method: "GET",
      signal: data.signal,
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
      },
    });
    const durationMs = Math.max(0, Date.now() - startedAt);
    trackEvent("market_insights_loaded", {
      result: toResultFromStatus(response.status),
      status_bucket: toStatusBucketFromStatus(response.status),
      duration_ms_bucket: toDurationBucket(durationMs),
    });
    if (!response.ok) {
      if (response.status === 404) {
        throw new MarketInsightsEmptyError();
      }
      throw new Error(`Failed to load market insights: ${response.status}`);
    }
    return (await response.json()) as KaiHomeInsightsV2;
  }

  /**
   * Read one page from the shared, public baseline market-news snapshot.
   * The backend performs cursor slicing after the cached provider bundle is
   * resolved, so paging cannot multiply provider requests.
   */
  static async getKaiMarketNewsBaseline(data: {
    userId: string;
    cursor?: string | null;
    limit?: number;
    daysBack?: number;
    signal?: AbortSignal;
  }): Promise<KaiMarketNewsPage> {
    const authToken = await this.getFirebaseToken();
    if (!authToken) {
      throw new Error("Missing Firebase ID token for market news");
    }
    const query = new URLSearchParams();
    if (data.cursor) query.set("cursor", data.cursor);
    if (typeof data.limit === "number") query.set("limit", String(data.limit));
    if (typeof data.daysBack === "number")
      query.set("days_back", String(data.daysBack));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const response = await apiFetch(
      `/api/finance/market/news/baseline/${data.userId}${suffix}`,
      {
        method: "GET",
        signal: data.signal,
        headers: { Authorization: `Bearer ${authToken}` },
      },
    );
    if (response.status === 409) throw new MarketNewsSnapshotChangedError();
    if (!response.ok) {
      throw new Error(`Failed to load market news: ${response.status}`);
    }
    return (await response.json()) as KaiMarketNewsPage;
  }

  /** Read one vault-owner-scoped page from the selected market-news snapshot. */
  static async getKaiMarketNews(data: {
    userId: string;
    vaultOwnerToken: string;
    symbols?: string[];
    cursor?: string | null;
    limit?: number;
    daysBack?: number;
    market?: "US" | "IN";
    signal?: AbortSignal;
  }): Promise<KaiMarketNewsPage> {
    const query = new URLSearchParams();
    if (Array.isArray(data.symbols) && data.symbols.length > 0) {
      query.set("symbols", data.symbols.join(","));
    }
    if (data.cursor) query.set("cursor", data.cursor);
    if (typeof data.limit === "number") query.set("limit", String(data.limit));
    if (typeof data.daysBack === "number")
      query.set("days_back", String(data.daysBack));
    if (data.market === "IN") query.set("market", "IN");
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const response = await apiFetch(
      `/api/finance/market/news/${data.userId}${suffix}`,
      {
        method: "GET",
        signal: data.signal,
        headers: { Authorization: `Bearer ${data.vaultOwnerToken}` },
      },
    );
    if (response.status === 409) throw new MarketNewsSnapshotChangedError();
    if (!response.ok) {
      throw new Error(`Failed to load market news: ${response.status}`);
    }
    return (await response.json()) as KaiMarketNewsPage;
  }

  static async getKaiStockPreview(data: {
    userId: string;
    symbol: string;
    vaultOwnerToken: string;
    pickSource?: string;
    signal?: AbortSignal;
  }): Promise<KaiStockPreviewResponse> {
    const query = new URLSearchParams({
      symbol: data.symbol.trim().toUpperCase(),
    });
    if (typeof data.pickSource === "string" && data.pickSource.trim()) {
      query.set("pick_source", data.pickSource.trim());
    }
    const response = await apiFetch(
      `/api/finance/stock-preview/${data.userId}?${query.toString()}`,
      {
        method: "GET",
        signal: data.signal,
        headers: {
          Authorization: `Bearer ${data.vaultOwnerToken}`,
        },
      },
    );
    if (!response.ok) {
      throw new Error(`Failed to load stock preview: ${response.status}`);
    }
    return (await response.json()) as KaiStockPreviewResponse;
  }

  /**
   * Fetch profile-based picks for dashboard cards (real-user context only).
   */
  static async getDashboardProfilePicks(data: {
    userId: string;
    vaultOwnerToken: string;
    symbols?: string[];
    limit?: number;
    signal?: AbortSignal;
  }): Promise<KaiDashboardProfilePicksResponse> {
    const startedAt = Date.now();
    const query = new URLSearchParams();
    if (Array.isArray(data.symbols) && data.symbols.length > 0) {
      query.set("symbols", data.symbols.join(","));
    }
    if (typeof data.limit === "number" && Number.isFinite(data.limit)) {
      query.set("limit", String(data.limit));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const path = `/api/finance/dashboard/profile-picks/${data.userId}${suffix}`;
    const dedupeKey = this.dashboardProfilePicksKey(data);
    const existing = this.dashboardProfilePicksInflight.get(dedupeKey);
    if (existing) {
      return existing;
    }

    if (data.signal?.aborted) {
      throw new Error("Profile picks request aborted");
    }

    const request = (async () => {
      const response = await apiFetch(path, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${data.vaultOwnerToken}`,
        },
      });
      const durationMs = Math.max(0, Date.now() - startedAt);
      trackEvent("profile_picks_loaded", {
        result: toResultFromStatus(response.status),
        status_bucket: toStatusBucketFromStatus(response.status),
        duration_ms_bucket: toDurationBucket(durationMs),
      });
      if (!response.ok) {
        throw new Error(`Failed to load profile picks: ${response.status}`);
      }
      return (await response.json()) as KaiDashboardProfilePicksResponse;
    })();

    this.dashboardProfilePicksInflight.set(dedupeKey, request);
    try {
      return await request;
    } finally {
      if (this.dashboardProfilePicksInflight.get(dedupeKey) === request) {
        this.dashboardProfilePicksInflight.delete(dedupeKey);
      }
    }
  }

  /**
   * Analyze a portfolio loser
   */
  static async analyzeLoser(data: {
    userId: string;
    symbol: string;
    conversationId?: string;
    vaultOwnerToken: string;
  }): Promise<Response> {
    const body = {
      user_id: data.userId,
      symbol: data.symbol,
      conversation_id: data.conversationId,
    };

    return apiFetch("/api/finance/chat/analyze-loser", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
      },
      body: JSON.stringify(body),
    });
  }

  /**
   * Analyze portfolio losers (criteria-first) using Renaissance rubric.
   *
   * IMPORTANT: Backend does not persist full holdings (BYOK). Caller must provide
   * loser positions computed client-side from the imported portfolio data.
   */
  static async analyzePortfolioLosers(data: {
    userId: string;
    losers: Array<{
      symbol: string;
      name?: string;
      gain_loss_pct?: number;
      gain_loss?: number;
      market_value?: number;
    }>;
    thresholdPct?: number;
    maxPositions?: number;
    vaultOwnerToken: string;
    holdings?: Array<{
      symbol: string;
      name?: string;
      gain_loss_pct?: number;
      gain_loss?: number;
      market_value?: number;
      sector?: string;
      asset_type?: string;
    }>;
    forceOptimize?: boolean;
    userPreferences?: Record<string, unknown>;
  }): Promise<Response> {
    const body = {
      user_id: data.userId,
      losers: data.losers,
      threshold_pct: data.thresholdPct ?? -5.0,
      max_positions: data.maxPositions ?? 10,
      holdings: data.holdings,
      force_optimize: data.forceOptimize,
      user_preferences: data.userPreferences,
    };

    if (Capacitor.isNativePlatform()) {
      try {
        const result = await Kai.analyzePortfolioLosers({
          userId: data.userId,
          losers: data.losers,
          thresholdPct: body.threshold_pct,
          maxPositions: body.max_positions,
          vaultOwnerToken: data.vaultOwnerToken,
        });
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (error) {
        console.error(
          "[ApiService] Native analyzePortfolioLosers error:",
          error,
        );
        const { message } = sanitizeErrorMessage(
          error,
          500,
          "analyzePortfolioLosers",
        );
        return new Response(JSON.stringify({ error: message }), {
          status: 500,
        });
      }
    }

    return apiFetch("/api/finance/portfolio/analyze-losers", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
      },
      body: JSON.stringify(body),
    });
  }

  /**
   * Streaming version of portfolio losers analysis with AI reasoning.
   *
   * Returns a Response with SSE stream that emits:
   * - 'stage' events: Current processing stage
   * - 'thinking' events: AI reasoning/thought summaries
   * - 'chunk' events: Partial response text
   * - 'complete' events: Final parsed JSON result
   * - 'error' events: Error messages
   *
   * @example
   * const response = await ApiService.analyzePortfolioLosersStream({...});
   * const reader = response.body?.getReader();
   * const decoder = new TextDecoder();
   * while (true) {
   *   const { done, value } = await reader.read();
   *   if (done) break;
   *   const text = decoder.decode(value);
   *   // Parse SSE events from text
   * }
   */
  static async analyzePortfolioLosersStream(data: {
    userId: string;
    losers: Array<{
      symbol: string;
      name?: string;
      gain_loss_pct?: number;
      gain_loss?: number;
      market_value?: number;
    }>;
    thresholdPct?: number;
    maxPositions?: number;
    vaultOwnerToken: string;
    holdings?: Array<{
      symbol: string;
      name?: string;
      gain_loss_pct?: number;
      gain_loss?: number;
      market_value?: number;
      sector?: string;
      asset_type?: string;
    }>;
    forceOptimize?: boolean;
    userPreferences?: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<Response> {
    const body = {
      user_id: data.userId,
      losers: data.losers,
      threshold_pct: data.thresholdPct ?? -5.0,
      max_positions: data.maxPositions ?? 10,
      holdings: data.holdings,
      force_optimize: data.forceOptimize,
      user_preferences: data.userPreferences,
    };

    // Native: use Kai plugin for real-time SSE (WKWebView buffers fetch() response body)
    if (Capacitor.isNativePlatform()) {
      const nativeStreamPath = "/api/finance/portfolio/analyze-losers/stream";
      const requestOwner = snapshotVaultOwnerStreamSession();
      try {
        const vaultOwnerToken = data.vaultOwnerToken;
        if (!vaultOwnerToken) {
          return new Response(
            JSON.stringify({ error: "Vault must be unlocked" }),
            { status: 401 },
          );
        }

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            let sawTerminalEvent = false;
            let closed = false;
            let listener: { remove: () => void } | null = null;

            const cleanup = () => {
              if (listener) {
                listener.remove();
                listener = null;
              }
            };
            const close = () => {
              if (closed) return;
              closed = true;
              cleanup();
              controller.close();
            };
            const fail = (error: unknown) => {
              if (closed) return;
              closed = true;
              cleanup();
              controller.error(
                error instanceof Error ? error : new Error(String(error)),
              );
            };
            const handleAbort = () => {
              fail(new DOMException("Aborted", "AbortError"));
            };

            try {
              data.signal?.addEventListener("abort", handleAbort, {
                once: true,
              });
              listener = await Kai.addListener(
                PORTFOLIO_STREAM_EVENT,
                (event: Record<string, unknown>) => {
                  if (closed) return;
                  const eventType =
                    typeof event.event === "string" ? event.event : null;
                  const envelopeCandidate = event.data;
                  if (!eventType || !isKaiStreamEnvelope(envelopeCandidate)) {
                    fail(new Error("Invalid native optimize stream event"));
                    return;
                  }

                  const envelope = envelopeCandidate as KaiStreamEnvelope;
                  if (envelope.event !== eventType) {
                    fail(new Error("Native SSE event mismatch"));
                    return;
                  }

                  controller.enqueue(
                    encoder.encode(
                      `event: ${eventType}\ndata: ${JSON.stringify(envelope)}\n\n`,
                    ),
                  );

                  if (envelope.terminal) {
                    sawTerminalEvent = true;
                  }
                },
              );

              await Kai.streamPortfolioAnalyzeLosers({
                body: body as Record<string, unknown>,
                vaultOwnerToken,
              });

              if (!sawTerminalEvent) {
                fail(
                  new Error(
                    "Native optimize stream ended without terminal event",
                  ),
                );
                return;
              }
              close();
            } catch (error) {
              handleNativeVaultOwnerStreamError(
                error,
                nativeStreamPath,
                requestOwner,
              );
              fail(error);
            } finally {
              data.signal?.removeEventListener("abort", handleAbort);
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      } catch (error) {
        console.error(
          "[ApiService] Native analyzePortfolioLosersStream error:",
          error,
        );
        return new Response(
          JSON.stringify({ error: (error as Error).message }),
          {
            status: 500,
          },
        );
      }
    }

    // For web, use the Next.js proxy
    return apiFetch("/api/finance/portfolio/analyze-losers/stream", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
      },
      body: JSON.stringify(body),
      signal: data.signal,
    });
  }

  /**
   * Analyze a stock using Kai's 3-agent investment committee
   *
   * Returns a decision card with buy/hold/reduce recommendation.
   */
  static async analyzeStock(data: {
    userId: string;
    ticker: string;
    riskProfile?: "conservative" | "balanced" | "aggressive";
    context?: Record<string, unknown>;
    vaultOwnerToken: string;
  }): Promise<Response> {
    const body = {
      user_id: data.userId,
      ticker: data.ticker.toUpperCase(),
      risk_profile: data.riskProfile || "balanced",
      processing_mode: "hybrid",
      context: data.context,
    };

    if (Capacitor.isNativePlatform()) {
      try {
        const vaultOwnerToken = data.vaultOwnerToken;
        if (!vaultOwnerToken) {
          return new Response(
            JSON.stringify({ error: "Vault must be unlocked" }),
            { status: 401 },
          );
        }

        // Use the native Kai plugin (consistent with Tri-Flow and avoids WebView networking quirks).
        const result = await Kai.analyze({
          userId: data.userId,
          ticker: data.ticker.toUpperCase(),
          // Backend still expects consent_token in body for some routes; plugin supports it.
          consentToken: "",
          riskProfile: body.risk_profile,
          processingMode: body.processing_mode,
          context: data.context,
          vaultOwnerToken,
        });

        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (error) {
        console.error("[ApiService] Native analyzeStock error:", error);
        return new Response(
          JSON.stringify({ error: (error as Error).message }),
          {
            status: 500,
          },
        );
      }
    }

    return apiFetch("/api/finance/analyze", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
      },
      body: JSON.stringify(body),
    });
  }

  /**
   * Stream Kai stock analysis with real-time SSE events
   *
   * Returns a Response with SSE stream that emits:
   * - 'agent_start' events: Agent begins analysis
   * - 'agent_token' events: Streaming tokens showing AI thinking
   * - 'agent_complete' events: Agent finished with summary
   * - 'debate_round' events: Each round of agent debate
   * - 'decision' events: Final decision card
   * - 'error' events: Error messages
   *
   * SSE Format from Backend:
   * event: agent_start
   * data: {"event": "agent_start", "data": {"agent": "..."}, "id": "..."}
   *
   * Native Kai plugin uses different format, we normalize to SSE standard.
   */
  static async streamKaiAnalysis(data: {
    userId: string;
    ticker: string;
    riskProfile: string;
    userContext?: any;
    vaultOwnerToken: string;
    signal?: AbortSignal;
    /** Starts the session's resumable run and streams it in this response. */
    debateSessionId?: string;
    pickSource?: string;
  }): Promise<Response> {
    const body = {
      user_id: data.userId,
      ticker: data.ticker.toUpperCase(),
      risk_profile: data.riskProfile,
      context: data.userContext,
      ...(data.debateSessionId
        ? { debate_session_id: data.debateSessionId, pick_source: data.pickSource }
        : {}),
    };

    // Native: use Kai plugin and expose a ReadableStream of SSE text
    if (Capacitor.isNativePlatform()) {
      const nativeStreamPath = "/api/finance/analyze/stream";
      const requestOwner = snapshotVaultOwnerStreamSession();
      try {
        const vaultOwnerToken = data.vaultOwnerToken;
        if (!vaultOwnerToken) {
          return new Response(
            JSON.stringify({ error: "Vault must be unlocked" }),
            { status: 401 },
          );
        }

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            let sawTerminalEvent = false;
            let closed = false;
            let listener: { remove: () => void } | null = null;

            const cleanup = () => {
              if (listener) {
                listener.remove();
                listener = null;
              }
            };
            const close = () => {
              if (closed) return;
              closed = true;
              cleanup();
              controller.close();
            };
            const fail = (error: unknown) => {
              if (closed) return;
              closed = true;
              cleanup();
              controller.error(
                error instanceof Error ? error : new Error(String(error)),
              );
            };
            const handleAbort = () => {
              // Release only the native client attachment. The explicit
              // debate cancel action remains the only server-side cancel path.
              void Kai.cancelKaiAnalysisStream().catch(() => undefined);
              fail(new DOMException("Aborted", "AbortError"));
            };

            try {
              data.signal?.addEventListener("abort", handleAbort, {
                once: true,
              });
              listener = await Kai.addListener(
                KAI_STREAM_EVENT,
                (event: Record<string, unknown>) => {
                  if (closed) return;
                  const eventType =
                    typeof event.event === "string" ? event.event : null;
                  const envelopeCandidate = event.data;
                  if (!eventType || !isKaiStreamEnvelope(envelopeCandidate)) {
                    fail(new Error("Invalid native analyze stream event"));
                    return;
                  }

                  const envelope = envelopeCandidate as KaiStreamEnvelope;
                  if (envelope.event !== eventType) {
                    fail(new Error("Native SSE event mismatch"));
                    return;
                  }

                  if (envelope.terminal) {
                    sawTerminalEvent = true;
                  }

                  controller.enqueue(
                    encoder.encode(
                      `event: ${eventType}\ndata: ${JSON.stringify(envelope)}\n\n`,
                    ),
                  );
                },
              );

              await Kai.streamKaiAnalysis({
                body: body as Record<string, unknown>,
                vaultOwnerToken,
              });

              if (!sawTerminalEvent) {
                fail(
                  new Error(
                    "Native analyze stream ended without terminal event",
                  ),
                );
                return;
              }
              close();
            } catch (error) {
              handleNativeVaultOwnerStreamError(
                error,
                nativeStreamPath,
                requestOwner,
              );
              fail(error);
            } finally {
              data.signal?.removeEventListener("abort", handleAbort);
            }
          },
        });

        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      } catch (error) {
        console.error("[ApiService] Native streamKaiAnalysis error:", error);
        const { message } = sanitizeErrorMessage(
          error,
          500,
          "streamKaiAnalysis",
        );
        return new Response(JSON.stringify({ error: message }), {
          status: 500,
        });
      }
    }

    // For web, use the Next.js proxy
    return apiFetch("/api/finance/analyze/stream", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${data.vaultOwnerToken}`,
      },
      body: JSON.stringify(body),
      signal: data.signal,
    });
  }

  /**
   * Start a resumable debate run and stream it from the same request.
   *
   * The live run exists only in the backend worker process that created it. A
   * start followed by a separate stream request lands on another process and
   * 404s (every UAT debate, 2026-09-26/27), so the first attach must ride on
   * the request that creates the run. Web and native both reach
   * `POST /api/finance/analyze/stream`; native plugins forward this body as-is.
   */
  static async startKaiDebateRunStream(data: {
    userId: string;
    debateSessionId: string;
    ticker: string;
    riskProfile: string;
    userContext?: Record<string, unknown>;
    pickSource?: string;
    vaultOwnerToken: string;
    signal?: AbortSignal;
  }): Promise<Response> {
    const response = await ApiService.streamKaiAnalysis(data);
    if (response.ok) {
      trackEvent("analysis_stream_started", {
        result: "success",
      });
    } else if (response.status === 409) {
      trackEvent("analysis_stream_aborted", {
        result: "expected_error",
        reason: "run_already_active",
      });
    } else {
      trackEvent("analysis_stream_error", {
        result: "error",
      });
    }
    return response;
  }

  static getActiveKaiDebateRun(data: ActiveKaiDebateRequest): Promise<Response> {
    return readActiveKaiDebateRun(apiFetch, data);
  }

  static async cancelKaiDebateRun(data: {
    runId: string;
    userId: string;
    vaultOwnerToken: string;
  }): Promise<Response> {
    const query = new URLSearchParams({ user_id: data.userId }).toString();
    const response = await apiFetch(
      `/api/finance/analyze/run/${encodeURIComponent(data.runId)}/cancel?${query}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${data.vaultOwnerToken}`,
        },
      },
    );
    if (response.ok) {
      trackEvent("analysis_stream_aborted", {
        result: "expected_error",
        reason: "user_cancelled",
      });
    } else {
      trackEvent("analysis_stream_error", {
        result: "error",
      });
    }
    return response;
  }

  static async streamKaiDebateRun(data: {
    userId: string;
    runId: string;
    resumeCursor?: number;
    vaultOwnerToken: string;
    signal?: AbortSignal;
  }): Promise<Response> {
    const body = {
      user_id: data.userId,
      ticker: "RUN_RESUME",
      risk_profile: "balanced",
      run_id: data.runId,
      resume_cursor: data.resumeCursor ?? 0,
      context: {},
    };

    if (Capacitor.isNativePlatform()) {
      const nativeStreamPath = `/api/finance/analyze/run/${encodeURIComponent(data.runId)}/stream`;
      const requestOwner = snapshotVaultOwnerStreamSession();
      try {
        const vaultOwnerToken = data.vaultOwnerToken;
        if (!vaultOwnerToken) {
          return new Response(
            JSON.stringify({ error: "Vault must be unlocked" }),
            { status: 401 },
          );
        }

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            let sawTerminalEvent = false;
            let closed = false;
            let listener: { remove: () => void } | null = null;

            const cleanup = () => {
              if (listener) {
                listener.remove();
                listener = null;
              }
            };
            const close = () => {
              if (closed) return;
              closed = true;
              cleanup();
              controller.close();
            };
            const fail = (error: unknown) => {
              if (closed) return;
              closed = true;
              cleanup();
              controller.error(
                error instanceof Error ? error : new Error(String(error)),
              );
            };
            const handleAbort = () => {
              // Release only the native client attachment. The explicit
              // debate cancel action remains the only server-side cancel path.
              void Kai.cancelKaiAnalysisStream().catch(() => undefined);
              fail(new DOMException("Aborted", "AbortError"));
            };

            try {
              data.signal?.addEventListener("abort", handleAbort, {
                once: true,
              });
              listener = await Kai.addListener(
                KAI_STREAM_EVENT,
                (event: Record<string, unknown>) => {
                  if (closed) return;
                  const eventType =
                    typeof event.event === "string" ? event.event : null;
                  const envelopeCandidate = event.data;
                  if (!eventType || !isKaiStreamEnvelope(envelopeCandidate)) {
                    fail(new Error("Invalid native analyze stream event"));
                    return;
                  }

                  const envelope = envelopeCandidate as KaiStreamEnvelope;
                  if (envelope.event !== eventType) {
                    fail(new Error("Native SSE event mismatch"));
                    return;
                  }

                  if (envelope.terminal) {
                    sawTerminalEvent = true;
                  }

                  controller.enqueue(
                    encoder.encode(
                      `event: ${eventType}\ndata: ${JSON.stringify(envelope)}\n\n`,
                    ),
                  );
                },
              );

              await Kai.streamKaiAnalysis({
                body: body as Record<string, unknown>,
                vaultOwnerToken,
              });

              if (!sawTerminalEvent) {
                fail(
                  new Error(
                    "Native analyze stream ended without terminal event",
                  ),
                );
                return;
              }
              close();
            } catch (error) {
              handleNativeVaultOwnerStreamError(
                error,
                nativeStreamPath,
                requestOwner,
              );
              fail(error);
            } finally {
              data.signal?.removeEventListener("abort", handleAbort);
            }
          },
        });

        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      } catch (error) {
        console.error("[ApiService] Native streamKaiDebateRun error:", error);
        return new Response(
          JSON.stringify({ error: (error as Error).message }),
          {
            status: 500,
          },
        );
      }
    }

    const query = new URLSearchParams({
      user_id: data.userId,
      cursor: String(data.resumeCursor ?? 0),
    }).toString();
    return apiFetch(
      `/api/finance/analyze/run/${encodeURIComponent(data.runId)}/stream?${query}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${data.vaultOwnerToken}`,
        },
        signal: data.signal,
      },
    );
  }
}

// Re-export for convenience
export { getApiBaseUrl };
