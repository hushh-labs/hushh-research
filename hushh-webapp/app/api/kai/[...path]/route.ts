import { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

import { getPythonApiUrl } from "@/app/api/_utils/backend";
import {
  createUpstreamHeaders,
  resolveRequestId,
  withRequestIdJson,
} from "@/app/api/_utils/request-id";
import { resolveSlowRequestTimeoutMs } from "@/lib/utils/request-timeouts";

const GMAIL_PROXY_TIMEOUT_MS = resolveSlowRequestTimeoutMs(15_000, {
  developmentFloorMs: 15_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_TIMEOUT_MS",
});
// Receipt sync only queues a durable backend job, but Cloud SQL pool pressure
// can make that admission take longer than an ordinary Gmail read. Keep this
// distinct from the generic Gmail budget so a queued sync is never presented
// to the owner as a failed request after the backend has accepted it.
const GMAIL_SYNC_TIMEOUT_MS = resolveSlowRequestTimeoutMs(30_000, {
  developmentFloorMs: 30_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_SYNC_TIMEOUT_MS",
});
const GMAIL_STATUS_TIMEOUT_MS = resolveSlowRequestTimeoutMs(30_000, {
  developmentFloorMs: 30_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_STATUS_TIMEOUT_MS",
});
const GMAIL_RECEIPTS_TIMEOUT_MS = resolveSlowRequestTimeoutMs(45_000, {
  developmentFloorMs: 45_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_RECEIPTS_TIMEOUT_MS",
});
const GMAIL_LIVE_RECEIPTS_TIMEOUT_MS = resolveSlowRequestTimeoutMs(75_000, {
  developmentFloorMs: 75_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_LIVE_RECEIPTS_TIMEOUT_MS",
});
const GMAIL_RECEIPT_RESOLVE_TIMEOUT_MS = resolveSlowRequestTimeoutMs(60_000, {
  developmentFloorMs: 60_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_RECEIPT_RESOLVE_TIMEOUT_MS",
});
// The backend reads the mailbox, then waits for one model answer (up to about 70 s in all).
const GMAIL_RECEIPT_NOTICE_TIMEOUT_MS = resolveSlowRequestTimeoutMs(90_000, {
  developmentFloorMs: 90_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_RECEIPT_NOTICE_TIMEOUT_MS",
});
// Nudges do a bounded live inbox read after the Gmail shell has rendered. Give
// that non-blocking panel enough time for Google to answer instead of turning a
// healthy, merely slow mailbox into a false load failure.
const GMAIL_NUDGES_TIMEOUT_MS = resolveSlowRequestTimeoutMs(30_000, {
  developmentFloorMs: 30_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_NUDGES_TIMEOUT_MS",
});
const GMAIL_RECEIPTS_MEMORY_PREVIEW_TIMEOUT_MS = resolveSlowRequestTimeoutMs(45_000, {
  developmentFloorMs: 45_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_RECEIPTS_MEMORY_PREVIEW_TIMEOUT_MS",
});
const GMAIL_RECONCILE_TIMEOUT_MS = resolveSlowRequestTimeoutMs(30_000, {
  developmentFloorMs: 30_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_RECONCILE_TIMEOUT_MS",
});
const GMAIL_CONNECT_COMPLETE_TIMEOUT_MS = resolveSlowRequestTimeoutMs(30_000, {
  // Local development uses the UAT-backed Cloud SQL proxy. OAuth persistence
  // can legitimately spend longer waiting for that shared pool than the
  // ordinary Gmail read budget; keep a bounded margin for the callback.
  developmentFloorMs: 45_000,
  overrideEnvKey: "HUSHH_KAI_GMAIL_CONNECT_COMPLETE_TIMEOUT_MS",
});
function isGmailPath(path: string): boolean {
  return path === "gmail" || path.startsWith("gmail/");
}

function isLiveReceiptPath(path: string): boolean {
  return (
    path === "gmail/receipts/scan" ||
    path === "gmail/receipts/detail" ||
    path === "gmail/receipts/resolve" ||
    isReceiptNoticePath(path)
  );
}

/** One's mailbox check and the email behind a finding. The check includes a model call, so it gets a longer budget. */
function isReceiptNoticePath(path: string): boolean {
  return path === "gmail/receipts/notice" || path === "gmail/receipts/notice/source";
}

function isPrivateProviderPath(path: string): boolean {
  return isLiveReceiptPath(path) || path.startsWith("plaid/vault/");
}

const LIVE_RECEIPT_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  GMAIL_RECEIPT_OWNER_REQUIRED:
    "Receipt access requires the current vault owner.",
  GMAIL_RECEIPT_VAULT_REQUIRED:
    "Open your private vault before loading receipts.",
  GMAIL_NOT_CONNECTED: "Connect Gmail before loading receipts.",
  GMAIL_READ_PERMISSION_REQUIRED:
    "Reconnect Gmail to grant email reading permission.",
  GMAIL_REAUTH_REQUIRED: "Reconnect Gmail before loading receipts.",
  GMAIL_CONNECTION_CHANGED:
    "The Gmail connection changed. Retry the receipt request.",
  GMAIL_RECEIPT_SCAN_IN_PROGRESS:
    "A receipt scan is already running for this account.",
  GMAIL_RECEIPT_NOT_FOUND: "The selected receipt is not available.",
  GMAIL_RECEIPT_SCAN_TIMEOUT:
    "The Gmail receipt scan timed out. Please try again.",
  GMAIL_RECEIPT_DETAIL_TIMEOUT:
    "The Gmail receipt detail timed out. Please try again.",
  GMAIL_RECEIPT_EXTRACTION_TIMEOUT:
    "Receipt extraction timed out. Please try again.",
  GMAIL_PROVIDER_UNAVAILABLE:
    "Gmail is temporarily unavailable. Please try again.",
  GMAIL_RECEIPT_RESPONSE_TOO_LARGE:
    "The bounded Gmail receipt response was too large.",
  GMAIL_RECEIPT_INVALID_RESPONSE:
    "Gmail returned an invalid receipt response.",
  GMAIL_RECEIPT_CHECKPOINT_EXPIRED: "Saved Mail progress expired. Saved receipts are safe.",
  GMAIL_RECEIPT_ACCOUNT_CHANGED: "The Mail account changed. Reopen Mail to continue.",
  GMAIL_RECEIPT_CURSOR_EXPIRED:
    "Receipt continuation expired. Start a new scan.",
  GMAIL_RECEIPT_CONTRACT_MISMATCH:
    "Receipt sync could not validate its response. Please try again later.",
  GMAIL_RECEIPT_EXTRACTION_INVALID:
    "Receipt extraction returned an invalid result.",
  GMAIL_RECEIPT_EXTRACTION_UNVERIFIED:
    "Receipt extraction could not be verified from the message.",
  GMAIL_RECEIPT_EXTRACTION_UNAVAILABLE:
    "Receipt extraction is temporarily unavailable.",
  GMAIL_RECEIPT_NOTICE_TIMEOUT: "One couldn't finish checking in time.",
  GMAIL_RECEIPT_NOTICE_UNAVAILABLE: "One can't check right now.",
  GMAIL_RECEIPT_NOTICE_INVALID: "One got an unusable answer.",
  GMAIL_RECEIPT_NOTICE_IN_PROGRESS: "One is already checking.",
  GMAIL_RECEIPT_RESOLVE_BUSY:
    "Deep receipt resolution is busy. Please try again shortly.",
  GMAIL_RECEIPT_RESOLVE_TIMEOUT:
    "Checking receipt details timed out. Please try again.",
  GMAIL_RECEIPT_RESOLVE_UNAVAILABLE:
    "Receipt details couldn't be checked right now. Please try again.",
  GMAIL_RECEIPT_RESOLVE_IN_PROGRESS:
    "Receipt details are already being checked.",
  GMAIL_RECEIPT_UNAVAILABLE:
    "Receipts are temporarily unavailable. Please try again.",
};

function withKaiJson(
  requestId: string,
  path: string,
  body: unknown,
  init?: ResponseInit,
) {
  const response = withRequestIdJson(requestId, body, init);
  if (isPrivateProviderPath(path)) {
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
    response.headers.set("Pragma", "no-cache");
  }
  return response;
}

function sanitizeLiveReceiptErrorPayload(
  path: string,
  value: unknown,
): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const detail = (value as { detail?: unknown }).detail;
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      const code = (detail as { code?: unknown }).code;
      if (typeof code === "string" && LIVE_RECEIPT_ERROR_MESSAGES[code]) {
        return {
          detail: {
            code,
            message: LIVE_RECEIPT_ERROR_MESSAGES[code],
            retryable: (detail as { retryable?: unknown }).retryable !== false &&
              ["GMAIL_CONNECTION_CHANGED", "GMAIL_RECEIPT_SCAN_IN_PROGRESS",
                "GMAIL_PROVIDER_UNAVAILABLE", "GMAIL_RECEIPT_SCAN_TIMEOUT",
                "GMAIL_RECEIPT_DETAIL_TIMEOUT", "GMAIL_RECEIPT_EXTRACTION_TIMEOUT",
                "GMAIL_RECEIPT_EXTRACTION_UNAVAILABLE", "GMAIL_RECEIPT_NOTICE_TIMEOUT",
                "GMAIL_RECEIPT_NOTICE_UNAVAILABLE", "GMAIL_RECEIPT_NOTICE_IN_PROGRESS",
                "GMAIL_RECEIPT_RESOLVE_BUSY", "GMAIL_RECEIPT_RESOLVE_TIMEOUT",
                "GMAIL_RECEIPT_RESOLVE_UNAVAILABLE", "GMAIL_RECEIPT_RESOLVE_IN_PROGRESS"].includes(code),
          },
        };
      }
    }
  }
  return buildUpstreamFailurePayload(path, null);
}

function isUpstreamTimeoutError(error: unknown): boolean {
  const name =
    error && typeof error === "object" && "name" in error
      ? String((error as { name?: unknown }).name || "")
      : "";
  const normalizedMessage =
    error && typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message || "").toLowerCase()
      : String(error || "").toLowerCase();
  const causeCode =
    error && typeof error === "object" && "cause" in error &&
    typeof (error as { cause?: { code?: unknown } }).cause?.code === "string"
      ? (error as { cause: { code: string } }).cause.code
      : "";
  return (
    name === "TimeoutError" ||
    normalizedMessage.includes("timed out") ||
    normalizedMessage.includes("timeout") ||
    causeCode === "UND_ERR_HEADERS_TIMEOUT"
  );
}

function isClientAbortError(error: unknown): boolean {
  const name =
    typeof (error as { name?: unknown })?.name === "string"
      ? (error as { name: string }).name
      : "";
  const message = error instanceof Error ? error.message : String(error);
  const normalizedMessage = message.toLowerCase();
  return name === "AbortError" || normalizedMessage.includes("abort");
}

function resolveUpstreamSignal(
  requestSignal: AbortSignal,
  timeoutMs: number | null,
  options?: { ignoreClientAbort?: boolean }
): AbortSignal {
  if (options?.ignoreClientAbort) {
    return timeoutMs ? AbortSignal.timeout(timeoutMs) : new AbortController().signal;
  }
  if (!timeoutMs) {
    return requestSignal;
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const anySignal = (AbortSignal as typeof AbortSignal & {
    any?: (signals: AbortSignal[]) => AbortSignal;
  }).any;
  if (typeof anySignal === "function") {
    return anySignal([requestSignal, timeoutSignal]);
  }

  const controller = new AbortController();
  const abortFrom = (signal: AbortSignal) => {
    if (controller.signal.aborted) return;
    controller.abort(signal.reason);
  };
  if (requestSignal.aborted) {
    abortFrom(requestSignal);
  } else if (timeoutSignal.aborted) {
    abortFrom(timeoutSignal);
  } else {
    requestSignal.addEventListener("abort", () => abortFrom(requestSignal), { once: true });
    timeoutSignal.addEventListener("abort", () => abortFrom(timeoutSignal), { once: true });
  }
  return controller.signal;
}

function buildUpstreamFailurePayload(path: string, error: unknown) {
  if (!isGmailPath(path)) {
    return {
      error: "Upstream request failed",
      message: "The request could not be completed right now. Please try again.",
    };
  }

  if (path === "gmail/sync") {
    return {
      error: "Gmail sync unavailable",
      message: "We couldn't start Gmail sync right now. Please try again in a moment.",
    };
  }

  if (path === "gmail/reconcile") {
    return {
      error: "Gmail refresh unavailable",
      message: isUpstreamTimeoutError(error)
        ? "Gmail is taking a little longer to refresh right now. Please try again in a moment."
        : "We couldn't refresh your Gmail connection right now. Please try again in a moment.",
    };
  }

  if (path.startsWith("gmail/status/")) {
    return {
      error: "Gmail status unavailable",
      message: "We couldn't check your Gmail connection right now. Please try again in a moment.",
    };
  }

  if (path.startsWith("gmail/receipts-memory/")) {
    return {
      error: "Receipt summary unavailable",
      message: "We couldn't create your shopping summary right now. Please try again in a moment.",
    };
  }

  if (path === "gmail/receipts/scan") {
    return {
      detail: {
        code: isUpstreamTimeoutError(error)
          ? "GMAIL_RECEIPT_SCAN_TIMEOUT" : "GMAIL_RECEIPT_UNAVAILABLE",
        message: isUpstreamTimeoutError(error)
          ? LIVE_RECEIPT_ERROR_MESSAGES.GMAIL_RECEIPT_SCAN_TIMEOUT
          : LIVE_RECEIPT_ERROR_MESSAGES.GMAIL_RECEIPT_UNAVAILABLE,
        retryable: isUpstreamTimeoutError(error),
      },
    };
  }

  if (isReceiptNoticePath(path)) {
    return {
      detail: {
        code: isUpstreamTimeoutError(error) ? "GMAIL_RECEIPT_NOTICE_TIMEOUT" : "GMAIL_RECEIPT_NOTICE_UNAVAILABLE",
        message: isUpstreamTimeoutError(error)
          ? LIVE_RECEIPT_ERROR_MESSAGES.GMAIL_RECEIPT_NOTICE_TIMEOUT
          : LIVE_RECEIPT_ERROR_MESSAGES.GMAIL_RECEIPT_NOTICE_UNAVAILABLE,
        retryable: true,
      },
    };
  }

  if (path === "gmail/receipts/resolve") {
    const timeout = isUpstreamTimeoutError(error);
    return {
      detail: {
        code: timeout
          ? "GMAIL_RECEIPT_RESOLVE_TIMEOUT"
          : "GMAIL_RECEIPT_RESOLVE_UNAVAILABLE",
        message: timeout
          ? LIVE_RECEIPT_ERROR_MESSAGES.GMAIL_RECEIPT_RESOLVE_TIMEOUT
          : LIVE_RECEIPT_ERROR_MESSAGES.GMAIL_RECEIPT_RESOLVE_UNAVAILABLE,
        retryable: true,
      },
    };
  }

  if (path === "gmail/receipts/detail") {
    return {
      error: "Receipt detail unavailable",
      message:
        "We couldn't load that Mail receipt right now. Please try again in a moment.",
    };
  }

  if (path.startsWith("gmail/receipts/")) {
    return {
      error: "Receipts unavailable",
      message: "We couldn't load your receipts right now. Please try again in a moment.",
    };
  }

  return {
    error: "Gmail temporarily unavailable",
    message: isUpstreamTimeoutError(error)
      ? "Gmail is taking too long to respond right now. Please try again in a moment."
      : "Gmail is temporarily unavailable. Please try again in a moment.",
  };
}

function resolveKaiUpstreamTimeoutMs(path: string): number | null {
  if (path === "gmail/sync") {
    return GMAIL_SYNC_TIMEOUT_MS;
  }
  if (path.startsWith("gmail/status/")) {
    return GMAIL_STATUS_TIMEOUT_MS;
  }
  if (isReceiptNoticePath(path)) {
    return GMAIL_RECEIPT_NOTICE_TIMEOUT_MS;
  }
  if (path === "gmail/receipts/resolve") {
    return GMAIL_RECEIPT_RESOLVE_TIMEOUT_MS;
  }
  if (isLiveReceiptPath(path)) {
    return GMAIL_LIVE_RECEIPTS_TIMEOUT_MS;
  }
  if (path.startsWith("gmail/receipts/")) {
    return GMAIL_RECEIPTS_TIMEOUT_MS;
  }
  if (path === "gmail/receipts-memory/preview") {
    return GMAIL_RECEIPTS_MEMORY_PREVIEW_TIMEOUT_MS;
  }
  if (path === "gmail/reconcile") {
    return GMAIL_RECONCILE_TIMEOUT_MS;
  }
  if (path === "gmail/connect/complete") {
    return GMAIL_CONNECT_COMPLETE_TIMEOUT_MS;
  }
  if (path.startsWith("gmail/nudges/")) {
    return GMAIL_NUDGES_TIMEOUT_MS;
  }
  if (isGmailPath(path)) {
    return GMAIL_PROXY_TIMEOUT_MS;
  }
  if (path.startsWith("market/")) {
    return 20_000;
  }
  return null;
}

function summarizeProxyError(
  error: unknown,
  options?: { omitDetails?: boolean },
): Record<string, unknown> {
  if (options?.omitDetails) {
    return {
      name:
        error && typeof error === "object" && "name" in error
          ? String((error as { name?: unknown }).name || "Error")
          : "Error",
    };
  }
  if (!(error instanceof Error)) {
    return { message: String(error) };
  }

  const cause = error as Error & { cause?: { code?: unknown; message?: unknown } };
  return {
    name: error.name,
    message: error.message,
    causeCode: typeof cause.cause?.code === "string" ? cause.cause.code : undefined,
    causeMessage: typeof cause.cause?.message === "string" ? cause.cause.message : undefined,
  };
}

/**
 * Kai Catch-All Proxy
 *
 * Forwards all requests from /api/kai/* to the Python backend.
 * Supports:
 * - JSON requests (chat, analyze, etc.)
 * - Multipart form data (portfolio import)
 * - SSE streaming (analysis stream)
 */
export async function POST(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> }
) {
  const params = await props.params;
  return proxyRequest(request, params);
}

export async function GET(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> }
) {
  const params = await props.params;
  return proxyRequest(request, params);
}

export async function PATCH(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> }
) {
  const params = await props.params;
  return proxyRequest(request, params);
}

export async function DELETE(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> }
) {
  const params = await props.params;
  return proxyRequest(request, params);
}

async function proxyRequest(request: NextRequest, params: { path: string[] }) {
  const requestId = resolveRequestId(request);
  const path = params.path.join("/");
  // Forward query string to backend
  const queryString = request.nextUrl.search;
  const url = `${getPythonApiUrl(request)}/api/kai/${path}${queryString}`;

  // Debug: Check if Authorization header is present
  const authHeader = request.headers.get("authorization");
  const acceptHeader = request.headers.get("accept");
  const consentHeader =
    request.headers.get("x-hushh-consent") || request.headers.get("X-Hushh-Consent");
  const voiceTurnIdHeader =
    request.headers.get("x-voice-turn-id") || request.headers.get("X-Voice-Turn-Id");
  const contentType = request.headers.get("content-type") || "";
  console.log(
    `[Kai API] request_id=${requestId} method=${request.method} path=${path} auth=${Boolean(authHeader)} content_type=${contentType || "none"}`
  );

  try {
    const headers = createUpstreamHeaders(requestId);
    
    // Copy authorization header
    if (authHeader) {
      headers.set("Authorization", authHeader);
    }
    if (consentHeader) {
      headers.set("X-Hushh-Consent", consentHeader);
    }
    if (acceptHeader) {
      headers.set("Accept", acceptHeader);
    }
    if (voiceTurnIdHeader) {
      headers.set("X-Voice-Turn-Id", voiceTurnIdHeader);
    }

    let body: BodyInit | undefined;
    
    // Handle different content types
    if (request.method === "GET" || request.method === "DELETE") {
      body = undefined;
    } else if (contentType.includes("multipart/form-data")) {
      // For file uploads, pass through the FormData
      // Don't set Content-Type - let fetch set it with boundary
      const formData = await request.formData();
      body = formData;
      console.log(`[Kai API] Forwarding multipart form data`);
    } else {
      // For JSON requests
      headers.set("Content-Type", "application/json");
      body = await request.text();
    }

    const upstreamTimeoutMs = resolveKaiUpstreamTimeoutMs(path);

    const response = await fetch(url, {
      method: request.method,
      headers: headers,
      body: body,
      cache: isLiveReceiptPath(path) || path.startsWith("market/") ? "no-store" : undefined,
      // The callback page can close as soon as the provider hands control
      // back. Its single-use code exchange must still finish within the
      // bounded server timeout so the Gmail opener can recover from persisted
      // connection state on focus/close.
      signal: resolveUpstreamSignal(request.signal, upstreamTimeoutMs, {
        ignoreClientAbort: path === "gmail/connect/complete",
      }),
    });

    // Check for SSE stream response
    const responseContentType = response.headers.get("content-type");
    if (responseContentType?.includes("text/event-stream")) {
      console.log(`[Kai API] request_id=${requestId} sse_pass_through=true`);
      const headers: Record<string, string> = {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "Content-Encoding": "none",
        "X-Accel-Buffering": "no",
        "x-request-id": requestId,
      };
      const agentConversationId = response.headers.get("x-agent-conversation-id");
      const agentModel = response.headers.get("x-agent-model");
      if (agentConversationId) {
        headers["X-Agent-Conversation-Id"] = agentConversationId;
      }
      if (agentModel) {
        headers["X-Agent-Model"] = agentModel;
      }
      // Return SSE stream directly without parsing
      return new Response(response.body, {
        status: response.status,
        headers,
      });
    }

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const expectedAnalyzeRunMiss =
        path === "analyze/run/active" &&
        response.status === 404 &&
        typeof data === "object" &&
        data !== null &&
        typeof (data as { detail?: { code?: unknown } }).detail?.code === "string" &&
        (data as { detail: { code: string } }).detail.code === "ANALYZE_RUN_NOT_FOUND";
      if (expectedAnalyzeRunMiss) {
        console.info(
          `[Kai API] request_id=${requestId} no_active_analyze_run status=${response.status}`
        );
      } else {
        if (isPrivateProviderPath(path)) {
          console.error(
            `[Kai API] request_id=${requestId} upstream_status=${response.status} path=${path}`,
          );
        } else {
          console.error(
            `[Kai API] request_id=${requestId} upstream_status=${response.status} path=${path}`,
            data,
          );
        }
      }
      return withKaiJson(
        requestId,
        path,
        isLiveReceiptPath(path)
          ? sanitizeLiveReceiptErrorPayload(path, data)
          : data,
        { status: response.status },
      );
    }

    return withKaiJson(requestId, path, data);
  } catch (error) {
    // AbortSignal.timeout() may surface as an AbortError with an "aborted"
    // message in some Node/Undici versions. Check timeout first or a server
    // deadline is incorrectly reported to the browser as a user cancellation.
    if (isUpstreamTimeoutError(error)) {
      console.error(
        `[Kai API] request_id=${requestId} upstream_timeout path=${path}`,
        summarizeProxyError(error, { omitDetails: isPrivateProviderPath(path) }),
      );
      return withKaiJson(
        requestId,
        path,
        buildUpstreamFailurePayload(path, error),
        { status: 504 },
      );
    }

    if (isClientAbortError(error)) {
      console.info(
        `[Kai API] request_id=${requestId} client_aborted path=${path}`,
      );
      return withKaiJson(
        requestId,
        path,
        {
          error: "Request cancelled",
          message: "The request was cancelled.",
        },
        { status: 499 },
      );
    }

    console.error(
      `[Kai API] request_id=${requestId} proxy_error path=${path}`,
      summarizeProxyError(error, { omitDetails: isPrivateProviderPath(path) }),
    );
    const statusCode = isUpstreamTimeoutError(error) ? 504 : 502;
    return withKaiJson(
      requestId,
      path,
      buildUpstreamFailurePayload(path, error),
      { status: statusCode },
    );
  }
}
