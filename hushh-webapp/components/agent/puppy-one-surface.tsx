"use client";

import { supportsPuppyRelay } from "@/lib/one/owner-cloud";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { PuppyComposer } from "@/components/agent/puppy-chat-controls";
import { PrivatePuppyInferencePanel } from "@/components/agent/private-puppy-inference-panel";
import { HermesSwitchCard, isHermesPairedDevice } from "@/components/agent/puppy-pairing-card";
import { CHAT_WELCOME_COPY_CLASSNAME } from "@/components/agent/chat-message-styles";
import { PuppyMenuModels } from "@/components/agent/puppy-menu-models";
import { usePuppyLink } from "@/lib/services/use-puppy-link";
import { useUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import type { AgentChatConversation } from "@/lib/services/agent-chat-client";
import { puppyMachineNoun } from "@/lib/agent/puppy-turn-copy";
import type { PuppyModelMenu } from "@/lib/agent/puppy-model-menu";
import type { usePuppyConversations } from "@/lib/agent/puppy-conversations";
import { SavedPuppyPanel } from "./saved-puppy-panel";
import { AgentDockExtrasPortal, AgentDockPortal } from "@/components/agent/agent-dock";
import {
  AgentAttachmentDraftTray,
  AgentAttachmentLeadingControls,
} from "@/components/agent/agent-attachment-composer";
import type { AgentMediaAttachment, PendingChatAttachment } from "@/lib/agent/chat-attachments";
import { useAuth } from "@/lib/firebase";
import { useVault } from "@/lib/vault/vault-context";
import { AuthService } from "@/lib/services/auth-service";
import { ApiService } from "@/lib/services/api-service";
import type { PersonalAgentStatus } from "@/lib/services/personal-agent-status";
import { ROUTES } from "@/lib/navigation/routes";
import { Capacitor } from "@capacitor/core";
import {
  snapshotValidatedAuthSessionOwner,
  snapshotValidatedAuthSessionPrincipal,
  isValidatedAuthSessionOwnerCurrent,
  matchesValidatedFirebaseIdentity,
} from "@/lib/auth/session-owner";

type PuppySurfaceProps = {
  className?: string;
  conversations?: AgentChatConversation[];
  pickerHost?: HTMLDivElement | null;
  /** The chat header's model menu, which lists this computer's models. */
  modelMenu?: PuppyModelMenu;
  onReturnToCloud?: () => void;
  history?: ReturnType<typeof usePuppyConversations>;
  activeConversationId?: string | null;
  onCreateConversation?: () => void;
  /** Retain the transcript while hidden; close portals and pause polling. */
  active?: boolean;
  sharedDock?: boolean;
  composerDisabled?: boolean;
  vaultUnlocked?: boolean;
  vaultKey?: string | null;
  vaultOwnerToken?: string | null;
  pendingReferenceAttachments?: readonly PendingChatAttachment[];
  readyReferenceAttachments?: readonly AgentMediaAttachment[];
  onSelectReferenceFile?: (attachment: AgentMediaAttachment) => void;
  onRemoveReferenceAttachment?: (localId: string) => void;
  onClearReferenceAttachments?: () => void;
  onRequireVault?: () => void;
};

/** Placement is checked before the pod-backed desktop relay mounts. */
export function PuppyOneSurface(props: PuppySurfaceProps) {
  const { userId } = useAuth();
  const generation = snapshotValidatedAuthSessionOwner()?.generation;
  return (
    <PuppyPlacement
      key={`${userId ?? "signed-out"}:${generation}`}
      {...props}
      ownerId={userId ?? undefined}
    />
  );
}

const PuppyPlacement = memo(function PuppyPlacement({
  ownerId,
  ...props
}: PuppySurfaceProps & { ownerId?: string }) {
  const active = props.active ?? true;
  const [liveStatus, setStatus] = useState<PersonalAgentStatus | null>(null);
  const status = useUnlockedDisplay(ownerId, "puppy-pod", liveStatus);
  const [checking, setChecking] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const hasStatusRef = useRef(false);
  useLayoutEffect(() => {
    hasStatusRef.current = liveStatus !== null;
  }, [liveStatus]);

  useEffect(() => {
    if (!ownerId) return;
    const owner = snapshotValidatedAuthSessionPrincipal();
    if (owner?.userId !== ownerId) return;
    const request = new AbortController();
    let idleTimer: number | null = null;
    let idleCallbackId: number | null = null;
    const initialJsUid = AuthService.getCurrentUser()?.uid || undefined;
    const platform = typeof Capacitor.getPlatform === "function" ? Capacitor.getPlatform() : "web";
    const isNativePlatform = platform === "ios" || platform === "android";
    const current = () =>
      !request.signal.aborted &&
      matchesValidatedFirebaseIdentity(owner.firebaseUid, AuthService.getCurrentUser()?.uid, {
        isNative: isNativePlatform,
        initialJsFirebaseUid: initialJsUid,
      }) &&
      isValidatedAuthSessionOwnerCurrent(owner);

    const runFetch = () => {
      if (!current()) return;
      if (!hasStatusRef.current) {
        setChecking(true);
      }
      setFailed(false);
      void ApiService.getPersonalAgentStatus({ signal: request.signal })
        .then((value) => {
          if (!current()) return;
          setStatus(value);
          setFailed(false);
        })
        .catch(() => {
          if (current() && active) setFailed(true);
        })
        .finally(() => {
          if (current()) setChecking(false);
        });
    };

    if (active || attempt > 0) {
      runFetch();
    } else if (!hasStatusRef.current && typeof window !== "undefined") {
      const win = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof win.requestIdleCallback === "function") {
        idleCallbackId = win.requestIdleCallback(runFetch, { timeout: 1500 });
      } else {
        idleTimer = window.setTimeout(runFetch, 600);
      }
    }

    return () => {
      if (idleCallbackId !== null) {
        const win = window as Window & { cancelIdleCallback?: (id: number) => void };
        win.cancelIdleCallback?.(idleCallbackId);
      }
      if (idleTimer !== null) {
        window.clearTimeout(idleTimer);
      }
      request.abort();
    };
  }, [active, ownerId, attempt]);

  if (status?.hushhId && supportsPuppyRelay(status)) {
    return (
      <>
        {failed && active && (
          <div className="flex flex-wrap items-center justify-center gap-2 px-4 text-sm">
            <p role="status">Couldn&apos;t check your agent.</p>
            <Button variant="ghost" onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </Button>
          </div>
        )}
        <PuppyChatSurface
          key={status.hushhId}
          hushhId={status.hushhId}
          {...props}
          composerDisabled={props.composerDisabled || checking || failed || !liveStatus}
        />
      </>
    );
  }
  const message = !ownerId
    ? "Sign in to connect Puppy."
    : checking && !status
      ? "Checking your agent"
      : failed
        ? "Couldn't check your agent."
        : status?.hostingMode === "hussh_pods"
          ? "Puppy is unavailable on this private pod."
          : status?.hostingMode === "pending"
            ? "Finish setting up Agent One to connect Puppy."
            : "Set up a private pod to connect Puppy.";
  return (
    <div
      className={cn("flex min-h-0 flex-1 flex-col p-4", props.className)}
      inert={!active}
      data-agent-surface="puppy"
    >
      <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
        <p className="text-sm text-muted-foreground" role="status">
          {message}
        </p>
        {ownerId &&
          (!checking || status) &&
          (failed ? (
            <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </Button>
          ) : (
            <Button variant="outline" asChild>
              <Link href={ROUTES.PROFILE_HOSTING}>Hosting</Link>
            </Button>
          ))}
      </div>
      <AgentDockPortal enabled={Boolean(props.sharedDock)} active={active} visible>
        <PuppyComposer
          embedded={props.sharedDock}
          active={active}
          disabled
          busy={false}
          stopping={false}
          onSend={() => undefined}
          onStop={() => undefined}
        />
      </AgentDockPortal>
    </div>
  );
});

/**
 * Puppy One mode of the Agent Chat workspace.
 *
 * Uses the owner's private pod relay to reach the One desktop app on the
 * owner's computer. Keeps its own transcript so answers from a local model
 * stay distinct from cloud turns.
 */
function PuppyChatSurface({
  hushhId,
  pickerHost,
  modelMenu,
  onReturnToCloud,
  history,
  className,
  active = true,
  sharedDock = false,
  composerDisabled = false,
  conversations,
  activeConversationId,
  onCreateConversation,
  ownerId,
  vaultUnlocked = false,
  vaultKey = null,
  vaultOwnerToken = null,
  pendingReferenceAttachments = [],
  readyReferenceAttachments = [],
  onSelectReferenceFile,
  onRemoveReferenceAttachment,
  onClearReferenceAttachments,
  onRequireVault,
}: PuppySurfaceProps & { hushhId: string; ownerId?: string }) {
  const { vaultOwnerToken: contextVaultOwnerToken } = useVault();
  const effectiveVaultOwnerToken = vaultOwnerToken ?? contextVaultOwnerToken ?? null;
  const link = usePuppyLink(true, active);
  const relayOffline = link?.state === "quiet";
  const hermesDevice = isHermesPairedDevice(link?.device) ? link?.device ?? null : null;
  const hermesDeviceId = hermesDevice?.id ?? null;
  const [puppyAccess, setPuppyAccess] = useState<Record<string, boolean>>({});
  const [accessLookupFailed, setAccessLookupFailed] = useState<Record<string, true>>({});
  const [justSwitchedIds, setJustSwitchedIds] = useState<Record<string, true>>({});
  const accessOwnerRef = useRef(ownerId);

  useEffect(() => {
    if (accessOwnerRef.current === ownerId) return;
    accessOwnerRef.current = ownerId;
    setPuppyAccess({});
    setAccessLookupFailed({});
    setJustSwitchedIds({});
  }, [ownerId]);

  useEffect(() => {
    if (!active || !hermesDeviceId || !effectiveVaultOwnerToken) return;
    if (justSwitchedIds[hermesDeviceId]) return;
    let cancelled = false;
    const admittedOwner = ownerId;
    void ApiService.getPuppyAccess(hermesDeviceId, effectiveVaultOwnerToken)
      .then((enabled) => {
        if (cancelled || accessOwnerRef.current !== admittedOwner) return;
        setPuppyAccess((prev) =>
          prev[hermesDeviceId] === enabled ? prev : { ...prev, [hermesDeviceId]: enabled },
        );
        setAccessLookupFailed((prev) => {
          if (!prev[hermesDeviceId]) return prev;
          const next = { ...prev };
          delete next[hermesDeviceId];
          return next;
        });
      })
      .catch(() => {
        if (cancelled || accessOwnerRef.current !== admittedOwner) return;
        setAccessLookupFailed((prev) =>
          prev[hermesDeviceId] ? prev : { ...prev, [hermesDeviceId]: true },
        );
      });
    return () => {
      cancelled = true;
    };
  }, [active, effectiveVaultOwnerToken, hermesDeviceId, justSwitchedIds, ownerId]);

  const hermesAccess = hermesDeviceId ? puppyAccess[hermesDeviceId] : undefined;
  const showHermesSwitch = Boolean(
    active &&
      hermesDevice &&
      (justSwitchedIds[hermesDevice.id] ||
        hermesAccess === true ||
        (hermesAccess === undefined &&
          (!effectiveVaultOwnerToken || accessLookupFailed[hermesDevice.id]))),
  );
  const handleHermesSwitched = useCallback(() => {
    if (!hermesDeviceId) return;
    setJustSwitchedIds((prev) =>
      prev[hermesDeviceId] ? prev : { ...prev, [hermesDeviceId]: true },
    );
    setPuppyAccess((prev) =>
      prev[hermesDeviceId] === false ? prev : { ...prev, [hermesDeviceId]: false },
    );
  }, [hermesDeviceId]);
  const [running, setRunning] = useState<string[]>([]);
  const onBusy = useCallback((id: string, busy: boolean) => {
    setRunning((ids) =>
      ids.includes(id) === busy ? ids : busy ? [...ids, id] : ids.filter((value) => value !== id),
    );
  }, []);
  const wikiAttachControls = onSelectReferenceFile ? (
    <AgentAttachmentLeadingControls
      wikiOnly
      popoverAlign="end"
      disabled={composerDisabled || !active}
      vaultUnlocked={vaultUnlocked}
      ownerId={ownerId}
      vaultKey={vaultKey}
      vaultOwnerToken={vaultOwnerToken}
      attachmentCount={pendingReferenceAttachments.length}
      onSelectLocalFiles={() => undefined}
      onSelectOneFile={onSelectReferenceFile}
      onRequireVault={onRequireVault}
    />
  ) : undefined;
  const panel = (activePanel: boolean, panelClassName?: string) => (
    <PrivatePuppyInferencePanel
      active={activePanel}
      sharedDock={sharedDock}
      className={panelClassName}
      pickerHost={pickerHost}
      modelMenu={modelMenu}
      onReturnToCloud={onReturnToCloud}
      composerDisabled={composerDisabled || !activePanel}
      referenceAttachments={readyReferenceAttachments}
      onClearReferenceAttachments={onClearReferenceAttachments}
      leadingControls={wikiAttachControls}
    />
  );

  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col overflow-hidden",
        !sharedDock && [
          "px-3 sm:px-5",
          "pb-[var(--agent-chat-composer-bottom,0.75rem)] focus-within:pb-[var(--agent-chat-composer-focused-bottom,0.75rem)]",
        ],
        className,
      )}
      inert={!active}
      data-agent-surface="puppy"
    >
      {modelMenu && !active ? (
        <PuppyMenuModels
          menu={modelMenu}
          onScreen={false}
          hushhId={hushhId}
          deviceId={link?.device?.id ?? null}
          vaultOwnerToken={vaultOwnerToken}
          lastKnownModel={link?.device?.heartbeat?.current_model ?? null}
          machine={puppyMachineNoun(link?.device?.name)}
          machineState={link?.state === "live" || link?.state === "quiet" ? link.state : "unavailable"}
        />
      ) : null}
      <div
        className={cn(
          "mx-auto flex min-h-0 w-full flex-1 flex-col gap-3",
          !sharedDock && "max-w-[var(--app-bottom-shell-max-width)]",
        )}
      >
        {!sharedDock && link?.state === "unlinked" ? (
          <p className={cn("shrink-0", CHAT_WELCOME_COPY_CLASSNAME)}>
            A local model on your trusted computer. Requests and replies travel
            through your private pod.
          </p>
        ) : null}
        {showHermesSwitch && hermesDevice ? (
          <HermesSwitchCard
            deviceId={hermesDevice.id}
            deviceName={hermesDevice.name}
            onSwitched={handleHermesSwitched}
            className="shrink-0"
          />
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <AgentDockPortal
            enabled={sharedDock}
            active={
              active &&
              conversations !== undefined &&
              !conversations.some((conversation) => conversation.id === activeConversationId)
            }
            visible={false}
            suppressed
          >
            {null}
          </AgentDockPortal>
          {history?.error ? (
            <div data-puppy-chat-notice={sharedDock || undefined} role="status" className="p-4 text-sm">
              {history.error}
              <Button variant="ghost" onClick={history.refresh}>
                Try again
              </Button>
            </div>
          ) : null}
          {active && !relayOffline && pendingReferenceAttachments.length > 0 && onRemoveReferenceAttachment ? (
            <AgentDockExtrasPortal enabled={sharedDock} active={active}>
              <AgentAttachmentDraftTray
                attachments={pendingReferenceAttachments}
                onRemove={onRemoveReferenceAttachment}
              />
            </AgentDockExtrasPortal>
          ) : null}
          {history?.owner ? (
            history.conversations
              .filter((row) => row.id === activeConversationId || running.includes(row.id))
              .map((row) => {
                const selected = row.id === activeConversationId;
                return (
                  <SavedPuppyPanel
                    key={row.id}
                    owner={history.owner!}
                    row={row}
                    onSaved={history.saved}
                    refresh={history.refresh}
                    onBusy={onBusy}
                    conversationId={row.id}
                    active={active && selected}
                    sharedDock={sharedDock}
                    composerDisabled={composerDisabled || !active || !selected}
                    referenceAttachments={readyReferenceAttachments}
                    onClearReferenceAttachments={onClearReferenceAttachments}
                    leadingControls={wikiAttachControls}
                    pickerHost={pickerHost}
                    modelMenu={modelMenu}
                    onReturnToCloud={onReturnToCloud}
                    className={cn(!selected && "hidden")}
                  />
                );
              })
          ) : conversations === undefined ? (
            panel(active)
          ) : (
            <>
              {conversations.length === 0 ? (
                <div className="flex flex-1 items-center justify-center p-4">
                  <Button
                    disabled={composerDisabled || !active || relayOffline}
                    onClick={onCreateConversation}
                  >
                    Start a Puppy chat
                  </Button>
                </div>
              ) : null}
              {conversations.map((conversation) => (
                <PrivatePuppyInferencePanel
                  pickerHost={pickerHost}
                  modelMenu={modelMenu}
                  onReturnToCloud={onReturnToCloud}
                  key={conversation.id}
                  conversationId={conversation.id}
                  active={active && activeConversationId === conversation.id}
                  sharedDock={sharedDock}
                  composerDisabled={
                    composerDisabled || !active || activeConversationId !== conversation.id
                  }
                  referenceAttachments={readyReferenceAttachments}
                  onClearReferenceAttachments={onClearReferenceAttachments}
                  leadingControls={wikiAttachControls}
                  className={cn(activeConversationId !== conversation.id && "hidden")}
                />
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
