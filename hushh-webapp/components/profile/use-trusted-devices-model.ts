"use client";

import { PUPPY_MODEL_COMMAND, puppyCatalogMessage } from "@/lib/agent/puppy-turn-copy";
import { puppyConnectCommand } from "@/lib/services/puppy-one-service";
import { deadlineSignal, whileNotAborted } from "@/lib/agent/puppy-abort";
import { isPuppyLiveOnBuild, supportsPuppyRelay } from "@/lib/one/owner-cloud";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useState } from "react";
import { AuthService } from "@/lib/services/auth-service";
import { PhoneRecoveryService } from "@/lib/services/phone-recovery-service";
import { applyDeviceRevocation, mergeRevocationReceipts, type RevocationReceipt } from "./trusted-device-revocation";
import { useDeviceRevocationProof } from "./use-device-revocation-proof";
import { Capacitor } from "@capacitor/core";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { useStaleResource } from "@/lib/cache/use-stale-resource";
import { nativePrivacyObservation } from "@/lib/capacitor/session-privacy";
import {
  defaultDesktopDeviceName,
  isDesktopDevicePlatform,
  UPDATE_AGENT_FIRST,
} from "@/lib/trusted-device/desktop-platform";
import { puppyAccessError } from "@/lib/trusted-device/puppy-access-error";
import { useVault } from "@/lib/vault/vault-context";
import { ApiService } from "@/lib/services/api-service";
import { CACHE_KEYS, CACHE_TTL, CacheService } from "@/lib/services/cache-service";
import { readCurrentBrowserSubjectId } from "@/lib/services/owner-pod-endpoint";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { DeviceSyncFields } from "@/lib/trusted-device/sync-display";

export interface TrustedDevice extends DeviceSyncFields {
  device_id: string;
  device_name: string;
  platform: string;
  status: "active" | "revoked";
}

const UNLINK_WARNING = "Stops new account access. Pod access and device sealing still need confirmation. Reconnecting requires approving this device again.";
export { UNLINK_WARNING };
let nextReadScope = 0;
export const PUPPY_SETUP = [
  `1. Install Puppy One on your Mac, Windows, or Linux computer. Start your local model server and run ${PUPPY_MODEL_COMMAND} to choose a model.`,
  `2. In Hermes, run ${puppyConnectCommand()}. Approve the link in your browser and keep the Puppy relay running on your computer.`,
  "3. Refresh devices. Turn on Enable Puppy for your computer, then tap Test model. Linking alone does not give One access to your model.",
].join("\n");

function createReadScope(ownerId: string | null, epoch: number, enabled: boolean, authGeneration: number | undefined,
  ..._credentials: unknown[]) {
  // Credentials invalidate the visit without retaining another copy.
  return { active: false, ownerId, epoch, enabled, authGeneration, request: ++nextReadScope, actionGeneration: 0,
    probe: null as ReturnType<typeof deadlineSignal> | null, pending: null as symbol | null, mutation: 0, readStarted: 0, readSucceeded: 0,
    attemptedOperations: new Set<string>(), deliveredPods: new Set<string>(), receipts: [] as RevocationReceipt[], auth: snapshotValidatedAuthSessionOwner() };
}

/** One cache and operation owner for web and native presentation. No credentials
 * or device identifiers enter the native action handles. */
export function useTrustedDevicesModel(ownerId: string | null, enabled: boolean, continuationId?: string) {
  const { vaultOwnerToken } = useVault();
  const visit = useId();
  const epoch = snapshotVaultSessionEpoch();
  const authGeneration = snapshotValidatedAuthSessionOwner()?.generation;
  const scope = useMemo(() => createReadScope(ownerId, epoch, enabled, authGeneration, vaultOwnerToken),
    [ownerId, epoch, enabled, vaultOwnerToken, authGeneration]);
  useLayoutEffect(() => { scope.active = true; return () => { scope.active = false; scope.probe?.cancel(); }; }, [scope]);
  const actionGeneration = scope.actionGeneration;
  const current = useCallback(() => enabled && scope.active && !!scope.auth && scope.auth.userId === ownerId &&
    scope.auth.generation === scope.authGeneration && isValidatedAuthSessionOwnerCurrent(scope.auth) &&
    scope.epoch === snapshotVaultSessionEpoch(), [enabled, scope, ownerId]);
  const canAct = () => {
    const privacy = nativePrivacyObservation().state;
    return current() && actionGeneration === scope.actionGeneration &&
      (!Capacitor.isNativePlatform() || !!privacy && privacy.appIsActive && !privacy.shielded);
  };
  const cacheKey = CACHE_KEYS.TRUSTED_DEVICES(ownerId || "anonymous");
  const emptyStatus = useCallback(() => ({ scope, confirmation: null as string | null, busy: false, error: "", uncertain: false,
    unlinked: [] as readonly string[], puppyAccess: {} as Record<string, boolean>, puppyReady: false,
    changingPuppy: null as string | null, puppyNotice: "", pendingPuppyWithdrawal: [] as string[], pendingPodRevocations: [] as string[],
    currentBrowserDeviceId: null as string | null, pruningWeb: false, pruneWebConfirmOpen: false, pruneNotice: "" }), [scope]);
  const [local, setLocal] = useState(emptyStatus);
  const status = local.scope === scope ? local : emptyStatus();
  const patch = useCallback((next: Partial<typeof local>) => {
    if (current()) setLocal(previous => ({ ...(previous.scope === scope ? previous : emptyStatus()), ...next }));
  }, [current, emptyStatus, scope]);
  const resource = useStaleResource<TrustedDevice[]>({
    cacheKey, enabled: !!ownerId && enabled, requestScope: `${visit}:${scope.request}`, resourceLabel: "trusted-devices",
    retainOnInvalidate: true,
    cacheTtlMs: CACHE_TTL.MEDIUM,
    load: async () => {
      if (!current()) throw new Error("Devices unavailable.");
      const read = ++scope.readStarted;
      try {
        const response = await ApiService.listTrustedDevices(current);
        const payload = await response.json();
        if (!current() || !response.ok || !Array.isArray(payload?.devices)) throw new Error("Devices unavailable.");
        scope.receipts = mergeRevocationReceipts(scope.receipts, payload.pending_revocations);
        scope.receipts = scope.receipts.filter(value => !["not_started", "expired", "stale"].includes(value.state));
        if (scope.receipts.some(receipt => receipt.state === "pending" || receipt.state === "action_required")) patch({ uncertain: true, error: "Unlinking is not confirmed. Refresh to check its status." });
        const pendingPodRevocations = scope.receipts.filter(value => value.state === "completed" && !!value.device_id &&
          (value.podBindingVersion ?? 0) > 0 && !scope.deliveredPods.has(value.device_id!)).map(value => value.device_id!);
        if (pendingPodRevocations.length) patch({ pendingPodRevocations });
        scope.readSucceeded = read;
        return payload.devices as TrustedDevice[];
      } catch { throw new Error("Devices unavailable."); }
    },
  });
  const devices = useMemo(() => enabled ? (resource.data ?? []).map(device => status.unlinked.includes(device.device_id)
    ? { ...device, status: "revoked" as const } : device) : [], [enabled, resource.data, status.unlinked]);
  const puppyDeviceIds = devices.filter(device => isDesktopDevicePlatform(device.platform) && device.status === "active").map(device => device.device_id).join(",");
  useEffect(() => {
    if (!current() || !ownerId) return;
    let cancelled = false;
    void readCurrentBrowserSubjectId(ownerId).then((subjectId) => {
      if (!cancelled && current()) patch({ currentBrowserDeviceId: subjectId });
    }).catch(() => {
      if (!cancelled && current()) patch({ currentBrowserDeviceId: null });
    });
    return () => { cancelled = true; };
  }, [current, ownerId, patch]);

  useEffect(() => {
    if (!current() || !vaultOwnerToken) return;
    let cancelled = false;
    void ApiService.getPersonalAgentStatus().then(value => {
      if (!cancelled && current()) patch({ puppyReady: isPuppyLiveOnBuild() && supportsPuppyRelay(value) && value.state === "active" });
    }).catch(() => { if (!cancelled && current()) patch({ puppyReady: false }); });
    const generation = scope.actionGeneration;
    void Promise.allSettled(puppyDeviceIds.split(",").filter(Boolean).map(async id =>
      [id, await ApiService.getPuppyAccess(id, vaultOwnerToken)] as const
    )).then(results => {
      if (cancelled || !current() || generation !== scope.actionGeneration) return;
      // A failed lookup leaves only that Mac unknown. Other grants remain revocable.
      patch({ puppyAccess: Object.fromEntries(results.flatMap(result =>
        result.status === "fulfilled" ? [result.value] : []
      )) });
    });
    return () => { cancelled = true; };
  }, [current, patch, vaultOwnerToken, puppyDeviceIds, scope]);
  const showPuppyAccess = (id: string) => status.puppyReady || status.puppyAccess[id] === true || status.pendingPuppyWithdrawal.includes(id);
  const testPuppyRelay = async (id: string) => {
    const target = devices.find(device => device.device_id === id && isDesktopDevicePlatform(device.platform) && device.status === "active");
    if (!canAct() || scope.pending || status.uncertain || !status.puppyReady || !vaultOwnerToken ||
        !status.puppyAccess[id] || !target) return;
    const deviceLabel = defaultDesktopDeviceName(target.platform);
    const request = Symbol();
    scope.pending = request;
    const deadline = deadlineSignal(90_000);
    scope.probe = deadline;
    patch({ changingPuppy: id, puppyNotice: `Connecting to ${deviceLabel} and testing its default model` });
    try {
      const result = await whileNotAborted(ApiService.testPuppyRelay(id, vaultOwnerToken, deadline.signal, canAct), deadline.signal);
      if (canAct()) patch({ puppyNotice: result === "ready" ? `${deviceLabel.charAt(0).toUpperCase()}${deviceLabel.slice(1)} answered the test. Open Puppy to chat.`
        : result === "no-model" ? puppyCatalogMessage("no-model", deviceLabel, false)
        : result === "busy" ? `${deviceLabel.charAt(0).toUpperCase()}${deviceLabel.slice(1)} is busy. Try again when it finishes.`
        : "No response from the local model. Check Hermes and try again." });
    } catch (error) {
      if (canAct()) patch({ puppyNotice: error instanceof Error && error.message === "LOCAL_MODEL_OVERLOADED"
        ? `${deviceLabel.charAt(0).toUpperCase()}${deviceLabel.slice(1)} is busy. Try again when it finishes.`
        : error instanceof Error && error.message === "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM" ? UPDATE_AGENT_FIRST
        : `Couldn’t reach Puppy. Check that ${deviceLabel} is awake, Hermes is running and a local model is selected.` });
    } finally {
      deadline.clear();
      scope.probe = null;
      if (scope.pending === request) scope.pending = null;
      patch({ changingPuppy: null });
    }
  };
  const changePuppyAccess = async (id: string) => {
    const target = devices.find(device => device.device_id === id && device.status === "active" && isDesktopDevicePlatform(device.platform));
    if (!canAct() || scope.pending || status.uncertain || !showPuppyAccess(id) || !vaultOwnerToken || !ownerId ||
        status.puppyAccess[id] === undefined || !target) return;
    const deviceLabel = defaultDesktopDeviceName(target.platform);
    const enabled = status.pendingPuppyWithdrawal.includes(id) ? false : !status.puppyAccess[id];
    if (enabled && !status.puppyReady) return;
    const request = Symbol(); scope.pending = request; scope.actionGeneration += 1;
    const admittedGeneration = scope.actionGeneration;
    const admittedCurrent = () => {
      const privacy = nativePrivacyObservation().state;
      return current() && scope.actionGeneration === admittedGeneration &&
        (!Capacitor.isNativePlatform() || !!privacy && privacy.appIsActive && !privacy.shielded);
    };
    patch({ changingPuppy: id, puppyNotice: "" });
    try {
      const outcome = await ApiService.setPuppyAccess(id, enabled, vaultOwnerToken, admittedCurrent, ownerId);
      if (!admittedCurrent()) return;
      patch({ puppyAccess: { ...status.puppyAccess, [id]: outcome.enabled },
        pendingPuppyWithdrawal: outcome.revocationPending ? [...new Set([...status.pendingPuppyWithdrawal, id])] : status.pendingPuppyWithdrawal.filter(value => value !== id),
        puppyNotice: outcome.revocationPending ? "New Puppy access is disabled. Retry withdrawal when your pod reconnects." : outcome.enabled ? `Access approved. Test the local model on ${deviceLabel}.` : "Puppy is disabled." });
    } catch (error) { if (current()) patch({ puppyNotice: puppyAccessError(error, enabled) }); }
    finally { if (scope.pending === request) scope.pending = null; patch({ changingPuppy: null }); }
  };
  const confirmation = devices.find(device => device.device_id === status.confirmation) ?? null;
  const refreshAfterCurrentReads = async () => {
    // Forced refresh may join a GET that started before an unlink. Drain that
    // read, then obtain one new successful read before accepting its verdict.
    const barrier = scope.readStarted;
    CacheService.getInstance().invalidate(cacheKey);
    let result = await resource.refresh({ force: true });
    if (current() && result !== null && scope.readSucceeded <= barrier) {
      CacheService.getInstance().invalidate(cacheKey);
      result = await resource.refresh({ force: true });
    }
    return current() && scope.readSucceeded > barrier ? result : null;
  };
  const proof = useDeviceRevocationProof(status.confirmation, current, continuationId);
  const refresh = async () => {
    if (!canAct() || scope.pending) return;
    const mutation = scope.mutation;
    // Drop a possibly stale server verdict before reconciliation. The resource
    // retains its visible rows, but a failed refresh must not clear uncertainty.
    const result = await refreshAfterCurrentReads();
    if (!current() || scope.mutation !== mutation || result === null) return;
    const user = AuthService.getCurrentUser();
    if (!user) return;
    for (const receipt of scope.receipts) {
      const value = await PhoneRecoveryService.revocationStatus(user, receipt.operation_id, current).catch(() => null);
      if (!current()) return;
      if (value && ["not_started", "expired", "stale"].includes(value.state)) {
        scope.receipts = scope.receipts.filter(item => item.operation_id !== value.operation_id);
        if (proof.ownsOperation(value.operation_id)) { void proof.clear(); patch({ confirmation: null }); }
        continue;
      }
      if (value?.state === "prepared") {
        if (status.uncertain) { patch({error: "Verification is unfinished. Cancel this check before starting again."}); return; }
        continue;
      }
      if (!value || value.state !== "completed" || value.success !== true || !value.device_id) {
        patch({ uncertain: true, error: "Unlinking is not confirmed. Refresh to check its status." }); return;
      }
      await applyDeviceRevocation(value.device_id, ownerId!, current, patch, status.unlinked,
        status.pendingPodRevocations, refreshAfterCurrentReads, undefined, value, pending => { if (!pending) scope.deliveredPods.add(value.device_id!); });
    }
    if (current()) patch({ error: "", uncertain: false });
  };
  const cancel = async () => {
    if (!canAct() || scope.pending) return;
    const request = Symbol(); scope.pending = request; scope.actionGeneration += 1; patch({busy: true});
    try {
      const cancelled = await proof.clear();
      const unfinished = scope.receipts.find(value => value.state === "prepared" && scope.attemptedOperations.has(value.operation_id));
      const user = AuthService.getCurrentUser();
      const result = cancelled ?? (unfinished && user ? await PhoneRecoveryService.cancelRevocation(user, unfinished.operation_id, current).catch(() => null) : null);
      if (!current()) return;
      const ended = result && ["not_started", "expired", "stale"].includes(result.state);
      if (ended) scope.receipts = scope.receipts.filter(value => value.operation_id !== result.operation_id);
      patch({confirmation: null, ...(ended ? {uncertain: false, error: ""} : {})});
    } finally { if (scope.pending === request) scope.pending = null; patch({busy: false}); }
  };
  const choose = (id: string) => {
    if (!canAct() || scope.pending || status.uncertain ||
        !devices.some(device => device.device_id === id && (device.status === "active" || status.pendingPodRevocations.includes(id)))) return;
    scope.actionGeneration += 1;
    patch({ confirmation: id, error: "" });
  };
  const confirm = async () => {
    if (!canAct() || scope.pending || status.uncertain || !confirmation || (confirmation.status !== "active" && !status.pendingPodRevocations.includes(confirmation.device_id))) return;
    const request = Symbol(); scope.pending = request; scope.mutation += 1; scope.actionGeneration += 1;
    patch({ busy: true, error: "" });
    try {
      const admittedGeneration = scope.actionGeneration;
      const admittedCurrent = () => current() && scope.actionGeneration === admittedGeneration &&
        (!Capacitor.isNativePlatform() || !!nativePrivacyObservation().state?.appIsActive && !nativePrivacyObservation().state?.shielded);
      const freshProof = await proof.proof();
      if (!freshProof || !admittedCurrent()) return;
      scope.attemptedOperations.add(freshProof.operation_id);
      scope.receipts.push({ operation_id: freshProof.operation_id, device_id: confirmation.device_id, state: "pending" });
      await applyDeviceRevocation(confirmation.device_id, ownerId!, admittedCurrent, patch, status.unlinked,
        status.pendingPodRevocations, () => {
          scope.receipts = scope.receipts.map(item => item.operation_id === freshProof.operation_id ? { ...item, state: "completed" } : item);
          return refreshAfterCurrentReads();
        }, freshProof, undefined, pending => { if (!pending) scope.deliveredPods.add(confirmation.device_id); });

    } finally {
      if (scope.pending === request) scope.pending = null;
      patch({ busy: false });
    }
  };
  const openPruneWebConfirm = () => {
    if (!canAct() || scope.pending || status.uncertain || status.pruningWeb) return;
    patch({ pruneWebConfirmOpen: true, pruneNotice: "", error: "" });
  };
  const closePruneWebConfirm = () => {
    if (status.pruningWeb) return;
    patch({ pruneWebConfirmOpen: false });
  };
  const confirmPruneWebBrowsers = async () => {
    if (!canAct() || scope.pending || status.uncertain || status.pruningWeb) return;
    const request = Symbol();
    scope.pending = request;
    scope.mutation += 1;
    scope.actionGeneration += 1;
    patch({ pruningWeb: true, error: "", pruneNotice: "" });
    try {
      const admittedGeneration = scope.actionGeneration;
      const admittedCurrent = () => current() && scope.actionGeneration === admittedGeneration &&
        (!Capacitor.isNativePlatform() || !!nativePrivacyObservation().state?.appIsActive && !nativePrivacyObservation().state?.shielded);
      const response = await ApiService.pruneWebTrustedDevices(
        status.currentBrowserDeviceId,
        admittedCurrent,
      );
      if (!admittedCurrent()) return;
      if (!response.ok) {
        patch({ error: "Could not sign out other browsers right now.", pruneWebConfirmOpen: false });
        return;
      }
      const payload = await response.json().catch(() => ({}));
      const revokedCount = Number(payload?.revoked_count ?? 0);
      await refreshAfterCurrentReads();
      if (!admittedCurrent()) return;
      patch({
        pruneWebConfirmOpen: false,
        pruneNotice:
          revokedCount > 0
            ? `Signed out ${revokedCount} ${revokedCount === 1 ? "browser" : "browsers"}.`
            : "No other active browsers to sign out.",
      });
    } catch {
      if (current()) {
        patch({ error: "Could not sign out other browsers right now.", pruneWebConfirmOpen: false });
      }
    } finally {
      if (scope.pending === request) scope.pending = null;
      patch({ pruningWeb: false });
    }
  };
  return { testPuppyRelay, showPuppyAccess, puppyAccess: status.puppyAccess, puppyReady: status.puppyReady, changingPuppy: status.changingPuppy, puppyNotice: status.puppyNotice,
    pendingPuppyWithdrawal: status.pendingPuppyWithdrawal, pendingPodRevocations: status.pendingPodRevocations, changePuppyAccess, devices, confirmation, busy: status.busy, uncertain: status.uncertain,
    currentBrowserDeviceId: status.currentBrowserDeviceId, pruningWeb: status.pruningWeb, pruneWebConfirmOpen: status.pruneWebConfirmOpen, pruneNotice: status.pruneNotice,
    openPruneWebConfirm, closePruneWebConfirm, confirmPruneWebBrowsers,
    cancellableVerification: status.uncertain && scope.receipts.some(value => value.state === "prepared" && scope.attemptedOperations.has(value.operation_id)),
    verificationUnfinished: scope.receipts.some(receipt => receipt.state === "prepared"),
    revocationConfirmed: status.unlinked.length > 0 && !status.uncertain && status.pendingPodRevocations.length === 0,
    proof, loading: resource.loading && resource.data === null, refreshing: resource.refreshing,
    error: status.error || resource.error || "", refresh, cancel, choose, confirm };
}

export type TrustedDevicesModel = ReturnType<typeof useTrustedDevicesModel>;
