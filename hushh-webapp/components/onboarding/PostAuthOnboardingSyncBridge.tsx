"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

import { useAuth } from "@/hooks/use-auth";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import { PostUnlockSyncService } from "@/lib/services/post-unlock-sync-service";
import { PreVaultSensitiveDraftService } from "@/lib/services/pre-vault-sensitive-draft-service";
import { PkmStoreDomainError } from "@/lib/services/pkm-store-domain-error";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import { useVault } from "@/lib/vault/vault-context";

const POST_UNLOCK_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;

/**
 * Flushes memory-only setup drafts and ordinary onboarding answers through
 * their existing encrypted stores after vault creation/unlock succeeds.
 */
export function PostAuthOnboardingSyncBridge() {
  const { userId, loading } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const pathname = usePathname();
  const activeSignatureRef = useRef<string | null>(null);
  const lastSyncedSignatureRef = useRef<string | null>(null);
  const lastRejectedSignatureRef = useRef<string | null>(null);
  const pendingRef = useRef<{
    signature: string;
    params: { userId: string; vaultKey: string; vaultOwnerToken: string; beforeEffect: () => Promise<void> };
    attempt: number;
  } | null>(null);
  const mountedRef = useRef(true);
  const eligibleSignatureRef = useRef<string | null>(null);
  const retryTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingRef.current = null;
      eligibleSignatureRef.current = null;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const cancelScheduledRetry = () => {
      if (retryTimerRef.current === null) return;
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    };

    if (
      loading ||
      !userId ||
      !isVaultUnlocked ||
      !vaultKey ||
      !vaultOwnerToken ||
      shouldSkipReviewerBackgroundWritesForAutomation()
    ) {
      eligibleSignatureRef.current = null;
      lastRejectedSignatureRef.current = null;
      pendingRef.current = null;
      cancelScheduledRetry();
      return;
    }

    // The protected entry owns the first encrypted commit and its retry.
    if (pathname.startsWith("/one/setup") ||
        (pathname === "/" && PreVaultUserStateService.getCachedBootstrapState(userId)?.setupCompleted === false)) {
      eligibleSignatureRef.current = null;
      pendingRef.current = null;
      cancelScheduledRetry();
      return;
    }

    const signature = `${userId}:${vaultOwnerToken}:${vaultKey}`;
    if (lastRejectedSignatureRef.current !== signature) lastRejectedSignatureRef.current = null;
    if (eligibleSignatureRef.current !== signature) {
      cancelScheduledRetry();
    }
    eligibleSignatureRef.current = signature;
    if (lastSyncedSignatureRef.current === signature || lastRejectedSignatureRef.current === signature) {
      return;
    }
    if (retryTimerRef.current !== null) {
      return;
    }
    if (activeSignatureRef.current === signature) {
      return;
    }

    const params = { userId, vaultKey, vaultOwnerToken, beforeEffect: async () => {
      if (!mountedRef.current || eligibleSignatureRef.current !== signature || shouldSkipReviewerBackgroundWritesForAutomation())
        throw new DOMException("Background onboarding sync cancelled", "AbortError");
    } };
    pendingRef.current = { signature, params, attempt: 0 };

    const drain = () => {
      if (!mountedRef.current || activeSignatureRef.current || shouldSkipReviewerBackgroundWritesForAutomation()) return;
      const next = pendingRef.current;
      pendingRef.current = null;
      if (
        !next ||
        lastSyncedSignatureRef.current === next.signature ||
        eligibleSignatureRef.current !== next.signature
      ) {
        return;
      }

      activeSignatureRef.current = next.signature;
      void (async (): Promise<boolean> => {
        await PreVaultSensitiveDraftService.finalizeForVault(next.params);
        if (
          !mountedRef.current ||
          shouldSkipReviewerBackgroundWritesForAutomation() ||
          eligibleSignatureRef.current !== next.signature
        ) {
          return false;
        }
        await PostUnlockSyncService.run(next.params);
        return (
          mountedRef.current && !shouldSkipReviewerBackgroundWritesForAutomation() && eligibleSignatureRef.current === next.signature
        );
      })()
        .then((completed) => {
          if (completed) {
            lastSyncedSignatureRef.current = next.signature;
          }
        })
        .catch((error) => {
          const terminal = error instanceof PkmStoreDomainError && error.status === 422;
          if (terminal && eligibleSignatureRef.current === next.signature) lastRejectedSignatureRef.current = next.signature;
          const retryDelay = terminal ? undefined : POST_UNLOCK_RETRY_DELAYS_MS[next.attempt];
          console.warn(
            terminal
              ? "[PostAuthOnboardingSyncBridge] Post-unlock sync validation failed; pending information retained:"
              : retryDelay === undefined
              ? "[PostAuthOnboardingSyncBridge] Post-unlock sync failed after bounded retries:"
              : "[PostAuthOnboardingSyncBridge] Post-unlock sync failed, retrying:",
            error,
          );
          if (
            retryDelay !== undefined &&
            mountedRef.current &&
            !shouldSkipReviewerBackgroundWritesForAutomation() &&
            eligibleSignatureRef.current === next.signature
          ) {
            retryTimerRef.current = window.setTimeout(() => {
              retryTimerRef.current = null;
              if (
                !mountedRef.current ||
                shouldSkipReviewerBackgroundWritesForAutomation() ||
                eligibleSignatureRef.current !== next.signature ||
                lastSyncedSignatureRef.current === next.signature
              ) {
                return;
              }
              pendingRef.current = {
                ...next,
                attempt: next.attempt + 1,
              };
              drain();
            }, retryDelay);
          }
        })
        .finally(() => {
          if (activeSignatureRef.current === next.signature) {
            activeSignatureRef.current = null;
          }
          if (pendingRef.current) drain();
        });
    };

    drain();
  }, [isVaultUnlocked, loading, pathname, userId, vaultKey, vaultOwnerToken]);

  return null;
}
