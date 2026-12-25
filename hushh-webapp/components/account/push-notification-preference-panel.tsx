"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SettingsRow } from "@/components/app-ui/settings-ui";
import { useFeedPushPrompt } from "@/components/feed/feed-push-prompt";
import { IosPwaPushInstallSheet } from "@/components/feed/ios-pwa-push-install-sheet";
import { PROFILE_ICONS } from "@/components/icons/profile-icons";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/hooks/use-auth";
import { detectLocalIanaTimeZone } from "@/lib/services/lifecycle-email-preference-service";
import {
  PushNotificationPreferenceService,
  type PushNotificationPreference,
  type PushNotificationPreferencePatch,
} from "@/lib/services/push-notification-preference-service";
import { Button } from "@hushh/morphy/ui/button";
import { morphyToast } from "@hushh/morphy/ui/morphy";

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

export function PushNotificationPreferencePanel() {
  const { userId } = useAuth();
  const pushPrompt = useFeedPushPrompt("settings");
  const [pref, setPref] = useState<PushNotificationPreference | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const mountedRef = useRef(true);
  const prefRef = useRef<PushNotificationPreference | null>(null);

  useEffect(() => {
    prefRef.current = pref;
  }, [pref]);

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
        prefRef.current = data;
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
      };
      prefRef.current = optimistic;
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
          prefRef.current = confirmed;
          setPref(confirmed);
        }
      } catch {
        if (mountedRef.current) {
          prefRef.current = previous;
          setPref(previous);
          morphyToast.error("Couldn't save your notification setting.");
        }
      }
    },
    [userId],
  );

  const activePref = pref ?? DEFAULT_LOCAL_PREF;
  const requiresOsSettings = Boolean(
    pushPrompt &&
      (pushPrompt.permission === "denied" ||
        pushPrompt.quietNative ||
        pushPrompt.alarmPermissionNeeded),
  );
  const needsOsEnable = Boolean(pushPrompt && !requiresOsSettings);
  const allPreferencesEnabled =
    activePref.messagesAndRequestsEnabled &&
    activePref.agentActivityEnabled &&
    activePref.dailyBriefEnabled &&
    activePref.nudgesAndUnfinishedWorkEnabled;
  const notificationsEnabled = allPreferencesEnabled && !needsOsEnable;

  const handleToggle = useCallback(
    (checked: boolean) => {
      void applyOptimisticPatch({
        messagesAndRequestsEnabled: checked,
        agentActivityEnabled: checked,
        dailyBriefEnabled: checked,
        nudgesAndUnfinishedWorkEnabled: checked,
        ...(checked ? { quietHoursEnabled: true } : {}),
      });
      if (checked && pushPrompt) {
        void pushPrompt.enable();
      }
    },
    [applyOptimisticPatch, pushPrompt],
  );

  if (loadFailed) {
    return (
      <div data-testid="push-notification-preference-panel">
        <IosPwaPushInstallSheet userId={userId} className="mb-2" />
        <SettingsRow
          icon={PROFILE_ICONS.bellOff}
          iconTone="capability"
          title="Push notifications"
          description="Tap retry to load your notification setting."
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
      </div>
    );
  }

  if (requiresOsSettings && pushPrompt) {
    return (
      <div data-testid="push-notification-preference-panel">
        <IosPwaPushInstallSheet userId={userId} className="mb-2" />
        <SettingsRow
          icon={PROFILE_ICONS.bellOff}
          iconTone="capability"
          title="Push notifications"
          description={pushPrompt.message}
          trailing={
            <Button
              type="button"
              variant="none"
              effect="fade"
              size="sm"
              className="h-9 min-h-9 rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3.5 text-[12px] font-medium text-[color:var(--app-accent)]"
              disabled={
                pushPrompt.isRetryingPushRegistration ||
                pushPrompt.isRequestingPermission
              }
              onClick={() => void pushPrompt.enable()}
            >
              {pushPrompt.actionLabel}
            </Button>
          }
        />
      </div>
    );
  }

  const description = notificationsEnabled
    ? "Messages, updates, daily briefs, and reminders."
    : "Paused. Emergency SOS alerts always deliver.";

  return (
    <div data-testid="push-notification-preference-panel">
      <IosPwaPushInstallSheet userId={userId} className="mb-2" />
      <SettingsRow
        icon={notificationsEnabled ? PROFILE_ICONS.bell : PROFILE_ICONS.bellOff}
        iconTone="capability"
        title="Push notifications"
        description={description}
        trailing={
          <Switch
            size="ios"
            aria-label="Push notifications"
            checked={notificationsEnabled}
            onCheckedChange={handleToggle}
          />
        }
      />
    </div>
  );
}
