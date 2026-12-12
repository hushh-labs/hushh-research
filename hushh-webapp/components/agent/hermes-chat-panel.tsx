"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { readNativeAdkTurn } from "@/lib/a2ui/native-adk-visual-stream";
import { containsSecretSpan } from "@/lib/pkm/secret-patterns";
import { Check, Copy, Loader2, Send, StopSquare } from "@/components/icons";
import { Button } from "@/components/ui/button";

import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { CHAT_WELCOME_COPY_CLASSNAME, OneChatBubble } from "@/components/agent/chat-message-styles";
import { copyTextToClipboard } from "@/components/agent/chat-markdown-link";
import type { ModelSelection } from "@/components/agent/puppy-model-picker";
import { formatRelativeTime } from "@/lib/format/relative-time";
import { isLocalHost } from "@/lib/hermes/local-host";
import { usePuppyLink } from "@/lib/hermes/use-puppy-link";
import {
  buildProfilePaneHref,
  openProfilePane,
  type ProfilePaneLocation,
} from "@/lib/navigation/profile-pane";
import {
  fetchPuppyStatus,
  fetchPuppyChatStream,
  refreshPuppyLink,
  type PuppyLink,
  type PuppyStatus,
} from "@/lib/services/puppy-one-service";
import { PuppyPairingCard } from "@/components/agent/puppy-pairing-card";
import { clearPuppySetupTiming, markPuppyFirstLocalText } from "@/lib/agent/puppy-setup-timing";
import { cn } from "@/lib/utils";
import { PuppyLocalControls } from "@/components/agent/puppy-local-controls";
import { MaterialRipple } from "@/lib/morphy-ux/material-ripple";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { AgentDockPortal, useAgentDockHost } from "@/components/agent/agent-dock";
import { useNativeDockPort } from "./native-dock-port";

const TRUSTED_DEVICES: ProfilePaneLocation = {
  panel: "security",
  detail: "trusted-devices",
};

/** Per-viewer browser preference for the on-device pill ("1" or "0"). */
const ON_DEVICE_STORAGE_KEY = "hussh.puppy.on_device";

/**
 * Chat with Puppy One, the agent running on the owner's own machine.
 *
 * The server projects local text and activity onto the native chat stream.
 *
 * The loopback key never reaches this component. It talks only to our own
 * origin; a Next route handler on this machine holds the key.
 */

interface PuppyTurn {
  id: string;
  /**
   * "notice" is the panel speaking, not the agent. It exists because the
   * model-switch line used to be written as an assistant turn, and once
   * assistant turns render markdown and carry a copy button an app-authored
   * sentence starts presenting as something the agent said, on the one
   * surface whose whole claim is who answered and where.
   */
  role: "user" | "assistant" | "notice";
  text: string;
  activity?: string[];
}

export function HermesChatPanel({
  className,
  active = true,
  sharedDock = false,
  composerDisabled = false,
  accessory,
}: {
  className?: string;
  /**
   * Whether this panel is the surface on screen.
   *
   * The workspace keeps Puppy mounted and hidden so a slow local answer is not
   * destroyed by a glance at One, so `active` is what stops a hidden panel
   * becoming a permanent poller. It gates TIMERS only: the send path, the
   * stream callbacks and `turns` keep running while hidden, because an
   * in-flight turn finishing into a hidden panel and waiting there is the
   * entire point.
   */
  active?: boolean;
  /** Presentation only: Puppy retains its own draft and guarded send owner. */
  sharedDock?: boolean;
  composerDisabled?: boolean;
  accessory?: ReactNode;
}) {
  const timingScopeId = useId();
  const [status, setStatus] = useState<PuppyStatus | null>(null);
  const [turns, setTurns] = useState<PuppyTurn[]>([]);
  const [draft, setDraft] = useState("");
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const dockHost = useAgentDockHost();
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor || !active) return;
    editor.style.height = "0px";
    const ceiling = Number.parseFloat(getComputedStyle(editor).maxHeight);
    editor.style.height = `${Math.max(44, Math.min(editor.scrollHeight, Number.isFinite(ceiling) ? ceiling : 160))}px`;
  }, [draft, active, dockHost]);
  const [sending, setSending] = useState(false);
  // The on-device pill is a per-viewer preference, so it survives a reload:
  // a toggle that silently reset to "on-device" on every mount told the user
  // one thing and sent the turn somewhere else. Storage can be unavailable
  // (private window, blocked site data), so every access is guarded and the
  // default stays on-device.
  const [onDevice, setOnDeviceState] = useState(true);
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(ON_DEVICE_STORAGE_KEY);
      if (stored === "0") setOnDeviceState(false);
    } catch {
      /* storage unavailable: keep the on-device default */
    }
  }, []);
  const setOnDevice = useCallback((update: boolean | ((value: boolean) => boolean)) => {
    setOnDeviceState((value) => {
      const next = typeof update === "function" ? update(value) : update;
      try {
        window.localStorage.setItem(ON_DEVICE_STORAGE_KEY, next ? "1" : "0");
      } catch {
        /* storage unavailable: the choice still applies to this session */
      }
      return next;
    });
  }, []);
  const [error, setError] = useState("");
  const [checkingConnection, setCheckingConnection] = useState(false);
  const [checkNote, setCheckNote] = useState("");
  const sessionRef = useRef<string>("");
  const endRef = useRef<HTMLDivElement | null>(null);
  // Which assistant turn is streaming right now, so only that one is a live
  // region. `sending` is panel-wide and would re-announce older answers.
  const [streamingId, setStreamingId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const turnRef = useRef<AbortController | null>(null);
  const cancelledRef = useRef(false);
  const [stopping, setStopping] = useState(false);
  const stop = () => {
    if (!turnRef.current || cancelledRef.current) return;
    cancelledRef.current = true;
    setStopping(true);
    clearPuppySetupTiming(timingScopeId);
    turnRef.current.abort();
  };
  const refreshSeqRef = useRef(0);
  const statusSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshSeqRef.current += 1;
      statusSeqRef.current += 1;
      turnRef.current?.abort();
      clearPuppySetupTiming(timingScopeId);
    };
  }, [timingScopeId]);

  // One's record of the machine comes from the shared store, so this panel
  // and the strip above it change in the same moment. Deliberately NOT tied
  // to the bridge read: the loopback gateway answers in under a second and
  // the backend list can take a minute when One is slow, and awaiting both
  // together held a connected agent hostage to a hung backend.
  const link = usePuppyLink();
  useEffect(() => {
    setCheckNote("");
  }, [link?.state, link?.device?.id]);
  const pathname = usePathname() || "/";
  const searchParams = useSearchParams();
  const trustedDevicesHref = buildProfilePaneHref(
    pathname,
    searchParams,
    TRUSTED_DEVICES,
  );
  // A plain click opens the pane as a step away from THIS chat, so the pane's
  // Back returns here. Followed as an ordinary link it landed with no origin,
  // and Back fell through to the detail's static parent (Security), a screen
  // the person never came from. Modified clicks keep the browser's own
  // behaviour (new tab, new window), which is what the href is for.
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

  const loadStatus = useCallback(async () => {
    const statusSeq = ++statusSeqRef.current;
    // Through the service layer, not a raw fetch: not-running is an ordinary
    // state and every surface should render the same one.
    const next = await fetchPuppyStatus();
    if (!mountedRef.current || statusSeqRef.current !== statusSeq) {
      return;
    }
    setStatus(next);
    if (next.connected) {
      setCheckNote("");
    }
    // A superseding poll invalidates any earlier manual check's statusSeq, so
    // release the retry button instead of leaving it disabled.
    setCheckingConnection(false);
  }, []);

  const handleCheckConnection = useCallback(async () => {
    if (checkingConnection) return;
    const refreshSeq = ++refreshSeqRef.current;
    const statusSeq = ++statusSeqRef.current;
    const isCurrentRefresh = () =>
      mountedRef.current && refreshSeqRef.current === refreshSeq;
    const isCurrentStatus = () =>
      isCurrentRefresh() && statusSeqRef.current === statusSeq;

    setCheckingConnection(true);
    setCheckNote("");
    // Start both reads together, then apply the local bridge result as soon as
    // it lands so a slow or hung remote link check never delays a healthy Mac.
    const linkPromise = refreshPuppyLink();
    const statusPromise = fetchPuppyStatus();

    let nextStatus: PuppyStatus;
    try {
      nextStatus = await statusPromise;
    } catch {
      void linkPromise.catch(() => undefined);
      if (isCurrentStatus()) {
        setCheckNote("Could not check connection right now.");
      }
      if (isCurrentRefresh()) setCheckingConnection(false);
      return;
    }

    if (!isCurrentStatus()) {
      void linkPromise.catch(() => undefined);
      if (isCurrentRefresh()) setCheckingConnection(false);
      return;
    }

    setStatus(nextStatus);
    if (nextStatus.connected) {
      setCheckNote("");
      setCheckingConnection(false);
      void linkPromise.catch(() => undefined);
      return;
    }

    try {
      const nextLink = await linkPromise;
      if (!isCurrentStatus()) return;
      if (nextLink.state === "live" && nextLink.device) {
        setCheckNote(`Found ${nextLink.device.name}, waiting for local bridge.`);
      } else if (nextLink.state === "quiet" && nextLink.device) {
        setCheckNote(`Found ${nextLink.device.name}, waiting for it to check in.`);
      } else if (nextLink.state === "revoked") {
        setCheckNote("This Mac is still unlinked. Enter /hussh-one connect in Hermes on your Mac first.");
      } else if (nextLink.state === "unlinked") {
        setCheckNote("No linked Mac found yet. Enter /hussh-one connect in Hermes on your Mac first.");
      } else {
        setCheckNote("Could not reach Agent One yet. Try again in a moment.");
      }
    } catch {
      if (isCurrentStatus()) {
        setCheckNote("Could not check connection right now.");
      }
    } finally {
      if (isCurrentRefresh()) setCheckingConnection(false);
    }
  }, [checkingConnection]);

  useEffect(() => {
    if (!active) return;
    void loadStatus();
    const timer = setInterval(() => void loadStatus(), 30_000);
    return () => clearInterval(timer);
  }, [active, loadStatus]);

  useEffect(() => {
    // `block: "nearest"` and not the default "start": on `/one/puppy` the
    // panel sits in the page's own scroll root, and every streamed delta
    // scrolling an ancestor yanks the whole page under the reader.
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [turns, sending]);

  const applyModel = useCallback(
    (selection: ModelSelection) => {
      // Hermes applies a model assignment to new sessions only. Keeping the
      // current session would leave the header naming one model while another
      // answered, so the session is dropped and the switch is stated in the
      // transcript rather than happening invisibly.
      sessionRef.current = "";
      setOnDevice(selection.onDevice);
      setStatus((prior) =>
        prior ? { ...prior, model: selection.model } : prior,
      );
      setTurns((prior) => [
        ...prior,
        {
          id: `sys-${Date.now()}`,
          role: "notice",
          text: selection.onDevice
            ? `Switched to ${selection.model} on this machine. Starting a new session.`
            : `Switched to ${selection.model}. This model runs off this machine. Starting a new session.`,
        },
      ]);
    },
    [setOnDevice],
  );

  const togglePin = useCallback(() => {
    // Hermes applies provider/model at SESSION creation, so flipping the pin
    // mid-session would leave the pill claiming one thing while the session
    // already running answers another. The same treatment `applyModel` gives a
    // model change: drop the session, and say so rather than changing where
    // answers come from invisibly.
    // Computed outside the state updater, not inside it: an updater must stay
    // pure, and React can call it twice.
    const next = !onDevice;
    sessionRef.current = "";
    setOnDevice(next);
    setTurns((prior) => [
      ...prior,
      {
        id: `sys-${Date.now()}`,
        role: "notice",
        text: next
          ? "Pinned to this machine. Starting a new session."
          : "Unpinned from this machine, so a model that runs off it may answer. Starting a new session.",
      },
    ]);
  }, [onDevice, setOnDevice]);

  async function send(committedText = draft) {
    const message = committedText.trim();
    if (!active || composerDisabled || !connected || !message || turnRef.current) return;
    // A secret never reaches a model, on this device or in the cloud. Puppy
    // has no vault-backed Secrets writer, so it keeps the draft and says so;
    // One's composer is where a secret is kept (lib/pkm/secret-span-guard.ts).
    if (containsSecretSpan(message)) {
      setError("That message holds a secret, so it stayed on this device and was not sent. Send it to One to keep it in Secrets.");
      return;
    }
    setDraft("");
    setError("");
    cancelledRef.current = false;
    setStopping(false);
    setSending(true);
    const controller = new AbortController();
    turnRef.current = controller;

    const assistantId = `a-${Date.now()}`;
    setStreamingId(assistantId);
    setTurns((prior) => [
      ...prior,
      { id: `u-${Date.now()}`, role: "user", text: message },
      { id: assistantId, role: "assistant", text: "", activity: [] },
    ]);

    const pinnedOnDevice = onDevice;
    try {
      const response = await fetchPuppyChatStream({
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ message, sessionId: sessionRef.current, onDevice: pinnedOnDevice }),
        signal: controller.signal,
      });
      const output = await readNativeAdkTurn(response, (turn) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        if (turn.sessionId) sessionRef.current = turn.sessionId;
        if (pinnedOnDevice && (turn.settledText || turn.partialText).trim()) {
          markPuppyFirstLocalText(timingScopeId);
        }
        setTurns((prior) => prior.map((entry) => entry.id === assistantId
          ? { ...entry, text: turn.settledText + turn.partialText, activity: turn.activity }
          : entry));
      });
      if (output.status !== "complete" && mountedRef.current && !controller.signal.aborted) {
        const keyRefused = output.errorCode === "PUPPY_KEY_REFUSED";
        setError(keyRefused ? "Puppy One rejected the local key." : "Puppy One could not complete that response.");
      }
    } catch {
      // A real unmount (route change, workspace close) fails quietly rather
      // than writing into a dead tree. Being HIDDEN is not an unmount, so a
      // turn started before a toggle to One still lands and waits.
      if (mountedRef.current && !cancelledRef.current) {
        setError("Puppy One is not answering on this machine.");
      }
    } finally {
      turnRef.current = null;
      if (mountedRef.current) {
        setStopping(false);
        setSending(false);
        setStreamingId(null);
      }
    }
  }

  const connected = status?.connected === true;
  // Null is "the first read has not landed", and nothing else: `fetchPuppyLink`
  // never throws and answers "unavailable" on failure. Gating on `status`
  // instead would be wrong twice. It lands before the link, so the worse
  // falsehood ("Couldn't check your Puppy One link right now.") would stay
  // painted for the whole link window; and the link store survives an unmount
  // while `status` does not, so a warm re-entry would be downgraded from a
  // true "connected · {device}" back to a guess.
  const checking = !connected && link === null;
  const nativeContext = useRef(`puppy-${crypto.randomUUID()}`);
  const nativeEditor = useRef({ text: draft, revision: 0, echo: null as string | null });
  if (nativeEditor.current.text !== draft) {
    if (nativeEditor.current.echo !== draft) nativeEditor.current.revision++;
    nativeEditor.current.text = draft; nativeEditor.current.echo = null;
  }
  useNativeDockPort("text", sharedDock && active ? {
    projection: { context: nativeContext.current, mode: "text", text: draft,
      placeholder: connected ? "Message Puppy…" : checking ? "Checking Puppy…" : composerPlaceholder(link),
      editorLabel: "Message Puppy",
      expanded: false, editable: !composerDisabled && connected && !sending,
      sendEnabled: !composerDisabled && connected && !sending && !!draft.trim(),
      micEnabled: false, cancelEnabled: sending && !stopping, recording: false, recordingReady: false,
      supportsHold: false, muted: false, attachmentRevision: 0, editorRevision: nativeEditor.current.revision, attachments: [] },
    onEdit: text => { nativeEditor.current.echo = text; setDraft(text); },
    onAction: event => event.action === "cancel" ? stop() : event.action === "send" ? send(event.text) : undefined,
  } : null);
  // The bridge, when it is connected, is the stronger claim and keeps the
  // pill. Then the pre-answer form. Only then does One's record speak.
  const pill = connected
    ? { live: true, label: status?.model ?? "connected", pending: false }
    : checking
      ? { live: false, label: "checking…", pending: true }
      : { ...describeLinkPill(link), pending: false };

  return (
    <div data-one-chat-surface className={cn("flex min-h-0 flex-1 flex-col", className)}>
      <PuppyLocalControls active={active && !composerDisabled} currentModel={status?.model ?? undefined} connected={connected} pill={pill} onDevice={onDevice}
        onTogglePin={togglePin} onApplied={applyModel} accessory={accessory} />

      {/* No inner gutter of its own: the column around the panel already
          carries One's gutters and reading measure, so a second px-4 here left
          every Puppy turn 32px narrower than the same turn in One. px-1 only
          keeps focus rings and bubble shadows off the clipping edge. */}
      <div data-testid="puppy-transcript" className="min-h-0 flex-1 overflow-y-auto px-1 pb-5">
        {/* Always mounted, so the region is in the accessibility tree before
            the run begins rather than being inserted with its own content.
            One's "Thinking" is deliberately suppressed in Puppy mode, which
            left a screen reader with nothing at all between send and answer. */}
        <p className="sr-only" role="status" aria-live="polite">
          {sending ? "Puppy One is thinking" : ""}
        </p>
        {checking ? (
          <p className={cn("flex items-center justify-center gap-2 rounded-xl border border-dashed p-6 text-center", CHAT_WELCOME_COPY_CLASSNAME)}>
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            Checking Puppy One…
          </p>
        ) : !connected && (status || link) ? (
          <PuppyLinkEmptyState
            link={link}
            status={status}
            trustedDevicesHref={trustedDevicesHref}
            onOpenTrustedDevices={openTrustedDevices}
            checkingConnection={checkingConnection}
            checkNote={checkNote}
            onCheckConnection={() => void handleCheckConnection()}
            trackSetupTiming={active && status !== null && !status.connected}
            timingScopeKey={timingScopeId}
          />
        ) : null}
        {connected && turns.length === 0 ? (
          <p className={cn("rounded-xl border border-dashed p-6 text-center", CHAT_WELCOME_COPY_CLASSNAME)}>
            {/* The pin is what makes the promise, so the promise follows the
                pin. With "any model" chosen the gateway is free to resolve a
                model that runs off this machine, and this is the largest piece
                of copy on the surface. */}
            {onDevice
              ? "Ask Puppy One. Its answers are generated on this machine, and this conversation stays separate from One."
              : "Ask Puppy One. This turn is not pinned to this machine, so a model that runs off it may answer. This conversation still stays separate from One."}
          </p>
        ) : null}
        <div className="flex flex-col gap-5">
          {turns.map((turn) => (
            <PuppyTurnView
              key={turn.id}
              turn={turn}
              streaming={turn.id === streamingId}
              sending={sending}
            />
          ))}
        </div>
        {/* role="alert": a machine refusing to answer is the one thing on this
            surface a screen reader must not have to go looking for. */}
        {error ? (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div ref={endRef} />
      </div>

      {/* The composer is One's compact pill (surface, height, radius, type
          size), not a bordered box on a divider: the small 40px field under a
          rule was the clearest sign this surface was a different, lesser app.
          16px text and a 24px line box, matching One on phones and desktop. */}
      <AgentDockPortal enabled={sharedDock} active={active} visible>
      <AgentBarSurface embedded={sharedDock} inert={composerDisabled && !sending} className={cn("agent-chat-composer-surface agent-chat-composer-compact mx-auto min-w-0 shrink-0 items-end gap-2", !sharedDock && "mt-3")}>
        <textarea
          ref={editorRef}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
          // Still disabled while checking: not knowing yet is not permission
          // to send. Only the words change.
          disabled={!active || composerDisabled || !connected || sending}
          rows={1}
          placeholder={
            connected
              ? "Ask Puppy One…"
              : checking
                ? "Checking Puppy One…"
                : composerPlaceholder(link)
          }
          aria-label="Message Puppy One"
          className="agent-chat-composer-field h-auto min-w-0 flex-1 resize-none overflow-y-auto border-0 bg-transparent text-[16px] text-foreground caret-[color:var(--app-accent)] outline-none placeholder:text-muted-foreground/70 disabled:cursor-not-allowed disabled:opacity-60 break-words [overflow-wrap:anywhere] [word-break:break-word]"
        />
        <div className="agent-chat-composer-actions flex shrink-0 items-center">
        {sending ? <ShellActionSurface type="button" data-agent-composer-action="stop"
          onClick={stop} disabled={stopping} aria-label="Stop" title="Stop"
          className="text-[color:var(--app-accent-fg)]">
          <StopSquare className="size-3.5" aria-hidden />
        </ShellActionSurface> : <ShellActionSurface
          type="button"
          data-agent-composer-action="send"
          className="text-[color:var(--app-accent-fg)] disabled:text-muted-foreground"
          onClick={() => void send()}
          disabled={!active || composerDisabled || !connected || sending || !draft.trim()}
          aria-label="Send to Puppy One"
        >
          <Send className="size-4" />
        </ShellActionSurface>}
        </div>
      </AgentBarSurface>
      </AgentDockPortal>
    </div>
  );
}

/**
 * One turn, in the same grammar One's transcript uses.
 *
 * Both roles use One's shared bubble and the assistant uses its shared
 * markdown renderer, because a Puppy answer arriving as literal
 * `**bold**` and unrendered fences made the on-device tier read as the
 * half-finished half of the app. The user half keeps `whitespace-pre-wrap`:
 * parsing what the owner typed as markdown would eat their asterisks. A
 * "notice" is the panel speaking and gets neither bubble, markdown nor copy,
 * so it can never be mistaken for the agent's own words.
 */
function PuppyTurnView({
  turn,
  streaming,
  sending,
}: {
  turn: PuppyTurn;
  streaming: boolean;
  sending: boolean;
}) {
  const [copied, setCopied] = useState(false);

  if (turn.role === "notice") {
    return (
      <p className="motion-step-enter text-center text-[11px] text-muted-foreground">
        {turn.text}
      </p>
    );
  }

  if (turn.role === "user") {
    return (
      <div className="motion-step-enter flex w-full justify-end">
        <OneChatBubble tone="user" className="max-w-[90%] whitespace-pre-wrap break-words sm:max-w-[min(76%,42rem)]">
          {turn.text}
        </OneChatBubble>
      </div>
    );
  }

  return (
    <div className="motion-step-enter flex w-full flex-col items-start">
      <OneChatBubble
        tone="assistant"
        // Only the turn actually streaming is a live region.
        aria-live={streaming ? "polite" : undefined}
        className="min-w-0 max-w-[90%] sm:max-w-[min(82%,48rem)]"
      >
        {turn.activity && turn.activity.length > 0 ? (
          <p className="mb-1.5 text-[11px] text-muted-foreground">
            {turn.activity.join(" · ")}
          </p>
        ) : null}
        {turn.text ? <AgentMarkdown text={turn.text} /> : null}
        {sending && !turn.text ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        ) : null}
      </OneChatBubble>
      {turn.text && !streaming ? (
        <button
          type="button"
          onClick={() => {
            void copyTextToClipboard(turn.text)
              .then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1400);
              })
              .catch(() => undefined);
          }}
          aria-label="Copy answer"
          className="relative ml-1 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
        >
          {copied ? (
            <Check className="size-3" aria-hidden />
          ) : (
            <Copy className="size-3" aria-hidden />
          )}
          {copied ? "Copied" : "Copy"}
          <MaterialRipple variant="none" effect="glass" />
        </button>
      ) : null}
    </div>
  );
}

/**
 * What the disabled composer says when the bridge is not the one answering.
 *
 * It must agree with the pill and the empty state above it. The old fixed
 * "Puppy One is not connected" sat under a green "connected · {device}" pill,
 * which is the one contradiction this surface exists to avoid.
 */
function composerPlaceholder(link: PuppyLink | null): string {
  if (link?.state === "live" && link.device) {
    return `Chat with Puppy One from ${link.device.name}`;
  }
  if (link?.state === "quiet" && link.device) {
    // Hedged to the same strength as the body copy, which says the machine
    // "may be" asleep. A flat "is asleep or offline" beside a "may be" is two
    // confidences about one fact on one screen.
    return link.device.lastHeartbeatAt === null
      ? `Puppy One on ${link.device.name} has not reported yet`
      : `Puppy One on ${link.device.name} is quiet right now`;
  }
  if (link?.state === "unlinked" || link?.state === "revoked") {
    return "Connect Puppy One to start";
  }
  return "Puppy One is not connected";
}

/** "seen 3 minutes ago", or null when the device has never reported. */
function seenRelative(link: PuppyLink): string | null {
  const at = link.device?.lastHeartbeatAt ?? null;
  if (at === null) return null;
  return formatRelativeTime(at, Date.now()) || null;
}

/**
 * The header pill when the bridge is not the one answering.
 *
 * Green means "a machine is reporting to One right now" and nothing weaker:
 * a quiet device and an unknown link share the muted form, so the colour
 * that promises a live agent is never spent on a guess.
 */
function describeLinkPill(link: PuppyLink | null): {
  live: boolean;
  label: string;
} {
  if (link?.state === "live" && link.device) {
    return { live: true, label: `connected · ${link.device.name}` };
  }
  if (link?.state === "quiet") {
    const seen = seenRelative(link);
    if (seen) return { live: false, label: `last seen ${seen}` };
  }
  return { live: false, label: "not connected" };
}

/**
 * What a person sees when the bridge on THIS server is not connected.
 *
 * Driven by One's own record of the owner's machine, because that is the fact
 * the person came for. The bridge's own message is a developer's hint about
 * a server-side env key, and it is meaningless on a deployed origin, where the
 * server is a container and not anyone's Mac: it renders only on localhost,
 * and then only as a second line under the real state.
 */
function PuppyLinkEmptyState({
  link,
  status,
  trustedDevicesHref,
  onOpenTrustedDevices,
  checkingConnection,
  checkNote,
  onCheckConnection,
  trackSetupTiming,
  timingScopeKey,
}: {
  link: PuppyLink | null;
  /** Null while the bridge read is still out: the link alone can carry it. */
  status: PuppyStatus | null;
  trustedDevicesHref: string;
  onOpenTrustedDevices: (event: MouseEvent<HTMLAnchorElement>) => void;
  checkingConnection: boolean;
  checkNote: string;
  onCheckConnection: () => void;
  trackSetupTiming: boolean;
  timingScopeKey: string;
}) {
  const developerHint = isLocalHost() ? status?.message?.trim() || null : null;
  return (
    <div className={cn("space-y-3 rounded-xl border border-dashed p-6 text-center", CHAT_WELCOME_COPY_CLASSNAME)}>
      <PuppyLinkCopy
        link={link}
        trustedDevicesHref={trustedDevicesHref}
        onOpenTrustedDevices={onOpenTrustedDevices}
        checkingConnection={checkingConnection}
        checkNote={checkNote}
        onCheckConnection={onCheckConnection}
        trackSetupTiming={trackSetupTiming}
        timingScopeKey={timingScopeKey}
      />
      {developerHint ? (
        <p className="mt-3 text-[11px] text-muted-foreground/80">
          {developerHint}
        </p>
      ) : null}
    </div>
  );
}

function ConnectionRetryControls({
  checkingConnection,
  checkNote,
  onCheckConnection,
  trustedDevices,
}: {
  checkingConnection: boolean;
  checkNote: string;
  onCheckConnection: () => void;
  trustedDevices: ReactNode;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={checkingConnection}
          onClick={onCheckConnection}
        >
          {checkingConnection ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden /> : null}
          {checkingConnection ? "Checking…" : "Check connection"}
        </Button>
        {trustedDevices}
      </div>
      {checkNote ? (
        <p role="status" className="text-xs text-muted-foreground">
          {checkNote}
        </p>
      ) : null}
    </>
  );
}

function PuppyLinkCopy({
  link,
  trustedDevicesHref,
  onOpenTrustedDevices,
  checkingConnection,
  checkNote,
  onCheckConnection,
  trackSetupTiming,
  timingScopeKey,
}: {
  link: PuppyLink | null;
  trustedDevicesHref: string;
  onOpenTrustedDevices: (event: MouseEvent<HTMLAnchorElement>) => void;
  checkingConnection: boolean;
  checkNote: string;
  onCheckConnection: () => void;
  trackSetupTiming: boolean;
  timingScopeKey: string;
}) {
  const trustedDevices = (
    <Link
      href={trustedDevicesHref}
      onClick={onOpenTrustedDevices}
      className="underline underline-offset-2 hover:text-foreground"
    >
      Trusted devices
    </Link>
  );

  if (link?.state === "live" && link.device) {
    const model = link.device.heartbeat?.current_model?.trim();
    const seen = seenRelative(link);
    return (
      <div className="space-y-3">
        <p>
          {/* The model is the one the machine has CONFIGURED, as it reported
              it. "running" would claim it is loaded, which One cannot see. */}
          Puppy One is connected to your account on {link.device.name}
          {model ? ` · ${model}` : ""}
          {seen ? ` · seen ${seen}` : ""}. Chat here works from that machine.
        </p>
        <ConnectionRetryControls
          checkingConnection={checkingConnection}
          checkNote={checkNote}
          onCheckConnection={onCheckConnection}
          trustedDevices={trustedDevices}
        />
      </div>
    );
  }

  if (link?.state === "quiet" && link.device) {
    const seen = seenRelative(link);
    // A device that has NEVER reported is not asleep: it is trusted and
    // either older than the heartbeat or between connecting and its first
    // push. Saying "offline" about it would be a guess dressed as a fact.
    return (
      <div className="space-y-3">
        {seen ? (
          <p>
            {/* The human action leads and the slash command is the fallback,
                because the state being explained is precisely the one in which
                that machine is not available to type into. No promise of
                recovery: quiet also covers a stopped gateway, no network, and
                an expired device login One cannot see from a deployed
                origin. */}
            Puppy One on {link.device.name} was last seen {seen}. It answers
            only while that Mac is on and awake, so waking it is the first
            thing to try. If it stays quiet after that, run{" "}
            <code className="font-mono text-[0.85em]">/hussh-one status</code>{" "}
            on that machine.
          </p>
        ) : (
          <p>
            Puppy One on {link.device.name} is trusted but has not reported
            yet. On that machine, run{" "}
            <code className="font-mono text-[0.85em]">/hussh-one status</code>.
          </p>
        )}
        <ConnectionRetryControls
          checkingConnection={checkingConnection}
          checkNote={checkNote}
          onCheckConnection={onCheckConnection}
          trustedDevices={trustedDevices}
        />
      </div>
    );
  }

  if (link?.state === "unlinked") {
    return (
      <PuppyPairingCard
        mode="unlinked"
        trackSetupTiming={trackSetupTiming}
        timingScopeKey={timingScopeKey}
        checking={checkingConnection}
        checkNote={checkNote}
        onCheckConnection={onCheckConnection}
        trustedDevicesLink={trustedDevices}
      />
    );
  }

  if (link?.state === "revoked") {
    return (
      <PuppyPairingCard
        mode="revoked"
        trackSetupTiming={trackSetupTiming}
        timingScopeKey={timingScopeKey}
        checking={checkingConnection}
        checkNote={checkNote}
        onCheckConnection={onCheckConnection}
        trustedDevicesLink={trustedDevices}
      />
    );
  }

  return (
    <PuppyPairingCard
      mode="unavailable"
      checking={checkingConnection}
      checkNote={checkNote}
      onCheckConnection={onCheckConnection}
    />
  );
}
