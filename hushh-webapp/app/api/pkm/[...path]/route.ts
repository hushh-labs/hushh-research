import { NextRequest } from "next/server";

import { getPythonApiUrl } from "@/app/api/_utils/backend";
import {
  createUpstreamHeaders,
  resolveRequestId,
  withRequestIdJson,
} from "@/app/api/_utils/request-id";
import { fetchRepeatableRead } from "@/app/api/_utils/repeatable-read";
import { createHotGetJsonCache } from "@/app/api/_utils/hot-get-json-cache";
import { CURRENT_PKM_MODEL_VERSION } from "@/lib/personal-knowledge-model/upgrade-contracts";
import { isRequestTimeoutError } from "@/lib/utils/request-timeouts";

export const dynamic = "force-dynamic";
const metadataHotGet = createHotGetJsonCache({
  freshTtlMs: 5 * 60 * 1000,
  staleTtlMs: 30 * 60 * 1000,
});
let discoveryCacheVersion = 0;
const PKM_PROXY_TIMEOUT_MS = Number.parseInt(process.env.PKM_PROXY_TIMEOUT_MS ?? "45000", 10);
const PKM_UPGRADE_STATUS_PROXY_TIMEOUT_MS = Number.parseInt(
  process.env.PKM_UPGRADE_STATUS_PROXY_TIMEOUT_MS ?? "90000",
  10
);
const PKM_PROXY_WRITE_TIMEOUT_MS = Number.parseInt(
  process.env.PKM_PROXY_WRITE_TIMEOUT_MS ?? "180000",
  10
);

type PkmProxyResult = {
  status: number;
  payload: unknown;
  correlationId: string | null;
  traceId: string | null;
  emptyState?: "pkm-metadata" | "pkm-domain-data" | "pkm-data";
};

function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function emptyMetadataPayload(pathStr: string) {
  const encodedUserId = pathStr.slice("metadata/".length).split("/")[0] || "";
  const userId = decodePathSegment(encodedUserId);
  return {
    user_id: userId,
    domains: [],
    total_attributes: 0,
    model_completeness: 0,
    model_version: CURRENT_PKM_MODEL_VERSION,
    stored_model_version: CURRENT_PKM_MODEL_VERSION,
    effective_model_version: CURRENT_PKM_MODEL_VERSION,
    target_model_version: CURRENT_PKM_MODEL_VERSION,
    upgrade_status: "current",
    upgradable_domains: [],
    last_upgraded_at: null,
    suggested_domains: [],
    last_updated: null,
  };
}

function emptyDomainDataPayload() {
  return {
    encrypted_blob: null,
    storage_mode: "domain",
    data_version: null,
    updated_at: null,
    manifest_revision: null,
    segment_ids: [],
  };
}

function emptyLegacyDataPayload() {
  return {
    ciphertext: null,
    iv: null,
    tag: null,
    algorithm: null,
    data_version: null,
    updated_at: null,
  };
}

function invalidateDiscoveryCacheForMutation(authorization: string): void {
  if (!authorization) return;
  discoveryCacheVersion += 1;
  metadataHotGet.invalidate((key) => key.endsWith(`:${authorization}`));
}

function isPersistentPkmMutation(
  method: "GET" | "POST" | "PUT" | "DELETE",
  pathStr: string,
  status: number,
): boolean {
  return (
    method !== "GET" &&
    status >= 200 &&
    status < 400 &&
    pathStr !== "store-domain/validate"
  );
}

function normalizeEmptyPkmGet(
  method: "GET" | "POST" | "PUT" | "DELETE",
  pathStr: string,
  result: PkmProxyResult
): PkmProxyResult {
  if (method !== "GET" || result.status !== 404) {
    return result;
  }
  if (pathStr.startsWith("metadata/")) {
    return {
      ...result,
      status: 200,
      payload: emptyMetadataPayload(pathStr),
      emptyState: "pkm-metadata",
    };
  }
  if (pathStr.startsWith("domain-data/")) {
    return {
      ...result,
      status: 200,
      payload: emptyDomainDataPayload(),
      emptyState: "pkm-domain-data",
    };
  }
  if (pathStr.startsWith("data/")) {
    return {
      ...result,
      status: 200,
      payload: emptyLegacyDataPayload(),
      emptyState: "pkm-data",
    };
  }
  return result;
}

async function proxyPkmRequest(
  request: NextRequest,
  paramsPromise: Promise<{ path: string[] }>,
  method: "GET" | "POST" | "PUT" | "DELETE"
) {
  const requestId = resolveRequestId(request);
  const { path } = await paramsPromise;
  const pathStr = path.join("/");
  const query = request.nextUrl.search;
  const authHeader = request.headers.get("Authorization") || "";
  // The client's PKM level decides whether the upgrade routes offer it the
  // reserved-branch relocation, so it is forwarded (semver only) and is part of
  // the hot-cache key: an old build and a current one never share a status.
  const rawClientVersion = request.headers.get("x-hushh-client-version") || "";
  const clientVersion = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(rawClientVersion) ? rawClientVersion : "";
  const bypassHotCache = request.headers
    .get("Cache-Control")
    ?.toLowerCase()
    .includes("no-cache");
  const hotCacheKey =
    method === "GET" &&
    !bypassHotCache &&
    authHeader &&
    (pathStr.startsWith("metadata/") || pathStr.startsWith("upgrade/status/"))
      ? `${pathStr}${query}:${clientVersion}:${authHeader}`
      : null;
  const hotCacheVersion = hotCacheKey ? discoveryCacheVersion : null;
  let load: Promise<PkmProxyResult> | null = null;

  try {
    const backendUrl = `${getPythonApiUrl(request)}/api/pkm/${pathStr}${query}`;
    // Ingestion correlation headers make a multi-chunk Memory import traceable
    // server-side (ingestion id + chunk index); they carry no content.
    const ingestionId = request.headers.get("x-pkm-ingestion-id");
    const chunkIndex = request.headers.get("x-pkm-chunk-index");
    const headers = createUpstreamHeaders(requestId, {
      ...(authHeader ? { Authorization: authHeader } : {}),
      ...(ingestionId && /^[A-Za-z0-9_-]{1,96}$/.test(ingestionId)
        ? { "X-PKM-Ingestion-Id": ingestionId }
        : {}),
      ...(chunkIndex && /^\d{1,4}$/.test(chunkIndex) ? { "X-PKM-Chunk-Index": chunkIndex } : {}),
      ...(clientVersion ? { "x-hushh-client-version": clientVersion } : {}),
      ...(method === "POST" || method === "PUT"
        ? { "Content-Type": "application/json" }
        : {}),
    });

    const body =
      method === "POST" || method === "PUT"
        ? JSON.stringify(await request.json().catch(() => ({})))
        : undefined;

    if (hotCacheKey) {
      const cached = metadataHotGet.read(hotCacheKey);
      if (cached) {
        return withRequestIdJson(requestId, cached.payload, {
          status: cached.status,
        });
      }

      const existing = metadataHotGet.getInflight(hotCacheKey);
      if (existing) {
        const deduped = await existing;
        return withRequestIdJson(requestId, deduped.payload, {
          status: deduped.status,
        });
      }
    }

    load = (async (): Promise<PkmProxyResult> => {
      const timeoutMs =
        method === "POST" || method === "PUT" || method === "DELETE"
          ? PKM_PROXY_WRITE_TIMEOUT_MS
          : pathStr.startsWith("upgrade/status/")
            ? PKM_UPGRADE_STATUS_PROXY_TIMEOUT_MS
          : PKM_PROXY_TIMEOUT_MS;
      // Metadata can also settle an upgrade, so it is not read twice at once.
      const repeatable = method === "GET" && pathStr.startsWith("domain-data/");
      const attemptFetch = async (): Promise<Response> =>
        (repeatable ? fetchRepeatableRead : fetch)(backendUrl, {
          method,
          headers,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      let response: Response;
      try {
        response = await attemptFetch();
        if (
          method === "GET" &&
          (response.status === 502 || response.status === 503 || response.status === 504)
        ) {
          await new Promise((resolve) => setTimeout(resolve, 350));
          response = await attemptFetch();
        }
      } catch (firstError) {
        if (method !== "GET" || isRequestTimeoutError(firstError)) {
          throw firstError;
        }
        await new Promise((resolve) => setTimeout(resolve, 350));
        response = await attemptFetch();
      }

      const payload = await response
        .json()
        .catch(async () => ({ detail: await response.text().catch(() => "") }));

      return {
        status: response.status,
        payload,
        correlationId: response.headers.get("x-correlation-id"),
        traceId:
          response.headers.get("x-cloud-trace-context") ||
          response.headers.get("x-trace-id"),
      };
    })();

    if (hotCacheKey && load) {
      metadataHotGet.setInflight(hotCacheKey, load);
    }

    const result = normalizeEmptyPkmGet(method, pathStr, await load);
    if (
      hotCacheKey &&
      result.status < 500 &&
      hotCacheVersion === discoveryCacheVersion
    ) {
      metadataHotGet.write(hotCacheKey, result);
    } else if (hotCacheKey && result.status >= 500) {
      const stale = metadataHotGet.read(hotCacheKey, { allowStale: true });
      if (stale) {
        return withRequestIdJson(requestId, stale.payload, {
          status: stale.status,
        });
      }
    }

    if (isPersistentPkmMutation(method, pathStr, result.status)) {
      // A vault-owner token is intentionally reused across a browser session.
      // Clear discovery reads for that owner after a write so a refresh cannot
      // render a prior normalized "no PKM yet" response as authoritative.
      invalidateDiscoveryCacheForMutation(authHeader);
    }

    const responseHeaders: Record<string, string> = {};
    if (result.correlationId) {
      responseHeaders["x-correlation-id"] = result.correlationId;
    }
    if (result.traceId) {
      responseHeaders["x-cloud-trace-context"] = result.traceId;
    }
    if (result.emptyState) {
      responseHeaders["x-hushh-empty-state"] = result.emptyState;
    }
    return withRequestIdJson(requestId, result.payload, {
      status: result.status,
      headers: responseHeaders,
    });
  } catch (error) {
    console.error(`[PKM API] request_id=${requestId} method=${method} proxy_error`, error);
    if (hotCacheKey) {
      const stale = metadataHotGet.read(hotCacheKey, { allowStale: true });
      if (stale) {
        return withRequestIdJson(requestId, stale.payload, {
          status: stale.status,
        });
      }
    }
    return withRequestIdJson(
      requestId,
      { error: "Failed to proxy request to backend" },
      // The backend did not fail here, it did not answer in time.
      { status: isRequestTimeoutError(error) ? 504 : 500 }
    );
  } finally {
    if (hotCacheKey && load) {
      metadataHotGet.clearInflight(hotCacheKey, load);
    }
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  return proxyPkmRequest(request, params, "GET");
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  return proxyPkmRequest(request, params, "POST");
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  return proxyPkmRequest(request, params, "DELETE");
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  return proxyPkmRequest(request, params, "PUT");
}
