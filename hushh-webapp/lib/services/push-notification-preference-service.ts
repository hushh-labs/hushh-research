"use client";

import { ApiError } from "@/lib/services/api-client";
import { ApiService } from "@/lib/services/api-service";
import {
  normalizeClientIanaTimeZone,
} from "@/lib/services/lifecycle-email-preference-service";

export interface PushNotificationPreference {
  messagesAndRequestsEnabled: boolean;
  agentActivityEnabled: boolean;
  dailyBriefEnabled: boolean;
  nudgesAndUnfinishedWorkEnabled: boolean;
  proactiveOptInAt?: string | null;
  quietHoursEnabled: boolean;
  quietHoursStart: number;
  quietHoursEnd: number;
  timeZone: string;
  timeZoneSource: "user_override" | "auto_detected" | "connector_metadata" | "geo_fallback";
  mutedSubagents: string[];
  revision: number;
  registeredDeviceCount: number;
  registeredPlatforms: string[];
  dailySlotLimit: number;
  collapseTrayEnabled: boolean;
}

export interface PushNotificationPreferencePatch {
  messagesAndRequestsEnabled?: boolean;
  agentActivityEnabled?: boolean;
  dailyBriefEnabled?: boolean;
  nudgesAndUnfinishedWorkEnabled?: boolean;
  quietHoursEnabled?: boolean;
  quietHoursStart?: number;
  quietHoursEnd?: number;
  timeZone?: string;
  mutedSubagents?: string[];
  expectedRevision?: number;
}

function isValidPushPreference(body: unknown): body is PushNotificationPreference {
  if (!body || typeof body !== "object") return false;
  const candidate = body as Record<string, unknown>;
  return (
    typeof candidate.messagesAndRequestsEnabled === "boolean" &&
    typeof candidate.agentActivityEnabled === "boolean" &&
    typeof candidate.dailyBriefEnabled === "boolean" &&
    typeof candidate.nudgesAndUnfinishedWorkEnabled === "boolean" &&
    typeof candidate.quietHoursEnabled === "boolean" &&
    typeof candidate.timeZone === "string" &&
    typeof candidate.revision === "number"
  );
}

async function request(
  userId: string,
  current: () => boolean,
  patch?: PushNotificationPreferencePatch,
): Promise<PushNotificationPreference> {
  if (!current()) throw new Error("Account session changed");
  const token = await ApiService.getFirebaseIdTokenForOwner(userId);
  if (!token || !current()) throw new Error("Account session changed");

  const payload = patch
    ? {
        ...patch,
        ...(patch.timeZone !== undefined
          ? { timeZone: normalizeClientIanaTimeZone(patch.timeZone) ?? patch.timeZone }
          : {}),
      }
    : undefined;

  const response = await ApiService.apiFetch("/api/one/push-preferences", {
    method: patch ? "PATCH" : "GET",
    cache: "no-store",
    isEffectCurrent: current,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  if (!current()) throw new Error("Account session changed");

  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    if (!current()) throw new Error("Account session changed");
    if (response.status === 409) {
      throw new ApiError("Refresh your notification settings before trying again.", 409);
    }
    const detail =
      typeof failure?.detail === "string"
        ? failure.detail
        : "Notification settings could not be updated.";
    throw new ApiError(detail, response.status);
  }

  const body: unknown = await response.json();
  if (!current() || !isValidPushPreference(body)) {
    throw new Error("Notification settings response was invalid");
  }
  return body;
}

export const PushNotificationPreferenceService = {
  read: (userId: string, current: () => boolean) => request(userId, current),
  update: (
    userId: string,
    current: () => boolean,
    patch: PushNotificationPreferencePatch,
  ) => request(userId, current, patch),
};
