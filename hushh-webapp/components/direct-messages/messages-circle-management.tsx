"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { TaskDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@hushh/morphy/ui/button";
import { ArrowLeft } from "@/components/icons";
import {
  CircleDetailFlow, CreateCircleFlowBody, useCreateCircleFlow,
} from "@/components/one-location/redesign/circles/named-circle-flows";
import { createConnectCircleActions, loadCircleDraftConnections } from "@/components/connect/circles/connect-circle-actions";
import { useAuth } from "@/hooks/use-auth";
import {
  getAuthSessionGeneration, isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration,
  type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";
import { useBackLayer, unwindBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { buildConsentCenterHref } from "@/lib/consent/consent-sheet-route";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { ConnectionsService } from "@/lib/services/connections-service";
import { OneLocationService } from "@/lib/one-location/service";
import type { OneLocationCircleSummary } from "@/lib/one-location/types";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { MessagesCircleDescription } from "./messages-circle-description";

export type MessagesCircleManagementScope = Readonly<{ ownerId: string; token: string; vaultKey: string }>;
type Props = {
  scope: MessagesCircleManagementScope;
  circle?: OneLocationCircleSummary;
  onClose: () => void;
  onCreated: (circleId: string, isCurrent: () => boolean) => Promise<boolean>;
  onRetired: (circleId: string) => void;
};

const NESTED_PORTAL_SELECTOR = [
  "[data-slot='sheet-content']",
  "[data-slot='sheet-overlay']",
  "[data-slot='alert-dialog-content']",
  "[data-slot='alert-dialog-overlay']",
  "[data-slot='dropdown-menu-content']",
  "[data-slot='popover-content']",
  "[data-sonner-toast]",
].join(", ");

function isInsideNestedPortal(target: EventTarget | null): boolean {
  if (typeof Element !== "undefined" && target instanceof Element && target.closest(NESTED_PORTAL_SELECTOR)) {
    return true;
  }
  if (typeof document !== "undefined") {
    return Boolean(
      document.querySelector(
        "[data-slot='sheet-content'][data-state='open'], [data-slot='alert-dialog-content'][data-state='open']",
      ),
    );
  }
  return false;
}

/** Only the admitted Messages owner may open or continue a management attempt. */
export function MessagesCircleManagement(props: Props) {
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const vaultEpoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const session = useMemo(() => ({ scope: props.scope, generation, vaultEpoch }), [props.scope, generation, vaultEpoch]);
  const activeSession = useRef<typeof session | null>(session);
  const [view, setView] = useState(() => ({ session, epoch: 0 }));
  useLayoutEffect(() => {
    activeSession.current = session;
    return () => { if (activeSession.current === session) activeSession.current = null; };
  }, [session]);
  if (view.session !== session) { setView({ session, epoch: view.epoch + 1 }); return null; }
  const principal = snapshotValidatedAuthSessionOwner();
  if (!principal || principal.userId !== props.scope.ownerId || principal.generation !== generation) return null;
  return <ManagementSession key={view.epoch} {...props} principal={principal}
    isScopeCurrent={() => activeSession.current === session} />;
}

function ManagementSession({ scope, circle, principal, isScopeCurrent, ...callbacks }: Props & { principal: AuthSessionOwnerSnapshot; isScopeCurrent: () => boolean }) {
  const { user } = useAuth();
  const userRef = useRef(user); userRef.current = user;
  const router = useRouter();
  const query = useSearchParams();
  const alive = useRef(true);
  const openingVaultEpoch = useRef(snapshotVaultSessionEpoch());
  const capturedPrincipal = useRef(principal);
  const capturedScopeCheck = useRef(isScopeCurrent);
  const callbackRef = useRef(callbacks); callbackRef.current = callbacks;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = useCallback(() => alive.current && capturedScopeCheck.current() &&
    snapshotVaultSessionEpoch() === openingVaultEpoch.current &&
    isValidatedAuthSessionOwnerCurrent(capturedPrincipal.current), []);
  const requireCurrent = useCallback(() => {
    if (!current()) throw new DOMException("Circle management session retired.", "AbortError");
  }, [current]);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [reload, setReload] = useState(0);
  const [completionError, setCompletionError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const completing = useRef(false);
  const circleId = circle?.id ?? null;
  const read = useCallback(async <T,>(operation: () => Promise<T>) => {
    requireCurrent();
    const result = await operation();
    requireCurrent();
    return result;
  }, [requireCurrent]);
  const mutate = useCallback(async <T,>(operation: () => Promise<T>) => {
    requireCurrent();
    if (pending.current) throw new Error("Wait for the current change to finish.");
    pending.current = true; setBusy(true);
    try { return await read(operation); }
    finally { if (current()) { pending.current = false; setBusy(false); } }
  }, [current, read, requireCurrent]);
  const announce = useCallback((notificationType: string, circleId: string) => {
    requireCurrent();
    CacheSyncService.onOneLocationStateMutated(scope.ownerId, ["circles"], { notificationType, circleId });
  }, [requireCurrent, scope]);
  const actions = useMemo(() => createConnectCircleActions({ vaultOwnerToken: scope.token }), [scope]);

  // The existing service owns permissions. These adapters bind its reads and
  // mutations to this Messages visit; they do not recreate Circle authority.
  const ports = useMemo(() => ({
    load: (id: string) => read(() => actions.loadCircle(id)),
    overview: (id: string) => read(() => actions.loadCircleOverview(id)),
    members: (id: string, options: { page: number; limit: number; query?: string }) =>
      read(() => actions.loadCircleMembersPage(id, options)),
    eligible: (id: string) => read(() => actions.loadEligibleConnections(id)),
    eligiblePage: (id: string, options: { page: number; limit: number; query?: string }) =>
      read(() => actions.loadEligibleConnectionsPage(id, options)),
    create: async (name: string, kind: Parameters<typeof actions.createCircle>[1], existingId?: string, customTypeLabel?: string) => {
      const result = await mutate(() => existingId
        ? OneLocationService.updateNamedCircle({ vaultOwnerToken: scope.token, circleId: existingId, name, kind, ...(customTypeLabel ? { customTypeLabel } : {}) })
        : OneLocationService.createNamedCircle({ vaultOwnerToken: scope.token, name, kind, ...(customTypeLabel ? { customTypeLabel } : {}) }));
      announce(existingId ? "location_circle_renamed" : "location_circle_created", result.id);
      return result;
    },
    rename: async (id: string, name: string) => {
      const result = await mutate(() => OneLocationService.updateNamedCircle({ vaultOwnerToken: scope.token, circleId: id, name }));
      announce("location_circle_renamed", id);
      return result;
    },
    describe: async (id: string, description: string | null) => {
      const result = await mutate(() => OneLocationService.updateNamedCircle({
        vaultOwnerToken: scope.token, circleId: id, description,
      }));
      if (result.id !== id || (result.description ?? null) !== description)
        throw new Error("The description was not saved. Refresh and try again.");
      announce("location_circle_updated", id);
      return result;
    },
    invite: async (id: string, userIds: string[]) => {
      const { added } = await mutate(() => OneLocationService.addNamedCircleMembers({ vaultOwnerToken: scope.token, circleId: id, inviteeUserIds: userIds }));
      if (added.length) announce("location_circle_member_added", id);
      return added;
    },
    remove: async (id: string, memberUserId: string) => {
      await mutate(async () => { await OneLocationService.removeNamedCircleMember({ vaultOwnerToken: scope.token, circleId: id, memberUserId }); });
      announce("location_circle_member_removed", id);
    },
    setMemberRole: async (id: string, memberUserId: string, role: "admin" | "member") => {
      await mutate(async () => {
        await OneLocationService.setNamedCircleMemberRole({
          vaultOwnerToken: scope.token,
          circleId: id,
          memberUserId,
          role,
        });
      });
    },
    cancelInvite: async (inviteId: string) => {
      await mutate(async () => { await OneLocationService.cancelNamedCircleMemberInvite({ vaultOwnerToken: scope.token, inviteId }); });
      if (circleId) announce("location_circle_member_invite_cancelled", circleId);
    },
    generateCode: (id: string, rotate?: boolean) =>
      (rotate ? mutate : read)(() =>
        OneLocationService.createNamedCircleInviteCode({
          vaultOwnerToken: scope.token,
          circleId: id,
          rotate,
        }),
      ),
    copyCode: (code: string) => read(() => actions.copyCode(code)),
    shareCode: (...args: Parameters<typeof actions.shareCode>) => read(() => actions.shareCode(...args)),
    leave: async (id: string) => {
      await mutate(async () => { await OneLocationService.leaveNamedCircle({ vaultOwnerToken: scope.token, circleId: id }); });
      announce("location_circle_member_removed", id);
      callbackRef.current.onRetired(id);
    },
    delete: async (id: string) => {
      await mutate(async () => { await OneLocationService.deleteNamedCircle({ vaultOwnerToken: scope.token, circleId: id }); });
      announce("location_circle_deleted", id);
      callbackRef.current.onRetired(id);
    },
    connect: async (_circleId: string, addresseeUserId: string) => {
      const actor = userRef.current;
      if (!actor) throw new Error("Sign in again to connect with this person.");
      const result = await mutate(async () => {
        const idToken = await actor.getIdToken();
        requireCurrent();
        return ConnectionsService.sendRequest({ idToken, addresseeUserId, requestedScopeHandles: [], offeredScopeHandles: [] });
      });
      if (result.status !== "pending") throw new Error("This connection changed. Refresh the members and try again.");
      CacheSyncService.onConnectionCapabilityMutated(scope.ownerId);
      setReload(value => value + 1);
      if (result.requesterUserId !== scope.ownerId) router.push(buildConsentCenterHref("pending", { requestId: result.id }));
    },
    shareLocation: (id: string) => {
      requireCurrent();
      router.push(ROUTES.ONE_LOCATION + "?action=circle-detail&circleId=" + encodeURIComponent(id) + "&view=people");
    },
  }), [actions, announce, circleId, mutate, read, requireCurrent, router, scope]);

  const complete = useCallback(async (id: string) => {
    if (!current() || completing.current) return;
    completing.current = true;
    setFinishing(true); setCompletionError(null);
    try {
      if (!await callbackRef.current.onCreated(id, current) && current())
        setCompletionError("Your circle was saved. Try opening it again.");
    } catch {
      if (current()) setCompletionError("Your circle was saved. Try opening it again.");
    } finally { if (current()) { completing.current = false; setFinishing(false); } }
  }, [current]);
  const finishCreation = useCallback((id: string) => { void complete(id); }, [complete]);
  const creation = useCreateCircleFlow({
    active: !circle, resetKey: scope, busy: busy || finishing, pathname: ROUTES.ONE_MESSAGES, backLayerQuery: {},
    showCircleType: true,
    onLoadDraftPeople: options => loadCircleDraftConnections(scope.ownerId, options, current),
    onLoadPeople: ports.eligiblePage, onSubmit: ports.create,
    onAddPeople: ports.invite, onComplete: finishCreation,
  });
  const close = () => {
    if (pending.current || creation.mutationPending()) return;
    callbackRef.current.onClose();
  };
  useBackLayer(ROUTES.ONE_MESSAGES, circle || creation.step === "details" ? 2 : 0, () => {
    close();
    return true;
  });

  return <Dialog modal open onOpenChange={open => { if (!open) close(); }}>
    <TaskDialogContent size={circle ? "detail" : "form"} data-one-type-scale="16-14-12" data-messages-type-scale showCloseButton={!circle && !busy && !creation.mutationPending()}
      className="!overflow-y-auto"
      // Keep this dialog and its scrim below the sheets opened by CircleDetailFlow.
      overlayStyle={circle ? { zIndex: "calc(var(--z-sheet-overlay) - 2)" } : undefined}
      style={circle ? { zIndex: "calc(var(--z-sheet-overlay) - 1)" } : undefined}
      onEscapeKeyDown={event => {
        if (isInsideNestedPortal(event.target)) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        unwindBackLayer(ROUTES.ONE_MESSAGES, new URLSearchParams(query.toString()));
      }} onInteractOutside={event => {
        if (pending.current || creation.mutationPending() || isInsideNestedPortal(event.target)) {
          event.preventDefault();
        }
      }}>
      <DialogHeader className={circle ? "sr-only" : "pr-12"}>
        <DialogTitle>{circle ? "Circle members" : "Create circle"}</DialogTitle>
        <DialogDescription className="sr-only">{circle ? "Manage members without leaving this conversation." : "Create a circle and choose its members."}</DialogDescription>
      </DialogHeader>
      <div className={circle ? "flex flex-col gap-3 px-5 py-4 sm:px-6 sm:py-5" : "flex flex-col gap-3 px-5 pb-5 sm:px-6 sm:pb-6"}>
      {circle ? <Button type="button" variant="plain" className="min-h-11 w-fit gap-1.5" disabled={busy} onClick={close}>
        <ArrowLeft className="size-4" aria-hidden="true" /> Back to chat
      </Button> : null}
      {circle ? <CircleDetailFlow circleId={circle.id} initialCircleSummary={circle} sessionScope={scope}
        renderDescription={(loaded, onSaved) => <MessagesCircleDescription key={loaded.id}
          circle={loaded} busy={busy} onSave={async description => {
            const updated = await ports.describe(loaded.id, description);
            onSaved(updated);
          }} />}
        memberProfileOrigin={ROUTES.ONE_MESSAGES}
        currentUserId={scope.ownerId} busy={busy} reloadSignal={reload} onBack={close}
        onLoad={ports.load} onLoadOverview={ports.overview} onLoadMembersPage={ports.members}
        onRename={ports.rename} onGenerateCode={ports.generateCode} onCopyCode={ports.copyCode}
        onShareCode={ports.shareCode} onShareWithMember={ports.shareLocation} onRemoveMember={ports.remove} onSetMemberRole={ports.setMemberRole}
        onConnectMember={ports.connect} onLoadEligibleConnections={ports.eligible}
        onLoadEligibleConnectionsPage={ports.eligiblePage} onInviteConnections={ports.invite}
        onCancelMemberInvite={ports.cancelInvite} onLeave={ports.leave} onDelete={ports.delete} />
        : <CreateCircleFlowBody model={creation} />}
      {finishing ? <p role="status" className="text-sm text-muted-foreground">Opening circle…</p> : null}
      {completionError && creation.savedCircle ? <div>
        <p role="alert" className="text-sm text-destructive">{completionError}</p>
        <Button type="button" variant="plain" className="min-h-11" disabled={busy || finishing}
          onClick={() => { if (creation.savedCircle) void complete(creation.savedCircle.id); }}>Open circle</Button>
      </div> : null}
      </div>
    </TaskDialogContent>
  </Dialog>;
}
