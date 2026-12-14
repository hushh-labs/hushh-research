import { Capacitor } from "@capacitor/core";

import {
  isValidatedAuthSessionOwnerCurrent,
  type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";
import { ApiError, apiJson } from "@/lib/services/api-client";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";

const STATUSES = ["not_started", "requires_input", "processing", "verified", "canceled"] as const;
const STATUS_TTL_MS = 60_000;
const UNAVAILABLE_STATUS_TTL_MS = 5 * 60_000;

export const IDENTITY_VERIFICATION_RETURN_EVENT = "hushh:identity-verification-return";

export type IdentityVerificationStatus = {
  status: (typeof STATUSES)[number];
  errorCode: string | null;
  verifiedAt: string | null;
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
    const idToken = await getIdToken();
    let response: IdentityVerificationStatus;
    try {
      response = await apiJson<IdentityVerificationStatus>("/api/one/identity-verification/status", {
        headers: { Authorization: `Bearer ${idToken}` },
        cache: "no-store",
        isEffectCurrent: isCurrent,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        if (!isCurrent()) throw new Error("Session changed");
        const unavailable: IdentityVerificationStatus = {
          status: "not_started",
          errorCode: "endpoint_unavailable",
          verifiedAt: null,
        };
        cache.setIfChanged(
          key,
          { generation: owner.generation, value: unavailable },
          UNAVAILABLE_STATUS_TTL_MS,
          JSON.stringify([owner.generation, unavailable]),
        );
        return unavailable;
      }
      throw error;
    }
    if (!response || !STATUSES.includes(response.status)) throw new Error("Unknown verification status");
    if (!isCurrent()) throw new Error("Session changed");
    const value = {
      status: response.status,
      errorCode: typeof response.errorCode === "string" ? response.errorCode : null,
      verifiedAt: typeof response.verifiedAt === "string" ? response.verifiedAt : null,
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
  const response = await apiJson<{ url: string }>("/api/one/identity-verification/session", {
    method: "POST",
    headers: { Authorization: `Bearer ${idToken}` },
    cache: "no-store",
    authRefreshRetry: "never",
    isEffectCurrent: isCurrent,
    signal,
  });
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
