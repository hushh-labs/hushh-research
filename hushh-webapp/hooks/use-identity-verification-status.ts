"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { useAuth } from "@/hooks/use-auth";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { isOneCapabilityEnabled } from "@/lib/onboarding/one-capabilities";
import { CacheService } from "@/lib/services/cache-service";
import {
  readCachedIdentityVerificationStatus,
  refreshIdentityVerificationStatus,
} from "@/lib/services/identity-verification-service";

const cache = CacheService.getInstance();
const subscribeToCache = (listener: () => void) => cache.subscribe(listener);
const emptySnapshot = () => null;

export function useIdentityVerificationStatus(refreshOnMount = false) {
  const { user, userId, isAuthenticated, loading } = useAuth();
  const generation = useSyncExternalStore(
    subscribeAuthSessionGeneration, getAuthSessionGeneration, emptySnapshot,
  );
  const owner = useMemo(() =>
    isOneCapabilityEnabled("identity-verification") && isAuthenticated && !loading &&
    userId && generation !== null ? { userId, generation } : null,
  [generation, isAuthenticated, loading, userId]);
  const getIdToken = useCallback(async () => {
    if (!user) throw new Error("Sign-in required");
    return user.getIdToken();
  }, [user]);
  const snapshot = useCallback(() => owner ? readCachedIdentityVerificationStatus(owner) : null, [owner]);
  const status = useSyncExternalStore(subscribeToCache, snapshot, emptySnapshot);
  const [failedOwner, setFailedOwner] = useState<typeof owner>(null);
  const refresh = useCallback(async () => {
    if (!owner || !user) return null;
    try {
      return await refreshIdentityVerificationStatus(owner, getIdToken, true);
    } catch {
      return null;
    }
  }, [getIdToken, owner, user]);

  useEffect(() => {
    if (!owner || !user) return;
    let active = true;
    void refreshIdentityVerificationStatus(owner, getIdToken, refreshOnMount).catch(() => {
      if (active && refreshOnMount) setFailedOwner(owner);
    });
    return () => { active = false; };
  }, [getIdToken, owner, refreshOnMount, user]);

  return {
    owner, getIdToken, status, loadFailed: Boolean(owner && failedOwner === owner), refresh,
    authState: loading ? "pending" : isAuthenticated ? "authenticated" : "anonymous",
  };
}
