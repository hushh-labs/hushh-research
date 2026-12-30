"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { adviserReadDenied } from "@/components/ria/adviser-display";
import { useAuth } from "@/hooks/use-auth";
import { usePersonaState } from "@/lib/persona/persona-context";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { trackEvent } from "@/lib/observability/client";
import {
  resolveGrowthWorkspaceSource,
  trackGrowthFunnelStepCompleted,
  trackRiaActivationCompleted,
} from "@/lib/observability/growth";
import {
  isIAMSchemaNotReadyError,
  RiaService,
  type RiaClientDetail,
  type RiaClientWorkspace,
} from "@/lib/services/ria-service";
import {
  buildKaiTestClientDetail,
  buildKaiTestClientWorkspace,
  isKaiTestProfileUser,
} from "@/components/ria/ria-client-test-profile";

export function useRiaClientWorkspaceState({
  clientId,
  forceTestProfile = false,
}: {
  clientId: string;
  forceTestProfile?: boolean;
}) {
  const { user, userId } = useAuth();
  const { riaCapability, loading: personaLoading } = usePersonaState();
  const cache = useMemo(() => CacheService.getInstance(), []);
  const isTestProfile = forceTestProfile || isKaiTestProfileUser(clientId);
  const detailCacheKey =
    userId && clientId ? CACHE_KEYS.RIA_CLIENT_DETAIL(userId, clientId) : null;
  const workspaceCacheKey =
    userId && clientId ? CACHE_KEYS.RIA_WORKSPACE(userId, clientId) : null;
  const cachedDetail = useMemo(
    () => (detailCacheKey ? cache.peek<RiaClientDetail>(detailCacheKey) : null),
    [cache, detailCacheKey]
  );
  const cachedWorkspace = useMemo(
    () => (workspaceCacheKey ? cache.peek<RiaClientWorkspace>(workspaceCacheKey) : null),
    [cache, workspaceCacheKey]
  );

  const [detail, setDetail] = useState<RiaClientDetail | null>(cachedDetail?.data ?? null);
  const [workspace, setWorkspace] = useState<RiaClientWorkspace | null>(
    cachedWorkspace?.data ?? null
  );
  const [loading, setLoading] = useState(
    !cachedDetail?.data && !cachedWorkspace?.data && !isTestProfile
  );
  const [detailError, setDetailError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [iamUnavailable, setIamUnavailable] = useState(false);
  const growthWorkspaceEventKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!clientId) return;
    setDetail(cachedDetail?.data ?? null);
    setWorkspace(cachedWorkspace?.data ?? null);
  }, [cachedDetail?.data, cachedWorkspace?.data, clientId]);

  useEffect(() => {
    if (!clientId || !workspace?.workspace_ready) return;
    const workspaceSource = resolveGrowthWorkspaceSource(
      typeof window !== "undefined" ? window.location.pathname : ""
    );
    const nextKey = `${clientId}:${workspaceSource}`;
    if (growthWorkspaceEventKeyRef.current === nextKey) {
      return;
    }
    growthWorkspaceEventKeyRef.current = nextKey;
    trackEvent("ria_workspace_opened", {
      result: "success",
      status_bucket: "2xx",
    });
    trackGrowthFunnelStepCompleted({
      journey: "ria",
      step: "workspace_ready",
      workspaceSource,
      dedupeKey: `growth:ria:workspace_ready:${nextKey}`,
      dedupeWindowMs: 5_000,
    });
    trackRiaActivationCompleted({
      workspaceSource,
      dedupeKey: `growth:ria:activation:${nextKey}`,
      dedupeWindowMs: 10_000,
    });
  }, [clientId, workspace?.workspace_ready]);

  useEffect(() => {
    if (!clientId) {
      setDetail(null);
      setWorkspace(null);
      setDetailError("Missing investor workspace identifier.");
      setLoading(false);
      return;
    }

    if (isTestProfile) {
      setDetail(buildKaiTestClientDetail(clientId));
      setWorkspace(buildKaiTestClientWorkspace(clientId));
      setDetailError(null);
      setIamUnavailable(false);
      setLoading(false);
      return;
    }

    if (!user || !userId) {
      setLoading(false);
      return;
    }

    const currentUser = user;
    const ownerId = userId;
    let cancelled = false;

    async function load() {
      try {
        setLoading(!cachedDetail?.data && !cachedWorkspace?.data);
        setDetailError(null);
        setIamUnavailable(false);
        const idToken = await currentUser.getIdToken();
        const clientDetail = await RiaService.getClientDetail(idToken, clientId, {
          userId: ownerId,
        });
        if (cancelled) return;
        setDenied(false);
        setDetail(clientDetail);

        if (
          clientDetail.granted_scopes.length > 0 ||
          clientDetail.kai_specialized_bundle?.status !== "available"
        ) {
          try {
            const workspacePayload = await RiaService.getWorkspace(idToken, clientId, {
              userId: ownerId,
            });
            if (!cancelled) {
              setWorkspace(workspacePayload);
            }
          } catch (workspaceError) {
            if (adviserReadDenied(workspaceError)) throw workspaceError;
            if (!cancelled) {
              setWorkspace(null);
              setDetailError(
                workspaceError instanceof Error
                  ? workspaceError.message
                  : "Failed to load workspace information"
              );
            }
          }
        } else if (!cancelled) {
          setWorkspace(null);
        }
      } catch (loadError) {
        if (!cancelled) {
          if (adviserReadDenied(loadError)) setDenied(true);
          setDetail(null);
          setWorkspace(null);
          setIamUnavailable(isIAMSchemaNotReadyError(loadError));
          setDetailError(
            loadError instanceof Error ? loadError.message : "Failed to load client workspace"
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [cachedDetail?.data, cachedWorkspace?.data, clientId, isTestProfile, user, userId]);

  async function refreshWorkspace() {
    if (!user || !userId || !clientId || isTestProfile) return;
    try {
      setLoading(true);
      const idToken = await user.getIdToken();
      const [clientDetail, workspacePayload] = await Promise.all([
        RiaService.getClientDetail(idToken, clientId, { userId, force: true }),
        RiaService.getWorkspace(idToken, clientId, {
          userId,
          force: true,
        }).catch((error) => {
          if (adviserReadDenied(error)) throw error;
          return null;
        }),
      ]);
      setDenied(false);
      setDetail(clientDetail);
      setWorkspace(workspacePayload);
      setDetailError(null);
      setIamUnavailable(false);
    } catch (error) {
      if (adviserReadDenied(error)) {
        setDenied(true);
        setDetail(null);
        setWorkspace(null);
      }
      setDetailError(error instanceof Error ? error.message : "Failed to refresh workspace");
    } finally {
      setLoading(false);
    }
  }

  return {
    user,
    userId,
    denied,
    riaCapability,
    personaLoading,
    isTestProfile,
    detail,
    workspace,
    loading,
    detailError,
    iamUnavailable,
    refreshWorkspace,
  };
}
