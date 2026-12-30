"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { getAuthSessionGeneration, isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { nativePrivacyObservation, subscribeNativePrivacyObservation } from "@/lib/capacitor/session-privacy";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { EmailVerificationRequired, MarketingPreferenceService, type EmailFrequency, type MarketingPreference } from "@/lib/services/marketing-preference-service";

type MarketingPreferenceListener = (
  sourceScope: object,
  ownerId: string,
  sessionGeneration: number,
  value: MarketingPreference,
) => void;

const marketingPreferenceListeners = new Set<MarketingPreferenceListener>();

function publishMarketingPreferenceUpdate(
  sourceScope: object,
  ownerId: string,
  sessionGeneration: number,
  value: MarketingPreference,
): void {
  for (const listener of marketingPreferenceListeners) {
    listener(sourceScope, ownerId, sessionGeneration, value);
  }
}

export function useMarketingPreference(userId: string | null, surface: "setup" | "account") {
  const generation = getAuthSessionGeneration();
  const scope = useMemo(() => ({ active: false, userId, generation, owner: snapshotValidatedAuthSessionOwner(),
    sequence: 0, action: 0, draftRevision: 0,
    fieldRevision: { enabled: 0, frequency: 0 },
    syncedRevision: { enabled: 0, frequency: 0 },
    saving: false, toast: undefined as ReturnType<typeof morphyToast.promise> | undefined }), [userId, generation]);
  useLayoutEffect(() => {
    scope.active = true;
    const retireToast = () => {
      const toastId = scope.toast?.valueOf();
      if (typeof toastId === "string" || typeof toastId === "number") morphyToast.dismiss(toastId);
      scope.toast = undefined;
    };
    const unsubscribe = Capacitor.isNativePlatform() ? subscribeNativePrivacyObservation(retireToast) : () => undefined;
    const onPeerUpdate: MarketingPreferenceListener = (sourceScope, ownerId, sessionGeneration, value) => {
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
        enabledDraft: value.enabled,
        frequencyDraft: value.frequency,
        loading: false,
        busy: false,
        error: null,
        saved: false,
      });
    };
    marketingPreferenceListeners.add(onPeerUpdate);
    return () => {
      scope.active = false;
      scope.sequence++;
      scope.action++;
      marketingPreferenceListeners.delete(onPeerUpdate);
      retireToast();
      unsubscribe();
    };
  }, [scope, userId, generation]);
  const current = useCallback(() => scope.active && !!scope.owner && scope.owner.userId === userId &&
    scope.owner.generation === generation && isValidatedAuthSessionOwnerCurrent(scope.owner), [scope, userId, generation]);
  const canAct = () => {
    const privacy = nativePrivacyObservation().state;
    return current() && (!Capacitor.isNativePlatform() || !!privacy && privacy.appIsActive && !privacy.shielded);
  };
  type Snapshot = { scope: typeof scope; value: MarketingPreference | null; enabledDraft: boolean;
    frequencyDraft: EmailFrequency; loading: boolean; busy: boolean; error: string | null; saved: boolean };
  const empty = useCallback((): Snapshot => ({ scope, value: null, enabledDraft: false,
    frequencyDraft: "weekly", loading: !!userId, busy: false, error: null, saved: false }), [scope, userId]);
  const [snapshot, setSnapshot] = useState<Snapshot>(empty);
  const visible = snapshot.scope === scope ? snapshot : empty();
  const action = scope.action;
  const refresh = useCallback(async () => {
    if (!current() || scope.saving) return;
    const attempt = ++scope.sequence;
    scope.action++;
    const isCurrent = () => current() && scope.sequence === attempt;
    setSnapshot(empty());
    try {
      const value = await MarketingPreferenceService.read(userId!, isCurrent);
      if (isCurrent()) {
        setSnapshot((s) => {
          if (s.scope !== scope) {
            return { ...empty(), value, enabledDraft: value.enabled, frequencyDraft: value.frequency, loading: false };
          }
          if (s.value && value.revision < s.value.revision) {
            return { ...s, loading: false };
          }
          const keepEnabled = scope.fieldRevision.enabled > scope.syncedRevision.enabled;
          const keepFrequency = scope.fieldRevision.frequency > scope.syncedRevision.frequency;
          return {
            ...s,
            value,
            enabledDraft: keepEnabled ? s.enabledDraft : value.enabled,
            frequencyDraft: keepFrequency ? s.frequencyDraft : value.frequency,
            loading: false,
            error: null,
          };
        });
      }
    } catch {
      if (isCurrent()) setSnapshot({ ...empty(), loading: false, error: "Couldn’t load email preferences. Try again later." });
    }
  }, [current, scope, empty, userId]);
  useEffect(() => { void refresh(); }, [refresh]);
  const save = async (enabled: boolean, frequency: EmailFrequency): Promise<boolean> => {
    if (!canAct() || action !== scope.action || !visible.value || visible.loading || scope.saving) return false;
    // Invalidate any earlier in-flight GET so stale reads never overwrite this write.
    const attempt = ++scope.sequence;
    const saveDraftRevision = scope.draftRevision;
    const isCurrent = () => current() && scope.sequence === attempt;
    const native = Capacitor.isNativePlatform(), privacy = nativePrivacyObservation();
    const effectCurrent = () => {
      const observed = nativePrivacyObservation();
      return isCurrent() && (!native || observed.epoch === privacy.epoch &&
        observed.state?.generation === privacy.state?.generation && !!observed.state?.appIsActive && !observed.state.shielded);
    };
    scope.saving = true;
    scope.action++;
    setSnapshot((s) => ({ ...s, busy: true, error: null, saved: false }));
    try {
      const operation = MarketingPreferenceService.save(userId!, effectCurrent, visible.value, enabled, frequency, surface);
      scope.toast = morphyToast.promise(operation, { isCurrent: effectCurrent, loading: "Saving email preference", success: "Email preference saved.",
        error: "Couldn’t confirm the email preference. Review the form before trying again." });
      const value = await operation;
      if (isCurrent()) {
        const keepEnabled = scope.fieldRevision.enabled > saveDraftRevision;
        const keepFrequency = scope.fieldRevision.frequency > saveDraftRevision;
        if (!keepEnabled) scope.syncedRevision.enabled = saveDraftRevision;
        if (!keepFrequency) scope.syncedRevision.frequency = saveDraftRevision;
        const editedDuringSave = keepEnabled || keepFrequency;
        setSnapshot((s) => {
          if (s.value && value.revision < s.value.revision) return { ...s, busy: false };
          return {
            ...s,
            value,
            enabledDraft: keepEnabled ? s.enabledDraft : value.enabled,
            frequencyDraft: keepFrequency ? s.frequencyDraft : value.frequency,
            busy: false,
            saved: !editedDuringSave,
          };
        });
        if (userId && generation !== null) publishMarketingPreferenceUpdate(scope, userId, generation, value);
      }
      return true;
    } catch (error) {
      if (isCurrent()) {
        const verificationRequired = error instanceof EmailVerificationRequired;
        setSnapshot((s) => ({ ...s, busy: false, value: verificationRequired ? s.value : null,
          error: verificationRequired ? "Verify your account email before subscribing. You can still save an opt-out." :
            "Email preference was not confirmed. Refresh before choosing again." }));
      }
      return false;
    } finally {
      if (isCurrent()) scope.saving = false;
    }
  };
  const showFrequency = surface === "setup" || visible.enabledDraft;
  const frequencyToSave = showFrequency ? visible.frequencyDraft : visible.value?.frequency ?? visible.frequencyDraft;
  const hasChanges = !!visible.value && (
    visible.enabledDraft !== visible.value.enabled || frequencyToSave !== visible.value.frequency
  );
  return { value: visible.value, loading: visible.loading, enabledDraft: visible.enabledDraft,
    frequencyDraft: visible.frequencyDraft,
    showFrequency, frequencyToSave, hasChanges,
    edit: (enabled: boolean, frequency: EmailFrequency) => {
      if (!canAct() || !visible.value) return;
      const rev = ++scope.draftRevision;
      if (enabled !== visible.enabledDraft) scope.fieldRevision.enabled = rev;
      if (frequency !== visible.frequencyDraft) scope.fieldRevision.frequency = rev;
      scope.action++;
      setSnapshot((s) => s.scope === scope ? { ...s, enabledDraft: enabled, frequencyDraft: frequency, saved: false } : s);
    },
    busy: visible.busy, error: visible.error, saved: visible.saved, refresh, save };
}
