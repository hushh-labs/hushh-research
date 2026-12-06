"use client";

/**
 * Select the microphone owner from verified owner hosting and ADK-native pod
 * Live Voice readiness.
 *
 * Placement rules (single ADK-native path, zero legacy recorded-command fallback):
 * - Confidential Sandbox (`hussh_pods` + `ace`/`gcp`) and Google Cloud BYOC
 *   (`byoc` + `user_gcp`) probe the owner's pod ADK Live Voice readiness
 *   directly (`GET /api/one/pod/live/readiness`, or the strictly local-only
 *   Floci slim pod on loopback during localhost development).
 * - Azure BYOC (`user_azure`/`azure`), pending, or unreachable private pods
 *   honestly disable voice (`microphoneOwner: "none"`) and direct the user to
 *   typed chat or Hosting settings.
 * - Shared hosting continues to query `GET /api/one/voice/readiness` on the
 *   hub with short per-owner sessionStorage caching.
 */

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

import { useAuth } from "@/hooks/use-auth";
import {
  FEED_STATE_CHANGED_EVENT,
  feedStateChangeReason,
} from "@/lib/feed/feed-events";
import {
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
} from "@/lib/auth/session-owner";
import { probeLocalFlociPodReadiness } from "@/lib/one-voice/local-floci-pod";

export type OneVoiceReadinessStatus =
  | "ready"
  | "disabled"
  | "not_configured"
  | "provider_unavailable";

export type OneVoiceMicrophoneOwner =
  | "pod_live"
  | "shared_live"
  | "pod_commands"
  | "none";

export type OneVoiceReadiness = {
  microphoneOwner?: OneVoiceMicrophoneOwner;
  hostingMode?: string | null;
  deploymentTarget?: string | null;
  podBaseUrl?: string | null;
  localFlociPod?: boolean;
  transport?: "adk_live" | "legacy" | null;
} & (
  | {
      status: "unknown";
      liveEnabled: false;
      model: null;
      location: null;
      wsPath: null;
    }
  | {
      status: "resolved";
      liveEnabled: boolean;
      serverStatus: OneVoiceReadinessStatus;
      model: string | null;
      location: string | null;
      wsPath: string;
    }
);

const UNKNOWN: OneVoiceReadiness = {
  status: "unknown",
  liveEnabled: false,
  model: null,
  location: null,
  wsPath: null,
};

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_PREFIX = "one_voice_readiness_v1:";

type ResolvedSharedRecord = {
  status: "resolved";
  liveEnabled: boolean;
  serverStatus: OneVoiceReadinessStatus;
  model: string | null;
  location: string | null;
  wsPath: string;
};

type CacheRecord = {
  at: number;
  value: ResolvedSharedRecord;
};

function readCache(uid: string): ResolvedSharedRecord | null {
  try {
    const raw = window.sessionStorage.getItem(`${CACHE_PREFIX}${uid}`);
    if (!raw) return null;
    const record = JSON.parse(raw) as CacheRecord;
    if (
      !record ||
      typeof record.at !== "number" ||
      Date.now() - record.at > CACHE_TTL_MS
    ) {
      return null;
    }
    return record.value;
  } catch {
    return null;
  }
}

function writeCache(uid: string, value: ResolvedSharedRecord) {
  try {
    const record: CacheRecord = { at: Date.now(), value };
    window.sessionStorage.setItem(
      `${CACHE_PREFIX}${uid}`,
      JSON.stringify(record),
    );
  } catch {
    // sessionStorage is a convenience only.
  }
}

export function clearOneVoiceReadinessCache(uid: string) {
  try {
    window.sessionStorage.removeItem(`${CACHE_PREFIX}${uid}`);
  } catch {
    // ignore
  }
}

function toReadinessStatus(raw: string | null | undefined): OneVoiceReadinessStatus {
  switch (String(raw || "").trim().toLowerCase()) {
    case "ready":
      return "ready";
    case "not_configured":
    case "no_vertex_model":
    case "native_live_model_unavailable":
      return "not_configured";
    case "provider_unavailable":
      return "provider_unavailable";
    default:
      return "disabled";
  }
}

async function resolveRemotePodLiveReadiness(
  uid: string,
  apiService: typeof import("@/lib/services/api-service").ApiService,
): Promise<{
  podBaseUrl: string | null;
  enabled: boolean;
  serverStatus: OneVoiceReadinessStatus;
  model: string | null;
  location: string | null;
  wsPath: string;
} | null> {
  if (typeof apiService.ownerPodRequest !== "function") {
    return null;
  }
  try {
    let response = await apiService.ownerPodRequest("live/readiness", {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    // Retry once on transient cold-wake gateway responses while a sleeping pod boots.
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1200));
      response = await apiService.ownerPodRequest("live/readiness", {
        method: "GET",
        headers: { Accept: "application/json" },
      });
    }
    if (!response.ok) return null;
    const body = (await response.json()) as {
      enabled?: unknown;
      status?: unknown;
      model?: unknown;
      location?: unknown;
      ws_path?: unknown;
    };
    const ownerPod = await import("@/lib/services/owner-pod-endpoint");
    const pin = await ownerPod.loadPinnedEndpoint(uid).catch(() => null);
    const podBaseUrl = pin?.url ? pin.url.trim().replace(/\/+$/, "") : null;
    const enabled = body?.enabled === true && String(body?.status || "") === "ready";
    return {
      podBaseUrl,
      enabled: enabled && Boolean(podBaseUrl),
      serverStatus: toReadinessStatus(
        typeof body?.status === "string" ? body.status : undefined,
      ),
      model: typeof body?.model === "string" ? body.model : null,
      location: typeof body?.location === "string" ? body.location : null,
      wsPath:
        typeof body?.ws_path === "string" && body.ws_path.startsWith("/")
          ? body.ws_path
          : "/api/one/pod/live/ws",
    };
  } catch {
    return null;
  }
}

const OneVoiceReadinessContext = createContext<OneVoiceReadiness>(UNKNOWN);

export function OneVoiceReadinessProvider({
  children,
}: {
  children: ReactNode;
}) {
  const { userId } = useAuth();
  const uid = userId || null;
  const owner = snapshotValidatedAuthSessionOwner();
  const generation = owner?.generation;
  const [observation, setObservation] = useState<{
    uid: string;
    generation: number;
    value: OneVoiceReadiness;
  } | null>(null);

  useEffect(() => {
    const captured = snapshotValidatedAuthSessionOwner();
    if (!uid || !captured || captured.userId !== uid) return;
    let cancelled = false;
    let request = 0;

    const refresh = async () => {
      const revision = ++request;
      const current = () =>
        !cancelled &&
        revision === request &&
        isValidatedAuthSessionOwnerCurrent(captured);

      try {
        const { ApiService } = await import("@/lib/services/api-service");
        if (!current()) return;

        const hosting = await ApiService.getPersonalAgentStatus();
        if (!current()) return;

        const hostingMode = hosting.hostingMode ?? null;
        const deploymentTarget = hosting.deploymentTarget ?? null;

        const podLivePlacement =
          (hostingMode === "byoc" && deploymentTarget === "user_gcp") ||
          (hostingMode === "hussh_pods" &&
            (deploymentTarget === "ace" || deploymentTarget === "gcp"));

        if (podLivePlacement) {
          // 1. Strictly local-only Floci slim pod when developing on localhost.
          const localFloci = await probeLocalFlociPodReadiness({
            uid,
            hushhId: hosting.hushhId,
          });
          if (!current()) return;

          if (localFloci) {
            const ready =
              localFloci.data.enabled && localFloci.data.status === "ready";
            setObservation({
              uid,
              generation: captured.generation,
              value: {
                status: "resolved",
                liveEnabled: ready,
                serverStatus: toReadinessStatus(localFloci.data.status),
                model: localFloci.data.model,
                location: localFloci.data.location,
                wsPath: localFloci.data.ws_path,
                microphoneOwner: ready ? "pod_live" : "none",
                hostingMode,
                deploymentTarget,
                podBaseUrl: localFloci.podBaseUrl,
                localFlociPod: true,
                transport: "adk_live",
              },
            });
            return;
          }

          // 2. Real remote owner pod ADK Live Voice readiness (zero legacy fallback).
          const remotePod = await resolveRemotePodLiveReadiness(uid, ApiService);
          if (!current()) return;

          if (remotePod && remotePod.enabled && remotePod.podBaseUrl) {
            setObservation({
              uid,
              generation: captured.generation,
              value: {
                status: "resolved",
                liveEnabled: true,
                serverStatus: "ready",
                model: remotePod.model,
                location: remotePod.location,
                wsPath: remotePod.wsPath,
                microphoneOwner: "pod_live",
                hostingMode,
                deploymentTarget,
                podBaseUrl: remotePod.podBaseUrl,
                localFlociPod: false,
                transport: "adk_live",
              },
            });
            return;
          }

          setObservation({
            uid,
            generation: captured.generation,
            value: {
              status: "resolved",
              liveEnabled: false,
              serverStatus: remotePod?.serverStatus ?? "provider_unavailable",
              model: remotePod?.model ?? null,
              location: remotePod?.location ?? null,
              wsPath: "/api/one/pod/live/ws",
              microphoneOwner: "none",
              hostingMode,
              deploymentTarget,
              podBaseUrl: remotePod?.podBaseUrl ?? null,
              localFlociPod: false,
              transport: "adk_live",
            },
          });
          return;
        }

        if (hostingMode === "shared") {
          const cached = readCache(uid);
          const provider: ResolvedSharedRecord = cached
            ? cached
            : await ApiService.getOneVoiceReadiness().then((value) => ({
                status: "resolved" as const,
                liveEnabled: value.enabled,
                serverStatus: value.status,
                model: value.model,
                location: value.location,
                wsPath: value.wsPath,
              }));
          if (!current()) return;
          if (!cached) writeCache(uid, provider);
          const live =
            provider.liveEnabled && provider.serverStatus === "ready";
          setObservation({
            uid,
            generation: captured.generation,
            value: {
              ...provider,
              microphoneOwner: live ? "shared_live" : "none",
              hostingMode,
              deploymentTarget,
              podBaseUrl: null,
              localFlociPod: false,
              transport: "legacy",
              liveEnabled: live,
            },
          });
          return;
        }

        // Azure BYOC, pending, unknown, or unplaced: honestly disabled (no fallback).
        setObservation({
          uid,
          generation: captured.generation,
          value: {
            status: "resolved",
            liveEnabled: false,
            serverStatus: "disabled",
            model: null,
            location: null,
            wsPath: "/api/one/pod/live/ws",
            microphoneOwner: "none",
            hostingMode,
            deploymentTarget,
            podBaseUrl: null,
            localFlociPod: false,
            transport: null,
          },
        });
      } catch {
        if (current()) {
          setObservation({
            uid,
            generation: captured.generation,
            value: { ...UNKNOWN, microphoneOwner: "none" },
          });
        }
      }
    };

    void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const onHostingChange = (event: Event) => {
      if (feedStateChangeReason(event) !== "read") void refresh();
    };
    window.addEventListener(FEED_STATE_CHANGED_EVENT, onHostingChange);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, onHostingChange);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [uid, generation]);

  const value =
    owner &&
    observation?.uid === uid &&
    observation.generation === generation &&
    isValidatedAuthSessionOwnerCurrent(owner)
      ? observation.value
      : UNKNOWN;

  return (
    <OneVoiceReadinessContext.Provider value={value}>
      {children}
    </OneVoiceReadinessContext.Provider>
  );
}

export function useOneVoiceReadiness(): OneVoiceReadiness {
  return useContext(OneVoiceReadinessContext);
}

/** True only once the active pod or shared server has verified Live Voice is ready. */
export function useOneVoiceLiveEnabled(): boolean {
  const readiness = useOneVoiceReadiness();
  return readiness.status === "resolved" && readiness.liveEnabled;
}

/** Legacy recorded voice commands are retired on private pods (returns false). */
export function useOneVoiceCommandsEnabled(): boolean {
  return useOneVoiceReadiness().microphoneOwner === "pod_commands";
}
