"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { Capacitor } from "@capacitor/core";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { Button } from "@/components/ui/button";
import type { HushhLocationPermissionState } from "@/lib/capacitor";
import { resolveLocationRecoveryGuide } from "@/lib/one-location/location-permission-recovery";
import {
  isLocationPermissionDeniedError,
  LOCATION_BLOCK_MESSAGE,
  locationBlockReason,
  type LocationBlockReason,
} from "@/lib/one-location/location-readiness";
import { OneLocationService } from "@/lib/one-location/service";

class ChatLocationBlocked extends Error {
  constructor(readonly reason: LocationBlockReason) {
    super(LOCATION_BLOCK_MESSAGE[reason]);
  }
}

export type ChatLocationPermissionIssue = LocationBlockReason | "denied" | "unavailable" | "timeout" | null;

export function chatLocationPermissionIssue(error: unknown): ChatLocationPermissionIssue {
  if (error instanceof ChatLocationBlocked) return error.reason;
  if (isLocationPermissionDeniedError(error)) return "denied";
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (code === 2 || code === "POSITION_UNAVAILABLE") return "unavailable";
    if (code === 3 || code === "TIMEOUT") return "timeout";
  }
  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/timed?\s*out|timeout/i.test(msg)) return "timeout";
  if (/position\s+unavailable|location\s+(?:is\s+)?unavailable|couldn[’']t\s+lock|gps\s+signal/i.test(msg)) {
    return "unavailable";
  }
  return null;
}

export function detectBlockedChatLocationPermission(
  permission: HushhLocationPermissionState | null | undefined,
): ChatLocationPermissionIssue {
  if (!permission) return null;
  const blocked = locationBlockReason(permission);
  if (blocked) return blocked;
  return permission.state === "denied" ? "denied" : null;
}

export function formatChatLocationPermissionBlock(
  issue: ChatLocationPermissionIssue,
  options?: { canAutoResume?: boolean },
): string {
  if (!issue) return "";
  if (issue === "restricted" || issue === "unsupported") {
    return LOCATION_BLOCK_MESSAGE[issue];
  }
  if (issue === "timeout") {
    return "Your device took too long to get a GPS or Wi-Fi fix. Make sure Location Services are on, move near a window or turn on Wi-Fi, then try again.";
  }
  if (issue === "unavailable") {
    return "Your device could not determine its position right now. Check that OS Location Services and Wi-Fi are enabled, then try again.";
  }
  const guide = resolveLocationRecoveryGuide({
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
    isNativeApp: Capacitor.isNativePlatform(),
    nativePlatform: Capacitor.getPlatform(),
  });
  const resumeSuffix = options?.canAutoResume
    ? " Return here and your pending share will resume automatically."
    : " Return here once allowed.";
  if (issue === "services-off") {
    return guide.canOpenSettings
      ? `Location Services are off on this device. Tap Open Settings to turn them on.${resumeSuffix}`
      : `Location Services are off on this device. Turn on Location Services in your device settings.${resumeSuffix}`;
  }
  if (guide.canOpenSettings) {
    return `Location permission was denied — ${guide.title}. Tap Open Settings to allow Location.${resumeSuffix}`;
  }
  const browserSteps = guide.steps
    .filter((step) => !step.startsWith("Come back here") && !step.startsWith("Reload this page"))
    .join(" ");
  return `Location permission was denied — ${guide.title}.${browserSteps ? ` ${browserSteps}` : ""}${resumeSuffix}`;
}

/**
 * Watch for the owner returning from iOS/Android Settings or toggling browser
 * site permissions and invoke `onGranted` once Location permission is granted.
 */
export function useAutoResumeOnLocationPermissionGrant({
  active,
  onGranted,
}: {
  active: boolean;
  onGranted: () => void;
}) {
  const onGrantedRef = useRef(onGranted);
  useLayoutEffect(() => {
    onGrantedRef.current = onGranted;
  }, [onGranted]);
  const checkingRef = useRef(false);
  const firedRef = useRef(false);

  useEffect(() => {
    if (!active) {
      firedRef.current = false;
      checkingRef.current = false;
      return;
    }
    let cancelled = false;

    const check = async () => {
      if (cancelled || checkingRef.current || firedRef.current) return;
      if (typeof OneLocationService.getPermissionState !== "function") return;
      checkingRef.current = true;
      try {
        const perm = await OneLocationService.getPermissionState().catch(() => null);
        if (cancelled || firedRef.current) return;
        if (perm?.state === "granted" && !locationBlockReason(perm)) {
          firedRef.current = true;
          onGrantedRef.current();
        }
      } finally {
        checkingRef.current = false;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") void check();
    };
    const onFocus = () => {
      void check();
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);

    let removeAppListener: (() => void) | null = null;
    if (Capacitor.isNativePlatform()) {
      void import("@capacitor/app")
        .then(({ App }) =>
          App.addListener("appStateChange", ({ isActive }) => {
            if (isActive) void check();
          }),
        )
        .then((handle) => {
          if (cancelled) {
            void handle.remove();
          } else {
            removeAppListener = () => {
              void handle.remove();
            };
          }
        })
        .catch(() => undefined);
    }

    let permStatus: PermissionStatus | null = null;
    const onPermChange = () => {
      if (permStatus?.state === "granted") void check();
    };
    if (
      !Capacitor.isNativePlatform() &&
      typeof navigator !== "undefined" &&
      navigator.permissions &&
      typeof navigator.permissions.query === "function"
    ) {
      void navigator.permissions
        .query({ name: "geolocation" as PermissionName })
        .then((status) => {
          if (cancelled) return;
          permStatus = status;
          status.addEventListener?.("change", onPermChange);
        })
        .catch(() => undefined);
    }

    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      removeAppListener?.();
      permStatus?.removeEventListener?.("change", onPermChange);
    };
  }, [active]);
}

export async function enableChatDeviceLocation(current: () => boolean) {
  const permission = await OneLocationService.getPermissionState().catch(() => null);
  const blocked = locationBlockReason(permission);
  if (blocked) throw new ChatLocationBlocked(blocked);
  if (permission?.state === "granted" || !current()) return;
  const observed = await OneLocationService.requestLocationPermission();
  const issue = locationBlockReason(observed);
  if (issue) throw new ChatLocationBlocked(issue);
  if (observed.state === "denied") throw new Error("Location permission was not granted.");
  if (observed.state !== "granted") throw new Error("Device location permission is still pending. Try again.");
}

export async function captureChatLocation(options?: {
  allowCachedFallback?: boolean;
  maxAgeMs?: number;
}) {
  const permission = await OneLocationService.getPermissionState().catch(() => null);
  const blocked = locationBlockReason(permission);
  if (blocked) throw new ChatLocationBlocked(blocked);
  if (permission?.state === "denied") OneLocationService.invalidateCapturedPosition();
  // When permission is already granted (or a read-only preview allows a cached
  // LocationBus fix), match /one/location's shared bus source instead of forcing
  // requireMeasurement: true, which fails on transient browser GPS timeouts even
  // while Location is live on the Now/Map surface. When permission is still
  // prompt/unknown, keep requireMeasurement: true so a fresh fix proves consent.
  const requireMeasurement =
    !options?.allowCachedFallback && permission?.state !== "granted";
  const maxAgeMs =
    options?.maxAgeMs ?? (options?.allowCachedFallback ? 2 * 60_000 : 50_000);
  const read = () =>
    OneLocationService.captureCurrentPosition({
      maxAgeMs,
      ...(requireMeasurement ? { requireMeasurement: true } : {}),
      fastNetworkFallback: true,
    });
  try {
    return { point: await read(), reducedAccuracy: permission?.precise === false };
  } catch (error) {
    // On a first share the time spent answering the device's permission
    // prompt counts against the reading's deadline, so the first reading can
    // run out even though the person said yes. Read once more, at once, so
    // they never have to tap again (UAT-22). A refusal is never retried.
    if (permission?.state === "granted" || isLocationPermissionDeniedError(error)) throw error;
    const answered = await OneLocationService.getPermissionState().catch(() => null);
    if (locationBlockReason(answered) || answered?.state === "denied") throw error;
    return { point: await read(), reducedAccuracy: answered?.precise === false };
  }
}

/**
 * Capture a position for a public location link in One Chat, matching
 * `/one/location`'s `handleCreatePublicInvite` readiness contract (2-minute
 * in-session reuse and graceful same-session fallback on transient OS provider
 * timeouts, while still strictly honoring denied/blocked permissions).
 */
export async function captureChatPublicLinkLocation() {
  const permission = await OneLocationService.getPermissionState().catch(() => null);
  const blocked = locationBlockReason(permission);
  if (blocked) throw new ChatLocationBlocked(blocked);
  if (permission?.state === "denied") OneLocationService.invalidateCapturedPosition();
  const read = () => OneLocationService.captureCurrentPosition({ maxAgeMs: 2 * 60_000, fastNetworkFallback: true });
  try {
    return { point: await read(), reducedAccuracy: permission?.precise === false };
  } catch (error) {
    if (permission?.state === "granted" || isLocationPermissionDeniedError(error)) throw error;
    const answered = await OneLocationService.getPermissionState().catch(() => null);
    if (locationBlockReason(answered) || answered?.state === "denied") throw error;
    return { point: await read(), reducedAccuracy: answered?.precise === false };
  }
}

export function LocationChatPermissionRecovery({
  issue,
  autoResume = false,
  onOpenSettings,
}: {
  issue: ChatLocationPermissionIssue;
  autoResume?: boolean;
  onOpenSettings?: () => void;
}) {
  if (!issue || issue === "restricted" || issue === "unsupported") return null;
  const guide = resolveLocationRecoveryGuide({
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
    isNativeApp: Capacitor.isNativePlatform(),
    nativePlatform: Capacitor.getPlatform(),
  });
  const servicesOff = issue === "services-off";
  const signalIssue = issue === "unavailable" || issue === "timeout";
  const title = servicesOff
    ? "Location Services are off"
    : issue === "timeout"
      ? "Location signal timed out"
      : issue === "unavailable"
        ? "Location signal unavailable"
        : guide.title;
  const steps = servicesOff
    ? ["Turn on Location Services for your device."]
    : signalIssue
      ? [
          "Check that Location Services are turned on in your device/OS settings.",
          "Enable Wi-Fi or move near a window for a clearer GPS fix.",
        ]
      : guide.steps.filter((step) => !step.startsWith("Come back here") && !step.startsWith("Reload this page"));
  return (
    <div className={`${ONE_CHAT_MUSE_CARD_CLASSNAME} space-y-2 p-3.5 text-sm`} role="status">
      <p className="font-medium">{title}</p>
      <ol className="list-decimal space-y-1 pl-5">
        {steps.map((step) => <li key={step}>{step}</li>)}
        <li>{autoResume ? "Return to this chat — your pending request will resume automatically." : "Return to this chat and try again."}</li>
      </ol>
      {guide.canOpenSettings ? (
        <Button
          type="button"
          size="sm"
          className="min-h-11 rounded-full px-4"
          onClick={() => {
            onOpenSettings?.();
            const openSettings = servicesOff ? OneLocationService.openLocationSettings : OneLocationService.openAppSettings;
            void Promise.resolve(openSettings?.()).catch(() => undefined);
          }}
        >
          Open Settings
        </Button>
      ) : null}
    </div>
  );
}
