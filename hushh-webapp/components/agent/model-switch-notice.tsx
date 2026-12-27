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

type Notice = { kind: "puppy" } | { kind: "model" | "resume"; model: string };

type Context = Pick<Options, "ownerId" | "threadId"> & {
  active: boolean;
  notice: Notice | null;
  confirmedModel?: string;
};

function noticeText(notice: Notice | null, preference: ModelPreference | null, compact = false) {
  if (!notice) return null;
  if (notice.kind === "puppy") {
    if (compact) return "Puppy One · Separate local session";
    return "Switched to Puppy One · Local device session (separate from cloud chat)";
  }
  if (!preference) return null;
  const model = preference.effective_model;
  if (!model || model !== notice.model) return null;
  const label = preference.choices.find(choice => choice.model_id === model)?.label ||
    formatOwnerModelDisplayLabel(preference.effective_provider, model);
  if (compact) return `${label} · ${notice.kind === "resume" ? "Cloud thread resumed" : "May reread this chat"}`;
  return notice.kind === "resume"
    ? `Switched to ${label} · Cloud thread resumed`
    : `Switched to ${label} · Same chat. The new model may reread earlier messages.`;
}

export function useModelSwitchNotice(options: Options) {
  const { ownerId, threadId, hasTurns, surface, preference } = options;
  const active = Boolean(ownerId && threadId && hasTurns);
  const [context, setContext] = useState<Context>({ ownerId, threadId, active, notice: null });

  const effective = preference?.effective_model;
  const { notice, confirmedModel } = context;
  // Discard the marker before painting another conversation, even on a return trip.
  if (context.ownerId !== ownerId || context.threadId !== threadId || context.active !== active) {
    setContext({ ownerId, threadId, active, notice: null });
  } else if (confirmedModel && effective === confirmedModel) {
    setContext({ ownerId, threadId, active, notice: { kind: "model", model: effective } });
  } else if (notice && notice.kind !== "puppy" && notice.model !== effective) {
    // A background preference refresh must never relabel or revive an old switch.
    setContext({ ...context, notice: null });
  }

  // The picker and voice action both resume the cloud surface before requesting
  // a different model. Only this exact return may accept its later confirmation.
  const resumed: Context = {
    ownerId, threadId, active, notice: effective ? { kind: "resume", model: effective } : null,
  };

  function onSurfaceChange(next: AgentChatSurface) {
    if (active && next !== surface) {
      setContext(next === "puppy" ? { ownerId, threadId, active, notice: { kind: "puppy" } } : resumed);
    }
    options.onSurfaceChange(next);
  }

  function onModelChange(model: string) {
    if (!active) return options.onModelChange(model);
    const expected = surface === "puppy" ? resumed : context;
    options.onModelChange(model, () => {
      setContext(current => current === expected ? { ...current, confirmedModel: model } : current);
    });
  }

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
      className="min-w-0 max-w-full whitespace-normal text-balance [overflow-wrap:anywhere] px-2 py-1 text-center text-[12px] leading-4 text-muted-foreground">
      <span className={compact ? "sr-only sm:not-sr-only" : undefined}>{message}</span>
      {compact && <span aria-hidden="true" className="sm:hidden">{compact}</span>}
    </p>
  );
}
