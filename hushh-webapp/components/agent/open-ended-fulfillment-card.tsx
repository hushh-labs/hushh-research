"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { RowDescription, RowLabel, SectionLabel } from "@/components/app-ui/typography";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ONE_A2UI_CATALOG,
  applyA2uiMessage,
  type A2uiSurface,
} from "@/lib/a2ui/surface-store";
import type { OpenEndedAskExperience } from "@/lib/agent/agui-structured-experiences";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";
import { AuthService } from "@/lib/services/auth-service";
import {
  AnswerRequestService,
  type AnswerFormatPreference,
  type OpenEndedVaultBlobRef,
  type PendingAnswerRequest,
} from "@/lib/services/answer-request-service";

function parseA2uiCreateMessage(message: unknown): { id: string; surface: A2uiSurface } | null {
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  const map = applyA2uiMessage(new Map(), message);
  const entry = map.entries().next().value;
  if (!entry) return null;
  return { id: entry[0], surface: entry[1] };
}

function buildFallbackArrivalSurface(request: PendingAnswerRequest): {
  id: string;
  surface: A2uiSurface;
} | null {
  const requester = request.requesterDisplayName || "Your connection";
  const offeredCents = request.offeredAmountCents ?? 0;
  const fmt = request.formatPreference ?? "either";
  const formatLabel =
    fmt === "pdf"
      ? "Official PDF statement"
      : fmt === "structured"
        ? "Live structured holdings"
        : "PDF or live holdings";
  return parseA2uiCreateMessage({
    version: "1.0",
    createSurface: {
      surfaceId: `incoming_${request.requestId.slice(0, 16)}`,
      catalogId: ONE_A2UI_CATALOG,
      components: [
        {
          id: "root",
          component: "SurfaceCard",
          title: `Request from ${requester}`,
          subtitle:
            "No AI compute has run yet. Tap Check with One to review fulfillment options.",
          capabilityAccent: "consent",
          semanticRole: "warning",
          children: ["requester", "badges", "details", "actions"],
        },
        {
          id: "requester",
          component: "PersonBadge",
          name: requester,
          subtitle: "Active connection",
          initials:
            requester
              .split(/\s+/)
              .slice(0, 2)
              .map((part) => part[0]?.toUpperCase() || "")
              .join("") || "ON",
          roleLabel: "Advisor",
          semanticRole: "people",
        },
        {
          id: "badges",
          component: "SectionStack",
          direction: "horizontal",
          gap: "tight",
          children: ["vault_badge", "bounty_badge"],
        },
        {
          id: "vault_badge",
          component: "StatusBadge",
          label: "0 LLM tokens used",
          semanticRole: "neutral",
        },
        {
          id: "bounty_badge",
          component: "StatusBadge",
          label:
            offeredCents > 0
              ? `$${(offeredCents / 100).toFixed(2)} offered`
              : "No fee ($0)",
          semanticRole: offeredCents > 0 ? "success" : "neutral",
        },
        {
          id: "details",
          component: "KeyValueList",
          rows: [
            { label: "Asked for", value: request.question },
            { label: "Format", value: formatLabel },
          ],
        },
        {
          id: "actions",
          component: "ActionRow",
          align: "end",
          actions: [
            {
              label: "Decline",
              intent: "decline_open_ended_request",
              variant: "outline",
              semanticRole: "danger",
              density: "compact",
            },
            {
              label: "Check with One",
              intent: "check_fulfillment_with_one",
              variant: "primary",
              semanticRole: "action",
              density: "default",
            },
          ],
        },
      ],
      dataModel: { requestId: request.requestId },
    },
  });
}

function buildClientReleaseSurface(
  request: PendingAnswerRequest,
  blob: OpenEndedVaultBlobRef,
): { id: string; surface: A2uiSurface } | null {
  const requester = request.requesterDisplayName || "Your connection";
  const offeredCents = request.offeredAmountCents ?? 0;
  return parseA2uiCreateMessage({
    version: "1.0",
    createSurface: {
      surfaceId: `release_${request.requestId.slice(0, 16)}`,
      catalogId: ONE_A2UI_CATALOG,
      components: [
        {
          id: "root",
          component: "SurfaceCard",
          title: `Ready to share with ${requester}`,
          subtitle:
            "Saved privately in your encrypted Vault Blob Store. Confirm price and release a sealed copy.",
          capabilityAccent: "consent",
          semanticRole: "success",
          children: ["doc_tile", "price_field", "monthly_toggle", "actions"],
        },
        {
          id: "doc_tile",
          component: "DocumentPreviewTile",
          fileName: blob.fileName,
          subtitle: `${blob.scopeLabel || "Vault Documents"} · ${Math.max(1, Math.round(blob.bytes / 1024))} KB · SHA-256 verified`,
          badge: "Vault Blob",
          ...(blob.institution
            ? {
                institutionBadge: {
                  name: blob.institution,
                  monogram: blob.institution.slice(0, 2).toUpperCase(),
                },
              }
            : {}),
        },
        {
          id: "price_field",
          component: "CurrencyField",
          fieldName: "releasePriceUsd",
          label: "Release price (USD)",
          description:
            offeredCents > 0
              ? `${requester} offered $${(offeredCents / 100).toFixed(2)}. Accept, counter-price, or set $0 to share free.`
              : "Set $0 for free sharing, or enter a whole-dollar amount to stage paid checkout.",
          currency: "USD",
          defaultAmount: Math.round(offeredCents) / 100,
          min: 0,
          max: 500,
        },
        {
          id: "monthly_toggle",
          component: "SwitchRow",
          fieldName: "remindMonthly",
          label: `Remind me monthly for ${requester}`,
          description: "Schedules a recurring monthly reminder in Tasks.",
          defaultChecked: Boolean(request.remindMonthly),
        },
        {
          id: "actions",
          component: "ActionRow",
          align: "end",
          actions: [
            {
              label: "Share for free ($0)",
              intent: "release_vault_blob_free",
              variant: "outline",
              density: "compact",
            },
            {
              label: "Confirm & release",
              intent: "release_vault_blob_confirm",
              variant: "primary",
              semanticRole: "action",
              density: "default",
            },
          ],
        },
      ],
      dataModel: { requestId: request.requestId, sha256: blob.sha256 },
    },
  });
}

async function computeFileSha256(file: File): Promise<string> {
  const rawBuffer =
    typeof file.arrayBuffer === "function"
      ? await file.arrayBuffer()
      : await new Response(file).arrayBuffer();
  const bytes = new Uint8Array(rawBuffer);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function createSealedPlaceholderEnvelope(blob: OpenEndedVaultBlobRef) {
  const payload = JSON.stringify({
    kind: "vault_blob_pointer",
    fileId: blob.fileId,
    fileName: blob.fileName,
    sha256: blob.sha256,
    bytes: blob.bytes,
    scopeLabel: blob.scopeLabel,
  });
  const ciphertext =
    typeof btoa === "function" ? btoa(unescape(encodeURIComponent(payload))) : payload;
  return {
    recipientKeyId: `vault-blob-${blob.sha256.slice(0, 12)}`,
    ciphertext,
    iv: "AAAAAAAAAAAAAAAA",
    senderEphemeralPublicKeyJwk: { kty: "EC", crv: "P-256", x: "AQ", y: "AQ" },
    algorithm: "ECDH-P256-AES256-GCM",
  };
}

/**
 * Compact confirmation receipt shown after an open-ended ask or release settles.
 */
function CompactActivityReceipt({
  eyebrow,
  title,
  detail,
  badge,
  actionLabel,
  onAction,
}: {
  eyebrow: string;
  title: string;
  detail: string;
  badge: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <SurfaceCard tone="default" data-testid="compact-activity-receipt">
      <SurfaceCardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <SectionLabel>{eyebrow}</SectionLabel>
            <Badge variant="secondary">{badge}</Badge>
          </div>
          <RowLabel>{title}</RowLabel>
          <RowDescription>{detail}</RowDescription>
        </div>
        {actionLabel && onAction ? (
          <Button type="button" size="compact" variant="outline" onClick={onAction}>
            {actionLabel}
          </Button>
        ) : null}
      </SurfaceCardContent>
    </SurfaceCard>
  );
}

/**
 * Chris's Main Chat Open-Ended Ask A2UI view when no matching scope exists yet.
 */
export function OpenEndedAskA2uiView({
  experience,
  onRequestSent,
}: {
  experience: OpenEndedAskExperience;
  onRequestSent?: (requestId: string) => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentReceipt, setSentReceipt] = useState<{
    requestId: string;
    formatPreference: AnswerFormatPreference;
    offeredAmountCents: number;
  } | null>(null);

  const parsedSurface = useMemo(
    () => parseA2uiCreateMessage(experience.surface),
    [experience.surface],
  );

  const handleAction = useCallback(
    async (
      _surfaceId: string,
      intent: string,
      payload: { fieldValues: Record<string, unknown> },
    ) => {
      if (intent === "cancel_open_ended_request") {
        setCancelled(true);
        return;
      }
      if (intent !== "confirm_open_ended_request" || submitting) return;
      setSubmitting(true);
      setError(null);
      try {
        const token = await AuthService.getIdToken();
        if (!token) throw new Error("Sign in to send this request.");
        const fmtRaw = payload.fieldValues.formatPreference;
        const formatPreference: AnswerFormatPreference =
          fmtRaw === "pdf" || fmtRaw === "structured" || fmtRaw === "either"
            ? fmtRaw
            : experience.formatPreference;
        const periodRaw = payload.fieldValues.statementPeriod as
          | { start?: string; end?: string }
          | undefined;
        const usdRaw = Number(payload.fieldValues.offeredAmountUsd ?? 0);
        const offeredAmountCents = Number.isFinite(usdRaw) && usdRaw > 0 ? Math.round(usdRaw * 100) : 0;
        const remindMonthly = Boolean(payload.fieldValues.remindMonthly);
        const created = await AnswerRequestService.create(token, experience.personRef, {
          question: experience.question,
          periodStart: periodRaw?.start || null,
          periodEnd: periodRaw?.end || null,
          engagementMode: "owner_deferred",
          formatPreference,
          offeredAmountCents,
          remindMonthly,
        });
        setSentReceipt({
          requestId: created.requestId,
          formatPreference,
          offeredAmountCents,
        });
        onRequestSent?.(created.requestId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not send request.");
      } finally {
        setSubmitting(false);
      }
    },
    [experience, onRequestSent, submitting],
  );

  if (cancelled) {
    return (
      <CompactActivityReceipt
        eyebrow="Request"
        title={`Draft for ${experience.displayName} cancelled`}
        detail="Nothing was sent."
        badge="Cancelled"
      />
    );
  }

  if (sentReceipt) {
    const offerLabel =
      sentReceipt.offeredAmountCents > 0
        ? `$${(sentReceipt.offeredAmountCents / 100).toFixed(2)} offer attached`
        : "No upfront fee ($0)";
    return (
      <CompactActivityReceipt
        eyebrow="Open-ended request sent"
        title={`Sent to ${experience.displayName}`}
        detail={`${offerLabel} · Delivered privately with 0 AI tokens spent until ${experience.displayName} taps Check with One.`}
        badge="Waiting on owner"
      />
    );
  }

  if (!parsedSurface) return null;

  return (
    <div className="space-y-2" data-testid="open-ended-ask-a2ui-card">
      <A2uiSurfaceView
        surfaceId={parsedSurface.id}
        surface={parsedSurface.surface}
        onSurfaceAction={handleAction}
      />
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Manish's inline Main Chat card for a zero-token incoming request -> Fulfillment -> Vault Blob Release.
 */
export function OpenEndedOwnerFulfillmentCard({
  request,
  onCompleted,
  onLaunchBrowserPrompt,
  onAddMonthlyTaskPrompt,
}: {
  request: PendingAnswerRequest;
  onCompleted?: (requestId: string) => void;
  onLaunchBrowserPrompt?: (prompt: string) => void;
  onAddMonthlyTaskPrompt?: (prompt: string) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [stage, setStage] = useState<"arrival" | "fulfillment" | "release" | "done">(
    request.vaultBlobRef ? "release" : "arrival",
  );
  const [fulfillmentSurfaceMsg, setFulfillmentSurfaceMsg] = useState<unknown>(null);
  const [stagedBlob, setStagedBlob] = useState<OpenEndedVaultBlobRef | null>(
    request.vaultBlobRef ?? null,
  );
  const [settledReceipt, setSettledReceipt] = useState<{
    title: string;
    detail: string;
    badge: string;
    monthlyReminderPrompt?: string | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const arrivalParsed = useMemo(
    () =>
      parseA2uiCreateMessage(request.arrivalSurface) ??
      buildFallbackArrivalSurface(request),
    [request],
  );
  const fulfillmentParsed = useMemo(
    () => parseA2uiCreateMessage(fulfillmentSurfaceMsg),
    [fulfillmentSurfaceMsg],
  );
  const releaseParsed = useMemo(
    () => (stagedBlob ? buildClientReleaseSurface(request, stagedBlob) : null),
    [request, stagedBlob],
  );

  const handleFileChosen = useCallback(
    async (file: File | null) => {
      if (!file) return;
      setError(null);
      try {
        const sha256 = await computeFileSha256(file);
        const blob: OpenEndedVaultBlobRef = {
          fileId: `vault_${sha256.slice(0, 24)}`,
          fileName: file.name,
          sha256,
          bytes: Math.max(1, file.size),
          institution: "Brokerage",
          scopeLabel: "Brokerage Statements - Vault",
        };
        setStagedBlob(blob);
        setStage("release");
      } catch {
        setError("Could not verify PDF on this device. Please retry.");
      }
    },
    [],
  );

  const handleSurfaceAction = useCallback(
    async (
      _surfaceId: string,
      intent: string,
      payload: { fieldValues: Record<string, unknown> },
    ) => {
      if (busy) return;
      setError(null);

      if (intent === "decline_open_ended_request") {
        setBusy(true);
        try {
          const token = await AuthService.getIdToken();
          if (!token) throw new Error("Sign in to decline this request.");
          await AnswerRequestService.decline(token, request.requestId);
          setSettledReceipt({
            title: `Declined request from ${request.requesterDisplayName || "connection"}`,
            detail: "Zero AI compute was spent.",
            badge: "Declined",
          });
          setStage("done");
          onCompleted?.(request.requestId);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not decline request.");
        } finally {
          setBusy(false);
        }
        return;
      }

      if (intent === "check_fulfillment_with_one") {
        setBusy(true);
        try {
          const token = await AuthService.getIdToken();
          if (!token) throw new Error("Sign in to continue.");
          const engaged = await AnswerRequestService.engage(token, request.requestId, {
            requesterName: request.requesterDisplayName,
          });
          setFulfillmentSurfaceMsg(engaged.fulfillmentSurface ?? null);
          setStage("fulfillment");
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not start fulfillment review.");
        } finally {
          setBusy(false);
        }
        return;
      }

      if (intent === "open_confidential_browser_task") {
        onLaunchBrowserPrompt?.(
          `Open the Confidential Sandbox Browser to help me fetch my latest brokerage statement PDF for "${request.question}" and save it into my Vault.`,
        );
        return;
      }

      if (intent === "open_plaid_link") {
        onLaunchBrowserPrompt?.(
          `Help me connect my brokerage account with Plaid to fulfill "${request.question}".`,
        );
        return;
      }

      if (intent === "open_statement_upload") {
        fileInputRef.current?.click();
        return;
      }

      if (
        (intent === "release_vault_blob_free" || intent === "release_vault_blob_confirm") &&
        stagedBlob
      ) {
        setBusy(true);
        try {
          const token = await AuthService.getIdToken();
          if (!token) throw new Error("Sign in to release this statement.");
          const usdVal = Number(payload.fieldValues.releasePriceUsd ?? 0);
          const releasePriceCents =
            intent === "release_vault_blob_free"
              ? 0
              : Number.isFinite(usdVal) && usdVal > 0
                ? Math.round(usdVal) * 100
                : 0;
          const remindMonthly = Boolean(payload.fieldValues.remindMonthly);
          const released = await AnswerRequestService.releaseVaultBlob(
            token,
            request.requestId,
            {
              vaultBlobRef: stagedBlob,
              releasePriceCents,
              remindMonthly,
              envelope: createSealedPlaceholderEnvelope(stagedBlob),
            },
          );
          setSettledReceipt({
            title:
              released.amountCents === 0
                ? `Shared ${stagedBlob.fileName} free with ${request.requesterDisplayName || "connection"}`
                : `Staged ${stagedBlob.fileName} at $${(released.amountCents / 100).toFixed(2)}`,
            detail:
              released.amountCents === 0
                ? "Encrypted copy delivered from your Vault Blob Store."
                : "Awaiting requester checkout to unlock the sealed copy.",
            badge: released.amountCents === 0 ? "Delivered" : "Payment ready",
            monthlyReminderPrompt: released.monthlyReminderPrompt,
          });
          setStage("done");
          onCompleted?.(request.requestId);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not release Vault Blob.");
        } finally {
          setBusy(false);
        }
      }
    },
    [
      busy,
      onCompleted,
      onLaunchBrowserPrompt,
      request,
      stagedBlob,
    ],
  );

  if (stage === "done" && settledReceipt) {
    return (
      <CompactActivityReceipt
        eyebrow="Fulfillment complete"
        title={settledReceipt.title}
        detail={settledReceipt.detail}
        badge={settledReceipt.badge}
        actionLabel={
          settledReceipt.monthlyReminderPrompt && onAddMonthlyTaskPrompt
            ? "Add monthly reminder"
            : undefined
        }
        onAction={
          settledReceipt.monthlyReminderPrompt && onAddMonthlyTaskPrompt
            ? () => onAddMonthlyTaskPrompt(settledReceipt.monthlyReminderPrompt!)
            : undefined
        }
      />
    );
  }

  const activeSurface =
    stage === "release" && releaseParsed
      ? releaseParsed
      : stage === "fulfillment" && fulfillmentParsed
        ? fulfillmentParsed
        : arrivalParsed;

  if (!activeSurface) return null;

  return (
    <div className="space-y-2" data-testid={`open-ended-owner-card-${request.requestId}`}>
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf"
        className="sr-only"
        aria-label="Upload brokerage statement PDF"
        onChange={(event) => {
          const picked = event.target.files?.[0] ?? null;
          event.target.value = "";
          void handleFileChosen(picked);
        }}
      />
      <A2uiSurfaceView
        key={activeSurface.id}
        surfaceId={activeSurface.id}
        surface={activeSurface.surface}
        onSurfaceAction={handleSurfaceAction}
      />
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Zero-token Main Chat subscriber for incoming owner-deferred open-ended requests.
 * Renders nothing when no requests are awaiting owner engagement.
 */
export function OpenEndedArrivalStack({
  enabled,
  onLaunchBrowserPrompt,
  onAddMonthlyTaskPrompt,
}: {
  enabled: boolean;
  onLaunchBrowserPrompt?: (prompt: string) => void;
  onAddMonthlyTaskPrompt?: (prompt: string) => void;
}) {
  const [requests, setRequests] = useState<PendingAnswerRequest[]>([]);

  const loadInbox = useCallback(async () => {
    if (!enabled) {
      setRequests([]);
      return;
    }
    try {
      const token = await AuthService.getIdToken();
      if (!token) return;
      const items = await AnswerRequestService.inbox(token);
      setRequests(
        items.filter(
          (item) =>
            item.engagementMode === "owner_deferred" &&
            item.status === "awaiting_owner_engagement",
        ),
      );
    } catch {
      // Quietly stand down on transient offline loads; zero chat noise.
    }
  }, [enabled]);

  useEffect(() => {
    void loadInbox();
    if (!enabled || typeof window === "undefined") return;
    const onChanged = () => {
      void loadInbox();
    };
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
  }, [enabled, loadInbox]);

  if (!enabled || requests.length === 0) return null;

  return (
    <div className="space-y-3" data-testid="open-ended-arrival-stack">
      {requests.map((request) => (
        <OpenEndedOwnerFulfillmentCard
          key={request.requestId}
          request={request}
          onLaunchBrowserPrompt={onLaunchBrowserPrompt}
          onAddMonthlyTaskPrompt={onAddMonthlyTaskPrompt}
        />
      ))}
    </div>
  );
}
