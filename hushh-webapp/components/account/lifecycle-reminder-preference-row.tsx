"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

import { SettingsRow } from "@/components/app-ui/settings-ui";
import { Timer } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  LifecycleEmailPreferenceService,
  type LifecycleEmailPreference,
} from "@/lib/services/lifecycle-email-preference-service";

export const LIFECYCLE_REMINDERS_DESCRIPTION =
  "Timely email reminders when a check-in ends, a live share expires, or an action is left unfinished. Quiet hours 10 PM–8 AM.";

export function LifecycleReminderPreferenceRow({
  userId,
}: {
  userId: string | null;
}) {
  const descriptionId = useId();
  const [value, setValue] = useState<LifecycleEmailPreference | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeOwnerRef = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    if (!userId) {
      setValue(null);
      setError(null);
      return;
    }
    activeOwnerRef.current = userId;
    const isCurrent = () => activeOwnerRef.current === userId;
    setLoading(true);
    setError(null);
    try {
      const pref = await LifecycleEmailPreferenceService.read(userId, isCurrent);
      if (isCurrent()) {
        setValue(pref);
      }
    } catch {
      if (isCurrent()) {
        setError("Reminder preferences are temporarily unavailable.");
      }
    } finally {
      if (isCurrent()) {
        setLoading(false);
      }
    }
  }, [userId]);

  useEffect(() => {
    activeOwnerRef.current = userId;
    void refresh();
    return () => {
      activeOwnerRef.current = null;
    };
  }, [refresh, userId]);

  const handleToggle = useCallback(
    async (nextEnabled: boolean) => {
      if (!userId || !value || saving) return;
      const isCurrent = () => activeOwnerRef.current === userId;
      setSaving(true);
      setError(null);
      try {
        const updated = await LifecycleEmailPreferenceService.save(
          userId,
          isCurrent,
          {
            enabled: nextEnabled,
            quietHoursEnabled: value.quietHoursEnabled,
            mutedSubagents: value.mutedSubagents,
          },
        );
        if (isCurrent()) {
          setValue(updated);
        }
      } catch {
        if (isCurrent()) {
          setError("Could not update reminder preference. Try again.");
        }
      } finally {
        if (isCurrent()) {
          setSaving(false);
        }
      }
    },
    [saving, userId, value],
  );

  if (!userId) return null;

  return (
    <SettingsRow
      icon={Timer}
      iconTone="capability"
      title="Action & expiry reminders"
      description={
        <>
          <span id={descriptionId}>{LIFECYCLE_REMINDERS_DESCRIPTION}</span>
          {loading ? (
            <span role="status" className="block">
              Loading reminder preference…
            </span>
          ) : null}
          {error ? (
            <span role="alert" className="block">
              {error}
            </span>
          ) : null}
        </>
      }
      trailing={
        value ? (
          <Switch
            size="ios"
            className="relative after:absolute after:inset-x-0 after:-inset-y-2"
            aria-label="Action and expiry reminders"
            aria-describedby={descriptionId}
            checked={value.enabled}
            disabled={saving || value.deliveryBlocked}
            onCheckedChange={(checked) => void handleToggle(checked)}
          />
        ) : !loading ? (
          <Button
            type="button"
            variant="link"
            className="min-h-11 px-2"
            aria-label="Retry reminder preference"
            onClick={() => void refresh()}
          >
            Retry
          </Button>
        ) : null
      }
    />
  );
}
