"use client";

import { ConsentAgentIcon, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { CONSENT_DECISION_LABELS } from "@/lib/consent/consent-decision-contract";
import { formatCommerceMoney } from "@/lib/services/scope-commerce-service";

export type IncomingConsentBannerItem = {
  requestId: string;
  bundleId?: string | null;
  requesterLabel: string;
  scopeLabel: string;
  priceCoins?: number;
};

export function IncomingConsentChatBanner({
  item,
  onReview,
  onReviewInChat,
  onDismiss,
}: {
  item: IncomingConsentBannerItem | null;
  onReview?: (item: IncomingConsentBannerItem) => void;
  /** Backwards-compatible alias for callers not yet migrated to onReview. */
  onReviewInChat?: (item: IncomingConsentBannerItem) => void;
  onDismiss: () => void;
}) {
  if (!item) return null;
  const handleReview = onReview ?? onReviewInChat;
  const priceTag =
    typeof item.priceCoins === "number" && item.priceCoins > 0
      ? `${formatCommerceMoney(item.priceCoins)} reserved`
      : null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="incoming-consent-chat-banner"
      className="pointer-events-none fixed inset-x-0 top-[calc(var(--top-inset,0px)+var(--agent-chat-header-row-height,56px)+10px)] z-50 flex justify-center px-3 sm:px-4"
    >
      <div className="pointer-events-auto flex w-full max-w-lg flex-wrap items-center gap-3 rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3.5 py-2.5 shadow-[0_14px_36px_-20px_rgba(0,0,0,0.28)] [contain:layout_style_paint]">
        <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center">
          <ConsentAgentIcon className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0 grow basis-40">
          <p className="break-words text-sm font-semibold leading-5 text-foreground">
            {item.requesterLabel} wants your {item.scopeLabel}
          </p>
          {priceTag ? (
            <p className="text-xs font-medium text-muted-foreground tabular-nums">
              {priceTag}
            </p>
          ) : (
            <p className="break-words text-xs text-muted-foreground">
              Waiting for your decision
            </p>
          )}
        </div>
        <Button
          type="button"
          size="sm"
          className="h-9 shrink-0 rounded-full px-3.5 text-xs font-medium"
          data-testid="incoming-consent-review-in-chat"
          onClick={() => handleReview?.(item)}
        >
          {CONSENT_DECISION_LABELS.review}
        </Button>
        <button
          type="button"
          aria-label="Dismiss request banner"
          onClick={onDismiss}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
