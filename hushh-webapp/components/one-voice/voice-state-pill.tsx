"use client";

/**
 * The always-visible strip of the One Live Voice dock while a session runs.
 *
 * Waveform + level, one state label, Mute (aria-pressed; keeps the track and
 * drops frames), Stop (X). A tap on the waveform stops the whole session,
 * including connecting and paused sessions. The label
 * is part of the stop control's accessible name because WebKit can flatten
 * button descendants. It is not a live region: the transcript owns spoken
 * conversation announcements. Under prefers-reduced-motion the waveform is
 * a static level bar.
 */

import {
  AudioLines,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Wifi,
  X,
} from "@/components/icons";

import { AgentVoiceWaveform } from "@/components/agent/agent-voice-waveform";
import type { AgentVoiceStatus } from "@/lib/agent/agent-voice-state";
import { useMediaQuery } from "@/lib/morphy-ux/use-media-query";
import type { VoicePhase } from "@/lib/one-voice/session-types";
import { cn } from "@/lib/utils";

export type VoiceStatePillProps = {
  phase: VoicePhase;
  speaking: boolean;
  muted: boolean;
  degraded: boolean;
  level: number;
  /** Half-duplex fallback: outbound frames are gated while One speaks. */
  halfDuplex?: boolean;
  /** One-line status shown under the label while the panel is collapsed. */
  statusLine?: string | null;
  /** Present when there is a panel to show or hide. */
  expanded?: boolean;
  onToggleExpanded?: () => void;
  onMute: (muted: boolean) => void;
  onStop: () => void;
  onInterrupt: () => void;
  onResume: () => void;
  /** Optional trailing utility control rendered immediately before the Stop orb. */
  beforeStop?: import("react").ReactNode;
};

const PHASE_LABEL: Record<VoicePhase, string> = {
  idle: "Talk to One",
  connecting: "Connecting…",
  listening: "Listening",
  understanding: "Understanding",
  asking: "One is asking",
  confirming: "Confirm to continue",
  executing: "Working…",
  complete: "Done",
  error: "Something went wrong",
  paused: "Paused",
};

/** The visible state label for a phase; the muted mic wins while listening. */
export function voicePhaseLabel(
  phase: VoicePhase,
  options?: { muted?: boolean; speaking?: boolean; halfDuplex?: boolean },
): string {
  if (phase === "listening" && options?.muted) return "Muted";
  if (
    options?.speaking &&
    options.halfDuplex &&
    (phase === "asking" || phase === "complete" || phase === "listening")
  ) {
    return "Speaking";
  }
  return PHASE_LABEL[phase];
}

/** Map the session phase onto the waveform palette the edge glow already uses. */
export function waveformStatusForPhase(
  phase: VoicePhase,
  options: { speaking: boolean; muted: boolean },
): AgentVoiceStatus {
  switch (phase) {
    case "connecting":
      return "connecting";
    case "listening":
      return options.muted ? "muted" : "listening";
    case "understanding":
    case "executing":
      return "thinking";
    case "asking":
    case "complete":
      return options.speaking ? "speaking" : "listening";
    case "confirming":
      return "listening";
    case "error":
      return "error";
    case "paused":
      return "muted";
    case "idle":
    default:
      return "idle";
  }
}

function StaticLevelBar({
  level,
  status,
}: {
  level: number;
  status: AgentVoiceStatus;
}) {
  const clamped = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  const width =
    status === "listening" || status === "speaking" ? clamped : 0.06;
  return (
    <span
      role="img"
      aria-label="Voice activity"
      data-testid="one-voice-static-level"
      className="relative block h-1.5 w-full min-w-6 flex-1 overflow-hidden rounded-full bg-[color:var(--app-neutral-fill)]"
    >
      <span
        className={cn(
          "one-voice-level-fill absolute inset-y-0 left-0 rounded-full",
          status === "error"
            ? "bg-[color:var(--app-destructive)]"
            : "bg-[color:var(--app-accent)]",
        )}
        style={{ width: "100%", transform: `scaleX(${width})`, transformOrigin: "left" }}
      />
    </span>
  );
}

const ICON_BUTTON =
  "group flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]";

const ICON_ORB =
  "pointer-events-none flex size-9 items-center justify-center rounded-full transition-[background-color,color,transform] duration-150 group-hover:bg-foreground/[0.06] group-active:scale-[0.94] dark:group-hover:bg-white/[0.09]";

// Sleek icon-only toggle on the active strip while keeping full accessible text
// ("Expand" / "Minimize") for screen readers and keyboard focus.
const PANEL_TOGGLE_BUTTON =
  "group flex h-11 min-w-11 shrink-0 touch-manipulation items-center justify-center text-[color:var(--app-secondary-label)] transition-colors duration-150 hover:text-[color:var(--app-label)] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]";

export function VoiceStatePill({
  phase,
  speaking,
  muted,
  degraded,
  level,
  halfDuplex = false,
  statusLine,
  expanded,
  onToggleExpanded,
  onMute,
  onStop,
  beforeStop,
}: VoiceStatePillProps) {
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const label = voicePhaseLabel(phase, { muted, speaking, halfDuplex });
  const status = waveformStatusForPhase(phase, { speaking, muted });
  const isMutedOrPaused = muted || phase === "paused";
  const isError = phase === "error";

  return (
    <>
      <button
        type="button"
        data-native-voice-control-id="one_voice_agent_bar_start"
        data-testid="one-voice-agent-bar-start-icon"
        data-agent-action="voice"
        data-voice-phase={phase}
        aria-label={`${label}. Stop voice`}
        onPointerDown={(event) => {
          if (event.button === 0 && (event.isPrimary || !event.pointerType)) onStop();
        }}
        onClick={(event) => {
          if (event.detail === 0) onStop();
        }}
        className="relative flex h-11 min-w-0 flex-1 touch-manipulation select-none items-center gap-2.5 rounded-l-full pl-0 pr-2 text-left text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]"
      >
        <span
          aria-hidden="true"
          className="flex h-11 w-11 shrink-0 items-center justify-center"
        >
          <span
            className={cn(
              "flex size-[42px] items-center justify-center rounded-full border transition-colors duration-150",
              isError
                ? "border-[color:var(--app-destructive)]/25 bg-[color:var(--app-destructive)]/12 text-[color:var(--app-destructive)]"
                : isMutedOrPaused
                  ? "border-foreground/[0.08] bg-foreground/[0.055] text-[color:var(--app-secondary-label)] dark:border-white/[0.1] dark:bg-white/[0.08]"
                  : "border-transparent bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_3px_10px_-3px_color-mix(in_srgb,var(--app-accent)_44%,transparent)]",
            )}
          >
            {phase === "connecting" ? (
              <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden />
            ) : (
              <AudioLines className="size-4 shrink-0" aria-hidden />
            )}
          </span>
        </span>
        <span className="flex min-w-0 flex-1 flex-col leading-tight">
          <span
            data-testid="one-voice-state-label"
            className="truncate text-[14px] font-medium tracking-[-0.01em] text-[color:var(--app-label)]"
          >
            {label}
          </span>
          {statusLine ? (
            <span
              data-testid="one-voice-status-line"
              className="truncate text-[11.5px] leading-[15px] text-[color:var(--app-secondary-label)]"
            >
              {statusLine}
            </span>
          ) : null}
        </span>
        {phase !== "connecting" ? (
          <span className="flex w-11 shrink-0 items-center justify-end sm:w-20">
            {reducedMotion ? (
              <StaticLevelBar level={level} status={status} />
            ) : (
              <AgentVoiceWaveform
                level={level}
                status={status}
                muted={muted}
                barCount={16}
                className="h-5 w-full"
              />
            )}
          </span>
        ) : null}
        {degraded ? (
          <span
            className="inline-flex shrink-0 items-center text-[color:var(--app-warning-deep)] dark:text-[color:var(--app-warning-bright)]"
            data-testid="one-voice-degraded"
          >
            <Wifi className="h-3.5 w-3.5" aria-hidden />
            <span className="sr-only">Connection is weak</span>
          </span>
        ) : null}
      </button>
      <div className="flex shrink-0 items-center">
        <button
          type="button"
          data-testid="one-voice-mute"
          aria-label={muted ? "Unmute microphone" : "Mute microphone"}
          aria-pressed={muted}
          onClick={() => onMute(!muted)}
          className={cn(
            ICON_BUTTON,
            muted
              ? "text-[color:var(--app-warning-deep)] dark:text-[color:var(--app-warning-bright)]"
              : "text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]",
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              ICON_ORB,
              muted && "bg-[color:var(--app-warning-deep)]/10 dark:bg-[color:var(--app-warning-bright)]/15",
            )}
          >
            {muted ? (
              <MicOff className="h-4 w-4" aria-hidden />
            ) : (
              <Mic className="h-4 w-4" aria-hidden />
            )}
          </span>
        </button>
        {onToggleExpanded ? (
          <button
            type="button"
            data-testid="one-voice-toggle-panel"
            aria-label={expanded ? "Minimize voice panel" : "Expand voice panel"}
            aria-expanded={Boolean(expanded)}
            onClick={onToggleExpanded}
            className={PANEL_TOGGLE_BUTTON}
          >
            <span aria-hidden="true" className={ICON_ORB}>
              {expanded ? (
                <Minimize2 className="h-4 w-4 shrink-0" aria-hidden />
              ) : (
                <Maximize2 className="h-4 w-4 shrink-0" aria-hidden />
              )}
            </span>
            <span className="sr-only">{expanded ? "Minimize" : "Expand"}</span>
          </button>
        ) : null}
        {beforeStop}
        <button
          type="button"
          data-testid="one-voice-stop"
          data-native-voice-control-id="one_voice_agent_bar_stop"
          aria-label="Stop"
          onClick={onStop}
          className={cn(
            ICON_BUTTON,
            "rounded-r-full text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]",
          )}
        >
          <span
            aria-hidden="true"
            className="pointer-events-none flex size-[42px] items-center justify-center rounded-full border border-foreground/[0.06] bg-foreground/[0.055] transition-[background-color,transform] duration-150 group-hover:bg-foreground/[0.09] group-active:scale-[0.95] dark:border-white/[0.08] dark:bg-white/[0.08] dark:group-hover:bg-white/[0.13]"
          >
            <X className="h-4 w-4" aria-hidden />
          </span>
        </button>
      </div>
    </>
  );
}
