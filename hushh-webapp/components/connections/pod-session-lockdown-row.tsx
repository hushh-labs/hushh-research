"use client";

import { Switch as SetupSwitch } from "@/components/one-ui/account-setup/Switch";
import { useEffect, useRef, useState } from "react";
import { SettingsRow } from "@/components/profile/settings-ui";
import { Switch } from "@/components/ui/switch";
import {
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
} from "@/lib/auth/session-owner";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  canManagePodBackgroundConfig,
  readPodBackgroundConfig,
  setPodSessionOnlyLockdown,
} from "@/lib/services/pod-background-config";

export function PodSessionLockdownControl({
  testId = "pod-session-only-lockdown",
  asSettingsRow = false,
  accountSetup = false,
}: {
  testId?: string;
  asSettingsRow?: boolean;
  accountSetup?: boolean;
}) {
  const [available, setAvailable] = useState(false);
  const [lockedDown, setLockedDown] = useState(false);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (!canManagePodBackgroundConfig()) {
      setAvailable(false);
      return;
    }
    const owner = snapshotValidatedAuthSessionOwner();
    const controller = new AbortController();
    const isCurrent = () =>
      !controller.signal.aborted &&
      (!owner || isValidatedAuthSessionOwnerCurrent(owner));

    void readPodBackgroundConfig({ signal: controller.signal, isCurrent })
      .then((cfg) => {
        if (!isCurrent() || !cfg) return;
        setLockedDown(cfg.sessionOnlyLockdown);
        setAvailable(true);
      })
      .catch(() => {
        // Silent fallback when pod session is not yet open.
      });

    return () => controller.abort();
  }, []);

  if (!available) return null;

  const toggleBackgroundWork = async (workInBackground: boolean) => {
    const owner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !owner || isValidatedAuthSessionOwnerCurrent(owner);
    if (!isCurrent()) return;

    const nextLockedDown = !workInBackground;
    const previousLockedDown = lockedDown;
    const seq = ++requestSeqRef.current;

    // Law 1: 0ms optimistic flip without disabling the Switch or showing a loading toast.
    setLockedDown(nextLockedDown);

    try {
      const updated = await setPodSessionOnlyLockdown(nextLockedDown, {
        isCurrent,
      });
      if (isCurrent() && requestSeqRef.current === seq) {
        setLockedDown(updated.sessionOnlyLockdown);
      }
    } catch {
      if (isCurrent() && requestSeqRef.current === seq) {
        setLockedDown(previousLockedDown);
        morphyToast.error("Could not update background work setting. Try again.");
      }
    }
  };

  const workInBackground = !lockedDown;
  const statusDescription = workInBackground
    ? "On · One finishes tasks, drafts, and memory updates while you are away."
    : "Off · One works only while you have the app open.";

  if (accountSetup) {
    return (
      <SetupSwitch testId={testId} name="Work in the background" detail={statusDescription}
        on={workInBackground} onTurn={value => void toggleBackgroundWork(value)} />
    );
  }

  if (asSettingsRow) {
    return (
      <SettingsRow
        testId={testId}
        title="Work in the background"
        description={statusDescription}
        trailing={
          <Switch
            aria-label="Work in the background"
            checked={workInBackground}
            onCheckedChange={(checked) => void toggleBackgroundWork(checked)}
          />
        }
      />
    );
  }

  return (
    <div
      data-testid={testId}
      className="flex items-center justify-between gap-3 rounded-xl border border-[var(--app-border)] bg-black/[0.02] p-3 dark:bg-white/[0.03]"
    >
      <div className="min-w-0 space-y-0.5">
        <p className="text-xs font-semibold text-foreground">
          Work in the background
        </p>
        <p className="text-xs text-[var(--app-text-secondary)]">
          {statusDescription}
        </p>
      </div>
      <Switch
        aria-label="Work in the background"
        checked={workInBackground}
        onCheckedChange={(checked) => void toggleBackgroundWork(checked)}
      />
    </div>
  );
}
