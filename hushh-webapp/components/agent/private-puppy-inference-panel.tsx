"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ChevronDown, Laptop } from "@/components/icons";
import { PuppyComposer, PuppyControlRibbon } from "@/components/agent/puppy-chat-controls";
import { PuppyPairingCard } from "@/components/agent/puppy-pairing-card";
import { clearPuppySetupTiming, markPuppyFirstLocalText } from "@/lib/agent/puppy-setup-timing";

import { useAuth } from "@/lib/firebase";
import { useVault } from "@/lib/vault/vault-context";
import { usePuppyLink } from "@/lib/hermes/use-puppy-link";
import {
  buildProfilePaneHref,
  openProfilePane,
  type ProfilePaneLocation,
} from "@/lib/navigation/profile-pane";
import { ApiService } from "@/lib/services/api-service";
import { usePuppyConnectionCheck } from "@/lib/agent/use-puppy-connection-check";
import { PodMemoryConsentRow } from "@/components/agent/pod-memory-consent-row";
import { PuppyChatMessage } from "@/components/agent/puppy-chat-message";
import { PuppyMenuModels } from "@/components/agent/puppy-menu-models";
import { PuppyRemoteModelPicker, type PuppyMachineState } from "@/components/agent/puppy-remote-model-picker";
import type { PuppyModelMenu } from "@/lib/agent/puppy-model-menu";
import { puppyMachineNoun } from "@/lib/agent/puppy-turn-copy";
import { usePuppyTurn, type PuppyChatModel, type PuppyChatTurn, type SavedPuppyTurn } from "@/lib/agent/use-puppy-turn";
import { podMemoryConsentPhrase, usePodMemoryConsentWord } from "@/lib/agent/use-pod-memory-consent-word";
import { pendingRevocations, type PendingRevocation } from "@/lib/services/owner-pod-endpoint";
import { cn } from "@/lib/utils";
import { ChatTranscriptRowErrorBoundary } from "@/components/agent/chat-render-error-boundary";
import { CHAT_COLUMN_CLASSNAME, CHAT_TRANSCRIPT_CLASSNAME, CHAT_JUMP_CLASSNAME, CHAT_WELCOME_COPY_CLASSNAME } from "@/components/agent/chat-message-styles";
import { PuppyMachineSheet } from "@/components/agent/puppy-resource-monitor";
import { computeSendRevealScrollTop, measureTranscriptReveal, TRANSCRIPT_FOLLOW_SLACK_PX, TRANSCRIPT_REVEAL_GAP_PX, transcriptRevealScrollTop } from "@/lib/agent/agent-chat-transcript-scroll";
import { AgentDockExtrasPortal, AgentDockPortal, useAgentDockFrame } from "@/components/agent/agent-dock";
import type { AgentMediaAttachment } from "@/lib/agent/chat-attachments";
import type { PuppyCatalog } from "@/lib/agent/use-puppy-catalog";

const SUGGESTIONS = ["What do you remember about me?", "Help me plan my day", "Draft a short thank-you note"];
const TRUSTED_DEVICES: ProfilePaneLocation = {
  panel: "security",
  detail: "trusted-devices",
};

/** Revocations the pod has not received yet, read from the owner-pod store. */
function usePendingRevocations(uid: string | null, linkKey: string) {
  const [pending, setPending] = useState<PendingRevocation[]>([]);
  useEffect(() => {
    let cancelled = false;
    if (!uid) { setPending([]); return; }
    void pendingRevocations(uid)
      .then((items) => { if (!cancelled) setPending(items); })
      .catch(() => { if (!cancelled) setPending([]); });
    return () => { cancelled = true; };
  }, [uid, linkKey]);
  return pending;
}

/** The owner's active agent id, for the model list and the memory control. */
function useActiveAgentId(uid: string | null) {
  const [hushhId, setHushhId] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!uid) { setHushhId(null); return; }
    void ApiService.getPersonalAgentStatus()
      .then((status) => { if (!cancelled) setHushhId(status.state === "active" && status.hushhId ? status.hushhId : null); })
      .catch(() => { if (!cancelled) setHushhId(null); });
    return () => { cancelled = true; };
  }, [uid]);
  return hushhId;
}

/** Restore once, reveal one new question, then leave scrolling to the reader. */
function usePuppyTranscript(question: string | null, active: boolean, sharedDock: boolean) {
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const lastQuestion = useRef<string | null | undefined>(undefined);
  const frame = useAgentDockFrame();
  const [away, setAway] = useState(false);
  useLayoutEffect(() => {
    const node = scroller.current;
    const content = column.current;
    if (!active || !node || !content || lastQuestion.current === question) return;
    const opening = lastQuestion.current === undefined;
    if (opening && question && sharedDock && !frame) return;
    lastQuestion.current = question;
    if (!question) return;
    const inset = parseFloat(getComputedStyle(node).paddingTop) || 0;
    const end = content.lastElementChild;
    if (!(end instanceof HTMLElement)) return;
    const dock = sharedDock ? frame : null;
    if (opening) {
      // The scroll range includes blank clearance behind the floating dock.
      // Restoring to scrollHeight can hide a short reply behind the header.
      node.scrollTop = transcriptRevealScrollTop(measureTranscriptReveal(node, end, dock, inset));
      return;
    }
    scrollToPosition(node, computeSendRevealScrollTop(node, end, dock, inset));
  }, [active, frame, question, sharedDock]);

  useEffect(() => {
    const node = scroller.current;
    const content = column.current;
    if (!active || !node || !content) return;
    const measure = () => {
      const end = content.lastElementChild;
      if (!(end instanceof HTMLElement)) return;
      const { elementBottom, visibleBottom } = measureTranscriptReveal(node, end, sharedDock ? frame : null);
      setAway(elementBottom - visibleBottom > TRANSCRIPT_FOLLOW_SLACK_PX);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    observer.observe(node);
    node.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", measure);
    };
  }, [active, frame, question, sharedDock]);

  return { scroller, column, away, jump: () => {
    const node = scroller.current;
    const end = column.current?.lastElementChild;
    if (!node || !(end instanceof HTMLElement)) return;
    const { elementBottom, visibleBottom } = measureTranscriptReveal(node, end, sharedDock ? frame : null);
    scrollToPosition(node, node.scrollTop + elementBottom - visibleBottom + TRANSCRIPT_REVEAL_GAP_PX);
  } };
}

function scrollToPosition(node: HTMLElement, top: number) {
  node.scrollTo({ top, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

/** Only the newest question may be asked again, so a retry never reorders the chat. */
function lastQuestionId(turns: PuppyChatTurn[]): string | null {
  return turns.findLast((turn) => turn.role === "user")?.id ?? null;
}

function PuppyGreeting({ machine, onPick }: { machine: string; onPick: (prompt: string) => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-8 text-center" data-testid="puppy-greeting">
      <div className="space-y-1">
        <p className="text-base font-semibold">Hi, I&apos;m Puppy One</p>
        <p className={cn("max-w-sm", CHAT_WELCOME_COPY_CLASSNAME)}>
          I answer with the model on {machine}. Your agent keeps your tools and what you&apos;ve shared.
        </p>
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        {SUGGESTIONS.map((prompt) => (
          <button key={prompt} type="button" onClick={() => onPick(prompt)}
            className="min-h-8 rounded-full bg-foreground/[0.04] px-3 text-xs text-foreground transition-colors hover:bg-foreground/[0.08]">
            {prompt}
          </button>
        ))}
      </div>
    </div>
  );
}


/**
 * Puppy One's chat. The pod path is fixed (app -> owner pod -> Puppy relay ->
 * the model on the owner's machine); One keeps orchestration, consent and
 * tools. Machine, model and memory details live behind one header chip so
 * the conversation, not its settings, fills the screen.
 */
export function PrivatePuppyInferencePanel({
  className, pickerHost, modelMenu, onReturnToCloud, saved, initialModel, loadOlder, olderFailed, onBusy,
  conversationId = "puppy-private-relay",
  accessory,
  composerDisabled = false,
  active = true,
  sharedDock = false,
  referenceAttachments = [],
  onClearReferenceAttachments,
  leadingControls,
}: {
  className?: string;
  conversationId?: string;
  /** Where the chat's model menu places this computer's own controls. */
  pickerHost?: HTMLDivElement | null;
  modelMenu?: PuppyModelMenu;
  onReturnToCloud?: () => void;
  saved?: SavedPuppyTurn;
  initialModel?: PuppyChatModel;
  olderFailed?: boolean;
  loadOlder?: (prepend: (older: PuppyChatTurn[]) => void) => Promise<void>;
  onBusy?: (id: string, busy: boolean) => void;
  /** A control that shares the header row, such as the machine readings sheet. */
  accessory?: ReactNode;
  composerDisabled?: boolean;
  active?: boolean;
  sharedDock?: boolean;
  referenceAttachments?: readonly AgentMediaAttachment[];
  onClearReferenceAttachments?: () => void;
  leadingControls?: ReactNode;
}) {
  const { userId } = useAuth();
  const { vaultOwnerToken } = useVault();
  const link = usePuppyLink();
  const pathname = usePathname() || "/";
  const searchParams = useSearchParams();
  const [chatModel, setChatModel] = useState<PuppyChatModel>(initialModel ?? null);
  const machine = puppyMachineNoun(link?.device?.name);
  // Per account, so a switch in this tab cannot reuse another owner's start.
  const timingScopeKey = `pod:${userId ?? ""}`;
  // Only a reply streaming now counts; reopening saved history is not setup.
  const onFirstToken = useCallback(() => markPuppyFirstLocalText(timingScopeKey), [timingScopeKey]);
  const { turns, busy, stage, elapsedSeconds, send, stop, prepend } = usePuppyTurn({ conversationId, chatModel, machine, saved, onFirstToken });
  const stopTurn = useCallback(() => { clearPuppySetupTiming(timingScopeKey); stop(); }, [stop, timingScopeKey]);
  useEffect(() => { onBusy?.(conversationId, busy); }, [onBusy, conversationId, busy]);
  const hushhId = useActiveAgentId(userId);
  const pending = usePendingRevocations(userId, `${link?.state ?? ""}:${link?.device?.id ?? ""}`);
  const pendingForDevice = pending.filter((item) => !link?.device?.id || item.subjectId === link.device.id);
  const machineState: PuppyMachineState = link?.state === "live" || link?.state === "quiet" ? link.state : "unavailable";
  const { scroller, column, away, jump } = usePuppyTranscript(lastQuestionId(turns), active, sharedDock);
  const [machineHost, setMachineHost] = useState<HTMLDivElement | null>(null);
  const inWorkspace = pickerHost !== undefined;
  const retryableId = busy ? null : lastQuestionId(turns);
  // Re-read the memory grant each time the menu that changes it closes.
  const [menuCloses, setMenuCloses] = useState(0);
  const memoryWord = usePodMemoryConsentWord(hushhId, menuCloses);

  // Only show pairing setup and lock the composer when the link is confirmed
  // unlinked or revoked; null (initial poll), live, quiet, and unavailable keep
  // frame-1 greeting and pod wake behavior unchanged.
  const pairingMode =
    link?.state === "unlinked" || link?.state === "revoked" ? link.state : null;
  const composerLocked = composerDisabled || !active || pairingMode !== null;

  const connection = usePuppyConnectionCheck(userId ?? null);
  const clearCheckNote = connection.clearNote;
  useEffect(() => {
    if (pairingMode === null) clearCheckNote();
  }, [pairingMode, clearCheckNote]);

  const trustedDevicesHref = buildProfilePaneHref(
    pathname,
    searchParams,
    TRUSTED_DEVICES,
  );
  const openTrustedDevices = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      event.preventDefault();
      openProfilePane(pathname, searchParams, TRUSTED_DEVICES, {
        returnsToOrigin: true,
      });
    },
    [pathname, searchParams],
  );

  const pairingLinks = (
    <>
      {onReturnToCloud && (
        <button type="button" onClick={onReturnToCloud}
          className="min-h-11 font-medium text-primary">
          Back to One
        </button>
      )}
      <Link
        href={trustedDevicesHref}
        onClick={openTrustedDevices}
        className="underline underline-offset-2 hover:text-foreground"
      >
        Trusted devices
      </Link>
    </>
  );

  const models = {
    hushhId,
    deviceId: link?.device?.id ?? null,
    vaultOwnerToken: vaultOwnerToken ?? null,
    chatModel: chatModel?.model ?? null,
    busy,
    hasTurns: turns.length > 0,
    machineState,
    machine,
    lastKnownModel: link?.device?.heartbeat?.current_model ?? null,
    onChatModel: (model: string, catalogVersion: string) => setChatModel({ model, catalogVersion }),
    onGlobalModel: (previousDefault: string, catalog: PuppyCatalog) => {
      if (!turns.length) return;
      // A global change applies to future chats. This chat keeps its
      // model even if the device removed it: the next turn refuses it
      // plainly instead of silently switching models.
      const model = chatModel?.model ?? previousDefault;
      if (model) setChatModel({ model, catalogVersion: catalog.catalogVersion });
    },
  };
  return (
    // One's chat tokens (bubble greys) apply here too, also on /one/puppy,
    // which sits outside the workspace that normally scopes them.
    <div data-one-chat-surface className={cn("flex min-h-0 flex-1 flex-col", className)}>
      {inWorkspace ? (
        active ? <>
          {modelMenu ? <PuppyMenuModels menu={modelMenu} onScreen ready={!composerLocked} {...models} /> : null}
          {pickerHost ? createPortal(<>
            <div ref={setMachineHost} className="flex px-3 empty:hidden" />
            <PodMemoryConsentRow hushhId={hushhId} className="border-b-0 px-3" />
          </>, pickerHost) : null}
        </> : null
      ) : (
        <PuppyControlRibbon accessory={accessory}>
          <PuppyRemoteModelPicker {...models} active={!composerLocked}
            footer={<PodMemoryConsentRow hushhId={hushhId} className="border-b-0 px-2" />}
            memoryPhrase={hushhId ? podMemoryConsentPhrase(memoryWord) : undefined}
            onOpenChange={(open) => { if (!open) setMenuCloses((count) => count + 1); }} />
        </PuppyControlRibbon>
      )}
      <div ref={scroller} data-testid="puppy-transcript" data-puppy-chat-viewport={sharedDock ? "true" : undefined}
        data-puppy-chat-active={sharedDock && active ? "true" : undefined}
        tabIndex={0} role="region" aria-label="Puppy conversation history"
        className={sharedDock ? CHAT_TRANSCRIPT_CLASSNAME : "min-h-0 flex-1 overflow-y-auto px-1 py-4"}>
        <div ref={column} className={CHAT_COLUMN_CLASSNAME}>
          {inWorkspace ? <PuppyMachineSheet active={active && !composerDisabled} triggerHost={machineHost} className="contents" /> : null}
          {loadOlder ? <button type="button" className="self-center py-2 text-sm" disabled={busy}
            onClick={() => void loadOlder(prepend)}>{olderFailed ? "Couldn’t load earlier messages. Try again" : "Load earlier messages"}</button> : null}
          {turns.length === 0 ? (
            pairingMode ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-8 text-center">
                <Laptop className="size-8 text-[color:var(--app-accent)]" aria-hidden />
                <PuppyPairingCard
                  active={active}
                  mode={pairingMode}
                  checking={connection.checking}
                  checkNote={connection.note}
                  onCheckConnection={() => void connection.check()}
                  trustedDevicesLink={pairingLinks}
                  trackSetupTiming={active}
                  timingScopeKey={timingScopeKey}
                  className="max-w-md text-sm text-muted-foreground"
                />
              </div>
            ) : (
              <PuppyGreeting machine={machine} onPick={(prompt) => { if (!composerLocked) void send(prompt); }} />
            )
          ) : null}
          {turns.map((turn, index) => (
            <ChatTranscriptRowErrorBoundary key={turn.id} resetKey={turn.id}>
              <PuppyChatMessage
                turn={turn}
                live={busy && index === turns.length - 1 && turn.role === "assistant"}
                stage={stage}
                elapsedSeconds={elapsedSeconds}
                machine={machine}
                onRetry={!composerLocked && turn.failure?.retryable && turn.id === retryableId ? () => void send(turn.text, turn.id) : undefined}
              />
            </ChatTranscriptRowErrorBoundary>
          ))}
          {turns.length > 0 && pairingMode ? (
            <div className="mt-4 flex justify-center rounded-2xl border border-border/60 bg-foreground/[0.02] px-4 py-5 text-center">
              <PuppyPairingCard
                active={active}
                mode={pairingMode}
                checking={connection.checking}
                checkNote={connection.note}
                onCheckConnection={() => void connection.check()}
                trustedDevicesLink={pairingLinks}
                className="max-w-md text-sm text-muted-foreground"
              />
            </div>
          ) : null}
          {pendingForDevice.length > 0 ? (
            <p className="mt-4 text-xs text-muted-foreground" data-testid="puppy-revocation-pending">
              Removing this computer&apos;s access. It takes effect the next time your agent checks in.
            </p>
          ) : null}
        </div>
      </div>
      {active && away && turns.length > 0 ? (
        <AgentDockExtrasPortal enabled={sharedDock} active={active}>
          <div className={cn("pointer-events-none flex w-full justify-center", sharedDock && "one-card-swap-enter absolute inset-x-0 bottom-full z-20 mx-auto mb-[var(--agent-chat-jump-gap)]")}>
            <button type="button" onClick={jump} className={CHAT_JUMP_CLASSNAME}>
              Jump to latest <ChevronDown className="h-4 w-4" aria-hidden />
            </button>
          </div>
        </AgentDockExtrasPortal>
      ) : null}
      <AgentDockPortal enabled={sharedDock} active={active} visible>
        <PuppyComposer
          embedded={sharedDock}
          active={active}
          disabled={composerLocked}
          busy={busy}
          stopping={stage === "stopping"}
          referenceAttachments={referenceAttachments}
          onClearReferenceAttachments={onClearReferenceAttachments}
          leadingControls={leadingControls}
          onSend={(message) => void send(message)}
          onStop={stopTurn}
        />
      </AgentDockPortal>
    </div>
  );
}
