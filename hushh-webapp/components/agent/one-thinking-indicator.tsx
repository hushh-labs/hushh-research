"use client";

import { cn } from "@/lib/utils";

/**
 * Real, phase-accurate pending labels for a live One turn.
 *
 * Never invent speculative activity copy (for example rotating fake "wiki" or
 * "distilling" verbs before the sandbox is even awake). Only surface the true
 * runtime phase emitted by wake, session unlock, reconnect, or active SSE work.
 */
export type OneTurnPendingPhase =
  | "waking"
  | "unlocking"
  | "thinking"
  | "working"
  | "reconnecting";

export const ONE_TURN_PHASE_LABELS: Readonly<Record<OneTurnPendingPhase, string>> = {
  waking: "Starting up…",
  unlocking: "Unlocking memory…",
  thinking: "Thinking…",
  working: "Working…",
  reconnecting: "Reconnecting to One…",
};

/**
 * Retained for compatibility with existing imports; contains only the real,
 * non-speculative base phase label rather than rotating fictional verbs.
 */
export const ONE_PERSONA_THINKING_PHRASES = [
  ONE_TURN_PHASE_LABELS.thinking,
] as const;

export function OneThinkingIndicator({
  phase = "thinking",
  label,
  hideLabel = false,
  className,
}: {
  phase?: OneTurnPendingPhase;
  label?: string | null;
  hideLabel?: boolean;
  className?: string;
}) {
  const explicitLabel =
    typeof label === "string" && label.trim().length > 0 ? label.trim() : null;
  const fallbackLabel = ONE_TURN_PHASE_LABELS[phase];
  const showVisibleLabel = !hideLabel;
  const accessibleLabel = explicitLabel ?? fallbackLabel;

  return (
    <span
      data-testid="one-thinking-indicator"
      data-turn-phase={phase}
      className={cn(
        "inline-flex items-center gap-2 rounded-full border border-[color:var(--app-glass-border)]/75 bg-[color:var(--app-card-surface-default-solid)]/85 px-3 py-1 text-[13px] font-medium leading-5 shadow-[0_1px_4px_rgba(15,23,42,0.04)] backdrop-blur-md dark:border-white/[0.1] dark:bg-[#0A0A0C]/90 dark:shadow-none",
        className,
      )}
    >
      <span
        className="one-typing-rhythm inline-flex items-center gap-[4px] py-0.5"
        aria-hidden="true"
      >
        <span className="one-typing-rhythm-dot" />
        <span className="one-typing-rhythm-dot" />
        <span className="one-typing-rhythm-dot" />
      </span>
      {showVisibleLabel ? (
        <span className="one-thinking-shimmer-text tracking-[-0.01em]">
          {accessibleLabel}
        </span>
      ) : (
        <span className="sr-only">{accessibleLabel}</span>
      )}
    </span>
  );
}
