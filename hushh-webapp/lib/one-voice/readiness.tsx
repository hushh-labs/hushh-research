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
  /** The agent is asleep; starting voice wakes it first. */
  agentAsleep?: boolean;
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

const CACHE_PREFIX = "one_voice_readiness_v1:";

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
  asleep?: boolean;
  retryAfterMs?: number;
} | null> {
  if (typeof apiService.ownerPodRequest !== "function") {
    return null;
  }
  try {
    const response = await apiService.ownerPodRequest("live/readiness", {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    // A readiness read never wakes an agent. While it sleeps the gateway says so and when to ask
    // again; asking sooner cannot change the answer. Voice stays tappable: the tap wakes it.
    const sleepingFor = agentAsleepRetryAfterMs(response);
    if (sleepingFor !== null) {
      const ownerPod = await import("@/lib/services/owner-pod-endpoint");
      const pin = await ownerPod.loadPinnedEndpoint(uid).catch(() => null);
      const podBaseUrl = pin?.url ? pin.url.trim().replace(/\/+$/, "") : null;
      return {
        podBaseUrl,
        enabled: false,
        serverStatus: "provider_unavailable",
        model: null,
        location: null,
        wsPath: "/api/one/pod/live/ws",
        asleep: Boolean(podBaseUrl),
        retryAfterMs: sleepingFor,
      };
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

/**
 * The gateway answers a background read for a sleeping agent with 503, `X-Hussh-Pod-State: waking`
 * and `Retry-After` of several seconds. A starting agent carries no `Retry-After`, and a busy one a
 * short one, so only the long wait means "asleep".
 */
const ASLEEP_MIN_RETRY_AFTER_S = 5;
function agentAsleepRetryAfterMs(response: Response): number | null {
  if (response.status !== 503) return null;
  const header = (name: string) => response.headers?.get?.(name) ?? null;
  if (header("x-hussh-pod-state")?.trim().toLowerCase() !== "waking") return null;
  const seconds = Number(header("retry-after"));
  if (!Number.isFinite(seconds) || seconds < ASLEEP_MIN_RETRY_AFTER_S) return null;
  return seconds * 1000;
}

/** A private agent that said voice is ready is not asked again for this long. */
const POD_READY_REUSE_MS = 5 * 60_000;
/** One that was asleep or unavailable is asked again soon, but not on every focus and Feed event. */
const POD_UNREADY_REUSE_MS = 10_000;
/** A sleeping agent is asked again after the gateway's wait, doubling while it sleeps, up to this. */
const POD_ASLEEP_MAX_REUSE_MS = 5 * 60_000;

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
    // Returning to the app fires focus and visibility together, and Feed events repeat. They share one
    // answer for as long as hosting still names the same agent; hosting itself is read every time.
    let pod: {
      key: string;
      reuseUntil: number;
      ready: boolean;
      asleep: boolean;
      read: ReturnType<typeof resolveRemotePodLiveReadiness>;
    } | null = null;
    // While an agent sleeps its last awake answer still says whether voice is on for it.
    let awake: { key: string; enabled: boolean } | null = null;
    let asleepStreak = 0;
    const readPod = (
      key: string,
      apiService: typeof import("@/lib/services/api-service").ApiService,
    ) => {
      if (pod?.key === key && Date.now() < pod.reuseUntil) return pod.read;
      const entry = {
        key,
        reuseUntil: Number.POSITIVE_INFINITY,
        ready: false,
        asleep: false,
        read: resolveRemotePodLiveReadiness(uid, apiService),
      };
      pod = entry;
      void entry.read.then((result) => {
        entry.ready = result?.enabled === true;
        entry.asleep = result?.asleep === true;
        if (entry.asleep) {
          const wait = Math.max(result?.retryAfterMs ?? 0, POD_UNREADY_REUSE_MS);
          entry.reuseUntil =
            Date.now() + Math.min(wait * 2 ** asleepStreak, POD_ASLEEP_MAX_REUSE_MS);
          asleepStreak += 1;
          return;
        }
        asleepStreak = 0;
        if (result) awake = { key, enabled: entry.ready };
        entry.reuseUntil =
          Date.now() + (entry.ready ? POD_READY_REUSE_MS : POD_UNREADY_REUSE_MS);
      });
      return entry.read;
    };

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

          // 2. If hosting already reports the private pod is asleep/scaled to zero,
          // resolve voice readiness directly as wake-on-tap without firing a noisy 503 probe.
          const hostingState = String(hosting.state || "").trim().toLowerCase();
          const hostingHealth = String(hosting.health || "").trim().toLowerCase();
          const podAlreadyAsleep =
            hostingState === "asleep" ||
            hostingState === "sleeping" ||
            hostingState === "hibernating" ||
            hostingState === "scaled_to_zero" ||
            hostingState === "stopped" ||
            hostingHealth === "asleep" ||
            hostingHealth === "sleeping";
          const hostingKey = JSON.stringify([hostingMode, deploymentTarget, hosting.hushhId]);
          if (podAlreadyAsleep && !(awake?.key === hostingKey && awake.enabled === false)) {
            const ownerPod = await import("@/lib/services/owner-pod-endpoint");
            const pin = await ownerPod.loadPinnedEndpoint(uid).catch(() => null);
            const podBaseUrl = pin?.url ? pin.url.trim().replace(/\/+$/, "") : null;
            if (!current()) return;
            if (podBaseUrl) {
              setObservation({
                uid,
                generation: captured.generation,
                value: {
                  status: "resolved",
                  liveEnabled: true,
                  serverStatus: "ready",
                  model: null,
                  location: null,
                  wsPath: "/api/one/pod/live/ws",
                  microphoneOwner: "pod_live",
                  hostingMode,
                  deploymentTarget,
                  podBaseUrl,
                  localFlociPod: false,
                  transport: "adk_live",
                  agentAsleep: true,
                },
              });
              return;
            }
          }

          // 3. Real remote owner pod ADK Live Voice readiness (zero legacy fallback).
          const remotePod = await readPod(hostingKey, ApiService);
          if (!current()) return;

          const asleepButVoiceOn =
            remotePod?.asleep === true &&
            !(awake?.key === hostingKey && awake.enabled === false);
          if (asleepButVoiceOn && remotePod?.podBaseUrl) {
            setObservation({
              uid,
              generation: captured.generation,
              value: {
                status: "resolved",
                liveEnabled: true,
                serverStatus: "ready",
                model: null,
                location: null,
                wsPath: remotePod.wsPath,
                microphoneOwner: "pod_live",
                hostingMode,
                deploymentTarget,
                podBaseUrl: remotePod.podBaseUrl,
                localFlociPod: false,
                transport: "adk_live",
                agentAsleep: true,
              },
            });
            return;
          }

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
      const reason = feedStateChangeReason(event);
      if (reason === "read") return;
      // An agent that just finished starting says so here, so a "not ready" answer is not reused for it.
      // A sleeping agent stays tappable, so its backoff is kept: unrelated actions would otherwise
      // ask again every few seconds while it sleeps.
      if (reason === "action" && pod && !pod.ready && !pod.asleep) pod = null;
      void refresh();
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
