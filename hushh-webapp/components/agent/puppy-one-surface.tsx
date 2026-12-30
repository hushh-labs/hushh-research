"use client";

import { supportsPuppyRelay } from "@/lib/one/owner-cloud";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { HermesChatPanel } from "@/components/agent/hermes-chat-panel";
import { PuppyComposer } from "@/components/agent/puppy-chat-controls";
import { PrivatePuppyInferencePanel } from "@/components/agent/private-puppy-inference-panel";
import { CHAT_WELCOME_COPY_CLASSNAME } from "@/components/agent/chat-message-styles";
import { PuppyMenuModels } from "@/components/agent/puppy-menu-models";
import { PuppyMachineSheet } from "@/components/agent/puppy-resource-monitor";
import { usePuppyLink } from "@/lib/hermes/use-puppy-link";
import { isLocalHost } from "@/lib/hermes/local-host";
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
  /** Retain the transcript while hidden; close portals and pause readings. */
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

/** Placement is checked before either the local bridge or remote relay mounts. */
export function PuppyOneSurface(props: PuppySurfaceProps) {
  const { userId } = useAuth();
  // A different owner must never inherit a retained transcript or placement read.
  // Outer wrapper stays un-memoized so non-prop generation advances always re-key.
  const generation = snapshotValidatedAuthSessionOwner()?.generation;
  return <PuppyPlacement key={`${userId ?? "signed-out"}:${generation}`} {...props} ownerId={userId ?? undefined} />;
}

const PuppyPlacement = memo(function PuppyPlacement({ ownerId, ...props }: PuppySurfaceProps & { ownerId?: string }) {
  const active = props.active ?? true;
  const [liveStatus, setStatus] = useState<PersonalAgentStatus | null>(null);
  // The last known pod opens the chat. Sending waits for the current answer.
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
      // Only show the blocking "Checking your agent…" state on a cold read;
      // warm switches revalidate quietly in the background at 0ms visual cost.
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
      // Quietly prewarm placement once while retained hidden on Cloud so the
      // first switch to Puppy starts at 0ms without blocking on a cold fetch.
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
    // A transient status read must not destroy an in-flight reply. Send-time
    // admission remains authoritative; stale observations disable new input.
    return <>
      {failed && active && <div className="flex flex-wrap items-center justify-center gap-2 px-4 text-sm">
        <p role="status">Couldn’t check your agent.</p>
        <Button variant="ghost" onClick={() => setAttempt(value => value + 1)}>Try again</Button>
      </div>}
      <PuppyChatSurface key={status.hushhId} hushhId={status.hushhId} {...props} ownerId={ownerId} sandbox={status.hostingMode === "hussh_pods"}
        composerDisabled={props.composerDisabled || checking || failed || !liveStatus} />
    </>;
  }
  const message = !ownerId ? "Sign in to connect Puppy."
    : checking && !status ? "Checking your agent…"
    : failed ? "Couldn’t check your agent."
    : status?.hostingMode === "hussh_pods" ? "Puppy is unavailable on this private pod."
    : status?.hostingMode === "pending" ? "Finish setting up Agent One to connect Puppy."
    : "Set up a private pod to connect Puppy.";
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col p-4", props.className)}
      inert={!active} data-agent-surface="puppy">
      <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
        <p className="text-sm text-muted-foreground" role="status">{message}</p>
        {ownerId && (!checking || status) && (failed
          ? <Button variant="outline" onClick={() => setAttempt(value => value + 1)}>Try again</Button>
          : <Button variant="outline" asChild><Link href={ROUTES.PROFILE_HOSTING}>Hosting</Link></Button>)}
      </div>
      <AgentDockPortal enabled={Boolean(props.sharedDock)} active={active} visible>
        <PuppyComposer embedded={props.sharedDock} active={active} disabled busy={false} stopping={false} onSend={() => undefined} onStop={() => undefined} />
      </AgentDockPortal>
    </div>
  );
});

/**
 * Puppy One as a mode of the Agent Chat workspace.
 *
 * It brings its OWN transcript. Puppy One turns are never appended to One's
 * messages and never reach One's conversation history, because a transcript
 * that mixed them would no longer be able to say where any given answer was
 * generated, and where the answer was generated is the entire claim this
 * tier makes. `docs/architecture/ai/puppy-one-on-device.md` records that as an
 * invariant; it is held structurally here, by the two agents keeping separate
 * state, rather than by a rule someone has to remember.
 *
 * The machine's readings sit above the conversation, as a control rather than
 * a block: the owner asks for them, and the answer opens in a sheet. What the
 * control cannot swallow is a broken link to Hussh One, which stays on the
 * strip whether or not anything is open, see `PuppyMachineSheet`.
 */
function PuppyChatSurface({
  sandbox, hushhId, pickerHost, modelMenu, onReturnToCloud, history,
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
}: PuppySurfaceProps & { sandbox: boolean; hushhId: string; ownerId?: string }) {
  const link = usePuppyLink();
  // A deployed frontend's loopback is its Cloud Run container, never the
  // owner's Mac. Resolve after hydration so server and client render agree.
  const [localhost, setLocalhost] = useState<boolean | null>(null);
  useEffect(() => setLocalhost(isLocalHost()), []);
  // A sandbox approval grants inference through the pod, never local desktop chat.
  const localBridge = sandbox || history?.owner ? false : localhost;
  const relayOffline = localBridge === false && link?.state === "quiet";
  const [running, setRunning] = useState<string[]>([]);
  const onBusy = useCallback((id: string, busy: boolean) => {
    setRunning(ids => ids.includes(id) === busy ? ids : busy ? [...ids, id] : ids.filter(value => value !== id));
  }, []);
  // On a deployed origin the readings control shares the chat's header row,
  // so the chat opens on one quiet line instead of two stacked strips.
  const sheet = <PuppyMachineSheet ribbon active={active && !composerDisabled} />;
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
  const panel = (activePanel: boolean, panelClassName?: string) =>
    localBridge === null ? null : localBridge ? (
      <HermesChatPanel
        active={activePanel}
        sharedDock={sharedDock}
        composerDisabled={composerDisabled || !activePanel}
        accessory={sheet}
        className={panelClassName}
        referenceAttachments={readyReferenceAttachments}
        onClearReferenceAttachments={onClearReferenceAttachments}
        leadingControls={wikiAttachControls}
      />
    ) : (
      <PrivatePuppyInferencePanel
        active={activePanel}
        sharedDock={sharedDock}
        className={panelClassName}
        pickerHost={pickerHost} modelMenu={modelMenu} onReturnToCloud={onReturnToCloud}
        composerDisabled={composerDisabled || !activePanel}
        referenceAttachments={readyReferenceAttachments}
        onClearReferenceAttachments={onClearReferenceAttachments}
        leadingControls={wikiAttachControls}
      />
    );
  return (
    <div
      className={cn(
        // The bottom padding is One's composer clearance, not a fixed gap. On
        // root Chat the bottom navigation is `position: fixed` over this
        // column and `--agent-chat-composer-bottom` carries its height (and
        // the keyboard inset on native), so a bare `pb-3` put Puppy's composer
        // underneath the navigation. The fallback covers a mount outside the
        // workspace, where the variable is not defined.
        "flex min-h-0 flex-1 flex-col overflow-hidden",
        // In main chat the scroll region owns both insets, including the
        // measured native keyboard and multiline dock clearance.
        sharedDock && localBridge && "pt-[var(--agent-chat-header-height)]",
        (!sharedDock || localBridge) && [
          localBridge ? "px-4 sm:px-6" : "px-3 sm:px-5",
          "pb-[var(--agent-chat-composer-bottom,0.75rem)] focus-within:pb-[var(--agent-chat-composer-focused-bottom,0.75rem)]",
        ],
        className,
      )}
      inert={!active}
      data-agent-surface="puppy"
    >
      {/* While One is on screen no Puppy chat owns the list, so it is read here. */}
      {modelMenu && !active && localBridge === false ? (
        <PuppyMenuModels menu={modelMenu} onScreen={false} hushhId={hushhId} deviceId={link?.device?.id ?? null}
          vaultOwnerToken={vaultOwnerToken} lastKnownModel={link?.device?.heartbeat?.current_model ?? null}
          machine={puppyMachineNoun(link?.device?.name)}
          machineState={link?.state === "live" || link?.state === "quiet" ? link.state : "unavailable"} />
      ) : null}
      {/* The measure lives on an INNER wrapper, because One puts its gutters
          outside the 768px column and merging the measure onto the padded
          outer div would leave Puppy narrower than One at the same
          viewport. The wrapper repeats the flex chain on purpose: an inert
          wrapper here would let the chat panel's flex-1 basis collapse. */}
      <div className={cn("mx-auto flex min-h-0 w-full flex-1 flex-col gap-3",
        localBridge ? "max-w-3xl" : !sharedDock && "max-w-[var(--app-bottom-shell-max-width)]")}>
        {/* Said once, and only to someone with no machine yet. The workspace
            header cannot carry it (its subtitle is hidden below sm, and the
            unlinked empty state below names an install without ever saying
            what the thing is). `/one/puppy` already says this in its own page
            header, so the claim still appears exactly once per screen. */}
        {!sharedDock && link?.state === "unlinked" ? (
          <p className={cn("shrink-0", CHAT_WELCOME_COPY_CLASSNAME)}>
            A local model on your trusted machine. Requests and replies travel
            through your private pod.
          </p>
        ) : null}
        {/* No card frame: One's transcript sits directly on the workspace
            surface, and a bordered box here read as a widget inside the page
            rather than the conversation itself. */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Before a panel can claim its seat, suppress One's cloud launcher.
              Both Puppy transports project their own editor into that seat. */}
          <AgentDockPortal
            enabled={sharedDock}
            active={active && (localBridge === null || (conversations !== undefined && !conversations.some(conversation => conversation.id === activeConversationId)))}
            visible={false} suppressed
          >{null}</AgentDockPortal>
          {history?.error ? <div data-puppy-chat-notice={sharedDock || undefined} role="status" className="p-4 text-sm">{history.error}
            <Button variant="ghost" onClick={history.refresh}>Try again</Button></div> : null}
          {active && !relayOffline && pendingReferenceAttachments.length > 0 && onRemoveReferenceAttachment ? (
            <AgentDockExtrasPortal enabled={sharedDock} active={active}>
              <AgentAttachmentDraftTray
                attachments={pendingReferenceAttachments}
                onRemove={onRemoveReferenceAttachment}
              />
            </AgentDockExtrasPortal>
          ) : null}
          {history?.owner ? history.conversations.filter(row => row.id === activeConversationId || running.includes(row.id)).map(row => {
            const selected = row.id === activeConversationId;
            return <SavedPuppyPanel key={row.id} owner={history.owner!} row={row} onSaved={history.saved}
              refresh={history.refresh} onBusy={onBusy} conversationId={row.id} active={active && selected}
              sharedDock={sharedDock} composerDisabled={composerDisabled || !active || !selected}
              referenceAttachments={readyReferenceAttachments}
              onClearReferenceAttachments={onClearReferenceAttachments}
              leadingControls={wikiAttachControls}
              pickerHost={pickerHost} modelMenu={modelMenu} onReturnToCloud={onReturnToCloud} className={cn(!selected && "hidden")} />;
          }) : conversations === undefined ? panel(active) : (
            <>
              {conversations.length === 0 ? (
                <div className="flex flex-1 items-center justify-center p-4">
                  <Button disabled={composerDisabled || !active || relayOffline} onClick={onCreateConversation}>Start a Puppy chat</Button>
                </div>
              ) : null}
              {conversations.map((conversation) => localBridge === null ? null : localBridge ? (
                <HermesChatPanel
                  key={conversation.id}
                  active={active && activeConversationId === conversation.id}
                  sharedDock={sharedDock}
                  composerDisabled={composerDisabled || !active || activeConversationId !== conversation.id}
                  referenceAttachments={readyReferenceAttachments}
                  onClearReferenceAttachments={onClearReferenceAttachments}
                  leadingControls={wikiAttachControls}
                  accessory={activeConversationId === conversation.id ? sheet : undefined}
                  className={cn(activeConversationId !== conversation.id && "hidden")}
                />
              ) : (
                <PrivatePuppyInferencePanel
                  pickerHost={pickerHost} modelMenu={modelMenu} onReturnToCloud={onReturnToCloud}
                  key={conversation.id}
                  conversationId={conversation.id}
                  active={active && activeConversationId === conversation.id}
                  sharedDock={sharedDock}
                  composerDisabled={composerDisabled || !active || activeConversationId !== conversation.id}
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
