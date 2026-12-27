import { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

import { getPythonApiUrl } from "@/app/api/_utils/backend";
import { fetchRepeatableRead } from "@/app/api/_utils/repeatable-read";
import {
  createUpstreamHeaders,
  resolveRequestId,
  withRequestIdJson,
  withRequestIdResponse,
} from "@/app/api/_utils/request-id";
import { resolveSlowRequestTimeoutMs } from "@/lib/utils/request-timeouts";

const ACCOUNT_API_TIMEOUT_MS = resolveSlowRequestTimeoutMs(45_000, {
  developmentFloorMs: 45_000,
  overrideEnvKey: "HUSHH_ACCOUNT_API_TIMEOUT_MS",
});

const ACCOUNT_RESPONSE_HEADERS = [
  "Cache-Control",
  "Content-Disposition",
  "Content-Length",
  "Content-Type",
  "Retry-After",
  "Vary",
  "WWW-Authenticate",
] as const;

function sanitizeAccountResponse(response: Response): Response {
  const headers = new Headers();
  for (const name of ACCOUNT_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isUpstreamTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const causeCode =
    typeof (error as Error & { cause?: { code?: unknown } }).cause?.code === "string"
      ? (error as Error & { cause: { code: string } }).cause.code
      : "";
  const message = error.message.toLowerCase();
  return (
    error.name === "TimeoutError" ||
    message.includes("timeout") ||
    message.includes("timed out") ||
    causeCode === "UND_ERR_HEADERS_TIMEOUT"
  );
}

async function proxyRequest(request: NextRequest, params: { path: string[] }) {
  const requestId = resolveRequestId(request);
  const path = params.path.join("/");
  const url = `${getPythonApiUrl(request)}/api/account/${path}${request.nextUrl.search}`;
  const authHeader = request.headers.get("authorization");
  const contentType = request.headers.get("content-type") || "";

  try {
    const headers = createUpstreamHeaders(requestId);
    if (authHeader) headers.set("Authorization", authHeader);

    let body: BodyInit | undefined;
    if (request.method !== "GET" && request.method !== "HEAD") {
      const requestBody = await request.text();
      if (requestBody.length > 0) {
        headers.set("Content-Type", contentType || "application/json");
        body = requestBody;
      }
    }

    // Opened with every signed-in page and only lists the owner's own devices.
    const send = request.method === "GET" && path === "trusted-devices" ? fetchRepeatableRead : fetch;
    const response = await send(url, {
      method: request.method,
      headers,
      body,
      // Full account erasure can take longer than normal account reads.
      // Return a structured timeout before the browser's 180 s ceiling.
      signal: AbortSignal.timeout(
        path === "delete-lost-vault" && request.method === "POST"
          ? 170_000
          : ACCOUNT_API_TIMEOUT_MS,
      ),
    });
    // Preserve the backend's status body and lifecycle headers byte-for-byte.
    // In particular, session-status 423 responses carry the bounded re-probe
    // interval and all authenticated responses are explicitly non-cacheable.
    // Only end-to-end account response headers are forwarded; provider cookies
    // and hop-by-hop transport headers must not cross the service boundary.
    return withRequestIdResponse(requestId, sanitizeAccountResponse(response));
  } catch (error) {
    const statusCode = isUpstreamTimeoutError(error) ? 504 : 502;
    return withRequestIdJson(
      requestId,
      {
        error: "Account API unavailable",
        message: "The account request could not be completed right now.",
      },
      { status: statusCode }
    );
  }
}

export async function GET(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> }
) {
  return proxyRequest(request, await props.params);
}

export async function POST(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> }
) {
  return proxyRequest(request, await props.params);
}

export async function PATCH(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> }
) {
  return proxyRequest(request, await props.params);
}

export async function PUT(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> }
) {
  return proxyRequest(request, await props.params);
}

export async function DELETE(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> }
) {
  return proxyRequest(request, await props.params);
}
