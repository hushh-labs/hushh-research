"use client";

import { ApiService } from "@/lib/services/api-service";
import { ApiError } from "@/lib/services/api-client";
import { invalidateSubagentTouchCacheForOwner } from "@/lib/observability/subagent-email-touch-client";
import { EmailVerificationRequired } from "@/lib/services/marketing-preference-service";

export interface LifecycleEmailPreference {
  enabled: boolean;
  actionRemindersEnabled: boolean;
  nudgesAndGuidesEnabled: boolean;
  quietHoursEnabled: boolean;
  timeZone: string | null;
  mutedSubagents: string[];
  revision: number;
  generation: string | null;
  deliveryBlocked: boolean;
}

export interface LifecycleEmailPreferenceUpdate {
  actionRemindersEnabled: boolean;
  nudgesAndGuidesEnabled: boolean;
  quietHoursEnabled: boolean;
  timeZone: string | null;
  expectedRevision: number;
}

export const COMMON_IANA_TIME_ZONES: readonly { value: string; label: string }[] = [
  { value: "America/Los_Angeles", label: "Pacific Time (America/Los_Angeles)" },
  { value: "America/Denver", label: "Mountain Time (America/Denver)" },
  { value: "America/Chicago", label: "Central Time (America/Chicago)" },
  { value: "America/New_York", label: "Eastern Time (America/New_York)" },
  { value: "Europe/London", label: "London (Europe/London)" },
  { value: "Europe/Berlin", label: "Central Europe (Europe/Berlin)" },
  { value: "Asia/Dubai", label: "Dubai (Asia/Dubai)" },
  { value: "Asia/Kolkata", label: "India (Asia/Kolkata)" },
  { value: "Asia/Singapore", label: "Singapore (Asia/Singapore)" },
  { value: "Asia/Tokyo", label: "Tokyo (Asia/Tokyo)" },
  { value: "Australia/Sydney", label: "Sydney (Australia/Sydney)" },
];

const CLIENT_IANA_ALIAS_MAP: Record<string, string> = {
  "asia/calcutta": "Asia/Kolkata",
  "asia/katmandu": "Asia/Kathmandu",
  "asia/saigon": "Asia/Ho_Chi_Minh",
  "asia/rangoon": "Asia/Yangon",
  "us/pacific": "America/Los_Angeles",
  "us/mountain": "America/Denver",
  "us/central": "America/Chicago",
  "us/eastern": "America/New_York",
  "us/alaska": "America/Anchorage",
  "us/hawaii": "Pacific/Honolulu",
  "us/arizona": "America/Phoenix",
  "canada/pacific": "America/Vancouver",
  "canada/mountain": "America/Edmonton",
  "canada/central": "America/Winnipeg",
  "canada/eastern": "America/Toronto",
  "europe/kiev": "Europe/Kyiv",
  "australia/act": "Australia/Sydney",
  "australia/nsw": "Australia/Sydney",
  "america/buenos_aires": "America/Argentina/Buenos_Aires",
  gmt: "UTC",
  "etc/gmt": "UTC",
  "etc/utc": "UTC",
  utc: "UTC",
};

export function normalizeClientIanaTimeZone(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  return CLIENT_IANA_ALIAS_MAP[trimmed.toLowerCase()] ?? trimmed;
}

export function detectLocalIanaTimeZone(): string | null {
  try {
    const raw = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const normalized = normalizeClientIanaTimeZone(raw);
    if (normalized && normalized.toUpperCase() !== "UTC") {
      return normalized;
    }
  } catch {
    // Ignore environments where Intl timezone detection is unavailable.
  }
  return null;
}

export function buildTimeZoneOptions(currentTimeZone: string | null): { value: string; label: string }[] {
  const normalizedCurrent = normalizeClientIanaTimeZone(currentTimeZone);
  const detected = detectLocalIanaTimeZone();
  const seen = new Set<string>();
  const options: { value: string; label: string }[] = [];

  for (const extra of [normalizedCurrent, detected]) {
    if (!extra || seen.has(extra)) continue;
    const match = COMMON_IANA_TIME_ZONES.find((item) => item.value === extra);
    if (match) {
      options.push(match);
    } else {
      options.push({ value: extra, label: extra });
    }
    seen.add(extra);
  }

  for (const item of COMMON_IANA_TIME_ZONES) {
    if (seen.has(item.value)) continue;
    options.push(item);
    seen.add(item.value);
  }
  return options;
}

function isValidResponse(body: unknown): body is LifecycleEmailPreference {
  if (!body || typeof body !== "object") return false;
  const candidate = body as Record<string, unknown>;
  return (
    typeof candidate.enabled === "boolean" &&
    typeof candidate.actionRemindersEnabled === "boolean" &&
    typeof candidate.nudgesAndGuidesEnabled === "boolean" &&
    typeof candidate.quietHoursEnabled === "boolean" &&
    (candidate.timeZone === null || typeof candidate.timeZone === "string") &&
    Array.isArray(candidate.mutedSubagents) &&
    typeof candidate.revision === "number" &&
    Number.isSafeInteger(candidate.revision) &&
    candidate.revision >= 0 &&
    typeof candidate.deliveryBlocked === "boolean"
  );
}

async function request(
  userId: string,
  current: () => boolean,
  input?: LifecycleEmailPreferenceUpdate,
): Promise<LifecycleEmailPreference> {
  if (!current()) throw new Error("Account session changed");
  const token = await ApiService.getFirebaseIdTokenForOwner(userId);
  if (!token || !current()) throw new Error("Account session changed");

  const response = await ApiService.apiFetch("/api/one/lifecycle-email-preferences", {
    method: input ? "PATCH" : "GET",
    cache: "no-store",
    isEffectCurrent: current,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(input
      ? {
          body: JSON.stringify({
            actionRemindersEnabled: input.actionRemindersEnabled,
            nudgesAndGuidesEnabled: input.nudgesAndGuidesEnabled,
            quietHoursEnabled: input.quietHoursEnabled,
            timeZone: input.timeZone,
            expectedRevision: input.expectedRevision,
          }),
        }
      : {}),
  });
  if (!current()) throw new Error("Account session changed");

  if (!response.ok) {
    if (response.status === 409) {
      const failure = await response.json().catch(() => null);
      if (!current()) throw new Error("Account session changed");
      if (failure?.detail?.code === "verified_email_required") {
        throw new EmailVerificationRequired();
      }
      throw new ApiError("Refresh your saved email preferences before trying again.", 409);
    }
    if (response.status === 400) {
      const failure = await response.json().catch(() => null);
      if (!current()) throw new Error("Account session changed");
      const detail = typeof failure?.detail === "string" ? failure.detail : "Invalid reminder preference.";
      throw new ApiError(detail, 400);
    }
    throw new ApiError("Reminder email preferences are temporarily unavailable.", response.status);
  }

  const body: unknown = await response.json();
  if (!current() || !isValidResponse(body)) {
    throw new Error("Reminder email preferences could not be confirmed");
  }
  if (input) {
    invalidateSubagentTouchCacheForOwner(userId);
  }
  return body;
}

export const LifecycleEmailPreferenceService = {
  read: (userId: string, current: () => boolean) => request(userId, current),
  save: (
    userId: string,
    current: () => boolean,
    preference: LifecycleEmailPreference,
    update: Omit<LifecycleEmailPreferenceUpdate, "expectedRevision">,
  ) =>
    request(userId, current, {
      ...update,
      expectedRevision: preference.revision,
    }),
};
