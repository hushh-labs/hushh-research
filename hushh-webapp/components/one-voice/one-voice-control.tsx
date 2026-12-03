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
import { AgentBarSurface, useRetainedAgentBarFrame } from "@/components/agent/agent-bar-surface";
import { useAgentDockSurface } from "@/components/agent/agent-dock";
import { useNativeDockPort } from "@/components/agent/native-dock-port";
import { useAuth } from "@/hooks/use-auth";
import { isNative } from "@/lib/capacitor/platform";
import { getKaiChromeState } from "@/lib/navigation/kai-chrome-state";
import { isFoundationPublicRoute } from "@/lib/navigation/routes";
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
  const dock = useAgentDockSurface();
  const voiceExtrasVisible = !dock?.composerVisible && !dock?.suppressed;

  const [collapsed, setCollapsed] = useState(false);
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState("");
  const [pendingTypedPrompt, setPendingTypedPrompt] = useState<string | null>(
    null,
  );

  const active = state.phase !== "idle";
  // A start that failed before the socket opened leaves the phase idle with
  // an error; the card still has to be seen.
  const engaged = active || state.error !== null || pendingTypedPrompt !== null;
  const hasPanel =
    engaged && (panelHasContent(state) || pendingTypedPrompt !== null);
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
    if (pendingOpen || pickerOpen || errorCode || sosPublishing)
      setCollapsed(false);
  }, [pendingId, pendingOpen, pickerOpen, errorCode, sosPublishing]);
  useEffect(() => {
    if (!active) {
      setTyping(false);
      setDraft("");
      setPendingTypedPrompt(null);
    }
  }, [active]);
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
    (source: string) => {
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
    setPendingTypedPrompt(null);
    setTyping(false);
    setDraft("");
    setCollapsed(false);
    if (state.phase === "idle") {
      useVoiceSessionStore.getState().dispatch({ type: "reset" });
      return;
    }
    session.stop("tap");
  }, [session, state.phase]);

  const submitTyped = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    setCollapsed(false);
    if (active) {
      session.sendText(text);
      return;
    }
    setPendingTypedPrompt(text);
    void session
      .start({ source: "typed" })
      .then(() => session.sendText(text))
      .catch(() => {
        setPendingTypedPrompt(null);
      });
  };

  const statusLine =
    collapsed && hasPanel ? transcriptStatusLine(state.transcript) : null;
  useNativeDockPort("voice", dock ? {
    projection: { context: "live-voice", mode: "voice", text: "", placeholder: active ? (state.speaking ? "One is speaking…" : "Tap to stop") : "Talk to One",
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
        {panelOpen && voiceExtrasVisible ? (
          <OneVoicePanel
            state={state}
            controller={session}
            pendingUserText={pendingTypedPrompt}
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
            className="flex min-h-[calc(var(--agent-dock-resting-height,3.75rem)-2px)] w-full min-w-0 items-center gap-2 px-[7px]"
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
              className="group flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full text-[color:var(--app-secondary-label)] transition-colors duration-150 hover:text-[color:var(--app-label)] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]"
            >
              <span
                aria-hidden="true"
                className="pointer-events-none flex size-[42px] items-center justify-center rounded-full border border-foreground/[0.06] bg-foreground/[0.055] transition-[background-color,transform] duration-150 group-hover:bg-foreground/[0.09] group-active:scale-[0.95] dark:border-white/[0.08] dark:bg-white/[0.08] dark:group-hover:bg-white/[0.13]"
              >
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
              placeholder="Ask One…"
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
                  className="group flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]"
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none flex size-9 items-center justify-center rounded-full transition-[background-color,transform] duration-150 group-hover:bg-foreground/[0.06] group-active:scale-[0.94] dark:group-hover:bg-white/[0.09]"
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
                  className="group flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full text-[color:var(--app-accent)] transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]"
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none flex size-9 items-center justify-center rounded-full border border-[color:var(--app-accent)]/20 bg-[color:var(--app-accent)]/12 transition-[background-color,transform] duration-150 group-hover:bg-[color:var(--app-accent)]/18 group-active:scale-[0.94]"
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
                className="group flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)] disabled:pointer-events-none"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none flex size-[42px] items-center justify-center rounded-full transition-[background-color,color,transform,opacity] duration-150 group-active:scale-[0.95]",
                    draft.trim()
                      ? "bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_3px_10px_-3px_color-mix(in_srgb,var(--app-accent)_44%,transparent)]"
                      : "bg-foreground/[0.055] text-[color:var(--app-tertiary-label)] opacity-65 dark:bg-white/[0.08]",
                  )}
                >
                  <Send className="size-4" aria-hidden />
                </span>
              </button>
            </div>
          </form>
        ) : active ? (
          <div className="flex min-h-[calc(var(--agent-dock-resting-height,3.75rem)-2px)] w-full min-w-0 items-center px-[7px]">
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
                  className="group flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full text-[color:var(--app-secondary-label)] transition-colors duration-150 hover:text-[color:var(--app-label)] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]"
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none flex size-9 items-center justify-center rounded-full transition-[background-color,transform] duration-150 group-hover:bg-foreground/[0.06] group-active:scale-[0.94] dark:group-hover:bg-white/[0.09]"
                  >
                    <Keyboard className="h-4 w-4" aria-hidden />
                  </span>
                </button>
              }
            />
          </div>
        ) : (
          <div className="flex min-h-[calc(var(--agent-dock-resting-height,3.75rem)-2px)] w-full min-w-0 items-center gap-2 px-[7px]">
            <button
              type="button"
              data-testid="one-voice-type-instead"
              aria-label="Type instead"
              aria-expanded={typing}
              onClick={() => setTyping(true)}
              className="group flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full text-[color:var(--app-secondary-label)] transition-colors duration-150 hover:text-[color:var(--app-label)] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]"
            >
              <span
                aria-hidden="true"
                className="pointer-events-none flex size-[42px] items-center justify-center rounded-full border border-foreground/[0.06] bg-foreground/[0.055] transition-[background-color,transform] duration-150 group-hover:bg-foreground/[0.09] group-active:scale-[0.95] dark:border-white/[0.08] dark:bg-white/[0.08] dark:group-hover:bg-white/[0.13]"
              >
                <Keyboard className="size-4" aria-hidden />
              </span>
            </button>
            <button
              type="button"
              data-native-voice-control-id="one_voice_agent_bar_start"
              data-testid="one-voice-agent-bar-start-icon"
              data-agent-action="voice"
              data-voice-phase={state.phase}
              aria-label="Talk to One"
              disabled={!session.enabled}
              onPointerDown={(event) => {
                if (event.button === 0 && (event.isPrimary || !event.pointerType)) start("agent_bar");
              }}
              onClick={(event) => {
                // Pointer starts on press, never again on the following click.
                if (event.detail === 0) start("agent_bar");
              }}
              className="agent-bar-voice-launcher group relative flex h-11 min-w-0 flex-1 touch-manipulation select-none items-center justify-between gap-2.5 rounded-r-full pl-1 pr-0 text-left text-[15.5px] font-normal tracking-[-0.01em] text-[color:var(--app-secondary-label)] transition-colors duration-150 hover:text-[color:var(--app-label)] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)] disabled:opacity-60"
            >
              <span className="min-w-0 truncate" role="status" aria-live="polite">
                {state.error ? "Try again" : "Talk to One"}
              </span>
              <span
                aria-hidden="true"
                className="flex h-11 w-11 shrink-0 items-center justify-center"
              >
                <span className="flex size-[42px] items-center justify-center rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_3px_10px_-3px_color-mix(in_srgb,var(--app-accent)_44%,transparent)] transition-transform duration-150 group-active:scale-[0.95]">
                  <AudioLines className="size-4 shrink-0" aria-hidden />
                </span>
              </span>
            </button>
          </div>
        )}
      </AgentBarSurface>
    </div>
  );
}
