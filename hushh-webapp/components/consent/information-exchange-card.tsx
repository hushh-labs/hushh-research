"use client";

import { useCallback, useId, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { BodyText, HelperText, MediumRowLabel } from "@/components/app-ui/typography";
import { FlowActionGroup } from "@/components/app-ui/flow-actions";
import { formatCommerceMoney } from "@/lib/services/scope-commerce-service";
import type {
  CoverageStatus,
  EscrowStatus,
  ExchangeEvidenceRef,
  ExchangeKind,
} from "@/lib/services/information-exchange-service";

export type InformationExchangeCardProps = {
  requestId: string;
  recipientName: string;
  exchangeKind: ExchangeKind;
  title: string;
  summary: string;
  coverage: CoverageStatus;
  missingPeriods?: string[];
  evidence?: ExchangeEvidenceRef[];
  initialAmountCents?: number;
  allowPriceEdit?: boolean;
  defaultViewOnly?: boolean;
  status?: EscrowStatus;
  sessionLockdownNotice?: string | null;
  busy?: boolean;
  errorMessage?: string | null;
  onAllow: (decision: {
    amountCents: number;
    viewOnly: boolean;
  }) => Promise<void> | void;
  onCancelOrRevoke: () => Promise<void> | void;
};

const KIND_LABELS: Record<ExchangeKind, string> = {
  personal_details: "Personal details",
  connected_answer: "Connected answer",
  document_copy: "Sealed Hussh copy",
  secret_item: "Single secret item",
};

const COVERAGE_LABELS: Record<CoverageStatus, string> = {
  matched: "Matched",
  partial: "Partial coverage",
  no_match: "No matching items",
};

export function InformationExchangeCard({
  requestId,
  recipientName,
  exchangeKind,
  title,
  summary,
  coverage,
  missingPeriods = [],
  evidence = [],
  initialAmountCents = 0,
  allowPriceEdit = true,
  defaultViewOnly = false,
  status = "pending",
  sessionLockdownNotice = null,
  busy = false,
  errorMessage = null,
  onAllow,
  onCancelOrRevoke,
}: InformationExchangeCardProps) {
  const priceInputId = useId();
  const viewOnlyId = useId();
  const [priceDollars, setPriceDollars] = useState<string>(
    initialAmountCents > 0 ? (initialAmountCents / 100).toFixed(2) : "0",
  );
  const [viewOnly, setViewOnly] = useState<boolean>(defaultViewOnly);
  const [submitting, setSubmitting] = useState(false);

  const parsedDollars = Number.parseFloat(priceDollars);
  const normalizedCents =
    Number.isFinite(parsedDollars) && parsedDollars >= 0
      ? Math.min(1_000_000, Math.round(parsedDollars * 100))
      : 0;
  const isPaid = normalizedCents > 0;
  const isPending = status === "pending";
  const isFinal = status === "cancelled" || status === "revoked" || status === "expired";

  const handleAllow = useCallback(async () => {
    if (busy || submitting || !isPending) return;
    setSubmitting(true);
    try {
      await onAllow({ amountCents: normalizedCents, viewOnly });
    } finally {
      setSubmitting(false);
    }
  }, [busy, submitting, isPending, onAllow, normalizedCents, viewOnly]);

  const handleCancel = useCallback(async () => {
    if (busy || submitting || isFinal) return;
    setSubmitting(true);
    try {
      await onCancelOrRevoke();
    } finally {
      setSubmitting(false);
    }
  }, [busy, submitting, isFinal, onCancelOrRevoke]);

  const allowLabel = isPaid
    ? `Allow & escrow for ${formatCommerceMoney(normalizedCents)}`
    : "Allow & release now";

  const statusLine =
    status === "escrowed"
      ? `Sealed for ${recipientName}. Releases automatically as soon as payment is confirmed, with no second approval needed.`
      : status === "released"
        ? `Sealed and delivered to ${recipientName}. Your vault and Google Drive permissions were not changed.`
        : status === "revoked"
          ? "Access removed and shared copy deleted."
          : status === "cancelled"
            ? "Request cancelled before release."
            : null;

  return (
    <section
      data-testid="information-exchange-card"
      data-request-id={requestId}
      data-exchange-kind={exchangeKind}
      className="space-y-3 rounded-[var(--app-card-radius)] border border-border/70 bg-card p-4"
      aria-label={`Information exchange review for ${recipientName}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5">
          <HelperText>{KIND_LABELS[exchangeKind]}</HelperText>
          <MediumRowLabel>{title}</MediumRowLabel>
        </div>
        <span
          data-testid="exchange-coverage-badge"
          data-coverage={coverage}
          className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-foreground"
        >
          {COVERAGE_LABELS[coverage]}
        </span>
      </div>

      <BodyText>{summary}</BodyText>

      {coverage === "partial" && missingPeriods.length > 0 ? (
        <div
          role="status"
          data-testid="exchange-missing-periods"
          className="rounded-[var(--app-card-radius-compact)] bg-muted/50 px-3 py-2"
        >
          <HelperText>
            Missing periods: {missingPeriods.join(", ")}. You can share the partial match as-is or cancel.
          </HelperText>
        </div>
      ) : null}

      {sessionLockdownNotice ? (
        <div
          role="status"
          data-testid="exchange-session-lockdown"
          className="rounded-[var(--app-card-radius-compact)] bg-muted/50 px-3 py-2"
        >
          <HelperText>{sessionLockdownNotice}</HelperText>
        </div>
      ) : null}

      {evidence.length > 0 ? (
        <ul className="space-y-1 border-t border-border/50 pt-2" aria-label="Matched items">
          {evidence.map((item) => (
            <li key={item.file_id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="min-w-0 break-words font-medium text-foreground">{item.title}</span>
              {item.modified_time ? (
                <span className="ml-auto shrink-0 whitespace-nowrap text-muted-foreground">{item.modified_time.slice(0, 10)}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {isPending ? (
        <div className="space-y-2.5 border-t border-border/50 pt-2.5">
          {allowPriceEdit && exchangeKind !== "secret_item" ? (
            <div className="flex items-center justify-between gap-3">
              <label htmlFor={priceInputId} className="text-xs font-medium text-muted-foreground">
                Price (USD, 0 for free)
              </label>
              <input
                id={priceInputId}
                type="number"
                min="0"
                max="10000"
                step="0.50"
                inputMode="decimal"
                value={priceDollars}
                disabled={busy || submitting}
                onChange={(event) => setPriceDollars(event.target.value)}
                className="h-9 w-28 rounded-[var(--app-input-radius,12px)] border border-border bg-background px-3 py-1 text-right text-base font-medium tabular-nums text-foreground sm:text-sm"
              />
            </div>
          ) : null}

          {exchangeKind === "document_copy" ? (
            <div className="flex items-center gap-2">
              <Checkbox
                id={viewOnlyId}
                checked={viewOnly}
                disabled={busy || submitting}
                onCheckedChange={(checked) => setViewOnly(checked === true)}
              />
              <label htmlFor={viewOnlyId} className="text-xs text-muted-foreground">
                View-only sealed snapshot (no raw download)
              </label>
            </div>
          ) : null}

          <HelperText data-testid="exchange-zero-knowledge-disclosure">
            {isPaid
              ? "Sealed end-to-end on your device once. Releases automatically to " +
                recipientName +
                " after payment is confirmed, with no second approval needed."
              : "Sealed end-to-end on your device for " +
                recipientName +
                ". hussh never sees your unencrypted content and never modifies your Google Drive permissions."}
          </HelperText>
        </div>
      ) : null}

      {statusLine ? (
        <p role="status" data-testid="exchange-status-line" className="text-xs font-medium text-foreground">
          {statusLine}
        </p>
      ) : null}

      {errorMessage ? (
        <p role="alert" className="text-xs font-medium text-destructive">
          {errorMessage}
        </p>
      ) : null}

      {!isFinal ? (
        <FlowActionGroup
          primary={
            isPending ? (
              <Button
                type="button"
                disabled={busy || submitting || coverage === "no_match"}
                onClick={() => {
                  void handleAllow();
                }}
              >
                {allowLabel}
              </Button>
            ) : (
              <Button
                type="button"
                variant="none"
                disabled={busy || submitting}
                onClick={() => {
                  void handleCancel();
                }}
              >
                Revoke access
              </Button>
            )
          }
          secondary={
            isPending ? (
              <Button
                type="button"
                variant="none"
                disabled={busy || submitting}
                onClick={() => {
                  void handleCancel();
                }}
              >
                Cancel
              </Button>
            ) : undefined
          }
        />
      ) : null}
    </section>
  );
}
