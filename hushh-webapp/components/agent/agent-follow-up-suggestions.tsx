"use client";

import { useId } from "react";
import { Check, ChevronRight } from "@/components/icons";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import type { NextAction } from "@/lib/agent/follow-up-suggestions";
import { isBareReviewReply } from "@/lib/agent/mcp-review-typed-reply";

type FollowUpMessage = {
  id: string;
  role: "user" | "assistant";
  status?: "streaming" | "done" | "error";
  followUps?: NextAction[];
};

/**
 * Next steps only belong to the newest settled answer. Once the person sends the
 * next turn that answer is no longer last, so its buttons disappear without any
 * extra bookkeeping; saved chats carry them for the newest answer only.
 *
 * A next step never does a card's job. Only words typed in the message box can answer a
 * waiting card, so a button that just says yes or no would do nothing the person expects.
 * Beside a Connect card, a second Connect button only repeats it.
 */
export function visibleFollowUps(
  message: FollowUpMessage,
  latestMessageId: string | null | undefined,
  busy: boolean,
  connectCardShown = false,
): NextAction[] {
  if (busy || message.id !== latestMessageId) return [];
  if (message.role !== "assistant" || message.status !== "done") return [];
  return (message.followUps ?? []).filter(({ kind, prompt }) =>
    !(connectCardShown && kind === "connect") && !isBareReviewReply(prompt));
}

/**
 * Tapping a follow-up invokes the caller-owned next turn. The workspace sends
 * a guarded turn immediately; other consumers can keep their own selection
 * behaviour.
 *
 * Each follow-up renders as a quiet borderless, transparent, left-aligned action
 * row matching One's layout contract (44-point touch target, aligned to the
 * assistant column). When tapped, the selected row highlights with a trailing
 * checkmark while sibling rows soften.
 */
export function AgentFollowUpSuggestions({
  suggestions,
  selectedSuggestion = null,
  disabled = false,
  busy = false,
  disabledReason,
  onSelect,
}: {
  suggestions: readonly (string | NextAction)[];
  /** The message a tapped button sent, while that turn starts. */
  selectedSuggestion?: string | null;
  disabled?: boolean;
  busy?: boolean;
  disabledReason?: string;
  /** Receives the exact message to send, which can say more than the button. */
  onSelect: (prompt: string) => void;
}) {
  return (
    <AgentSuggestionList
      suggestions={suggestions}
      selectedSuggestion={selectedSuggestion}
      disabled={disabled}
      busy={busy}
      disabledReason={disabledReason}
      label="Suggested follow-ups"
      testId="agent-follow-up-suggestions"
      latestControls
      onSelect={onSelect}
    />
  );
}

/** Welcome uses equal grid tracks; follow-ups remain quiet borderless text rows.
 * Both retain the same selection, focus and flat ripple presentation; callers own submission. */
export function AgentSuggestionList({
  suggestions,
  label,
  testId,
  selectedSuggestion = null,
  disabled = false,
  busy = false,
  disabledReason,
  layout = "list",
  latestControls = false,
  onSelect,
}: {
  suggestions: readonly (string | NextAction)[];
  label: string;
  testId: string;
  /** The latest answer's own choices: transcript geometry keeps them clear of
   * the floating Jump to latest pill (see `latestResponseControlsReached`). */
  latestControls?: boolean;
  selectedSuggestion?: string | null;
  disabled?: boolean;
  busy?: boolean;
  disabledReason?: string;
  layout?: "list" | "starter-grid";
  onSelect: (suggestion: string) => void;
}) {
  const disabledDescriptionId = useId();
  if (suggestions.length === 0) return null;
  const hasSelection = layout === "list" && Boolean(selectedSuggestion);
  const showDisabledReason = Boolean(disabled && disabledReason);
  return (
    <div
      data-testid={testId}
      data-chat-latest-controls={latestControls ? "true" : undefined}
      role="group"
      aria-label={label}
      aria-busy={busy || undefined}
      aria-describedby={showDisabledReason ? disabledDescriptionId : undefined}
      className={layout === "starter-grid"
        ? "mt-3 mb-1 grid w-full max-w-2xl grid-cols-1 auto-rows-auto gap-0 text-left sm:auto-rows-fr sm:grid-cols-3 sm:gap-3"
        : "mt-2 mb-2 flex w-full max-w-xl flex-col items-stretch gap-0 text-left"}
    >
      {showDisabledReason ? (
        <span id={disabledDescriptionId} className="sr-only">
          {disabledReason}
        </span>
      ) : null}
      {suggestions.map((item, index) => {
        const { label: suggestion, prompt } = typeof item === "string" ? { label: item, prompt: item } : item;
        const isSelected = hasSelection && selectedSuggestion === prompt;
        const isDimmed = hasSelection && !isSelected;
        return (
          <button
            key={suggestion}
            type="button"
            disabled={disabled}
            title={disabled && disabledReason ? disabledReason : undefined}
            data-selected={isSelected ? "true" : undefined}
            onClick={() => onSelect(prompt)}
            className={`agent-suggestion-item group relative inline-flex !h-auto max-w-full overflow-hidden text-left text-sm font-medium !shadow-none transition-[color,background-color,opacity,transform] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2 active:!scale-100 active:enabled:opacity-85 disabled:pointer-events-none disabled:opacity-60 ${layout === "starter-grid"
              ? "!min-h-11 w-full !justify-start !rounded-lg !border-0 !bg-transparent items-start gap-3 !px-0 !py-1 sm:!py-1.5 text-foreground"
              : isSelected
                ? "!min-h-11 w-full !justify-between items-center gap-3 !rounded-lg !border-0 !bg-transparent !px-0 !py-1.5 text-foreground font-semibold"
                : `!min-h-11 w-full !justify-between items-center gap-3 !rounded-lg !border-0 !bg-transparent !px-0 !py-1.5 text-foreground/90 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground ${isDimmed ? "opacity-45" : ""}`}`}
          >
            {layout === "starter-grid" ? (
              <span aria-hidden className="flex h-6 w-8 shrink-0 items-center gap-1 text-current">
                <span data-profile-role="group-label" className="text-xs font-medium tabular-nums">{String(index + 1).padStart(2, "0")}</span>
                <ChevronRight className="h-3 w-3 transition-transform motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover:translate-x-0.5" />
              </span>
            ) : null}
            <span data-profile-role={layout === "starter-grid" ? "label" : undefined} className="min-w-0 whitespace-normal leading-5 [overflow-wrap:anywhere]">{suggestion}</span>
            {layout === "list" ? (
              isSelected ? (
                <Check
                  className="h-4 w-4 shrink-0 text-foreground"
                  aria-hidden
                />
              ) : (
                <ChevronRight
                  className="h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover:translate-x-0.5 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-[color:var(--app-accent-deep)]"
                  aria-hidden
                />
              )
            ) : null}
            <MaterialRipple variant="none" effect="glass" disabled={disabled} disableHover={layout === "starter-grid"} />
          </button>
        );
      })}
    </div>
  );
}
