"use client";

/**
 * The One Live Voice launcher in the bottom-shell agent slot.
 *
 * Idle: the "Talk to One" pill (tap -> session.start) beside Chat. Active:
 * the same dock becomes the state pill (waveform, label, Mute, Stop) with the
 * conversation panel docked ABOVE it as a collapsible, inner-scrolling sheet.
 * The app screen stays the result surface — like Siri, this is a non-modal
 * bottom overlay, never a page-wide backdrop.
 *
 * Keeps the launcher identity the shell, the native shells and the contract
 * tests rely on: data-testid="one-voice-agent-bar",
 * data-native-voice-control-id="one_voice_agent_bar_start",
 * data-agent-dock="one-agent-dock", the shared bottom chrome column
 * (components/app-ui/bottom-chrome-column.ts), and the
 * "var(--agent-bar-with-nav-bottom)" seat for layout="fixed".
 *
 * Every visible state here is read from the session store, which derives it
 * only from typed frames; nothing on this surface is set from transcript text.
 */

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { usePathname } from "next/navigation";
import { AudioLines, Keyboard, Maximize2, Send, X } from "@/components/icons";

import { useVoiceSession } from "@/components/one-voice/voice-session-provider";
import {
  AGENT_DOCK_ORB_ACCENT_CLASSNAME,
  AGENT_DOCK_ORB_MUTED_CLASSNAME,
  AGENT_DOCK_ORB_NEUTRAL_CLASSNAME,
  AGENT_DOCK_ROW_CLASSNAME,
  AGENT_DOCK_TARGET_CLASSNAME,
  AgentBarSurface,
  useRetainedAgentBarFrame,
} from "@/components/agent/agent-bar-surface";
import { SiriVoiceNotice } from "@/components/agent/siri-voice-notice";
import { useAgentDockSurface } from "@/components/agent/agent-dock";
import { useNativeDockPort } from "@/components/agent/native-dock-port";
import { useAuth } from "@/hooks/use-auth";
import { useOneConversationSession } from "@/lib/agent/one-conversation-session";
import { isNative } from "@/lib/capacitor/platform";
import { navigateToAgentChat } from "@/lib/navigation/agent-navigation";
import { getKaiChromeState } from "@/lib/navigation/finance-chrome-state";
import { isFoundationPublicRoute, ROUTES } from "@/lib/navigation/routes";
import {
  useVoiceSessionState,
  useVoiceSessionStore,
} from "@/lib/one-voice/session-store";
import { cn } from "@/lib/utils";
import {
  BOTTOM_CHROME_COLUMN_CLASSNAME,
  BOTTOM_CHROME_INSET_CLASSNAME,
} from "@/components/app-ui/bottom-chrome-column";

import {
  OneVoicePanel,
  isSosPublishStep,
  panelHasContent,
} from "./one-voice-panel";
import { VoiceStatePill } from "./voice-state-pill";
import { transcriptStatusLine } from "./voice-transcript";

/**
 * Mirrors ONE_VOICE_FOCUS_PENDING_EVENT in lib/one-voice/directives.ts. Spelt
 * out here because that module reaches the API service and the native plugin
 * registry, which the shell's module graph (and its unit tests) keep out of
 * the launcher. The control test pins the two strings together.
 */
const FOCUS_PENDING_EVENT = "one-voice:focus-pending";

/** Native only: the OS microphone settings screen. Web has no such door. */
function openMicrophoneSettings(): void {
  void import("@/lib/capacitor/one-voice-invocation")
    .then(({ NativeOneVoiceInvocation }) =>
      NativeOneVoiceInvocation.openCommandCaptureSettings(),
    )
    .catch(() => undefined);
}

export function OneVoiceControl({
  layout = "slot",
}: {
  layout?: "fixed" | "slot";
}) {
  const retainedFrame = useRetainedAgentBarFrame();
  const session = useVoiceSession();
  const state = useVoiceSessionState();
  const pathname = usePathname();
  const { user } = useAuth();
  const inputId = useId();
  const stackRef = useRef<HTMLDivElement | null>(null);
  const suppressLaunchClickRef = useRef(false);
  const dock = useAgentDockSurface();
  const voiceExtrasVisible = !dock?.composerVisible && !dock?.suppressed;

  const [collapsed, setCollapsed] = useState(false);
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState("");
  const [pendingTypedPrompt, setPendingTypedPrompt] = useState<string | null>(
    null,
  );
  const [stillWorkingPrompt, setStillWorkingPrompt] = useState<string | null>(
    null,
  );
  const typedTurnWatchdogRef = useRef<number | null>(null);
  const clearTypedTurnWatchdog = useCallback(() => {
    if (typedTurnWatchdogRef.current !== null) {
      window.clearTimeout(typedTurnWatchdogRef.current);
      typedTurnWatchdogRef.current = null;
    }
    setStillWorkingPrompt(null);
  }, []);
  const [micConsentPending, setMicConsentPending] = useState<{
    source: string;
  } | null>(null);
  const micPermissionStateRef = useRef<PermissionState | "unknown">("unknown");
  const micConsentAllowRef = useRef<HTMLButtonElement | null>(null);

  // Passively observe microphone permission outside tap handlers so Safari/WebKit
  // keeps synchronous user-gesture activation when starting AudioContext/getUserMedia.
  useEffect(() => {
    if (isNative() || typeof navigator === "undefined" || !navigator.permissions?.query) {
      return;
    }
    let cancelled = false;
    let statusObj: PermissionStatus | null = null;
    const onPermissionChange = () => {
      if (!cancelled && statusObj) {
        micPermissionStateRef.current = statusObj.state;
      }
    };
    void navigator.permissions
      .query({ name: "microphone" as PermissionName })
      .then((status) => {
        if (cancelled) return;
        statusObj = status;
        micPermissionStateRef.current = status.state;
        status.addEventListener?.("change", onPermissionChange);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      statusObj?.removeEventListener?.("change", onPermissionChange);
    };
  }, []);

  useEffect(() => {
    if (!micConsentPending || typeof window === "undefined") return;
    micConsentAllowRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMicConsentPending(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [micConsentPending]);

  const active = state.phase !== "idle";
  // A start that failed before the socket opened leaves the phase idle with
  // an error; the card still has to be seen.
  const engaged =
    active ||
    state.error !== null ||
    pendingTypedPrompt !== null ||
    stillWorkingPrompt !== null;
  const hasPanel =
    engaged &&
    (panelHasContent(state) ||
      pendingTypedPrompt !== null ||
      stillWorkingPrompt !== null);
  const panelOpen = hasPanel && !collapsed;
  const noNavbar =
    !user ||
    getKaiChromeState(pathname).useOnboardingChrome ||
    pathname === "/" ||
    isFoundationPublicRoute(pathname);

  const pendingId = state.pendingAction?.pending_action_id ?? null;
  const pendingOpen = Boolean(
    state.pendingAction && state.pendingAction.resolvedStatus === null,
  );
  const pickerOpen = state.candidatePicker !== null;
  const errorCode = state.error?.code ?? null;
  // A Save My Soul position on its way is shown wherever the person is.
  const sosPublishing = isSosPublishStep(state.clientStep);

  // Anything that needs an answer opens the panel; a fresh session starts open.
  useEffect(() => {
    if (!active) setCollapsed(false);
  }, [active]);
  useEffect(() => {
    if (pendingOpen || pickerOpen || errorCode || sosPublishing || stillWorkingPrompt)
      setCollapsed(false);
  }, [pendingId, pendingOpen, pickerOpen, errorCode, sosPublishing, stillWorkingPrompt]);
  useEffect(() => {
    if (!active) {
      setTyping(false);
      setDraft("");
      setPendingTypedPrompt(null);
      clearTypedTurnWatchdog();
    }
  }, [active, clearTypedTurnWatchdog]);
  useEffect(() => {
    if (!pendingTypedPrompt) return;
    if (
      state.error !== null ||
      state.transcript.some(
        (item) =>
          item.role === "you" && item.text.trim() === pendingTypedPrompt,
      )
    ) {
      setPendingTypedPrompt(null);
    }
  }, [pendingTypedPrompt, state.error, state.transcript]);

  const focusPendingCard = useCallback(() => {
    const card = stackRef.current?.querySelector<HTMLElement>(
      '[data-testid="one-voice-pending-action"]',
    );
    card?.focus({ preventScroll: false });
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocusPending = () => {
      setCollapsed(false);
      // The card may be mounting in this same tick; focus after it commits.
      window.setTimeout(focusPendingCard, 0);
    };
    window.addEventListener(FOCUS_PENDING_EVENT, onFocusPending);
    return () =>
      window.removeEventListener(FOCUS_PENDING_EVENT, onFocusPending);
  }, [focusPendingCard]);

  const start = useCallback(
    (source: string, pointerId?: number, skipConsentNotice = false) => {
      if (typeof pointerId === "number" && typeof window !== "undefined") {
        suppressLaunchClickRef.current = true;
        const clear = (ev: PointerEvent) => {
          if (ev.pointerId === pointerId) {
            window.removeEventListener("pointerup", clear, true);
            window.removeEventListener("pointercancel", clear, true);
            // Release after any synthetic click dispatched on the same tap finishes.
            window.setTimeout(() => {
              suppressLaunchClickRef.current = false;
            }, 0);
          }
        };
        window.addEventListener("pointerup", clear, true);
        window.addEventListener("pointercancel", clear, true);
      }
      if (
        !skipConsentNotice &&
        !isNative() &&
        typeof window !== "undefined" &&
        source !== "typed" &&
        micPermissionStateRef.current === "prompt"
      ) {
        let acknowledged = false;
        try {
          acknowledged = window.localStorage.getItem("one_voice_mic_notice_ack") === "1";
        } catch {
          acknowledged = false;
        }
        if (!acknowledged) {
          setMicConsentPending({ source });
          return;
        }
      }
      // Keep session.start() synchronous inside the user tap so Safari/WebKit
      // preserves user-gesture activation for AudioContext and getUserMedia.
      void session.start({ source }).catch(() => undefined);
    },
    [session],
  );

  const dismissError = useCallback(() => {
    if (state.phase === "idle") {
      useVoiceSessionStore.getState().dispatch({ type: "reset" });
      return;
    }
    session.stop("dismiss");
  }, [session, state.phase]);

  const closeConversation = useCallback(() => {
    clearTypedTurnWatchdog();
    setPendingTypedPrompt(null);
    setTyping(false);
    setDraft("");
    setCollapsed(false);
    if (state.phase === "idle") {
      useVoiceSessionStore.getState().dispatch({ type: "reset" });
      return;
    }
    session.stop("tap");
  }, [clearTypedTurnWatchdog, session, state.phase]);

  const handoffTypedToChat = useCallback((text: string) => {
    clearTypedTurnWatchdog();
    setPendingTypedPrompt(null);
    setTyping(false);
    setDraft("");
    setCollapsed(false);
    useVoiceSessionStore.getState().dispatch({ type: "reset" });
    useOneConversationSession.getState().createHandoff({
      reason: "user_requested",
      transcript: text,
      fromMail: pathname.startsWith(ROUTES.GMAIL),
    });
    navigateToAgentChat();
  }, [clearTypedTurnWatchdog, pathname]);

  useEffect(() => {
    const last = state.transcript[state.transcript.length - 1];
    if (last?.role === "one" && last.text.trim().length > 0) {
      clearTypedTurnWatchdog();
    }
  }, [clearTypedTurnWatchdog, state.transcript]);

  useEffect(() => () => clearTypedTurnWatchdog(), [clearTypedTurnWatchdog]);

  const armTypedTurnWatchdog = useCallback(
    (text: string, baselineOneCount: number) => {
      clearTypedTurnWatchdog();
      if (typeof window === "undefined") return;
      typedTurnWatchdogRef.current = window.setTimeout(() => {
        typedTurnWatchdogRef.current = null;
        const snapshot = useVoiceSessionStore.getState().state;
        const oneReplies = snapshot.transcript.filter(
          (item) => item.role === "one" && item.text.trim().length > 0,
        ).length;
        if (oneReplies <= baselineOneCount) {
          // Never stop or auto-resend a turn already accepted by the voice session:
          // a tool call running past 12s could execute twice if re-dispatched to chat.
          // Surface a calm "Still working" notice and let the person choose to move to chat.
          setStillWorkingPrompt(text);
        }
      }, 12_000);
    },
    [clearTypedTurnWatchdog],
  );

  const submitTyped = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    setCollapsed(false);
    const baselineOneCount = useVoiceSessionStore
      .getState()
      .state.transcript.filter(
        (item) => item.role === "one" && item.text.trim().length > 0,
      ).length;
    if (active) {
      session.sendText(text);
      armTypedTurnWatchdog(text, baselineOneCount);
      return;
    }
    if (!session.enabled) {
      handoffTypedToChat(text);
      return;
    }
    setPendingTypedPrompt(text);
    armTypedTurnWatchdog(text, baselineOneCount);
    void session
      .start({ source: "typed" })
      .then(() => {
        const after = useVoiceSessionStore.getState().state;
        if (after.error !== null || after.phase === "error") {
          handoffTypedToChat(text);
          return;
        }
        session.sendText(text);
      })
      .catch(() => {
        handoffTypedToChat(text);
      });
  };

  const statusLine =
    collapsed && hasPanel ? transcriptStatusLine(state.transcript) : null;
  useNativeDockPort("voice", dock ? {
    projection: { context: "live-voice", mode: "voice", text: "", placeholder: active ? (state.speaking ? "One is speaking" : "Tap to stop") : "Talk to One",
      expanded: false, editable: false, sendEnabled: false, micEnabled: active,
      cancelEnabled: active, recording: false, recordingReady: false, supportsHold: false,
      muted: state.muted, attachments: [], attachmentRevision: 0, editorRevision: 0 },
    onAction: event => {
      if (event.action === "voice-tap") { if (active) session.stop("tap"); else start("bar"); }
      else if (event.action === "cancel") session.stop("tap");
      else if (event.action === "mute") session.setMuted(!state.muted);
    },
  } : null);

  return (
    <div
      ref={stackRef}
      data-agent-bar-shell={retainedFrame ? undefined : true}
      data-command-active={engaged || undefined}
      data-ui-role="talk-to-one"
      data-agent-bar-layout={layout}
      hidden={dock?.suppressed}
      inert={dock?.suppressed}
      data-ambient-chrome-ignore
      className={cn(
        "pointer-events-none flex flex-col items-center gap-2",
        dock?.suppressed && "hidden",
        layout === "slot"
          ? "w-full"
          : cn("fixed inset-x-0 z-[540]", BOTTOM_CHROME_INSET_CLASSNAME),
      )}
      style={
        layout === "fixed"
          ? ({
              bottom: noNavbar
                ? "calc(var(--app-safe-area-bottom-effective) + 0.75rem)"
                : "var(--agent-bar-with-nav-bottom)",
            } as CSSProperties)
          : undefined
      }
    >
      <div
        data-agent-bar-extras
        className={cn(
          "pointer-events-none flex flex-col gap-2 empty:hidden",
          BOTTOM_CHROME_COLUMN_CLASSNAME,
        )}
      >
        {voiceExtrasVisible && <SiriVoiceNotice />}
        {micConsentPending && voiceExtrasVisible ? (
          <div
            role="dialog"
            aria-label="Microphone permission"
            data-testid="one-voice-mic-consent"
            className="pointer-events-auto rounded-[var(--app-radius-xl,20px)] border border-border/80 bg-[color:var(--app-card-surface-default-solid)] p-4 shadow-lg"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <p className="ui-text-row-label-emphasized text-foreground">
                  Allow microphone for Talk to One?
                </p>
                <p className="ui-text-row-description text-muted-foreground">
                  Audio is only captured while Talk to One is active and stops immediately when you close or mute.
                </p>
              </div>
              <button
                type="button"
                aria-label="Dismiss microphone notice"
                onClick={() => setMicConsentPending(null)}
                className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setMicConsentPending(null);
                  setTyping(true);
                }}
                className="min-h-11 rounded-full border border-border px-4 ui-text-compact-button-label text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
              >
                Type instead
              </button>
              <button
                ref={micConsentAllowRef}
                type="button"
                onClick={() => {
                  const src = micConsentPending.source;
                  try {
                    window.localStorage.setItem("one_voice_mic_notice_ack", "1");
                  } catch {
                    // Ignore storage restrictions.
                  }
                  setMicConsentPending(null);
                  start(src, undefined, true);
                }}
                className="min-h-11 rounded-full bg-[var(--app-accent)] px-4 ui-text-compact-button-label text-[var(--app-accent-fg)] hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
              >
                Allow &amp; talk
              </button>
            </div>
          </div>
        ) : null}
        {panelOpen && voiceExtrasVisible ? (
          <OneVoicePanel
            state={state}
            controller={session}
            pendingUserText={pendingTypedPrompt}
            stillWorkingPrompt={stillWorkingPrompt}
            onMoveToChat={
              stillWorkingPrompt
                ? () => {
                    const prompt = stillWorkingPrompt;
                    session.stop("handoff");
                    handoffTypedToChat(prompt);
                  }
                : undefined
            }
            onCollapse={() => setCollapsed(true)}
            onClose={closeConversation}
            onOpenSettings={isNative() ? openMicrophoneSettings : undefined}
            onDismissError={dismissError}
          />
        ) : null}
      </div>
      <AgentBarSurface
        data-testid="one-voice-agent-bar"
        data-agent-dock="one-agent-dock"
        data-voice-phase={state.phase}
        data-voice-mode={typing ? "typing" : active ? "live" : "idle"}
        data-voice-panel={
          hasPanel ? (panelOpen ? "open" : "collapsed") : undefined
        }
        role="group"
        aria-label="Agent One"
        className="transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none"
        onPointerDown={(event) => {
          // A launch replaces the idle button during the press. Its release
          // click may target this ancestor; only a fresh press cancels.
          const control = event.target instanceof Element && event.target.closest("button, input, textarea, a");
          if (active && !typing && !control && event.button === 0 && (event.isPrimary || !event.pointerType)) session.stop("tap");
        }}
      >
        {typing && voiceExtrasVisible ? (
          <form
            data-testid="one-voice-type-form"
            onSubmit={submitTyped}
            className={AGENT_DOCK_ROW_CLASSNAME}
          >
            <button
              type="button"
              data-testid={active ? "one-voice-type-close" : "one-voice-type-dismiss"}
              aria-label={active ? "Close conversation" : "Close typing"}
              title={active ? "Close conversation" : "Close typing"}
              onClick={() => {
                if (active || pendingTypedPrompt !== null || state.error !== null) {
                  closeConversation();
                } else {
                  setTyping(false);
                }
              }}
              className={cn(
                AGENT_DOCK_TARGET_CLASSNAME,
                "text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]",
              )}
            >
              <span aria-hidden="true" className={AGENT_DOCK_ORB_NEUTRAL_CLASSNAME}>
                <X className="size-4" aria-hidden />
              </span>
            </button>
            <label htmlFor={inputId} className="sr-only">
              Type to One
            </label>
            <input
              id={inputId}
              data-testid="one-voice-type-input"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="Ask One"
              autoComplete="off"
              autoFocus
              enterKeyHint="send"
              className="h-11 min-w-0 flex-1 bg-transparent px-1 text-[15.5px] text-[color:var(--app-label)] outline-none placeholder:text-[color:var(--app-tertiary-label)]"
            />
            <div className="flex shrink-0 items-center gap-0.5">
              {hasPanel && collapsed ? (
                <button
                  type="button"
                  data-testid="one-voice-type-expand"
                  aria-label="Expand conversation"
                  title="Expand conversation"
                  onClick={() => setCollapsed(false)}
                  className={cn(
                    AGENT_DOCK_TARGET_CLASSNAME,
                    "text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none flex size-9 items-center justify-center rounded-full transition-[background-color] duration-150 group-hover:bg-foreground/[0.06] dark:group-hover:bg-white/[0.09]"
                  >
                    <Maximize2 className="size-4" aria-hidden />
                  </span>
                </button>
              ) : null}
              {active ? (
                <button
                  type="button"
                  aria-label="Switch to voice"
                  title="Switch to voice"
                  onClick={() => {
                    setTyping(false);
                    if (state.muted) session.setMuted(false);
                  }}
                  className={cn(AGENT_DOCK_TARGET_CLASSNAME, "text-[color:var(--app-accent)]")}
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none flex size-9 items-center justify-center rounded-full border border-[color:var(--app-accent)]/20 bg-[color:var(--app-accent)]/12 transition-[background-color] duration-150 group-hover:bg-[color:var(--app-accent)]/18"
                  >
                    <AudioLines className="size-4" aria-hidden />
                  </span>
                </button>
              ) : null}
              <button
                type="submit"
                data-testid="one-voice-type-send"
                aria-label="Send"
                disabled={!draft.trim()}
                className={cn(AGENT_DOCK_TARGET_CLASSNAME, "disabled:pointer-events-none")}
              >
                <span
                  aria-hidden="true"
                  className={
                    draft.trim()
                      ? AGENT_DOCK_ORB_ACCENT_CLASSNAME
                      : AGENT_DOCK_ORB_MUTED_CLASSNAME
                  }
                >
                  <Send className="size-4" aria-hidden />
                </span>
              </button>
            </div>
          </form>
        ) : active ? (
          <div
            className="flex min-h-[calc(var(--agent-dock-resting-height,3rem)-2px)] w-full min-w-0 items-center py-px px-[var(--agent-dock-inline-padding,0.25rem)]"
            onPointerDownCapture={() => {
              suppressLaunchClickRef.current = false;
            }}
            onClickCapture={(event) => {
              if (suppressLaunchClickRef.current) {
                suppressLaunchClickRef.current = false;
                event.preventDefault();
                event.stopPropagation();
              }
            }}
          >
            <VoiceStatePill
              phase={state.phase}
              speaking={state.speaking}
              muted={state.muted}
              degraded={state.degraded}
              level={state.level}
              halfDuplex={state.halfDuplex}
              statusLine={statusLine}
              expanded={hasPanel ? panelOpen : undefined}
              onToggleExpanded={
                hasPanel ? () => setCollapsed((value) => !value) : undefined
              }
              onMute={(muted) => session.setMuted(muted)}
              onStop={() => session.stop("tap")}
              onInterrupt={() => session.interrupt()}
              onResume={() => { void session.start(); }}
              beforeStop={
                <button
                  type="button"
                  data-testid="one-voice-type-instead"
                  aria-label="Type instead"
                  aria-expanded={typing}
                  onClick={() => setTyping(true)}
                  className={cn(
                    AGENT_DOCK_TARGET_CLASSNAME,
                    "text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none flex size-9 items-center justify-center rounded-full transition-[background-color] duration-150 group-hover:bg-foreground/[0.06] dark:group-hover:bg-white/[0.09]"
                  >
                    <Keyboard className="h-4 w-4" aria-hidden />
                  </span>
                </button>
              }
            />
          </div>
        ) : (
          <div className={AGENT_DOCK_ROW_CLASSNAME} data-agent-dock-slots="left-voice">
            <button
              type="button"
              data-native-voice-control-id="one_voice_agent_bar_start"
              data-testid="one-voice-agent-bar-start-icon"
              data-agent-action="voice"
              data-voice-phase={state.phase}
              aria-label="Talk to One"
              disabled={!session.enabled}
              onPointerDown={(event) => {
                if (event.button === 0 && (event.isPrimary || !event.pointerType)) start("agent_bar", event.pointerId);
              }}
              onClick={(event) => {
                // Pointer starts on press, never again on the following click.
                if (event.detail === 0) start("agent_bar");
              }}
              className="agent-bar-voice-launcher group relative flex h-11 min-w-0 flex-1 touch-manipulation select-none items-center gap-2 rounded-l-full pl-0 pr-1 text-left text-[15px] font-normal tracking-[-0.01em] text-[color:var(--app-secondary-label)] transition-colors duration-[var(--motion-popover-enter-duration,150ms)] ease-[var(--motion-curve-enter,cubic-bezier(0.19,1,0.22,1))] hover:text-[color:var(--app-label)] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)] disabled:opacity-60"
            >
              <span
                aria-hidden="true"
                className="flex h-11 w-11 shrink-0 items-center justify-center"
              >
                <span className={AGENT_DOCK_ORB_ACCENT_CLASSNAME}>
                  <AudioLines className="size-4 shrink-0" aria-hidden />
                </span>
              </span>
              <span className="min-w-0 break-words" role="status" aria-live="polite">
                {state.error ? "Try again" : "Talk to One"}
              </span>
            </button>
            <button
              type="button"
              data-testid="one-voice-type-instead"
              aria-label="Type instead"
              aria-expanded={typing}
              onClick={() => setTyping(true)}
              className={cn(
                AGENT_DOCK_TARGET_CLASSNAME,
                "text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]",
              )}
            >
              <span aria-hidden="true" className={AGENT_DOCK_ORB_NEUTRAL_CLASSNAME}>
                <Keyboard className="size-4" aria-hidden />
              </span>
            </button>
          </div>
        )}
      </AgentBarSurface>
    </div>
  );
}
