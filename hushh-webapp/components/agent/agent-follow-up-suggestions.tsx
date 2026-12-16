"use client";

import { Check, ChevronRight } from "@/components/icons";
import { MaterialRipple } from "@/lib/morphy-ux/material-ripple";

type FollowUpMessage = {
  id: string;
  role: "user" | "assistant";
  status?: "streaming" | "done" | "error";
  followUps?: string[];
};

/**
 * Suggestions only belong to the newest settled answer. Once the person sends the
 * next turn that answer is no longer last, so its chips disappear without any
 * extra bookkeeping; reloaded history never carries them.
 */
export function visibleFollowUps(
  message: FollowUpMessage,
  latestMessageId: string | null | undefined,
  busy: boolean,
): string[] {
  if (busy || message.id !== latestMessageId) return [];
  if (message.role !== "assistant" || message.status !== "done") return [];
  return message.followUps ?? [];
}

/**
 * Tapping a follow-up invokes the caller-owned next turn. The workspace sends
 * a guarded turn immediately; other consumers can keep their own selection
 * behaviour.
 *
 * Each follow-up renders as a full-width stacked dashed-border action row built
 * with One's Morphy UX tokens and a 44-point touch target. When tapped, the
 * selected option highlights with a solid border and trailing checkmark while
 * sibling choices soften.
 */
export function AgentFollowUpSuggestions({
  suggestions,
  selectedSuggestion = null,
  disabled = false,
  onSelect,
}: {
  suggestions: readonly string[];
  selectedSuggestion?: string | null;
  disabled?: boolean;
  onSelect: (suggestion: string) => void;
}) {
  return (
    <AgentSuggestionList
      suggestions={suggestions}
      selectedSuggestion={selectedSuggestion}
      disabled={disabled}
      label="Suggested follow-ups"
      testId="agent-follow-up-suggestions"
      onSelect={onSelect}
    />
  );
}

/** Welcome uses equal grid tracks; follow-ups render stacked full-width dashed action cards.
 * Both retain the same selection, focus and flat ripple presentation; callers own submission. */
export function AgentSuggestionList({
  suggestions,
  label,
  testId,
  selectedSuggestion = null,
  disabled = false,
  layout = "list",
  onSelect,
}: {
  suggestions: readonly string[];
  label: string;
  testId: string;
  selectedSuggestion?: string | null;
  disabled?: boolean;
  layout?: "list" | "starter-grid";
  onSelect: (suggestion: string) => void;
}) {
  if (suggestions.length === 0) return null;
  const hasSelection = layout === "list" && Boolean(selectedSuggestion);
  return (
    <div
      data-testid={testId}
      role="group"
      aria-label={label}
      className={layout === "starter-grid"
        ? "mt-3 mb-1 grid w-full max-w-2xl grid-cols-1 auto-rows-auto gap-0 text-left sm:auto-rows-fr sm:grid-cols-3 sm:gap-3"
        : "mt-2 mb-2 flex w-full max-w-xl flex-col items-stretch gap-2 text-left"}
    >
      {suggestions.map((suggestion, index) => {
        const isSelected = hasSelection && selectedSuggestion === suggestion;
        const isDimmed = hasSelection && !isSelected;
        return (
          <button
            key={suggestion}
            type="button"
            disabled={disabled}
            data-selected={isSelected ? "true" : undefined}
            onClick={() => onSelect(suggestion)}
            className={`agent-suggestion-item group relative inline-flex !h-auto max-w-full overflow-hidden text-left text-sm font-medium !shadow-none transition-[color,background-color,border-color,opacity,transform] duration-[140ms] ease-[var(--ease-out)] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2 active:!scale-100 active:enabled:opacity-85 disabled:pointer-events-none disabled:opacity-60 ${layout === "starter-grid"
              ? "!min-h-11 w-full !justify-start !rounded-lg !border-0 !bg-transparent items-start gap-3 !px-0 !py-1 sm:!py-1.5 text-foreground"
              : isSelected
                ? "!min-h-11 w-full !justify-between items-center gap-3 !rounded-xl border border-solid border-foreground/80 bg-foreground/[0.045] !px-3.5 !py-2.5 text-foreground font-semibold"
                : `!min-h-11 w-full !justify-between items-center gap-3 !rounded-xl border border-dashed border-border/85 bg-[color:var(--app-card-surface-compact,transparent)] !px-3.5 !py-2.5 text-foreground/90 [@media(hover:hover)_and_(pointer:fine)]:hover:border-foreground/40 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-foreground/[0.03] [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground ${isDimmed ? "opacity-45" : ""}`}`}
          >
            {layout === "starter-grid" ? (
              <span aria-hidden className="flex h-6 w-8 shrink-0 items-center gap-1 text-current">
                <span data-profile-role="group-label" className="text-xs font-medium tabular-nums">{String(index + 1).padStart(2, "0")}</span>
                <ChevronRight className="h-3 w-3 transition-transform duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover:translate-x-0.5" />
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
                  className="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:group-hover:translate-x-0.5 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-[color:var(--app-accent-deep)]"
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
