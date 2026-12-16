"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { useAuth } from "@/hooks/use-auth";
import { getAuthSessionGeneration, isValidatedAuthSessionOwnerCurrent, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { isOneCapabilityEnabled } from "@/lib/onboarding/one-capabilities";
import { CacheService } from "@/lib/services/cache-service";
import {
  readCachedIdentityVerificationStatus,
  refreshIdentityVerificationStatus,
} from "@/lib/services/identity-verification-service";

const cache = CacheService.getInstance();
const subscribeToCache = (listener: () => void) => cache.subscribe(listener);
const emptySnapshot = () => null;

export function useIdentityVerificationStatus(refreshOnMount = false, enabled = true) {
  const { user, userId, isAuthenticated, loading } = useAuth();
  const generation = useSyncExternalStore(
    subscribeAuthSessionGeneration, getAuthSessionGeneration, emptySnapshot,
  );
  const owner = useMemo(() =>
    enabled && isOneCapabilityEnabled("identity-verification") && isAuthenticated && !loading &&
    userId && generation !== null ? { userId, generation } : null,
  [enabled, generation, isAuthenticated, loading, userId]);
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
      const result = await refreshIdentityVerificationStatus(owner, getIdToken, true);
      setFailedOwner((current) => current === owner ? null : current);
      return result;
    } catch {
      if (isValidatedAuthSessionOwnerCurrent(owner)) setFailedOwner(owner);
      return null;
    }
  }, [getIdToken, owner, user]);

  useEffect(() => {
    if (!owner || !user) return;
    let active = true;
    const cached = readCachedIdentityVerificationStatus(owner);
    // Keep a recent outage visible on reopen. The explicit Check status action
    // bypasses this cache, as does the automatic refresh once its TTL expires.
    const force = refreshOnMount && cached?.errorCode !== "endpoint_unavailable";
    void refreshIdentityVerificationStatus(owner, getIdToken, force).then(
      () => { if (active) setFailedOwner((current) => current === owner ? null : current); },
      () => { if (active) setFailedOwner(owner); },
    );
    return () => { active = false; };
  }, [getIdToken, owner, refreshOnMount, user]);

  return {
    owner, getIdToken, status, loadFailed: Boolean(!status && owner && failedOwner === owner), refresh,
    isAuthenticated, loading,
  };
}
