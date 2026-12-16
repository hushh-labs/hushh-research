import { Capacitor } from "@capacitor/core";

import {
  isValidatedAuthSessionOwnerCurrent,
  type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";
import { ApiError, apiErrorCode, apiJson } from "@/lib/services/api-client";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";

const STATUSES = ["not_started", "requires_input", "processing", "verified", "canceled"] as const;
const STATUS_TTL_MS = 60_000;
const UNAVAILABLE_STATUS_TTL_MS = 5 * 60_000;

export const IDENTITY_VERIFICATION_RETURN_EVENT = "hushh:identity-verification-return";

export type IdentityVerificationStatus = {
  status: (typeof STATUSES)[number];
  errorCode: string | null;
  verifiedAt: string | null;
  repeatedFailures?: boolean;
  unavailableAfterAttempt?: boolean;
};

type Owner = AuthSessionOwnerSnapshot;
type CachedStatus = { generation: number; value: IdentityVerificationStatus };
type GetIdToken = () => Promise<string>;

const cache = CacheService.getInstance();

function scopedStatus(owner: Owner) {
  const entry = cache.peek<CachedStatus>(CACHE_KEYS.IDENTITY_VERIFICATION(owner.userId));
  return entry?.data.generation === owner.generation ? entry : null;
}

export function readCachedIdentityVerificationStatus(owner: Owner): IdentityVerificationStatus | null {
  return scopedStatus(owner)?.data.value ?? null;
}

function isEndpointUnavailable(code: string | null) {
  return code === "endpoint_unavailable" || code === "identity_unavailable" ||
    code === "identity_provider_unavailable";
}

function isUnavailableError(error: unknown) {
  if (!(error instanceof ApiError)) return false;
  const code = apiErrorCode(error) ?? error.message;
  return error.status === 404 || isEndpointUnavailable(code);
}

function cacheUnavailableStatus(owner: Owner): IdentityVerificationStatus {
  if (!isValidatedAuthSessionOwnerCurrent(owner)) throw new Error("Session changed");
  const previous = scopedStatus(owner)?.data.value;
  const attempted = previous && (previous.status !== "not_started" || previous.unavailableAfterAttempt);
  const value: IdentityVerificationStatus = {
    status: "not_started",
    errorCode: "endpoint_unavailable",
    verifiedAt: null,
    ...(attempted ? { unavailableAfterAttempt: true } : {}),
  };
  const key = CACHE_KEYS.IDENTITY_VERIFICATION(owner.userId);
  cache.setIfChanged(key, { generation: owner.generation, value }, UNAVAILABLE_STATUS_TTL_MS,
    JSON.stringify([owner.generation, value]));
  return value;
}

export function refreshIdentityVerificationStatus(
  owner: Owner,
  getIdToken: GetIdToken,
  force = false,
): Promise<IdentityVerificationStatus> {
  const current = scopedStatus(owner);
  if (!force && current && !current.isStale) return Promise.resolve(current.data.value);

  const key = CACHE_KEYS.IDENTITY_VERIFICATION(owner.userId);
  const isCurrent = () => isValidatedAuthSessionOwnerCurrent(owner);
  return cache.dedupe(`${key}:${owner.generation}`, async () => {
    const statusAtRequest = scopedStatus(owner)?.data.value;
    const idToken = await getIdToken();
    let response: IdentityVerificationStatus;
    try {
      response = await apiJson<IdentityVerificationStatus>("/api/one/identity-verification/status", {
        headers: { Authorization: `Bearer ${idToken}` },
        cache: "no-store",
        isEffectCurrent: isCurrent,
      });
    } catch (error) {
      if (isUnavailableError(error)) return cacheUnavailableStatus(owner);
      throw error;
    }
    if (response && isEndpointUnavailable(response.errorCode)) return cacheUnavailableStatus(owner);
    if (!response || !STATUSES.includes(response.status)) throw new Error("Unknown verification status");
    if (!isCurrent()) throw new Error("Session changed");
    const latest = scopedStatus(owner)?.data.value;
    if (latest !== statusAtRequest && latest?.errorCode === "endpoint_unavailable") return latest;
    const value = {
      status: response.status,
      errorCode: typeof response.errorCode === "string" ? response.errorCode : null,
      verifiedAt: response.status === "verified" && typeof response.verifiedAt === "string" ? response.verifiedAt : null,
      ...(response.repeatedFailures === true ? { repeatedFailures: true } : {}),
    };
    cache.setIfChanged(key, { generation: owner.generation, value }, STATUS_TTL_MS,
      JSON.stringify([owner.generation, value]));
    return value;
  });
}

export async function createIdentityVerificationSession(
  owner: Owner,
  getIdToken: GetIdToken,
  signal: AbortSignal,
): Promise<string> {
  const isCurrent = () => !signal.aborted && isValidatedAuthSessionOwnerCurrent(owner);
  const idToken = await getIdToken();
  let response: { url: string };
  try {
    response = await apiJson<{ url: string }>("/api/one/identity-verification/session", {
      method: "POST",
      headers: { Authorization: `Bearer ${idToken}` },
      cache: "no-store",
      authRefreshRetry: "never",
      isEffectCurrent: isCurrent,
      signal,
    });
  } catch (error) {
    if (isCurrent() && isUnavailableError(error)) cacheUnavailableStatus(owner);
    throw error;
  }
  if (!isCurrent()) throw new Error("Session changed");
  const url = new URL(response.url);
  if (url.origin !== "https://verify.stripe.com" || url.username || url.password) {
    throw new Error("Unrecognized verification destination");
  }
  return url.href;
}

export async function openIdentityVerificationSession(
  url: string,
  isCurrent: () => boolean,
  signal: AbortSignal,
  onDismiss: () => void,
): Promise<void> {
  if (!isCurrent()) return;
  if (!Capacitor.isNativePlatform()) {
    window.location.assign(url);
    return;
  }

  const { Browser } = await import("@capacitor/browser");
  if (!isCurrent()) return;
  const finished = await Browser.addListener("browserFinished", () => {
    removeListener();
    if (isCurrent()) onDismiss();
  });
  const removeListener = () => {
    signal.removeEventListener("abort", removeListener);
    void finished.remove().catch(() => undefined);
  };
  if (!isCurrent()) {
    removeListener();
    return;
  }
  signal.addEventListener("abort", removeListener, { once: true });
  try {
    await Browser.open({ url });
  } catch (error) {
    removeListener();
    throw error;
  }
}
