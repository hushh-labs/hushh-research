"use client";

import { Capacitor } from "@capacitor/core";
import { Button } from "@/components/ui/button";
import {
  LocationAccountSettingsResource,
  updateLocationAccountSettings,
} from "@/lib/location/account-settings";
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

export function chatLocationPermissionIssue(error: unknown) {
  if (error instanceof ChatLocationBlocked) return error.reason;
  return isLocationPermissionDeniedError(error) ? "denied" as const : null;
}
export type ChatLocationPermissionIssue = ReturnType<typeof chatLocationPermissionIssue>;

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

export function syncChatLocationPermission(
  ownerId: string | null | undefined,
  token: string | null | undefined,
  reported: "granted" | "denied",
) {
  if (
    !ownerId ||
    !token ||
    typeof LocationAccountSettingsResource?.peek !== "function" ||
    typeof updateLocationAccountSettings !== "function"
  ) {
    return;
  }
  const cached = LocationAccountSettingsResource.peek(ownerId)?.settings;
  if (!cached || !cached.sharing_consent_accepted_at || cached.os_permission_reported === reported) {
    return;
  }
  void updateLocationAccountSettings(token, { osPermissionReported: reported })
    .then(({ settings }) => LocationAccountSettingsResource.write(ownerId, settings))
    .catch(() => undefined);
}

export async function captureChatLocation() {
  const permission = await OneLocationService.getPermissionState().catch(() => null);
  const blocked = locationBlockReason(permission);
  if (blocked) throw new ChatLocationBlocked(blocked);
  if (permission?.state === "denied") OneLocationService.invalidateCapturedPosition();
  // The bus prompts if the host allows it and only accepts a measured fix.
  const read = () => OneLocationService.captureCurrentPosition({ fresh: true, requireMeasurement: true });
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

export function LocationChatPermissionRecovery({ issue }: { issue: ChatLocationPermissionIssue }) {
  if (!issue || issue === "restricted" || issue === "unsupported") return null;
  const guide = resolveLocationRecoveryGuide({
    userAgent: navigator.userAgent,
    isNativeApp: Capacitor.isNativePlatform(),
    nativePlatform: Capacitor.getPlatform(),
  });
  const servicesOff = issue === "services-off";
  const steps = servicesOff ? ["Turn on Location Services for your device."] :
    guide.steps.filter((step) => !step.startsWith("Come back here") && !step.startsWith("Reload this page"));
  return <div className="space-y-2 rounded-xl bg-muted/50 p-3 text-sm">
    <p className="font-medium">{servicesOff ? "Location Services are off" : guide.title}</p>
    <ol className="list-decimal space-y-1 pl-5">
      {steps.map((step) => <li key={step}>{step}</li>)}
      <li>Return to this chat and try again.</li>
    </ol>
    {guide.canOpenSettings ? <Button type="button" variant="outline" onClick={(event) => {
      if (!event.nativeEvent.isTrusted) return;
      const openSettings = servicesOff ? OneLocationService.openLocationSettings : OneLocationService.openAppSettings;
      void openSettings().catch(() => undefined);
    }}>Open device settings</Button> : null}
  </div>;
}
