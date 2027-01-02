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
 * Follow-ups sit in a compact inset group aligned to the assistant column.
 * Each row has a 44-point touch target. When tapped, the selected row highlights with a trailing
 * checkmark while sibling rows soften.
 */
export function AgentFollowUpSuggestions({
  suggestions,
  selectedSuggestion = null,
  disabled = false,
  busy = false,
  disabledReason,
  presentation = "inset",
  onSelect,
}: {
  suggestions: readonly (string | NextAction)[];
  /** The message a tapped button sent, while that turn starts. */
  selectedSuggestion?: string | null;
  disabled?: boolean;
  busy?: boolean;
  disabledReason?: string;
  presentation?: "inset" | "plain";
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
      layout={presentation === "inset" ? "inset" : "list"}
      onSelect={onSelect}
    />
  );
}

/** Welcome uses equal grid tracks; follow-ups use compact text rows.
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
  layout?: "list" | "inset" | "starter-grid";
  onSelect: (suggestion: string) => void;
}) {
  const disabledDescriptionId = useId();
  if (suggestions.length === 0) return null;
  const isStarter = layout === "starter-grid";
  const isInset = layout === "inset";
  const hasSelection = !isStarter && Boolean(selectedSuggestion);
  const showDisabledReason = Boolean(disabled && disabledReason);
  return (
    <div
      data-testid={testId}
      data-chat-latest-controls={latestControls ? "true" : undefined}
      role="group"
      aria-label={label}
      aria-busy={busy || undefined}
      aria-describedby={showDisabledReason ? disabledDescriptionId : undefined}
      className={isStarter
        ? `mt-3 mb-1 grid w-full max-w-2xl grid-cols-1 auto-rows-auto gap-0 text-left sm:auto-rows-fr sm:gap-3 ${
          suggestions.length === 4 ? "sm:grid-cols-2" : "sm:grid-cols-3"}`
        : isInset
          ? "mt-3 flex w-full flex-wrap items-center gap-2 text-left"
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
        const isPrimaryPill = isInset && index === 0 && !hasSelection;
        return (
          <button
            key={suggestion}
            type="button"
            disabled={disabled}
            title={disabled && disabledReason ? disabledReason : undefined}
            data-selected={isSelected ? "true" : undefined}
            onClick={() => onSelect(prompt)}
            className={`agent-suggestion-item group relative inline-flex !h-auto max-w-full overflow-hidden text-left text-sm font-medium !shadow-none transition-[color,background-color,border-color,opacity,transform] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] ${isInset ? "focus-visible:ring-offset-1" : "focus-visible:ring-offset-2"} active:!scale-100 active:enabled:opacity-85 disabled:pointer-events-none disabled:opacity-60 ${isStarter
              ? "!min-h-[max(44px,2.75rem)] w-full !justify-start !rounded-lg !border-0 !bg-transparent items-start gap-[clamp(0.4em,1.5vw,0.7em)] !px-0 !py-[0.45em] text-foreground"
              : isInset
                ? `!min-h-11 sm:[@media(hover:hover)_and_(pointer:fine)]:!min-h-9 !justify-center items-center gap-1.5 !rounded-[10px] border !px-3.5 !py-1.5 text-[13.5px] ${
                    isSelected
                      ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)] font-semibold"
                      : isPrimaryPill
                        ? "border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)] [@media(hover:hover)_and_(pointer:fine)]:hover:border-[color:var(--app-accent)]"
                        : `border-[color:color-mix(in_oklab,var(--foreground)_13%,transparent)] bg-[color:color-mix(in_oklab,var(--foreground)_4%,var(--background))] text-foreground/90 [@media(hover:hover)_and_(pointer:fine)]:hover:border-[color:var(--app-accent-border)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[color:var(--app-accent-tint)]/60 ${isDimmed ? "opacity-45" : ""}`
                  }`
              : isSelected
                ? "!min-h-11 w-full !justify-between items-center gap-3 !rounded-lg !border-0 !bg-transparent !px-0 !py-1.5 text-foreground font-semibold"
                : `!min-h-11 w-full !justify-between items-center gap-3 !rounded-lg !border-0 !bg-transparent !px-0 !py-1.5 text-foreground/90 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground ${isDimmed ? "opacity-45" : ""}`}`}
          >
            {isStarter ? (
              <span aria-hidden className="flex h-5 shrink-0 items-center text-muted-foreground">
                <ChevronRight className="size-3.5 transition-transform motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover:translate-x-0.5" />
              </span>
            ) : null}
            <span data-profile-role={layout === "starter-grid" ? "label" : undefined} className="min-w-0 whitespace-normal leading-5 [overflow-wrap:anywhere]">{suggestion}</span>
            {!isStarter && !isInset ? (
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
            ) : isInset && isSelected ? (
              <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
            ) : null}
            <MaterialRipple variant="none" effect="glass" disabled={disabled} disableHover={layout === "starter-grid"} />
          </button>
        );
      })}
    </div>
  );
}
