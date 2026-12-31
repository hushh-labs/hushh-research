
import { NextRequest } from "next/server";
import { getPythonApiUrl } from "@/app/api/_utils/backend";
import { createUpstreamHeaders, resolveRequestId, withRequestIdJson } from "@/app/api/_utils/request-id";


function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function POST(request: NextRequest) {
  const requestId = resolveRequestId(request);
  try {
    const authHeader = request.headers.get("authorization");
    if (!authHeader) {
      return withRequestIdJson(requestId, { error: "Missing Authorization header" }, { status: 401 });
    }
    // Forwarded as sent: the backend refuses a reset without its confirmation.
    const requestBody = await request.text();
    const response = await fetch(`${getPythonApiUrl(request)}/api/account/reset`, {
      method: "POST",
      headers: createUpstreamHeaders(requestId, {
        "Content-Type": "application/json",
        Authorization: authHeader,
      }),
      body: requestBody || undefined,
    });
    if (!response.ok) {
      console.warn("[API] Account reset refused", { requestId, status: response.status });
    }
    // The error object stays an object, so the app can act on its code.
    const payload = parseJsonObject(await response.text()) ?? {
      error: "Failed to reset account",
    };
    return withRequestIdJson(requestId, payload, {
      status: response.status,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    console.error("[API] Reset account proxy error", {
      requestId,
      errorType: error instanceof Error ? error.name : "unknown",
    });
    return withRequestIdJson(requestId, { error: "Internal server error" }, { status: 500 });
  }
}
