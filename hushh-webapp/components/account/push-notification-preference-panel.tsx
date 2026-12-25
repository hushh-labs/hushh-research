"use client";

import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SettingsRow } from "@/components/app-ui/settings-ui";
import { useConsentNotificationState } from "@/components/consent/notification-provider";
import { IosPwaPushInstallSheet } from "@/components/feed/ios-pwa-push-install-sheet";
import { PROFILE_ICONS } from "@/components/icons/profile-icons";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/hooks/use-auth";
import {
  buildTimeZoneOptions,
  detectLocalIanaTimeZone,
} from "@/lib/services/lifecycle-email-preference-service";
import {
  PushNotificationPreferenceService,
  type PushNotificationPreference,
  type PushNotificationPreferencePatch,
} from "@/lib/services/push-notification-preference-service";
import { Button } from "@hushh/morphy/ui/button";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  MorphyCombobox,
  type MorphyComboboxOption,
} from "@hushh/morphy/ui/searchable-combobox";

const DEFAULT_LOCAL_PREF: PushNotificationPreference = {
  messagesAndRequestsEnabled: true,
  agentActivityEnabled: true,
  dailyBriefEnabled: false,
  nudgesAndUnfinishedWorkEnabled: false,
  proactiveOptInAt: null,
  quietHoursEnabled: true,
  quietHoursStart: 22,
  quietHoursEnd: 8,
  timeZone: detectLocalIanaTimeZone() ?? "America/Los_Angeles",
  timeZoneSource: "auto_detected",
  mutedSubagents: [],
  revision: 0,
  registeredDeviceCount: 0,
  registeredPlatforms: [],
  dailySlotLimit: 6,
  collapseTrayEnabled: true,
};

function formatPlatformList(platforms: string[]): string {
  if (!platforms.length) return "this device";
  const labels = platforms.map((p) => {
    if (p === "ios") return "iOS";
    if (p === "android") return "Android";
    if (p === "web") return "Web";
    return p;
  });
  return labels.join(", ");
}

const EXTRA_TIME_ZONE_KEYWORDS: Record<string, string> = {
  "America/Los_Angeles": "US Pacific PST PDT San Francisco Seattle",
  "America/Denver": "US Mountain MST MDT",
  "America/Chicago": "US Central CST CDT Austin Dallas",
  "America/New_York": "US Eastern EST EDT Boston Miami",
  "Europe/London": "UK GMT BST Britain",
  "Europe/Berlin": "CET CEST Germany Paris",
  "Asia/Dubai": "UAE GST Gulf",
  "Asia/Kolkata": "IST Mumbai Delhi Bengaluru Bangalore Hyderabad Chennai",
  "Asia/Singapore": "SGT",
  "Asia/Tokyo": "JST Japan",
  "Australia/Sydney": "AEST AEDT",
};

function timeZoneKeywords(value: string, label: string): string {
  const spaced = `${value} ${label}`.replace(/[_/\-()]+/g, " ");
  const extra = EXTRA_TIME_ZONE_KEYWORDS[value] ?? "";
  return `${spaced} ${extra}`.trim();
}

function buildSearchableTimeZoneOptions(
  currentTimeZone: string | null,
): MorphyComboboxOption[] {
  const base: MorphyComboboxOption[] = buildTimeZoneOptions(currentTimeZone).map(
    (item) => ({
      value: item.value,
      label: item.label,
      keywords: timeZoneKeywords(item.value, item.label),
    }),
  );
  const seen = new Set(base.map((item) => item.value));
  try {
    const supported =
      typeof Intl !== "undefined" && typeof Intl.supportedValuesOf === "function"
        ? Intl.supportedValuesOf("timeZone")
        : [];
    for (const zone of supported) {
      if (!zone || seen.has(zone)) continue;
      seen.add(zone);
      const label = zone.replace(/_/g, " ");
      base.push({
        value: zone,
        label,
        keywords: timeZoneKeywords(zone, label),
      });
    }
  } catch {
    // Fall back to curated IANA options when Intl.supportedValuesOf is unavailable.
  }
  return base;
}

export interface PushNotificationPreferencePanelProps {
  showDeviceStatusRow?: boolean;
}

export function PushNotificationPreferencePanel({
  showDeviceStatusRow = true,
}: PushNotificationPreferencePanelProps = {}) {
  const { userId } = useAuth();
  const { deliveryMode, retryPushRegistration, isRetryingPushRegistration } =
    useConsentNotificationState();
  const [pref, setPref] = useState<PushNotificationPreference | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const mountedRef = useRef(true);
  const prefRef = useRef<PushNotificationPreference | null>(null);
  prefRef.current = pref;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadPreferences = useCallback(async () => {
    if (!userId) return;
    setLoadFailed(false);
    try {
      const data = await PushNotificationPreferenceService.read(
        userId,
        () => mountedRef.current,
      );
      if (mountedRef.current) {
        setPref(data);
      }
    } catch {
      if (mountedRef.current) {
        setLoadFailed(true);
      }
    }
  }, [userId]);

  useEffect(() => {
    void loadPreferences();
  }, [loadPreferences]);

  // Frame-1 0ms optimistic spring toggle: flips immediately, persists silently,
  // and rolls back cleanly with a single error toast only on failure.
  const applyOptimisticPatch = useCallback(
    async (patch: PushNotificationPreferencePatch) => {
      if (!userId) return;
      const previous = prefRef.current ?? DEFAULT_LOCAL_PREF;
      const optimistic: PushNotificationPreference = {
        ...previous,
        ...patch,
        ...(patch.timeZone ? { timeZoneSource: "user_override" as const } : {}),
      };
      setPref(optimistic);
      try {
        const confirmed = await PushNotificationPreferenceService.update(
          userId,
          () => mountedRef.current,
          {
            ...patch,
            expectedRevision: previous.revision,
          },
        );
        if (mountedRef.current) {
          setPref(confirmed);
        }
      } catch {
        if (mountedRef.current) {
          setPref(previous);
          morphyToast.error("Couldn't save your notification setting.");
        }
      }
    },
    [userId],
  );

  const openNativeSettings = useCallback(async () => {
    if (!Capacitor.isNativePlatform()) {
      retryPushRegistration();
      return;
    }
    try {
      const { NotificationSettingsService } = await import(
        "@/lib/services/notification-settings-service"
      );
      await NotificationSettingsService.open();
    } catch {
      retryPushRegistration();
    }
  }, [retryPushRegistration]);

  const activePref = pref ?? DEFAULT_LOCAL_PREF;
  const tzOptions = useMemo(
    () => buildSearchableTimeZoneOptions(activePref.timeZone),
    [activePref.timeZone],
  );
  const selectedTzLabel = useMemo(
    () =>
      tzOptions.find((item) => item.value === activePref.timeZone)?.label ??
      activePref.timeZone,
    [tzOptions, activePref.timeZone],
  );

  const isPushActive = deliveryMode === "push_active";
  const statusSummary = isPushActive
    ? activePref.registeredDeviceCount > 0
      ? `Active on ${activePref.registeredDeviceCount} ${activePref.registeredDeviceCount === 1 ? "device" : "devices"} (${formatPlatformList(activePref.registeredPlatforms)})`
      : "Active on this device"
    : deliveryMode === "push_blocked"
      ? "Blocked in device or browser settings"
      : "Paused on this device";

  return (
    <div data-testid="push-notification-preference-panel">
      <IosPwaPushInstallSheet userId={userId} className="mb-2" />

      {showDeviceStatusRow ? (
        <SettingsRow
          icon={isPushActive ? PROFILE_ICONS.bell : PROFILE_ICONS.bellOff}
          iconTone="capability"
          title="Device alerts"
          description={statusSummary}
          trailing={
            <Button
              type="button"
              variant="none"
              effect="fade"
              size="sm"
              className="h-9 min-h-9 rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3.5 text-[12px] font-medium text-[color:var(--app-accent)]"
              disabled={isRetryingPushRegistration}
              onClick={() => void openNativeSettings()}
            >
              {isPushActive
                ? Capacitor.isNativePlatform()
                  ? "OS settings"
                  : "Refresh"
                : deliveryMode === "push_blocked"
                  ? "Open settings"
                  : "Turn on"}
            </Button>
          }
        />
      ) : null}

      {loadFailed ? (
        <SettingsRow
          icon={PROFILE_ICONS.bellOff}
          iconTone="capability"
          title="Notification preferences unavailable"
          description="Tap retry to load your saved alert schedule and time zone."
          trailing={
            <Button
              type="button"
              variant="none"
              effect="fade"
              size="sm"
              className="h-9 min-h-9 rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3.5 text-[12px] font-medium text-[color:var(--app-accent)]"
              onClick={() => void loadPreferences()}
            >
              Retry
            </Button>
          }
        />
      ) : (
        <>
          <SettingsRow
            icon={PROFILE_ICONS.bell}
            iconTone="capability"
            title="Messages and urgent requests"
            description="Direct messages, Circle chat, and access or Wallet requests. Emergency SOS alerts always deliver."
            trailing={
              <Switch
                size="ios"
                aria-label="Messages and urgent requests"
                checked={activePref.messagesAndRequestsEnabled}
                onCheckedChange={(checked) =>
                  void applyOptimisticPatch({ messagesAndRequestsEnabled: checked })
                }
              />
            }
          />

          <SettingsRow
            icon={PROFILE_ICONS.message}
            iconTone="capability"
            title="Subagent replies and updates"
            description="One replies, scheduled tasks, Finance reviews, Files, Wallet, and Connect updates."
            trailing={
              <Switch
                size="ios"
                aria-label="Subagent replies and updates"
                checked={activePref.agentActivityEnabled}
                onCheckedChange={(checked) =>
                  void applyOptimisticPatch({ agentActivityEnabled: checked })
                }
              />
            }
          />

          <SettingsRow
            icon={PROFILE_ICONS.guide}
            iconTone="capability"
            title="Daily briefs and check-ins"
            description="Morning brief and timely local check-ins across your subagents."
            trailing={
              <Switch
                size="ios"
                aria-label="Daily briefs and check-ins"
                checked={activePref.dailyBriefEnabled}
                onCheckedChange={(checked) =>
                  void applyOptimisticPatch({ dailyBriefEnabled: checked })
                }
              />
            }
          />

          <SettingsRow
            icon={PROFILE_ICONS.bell}
            iconTone="capability"
            title="Unfinished work and return reminders"
            description="Gentle reminders when you step away or leave a workflow unfinished."
            trailing={
              <Switch
                size="ios"
                aria-label="Unfinished work and return reminders"
                checked={activePref.nudgesAndUnfinishedWorkEnabled}
                onCheckedChange={(checked) =>
                  void applyOptimisticPatch({ nudgesAndUnfinishedWorkEnabled: checked })
                }
              />
            }
          />

          <SettingsRow
            icon={PROFILE_ICONS.bellOff}
            iconTone="capability"
            title="Quiet hours (10:00 PM - 8:00 AM)"
            description="Pause daily briefs and reminders overnight in your local time zone."
            trailing={
              <Switch
                size="ios"
                aria-label="Quiet hours"
                checked={activePref.quietHoursEnabled}
                onCheckedChange={(checked) =>
                  void applyOptimisticPatch({ quietHoursEnabled: checked })
                }
              />
            }
          />

          <SettingsRow
            icon={PROFILE_ICONS.globe}
            iconTone="capability"
            title="Notification time zone"
            description={`Currently using ${selectedTzLabel}`}
            trailing={
              <div className="w-[210px] max-w-full">
                <MorphyCombobox
                  aria-label="Search notification time zone"
                  value={activePref.timeZone}
                  options={tzOptions}
                  placeholder={selectedTzLabel}
                  searchPlaceholder="Search city or time zone..."
                  emptyMessage="No matching time zone."
                  size="sm"
                  align="end"
                  className="w-full text-xs"
                  onValueChange={(nextValue) => {
                    const trimmed = nextValue.trim();
                    if (trimmed && trimmed !== activePref.timeZone) {
                      void applyOptimisticPatch({ timeZone: trimmed });
                    }
                  }}
                />
              </div>
            }
          />
        </>
      )}
    </div>
  );
}
