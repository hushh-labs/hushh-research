"use client";

import { useId } from "react";
import { OnePresenceAvatar } from "@/components/agent/one-presence-avatar";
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
  waking: "Starting up",
  unlocking: "Unlocking memory",
  thinking: "Thinking",
  working: "Working",
  reconnecting: "Reconnecting to One",
};

/**
 * Retained for compatibility with existing imports; contains only the real,
 * non-speculative base phase label rather than rotating fictional verbs.
 */
export const ONE_PERSONA_THINKING_PHRASES = [
  ONE_TURN_PHASE_LABELS.thinking,
] as const;

/** One beside the dots, for a chat that has no header with the mascot. */
export function OneThinkingMascot({ phase = "thinking" }: { phase?: OneTurnPendingPhase }) {
  return <OnePresenceAvatar state={phase === "working" ? "working" : "thinking"} className="size-9 shrink-0" />;
}

/**
 * The chat shows only three dots while a turn loads. What One is doing is
 * named once, beside the mascot at the top of the chat, so the same words never
 * appear in both places. The phase or label stays available to screen readers.
 */
export function OneThinkingIndicator({
  phase = "thinking",
  label,
  className,
}: {
  phase?: OneTurnPendingPhase;
  label?: string | null;
  className?: string;
}) {
  const labelId = useId();
  const explicitLabel =
    typeof label === "string" && label.trim().length > 0 ? label.trim() : null;
  const accessibleLabel = explicitLabel ?? ONE_TURN_PHASE_LABELS[phase];

  return (
    <span
      role="status"
      aria-live="polite"
      aria-labelledby={labelId}
      data-testid="one-thinking-indicator"
      data-turn-phase={phase}
      className={cn("inline-flex h-6 items-center gap-1.5 py-0.5", className)}
    >
      <span aria-hidden="true" className="one-typing-rhythm-dot" />
      <span aria-hidden="true" className="one-typing-rhythm-dot" />
      <span aria-hidden="true" className="one-typing-rhythm-dot" />
      <span id={labelId} className="sr-only">{accessibleLabel}</span>
    </span>
  );
}
