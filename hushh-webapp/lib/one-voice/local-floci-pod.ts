"use client";

import { isNative } from "@/lib/capacitor/platform";
import { fetchLocalFlociPodReadiness } from "@/lib/services/local-floci-pod-transport";

/**
 * Strictly local-only Floci slim pod bridge for localhost development.
 *
 * Security boundary:
 * - Unconditionally returns null on any non-loopback host (dev, UAT, prod,
 *   Capacitor native, or SSR).
 * - Only accepts loopback HTTP origins (`127.0.0.1` or `localhost`) so no
 *   override can ever redirect traffic to an arbitrary remote host.
 */

export type LocalFlociPodReadinessPayload = {
  enabled: boolean;
  status: string;
  model: string | null;
  location: string | null;
  platform: string;
  transport: string;
  ws_path: string;
  resumption_mode?: string;
  reason?: string | null;
  guidance?: string | null;
};

export type LocalFlociPodProbeResult = {
  podBaseUrl: string;
  localFlociPod: true;
  data: LocalFlociPodReadinessPayload;
};

export const LOCAL_FLOCI_POD_STORAGE_KEY = "hussh:local_floci_pod_url";
const DEFAULT_LOCAL_FLOCI_POD_ORIGIN = "http://127.0.0.1:8090";
// Loopback ECONNREFUSED fails in <5ms when no local Floci pod is running, while
// a 5s ceiling prevents main-thread vault unlock/decryption bursts from falsely
// aborting an in-flight local Floci readiness check.
const LOCAL_FLOCI_PROBE_TIMEOUT_MS = 5000;

/** True strictly when running in a local browser on loopback. */
export function isLocalLoopbackHost(): boolean {
  if (typeof window === "undefined") return false;
  // Native shells serve the app from `localhost` too. There, loopback is the
  // phone itself, where any installed app could answer as the pod.
  if (isNative()) return false;
  const host = String(window.location?.hostname || "").trim().toLowerCase();
  return host === "localhost" || host === "127.0.0.1";
}

function isAllowedLoopbackOrigin(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost";
  } catch {
    return false;
  }
}

/**
 * Resolve the loopback Floci slim pod base URL when running on localhost.
 * Returns null outside loopback or if an override points to a non-loopback host.
 */
export function resolveLocalFlociPodBaseUrl(
  hushhId?: string | null,
): string | null {
  if (!isLocalLoopbackHost()) return null;

  let override = "";
  try {
    override = String(
      window.sessionStorage.getItem(LOCAL_FLOCI_POD_STORAGE_KEY) || "",
    ).trim();
  } catch {
    override = "";
  }
  if (!override && typeof process !== "undefined") {
    override = String(
      process.env.NEXT_PUBLIC_LOCAL_FLOCI_POD_URL || "",
    ).trim();
  }

  // Explicit "off" opt-out lets a localhost developer force remote pod routing.
  if (override.toLowerCase() === "off" || override === "0") {
    return null;
  }

  const base = (override || DEFAULT_LOCAL_FLOCI_POD_ORIGIN).replace(/\/+$/, "");
  if (!isAllowedLoopbackOrigin(base)) {
    return null;
  }

  const cleanHushhId = String(hushhId || "").trim();
  if (cleanHushhId && !/\/u\/[^/]+$/i.test(base)) {
    return `${base}/u/${encodeURIComponent(cleanHushhId)}`;
  }
  return base;
}

/**
 * Probe the local Floci slim pod's ADK Live Voice readiness endpoint.
 * Fails fast and returns null whenever no local Floci pod is listening.
 */
export async function probeLocalFlociPodReadiness(options: {
  uid: string;
  hushhId?: string | null;
  signal?: AbortSignal;
}): Promise<LocalFlociPodProbeResult | null> {
  const podBaseUrl = resolveLocalFlociPodBaseUrl(options.hushhId);
  if (!podBaseUrl) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOCAL_FLOCI_PROBE_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    // Simple CORS GET (no custom preflight headers) so focus/unlock refreshes
    // complete in a single ~2ms loopback round-trip.
    const response = await fetchLocalFlociPodReadiness(podBaseUrl, controller.signal);
    if (!response.ok) return null;
    const data = (await response.json()) as Partial<LocalFlociPodReadinessPayload>;
    if (typeof data?.enabled !== "boolean" || typeof data?.status !== "string") {
      return null;
    }
    return {
      podBaseUrl,
      localFlociPod: true,
      data: {
        enabled: data.enabled,
        status: data.status,
        model: typeof data.model === "string" ? data.model : null,
        location: typeof data.location === "string" ? data.location : null,
        platform: typeof data.platform === "string" ? data.platform : "ace",
        transport: typeof data.transport === "string" ? data.transport : "adk_live",
        ws_path:
          typeof data.ws_path === "string" && data.ws_path.startsWith("/")
            ? data.ws_path
            : "/api/one/pod/live/ws",
        resumption_mode:
          typeof data.resumption_mode === "string" ? data.resumption_mode : undefined,
        reason: typeof data.reason === "string" ? data.reason : null,
        guidance: typeof data.guidance === "string" ? data.guidance : null,
      },
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}
