"use client";

import React from "react";
import { useEffect, useId, useState } from "react";
import { ArrowUpRight, ConsentAgentIcon, ExternalLink, ShieldCheck, ShieldOff, WalletAgentIcon } from "@/components/icons";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { humanizeConsentDescription } from "@/lib/consent/consent-display";
import { REQUEST_DURATION_OPTIONS } from "@/lib/agent/action-directive-summary";
import { AuthService } from "@/lib/services/auth-service";
import {
  ScopeCommerceService,
  formatCommerceMicroUsd,
  formatCommerceMoney,
  type NegativeNetAcknowledgement,
  type ScopeCommerceRequest,
} from "@/lib/services/scope-commerce-service";
import { ClarificationCard } from "@/components/one-location/redesign/clarification-card";
import type { ClientPrompt } from "@/lib/one-location/types";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import { ConnectorBrandMark, type ConnectorBrand } from "@/components/agent/connector-brand-mark";
import calendarPresentation from "@/components/calendar/calendar-presentation.module.css";
import { SpecialistDirectiveActions } from "@/components/agent/specialist-directive-actions";

// ─── Action mode (existing contract, unchanged) ───────────────────────────────

export type SpecialistCardProps = {
  summary: string;
  brand?: ConnectorBrand;
  /** Exact reviewed terms, one labelled line each, shown under the summary. */
  details?: { label: string; value: string }[];
  /** Exact items the action touches (e.g. one line per email), shown for review. */
  items?: string[];
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
  /** Replaces "Working…" while busy, e.g. while a Google sign-in window is open. */
  busyLabel?: string;
  /** Keeps Cancel available while busy, so an open sign-in can be abandoned. */
  cancelWhileBusy?: boolean;
  reviewPulse?: boolean;
  reviewNudge?: string | null;
};

export function SpecialistDirectiveCard({
  summary,
  brand,
  details,
  items,
  confirmLabel,
  onConfirm,
  onCancel,
  busy,
  busyLabel,
  cancelWhileBusy = false,
  reviewPulse = false,
  reviewNudge = null,
}: SpecialistCardProps) {
  return (
    <div
      className={`${brand === "calendar" ? calendarPresentation.calendarDirective : ""} rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--app-card-surface-default-solid))] p-3.5`}
      data-testid="specialist-directive-card"
      data-review-pulse={reviewPulse ? "true" : undefined}
      data-connect-type-scale={brand === "calendar" ? "page" : undefined}
    >
      <div className="flex items-center gap-3">
        {brand ? <ConnectorBrandMark brand={brand} /> : null}
        <p className={`min-w-0 text-foreground/90 ${brand === "calendar" ? calendarPresentation.windowPrimary : "text-sm font-medium"}`}>{summary}</p>
      </div>
      {details && details.length > 0 ? (
        <dl className={`mt-2 space-y-1 ${brand === "calendar" ? calendarPresentation.support : "text-sm"}`} data-testid="specialist-directive-details">
          {details.map((line) => (
            <div key={line.label} className="flex gap-2">
              <dt className="shrink-0 text-foreground/55">{line.label}</dt>
              <dd className={`min-w-0 whitespace-pre-wrap break-words text-foreground/90 ${brand === "calendar" ? calendarPresentation.windowPrimary : "font-medium"}`}>
                {line.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {items && items.length > 0 ? (
        <ul
          className={`mt-2 space-y-1 text-foreground/70 ${brand === "calendar" ? calendarPresentation.support : "text-xs"}`}
          data-testid="specialist-directive-items"
        >
          {items.map((item, index) => (
            <li key={index} className="truncate">
              {item}
            </li>
          ))}
        </ul>
      ) : null}
      {reviewNudge ? (
        <p role="status" data-testid="specialist-directive-review-nudge" className="mt-2.5 text-xs font-medium text-[color:var(--app-accent)]">
          {reviewNudge}
        </p>
      ) : null}
      <SpecialistDirectiveActions
        brand={brand}
        confirmLabel={confirmLabel}
        onConfirm={onConfirm}
        onCancel={onCancel}
        busy={busy}
        busyLabel={busyLabel}
        cancelWhileBusy={cancelWhileBusy}
        reviewPulse={reviewPulse}
      />
    </div>
  );
}

// ─── Prompt mode (disambiguation / selection) ─────────────────────────────────
// Reuses the proven ClarificationCard from the one-location redesign so the
// rendering, option-toggle, and free-text logic are a single implementation.

export type SpecialistPromptCardProps = {
  prompt: ClientPrompt;
  calendar?: boolean;
  busy?: boolean;
  onAnswer: (refs: Record<string, unknown>[]) => void;
  onConfirm: (yes: boolean) => void;
  onCancel: () => void;
};

export function SpecialistPromptCard({
  prompt,
  calendar = false,
  busy = false,
  onAnswer,
  onConfirm,
  onCancel,
}: SpecialistPromptCardProps) {
  return (
    <ClarificationCard
      prompt={prompt}
      className={calendar ? calendarPresentation.calendarPrompt : undefined}
      busy={busy}
      onAnswer={onAnswer}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export type SpecialistFreeTextPromptCardProps = {
  question: string;
  placeholder?: string | null;
  confirmLabel?: string | null;
  cancelLabel?: string | null;
  busy?: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
};

export function SpecialistFreeTextPromptCard({
  question,
  placeholder,
  confirmLabel,
  cancelLabel,
  busy = false,
  onSubmit,
  onCancel,
}: SpecialistFreeTextPromptCardProps) {
  const [value, setValue] = useState("");
  const trimmed = value.trim();
  return (
    <div
      data-testid="specialist-free-text-prompt-card"
      className="rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--app-card-surface-default-solid))] p-4"
    >
      <p className="text-sm font-medium">{question}</p>
      <textarea
        className="mt-3 min-h-20 w-full resize-none rounded-[12px] border border-[color:var(--app-card-border-standard)] bg-background px-3 py-2 text-sm outline-none focus:border-primary/50"
        placeholder={placeholder || undefined}
        value={value}
        disabled={busy}
        onChange={(event) => setValue(event.target.value)}
      />
      <div className="mt-3 grid w-full grid-cols-2 items-center gap-2">
        <Button
          data-testid="specialist-free-text-cancel"
          size="sm"
          variant="subdued"
          className="h-9 min-h-9 w-full justify-center px-3.5"
          disabled={busy}
          onClick={onCancel}
        >
          {cancelLabel ?? "Cancel"}
        </Button>
        <Button
          data-testid="specialist-free-text-submit"
          size="sm"
          className="h-9 min-h-9 w-full justify-center px-3.5"
          isLoading={busy}
          disabled={busy || !trimmed}
          onClick={() => onSubmit(trimmed)}
        >
          {confirmLabel ?? "Continue"}
        </Button>
      </div>
    </div>
  );
}

// ─── Consent-required mode ───────────────────────────────────────────────────

export type SpecialistConsentRequiredCardProps = {
  agentId: string;
  requiredScope: string;
  reason?: string | null;
  busy?: boolean;
  onOpenConsent: () => void;
  onCancel: () => void;
};

function agentDisplayName(agentId: string): string {
  if (agentId === "agent_email") return "Mail";
  if (agentId === "agent_nav") return "Nav";
  if (agentId === "agent_location") return "Location";
  if (agentId === "agent_kai") return "Finance";
  if (agentId === "agent_kyc") return "KYC";
  return agentId.replace(/^agent_/, "").replace(/_/g, " ") || "This agent";
}

/**
 * What a specialist may require, said in the owner's words.
 *
 * The five keys mirror SPECIALIST_A2A_SCOPE_MAP in
 * consent-protocol/hushh_mcp/adk_bridge/delegation.py. Anything else falls
 * back to a plain phrase rather than the raw identifier: agent.yaml forbids
 * the model from reading our plumbing out loud, and the chrome used to undo
 * that by printing "agent.kyc.process" mid-sentence.
 */
function scopeDisplayName(scope: string): string {
  if (scope === "agent.nav.review") return "review your sharing";
  if (scope === "agent.kai.analyze") return "look at your finances";
  if (scope === "agent.kyc.process") return "run your identity check";
  if (scope === "cap.pkm.marketplace.view") return "see what you have made available";
  if (scope === "cap.one.invoke") return "act for you in the app";
  if (scope === "agent.location.manage") return "manage Location requests";
  if (scope === "agent.one.orchestrate") return "coordinate specialist agents";
  return "the permission it needs";
}

export function SpecialistConsentRequiredCard({
  agentId,
  requiredScope,
  reason,
  busy,
  onOpenConsent,
  onCancel,
}: SpecialistConsentRequiredCardProps) {
  const agentName = agentDisplayName(agentId);
  const scopeName = scopeDisplayName(requiredScope);

  return (
    <div
      data-testid="specialist-consent-required-card"
      className="consent-presentation-surface rounded-[var(--app-card-radius-standard)] border border-emerald-500/25 bg-emerald-500/[0.04] p-4"
    >
      <div className="flex items-start gap-3">
        {/* The /one Consent glyph, bare on a transparent well: never a tile. */}
        <div data-slot="card-header-icon" className="grid h-9 w-9 shrink-0 place-items-center">
          <ConsentAgentIcon className="h-7 w-7" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <p data-consent-role="row-title" className="text-sm font-semibold text-foreground">{agentName} needs permission</p>
          <p data-consent-role="body" className="mt-1 text-sm text-foreground/75">
            Allow {agentName} to {scopeName} before it continues in this chat.
          </p>
          {reason ? <p data-consent-role="helper" className="mt-2 text-xs text-foreground/55">{reason}</p> : null}
        </div>
      </div>
      <div className="mt-4 grid w-full grid-cols-2 items-center gap-2">
        <Button
          data-testid="specialist-consent-cancel"
          data-consent-quiet-action="true"
          size="sm"
          variant="subdued"
          className="h-9 min-h-9 w-full justify-center px-3.5"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button
          data-testid="specialist-consent-open"
          data-consent-quiet-action="true"
          size="sm"
          className="h-9 min-h-9 w-full justify-center px-3.5"
          disabled={busy}
          onClick={onOpenConsent}
        >
          <ShieldCheck className="h-4 w-4" aria-hidden="true" />
          Review access
        </Button>
      </div>
    </div>
  );
}

// ─── Consent actions mode ────────────────────────────────────────────────────

export type SpecialistConsentActionItem = {
  id: string;
  label: string;
  summary?: string | null;
  scope?: string | null;
  expiresAt?: string | null;
  metadata?: Record<string, unknown> | null;
  actions?: string[];
  status?: "active" | "revoked" | string | null;
};

export type SpecialistConsentActionsCardProps = {
  items: SpecialistConsentActionItem[];
  busyItemId?: string | null;
  onRevoke: (item: SpecialistConsentActionItem) => void;
  onDetails: (item: SpecialistConsentActionItem) => void;
};

function formatConsentExpiry(value?: string | null): string | null {
  return formatLocalDateTime(value);
}

function consentActionSet(item: SpecialistConsentActionItem): Set<string> {
  const actions = new Set(item.actions ?? []);
  if (item.status === "revoked") {
    actions.delete("revoke");
    actions.add("details");
    return actions;
  }

  const requestSource =
    typeof item.metadata?.request_source === "string"
      ? item.metadata.request_source.trim()
      : "";
  const isLocationGrant =
    item.id.startsWith("one_location_grant:") ||
    requestSource === "one_location_share_grant" ||
    String(item.scope || "").startsWith("cap.location.");

  if (isLocationGrant) {
    actions.add("revoke");
    actions.add("details");
  }

  return actions;
}

export function SpecialistConsentActionsCard({
  items,
  busyItemId,
  onRevoke,
  onDetails,
}: SpecialistConsentActionsCardProps) {
  if (items.length === 0) return null;

  return (
    <div
      data-testid="specialist-consent-actions-card"
      className="consent-presentation-surface rounded-[var(--app-card-radius-standard)] border border-emerald-500/25 bg-emerald-500/[0.04] p-4"
    >
      <div className="flex items-start gap-3">
        {/* The /one Consent glyph, bare on a transparent well: never a tile. */}
        <div data-slot="card-header-icon" className="grid h-9 w-9 shrink-0 place-items-center">
          <ConsentAgentIcon className="h-7 w-7" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <p data-consent-role="row-title" className="text-sm font-semibold text-foreground">Manage access</p>
          <p data-consent-role="body" className="mt-1 text-sm text-foreground/75">
            Review or revoke approved access directly from this chat.
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        {items.map((item) => {
          const actions = consentActionSet(item);
          const busy = busyItemId === item.id;
          const revoked = item.status === "revoked";
          const expiry = formatConsentExpiry(item.expiresAt);
          const hasActionPair = actions.has("details") && (actions.has("revoke") || revoked);
          return (
            <div
              key={item.id}
              className={
                revoked
                  ? "rounded-[12px] border border-[color:var(--app-card-border-standard)] bg-black/[0.025] p-3 opacity-80 dark:bg-white/[0.03]"
                  : "rounded-[12px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--app-card-surface-default-solid))] p-3"
              }
            >
              <div className="flex flex-wrap items-center gap-2">
                <p data-consent-role="row-title" className="text-sm font-medium text-foreground">{item.label}</p>
                {revoked ? (
                  <span data-consent-role="status" className="rounded-full border border-[color:var(--app-card-border-standard)] bg-black/[0.04] px-2 py-0.5 text-[11px] font-medium text-foreground/60 dark:bg-white/[0.06]">
                    Revoked
                  </span>
                ) : null}
              </div>
              {item.summary ? (
                <p data-consent-role="body" className="mt-1 text-sm text-foreground/70">{item.summary}</p>
              ) : null}
              {expiry ? (
                <p data-consent-role="helper" className="mt-1 text-xs font-medium text-foreground/55">
                  Until {expiry}
                </p>
              ) : null}
              <div className={hasActionPair ? "mt-3.5 grid w-full grid-cols-2 items-center gap-2" : "mt-3.5 flex min-h-9 flex-wrap items-center gap-2"}>
                {actions.has("details") ? (
                  <Button
                    data-testid="specialist-consent-details"
                    size="sm"
                    variant="outline"
                    className={hasActionPair ? "h-9 min-h-9 w-full justify-center px-3.5 font-medium" : "h-9 min-h-9 px-4 font-medium"}
                    disabled={busy}
                    onClick={() => onDetails(item)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    Details
                  </Button>
                ) : null}
                {actions.has("revoke") ? (
                  <Button
                    data-testid="specialist-consent-revoke"
                    size="sm"
                    variant="destructive"
                    className={hasActionPair ? "h-9 min-h-9 w-full justify-center px-3.5" : "h-9 min-h-9 px-4"}
                    disabled={busy}
                    isLoading={busy}
                    onClick={() => onRevoke(item)}
                  >
                    <ShieldOff className="h-3.5 w-3.5" aria-hidden="true" />
                    Stop sharing
                  </Button>
                ) : null}
                {revoked ? (
                  <Button
                    data-testid="specialist-consent-revoked"
                    size="sm"
                    variant="subdued"
                    className={hasActionPair ? "h-9 min-h-9 w-full justify-center px-3.5" : "h-9 min-h-9 px-4"}
                    disabled
                  >
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    Revoked
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── Pending consent request mode ────────────────────────────────────────────

import type { ConsentScopeItem } from "@/lib/consent/consent-scope-items";
import { ConsentScopeList } from "@/components/consent/consent-scope-list";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import {
  consentInformationLabel,
  consentRequestHeadline,
  formatConsentDuration,
  formatDecideBy,
  requesterShortName,
} from "@/lib/consent/consent-owner-copy";
import { useArmedAction } from "@/lib/ui/use-armed-action";

export type PendingConsentCardStatus =
  | "pending" | "approved" | "denied" | "cancelled"
  | "expired" | "revoked" | "unavailable";

export function normalizePendingConsentCardStatus(value: unknown): PendingConsentCardStatus {
  if (value == null) return "pending";
  switch (value) {
    case "pending": case "approved": case "denied": case "cancelled":
    case "expired": case "revoked": case "unavailable":
      return value as PendingConsentCardStatus;
    default:
      return "unavailable";
  }
}

// The owner's words for a request that is no longer waiting, the same words
// the Feed and the Consent Center use for it.
const resolvedConsentLabels: Record<Exclude<PendingConsentCardStatus, "pending">, string> = {
  approved: "Allowed", denied: "Not allowed", cancelled: "Withdrawn",
  expired: "Expired", revoked: "Sharing stopped", unavailable: "Status unavailable",
};

export type SpecialistPendingConsentRequestItem = {
  id: string;
  requesterLabel: string;
  requesterImageUrl?: string | null;
  requesterWebsiteUrl?: string | null;
  scope: string;
  scopeDescription?: string | null;
  requestedAt?: number | string | null;
  approvalTimeoutAt?: number | string | null;
  /** How long the access would last once allowed, in whole hours. */
  expiryHours?: number | string | null;
  /** The request's wire metadata, carried so the details sheet can read it. */
  metadata?: Record<string, unknown> | null;
  reason?: string | null;
  additionalAccessSummary?: string | null;
  status?: PendingConsentCardStatus;
  /**
   * The request this one arrived as part of.
   *
   * The backend writes one consent event PER SCOPE, correctly: a grant and a
   * revocation are per-scope security decisions. But someone who asked for
   * fourteen things asked ONE question, and answering fourteen separate cards
   * with fourteen Approve buttons is not that question. These three fields were
   * always on the wire and were dropped by the mapper, so chat could not tell
   * that fourteen cards were one ask.
   *
   * Only the decision surface bundles. The authority underneath is unchanged.
   */
  bundleId?: string | null;
  bundleLabel?: string | null;
  bundleScopeCount?: number | null;
  /** Every request id folded into this card, including this one. */
  bundledRequestIds?: string[];
  /** One row per thing being asked for, when this card represents several. */
  bundledScopes?: ConsentScopeItem[];
};

export type SpecialistPendingConsentRequestCardProps = {
  item: SpecialistPendingConsentRequestItem;
  busy?: boolean;
  onApprove: (
    item: SpecialistPendingConsentRequestItem,
    negativeNetAcknowledgement?: NegativeNetAcknowledgement,
  ) => void;
  onDeny: (item: SpecialistPendingConsentRequestItem) => void;
  onDetails: (item: SpecialistPendingConsentRequestItem) => void;
};

/**
 * The wire carries hours as a number or a string, or not at all. Only a
 * positive, finite count becomes words, and the words are the one duration
 * wording every consent surface shares.
 */
function pendingDurationLabel(hours?: number | string | null): string | null {
  if (hours == null || hours === "") return null;
  const numeric = typeof hours === "number" ? hours : Number(hours);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return formatConsentDuration(Math.round(numeric));
}

/** The human names of what this card asks for, one per item. */
function pendingConsentLabels(item: SpecialistPendingConsentRequestItem): string[] {
  const bundled = (item.bundledScopes || [])
    .map((scope) => consentInformationLabel({ label: scope.label }))
    .filter(Boolean);
  if (bundled.length > 1) return bundled;
  return [consentInformationLabel({ scope: item.scope, label: item.scopeDescription })];
}

/**
 * The owner's own pending request in chat, worded and laid out like the Feed's
 * "Needs you" row: who wants what and why, then Details, Don't allow and Allow.
 * The buttons call back into the chat workspace, which decides through the
 * same shared approve path as the Feed and the Consent Center.
 */
export function SpecialistPendingConsentRequestCard({
  item,
  busy,
  onApprove,
  onDeny,
  onDetails,
}: SpecialistPendingConsentRequestCardProps) {
  const [overrideHours, setOverrideHours] = useState<number | null>(null);
  const [commerceDetails, setCommerceDetails] = useState<ScopeCommerceRequest | null>(null);
  const [acknowledgedBinding, setAcknowledgedBinding] = useState<string | null>(null);
  const negativeAckId = useId();
  useEffect(() => {
    setOverrideHours(null);
  }, [item.expiryHours]);

  const metadata = item.metadata ?? null;
  const isCommercial = metadata?.commercial_required === true;
  const fundedDurationLocked = isCommercial && metadata?.upfront_price_reviewed === true;
  const metadataPriceCoins =
    typeof metadata?.bundle_price_coins === "number" &&
    Number.isFinite(metadata.bundle_price_coins) &&
    metadata.bundle_price_coins > 0
      ? Math.round(metadata.bundle_price_coins)
      : typeof metadata?.request_price_coins === "number" &&
          Number.isFinite(metadata.request_price_coins) &&
          metadata.request_price_coins > 0
        ? Math.round(metadata.request_price_coins)
        : 0;
  const effectiveHours = fundedDurationLocked ? item.expiryHours : (overrideHours ?? item.expiryHours);
  const duration = pendingDurationLabel(effectiveHours);
  const decideBy = formatDecideBy(item.approvalTimeoutAt);
  const status = normalizePendingConsentCardStatus(item.status);
  const resolved = status !== "pending";
  const stagedByAgent = !resolved && item.metadata?.staged_by_agent === true;

  // Hydrate server-authoritative paid fee/net-earnings terms asynchronously for
  // commercial pending cards so the owner sees exact earnings and any required
  // negative-net acknowledgement inline inside Main Chat without leaving the thread.
  useEffect(() => {
    if (!isCommercial || resolved || !item.id) {
      setCommerceDetails(null);
      setAcknowledgedBinding(null);
      return;
    }
    let cancelled = false;
    void AuthService.getIdToken()
      .then((token) => {
        if (!token || cancelled || typeof ScopeCommerceService?.scopeRequest !== "function") {
          return null;
        }
        return ScopeCommerceService.scopeRequest(token, item.id);
      })
      .then((details) => {
        if (!cancelled && details) {
          setCommerceDetails(details);
        }
      })
      .catch(() => {
        // Metadata price pill remains visible; Details stays available as fallback.
      });
    return () => {
      cancelled = true;
    };
  }, [isCommercial, resolved, item.id]);

  const purchase = commerceDetails?.purchase ?? null;
  const displayCoins = purchase?.amount_cents ?? commerceDetails?.tariff?.price_cents ?? metadataPriceCoins;
  const negativeTerms = commerceDetails?.negative_net_acknowledgement ?? null;
  const isNegativeNet = Boolean(purchase && (purchase.net_earnings_micro_usd ?? 0) < 0);
  const negativeAccepted = Boolean(negativeTerms && acknowledgedBinding === negativeTerms.binding);
  const paidStatusCopy = (() => {
    if (!isCommercial && displayCoins <= 0) return null;
    if (resolved) {
      if (status === "approved") return "Paid · Access active";
      if (status === "denied") return "Declined · Funds refunded";
      return "Paid request";
    }
    const rawCommerceStatus = String(
      purchase?.status || metadata?.commerce_status || "",
    ).toLowerCase();
    if (
      rawCommerceStatus === "reserved" ||
      rawCommerceStatus === "preparing" ||
      rawCommerceStatus === "awaiting_owner"
    ) {
      return "Funds reserved";
    }
    if (rawCommerceStatus === "awaiting_payment" || rawCommerceStatus === "approved_awaiting_payment") {
      return "Buyer pays after approval";
    }
    return "Paid request";
  })();

  const parsedEffectiveHours =
    effectiveHours == null || effectiveHours === ""
      ? null
      : Number(effectiveHours);
  const selectedOptionValue =
    parsedEffectiveHours != null &&
    Number.isFinite(parsedEffectiveHours) &&
    parsedEffectiveHours > 0
      ? String(Math.round(parsedEffectiveHours))
      : "";
  const hasCustomDurationOption =
    Boolean(selectedOptionValue) &&
    !REQUEST_DURATION_OPTIONS.some(
      (option) => String(option.hours) === selectedOptionValue,
    );

  // Don't allow is irreversible, so it takes a confirming second tap: the
  // first tap arms the button ("Sure?") and it disarms on its own a few
  // seconds later, so a stray tap cannot turn someone down. One
  // implementation, shared with the feed's actionable row.
  const denyTap = useArmedAction();
  const { armed: denyArmed, disarm: disarmDeny } = denyTap;

  // Allow locks the row; a Don't allow left armed underneath it must not fire
  // once the row unlocks.
  useEffect(() => {
    if (busy || resolved) disarmDeny();
  }, [busy, resolved, disarmDeny]);

  const requester = item.requesterLabel || "Someone";
  const labels = pendingConsentLabels(item);
  const headline = consentRequestHeadline({
    // First name for a person, the whole name for an app or an advisor.
    requesterShortName: requesterShortName(
      requester,
      item.metadata?.requester_actor_type === "person",
    ),
    labels,
  });
  const meta = [
    duration ? `For ${duration}` : null,
    !resolved && decideBy ? `Decide by ${decideBy}` : null,
  ].filter((part): part is string => Boolean(part));

  return (
    <div
      data-testid="specialist-pending-consent-request-card"
      className="consent-presentation-surface rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--app-card-surface-default-solid))] p-4"
    >
      <div className="flex items-start gap-3">
        <ConnectionPersonAvatar
          label={requester}
          photoUrl={item.requesterImageUrl ?? null}
          size="list"
          className="bg-[color:var(--app-neutral-fill)] text-[13px] font-semibold text-[color:var(--app-secondary-label)]"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <p data-consent-role="row-title" className="text-[15px] font-semibold leading-5 text-foreground [overflow-wrap:anywhere]">
            {headline}
          </p>
          {item.reason ? (
            <p data-consent-role="body" className="text-sm leading-5 text-muted-foreground [overflow-wrap:anywhere]">
              {item.reason}
            </p>
          ) : null}
          {item.additionalAccessSummary ? (
            <p data-consent-role="body" className="text-sm leading-5 text-muted-foreground">
              {item.additionalAccessSummary}
            </p>
          ) : null}
          {meta.length ? (
            <p
              className="text-[13px] leading-[18px] text-muted-foreground" data-consent-role="helper"
              data-testid="specialist-pending-consent-duration"
            >
              {meta.join(" · ")}
            </p>
          ) : null}
          {isCommercial || displayCoins > 0 ? (
            <div
              data-testid="specialist-pending-consent-commerce"
              className="mt-2 space-y-1.5 rounded-[12px] bg-muted/45 px-3 py-2 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-foreground tabular-nums">
                  {displayCoins > 0 ? formatCommerceMoney(displayCoins) : "Paid access"}
                </span>
                {paidStatusCopy ? (
                  <span className="font-medium text-muted-foreground">{paidStatusCopy}</span>
                ) : null}
              </div>
              {!resolved &&
              purchase &&
              purchase.net_earnings_micro_usd !== undefined &&
              ((purchase.processing_fee_micro_usd ?? 0) > 0 ||
                purchase.net_earnings_micro_usd !== 0) ? (
                <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground tabular-nums">
                  <span>Estimated net earnings</span>
                  <span className={isNegativeNet ? "font-semibold text-destructive" : "font-medium text-foreground"}>
                    {formatCommerceMicroUsd(purchase.net_earnings_micro_usd)}
                  </span>
                </div>
              ) : null}
              {!resolved && isNegativeNet && negativeTerms ? (
                <label
                  htmlFor={negativeAckId}
                  data-testid="specialist-pending-consent-negative-ack"
                  className="flex cursor-pointer items-start gap-2.5 pt-1 text-xs leading-4 text-foreground"
                >
                  <Checkbox
                    id={negativeAckId}
                    checked={negativeAccepted}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      setAcknowledgedBinding(checked === true ? negativeTerms.binding : null)
                    }
                  />
                  <span>
                    Fees exceed this price. I accept net earnings of{" "}
                    {formatCommerceMicroUsd(negativeTerms.net_earnings_micro_usd)} and any fee balance.
                  </span>
                </label>
              ) : null}
            </div>
          ) : null}
          {stagedByAgent && duration ? (
            <p
              className="text-[13px] font-medium leading-[18px] text-[color:var(--app-accent)]"
              data-consent-role="status"
              data-testid="specialist-pending-consent-staged"
            >
              Updated to {duration} · Tap Allow to share
            </p>
          ) : null}
          {resolved ? (
            <p
              className="text-[13px] font-semibold leading-[18px] text-muted-foreground" data-consent-role="status"
              data-testid="specialist-pending-consent-status"
            >
              {resolvedConsentLabels[status]}
            </p>
          ) : null}
          {labels.length > 3 ? (
            <div className="pt-2">
              <ConsentScopeList
                items={item.bundledScopes || []}
                groupByDomain={false}
                collapsible={false}
                testIdPrefix="pending-consent-scopes"
              />
            </div>
          ) : null}
        </div>
      </div>
      <div className="mt-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          {!resolved ? (
            fundedDurationLocked && duration ? (
              <span
                data-testid="specialist-pending-consent-locked-term"
                className="inline-flex h-9 items-center rounded-full border border-[color:var(--app-separator)] bg-[color:var(--app-neutral-fill)]/70 px-3 text-[13px] font-medium text-muted-foreground"
              >
                {duration} · Funded
              </span>
            ) : (
              <div className="relative inline-flex items-center">
                <select
                  aria-label="For how long"
                  data-testid="specialist-pending-consent-term-select"
                  disabled={busy}
                  value={selectedOptionValue}
                  onChange={(event) => {
                    const raw = event.target.value;
                    if (!raw) {
                      setOverrideHours(null);
                      return;
                    }
                    const parsed = Number(raw);
                    if (Number.isFinite(parsed) && parsed > 0) {
                      setOverrideHours(Math.round(parsed));
                    }
                  }}
                  className="h-9 min-h-9 cursor-pointer appearance-none rounded-full border border-[color:var(--app-separator)] bg-[color:var(--app-neutral-fill)] pl-3 pr-7 text-[16px] font-medium leading-[18px] tracking-[-0.008em] text-foreground transition-colors duration-[140ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none focus-visible:border-[color:var(--app-accent)] focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-[color:var(--app-focus-ring)] disabled:cursor-not-allowed disabled:opacity-50 sm:text-[13px] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[color:var(--app-neutral-fill-strong)]"
                >
                  {!selectedOptionValue ? <option value="">Default term</option> : null}
                  {hasCustomDurationOption && duration ? (
                    <option value={selectedOptionValue}>{duration}</option>
                  ) : null}
                  {REQUEST_DURATION_OPTIONS.map((option) => (
                    <option key={option.hours} value={String(option.hours)}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <svg
                  aria-hidden="true"
                  viewBox="0 0 16 16"
                  fill="none"
                  className="pointer-events-none absolute right-2.5 size-3.5 text-[color:var(--app-secondary-label)]"
                >
                  <path
                    d="M4.25 6.25L8 10L11.75 6.25"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </div>
            )
          ) : (
            <span />
          )}
          <Button
            data-testid="specialist-pending-consent-details"
            size="sm"
            variant="ghost"
            className="h-9 min-h-9 px-3 text-[13px] font-medium text-muted-foreground hover:text-foreground"
            disabled={busy}
            onClick={() => onDetails(overrideHours !== null && !fundedDurationLocked ? { ...item, expiryHours: overrideHours } : item)}
          >
            Details
          </Button>
        </div>
        {resolved ? null : (
          <div className="grid w-full grid-cols-2 items-center gap-2">
            <Button
              data-testid="specialist-pending-consent-deny"
              size="sm"
              variant={denyArmed ? "destructive" : "subdued"}
              className="h-9 min-h-9 w-full justify-center px-3.5"
              disabled={busy}
              aria-label={denyTap.ariaLabel("Don't allow")}
              data-armed={denyArmed ? "true" : undefined}
              onClick={() => {
                if (busy) return;
                denyTap.activate(() => onDeny(item));
              }}
            >
              {denyTap.label("Don't allow")}
            </Button>
            <Button
              data-testid="specialist-pending-consent-approve"
              size="sm"
              className="h-9 min-h-9 w-full justify-center px-3.5"
              disabled={busy || (isNegativeNet && !negativeAccepted)}
              isLoading={busy}
              onClick={() => {
                const nextItem =
                  overrideHours !== null && !fundedDurationLocked
                    ? { ...item, expiryHours: overrideHours }
                    : item;
                if (isNegativeNet && negativeTerms) {
                  onApprove(nextItem, {
                    version: 1,
                    binding: negativeTerms.binding,
                    acknowledged: true,
                  });
                } else {
                  onApprove(nextItem);
                }
              }}
            >
              {isCommercial && displayCoins > 0 ? "Allow & Share" : "Allow"}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

export type OneStreamEventKind =
  | "incoming_connection"
  | "shared_access_unlocked"
  | "commerce_settlement";

export type OneStreamEventStatus =
  | "pending"
  | "accepted"
  | "declined"
  | "acknowledged";

export type OneStreamEventItem = {
  id: string;
  eventKind: OneStreamEventKind;
  actorLabel: string;
  actorPhotoUrl?: string | null;
  headline: string;
  detail?: string | null;
  href?: string | null;
  requiresScopeReview?: boolean;
  status: OneStreamEventStatus;
};

const resolvedOneStreamStatusLabels: Record<
  Exclude<OneStreamEventStatus, "pending">,
  string
> = {
  accepted: "Connected",
  declined: "Declined",
  acknowledged: "Reviewed",
};

export function OneStreamEventCard({
  item,
  busy = false,
  onAccept,
  onDecline,
  onOpen,
}: {
  item: OneStreamEventItem;
  busy?: boolean;
  onAccept?: (item: OneStreamEventItem) => void;
  onDecline?: (item: OneStreamEventItem) => void;
  onOpen?: (item: OneStreamEventItem) => void;
}) {
  const resolved = item.status !== "pending";
  const declineTap = useArmedAction();
  const { armed: declineArmed, disarm: disarmDecline } = declineTap;

  useEffect(() => {
    if (busy || resolved) disarmDecline();
  }, [busy, resolved, disarmDecline]);

  const isConnection = item.eventKind === "incoming_connection";
  const isSharedAccess = item.eventKind === "shared_access_unlocked";
  const isSettlement = item.eventKind === "commerce_settlement";
  const hasNamedActor = Boolean(
    item.actorPhotoUrl ||
      (item.actorLabel &&
        item.actorLabel.trim() &&
        item.actorLabel.trim() !== "A connection" &&
        item.actorLabel.trim() !== "One"),
  );
  const badgeLabel = resolved
    ? resolvedOneStreamStatusLabels[item.status as Exclude<OneStreamEventStatus, "pending">]
    : isSharedAccess
      ? null
      : isSettlement
        ? "Settlement"
        : "Invite";
  const badgeToneClass = resolved
    ? "border-black/[0.08] bg-black/[0.04] text-muted-foreground dark:border-white/[0.1] dark:bg-white/[0.06]"
    : isSettlement
      ? "border-[color:var(--app-accent)]/20 bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
      : "border-black/[0.08] bg-black/[0.04] text-[color:var(--app-secondary-label)] dark:border-white/[0.1] dark:bg-white/[0.06]";
  const cleanDetail = item.detail
    ? humanizeConsentDescription(item.detail) ?? item.detail
    : null;

  return (
    <div
      data-testid="one-stream-event-card"
      data-event-kind={item.eventKind}
      className="consent-presentation-surface @container min-w-0 overflow-hidden rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--app-card-surface-default-solid))] px-3.5 py-3 transition-colors"
    >
      <div className="flex min-w-0 flex-col gap-3 @[460px]:flex-row @[460px]:items-center @[460px]:justify-between @[460px]:gap-4">
      <div className="flex min-w-0 flex-1 items-start gap-3 @[460px]:items-center">
        {isConnection || hasNamedActor ? (
          <div className="relative shrink-0">
            <ConnectionPersonAvatar
              label={item.actorLabel || "Someone"}
              photoUrl={item.actorPhotoUrl ?? null}
              size="list"
              className="bg-[color:var(--app-neutral-fill)] text-[12px] font-semibold text-[color:var(--app-secondary-label)] ring-1 ring-black/[0.06] dark:ring-white/[0.08]"
            />
            {isSharedAccess ? (
              <span
                aria-hidden="true"
                className="absolute -bottom-0.5 -right-0.5 grid size-4 place-items-center rounded-full bg-emerald-500 text-white ring-2 ring-[color:var(--app-card-surface-default-solid)]"
              >
                <ShieldCheck className="size-2.5" />
              </span>
            ) : null}
          </div>
        ) : isSettlement ? (
          <span className="grid size-9 shrink-0 place-items-center rounded-[12px] border border-[color:var(--app-accent)]/20 bg-[color:var(--app-accent-tint)]">
            <WalletAgentIcon className="size-4" aria-hidden="true" />
          </span>
        ) : (
          <span className="grid size-9 shrink-0 place-items-center rounded-[12px] border border-emerald-500/20 bg-emerald-500/[0.08] text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/[0.11] dark:text-emerald-400">
            <ShieldCheck className="size-4" aria-hidden="true" />
          </span>
        )}
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <p
              data-consent-role="row-title"
              className="text-[13.5px] font-semibold leading-[19px] tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]"
            >
              {item.headline}
            </p>
            {badgeLabel ? (
              <span
                data-consent-role={resolved ? "status" : "meta"}
                data-testid={resolved ? "one-stream-event-status" : "one-stream-event-badge"}
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-[14px] tracking-[-0.005em] ${badgeToneClass}`}
              >
                {badgeLabel}
              </span>
            ) : null}
          </div>
          {cleanDetail ? (
            <p
              data-consent-role="body"
              className="text-[12.5px] leading-[17px] text-muted-foreground [overflow-wrap:anywhere]"
            >
              {cleanDetail}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-1.5 @[460px]:w-auto @[460px]:shrink-0 @[460px]:self-center">
        {item.href && onOpen ? (
          <Button
            data-testid="one-stream-event-open"
            size="compact"
            variant="outline"
            disabled={busy}
            onClick={() => onOpen(item)}
          >
            {isConnection && item.requiresScopeReview ? "Review" : "Open"}
            <ArrowUpRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </Button>
        ) : null}
        {!resolved && isConnection ? (
          <>
            {onDecline ? (
              <Button
                data-testid="one-stream-event-decline"
                size="compact"
                variant={declineArmed ? "destructive" : "subdued"}
                disabled={busy}
                aria-label={declineTap.ariaLabel("Decline")}
                data-armed={declineArmed ? "true" : undefined}
                onClick={() => {
                  if (busy) return;
                  declineTap.activate(() => onDecline(item));
                }}
              >
                {declineTap.label("Decline")}
              </Button>
            ) : null}
            {!item.requiresScopeReview && onAccept ? (
              <Button
                data-testid="one-stream-event-accept"
                size="compact"
                disabled={busy}
                isLoading={busy}
                onClick={() => onAccept(item)}
              >
                Accept
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      </div>
    </div>
  );
}
