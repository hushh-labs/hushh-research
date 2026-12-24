// app/api/vault/check/route.ts

/**
 * Check Vault Existence API
 *
 * Legacy-compatible web vault existence check.
 *
 * The public route shape stays `/api/vault/check`, but the web implementation
 * proxies through the dedicated `/db/vault/check` backend contract because
 * this route only needs a fast yes/no existence answer.
 */

import { NextRequest } from "next/server";

import { getPythonApiUrl } from "@/app/api/_utils/backend";
import {
  createUpstreamHeaders,
  resolveRequestId,
  withRequestIdJson,
} from "@/app/api/_utils/request-id";
import { validateFirebaseToken } from "@/lib/auth/validate";
import { devAuthBypassAllowed, logSecurityEvent } from "@/lib/config";
import {
  isRequestTimeoutError,
  resolveSlowRequestTimeoutMs,
} from "@/lib/utils/request-timeouts";

export const dynamic = "force-dynamic";

const ROUTE_CACHE_TTL_MS = 60 * 1000;
const ROUTE_CACHE_MAX_ENTRIES = 256;
const UPSTREAM_TIMEOUT_MS = resolveSlowRequestTimeoutMs(20_000);
// Extended budget for the single retry, sized to absorb a cold backend /
// database connection pool warm-up on the first request after idle.
const VAULT_CHECK_RETRY_TIMEOUT_MS = resolveSlowRequestTimeoutMs(45_000);
const vaultCheckCache = new Map<
  string,
  { hasVault: boolean; cachedAt: number }
>();
const vaultCheckInflight = new Map<
  string,
  Promise<{ status: number; payload: { hasVault: boolean; cached?: boolean; degraded?: boolean; error?: string; code?: string; hint?: string } }>
>();

function readFreshVaultCheck(cacheKey: string): boolean | null {
  const cached = vaultCheckCache.get(cacheKey);
  if (!cached) return null;
  if (Date.now() - cached.cachedAt > ROUTE_CACHE_TTL_MS) {
    vaultCheckCache.delete(cacheKey);
    return null;
  }
  return cached.hasVault;
}

function writeVaultCheck(cacheKey: string, hasVault: boolean): void {
  // Never cache negative vault existence on the proxy: a fresh user setting up
  // a vault (e.g. after switching environments) must observe hasVault=true on
  // the very next request without waiting 60s for a stale negative TTL.
  // Reinsert refreshes last so Map iteration follows successful write order.
  vaultCheckCache.delete(cacheKey);
  if (!hasVault) return;

  const now = Date.now();
  for (const [key, entry] of vaultCheckCache) {
    const expired = now - entry.cachedAt > ROUTE_CACHE_TTL_MS;
    if (!expired && vaultCheckCache.size < ROUTE_CACHE_MAX_ENTRIES) break;
    vaultCheckCache.delete(key);
  }
  vaultCheckCache.set(cacheKey, { hasVault, cachedAt: now });
}

export async function GET(request: NextRequest) {
  const requestId = resolveRequestId(request);
  let fallbackKey: string | undefined;

  try {
    const { searchParams } = new URL(request.url);
    const userId = searchParams.get("userId");

    if (!userId) {
      return withRequestIdJson(requestId, { error: "userId required" }, { status: 400 });
    }

    const authHeader = request.headers.get("Authorization");

    if (!authHeader && !devAuthBypassAllowed()) {
      logSecurityEvent("VAULT_CHECK_REJECTED", {
        reason: "No auth header",
        userId,
      });
      return withRequestIdJson(
        requestId,
        { error: "Authorization required", code: "AUTH_REQUIRED" },
        { status: 401 }
      );
    }

    if (authHeader) {
      const validation = await validateFirebaseToken(authHeader);

      if (!validation.valid) {
        logSecurityEvent("VAULT_CHECK_REJECTED", {
          reason: validation.error,
          userId,
        });
        if (validation.unavailable) {
          return withRequestIdJson(
            requestId,
            {
              error: "Authentication service temporarily unavailable",
              code: "AUTH_SERVICE_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
        return withRequestIdJson(
          requestId,
          {
            error: `Authentication failed: ${validation.error}`,
            code: "AUTH_INVALID",
          },
          { status: 401 }
        );
      }

      if (validation.userId && validation.userId !== userId) {
        logSecurityEvent("VAULT_CHECK_REJECTED", {
          reason: "user_id_mismatch",
          userId,
        });
        return withRequestIdJson(
          requestId,
          { error: "Access denied for requested user", code: "AUTH_FORBIDDEN" },
          { status: 403 }
        );
      }
    }

    const backendUrl = getPythonApiUrl(request);
    const cacheKey = `${backendUrl}:${userId}:${authHeader ? authHeader.slice(-12) : "no-auth"}`;
    fallbackKey = cacheKey;
    const forceFresh = searchParams.get("fresh") === "1";

    const cached = forceFresh ? null : readFreshVaultCheck(cacheKey);
    if (cached !== null) {
      return withRequestIdJson(requestId, { hasVault: cached, cached: true });
    }

    const existing = forceFresh ? undefined : vaultCheckInflight.get(cacheKey);
    if (existing) {
      const deduped = await existing;
      return withRequestIdJson(
        requestId,
        deduped.status === 200
          ? { ...deduped.payload, deduped: true }
          : deduped.payload,
        { status: deduped.status }
      );
    }

    const load = (async () => {
      // Retry once on a cold backend: the first request after idle can exceed
      // a single timeout while the DB pool warms up. Only timeouts (AbortError)
      // and 5xx responses are retried; 404 and 4xx return immediately.
      const attempt = async (timeoutMs: number) =>
        fetch(`${backendUrl}/db/vault/check`, {
          method: "POST",
          headers: createUpstreamHeaders(requestId, {
            "Content-Type": "application/json",
            ...(authHeader ? { Authorization: authHeader } : {}),
          }),
          signal: AbortSignal.timeout(timeoutMs),
          body: JSON.stringify({ userId }),
        });

      let response: Response;
      try {
        response = await attempt(UPSTREAM_TIMEOUT_MS);
        if (response.status >= 500) {
          console.warn(
            `[API] request_id=${requestId} vault_check backend ${response.status}; retrying with extended timeout`
          );
          response = await attempt(VAULT_CHECK_RETRY_TIMEOUT_MS);
        }
      } catch (firstError) {
        if (isRequestTimeoutError(firstError)) {
          console.warn(
            `[API] request_id=${requestId} vault_check timed out after ${UPSTREAM_TIMEOUT_MS}ms; retrying with extended timeout`
          );
          response = await attempt(VAULT_CHECK_RETRY_TIMEOUT_MS);
        } else {
          throw firstError;
        }
      }

      const payload = await response
        .json()
        .catch(async () => ({ error: await response.text().catch(() => "") }));

      if (response.status === 404) {
        writeVaultCheck(cacheKey, false);
        return {
          status: 200,
          payload: { hasVault: false },
        };
      }

      if (!response.ok) {
        return {
          status: response.status,
          payload: {
            hasVault: false,
            error:
              typeof payload?.error === "string"
                ? payload.error
                : typeof payload?.detail === "string"
                  ? payload.detail
                  : "Failed to check vault status",
            code:
              typeof payload?.code === "string"
                ? payload.code
                : response.status === 401
                  ? "AUTH_INVALID"
                  : undefined,
            hint: typeof payload?.hint === "string" ? payload.hint : undefined,
          },
        };
      }

      const hasVault = Boolean(payload?.hasVault);
      writeVaultCheck(cacheKey, hasVault);
      return {
        status: 200,
        payload: { hasVault },
      };
    })().finally(() => {
      if (vaultCheckInflight.get(cacheKey) === load) {
        vaultCheckInflight.delete(cacheKey);
      }
    });

    vaultCheckInflight.set(cacheKey, load);
    const result = await load;

    if (result.status !== 200) {
      const cached = readFreshVaultCheck(cacheKey);
      if (result.status >= 500 && cached !== null) {
        return withRequestIdJson(
          requestId,
          { hasVault: cached, degraded: true },
          { status: 200 }
        );
      }
      return withRequestIdJson(requestId, result.payload, { status: result.status });
    }

    const hasVault = result.payload.hasVault;

    logSecurityEvent("VAULT_CHECK_SUCCESS", {
      userId,
      exists: hasVault,
    });

    return withRequestIdJson(requestId, { hasVault });
  } catch (error) {
    console.error(`[API] request_id=${requestId} vault_check error:`, error);
    if (fallbackKey !== undefined) {
      const cached = readFreshVaultCheck(fallbackKey);
      if (cached !== null) {
        return withRequestIdJson(
          requestId,
          { hasVault: cached, degraded: true },
          { status: 200 }
        );
      }
    }
    return withRequestIdJson(
      requestId,
      { error: "Failed to check vault status", hasVault: false },
      { status: 504 }
    );
  }
}
