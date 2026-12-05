"use client";

import { ApiError } from "@/lib/services/api-client";
import { ApiService } from "@/lib/services/api-service";

export interface LifecycleEmailPreference {
  enabled: boolean;
  quietHoursEnabled: boolean;
  timeZone: string;
  mutedSubagents: string[];
  revision: number;
  generation: string | null;
  deliveryBlocked: boolean;
}

function resolveBrowserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz.trim().length > 0 ? tz.trim() : "UTC";
  } catch {
    return "UTC";
  }
}

async function request(
  userId: string,
  current: () => boolean,
  input?: {
    enabled: boolean;
    quietHoursEnabled: boolean;
    timeZone?: string;
    mutedSubagents?: string[];
  },
): Promise<LifecycleEmailPreference> {
  if (!current()) throw new Error("Account session changed");
  const token = await ApiService.getFirebaseIdTokenForOwner(userId);
  if (!token || !current()) throw new Error("Account session changed");
  const response = await ApiService.apiFetch("/api/one/lifecycle-email-preferences", {
    method: input ? "PATCH" : "GET",
    cache: "no-store",
    isEffectCurrent: current,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    ...(input
      ? {
          body: JSON.stringify({
            enabled: input.enabled,
            quietHoursEnabled: input.quietHoursEnabled,
            timeZone: input.timeZone ?? resolveBrowserTimeZone(),
            mutedSubagents: input.mutedSubagents ?? [],
          }),
        }
      : {}),
  });
  if (!current()) throw new Error("Account session changed");
  if (!response.ok) {
    throw new ApiError(
      "Reminder preferences are temporarily unavailable.",
      response.status,
    );
  }
  const body = (await response.json()) as LifecycleEmailPreference;
  if (!current() || !body || typeof body.enabled !== "boolean") {
    throw new Error("Reminder preference could not be confirmed");
  }
  return body;
}

export const LifecycleEmailPreferenceService = {
  read: (userId: string, current: () => boolean) => request(userId, current),
  save: (
    userId: string,
    current: () => boolean,
    input: {
      enabled: boolean;
      quietHoursEnabled?: boolean;
      timeZone?: string;
      mutedSubagents?: string[];
    },
  ) =>
    request(userId, current, {
      enabled: input.enabled,
      quietHoursEnabled: input.quietHoursEnabled ?? true,
      timeZone: input.timeZone,
      mutedSubagents: input.mutedSubagents,
    }),
};
