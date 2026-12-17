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
  useSyncExternalStore,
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
  type AuthSessionOwnerSnapshot,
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

const CACHE_PREFIX = "one_voice_readiness_v1:";

export function clearOneVoiceReadinessCache(uid: string) {
  if (answer?.uid === uid) answer = null;
  if (inFlight?.uid === uid) inFlight = null;
  notify();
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

/**
 * One shared readiness answer for the whole app. Every check asks the owner's private agent
 * (and resets its idle timer), so the answer is reused for a few minutes and only asked again
 * when it has expired, when the person is about to use voice, or after a change they made.
 */
export const ONE_VOICE_READINESS_TTL_MS = 5 * 60_000;

type Answer = {
  uid: string;
  generation: number;
  value: OneVoiceReadiness;
  at: number;
};

let answer: Answer | null = null;
let inFlight: {
  uid: string;
  generation: number;
  promise: Promise<OneVoiceReadiness>;
} | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): Answer | null {
  return answer;
}

function answerFor(owner: AuthSessionOwnerSnapshot): Answer | null {
  return answer?.uid === owner.userId && answer.generation === owner.generation
    ? answer
    : null;
}

/** A check that could not finish is asked again sooner than an answer the agent gave. */
export const ONE_VOICE_READINESS_FAILED_TTL_MS = 30_000;

function isFresh(held: Answer | null): held is Answer {
  if (!held) return false;
  const ttl =
    held.value.status === "resolved"
      ? ONE_VOICE_READINESS_TTL_MS
      : ONE_VOICE_READINESS_FAILED_TTL_MS;
  return Date.now() - held.at < ttl;
}

/** Ask the hub for placement and, for a pod, the pod for Live Voice readiness. */
async function resolveReadiness(
  uid: string,
  current: () => boolean,
): Promise<OneVoiceReadiness | null> {
  try {
    const { ApiService } = await import("@/lib/services/api-service");
    if (!current()) return null;

    const hosting = await ApiService.getPersonalAgentStatus();
    if (!current()) return null;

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
      if (!current()) return null;

      if (localFloci) {
        const ready =
          localFloci.data.enabled && localFloci.data.status === "ready";
        return {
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
        };
      }

      // 2. Real remote owner pod ADK Live Voice readiness (zero legacy fallback).
      const remotePod = await resolveRemotePodLiveReadiness(uid, ApiService);
      if (!current()) return null;

      if (remotePod && remotePod.enabled && remotePod.podBaseUrl) {
        return {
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
        };
      }

      return {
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
      };
    }

    // Azure BYOC, pending, unknown, or unplaced: honestly disabled (no fallback).
    return {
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
    };
  } catch {
    return current() ? { ...UNKNOWN, microphoneOwner: "none" } : null;
  }
}

/**
 * The current owner's readiness, asked for only when the held answer has expired (or `force`).
 * Concurrent callers share one request. An answer for another owner or sign-in is never returned.
 */
function checkReadiness(
  owner: AuthSessionOwnerSnapshot,
  force = false,
): Promise<OneVoiceReadiness> {
  const held = answerFor(owner);
  if (!force && isFresh(held)) return Promise.resolve(held.value);
  if (inFlight?.uid === owner.userId && inFlight.generation === owner.generation) {
    return inFlight.promise;
  }
  const current = () => isValidatedAuthSessionOwnerCurrent(owner);
  const promise = resolveReadiness(owner.userId, current).then((value) => {
    if (inFlight?.promise === promise) inFlight = null;
    if (!value || !current()) return { ...UNKNOWN, microphoneOwner: "none" as const };
    answer = { uid: owner.userId, generation: owner.generation, value, at: Date.now() };
    notify();
    return value;
  });
  inFlight = { uid: owner.userId, generation: owner.generation, promise };
  return promise;
}

/**
 * Use right before voice starts: returns an answer that has not expired, asking again if it has,
 * so voice is never started from a stale "ready".
 */
export function confirmOneVoiceReadiness(): Promise<OneVoiceReadiness> {
  const owner = snapshotValidatedAuthSessionOwner();
  if (!owner) return Promise.resolve({ ...UNKNOWN, microphoneOwner: "none" });
  const held = answerFor(owner);
  // Opening voice is the person's own ask: anything but a current "ready" is checked again.
  const reusable =
    isFresh(held) && held.value.status === "resolved" && held.value.liveEnabled;
  return checkReadiness(owner, !reusable);
}

/** Voice failed for the person: the next use asks again instead of trusting the held answer. */
export function expireOneVoiceReadiness(): void {
  if (answer) answer = { ...answer, at: 0 };
}

/** Test seam: forget every held answer. */
export function resetOneVoiceReadinessForTests(): void {
  answer = null;
  inFlight = null;
  notify();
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
  const held = useSyncExternalStore(subscribe, snapshot, snapshot);

  useEffect(() => {
    const captured = snapshotValidatedAuthSessionOwner();
    if (!uid || !captured || captured.userId !== uid) return;
    // Reuses a held answer for this owner when it has not expired.
    void checkReadiness(captured);
    const onVisible = () => {
      if (document.visibilityState === "visible") void checkReadiness(captured);
    };
    const onFocus = () => {
      void checkReadiness(captured);
    };
    // Only something the person did can change placement; a push or a read does not.
    // A held "ready" is confirmed again when voice is next opened, so it is only expired here.
    const onHostingChange = (event: Event) => {
      if (feedStateChangeReason(event) !== "action") return;
      const current = answerFor(captured);
      if (current?.value.status === "resolved" && current.value.liveEnabled) {
        expireOneVoiceReadiness();
        return;
      }
      void checkReadiness(captured, true);
    };
    window.addEventListener(FEED_STATE_CHANGED_EVENT, onHostingChange);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, onHostingChange);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [uid, generation]);

  const value =
    owner &&
    held?.uid === uid &&
    held.generation === generation &&
    isValidatedAuthSessionOwnerCurrent(owner)
      ? held.value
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
