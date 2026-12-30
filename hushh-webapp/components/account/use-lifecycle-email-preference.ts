"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Capacitor } from "@capacitor/core";
import {
  getAuthSessionGeneration,
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
} from "@/lib/auth/session-owner";
import {
  nativePrivacyObservation,
  subscribeNativePrivacyObservation,
} from "@/lib/capacitor/session-privacy";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  detectLocalIanaTimeZone,
  LifecycleEmailPreferenceService,
  type LifecycleEmailPreference,
} from "@/lib/services/lifecycle-email-preference-service";
import { EmailVerificationRequired } from "@/lib/services/marketing-preference-service";

export interface LifecycleEmailDraft {
  actionRemindersEnabled: boolean;
  nudgesAndGuidesEnabled: boolean;
  quietHoursEnabled: boolean;
  timeZone: string | null;
}

type CachedLifecyclePreference = {
  generation: number;
  value: LifecycleEmailPreference;
};

type LifecyclePreferenceListener = (
  sourceScope: object,
  ownerId: string,
  sessionGeneration: number,
  value: LifecycleEmailPreference,
) => void;

const lifecyclePreferenceWarmCache = new Map<string, CachedLifecyclePreference>();
const lifecyclePreferenceListeners = new Set<LifecyclePreferenceListener>();

function publishLifecyclePreferenceUpdate(
  sourceScope: object,
  ownerId: string,
  sessionGeneration: number,
  value: LifecycleEmailPreference,
): void {
  for (const listener of lifecyclePreferenceListeners) {
    listener(sourceScope, ownerId, sessionGeneration, value);
  }
}

export function useLifecycleEmailPreference(userId: string | null) {
  const generation = getAuthSessionGeneration();
  const scope = useMemo(
    () => ({
      active: false,
      userId,
      generation,
      owner: snapshotValidatedAuthSessionOwner(),
      sequence: 0,
      action: 0,
      draftRevision: 0,
      saving: false,
      toast: undefined as ReturnType<typeof morphyToast.promise> | undefined,
    }),
    [userId, generation],
  );

  useLayoutEffect(() => {
    scope.active = true;
    const retireToast = () => {
      const toastId = scope.toast?.valueOf();
      if (typeof toastId === "string" || typeof toastId === "number") {
        morphyToast.dismiss(toastId);
      }
      scope.toast = undefined;
    };
    const unsubscribe = Capacitor.isNativePlatform()
      ? subscribeNativePrivacyObservation(retireToast)
      : () => undefined;
    const onPeerUpdate: LifecyclePreferenceListener = (
      sourceScope,
      ownerId,
      sessionGeneration,
      value,
    ) => {
      if (
        sourceScope === scope ||
        !userId ||
        ownerId !== userId ||
        sessionGeneration !== generation ||
        !scope.active ||
        !scope.owner ||
        scope.owner.userId !== userId ||
        scope.owner.generation !== generation ||
        !isValidatedAuthSessionOwnerCurrent(scope.owner) ||
        scope.saving
      ) {
        return;
      }
      scope.sequence++;
      scope.action++;
      setSnapshot({
        scope,
        value,
        actionRemindersDraft: value.actionRemindersEnabled,
        nudgesAndGuidesDraft: value.nudgesAndGuidesEnabled,
        quietHoursDraft: value.quietHoursEnabled,
        timeZoneDraft: value.timeZone,
        loading: false,
        busy: false,
        error: null,
        saved: false,
      });
    };
    lifecyclePreferenceListeners.add(onPeerUpdate);
    return () => {
      scope.active = false;
      scope.sequence++;
      scope.action++;
      lifecyclePreferenceListeners.delete(onPeerUpdate);
      retireToast();
      unsubscribe();
    };
  }, [scope, userId, generation]);

  const current = useCallback(
    () =>
      scope.active &&
      !!scope.owner &&
      scope.owner.userId === userId &&
      scope.owner.generation === generation &&
      isValidatedAuthSessionOwnerCurrent(scope.owner),
    [scope, userId, generation],
  );

  const canAct = () => {
    const privacy = nativePrivacyObservation().state;
    return (
      current() &&
      (!Capacitor.isNativePlatform() || (!!privacy && privacy.appIsActive && !privacy.shielded))
    );
  };

  type Snapshot = {
    scope: typeof scope;
    value: LifecycleEmailPreference | null;
    actionRemindersDraft: boolean;
    nudgesAndGuidesDraft: boolean;
    quietHoursDraft: boolean;
    timeZoneDraft: string | null;
    loading: boolean;
    busy: boolean;
    error: string | null;
    saved: boolean;
  };

  const empty = useCallback(
    (): Snapshot => {
      const entry = userId ? lifecyclePreferenceWarmCache.get(userId) ?? null : null;
      const cached = entry && entry.generation === generation ? entry.value : null;
      if (cached) {
        return {
          scope,
          value: cached,
          actionRemindersDraft: cached.actionRemindersEnabled,
          nudgesAndGuidesDraft: cached.nudgesAndGuidesEnabled,
          quietHoursDraft: cached.quietHoursEnabled,
          timeZoneDraft: cached.timeZone,
          loading: false,
          busy: false,
          error: null,
          saved: false,
        };
      }
      return {
        scope,
        value: null,
        actionRemindersDraft: false,
        nudgesAndGuidesDraft: false,
        quietHoursDraft: false,
        timeZoneDraft: null,
        loading: !!userId,
        busy: false,
        error: null,
        saved: false,
      };
    },
    [scope, userId, generation],
  );

  const [snapshot, setSnapshot] = useState<Snapshot>(empty);
  const visible = snapshot.scope === scope ? snapshot : empty();
  const action = scope.action;

  const refresh = useCallback(async () => {
    if (!current() || scope.saving) return;
    const attempt = ++scope.sequence;
    const startDraftRevision = scope.draftRevision;
    scope.action++;
    const isCurrent = () => current() && scope.sequence === attempt;
    const cachedEntry = userId ? lifecyclePreferenceWarmCache.get(userId) : undefined;
    if (!userId || !cachedEntry || cachedEntry.generation !== generation) {
      setSnapshot(empty());
    }
    try {
      const value = await LifecycleEmailPreferenceService.read(userId!, isCurrent);
      if (isCurrent()) {
        if (userId && generation !== null) {
          lifecyclePreferenceWarmCache.set(userId, { generation, value });
        }
        const preserveLocalDraft = scope.draftRevision !== startDraftRevision;
        setSnapshot((s) => {
          if (s.scope !== scope) {
            return {
              ...empty(),
              value,
              actionRemindersDraft: value.actionRemindersEnabled,
              nudgesAndGuidesDraft: value.nudgesAndGuidesEnabled,
              quietHoursDraft: value.quietHoursEnabled,
              timeZoneDraft: value.timeZone,
              loading: false,
            };
          }
          if (preserveLocalDraft) {
            return {
              ...s,
              value,
              loading: false,
              error: null,
            };
          }
          return {
            ...s,
            value,
            actionRemindersDraft: value.actionRemindersEnabled,
            nudgesAndGuidesDraft: value.nudgesAndGuidesEnabled,
            quietHoursDraft: value.quietHoursEnabled,
            timeZoneDraft: value.timeZone,
            loading: false,
            error: null,
          };
        });
      }
    } catch {
      if (isCurrent()) {
        setSnapshot((s) => {
          if (s.scope === scope && s.value && scope.draftRevision !== startDraftRevision) {
            return { ...s, loading: false };
          }
          return {
            ...empty(),
            loading: false,
            error: "Couldn't load reminder email preferences. Try again later.",
          };
        });
      }
    }
  }, [current, scope, empty, userId, generation]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const edit = (patch: Partial<LifecycleEmailDraft>) => {
    if (!canAct() || !visible.value) return;
    scope.draftRevision++;
    scope.action++;
    setSnapshot((s) => {
      if (s.scope !== scope) return s;
      const nextQuiet = patch.quietHoursEnabled ?? s.quietHoursDraft;
      let nextTz = patch.timeZone !== undefined ? patch.timeZone : s.timeZoneDraft;
      if (nextQuiet && !nextTz) {
        nextTz = detectLocalIanaTimeZone() ?? "America/Los_Angeles";
      }
      return {
        ...s,
        actionRemindersDraft: patch.actionRemindersEnabled ?? s.actionRemindersDraft,
        nudgesAndGuidesDraft: patch.nudgesAndGuidesEnabled ?? s.nudgesAndGuidesDraft,
        quietHoursDraft: nextQuiet,
        timeZoneDraft: nextTz,
        error: null,
        saved: false,
      };
    });
  };

  const save = async (
    draft?: LifecycleEmailDraft,
    options?: { silent?: boolean; keepAliveAfterUnmount?: boolean },
  ): Promise<boolean> => {
    if (!canAct() || action !== scope.action || !visible.value || visible.loading || scope.saving) {
      return false;
    }
    const nextDraft: LifecycleEmailDraft = draft ?? {
      actionRemindersEnabled: visible.actionRemindersDraft,
      nudgesAndGuidesEnabled: visible.nudgesAndGuidesDraft,
      quietHoursEnabled: visible.quietHoursDraft,
      timeZone: visible.quietHoursDraft ? visible.timeZoneDraft : visible.value.timeZone,
    };
    const attempt = scope.sequence;
    const savedOwner = scope.owner;
    const savedUserId = userId;
    const savedGeneration = generation;
    const keepAlive = options?.keepAliveAfterUnmount === true;
    const isCurrent = () => current() && scope.sequence === attempt;
    const isOwnerCurrent = () =>
      !!savedOwner &&
      savedOwner.userId === savedUserId &&
      savedOwner.generation === savedGeneration &&
      isValidatedAuthSessionOwnerCurrent(savedOwner);
    const native = Capacitor.isNativePlatform();
    const privacy = nativePrivacyObservation();
    const effectCurrent = () => {
      const observed = nativePrivacyObservation();
      const baseCurrent = keepAlive ? isOwnerCurrent() : isCurrent();
      return (
        baseCurrent &&
        (!native ||
          (observed.epoch === privacy.epoch &&
            observed.state?.generation === privacy.state?.generation &&
            !!observed.state?.appIsActive &&
            !observed.state.shielded))
      );
    };

    const saveDraftRevision = scope.draftRevision;
    scope.saving = true;
    scope.action++;
    setSnapshot((s) => ({ ...s, busy: true, error: null, saved: false }));
    try {
      const operation = LifecycleEmailPreferenceService.save(
        savedUserId!,
        effectCurrent,
        visible.value,
        nextDraft,
      );
      if (!options?.silent) {
        scope.toast = morphyToast.promise(operation, {
          isCurrent: effectCurrent,
          loading: "Saving reminder preferences",
          success: "Reminder preferences saved.",
          error: "Couldn't confirm reminder preferences. Review before trying again.",
        });
      }
      const value = await operation;
      const stillValid = keepAlive ? isOwnerCurrent() : isCurrent();
      if (stillValid) {
        if (savedUserId && savedGeneration !== null) {
          lifecyclePreferenceWarmCache.set(savedUserId, { generation: savedGeneration, value });
        }
        if (isCurrent()) {
          const editedDuringSave = scope.draftRevision !== saveDraftRevision;
          setSnapshot((s) =>
            editedDuringSave
              ? {
                  ...s,
                  value,
                  busy: false,
                  saved: false,
                }
              : {
                  ...s,
                  value,
                  actionRemindersDraft: value.actionRemindersEnabled,
                  nudgesAndGuidesDraft: value.nudgesAndGuidesEnabled,
                  quietHoursDraft: value.quietHoursEnabled,
                  timeZoneDraft: value.timeZone,
                  busy: false,
                  saved: true,
                },
          );
        }
        if (savedUserId && savedGeneration !== null) {
          publishLifecyclePreferenceUpdate(scope, savedUserId, savedGeneration, value);
        }
      }
      return stillValid;
    } catch (error) {
      if (isCurrent()) {
        const verificationRequired = error instanceof EmailVerificationRequired;
        const editedDuringSave = scope.draftRevision !== saveDraftRevision;
        // Revert switches to last verified state on failure when no newer local
        // draft superseded the failed save; never silently enroll.
        setSnapshot((s) => ({
          ...s,
          busy: false,
          ...(editedDuringSave
            ? {}
            : {
                actionRemindersDraft: s.value?.actionRemindersEnabled ?? false,
                nudgesAndGuidesDraft: s.value?.nudgesAndGuidesEnabled ?? false,
                quietHoursDraft: s.value?.quietHoursEnabled ?? false,
                timeZoneDraft: s.value?.timeZone ?? null,
              }),
          error: verificationRequired
            ? "Verify your account email before turning on reminder emails. You can still turn them off."
            : error instanceof Error && error.message
              ? error.message
              : "Reminder preferences were not confirmed. Retry before choosing again.",
        }));
      }
      return false;
    } finally {
      if (isCurrent()) scope.saving = false;
    }
  };

  const hasChanges =
    !!visible.value &&
    (visible.actionRemindersDraft !== visible.value.actionRemindersEnabled ||
      visible.nudgesAndGuidesDraft !== visible.value.nudgesAndGuidesEnabled ||
      visible.quietHoursDraft !== visible.value.quietHoursEnabled ||
      (visible.quietHoursDraft && visible.timeZoneDraft !== visible.value.timeZone));

  return {
    value: visible.value,
    loading: visible.loading,
    busy: visible.busy,
    error: visible.error,
    saved: visible.saved,
    actionRemindersDraft: visible.actionRemindersDraft,
    nudgesAndGuidesDraft: visible.nudgesAndGuidesDraft,
    quietHoursDraft: visible.quietHoursDraft,
    timeZoneDraft: visible.timeZoneDraft,
    hasChanges,
    edit,
    refresh,
    save,
  };
}
