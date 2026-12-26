"use client";

import { useState } from "react";
import { formatOwnerModelDisplayLabel } from "@/components/agent/one-model-connection";
import type { AgentChatSurface } from "@/components/agent/workspace/agent-message-transforms";
import type { ModelPreference } from "@/lib/services/model-preference-service";

type Options = {
  ownerId: string | null | undefined;
  threadId: string | null | undefined;
  hasTurns: boolean;
  surface: AgentChatSurface;
  preference: ModelPreference | null;
  onSurfaceChange: (surface: AgentChatSurface) => void;
  onModelChange: (model: string, onConfirmed?: () => void) => void;
};

type Notice = { kind: "puppy" | "resume" } | { kind: "model"; model: string };

type Context = Pick<Options, "ownerId" | "threadId"> & {
  active: boolean;
  notice: Notice | null;
};

function noticeText(notice: Notice | null, preference: ModelPreference | null, compact = false) {
  if (!notice) return null;
  if (notice.kind === "puppy") {
    if (compact) return "Puppy One · Separate local session";
    return "Switched to Puppy One · Local device session (separate from cloud chat)";
  }
  if (!preference) return null;
  const model = preference.effective_model;
  if (!model || (notice.kind === "model" && model !== notice.model)) return null;
  const label = preference.choices.find(choice => choice.model_id === model)?.label ||
    formatOwnerModelDisplayLabel(preference.effective_provider, model);
  if (compact) return `${label} · ${notice.kind === "resume" ? "Cloud thread resumed" : "Same thread, fresh cache"}`;
  return notice.kind === "resume"
    ? `Switched to ${label} · Cloud thread resumed`
    : `Switched to ${label} · Thread context continues on a fresh model cache`;
}

export function useModelSwitchNotice(options: Options) {
  const { ownerId, threadId, hasTurns, surface, preference } = options;
  const active = Boolean(ownerId && threadId && hasTurns);
  const [context, setContext] = useState<Context>({ ownerId, threadId, active, notice: null });

  // Discard the marker before painting another conversation, even on a return trip.
  if (context.ownerId !== ownerId || context.threadId !== threadId || context.active !== active) {
    setContext({ ownerId, threadId, active, notice: null });
  }

  function onSurfaceChange(next: AgentChatSurface) {
    if (active && next !== surface) {
      setContext({ ...context, notice: { kind: next === "puppy" ? "puppy" : "resume" } });
    }
    options.onSurfaceChange(next);
  }

  function onModelChange(model: string) {
    // Picking a different cloud model from Puppy also fires onSurfaceChange.
    // In that case keep the resume message and let the confirmed label update.
    if (!active || surface === "puppy") return options.onModelChange(model);
    options.onModelChange(model, () => {
      setContext(current => current === context
        ? { ...current, notice: { kind: "model", model } }
        : current);
    });
  }

  const notice = context.notice;
  const visible = notice && (notice.kind === "puppy") === (surface === "puppy");
  return {
    message: visible ? noticeText(notice, preference) : null,
    compact: visible ? noticeText(notice, preference, true) : null,
    onSurfaceChange, onModelChange,
  };
}

export function ModelSwitchNotice({ message, compact }: { message: string | null; compact?: string | null }) {
  if (!message) return null;
  return (
    <p role="status" data-testid="model-switch-notice" title={message}
      className="min-w-0 max-w-full overflow-x-auto whitespace-nowrap px-2 py-1 text-center text-[12px] leading-4 text-muted-foreground">
      <span className={compact ? "sr-only sm:not-sr-only" : undefined}>{message}</span>
      {compact && <span aria-hidden="true" className="sm:hidden">{compact}</span>}
    </p>
  );
}
