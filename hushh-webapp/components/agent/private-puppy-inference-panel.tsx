"use client";

import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { Check, Copy, Laptop, Loader2 } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useCopyConfirmation } from "@/components/agent/chat-markdown-link";
import { PuppyComposer, PuppyControlRibbon } from "@/components/agent/puppy-chat-controls";

import { useAuth } from "@/lib/firebase";
import { useVault } from "@/lib/vault/vault-context";
import { usePuppyLink } from "@/lib/hermes/use-puppy-link";
import {
  buildProfilePaneHref,
  openProfilePane,
  type ProfilePaneLocation,
} from "@/lib/navigation/profile-pane";
import { ApiService } from "@/lib/services/api-service";
import { PUPPY_ONE_INSTALL_URL, refreshPuppyLink } from "@/lib/services/puppy-one-service";
import { PodMemoryConsentRow } from "@/components/agent/pod-memory-consent-row";
import { PuppyChatMessage } from "@/components/agent/puppy-chat-message";
import { PuppyRemoteModelPicker, type PuppyMachineState } from "@/components/agent/puppy-remote-model-picker";
import { puppyMachineNoun } from "@/lib/agent/puppy-turn-copy";
import { usePuppyTurn, type PuppyChatModel, type PuppyChatTurn } from "@/lib/agent/use-puppy-turn";
import { podMemoryConsentPhrase, usePodMemoryConsentWord } from "@/lib/agent/use-pod-memory-consent-word";
import { pendingRevocations, type PendingRevocation } from "@/lib/services/owner-pod-endpoint";
import { cn } from "@/lib/utils";
import { AgentDockPortal } from "@/components/agent/agent-dock";

const SUGGESTIONS = ["What do you remember about me?", "Help me plan my day", "Draft a short thank-you note"];
const CONNECT_COMMAND = "/hussh-one connect";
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

/** How close to the bottom still counts as "following along". */
const PINNED_SLACK_PX = 48;

function scrollToBottom(node: HTMLDivElement | null) {
  if (node) node.scrollTop = node.scrollHeight;
}

/**
 * Keep the newest words in view while the owner is reading along, and leave
 * them alone once they scroll up to reread. A new question always jumps down.
 */
function useFollowBottom(turns: PuppyChatTurn[], stage: string) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  const lastTurn = turns[turns.length - 1];
  // Keyed on the newest question, not the count: a retry swaps one exchange
  // for another without changing the length and must still come into view.
  const newestQuestion = lastQuestionId(turns);
  useEffect(() => {
    pinned.current = true;
    scrollToBottom(scroller.current);
  }, [newestQuestion]);
  useEffect(() => {
    if (pinned.current) scrollToBottom(scroller.current);
  }, [lastTurn?.text, lastTurn?.thinking, stage]);
  const onScroll = () => {
    const node = scroller.current;
    if (node) pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight <= PINNED_SLACK_PX;
  };
  return { scroller, onScroll };
}

/** Only the newest question may be asked again, so a retry never reorders the chat. */
function lastQuestionId(turns: PuppyChatTurn[]): string | null {
  return turns.findLast((turn) => turn.role === "user")?.id ?? null;
}

type PuppySetupState =
  | "checking"
  | "unlinked"
  | "revoked"
  | "access-disabled"
  | "unavailable";

function PuppyPairingGuide({
  state,
  compact = false,
  checking,
  checkNote,
  onCheckConnection,
}: {
  state: PuppySetupState;
  compact?: boolean;
  checking: boolean;
  checkNote: string;
  onCheckConnection: () => void;
}) {
  const pathname = usePathname() || "/";
  const searchParams = useSearchParams();
  const trustedDevicesHref = buildProfilePaneHref(pathname, searchParams, TRUSTED_DEVICES);
  const { copied, copy: handleCopyCommand } = useCopyConfirmation(CONNECT_COMMAND);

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

  const isRevoked = state === "revoked";
  const isAccessDisabled = state === "access-disabled";
  const isUnavailable = state === "unavailable";
  const isChecking = state === "checking";

  const heading = isRevoked
    ? "Reconnect Puppy on your Mac"
    : isAccessDisabled
      ? "Enable Puppy on your Mac"
      : isUnavailable
        ? "Couldn't verify Puppy connection"
        : isChecking
          ? "Checking Puppy connection…"
          : "Connect Puppy on your Mac";

  const summary = isRevoked
    ? "This computer was unlinked from your account. Pair it again to resume local replies."
    : isAccessDisabled
      ? "Your Mac is paired, but Puppy access is turned off. Enable it in Trusted devices to start chatting."
      : isUnavailable
        ? "We couldn't confirm that your Mac is paired and enabled for Puppy right now."
        : isChecking
          ? "Verifying that your Mac is paired and Puppy access is enabled."
          : "Pair a trusted Mac to run local models through your private pod.";

  if (compact) {
    return (
      <div
        className="mt-4 rounded-2xl border border-border/60 bg-foreground/[0.02] p-4 text-left text-xs leading-5 text-muted-foreground"
        data-testid="puppy-reconnect-banner"
        role="status"
      >
        <p className="text-sm font-semibold text-foreground">{heading}</p>
        <p className="mt-1">{summary}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {!isAccessDisabled && !isUnavailable ? (
            <>
              <code className="rounded-md bg-foreground/[0.06] px-2 py-1 font-mono text-[11px] text-foreground">
                {CONNECT_COMMAND}
              </code>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() => void handleCopyCommand()}
              >
                {copied ? <Check className="mr-1 size-3.5" aria-hidden /> : <Copy className="mr-1 size-3.5" aria-hidden />}
                {copied ? "Copied" : "Copy command"}
              </Button>
            </>
          ) : null}
          <a
            href={trustedDevicesHref}
            onClick={openTrustedDevices}
            className="text-xs font-medium text-foreground underline underline-offset-2 hover:opacity-80"
          >
            Trusted devices
          </a>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={checking}
            onClick={onCheckConnection}
          >
            {checking ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden /> : null}
            {checking ? "Checking…" : "Check connection"}
          </Button>
        </div>
        {checkNote ? (
          <p className="mt-2 text-xs text-muted-foreground">{checkNote}</p>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-4 px-4 py-8"
      data-testid="puppy-pairing-guide"
    >
      <div className="flex flex-col items-center gap-2 text-center">
        <Laptop className="size-8 text-[color:var(--app-accent)]" aria-hidden />
        <p className="text-base font-semibold">{heading}</p>
        <p className="text-sm leading-6 text-muted-foreground">{summary}</p>
      </div>

      <ol className="w-full space-y-2.5 rounded-2xl border border-border/60 bg-foreground/[0.02] p-4 text-left text-xs leading-5 text-muted-foreground">
        <li className="flex items-start gap-2.5">
          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-foreground/[0.08] text-[11px] font-semibold text-foreground">
            1
          </span>
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="text-foreground">
              {isRevoked
                ? "On that Mac, run the pairing command to link it again:"
                : isAccessDisabled
                  ? "Your Mac is already paired."
                  : "Install Puppy on your Mac, then run the pairing command:"}
            </p>
            {!isAccessDisabled ? (
              <div className="flex flex-wrap items-center gap-2">
                <code className="rounded-md bg-foreground/[0.06] px-2 py-1 font-mono text-[11px] text-foreground">
                  {CONNECT_COMMAND}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => void handleCopyCommand()}
                >
                  {copied ? <Check className="mr-1 size-3.5" aria-hidden /> : <Copy className="mr-1 size-3.5" aria-hidden />}
                  {copied ? "Copied" : "Copy command"}
                </Button>
                {!isRevoked ? (
                  <a
                    href={PUPPY_ONE_INSTALL_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-medium text-foreground underline underline-offset-2 hover:opacity-80"
                  >
                    Get Puppy on GitHub
                  </a>
                ) : null}
              </div>
            ) : null}
          </div>
        </li>
        <li className="flex items-start gap-2.5">
          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-foreground/[0.08] text-[11px] font-semibold text-foreground">
            2
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-foreground">
              Open{" "}
              <a
                href={trustedDevicesHref}
                onClick={openTrustedDevices}
                className="font-medium underline underline-offset-2 hover:opacity-80"
              >
                Trusted devices
              </a>
              , confirm your Mac checked in, and turn on Enable Puppy.
            </p>
          </div>
        </li>
        <li className="flex items-start gap-2.5">
          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-foreground/[0.08] text-[11px] font-semibold text-foreground">
            3
          </span>
          <p className="min-w-0 flex-1 text-foreground">
            Check connection below. Replies run only on your paired Mac&apos;s local model and never silently fall back to cloud AI.
          </p>
        </li>
      </ol>

      <div className="flex flex-col items-center gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={checking}
          onClick={onCheckConnection}
        >
          {checking ? <Loader2 className="mr-2 size-4 animate-spin" aria-hidden /> : null}
          {checking ? "Checking…" : "Check connection"}
        </Button>
        {checkNote ? (
          <p className="text-center text-xs text-muted-foreground" role="status">
            {checkNote}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function PuppyGreeting({ machine, onPick }: { machine: string; onPick: (prompt: string) => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-8 text-center" data-testid="puppy-greeting">
      <Laptop className="size-8 text-[color:var(--app-accent)]" aria-hidden />
      <div className="space-y-1">
        <p className="text-base font-semibold">Hi, I&apos;m Puppy One</p>
        <p className="max-w-sm text-sm leading-6 text-muted-foreground">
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
  className,
  conversationId = "puppy-private-relay",
  accessory,
  composerDisabled = false,
  active = true,
  sharedDock = false,
}: {
  className?: string;
  conversationId?: string;
  /** A control that shares the header row, such as the machine readings sheet. */
  accessory?: ReactNode;
  composerDisabled?: boolean;
  active?: boolean;
  sharedDock?: boolean;
}) {
  const { userId } = useAuth();
  const { vaultOwnerToken } = useVault();
  const link = usePuppyLink();
  const [chatModel, setChatModel] = useState<PuppyChatModel>(null);
  const machine = puppyMachineNoun(link?.device?.name);
  const { turns, busy, stage, elapsedSeconds, send, stop } = usePuppyTurn({ conversationId, chatModel, machine });
  const hushhId = useActiveAgentId(userId);
  const pending = usePendingRevocations(userId, `${link?.state ?? ""}:${link?.device?.id ?? ""}`);
  const pendingForDevice = pending.filter((item) => !link?.device?.id || item.subjectId === link.device.id);
  const machineState: PuppyMachineState = link?.state === "live" || link?.state === "quiet" ? link.state : "unavailable";
  const { scroller, onScroll } = useFollowBottom(turns, stage);
  const retryableId = busy ? null : lastQuestionId(turns);
  // Re-read the memory grant each time the menu that changes it closes.
  const [menuCloses, setMenuCloses] = useState(0);
  const memoryWord = usePodMemoryConsentWord(hushhId, menuCloses);

  const pairedDeviceId =
    link?.state === "live" || link?.state === "quiet" ? (link.device?.id ?? null) : null;
  const accessKey =
    pairedDeviceId && vaultOwnerToken ? `${userId ?? ""}:${pairedDeviceId}:${vaultOwnerToken}` : "";
  const [accessResult, setAccessResult] = useState<{
    key: string;
    status: "enabled" | "disabled" | "unavailable";
  } | null>(null);
  const [checkingConnection, setCheckingConnection] = useState(false);
  const [checkNote, setCheckNote] = useState("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!accessKey || !pairedDeviceId || !vaultOwnerToken) return;
    let cancelled = false;
    void ApiService.getPuppyAccess(pairedDeviceId, vaultOwnerToken)
      .then((enabled) => {
        if (cancelled) return;
        setAccessResult({ key: accessKey, status: enabled ? "enabled" : "disabled" });
        if (enabled) setCheckNote("");
      })
      .catch(() => {
        if (!cancelled) setAccessResult({ key: accessKey, status: "unavailable" });
      });
    return () => {
      cancelled = true;
    };
  }, [accessKey, pairedDeviceId, vaultOwnerToken]);

  const handleCheckConnection = useCallback(async () => {
    setCheckingConnection(true);
    setCheckNote("");
    try {
      const next = await refreshPuppyLink();
      if (!mountedRef.current) return;
      if (!next || next.state === "unlinked" || next.state === "revoked") {
        setCheckNote(
          "No paired Mac found yet. Finish /hussh-one connect on your Mac, then check again.",
        );
        return;
      }
      if (next.state === "unavailable") {
        setCheckNote("Couldn't check your Puppy link right now. Try again in a moment.");
        return;
      }
      const nextDeviceId = next.device?.id ?? null;
      if (!nextDeviceId) {
        setCheckNote(
          "No paired Mac found yet. Finish /hussh-one connect on your Mac, then check again.",
        );
        return;
      }
      if (!vaultOwnerToken) return;
      const nextKey = `${userId ?? ""}:${nextDeviceId}:${vaultOwnerToken}`;
      try {
        const enabled = await ApiService.getPuppyAccess(nextDeviceId, vaultOwnerToken);
        if (!mountedRef.current) return;
        setAccessResult({ key: nextKey, status: enabled ? "enabled" : "disabled" });
        if (!enabled) {
          setCheckNote(
            "Your Mac is paired, but Puppy access isn't enabled yet. Turn on Enable Puppy in Trusted devices, then check again.",
          );
        }
      } catch {
        if (!mountedRef.current) return;
        setAccessResult({ key: nextKey, status: "unavailable" });
        setCheckNote("Couldn't check your Puppy access right now. Try again in a moment.");
      }
    } catch {
      if (mountedRef.current) {
        setCheckNote("Couldn't check your Puppy link right now. Try again in a moment.");
      }
    } finally {
      if (mountedRef.current) setCheckingConnection(false);
    }
  }, [userId, vaultOwnerToken]);

  // Keep setup/reconnect active until both Mac pairing and Puppy access are verified.
  const setupState: PuppySetupState | null = !link
    ? "checking"
    : link.state === "unlinked" || link.state === "revoked" || link.state === "unavailable"
      ? link.state
      : !pairedDeviceId
        ? "unlinked"
        : !vaultOwnerToken
          ? null
          : accessResult?.key !== accessKey
            ? "checking"
            : accessResult.status === "enabled"
              ? null
              : accessResult.status === "disabled"
                ? "access-disabled"
                : "unavailable";
  const composerLocked = composerDisabled || !active || setupState !== null;

  return (
    // One's chat tokens (bubble greys) apply here too, also on /one/puppy,
    // which sits outside the workspace that normally scopes them.
    <div data-one-chat-surface className={cn("flex min-h-0 flex-1 flex-col", className)}>
      <PuppyControlRibbon accessory={accessory}>
        <PuppyRemoteModelPicker
          hushhId={hushhId}
          deviceId={link?.device?.id ?? null}
          vaultOwnerToken={vaultOwnerToken ?? null}
          chatModel={chatModel?.model ?? null}
          active={!composerLocked}
          busy={busy}
          hasTurns={turns.length > 0}
          machineState={machineState}
          machine={machine}
          lastKnownModel={link?.device?.heartbeat?.current_model ?? null}
          onChatModel={(model, catalogVersion) => setChatModel({ model, catalogVersion })}
          onGlobalModel={(previousDefault, catalog) => {
            if (!turns.length) return;
            // A global change applies to future chats. This chat keeps its
            // model even if the device removed it: the next turn refuses it
            // plainly instead of silently switching models.
            const model = chatModel?.model ?? previousDefault;
            if (model) setChatModel({ model, catalogVersion: catalog.catalogVersion });
          }}
          footer={<PodMemoryConsentRow hushhId={hushhId} className="border-b-0 px-2" />}
          memoryPhrase={hushhId ? podMemoryConsentPhrase(memoryWord) : undefined}
          onOpenChange={(open) => { if (!open) setMenuCloses((count) => count + 1); }}
        />
      </PuppyControlRibbon>
      <div ref={scroller} onScroll={onScroll} data-testid="puppy-transcript" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-1 py-4">
        {turns.length === 0 ? (
          setupState ? (
            <PuppyPairingGuide
              state={setupState}
              checking={checkingConnection}
              checkNote={checkNote}
              onCheckConnection={() => void handleCheckConnection()}
            />
          ) : (
            <PuppyGreeting machine={machine} onPick={(prompt) => { if (!composerLocked) void send(prompt); }} />
          )
        ) : null}
        <div className="flex flex-col gap-4">
          {turns.map((turn, index) => (
            <PuppyChatMessage
              key={turn.id}
              turn={turn}
              live={busy && index === turns.length - 1 && turn.role === "assistant"}
              stage={stage}
              elapsedSeconds={elapsedSeconds}
              machine={machine}
              onRetry={!composerLocked && turn.failure?.retryable && turn.id === retryableId ? () => void send(turn.text, turn.id) : undefined}
            />
          ))}
        </div>
        {turns.length > 0 && setupState && setupState !== "checking" ? (
          <PuppyPairingGuide
            compact
            state={setupState}
            checking={checkingConnection}
            checkNote={checkNote}
            onCheckConnection={() => void handleCheckConnection()}
          />
        ) : null}
        {pendingForDevice.length > 0 ? (
          <p className="mt-4 text-xs text-muted-foreground" data-testid="puppy-revocation-pending">
            Removing this computer&apos;s access. It takes effect the next time your agent checks in.
          </p>
        ) : null}
      </div>
      <AgentDockPortal enabled={sharedDock} active={active} visible>
        <PuppyComposer embedded={sharedDock} active={active} disabled={composerLocked} busy={busy} stopping={stage === "stopping"} onSend={(message) => void send(message)} onStop={stop} />
      </AgentDockPortal>
    </div>
  );
}
