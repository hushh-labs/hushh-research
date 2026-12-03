"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { usePathname } from "next/navigation";
import { AudioLines, Send, X, ChevronUp } from "@/components/icons";
import { AgentBarSurface, useRetainedAgentBarFrame } from "./agent-bar-surface";
import { useAgentDockSurface } from "./agent-dock";
import { useNativeDockPort } from "./native-dock-port";
import { AgentVoiceWaveform } from "@/components/agent/agent-voice-waveform";
import { LocationCommandCard } from "./location-command-card";
import {
  useLocationCommand,
  useLocationCommandLive,
} from "./location-command-provider";
import { getKaiChromeState } from "@/lib/navigation/kai-chrome-state";
import {
  isFoundationPublicRoute,
  ROUTES,
} from "@/lib/navigation/routes";
import { cn } from "@/lib/utils";
import {
  BOTTOM_CHROME_COLUMN_CLASSNAME,
  BOTTOM_CHROME_INSET_CLASSNAME,
} from "@/components/app-ui/bottom-chrome-column";

/** Presentation only. The provider above route and chrome changes owns the task. */
export function CommandAgentBar({
  layout = "fixed",
  unavailableLabel,
  onOpenHosting,
}: {
  layout?: "fixed" | "slot";
  unavailableLabel?: string;
  onOpenHosting?: () => void;
}) {
  const retainedFrame = useRetainedAgentBarFrame();
  const {
    view,
    user,
    recording,
    collapsed,
    setCollapsed,
    startCapture,
    finishCapture,
    cancelCapture,
    cancelTask,
    run,
    hapticCancel,
    active,
  } = useLocationCommand();
  // Microphone-cadence fields come from their own context so only this bar
  // re-renders per audio frame, never the whole bottom shell.
  const { level, elapsedMs } = useLocationCommandLive();
  const pathname = usePathname();
  const [held, setHeld] = useState(false);
  const [cancelArmed, setCancelArmed] = useState(false);
  const press = useRef<{
    id: number;
    x: number;
    at: number;
    finish: boolean;
  } | null>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearPress = () => {
    if (holdTimer.current) clearTimeout(holdTimer.current);
    holdTimer.current = null;
    press.current = null;
    setHeld(false);
    setCancelArmed(false);
  };
  useEffect(
    () => () => {
      if (holdTimer.current) clearTimeout(holdTimer.current);
    },
    [],
  );
  useEffect(() => {
    if (!recording) clearPress();
  }, [recording]);
  const foundationRouteWithoutNavigation =
    isFoundationPublicRoute(pathname) && pathname !== ROUTES.HOME;
  const noNavbar =
    !user ||
    getKaiChromeState(pathname).useOnboardingChrome ||
    foundationRouteWithoutNavigation;
  const elapsed = `${Math.floor(elapsedMs / 60_000)}:${String(Math.floor(elapsedMs / 1000) % 60).padStart(2, "0")}`;
  const working = view.phase === "working";
  const status =
    unavailableLabel ? unavailableLabel : recording === "starting"
      ? "Preparing microphone…"
      : cancelArmed
        ? "Release to cancel"
        : recording
          ? held
            ? "Release to send"
            : "Tap to cancel"
          : working
            ? view.message
            : "Talk to One";
  const dock = useAgentDockSurface();
  useNativeDockPort("voice", dock ? {
    projection: { context: "command-voice", mode: "voice", text: "", placeholder: status, expanded: false,
      editable: false, sendEnabled: false, micEnabled: false, cancelEnabled: active,
      recording: Boolean(recording), recordingReady: recording === "recording", supportsHold: true,
      muted: false, attachments: [], attachmentRevision: 0, editorRevision: 0 },
    onAction: event => {
      if (event.action === "voice-tap") { if (active) cancelTask(); else run(startCapture()); }
      else if (event.action === "capture-start" && !active) run(startCapture());
      else if (event.action === "capture-finish") run(finishCapture());
      else if (event.action === "capture-cancel") cancelCapture();
      else if (event.action === "cancel") { if (recording) cancelCapture(); else cancelTask(); }
    },
  } : null);
  return (
    <div
      data-agent-bar-shell={retainedFrame ? undefined : true}
      data-command-active={active || undefined}
      data-ui-role="talk-to-one"
      data-agent-bar-layout={layout}
      data-ambient-chrome-ignore
      className={cn(
        "pointer-events-none flex flex-col items-center gap-2",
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
      <div data-agent-bar-extras className={cn("pointer-events-none", BOTTOM_CHROME_COLUMN_CLASSNAME)}>
        <LocationCommandCard />
        {working && view.transcript && !collapsed ? (
          <p
            className="pointer-events-auto mb-1 line-clamp-2 px-3 text-xs text-muted-foreground"
            aria-label="Your request"
          >
            {view.transcript}
          </p>
        ) : null}
      </div>
      <AgentBarSurface
        data-testid="one-voice-agent-bar"
        data-agent-dock="one-agent-dock"
        data-command-capture-state={recording ?? "idle"}
        data-command-cancel-armed={cancelArmed || undefined}
        role="group"
        aria-label="Agent One"
        className={cn("transition-opacity motion-reduce:transition-none", cancelArmed && "text-destructive")}
        onPointerDown={(event) => {
          const control = event.target instanceof Element && event.target.closest("button, input, textarea, a");
          if (!control && active && event.button === 0 && (event.isPrimary || !event.pointerType)) cancelTask();
        }}
      >
        <div className="flex min-h-[calc(var(--agent-dock-resting-height,3.75rem)-2px)] w-full min-w-0 items-center gap-1.5 px-[7px]">
        <button
          type="button"
          data-native-voice-control-id="one_voice_agent_bar_start"
          data-testid="one-voice-agent-bar-start-icon"
          data-agent-action="voice"
          className={cn(
            "agent-bar-voice-launcher group relative flex h-11 min-w-0 flex-1 touch-none select-none items-center gap-2.5 rounded-full pl-0 pr-2 text-left text-[15.5px] font-normal tracking-[-0.01em] text-[color:var(--app-secondary-label)] transition-colors duration-150 hover:text-[color:var(--app-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)] disabled:opacity-65",
            recording && "text-[color:var(--app-label)]",
          )}
          disabled={Boolean(unavailableLabel) && !active}
          aria-label={
            active ? "Cancel voice command" : unavailableLabel || "Talk to One. Hold to speak, or tap to start."
          }
          onContextMenu={(event) => event.preventDefault()}
          onPointerDown={(event) => {
            if (event.button !== 0 || (!event.isPrimary && event.pointerType))
              return;
            if (active) {
              clearPress();
              cancelTask();
              return;
            }
            event.currentTarget.setPointerCapture(event.pointerId);
            press.current = {
              id: event.pointerId,
              x: event.clientX,
              at: Date.now(),
              finish: Boolean(recording),
            };
            setCancelArmed(false);
            if (recording) return;
            // Prepare immediately; the threshold chooses the gesture, never microphone timing.
            run(startCapture());
            holdTimer.current = setTimeout(() => {
              if (press.current) setHeld(true);
            }, 250);
          }}
          onPointerMove={(event) => {
            const current = press.current;
            if (!current || current.id !== event.pointerId) return;
            const armed = current.x - event.clientX >= 64;
            if (armed && !cancelArmed) hapticCancel();
            setCancelArmed(armed);
          }}
          onPointerUp={(event) => {
            const current = press.current;
            if (!current || current.id !== event.pointerId) return;
            const cancel = current.x - event.clientX >= 64;
            const finish = current.finish || Date.now() - current.at >= 250;
            clearPress();
            if (cancel) cancelCapture();
            else if (finish) run(finishCapture());
          }}
          onPointerCancel={() => {
            clearPress();
            cancelCapture();
          }}
          onLostPointerCapture={() => {
            if (press.current) {
              clearPress();
              cancelCapture();
            }
          }}
          onClick={(event) => {
            // Pointer gestures are handled above. Keyboard and assistive activation use tap mode.
            if (event.detail !== 0) return;
            if (active) cancelTask();
            else run(startCapture());
          }}
        >
          {recording || working ? (
            <AgentVoiceWaveform
              level={level}
              status={
                recording === "recording"
                  ? "listening"
                  : working
                    ? "thinking"
                    : "connecting"
              }
              barCount={28}
              className="ml-2 h-6 min-w-6 flex-1"
            />
          ) : (
            <span
              aria-hidden="true"
              className="flex h-11 w-11 shrink-0 items-center justify-center"
            >
              <span
                className={cn(
                  "flex size-[42px] items-center justify-center rounded-full transition-transform duration-150 group-active:scale-[0.95]",
                  unavailableLabel
                    ? "border border-foreground/[0.06] bg-foreground/[0.055] text-[color:var(--app-secondary-label)] dark:border-white/[0.08] dark:bg-white/[0.08]"
                    : "bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_3px_10px_-3px_color-mix(in_srgb,var(--app-accent)_44%,transparent)]",
                )}
              >
                <AudioLines className="size-4 shrink-0" />
              </span>
            </span>
          )}
          <span
            className={cn(
              "min-w-0 truncate",
              (recording || working) && "text-xs font-medium",
            )}
            role="status"
            aria-live={recording ? "off" : "polite"}
          >
            {status}
          </span>
          {recording ? (
            <span
              className="text-xs tabular-nums"
              aria-label="Recording duration"
            >
              {elapsed}
            </span>
          ) : null}
        </button>
        {Boolean(unavailableLabel) && !active && !recording && !working && onOpenHosting ? (
          <button
            type="button"
            onClick={onOpenHosting}
            aria-label="Open Hosting settings"
            className="mr-1 flex h-9 shrink-0 touch-manipulation items-center justify-center rounded-full border border-foreground/[0.06] bg-foreground/[0.06] px-3.5 text-xs font-semibold text-foreground transition-[background-color,opacity,transform] duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none active:scale-[0.96] active:opacity-[0.84] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-foreground/[0.11] dark:border-white/[0.08] dark:bg-white/[0.09] dark:[@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.14] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]"
          >
            Hosting
          </button>
        ) : null}
        {recording ? (
          <button
            type="button"
            onClick={() => run(finishCapture())}
            disabled={recording === "starting"}
            aria-label="Send recording"
            className="group flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none flex size-[42px] items-center justify-center rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_3px_10px_-3px_color-mix(in_srgb,var(--app-accent)_44%,transparent)] transition-transform duration-150 group-active:scale-[0.95]"
            >
              <Send className="h-4 w-4" />
            </span>
          </button>
        ) : null}
        {recording || working ? (
          <button
            type="button"
            data-native-voice-control-id="one_location_command_cancel_capture"
            onClick={recording ? cancelCapture : cancelTask}
            aria-label={recording ? "Cancel recording" : "Cancel task"}
            className="group flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none flex size-[42px] items-center justify-center rounded-full border border-foreground/[0.06] bg-foreground/[0.055] transition-[background-color,transform] duration-150 group-hover:bg-foreground/[0.09] group-active:scale-[0.95] dark:border-white/[0.08] dark:bg-white/[0.08] dark:group-hover:bg-white/[0.13]"
            >
              <X className="h-4 w-4" />
            </span>
          </button>
        ) : null}
        {collapsed && view.phase !== "idle" ? (
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            aria-label="Show command"
            className="group flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none flex size-9 items-center justify-center rounded-full transition-[background-color,transform] duration-150 group-hover:bg-foreground/[0.06] group-active:scale-[0.94] dark:group-hover:bg-white/[0.09]"
            >
              <ChevronUp className="h-4 w-4" />
            </span>
          </button>
        ) : null}
        </div>
      </AgentBarSurface>
    </div>
  );
}
