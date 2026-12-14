// app/api/vault/status/route.ts

/**
 * Vault Status API - Token-Enforced Metadata
 *
 * GET endpoint for checking domain activity status without fetching encrypted data.
 * Returns domain activity metadata (e.g. Kai and PKM domains).
 * Proxies to Python backend /db/vault/status
 */

import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getPythonApiUrl } from "@/app/api/_utils/backend";
import { createHotGetJsonCache } from "@/app/api/_utils/hot-get-json-cache";
import { resolveSlowRequestTimeoutMs } from "@/lib/utils/request-timeouts";

export const dynamic = "force-dynamic";

const UPSTREAM_TIMEOUT_MS = resolveSlowRequestTimeoutMs(20_000);
const hotGet = createHotGetJsonCache({
  freshTtlMs: 30 * 1000,
  staleTtlMs: 5 * 60 * 1000,
});

async function readJsonBody(request: NextRequest): Promise<Record<string, unknown>> {
  const raw = await request.text().catch(() => "");
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function buildCacheKey(
  backendUrl: string,
  userId: string,
  firebaseAuthHeader: string,
  consentToken: string,
): string {
  const tokenDigest = createHash("sha256")
    .update(`${firebaseAuthHeader}:${consentToken}`)
    .digest("hex")
    .slice(0, 24);
  return `${backendUrl}:${userId}:${tokenDigest}`;
}

async function proxyVaultStatus(params: {
  backendUrl: string;
  userId: string;
  consentToken: string;
  firebaseAuthHeader: string;
}) {
  const response = await fetch(`${params.backendUrl}/db/vault/status`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: params.firebaseAuthHeader,
    },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    body: JSON.stringify({
      userId: params.userId,
      consentToken: params.consentToken,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error("[API] Backend error:", response.status, errorText);
    return {
      status: response.status,
      payload: { error: "Backend error", details: errorText },
    };
  }

  return {
    status: response.status,
    payload: await response.json(),
  };
}

async function handleStatusRequest(params: {
  request: NextRequest;
  userId: string | null;
  consentToken: string | null;
  firebaseAuthHeader: string | null;
}) {
  if (!params.firebaseAuthHeader) {
    return NextResponse.json(
      { error: "Missing Authorization header (Firebase ID token required)" },
      { status: 401 }
    );
  }

  if (!params.userId || !params.consentToken) {
    return NextResponse.json(
      { error: "userId and consentToken are required" },
      { status: 400 }
    );
  }

  const backendUrl = getPythonApiUrl(params.request);
  const hotCacheKey = buildCacheKey(
    backendUrl,
    params.userId,
    params.firebaseAuthHeader,
    params.consentToken,
  );
  const cached = hotGet.read(hotCacheKey);
  if (cached) {
    return NextResponse.json(cached.payload, { status: cached.status });
  }

  const existing = hotGet.getInflight(hotCacheKey);
  if (existing) {
    const deduped = await existing;
    return NextResponse.json(deduped.payload, { status: deduped.status });
  }

  try {
    const load = proxyVaultStatus({
      backendUrl,
      userId: params.userId,
      consentToken: params.consentToken,
      firebaseAuthHeader: params.firebaseAuthHeader,
    });
    hotGet.setInflight(hotCacheKey, load);
    const result = await load;

    if (result.status === 200) {
      hotGet.write(hotCacheKey, result);
    } else if (result.status >= 500) {
      const stale = hotGet.read(hotCacheKey, { allowStale: true });
      if (stale) {
        return NextResponse.json(stale.payload, { status: stale.status });
      }
    }

    return NextResponse.json(result.payload, { status: result.status });
  } catch (error) {
    console.error("[API] Vault status fetch error:", error);
    const stale = hotGet.read(hotCacheKey, { allowStale: true });
    if (stale) {
      return NextResponse.json(stale.payload, { status: stale.status });
    }
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  } finally {
    hotGet.clearInflight(hotCacheKey);
  }
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  return handleStatusRequest({
    request,
    userId: searchParams.get("userId"),
    consentToken: searchParams.get("consentToken"),
    firebaseAuthHeader: request.headers.get("authorization"),
  });
}

export async function POST(request: NextRequest) {
  const body = await readJsonBody(request);
  return handleStatusRequest({
    request,
    userId: typeof body.userId === "string" ? body.userId : null,
    consentToken: typeof body.consentToken === "string" ? body.consentToken : null,
    firebaseAuthHeader: request.headers.get("authorization"),
  });
}
