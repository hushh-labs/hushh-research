import { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

import { getPythonApiUrl } from "@/app/api/_utils/backend";
import {
  createUpstreamHeaders,
  resolveRequestId,
  withRequestIdJson,
} from "@/app/api/_utils/request-id";

function isPrivateProviderPath(path: string): boolean {
  return path.startsWith("plaid/vault/");
}

function withFinanceJson(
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
    error &&
    typeof error === "object" &&
    "cause" in error &&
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
): AbortSignal {
  if (!timeoutMs) {
    return requestSignal;
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const anySignal = (
    AbortSignal as typeof AbortSignal & {
      any?: (signals: AbortSignal[]) => AbortSignal;
    }
  ).any;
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
    requestSignal.addEventListener("abort", () => abortFrom(requestSignal), {
      once: true,
    });
    timeoutSignal.addEventListener("abort", () => abortFrom(timeoutSignal), {
      once: true,
    });
  }
  return controller.signal;
}

function buildUpstreamFailurePayload() {
  return {
    error: "Upstream request failed",
    message: "The request could not be completed right now. Please try again.",
  };
}

function resolveFinanceUpstreamTimeoutMs(path: string): number | null {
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

  const cause = error as Error & {
    cause?: { code?: unknown; message?: unknown };
  };
  return {
    name: error.name,
    message: error.message,
    causeCode:
      typeof cause.cause?.code === "string" ? cause.cause.code : undefined,
    causeMessage:
      typeof cause.cause?.message === "string"
        ? cause.cause.message
        : undefined,
  };
}

/**
 * Canonical Finance Catch-All Proxy
 *
 * Forwards requests from /api/finance/* to the Python backend.
 * Supports JSON, multipart statement imports, Plaid vault passthrough, and SSE streams.
 */
export async function POST(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> },
) {
  const params = await props.params;
  return proxyRequest(request, params);
}

export async function GET(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> },
) {
  const params = await props.params;
  return proxyRequest(request, params);
}

export async function PATCH(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> },
) {
  const params = await props.params;
  return proxyRequest(request, params);
}

export async function DELETE(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> },
) {
  const params = await props.params;
  return proxyRequest(request, params);
}

async function proxyRequest(request: NextRequest, params: { path: string[] }) {
  const requestId = resolveRequestId(request);
  const path = params.path.join("/");
  const queryString = request.nextUrl.search;
  const url = `${getPythonApiUrl(request)}/api/finance/${path}${queryString}`;

  const authHeader = request.headers.get("authorization");
  const acceptHeader = request.headers.get("accept");
  const consentHeader =
    request.headers.get("x-hushh-consent") ||
    request.headers.get("X-Hushh-Consent");
  const voiceTurnIdHeader =
    request.headers.get("x-voice-turn-id") ||
    request.headers.get("X-Voice-Turn-Id");
  const contentType = request.headers.get("content-type") || "";
  console.log(
    `[Finance API] request_id=${requestId} method=${request.method} path=${path} auth=${Boolean(authHeader)} content_type=${contentType || "none"}`,
  );

  try {
    const headers = createUpstreamHeaders(requestId);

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

    if (request.method === "GET" || request.method === "DELETE") {
      body = undefined;
    } else if (contentType.includes("multipart/form-data")) {
      const formData = await request.formData();
      body = formData;
      console.log("[Finance API] Forwarding multipart form data");
    } else {
      headers.set("Content-Type", "application/json");
      body = await request.text();
    }

    const upstreamTimeoutMs = resolveFinanceUpstreamTimeoutMs(path);

    const response = await fetch(url, {
      method: request.method,
      headers,
      body,
      cache: path.startsWith("market/") ? "no-store" : undefined,
      signal: resolveUpstreamSignal(request.signal, upstreamTimeoutMs),
    });

    const responseContentType = response.headers.get("content-type");
    if (responseContentType?.includes("text/event-stream")) {
      console.log(`[Finance API] request_id=${requestId} sse_pass_through=true`);
      const streamHeaders: Record<string, string> = {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Content-Encoding": "none",
        "X-Accel-Buffering": "no",
        "x-request-id": requestId,
      };
      const agentConversationId = response.headers.get(
        "x-agent-conversation-id",
      );
      const agentModel = response.headers.get("x-agent-model");
      if (agentConversationId) {
        streamHeaders["X-Agent-Conversation-Id"] = agentConversationId;
      }
      if (agentModel) {
        streamHeaders["X-Agent-Model"] = agentModel;
      }
      return new Response(response.body, {
        status: response.status,
        headers: streamHeaders,
      });
    }

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const expectedAnalyzeRunMiss =
        path === "analyze/run/active" &&
        response.status === 404 &&
        typeof data === "object" &&
        data !== null &&
        typeof (data as { detail?: { code?: unknown } }).detail?.code ===
          "string" &&
        (data as { detail: { code: string } }).detail.code ===
          "ANALYZE_RUN_NOT_FOUND";
      if (expectedAnalyzeRunMiss) {
        console.info(
          `[Finance API] request_id=${requestId} no_active_analyze_run status=${response.status}`,
        );
      } else if (isPrivateProviderPath(path)) {
        console.error(
          `[Finance API] request_id=${requestId} upstream_status=${response.status} path=${path}`,
        );
      } else {
        console.error(
          `[Finance API] request_id=${requestId} upstream_status=${response.status} path=${path}`,
          data,
        );
      }
      return withFinanceJson(requestId, path, data, {
        status: response.status,
      });
    }

    return withFinanceJson(requestId, path, data);
  } catch (error) {
    if (isUpstreamTimeoutError(error)) {
      console.error(
        `[Finance API] request_id=${requestId} upstream_timeout path=${path}`,
        summarizeProxyError(error, {
          omitDetails: isPrivateProviderPath(path),
        }),
      );
      return withFinanceJson(requestId, path, buildUpstreamFailurePayload(), {
        status: 504,
      });
    }

    if (isClientAbortError(error)) {
      console.info(
        `[Finance API] request_id=${requestId} client_aborted path=${path}`,
      );
      return withFinanceJson(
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
      `[Finance API] request_id=${requestId} proxy_error path=${path}`,
      summarizeProxyError(error, { omitDetails: isPrivateProviderPath(path) }),
    );
    const statusCode = isUpstreamTimeoutError(error) ? 504 : 502;
    return withFinanceJson(requestId, path, buildUpstreamFailurePayload(), {
      status: statusCode,
    });
  }
}
