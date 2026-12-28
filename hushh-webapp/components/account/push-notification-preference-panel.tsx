"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SettingsRow } from "@/components/app-ui/settings-ui";
import { useFeedPushPrompt } from "@/components/feed/feed-push-prompt";
import { IosPwaPushInstallSheet } from "@/components/feed/ios-pwa-push-install-sheet";
import { PROFILE_ICONS } from "@/components/icons/profile-icons";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/hooks/use-auth";
import {
  PushNotificationPreferenceService,
  type PushNotificationPreference,
  type PushNotificationPreferencePatch,
} from "@/lib/services/push-notification-preference-service";
import { Button } from "@hushh/morphy/ui/button";
import { morphyToast } from "@hushh/morphy/ui/morphy";

export function PushNotificationPreferencePanel() {
  const { userId } = useAuth();
  return userId ? <OwnerPushPreferences key={userId} userId={userId} /> : null;
}

function OwnerPushPreferences({ userId }: { userId: string }) {
  const pushPrompt = useFeedPushPrompt("settings");
  const [pref, setPref] = useState<PushNotificationPreference | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const mountedRef = useRef(true);
  const confirmedRef = useRef<PushNotificationPreference | null>(null);
  const pending = useRef<PushNotificationPreferencePatch[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadPreferences = useCallback(async () => {
    setLoadFailed(false);
    try {
      const data = await PushNotificationPreferenceService.read(
        userId,
        () => mountedRef.current,
      );
      if (mountedRef.current) {
        confirmedRef.current = data;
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

  // Show every tap immediately. Serialize writes against the last server
  // revision and reapply pending choices over each acknowledgement.
  async function save(patch: PushNotificationPreferencePatch) {
    if (!confirmedRef.current) return;
    const queue = pending.current;
    queue.push(patch);
    setPref((current) => current && { ...current, ...patch });
    if (queue.length > 1) return;

    while (queue.length && mountedRef.current) {
      try {
        confirmedRef.current = await PushNotificationPreferenceService.update(
          userId,
          () => mountedRef.current,
          { ...queue[0], expectedRevision: confirmedRef.current.revision },
        );
      } catch {
        if (mountedRef.current) {
          morphyToast.error("Couldn't save your notification setting.");
        }
      }
      queue.shift();
      if (mountedRef.current) {
        setPref(Object.assign({}, confirmedRef.current, ...queue));
      }
    }
  }

  const requiresOsSettings = Boolean(
    pushPrompt &&
      (pushPrompt.permission === "denied" ||
        pushPrompt.quietNative ||
        pushPrompt.alarmPermissionNeeded),
  );
  const needsOsEnable = Boolean(pushPrompt && !requiresOsSettings);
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

  if (!pref) return null;

  const notificationsEnabled =
    (pref.messagesAndRequestsEnabled || pref.agentActivityEnabled) && !needsOsEnable;
  const description = pushPrompt
    ? "Enable notifications on this device."
    : pref.messagesAndRequestsEnabled
      ? pref.agentActivityEnabled
        ? "Messages, requests, and One updates."
        : "Messages and requests only."
      : pref.agentActivityEnabled
        ? "One updates only."
        : "Messages and updates off. Emergency SMS (Save My Soul) alerts always deliver.";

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
            onCheckedChange={(checked) => {
              void save({
                messagesAndRequestsEnabled: checked,
                agentActivityEnabled: checked,
              });
              if (checked && pushPrompt) void pushPrompt.enable();
            }}
          />
        }
      />
      <SettingsRow
        icon={PROFILE_ICONS.guide}
        iconTone="capability"
        title="Daily briefs"
        description="A daily summary from One."
        trailing={
          <Switch
            size="ios"
            aria-label="Daily briefs"
            checked={pref.dailyBriefEnabled}
            onCheckedChange={(checked) => void save({ dailyBriefEnabled: checked })}
          />
        }
      />
      <SettingsRow
        icon={PROFILE_ICONS.bell}
        iconTone="capability"
        title="Return reminders"
        description="Nudges to revisit unfinished work."
        trailing={
          <Switch
            size="ios"
            aria-label="Return reminders"
            checked={pref.nudgesAndUnfinishedWorkEnabled}
            onCheckedChange={(checked) =>
              void save({ nudgesAndUnfinishedWorkEnabled: checked })
            }
          />
        }
      />
    </div>
  );
}
