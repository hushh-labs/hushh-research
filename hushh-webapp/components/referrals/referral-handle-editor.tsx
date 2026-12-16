"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { User } from "firebase/auth";
import { Input } from "@/components/ui/input";
import { Button } from "@/lib/morphy-ux/button";
import { useStaleResource } from "@/lib/cache/use-stale-resource";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { CacheService } from "@/lib/services/cache-service";
import { ReferralService } from "@/lib/services/referral-service";
import { apiErrorCode } from "@/lib/services/api-client";
import { getAuthSessionGeneration, isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";

export function useReferralHandleModel(user: User | null | undefined, ownerId: string | null) {
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const visit = useMemo(() => ({ live: false, ownerId, user, generation, authority: snapshotValidatedAuthSessionOwner() }), [ownerId, user, generation]);
  useLayoutEffect(() => { visit.live = true; return () => { visit.live = false; }; }, [visit]);
  const current = useCallback(() => visit.live && !!ownerId && !!visit.authority && visit.authority.userId === ownerId && isValidatedAuthSessionOwnerCurrent(visit.authority), [visit, ownerId]);
  const ready = !!user && !!ownerId && visit.authority?.userId === ownerId;
  const resource = useStaleResource<{ handle: string | null }>({
    requestScope: `${ownerId ?? "signed-out"}:${generation ?? "unverified"}`,
    cacheKey: `referral_handle_${ownerId ?? "signed-out"}`, enabled: ready, cacheTtlMs: 60_000,
    resourceLabel: "referral-handle", retainOnInvalidate: true, isRequestCurrent: current,
    getRequestVersion: () => CacheSyncService.referralHandleVersion(ownerId),
    load: async () => {
      if (!user || !current()) throw new Error("Sign in to edit your handle.");
      const idToken = await user.getIdToken();
      if (!current()) throw new Error("This handle request expired.");
      return ReferralService.getHandle({ idToken });
    },
  });
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  // Mutations publish synchronously to L1. Read that value in the same commit
  // as the draft update, while the resource's transition subscription settles.
  const cached = ready ? CacheService.getInstance().peek<{ handle: string | null }>(`referral_handle_${ownerId}`) : null;
  const savedHandle = ready ? (cached?.data ?? resource.data)?.handle ?? null : null;
  const value = ready ? draft ?? savedHandle ?? "" : "";
  const draftRef = useRef(value); draftRef.current = value;
  const revision = useRef(0);
  const pending = useRef<typeof visit | null>(null);
  useLayoutEffect(() => { setDraft(null); setBusy(false); setError(null); setEditing(false); revision.current += 1; }, [visit]);
  const change = (text: string, expectedRevision?: number) => {
    if (!current() || pending.current === visit || expectedRevision !== undefined && expectedRevision !== revision.current) return false;
    revision.current += 1; draftRef.current = text; setDraft(text); setError(null); return true;
  };
  const mutate = async (clear: boolean) => {
    if (!user || !ownerId || !current() || pending.current === visit) return false;
    const handle = draftRef.current.trim();
    if (!clear && !/^[A-Za-z0-9-]{3,24}$/.test(handle)) return false;
    pending.current = visit; setBusy(true); setError(null);
    try {
      const idToken = await user.getIdToken();
      if (!current()) return false;
      const result = clear ? await ReferralService.clearHandle({ idToken }) : await ReferralService.setHandle({ idToken, handle });
      CacheSyncService.onReferralHandleMutated(ownerId, current() ? result.handle : undefined);
      if (!current()) return false;
      revision.current += 1; draftRef.current = result.handle ?? ""; setDraft(result.handle ?? "");
      return true;
    } catch (cause) {
      if (current()) setError(apiErrorCode(cause) === "REFERRAL_HANDLE_TAKEN" ? "That handle is already taken." : "Could not save. Use 3-24 letters, numbers, or hyphens, then try again.");
      return false;
    } finally {
      if (pending.current === visit) { pending.current = null; if (current()) setBusy(false); }
    }
  };
  const close = useCallback(() => { if (pending.current !== visit) setEditing(false); return true; }, [visit]);
  return { value, busy, error, editing, ready, loading: resource.loading, handle: savedHandle,
    unavailable: !!resource.error && !resource.data, reload: () => resource.refresh({ force: true }),
    change, current, inputRevision: () => revision.current, mutationPending: () => pending.current === visit,
    canSave: ready && !busy && /^[A-Za-z0-9-]{3,24}$/.test(value.trim()), save: () => mutate(false), clear: () => mutate(true),
    begin: () => { if (current()) { change(savedHandle ?? ""); setEditing(true); } }, close };
}

export type ReferralHandleModel = ReturnType<typeof useReferralHandleModel>;

export function ReferralHandleEditor({ model }: { model: ReferralHandleModel }) {
  return <section aria-label="Leaderboard handle" aria-busy={model.loading || model.busy} className="space-y-3 py-4">
    <h3 className="ui-text-section-title">Your leaderboard handle</h3>
    <p className="text-sm text-muted-foreground">Your handle is public. Profile names follow your privacy settings.</p>
    {model.unavailable ? <Button data-voice-control-id="referral_handle_reload" onClick={() => void model.reload()}>Try loading your handle again</Button> : <>
      <Input data-voice-control-id="referral_handle_edit" aria-label="Leaderboard handle" value={model.value} onChange={event => model.change(event.target.value)} maxLength={24} placeholder="your-handle" disabled={!model.ready || model.busy || model.loading} />
      <div className="flex gap-2">
        <Button data-voice-control-id="referral_handle_save" disabled={!model.canSave || model.loading} onClick={() => void model.save()}>Save handle</Button>
        <Button data-voice-control-id="referral_handle_clear" variant="none" disabled={!model.ready || model.busy || model.loading || model.handle === null} onClick={() => void model.clear()}>Clear handle</Button>
      </div>
    </>}
    {model.error ? <p role="alert" className="text-sm text-destructive">{model.error}</p> : null}
  </section>;
}
