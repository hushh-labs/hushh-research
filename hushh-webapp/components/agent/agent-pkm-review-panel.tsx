"use client";

import { useId, type ReactNode } from "react";

import { Brain, Check, Loader2, Pencil, X } from "@/components/icons";

import { Button } from "@/components/ui/button";
import {
  describeAgentPkmCardDestination,
  formatAgentPkmCardDestination,
  isReservedPkmCard,
  type AgentPkmPreviewCard,
} from "@/lib/agent/agent-pkm-memory";
import { cn } from "@/lib/utils";

type AgentPkmReviewPanelProps = {
  cards: AgentPkmPreviewCard[];
  saving?: boolean;
  className?: string;
  /** Card ids the owner has kept selected; undefined means every reviewable card. */
  selectedCardIds?: ReadonlySet<string>;
  onToggleCard?: (cardId: string, selected: boolean) => void;
  onToggleGroup?: (cardIds: string[], selected: boolean) => void;
  onSave: () => void;
  onDismiss: () => void;
  onEdit?: () => void;
  /** Owner's domain display names, so chat names a place exactly as Profile does. */
  domainTitles?: ReadonlyMap<string, string>;
  /** Connector notes must show their proposed content before confirmation. */
  showSourceText?: boolean;
  /** A feature may offer finer consent inside the existing review surface. */
  renderCardDetails?: (card: AgentPkmPreviewCard) => ReactNode;
  saveLabel?: string;
  /** Inline business review already owns its identity and consent framing. */
  compact?: boolean;
  /** A feature can compose one consent list while retaining this action shell. */
  reviewContent?: ReactNode;
  showDismissAction?: boolean;
};

type ReviewGroup = { destination: string; cards: AgentPkmPreviewCard[] };

/** Group cards by destination so a long paste reads as a table of contents, not a list. */
function groupReviewCards(
  cards: AgentPkmPreviewCard[],
  destinationOf: (card: AgentPkmPreviewCard) => string,
): ReviewGroup[] {
  const groups = new Map<string, ReviewGroup>();
  for (const card of cards) {
    const destination = destinationOf(card);
    const group = groups.get(destination) || { destination, cards: [] };
    group.cards.push(card);
    groups.set(destination, group);
  }
  return [...groups.values()];
}

function cleanText(value: unknown, maxLength = 120): string {
  const text = String(value || "").trim().replace(/\s+/g, " ");
  if (!text) return "";
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}...`;
}

function titleize(value: string | null | undefined): string {
  return String(value || "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (match) => match.toUpperCase())
    .trim();
}

function cardSensitivity(card: AgentPkmPreviewCard): string {
  const decision = card.structure_decision && typeof card.structure_decision === "object"
    ? card.structure_decision
    : {};
  const labels = decision.sensitivity_labels && typeof decision.sensitivity_labels === "object"
    ? decision.sensitivity_labels as Record<string, unknown>
    : {};
  const path = String(card.primary_json_path || card.target_entity_scope || "").trim();
  return titleize(String(labels[path] || labels[path.split(".")[0] || ""] || "confidential"));
}

export function AgentPkmReviewPanel({
  cards,
  saving = false,
  className,
  selectedCardIds,
  onToggleCard,
  onToggleGroup,
  onSave,
  onDismiss,
  onEdit,
  domainTitles,
  showSourceText = false,
  renderCardDetails,
  saveLabel,
  compact = false,
  reviewContent,
  showDismissAction = true,
}: AgentPkmReviewPanelProps) {
  const panelId = useId();
  const reviewableCards = cards.filter((card) => !isReservedPkmCard(card));
  if (reviewableCards.length === 0) return null;
  const isSelected = (card: AgentPkmPreviewCard) =>
    selectedCardIds ? selectedCardIds.has(card.card_id) : true;
  const selectedCount = reviewableCards.filter(isSelected).length;
  const selectable = Boolean(onToggleCard);
  // The same helper Profile uses, so both read "Saves to A › B › C".
  const destinationOf = (card: AgentPkmPreviewCard) =>
    formatAgentPkmCardDestination(describeAgentPkmCardDestination(card, domainTitles));
  const groups = groupReviewCards(reviewableCards, destinationOf);
  const multiGroup = groups.length > 1;

  const hasFooterPair = showDismissAction || Boolean(onEdit);
  const editInHeader = Boolean(onEdit && showDismissAction);

  return (
    <div
      className={cn(
        compact
          ? "flex flex-col gap-4 text-sm"
          : "rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--card))] p-4 text-sm",
        className
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 gap-2.5">
          {!compact && <div className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
            <Brain className="h-4 w-4" />
          </div>}
          <div className="min-w-0">
            <p className="font-medium text-foreground">{compact ? "Save details" : "Save this memory?"}</p>
            {!compact && <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              One needs your review before this is stored.
            </p>}
          </div>
        </div>
        {editInHeader ? (
          <Button
            type="button"
            variant="ghost"
            size="compact"
            className="shrink-0 gap-1.5"
            onClick={onEdit}
            disabled={saving}
          >
            <Pencil className="h-3.5 w-3.5" />
            Edit
          </Button>
        ) : null}
      </div>

      <div className={compact ? "space-y-4" : "mt-3 max-h-96 space-y-3 overflow-y-auto rounded-[12px] border border-[color:var(--app-card-border-standard)] bg-background p-2 pr-1"} data-testid="agent-pkm-review-list">
        {reviewContent ?? groups.map((group) => {
          const groupIds = group.cards.map((card) => card.card_id);
          const groupSelected = group.cards.filter(isSelected).length;
          return (
            <section key={group.destination} className="space-y-1.5" data-testid="agent-pkm-review-group">
              {multiGroup ? (
                <div className="flex items-center justify-between gap-2 px-1">
                  <p className="text-xs font-semibold text-foreground">
                    {group.destination}
                    <span className="ml-2 tabular-nums text-muted-foreground">
                      {selectable ? `${groupSelected}/${group.cards.length}` : group.cards.length}
                    </span>
                  </p>
                  {selectable && onToggleGroup ? (
                    <button
                      type="button"
                      className="text-xs font-medium text-muted-foreground underline-offset-4 hover:underline"
                      onClick={() => onToggleGroup(groupIds, groupSelected !== group.cards.length)}
                      disabled={saving}
                    >
                      {groupSelected === group.cards.length ? "Skip group" : "Keep group"}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {group.cards.map((card) => {
                const selected = isSelected(card);
                return (
                  <div
                    key={card.card_id}
                    className={cn(
                      compact ? "min-w-0 py-2 text-xs" : "flex gap-2 rounded-lg px-3 py-2.5 text-xs",
                      compact ? "" : selected ? "bg-muted/35" : "bg-muted/15 opacity-70",
                    )}
                    data-testid="agent-pkm-review-card"
                    data-selected={selected ? "true" : "false"}
                  >
                    {selectable && !compact ? (
                      <input
                        id={`${panelId}-${card.card_id}`}
                        type="checkbox"
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--app-accent)]"
                        checked={selected}
                        disabled={saving}
                        onChange={(event) => onToggleCard?.(card.card_id, event.target.checked)}
                        aria-label={`Keep: ${cleanText(card.source_text, 80) || destinationOf(card)}`}
                      />
                    ) : null}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-start justify-between gap-3">
                        <label htmlFor={selectable && !compact ? `${panelId}-${card.card_id}` : undefined} className="font-medium text-foreground">
                          {multiGroup && !showSourceText && !compact ? cleanText(card.source_text, 140) || destinationOf(card) : destinationOf(card)}
                        </label>
                        {!compact && <span className="shrink-0 rounded-full border border-border/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {cardSensitivity(card)}
                        </span>}
                      </div>
                      {renderCardDetails ? renderCardDetails(card) : showSourceText && card.source_text ? (
                        <p className="whitespace-pre-wrap break-words text-sm leading-5 text-foreground">{card.source_text}</p>
                      ) : null}
                      {multiGroup || compact ? null : card.confirmation_reason ? (
                        <p className="leading-5 text-muted-foreground">{cleanText(card.confirmation_reason, 120)}</p>
                      ) : null}
                      {(card.validation_hints || []).includes("possible_duplicate") ? (
                        <p className="leading-5 text-muted-foreground">Looks similar to something already in Memory.</p>
                      ) : null}
                      {card.sharing_impact?.active_recipient_count ? (
                        <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 leading-5 text-foreground">
                          {cleanText(card.sharing_impact.summary, 160)}
                        </p>
                      ) : multiGroup || compact ? null : (
                        <p className="leading-5 text-muted-foreground">Private to Agent One. Consent required to share.</p>
                      )}
                    </div>
                  </div>
                );
              })}
            </section>
          );
        })}
      </div>

      <div
        className={cn(
          hasFooterPair ? "grid w-full grid-cols-2 items-center gap-2" : "flex justify-end gap-2",
          !compact && "mt-3.5 border-t border-[color:var(--app-card-border-standard)] pt-3",
        )}
      >
        {onEdit && !editInHeader ? (
          <Button
            type="button"
            variant="subdued"
            size="sm"
            className="h-9 min-h-9 w-full justify-center gap-1.5"
            onClick={onEdit}
            disabled={saving}
          >
            <Pencil className="h-3.5 w-3.5" />
            Edit
          </Button>
        ) : null}
        {showDismissAction ? (
          <Button
            type="button"
            variant="subdued"
            size="sm"
            className="h-9 min-h-9 w-full justify-center gap-1.5"
            onClick={onDismiss}
            disabled={saving}
          >
            <X className="h-3.5 w-3.5" />
            Skip
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          className={cn("h-9 min-h-9 gap-1.5", hasFooterPair && "w-full justify-center")}
          onClick={onSave}
          disabled={saving || selectedCount === 0}
          data-testid="agent-pkm-review-save"
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          {saveLabel || (selectable && selectedCount !== reviewableCards.length
            ? `Save ${selectedCount} of ${reviewableCards.length}`
            : `Save all ${reviewableCards.length}`)}
        </Button>
      </div>
    </div>
  );
}
