"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { RowDescription, RowLabel, SectionLabel } from "@/components/app-ui/typography";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import {
  ONE_A2UI_CATALOG,
  applyA2uiMessage,
  type A2uiSurface,
} from "@/lib/a2ui/surface-store";
import type { OpenEndedAskExperience } from "@/lib/agent/agui-structured-experiences";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";
import { bootstrapCurrentUserMarketplaceRecipientKey } from "@/lib/one-marketplace/key-bootstrap";
import { AuthService } from "@/lib/services/auth-service";
import {
  AnswerRequestService,
  formatHusshCoinAmount,
  type AnswerFormatPreference,
  type AnswerNegotiationState,
  type OpenEndedVaultBlobRef,
  type PendingAnswerRequest,
  type RecipientPublicKeyInfo,
} from "@/lib/services/answer-request-service";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import {
  inspectLocalVaultStatements,
  isInlinePreviewableVaultBlob,
  isNamedFinancialInstitution,
  loadSavedStatementCandidatePdf,
  normalizeInstitutionLabel,
  readAndVerifyVaultBlob,
  saveStatementToOwnerVault,
  sealUnifiedReplyForRecipient,
  sealVaultBlobForRecipient,
  shouldSuggestBrowserForRequest,
  toVaultBlobRef,
  type LocalVaultStatementInspection,
  type SavedVaultStatementCandidate,
  type VerifiedStatementPdf,
} from "@/lib/vault/vault-blob-fulfillment";
import { useVault } from "@/lib/vault/vault-context";

export interface CompactActivityReceiptRecord {
  v: 1;
  kind: "ask_sent" | "ask_cancelled" | "request_declined" | "vault_blob_settled";
  id: string;
  status: string;
  cents: number;
  sha12?: string;
}

/**
 * Produces a canonical <= 256-byte serialized activity receipt record so settled
 * open-ended surfaces never bloat conversation persistence.
 */
export function buildCompactActivityReceiptRecord(
  input: Omit<CompactActivityReceiptRecord, "v">,
): CompactActivityReceiptRecord {
  const record: CompactActivityReceiptRecord = {
    v: 1,
    kind: input.kind,
    id: String(input.id || "").slice(0, 48),
    status: String(input.status || "").slice(0, 32),
    cents: Math.max(0, Math.round(Number(input.cents || 0))),
    ...(input.sha12 ? { sha12: String(input.sha12).slice(0, 12) } : {}),
  };
  const byteLength = new TextEncoder().encode(JSON.stringify(record)).byteLength;
  if (byteLength > 256) {
    return {
      v: 1,
      kind: record.kind,
      id: record.id.slice(0, 36),
      status: record.status.slice(0, 16),
      cents: record.cents,
    };
  }
  return record;
}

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
  const requester =
    typeof request?.requesterDisplayName === "string" &&
    request.requesterDisplayName.trim()
      ? request.requesterDisplayName.trim()
      : "Your connection";
  const safeRequestId = String(request?.requestId ?? "");
  const offeredCents = request.offeredAmountCents ?? 0;
  const fmt = request.formatPreference ?? "either";
  const formatLabel =
    fmt === "pdf"
      ? "File or PDF"
      : fmt === "structured"
        ? "Written summary"
        : "Note, summary, or file";
  return parseA2uiCreateMessage({
    version: "1.0",
    createSurface: {
      surfaceId: `incoming_${safeRequestId.slice(0, 16)}`,
      catalogId: ONE_A2UI_CATALOG,
      components: [
        {
          id: "root",
          component: "SurfaceCard",
          title: `Request from ${requester}`,
          subtitle:
            "Your agent stayed asleep on arrival. Tap Check with One to search your wiki, files, and connectors.",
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
            String(requester || "Your connection")
              .split(/\s+/)
              .slice(0, 2)
              .map((part) => part[0]?.toUpperCase() || "")
              .join("") || "ON",
          roleLabel: "Connection",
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
              ? `${formatHusshCoinAmount(offeredCents)} offered`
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

function buildFallbackFulfillmentSurface(
  request: PendingAnswerRequest,
): { id: string; surface: A2uiSurface } | null {
  const requester =
    typeof request?.requesterDisplayName === "string" &&
    request.requesterDisplayName.trim()
      ? request.requesterDisplayName.trim()
      : "Your connection";
  const safeRequestId = String(request?.requestId ?? "");
  return parseA2uiCreateMessage({
    version: "1.0",
    createSurface: {
      surfaceId: `fulfill_fallback_${safeRequestId.slice(0, 16)}`,
      catalogId: ONE_A2UI_CATALOG,
      components: [
        {
          id: "root",
          component: "SurfaceCard",
          title: `Choose how to fulfill for ${requester}`,
          subtitle:
            "Select a file from Private Files above, upload any file from this device, or fetch one with the Browser.",
          capabilityAccent: "consent",
          children: ["details", "actions"],
        },
        {
          id: "details",
          component: "KeyValueList",
          rows: [
            { label: "Asked for", value: request.question },
            ...(request.offeredAmountCents && request.offeredAmountCents > 0
              ? [{ label: "Offer", value: `$${(request.offeredAmountCents / 100).toFixed(2)}` }]
              : []),
          ],
        },
        {
          id: "actions",
          component: "ActionRow",
          align: "end",
          actions: [
            {
              label: "Upload file from device",
              intent: "open_statement_upload",
              variant: "primary",
              semanticRole: "action",
              density: "default",
            },
            {
              label: "Fetch in Sandbox Browser",
              intent: "open_confidential_browser_task",
              variant: "outline",
              density: "compact",
            },
            {
              label: "Decline",
              intent: "decline_open_ended_request",
              variant: "ghost",
              semanticRole: "danger",
              density: "compact",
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
  const requester =
    typeof request?.requesterDisplayName === "string" &&
    request.requesterDisplayName.trim()
      ? request.requesterDisplayName.trim()
      : "Your connection";
  const safeRequestId = String(request?.requestId ?? "");
  const offeredCents = request.offeredAmountCents ?? 0;
  return parseA2uiCreateMessage({
    version: "1.0",
    createSurface: {
      surfaceId: `release_${safeRequestId.slice(0, 16)}`,
      catalogId: ONE_A2UI_CATALOG,
      components: [
        {
          id: "root",
          component: "SurfaceCard",
          title: `Ready to share with ${requester}`,
          subtitle:
            "Verified file will be saved in your Vault and sealed directly to the requester's device key.",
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
                  name: String(blob.institution),
                  monogram: String(blob.institution).slice(0, 2).toUpperCase(),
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
          description: "Creates an encrypted monthly Goal and task in Goals & Tasks.",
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

function CompactActivityReceipt({
  eyebrow,
  title,
  detail,
  badge,
  compactRecord,
  actionLabel,
  onAction,
}: {
  eyebrow: string;
  title: string;
  detail: string;
  badge: string;
  compactRecord?: CompactActivityReceiptRecord;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <SurfaceCard
      tone="default"
      data-testid="compact-activity-receipt"
      data-compact-receipt={compactRecord ? JSON.stringify(compactRecord) : undefined}
    >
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
  const router = useRouter();
  const { userId } = useAuth();
  const { isVaultUnlocked, vaultOwnerToken } = useVault();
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
        if (userId && !isVaultUnlocked) {
          throw new Error(
            "Unlock your Vault first so this device can receive the encrypted statement.",
          );
        }
        if (userId && vaultOwnerToken) {
          await bootstrapCurrentUserMarketplaceRecipientKey({
            userId,
            vaultOwnerToken,
          });
        }
        const fmtRaw = payload.fieldValues.formatPreference;
        const formatPreference: AnswerFormatPreference =
          fmtRaw === "pdf" || fmtRaw === "structured" || fmtRaw === "either"
            ? fmtRaw
            : experience.formatPreference;
        const periodRaw = payload.fieldValues.statementPeriod as
          | { start?: string; end?: string }
          | undefined;
        const usdRaw = Number(payload.fieldValues.offeredAmountUsd ?? 0);
        const offeredAmountCents =
          Number.isFinite(usdRaw) && usdRaw > 0 ? Math.round(usdRaw * 100) : 0;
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
    [experience, isVaultUnlocked, onRequestSent, submitting, userId, vaultOwnerToken],
  );

  if (cancelled) {
    return (
      <CompactActivityReceipt
        eyebrow="Request"
        title={`Draft for ${experience.displayName} cancelled`}
        detail="Nothing was sent."
        badge="Cancelled"
        compactRecord={buildCompactActivityReceiptRecord({
          kind: "ask_cancelled",
          id: experience.personRef,
          status: "cancelled",
          cents: 0,
        })}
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
        compactRecord={buildCompactActivityReceiptRecord({
          kind: "ask_sent",
          id: sentReceipt.requestId,
          status: "awaiting_owner",
          cents: sentReceipt.offeredAmountCents,
        })}
        actionLabel="View request"
        onAction={() => {
          router.push(
            `/one/feed?answerPaymentRequestId=${encodeURIComponent(sentReceipt.requestId)}`,
          );
        }}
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
 * Manish's inline Main Chat and Consent card for a zero-token incoming request ->
 * Fulfillment -> Real Encrypted Vault Blob Release.
 */
export function OpenEndedOwnerFulfillmentCard({
  request,
  onEngaged,
  onCompleted,
  onLaunchBrowserPrompt,
  onAddMonthlyTaskPrompt,
}: {
  request: PendingAnswerRequest;
  onEngaged?: (requestId: string) => void;
  onCompleted?: (requestId: string) => void;
  onLaunchBrowserPrompt?: (prompt: string) => void;
  onAddMonthlyTaskPrompt?: (prompt: string) => void;
}) {
  const { user, userId } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [stage, setStage] = useState<"arrival" | "fulfillment" | "release" | "done">(
    request.vaultBlobRef
      ? "release"
      : request.status === "awaiting_owner" || request.status === "pending_resolution"
        ? "fulfillment"
        : "arrival",
  );
  const [fulfillmentSurfaceMsg, setFulfillmentSurfaceMsg] = useState<unknown>(null);
  const [institution, setInstitution] = useState<string>(() =>
    normalizeInstitutionLabel(request.institutionName),
  );
  const [recipientKey, setRecipientKey] = useState<RecipientPublicKeyInfo | null>(
    request.recipientKey ?? null,
  );
  const [verifiedPdf, setVerifiedPdf] = useState<VerifiedStatementPdf | null>(null);
  const selectedOriginRef = useRef<"pkm_vault" | "private_files" | "personal_wiki" | "upload" | null>(null);
  const [stagedBlob, setStagedBlob] = useState<OpenEndedVaultBlobRef | null>(
    request.vaultBlobRef ?? null,
  );
  const [localPreviewUrl, setLocalPreviewUrl] = useState<string | null>(null);
  const [steeringPrompt, setSteeringPrompt] = useState<string>(request.steeringPrompt ?? "");
  const [negotiationState, setNegotiationState] = useState<AnswerNegotiationState>(
    request.negotiationState ?? (request.offeredAmountCents && request.offeredAmountCents > 0 ? "proposed" : "none"),
  );
  const [currentOfferCents, setCurrentOfferCents] = useState<number>(
    request.agreedAmountCents ?? request.offeredAmountCents ?? 0,
  );
  const [negotiationRound, setNegotiationRound] = useState<number>(request.negotiationRound ?? 0);
  const [showCounterForm, setShowCounterForm] = useState(false);
  const [counterDollars, setCounterDollars] = useState<string>(() =>
    String(Math.round((request.offeredAmountCents ?? 0) / 100)),
  );
  const [counterNote, setCounterNote] = useState("");
  const [showNoteComposer, setShowNoteComposer] = useState(false);
  const [replyNote, setReplyNote] = useState("");
  const [replyPriceDollars, setReplyPriceDollars] = useState<string>(() =>
    String(Math.round((request.agreedAmountCents ?? request.offeredAmountCents ?? 0) / 100)),
  );
  const [vaultInspection, setVaultInspection] = useState<LocalVaultStatementInspection>({
    status: "vault_locked",
    candidates: [],
    suggestBrowser: shouldSuggestBrowserForRequest(request.question, request.steeringPrompt),
  });
  const [browserFetchLaunched, setBrowserFetchLaunched] = useState(false);
  const [settledReceipt, setSettledReceipt] = useState<{
    title: string;
    detail: string;
    badge: string;
    compactRecord: CompactActivityReceiptRecord;
    monthlyReminderPrompt?: string | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (request.recipientKey && !recipientKey) {
      setRecipientKey(request.recipientKey);
    }
    if (request.institutionName) {
      setInstitution(normalizeInstitutionLabel(request.institutionName));
    }
  }, [recipientKey, request.institutionName, request.recipientKey]);

  useEffect(() => {
    if (!localPreviewUrl) return;
    return () => {
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        URL.revokeObjectURL(localPreviewUrl);
      }
    };
  }, [localPreviewUrl]);

  const refreshLocalVaultInspection = useCallback(async () => {
    const result = await inspectLocalVaultStatements({
      userId,
      vaultKey,
      vaultOwnerToken,
      institution,
      question: request.question,
      steeringPrompt,
    });
    setVaultInspection(result);
  }, [institution, request.question, steeringPrompt, userId, vaultKey, vaultOwnerToken]);

  useEffect(() => {
    void refreshLocalVaultInspection();
    if (typeof window === "undefined") return;
    const onFocus = () => {
      void refreshLocalVaultInspection();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshLocalVaultInspection]);

  const vaultBadgeLabel =
    vaultInspection.status === "ready_in_vault"
      ? "Ready in Vault · 0 AI tokens"
      : vaultInspection.status === "not_in_vault"
        ? "Not in Vault yet · 0 AI tokens"
        : "0 LLM tokens used";

  const arrivalParsed = useMemo(
    () =>
      parseA2uiCreateMessage(request.arrivalSurface) ??
      buildFallbackArrivalSurface(request),
    [request],
  );
  const fulfillmentParsed = useMemo(
    () =>
      parseA2uiCreateMessage(fulfillmentSurfaceMsg) ??
      buildFallbackFulfillmentSurface(request),
    [fulfillmentSurfaceMsg, request],
  );
  const releaseParsed = useMemo(
    () => (stagedBlob ? buildClientReleaseSurface(request, stagedBlob) : null),
    [request, stagedBlob],
  );

  const stageVerifiedPdf = useCallback((pdf: VerifiedStatementPdf) => {
    setVerifiedPdf(pdf);
    setStagedBlob(toVaultBlobRef(pdf));
    if (
      isInlinePreviewableVaultBlob(pdf.mimeType, pdf.fileName) &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      setLocalPreviewUrl(
        URL.createObjectURL(new Blob([pdf.blobBytes], { type: pdf.mimeType })),
      );
    } else {
      setLocalPreviewUrl(null);
    }
    setStage("release");
  }, []);

  const handleFileChosen = useCallback(
    async (file: File | null) => {
      if (!file) return;
      setError(null);
      try {
        const verified = await readAndVerifyVaultBlob(file, {
          fileName: file.name,
          mimeType: file.type || null,
          institution,
        });
        selectedOriginRef.current = "upload";
        stageVerifiedPdf(verified);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Could not verify file on this device. Please retry.",
        );
      }
    },
    [institution, stageVerifiedPdf],
  );

  const handleAttachSavedCandidate = useCallback(
    async (candidate: SavedVaultStatementCandidate) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      onEngaged?.(request.requestId);
      try {
        if (stage === "arrival" && request.status === "awaiting_owner_engagement") {
          const token = await AuthService.getIdToken();
          if (token) {
            const engaged = await AnswerRequestService.engage(token, request.requestId, {
              requesterName: request.requesterDisplayName,
            });
            if (engaged.recipientKey) setRecipientKey(engaged.recipientKey);
            if (engaged.institutionName) {
              setInstitution(normalizeInstitutionLabel(engaged.institutionName));
            }
          }
        }
        const verified = await loadSavedStatementCandidatePdf(candidate, {
          userId,
          vaultKey,
          vaultOwnerToken,
        });
        selectedOriginRef.current = candidate.origin;
        stageVerifiedPdf(verified);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Could not load saved file from your Vault.",
        );
      } finally {
        setBusy(false);
      }
    },
    [
      busy,
      onEngaged,
      request.requestId,
      request.requesterDisplayName,
      request.status,
      stage,
      stageVerifiedPdf,
      userId,
      vaultKey,
      vaultOwnerToken,
    ],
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
            compactRecord: buildCompactActivityReceiptRecord({
              kind: "request_declined",
              id: request.requestId,
              status: "declined",
              cents: 0,
            }),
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
        onEngaged?.(request.requestId);
        try {
          if (request.status === "awaiting_owner_engagement") {
            const token = await AuthService.getIdToken();
            if (!token) throw new Error("Sign in to continue.");
            const engaged = await AnswerRequestService.engage(token, request.requestId, {
              requesterName: request.requesterDisplayName,
              ...(steeringPrompt.trim() ? { steeringPrompt: steeringPrompt.trim() } : {}),
            });
            if (engaged.institutionName) {
              setInstitution(normalizeInstitutionLabel(engaged.institutionName));
            }
            if (engaged.recipientKey) {
              setRecipientKey(engaged.recipientKey);
            }
            setFulfillmentSurfaceMsg(engaged.fulfillmentSurface ?? null);
          }
          setStage((current) => (current === "arrival" ? "fulfillment" : current));
          void refreshLocalVaultInspection();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not start fulfillment review.");
        } finally {
          setBusy(false);
        }
        return;
      }

      if (intent === "mark_open_ended_not_found") {
        setBusy(true);
        try {
          const token = await AuthService.getIdToken();
          if (!token) throw new Error("Sign in to update this request.");
          const reason = steeringPrompt.trim()
            ? `Checked sources (${steeringPrompt.trim().slice(0, 140)}); no matching record found.`
            : "Checked wiki, files, and connected sources; no matching information found.";
          await AnswerRequestService.markNotFound(token, request.requestId, reason);
          setSettledReceipt({
            title: `Marked not found for ${request.requesterDisplayName || "connection"}`,
            detail: "Closed honestly with zero charge. Any held hussh Coins were refunded.",
            badge: "Not found ($0)",
            compactRecord: buildCompactActivityReceiptRecord({
              kind: "request_declined",
              id: request.requestId,
              status: "not_found",
              cents: 0,
            }),
          });
          setStage("done");
          onCompleted?.(request.requestId);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not close as not found.");
        } finally {
          setBusy(false);
        }
        return;
      }

      if (intent === "open_confidential_browser_task") {
        setBrowserFetchLaunched(true);
        const steerText = steeringPrompt.trim() ? ` Guidance: ${steeringPrompt.trim()}.` : "";
        const sourceHint = isNamedFinancialInstitution(institution)
          ? ` on ${institution}`
          : "";
        onLaunchBrowserPrompt?.(
          `Open the Sandbox Browser to help me find "${request.question}"${sourceHint} (request ${request.requestId.slice(0, 8)}).${steerText} Save any downloaded file into my Private Files and summarize what you find so I can review before sharing.`,
        );
        return;
      }

      if (intent === "open_plaid_link") {
        onLaunchBrowserPrompt?.(
          `Help me connect my ${institution} account with Plaid to fulfill "${request.question}".`,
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

          let pdfToSeal = verifiedPdf;
          if (!pdfToSeal) {
            const matchingCandidate = vaultInspection.candidates.find(
              (item) => item.sha256 === stagedBlob.sha256,
            ) ?? vaultInspection.candidates[0];
            if (matchingCandidate) {
              pdfToSeal = await loadSavedStatementCandidatePdf(matchingCandidate, {
                userId,
                vaultKey,
                vaultOwnerToken,
              });
              selectedOriginRef.current = matchingCandidate.origin;
            }
          }
          if (!pdfToSeal) {
            throw new Error("Select or attach a verified file before releasing.");
          }

          if (!recipientKey?.keyId || !recipientKey?.publicKeyJwk) {
            throw new Error(
              "Waiting for the requester to enable secure receiving on their device before sealing this file.",
            );
          }

          const usdVal = Number(payload.fieldValues.releasePriceUsd ?? 0);
          const releasePriceCents =
            intent === "release_vault_blob_free"
              ? 0
              : Number.isFinite(usdVal) && usdVal > 0
                ? Math.round(usdVal) * 100
                : 0;
          const remindMonthly = Boolean(payload.fieldValues.remindMonthly);

          await saveStatementToOwnerVault({
            pdf: pdfToSeal,
            userId,
            vaultKey,
            vaultOwnerToken,
            skipPrivateFilesUpload:
              selectedOriginRef.current === "private_files" ||
              selectedOriginRef.current === "personal_wiki",
          });

          const envelope = await sealVaultBlobForRecipient({
            pdf: pdfToSeal,
            recipientKey,
            ownerIdentity: user
              ? {
                  displayName: user.displayName,
                  email: user.email,
                  photoUrl: user.photoURL,
                }
              : null,
          });

          const blobRef = toVaultBlobRef(pdfToSeal);
          const released = await AnswerRequestService.releaseVaultBlob(
            token,
            request.requestId,
            {
              vaultBlobRef: blobRef,
              releasePriceCents,
              remindMonthly,
              envelope: envelope as unknown as Record<string, unknown>,
            },
          );

          let monthlyGoalSaved = false;
          if (remindMonthly && isVaultUnlocked && userId && vaultKey && vaultOwnerToken) {
            try {
              const requesterName = request.requesterDisplayName || "your connection";
              const isNamedBank = isNamedFinancialInstitution(pdfToSeal.institution);
              await GoalsPkmService.create(
                {
                  title: isNamedBank
                    ? `Monthly ${pdfToSeal.institution} statement refresh`
                    : `Monthly update for ${requesterName}`,
                  outcome: `Refresh ${pdfToSeal.scopeLabel} in your Vault and keep ${requesterName} updated each month.`,
                  category: isNamedBank ? "Finance" : "Personal",
                  steps: [
                    isNamedBank
                      ? `Download latest ${pdfToSeal.institution} PDF statement into Vault`
                      : `Review and share updated ${pdfToSeal.fileName} with ${requesterName}`,
                  ],
                },
                {
                  userId,
                  vaultKey,
                  vaultOwnerToken,
                  confirmedByUser: true,
                },
              );
              monthlyGoalSaved = true;
            } catch {
              // Keep release receipt intact even if Goals domain experiences a transient conflict.
            }
          }

          const baseDetail =
            released.amountCents === 0
              ? "End-to-end encrypted PDF sealed to requester key from your Vault."
              : "Sealed PDF staged in Single-Allow Escrow; releases automatically on payment.";
          const scheduleNote = monthlyGoalSaved
            ? " · Monthly schedule saved to Goals & Tasks."
            : "";

          setSettledReceipt({
            title:
              released.amountCents === 0
                ? `Shared ${blobRef.fileName} free with ${request.requesterDisplayName || "connection"}`
                : `Staged ${blobRef.fileName} at $${(released.amountCents / 100).toFixed(2)}`,
            detail: `${baseDetail}${scheduleNote}`,
            badge: released.amountCents === 0 ? "Delivered" : "Payment ready",
            compactRecord: buildCompactActivityReceiptRecord({
              kind: "vault_blob_settled",
              id: released.requestId,
              status: released.status,
              cents: released.amountCents,
              sha12: blobRef.sha256.slice(0, 12),
            }),
            monthlyReminderPrompt: monthlyGoalSaved ? null : released.monthlyReminderPrompt,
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
      institution,
      isVaultUnlocked,
      onCompleted,
      onEngaged,
      onLaunchBrowserPrompt,
      recipientKey,
      refreshLocalVaultInspection,
      request,
      stagedBlob,
      steeringPrompt,
      user,
      userId,
      vaultInspection.candidates,
      vaultKey,
      vaultOwnerToken,
      verifiedPdf,
    ],
  );

  if (stage === "done" && settledReceipt) {
    return (
      <CompactActivityReceipt
        eyebrow="Fulfillment complete"
        title={settledReceipt.title}
        detail={settledReceipt.detail}
        badge={settledReceipt.badge}
        compactRecord={settledReceipt.compactRecord}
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

  const visibleCandidates = vaultInspection.candidates.slice(0, 6);

  return (
    <div className="space-y-2" data-testid={`open-ended-owner-card-${request.requestId}`}>
      <input
        ref={fileInputRef}
        type="file"
        className="sr-only"
        aria-label="Upload file from device"
        onChange={(event) => {
          const picked = event.target.files?.[0] ?? null;
          event.target.value = "";
          void handleFileChosen(picked);
        }}
      />
      {vaultInspection.status !== "vault_locked" && stage !== "release" ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 px-1"
          data-testid="zero-token-vault-status-row"
        >
          <Badge
            variant={vaultInspection.status === "ready_in_vault" ? "default" : "secondary"}
          >
            {vaultBadgeLabel}
          </Badge>
          <div className="flex flex-wrap items-center gap-2">
            {visibleCandidates.map((candidate, index) => (
              <Button
                key={`${candidate.origin}:${candidate.id}:${candidate.sha256}`}
                type="button"
                size="compact"
                variant="outline"
                disabled={busy}
                data-testid={
                  index === 0
                    ? "attach-saved-vault-pdf-btn"
                    : `attach-saved-vault-file-${index}`
                }
                onClick={() => void handleAttachSavedCandidate(candidate)}
              >
                Use saved file ({candidate.fileName})
              </Button>
            ))}
            {browserFetchLaunched || visibleCandidates.length === 0 ? (
              <Button
                type="button"
                size="compact"
                variant="ghost"
                disabled={busy}
                onClick={() => void refreshLocalVaultInspection()}
              >
                Check Private Files
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      <A2uiSurfaceView
        key={activeSurface.id}
        surfaceId={activeSurface.id}
        surface={activeSurface.surface}
        onSurfaceAction={handleSurfaceAction}
      />
      {stage !== "release" ? (
        <div
          className="space-y-2 rounded-xl border border-border/60 bg-muted/20 p-3"
          data-testid="open-ended-owner-controls"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {currentOfferCents > 0
                ? `Offer: ${formatHusshCoinAmount(currentOfferCents)}${negotiationRound > 1 ? ` · Round ${negotiationRound}` : ""}`
                : "No fee ($0)"}
              {negotiationState === "accepted" ? " · Agreed" : ""}
              {negotiationState === "countered_by_owner" ? " · Waiting on requester" : ""}
            </span>
            {request.linkedBrowserTaskId ? (
              <Badge variant="outline">Browser linked</Badge>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5">
              {negotiationState !== "accepted" &&
              negotiationState !== "countered_by_owner" &&
              currentOfferCents > 0 ? (
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  disabled={busy}
                  data-testid="owner-accept-offer-btn"
                  onClick={async () => {
                    setBusy(true);
                    setError(null);
                    try {
                      const token = await AuthService.getIdToken();
                      if (!token) throw new Error("Sign in to accept this offer.");
                      const res = await AnswerRequestService.acceptOffer(token, request.requestId);
                      setNegotiationState(res.negotiationState);
                      setCurrentOfferCents(res.agreedAmountCents);
                      setReplyPriceDollars(String(Math.round(res.agreedAmountCents / 100)));
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Could not accept offer.");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Accept offer
                </Button>
              ) : null}
              {negotiationState !== "accepted" && negotiationState !== "countered_by_owner" ? (
                <Button
                  type="button"
                  size="compact"
                  variant="ghost"
                  disabled={busy}
                  data-testid="owner-toggle-counter-btn"
                  onClick={() => setShowCounterForm((v) => !v)}
                >
                  {showCounterForm ? "Close price" : "Modify price"}
                </Button>
              ) : null}
              <Button
                type="button"
                size="compact"
                variant="ghost"
                disabled={busy}
                data-testid="owner-toggle-reply-note-btn"
                onClick={() => setShowNoteComposer((v) => !v)}
              >
                {showNoteComposer ? "Close note" : "Write reply"}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={steeringPrompt}
              onChange={(event) => setSteeringPrompt(event.target.value)}
              disabled={busy}
              maxLength={1000}
              aria-label="Guide One where to look"
              placeholder="Guide One where to look (wiki, Gmail, folder, or website)..."
              className="h-8 min-w-0 flex-1 rounded-lg border border-border/70 bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
            {onLaunchBrowserPrompt && (steeringPrompt.trim() || stage === "fulfillment") ? (
              <Button
                type="button"
                size="compact"
                variant="outline"
                disabled={busy}
                data-testid="owner-steered-check-btn"
                onClick={() => {
                  const guidance = steeringPrompt.trim();
                  const useBrowser = shouldSuggestBrowserForRequest(request.question, guidance);
                  if (useBrowser) setBrowserFetchLaunched(true);
                  onLaunchBrowserPrompt(
                    useBrowser
                      ? `Check my wiki, files, connectors, and Sandbox Browser if needed to resolve "${request.question}" (request ${request.requestId.slice(0, 8)}).${guidance ? ` Owner directions: ${guidance}.` : ""}`
                      : `Check my Personal Wiki, Private Files, and connected apps (Gmail, Calendar, Drive, MCP) for "${request.question}" (request ${request.requestId.slice(0, 8)}).${guidance ? ` Owner directions: ${guidance}.` : ""} If it lives on a website or portal, suggest checking in the Sandbox Browser.`,
                  );
                }}
              >
                Ask One in chat
              </Button>
            ) : null}
          </div>

          {showCounterForm ? (
            <div className="flex flex-wrap items-center gap-2 pt-1" data-testid="owner-counter-offer-form">
              <input
                type="number"
                min={0}
                max={500}
                step={1}
                value={counterDollars}
                onChange={(event) => setCounterDollars(event.target.value)}
                disabled={busy}
                aria-label="Counter price in USD"
                className="h-8 w-24 rounded-lg border border-border/70 bg-background px-2 text-xs tabular-nums"
              />
              <input
                type="text"
                value={counterNote}
                onChange={(event) => setCounterNote(event.target.value)}
                disabled={busy}
                maxLength={280}
                placeholder="Optional note..."
                className="h-8 min-w-0 flex-1 rounded-lg border border-border/70 bg-background px-2.5 text-xs"
              />
              <Button
                type="button"
                size="compact"
                variant="default"
                disabled={busy}
                onClick={async () => {
                  const parsed = Math.round(Number(counterDollars));
                  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 500) {
                    setError("Enter $0 or a whole dollar amount up to $500.");
                    return;
                  }
                  setBusy(true);
                  setError(null);
                  try {
                    const token = await AuthService.getIdToken();
                    if (!token) throw new Error("Sign in to send a counter-offer.");
                    const res = await AnswerRequestService.counterOffer(token, request.requestId, {
                      amountCents: parsed * 100,
                      ...(counterNote.trim() ? { note: counterNote.trim() } : {}),
                    });
                    setNegotiationState(res.negotiationState);
                    setNegotiationRound(res.negotiationRound);
                    setCurrentOfferCents(res.offeredAmountCents);
                    setReplyPriceDollars(String(parsed));
                    setShowCounterForm(false);
                    setCounterNote("");
                  } catch (err) {
                    setError(err instanceof Error ? err.message : "Could not send counter-offer.");
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Send counter ({(Math.max(0, Math.min(500, Math.round(Number(counterDollars) || 0))) * 100).toLocaleString()} hussh Coins)
              </Button>
            </div>
          ) : null}

          {showNoteComposer ? (
            <div className="space-y-2 pt-1" data-testid="owner-unified-reply-composer">
              <textarea
                rows={3}
                value={replyNote}
                onChange={(event) => setReplyNote(event.target.value)}
                disabled={busy}
                maxLength={8000}
                placeholder="Write a private encrypted reply (text or structured summary)..."
                className="w-full rounded-lg border border-border/70 bg-background p-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  Price (USD):
                  <input
                    type="number"
                    min={0}
                    max={500}
                    step={1}
                    value={replyPriceDollars}
                    onChange={(event) => setReplyPriceDollars(event.target.value)}
                    disabled={busy}
                    className="h-7 w-20 rounded border border-border/70 bg-background px-2 text-xs tabular-nums text-foreground"
                  />
                </label>
                <Button
                  type="button"
                  size="compact"
                  variant="default"
                  disabled={busy || !replyNote.trim()}
                  data-testid="owner-send-unified-reply-btn"
                  onClick={async () => {
                    if (!recipientKey?.keyId || !recipientKey?.publicKeyJwk) {
                      setError("Waiting for the requester to enable secure receiving before sealing.");
                      return;
                    }
                    const usd = Math.round(Number(replyPriceDollars) || 0);
                    if (usd < 0 || usd > 500) {
                      setError("Enter $0 or a whole dollar amount up to $500.");
                      return;
                    }
                    setBusy(true);
                    setError(null);
                    try {
                      const token = await AuthService.getIdToken();
                      if (!token) throw new Error("Sign in to send this reply.");
                      const { envelope, vaultBlobRef } = await sealUnifiedReplyForRecipient({
                        note: replyNote,
                        recipientKey,
                        ownerIdentity: user
                          ? { displayName: user.displayName, email: user.email, photoUrl: user.photoURL }
                          : null,
                      });
                      const released = await AnswerRequestService.releaseVaultBlob(token, request.requestId, {
                        vaultBlobRef,
                        releasePriceCents: usd * 100,
                        sourceKind: "unified_reply",
                        linkedBrowserTaskId: request.linkedBrowserTaskId ?? null,
                        envelope: envelope as unknown as Record<string, unknown>,
                      });
                      setSettledReceipt({
                        title:
                          released.amountCents === 0
                            ? `Shared private reply with ${request.requesterDisplayName || "connection"}`
                            : `Staged reply at ${formatHusshCoinAmount(released.amountCents)}`,
                        detail:
                          released.amountCents === 0
                            ? "End-to-end encrypted reply sealed to requester key."
                            : "Sealed reply staged; releases automatically on hussh Coin or card settlement.",
                        badge: released.amountCents === 0 ? "Delivered" : "Payment ready",
                        compactRecord: buildCompactActivityReceiptRecord({
                          kind: "vault_blob_settled",
                          id: released.requestId,
                          status: released.status,
                          cents: released.amountCents,
                          sha12: vaultBlobRef.sha256.slice(0, 12),
                        }),
                      });
                      setStage("done");
                      onCompleted?.(request.requestId);
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Could not send encrypted reply.");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Seal &amp; send reply
                </Button>
              </div>
            </div>
          ) : null}

          {stage === "fulfillment" && vaultInspection.status === "not_in_vault" ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border/80 bg-background/70 px-2.5 py-2 text-xs"
              data-testid="open-ended-not-found-panel"
            >
              <span className="text-muted-foreground">
                No matching file found across {vaultInspection.foldersScanned ?? 1} Private Files folder(s)
                {vaultInspection.wikiPagesScanned ? ` and ${vaultInspection.wikiPagesScanned} wiki note(s)` : ""}.
                {vaultInspection.suggestBrowser ? " This looks retrievable in Sandbox Browser." : ""}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {vaultInspection.suggestBrowser && onLaunchBrowserPrompt ? (
                  <Button
                    type="button"
                    size="compact"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setBrowserFetchLaunched(true);
                      onLaunchBrowserPrompt(
                        `Open Sandbox Browser to find "${request.question}" (request ${request.requestId.slice(0, 8)}).${steeringPrompt.trim() ? ` Guidance: ${steeringPrompt.trim()}.` : ""} Save any file to Private Files.`,
                      );
                    }}
                  >
                    Check in Browser
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="compact"
                  variant="ghost"
                  disabled={busy}
                  data-testid="owner-mark-not-found-btn"
                  onClick={() =>
                    void handleSurfaceAction(activeSurface.id, "mark_open_ended_not_found", {
                      fieldValues: {},
                    })
                  }
                >
                  Not found ($0)
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {stage === "release" && localPreviewUrl ? (
        <div className="flex justify-end px-1">
          <Button
            type="button"
            size="compact"
            variant="ghost"
            onClick={() => {
              window.open(localPreviewUrl, "_blank", "noopener,noreferrer");
            }}
          >
            Preview local file
          </Button>
        </div>
      ) : null}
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
  const activeIdsRef = useRef<Set<string>>(new Set());

  const loadInbox = useCallback(async () => {
    if (!enabled) {
      setRequests([]);
      return;
    }
    try {
      const token = await AuthService.getIdToken();
      if (!token) return;
      const items = await AnswerRequestService.inbox(token);
      setRequests((previous) => {
        const incomingDeferred = items.filter(
          (item) =>
            item.engagementMode === "owner_deferred" &&
            (item.status === "awaiting_owner_engagement" ||
              item.status === "awaiting_owner"),
        );
        const byId = new Map(incomingDeferred.map((item) => [item.requestId, item]));
        // Keep cards that the owner has already engaged in-session mounted until settled!
        for (const prev of previous) {
          if (activeIdsRef.current.has(prev.requestId) && !byId.has(prev.requestId)) {
            byId.set(prev.requestId, prev);
          }
        }
        return Array.from(byId.values());
      });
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
    window.addEventListener("focus", onChanged);
    return () => {
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
      window.removeEventListener("focus", onChanged);
    };
  }, [enabled, loadInbox]);

  const onLaunchBrowserPromptRef = useRef(onLaunchBrowserPrompt);
  useEffect(() => {
    onLaunchBrowserPromptRef.current = onLaunchBrowserPrompt;
  }, [onLaunchBrowserPrompt]);

  const handleCardEngaged = useCallback((engagedId: string) => {
    activeIdsRef.current.add(engagedId);
  }, []);

  const handleCardCompleted = useCallback((completedId: string) => {
    activeIdsRef.current.delete(completedId);
  }, []);

  const handleCardLaunchBrowser = useCallback((requestId: string, prompt: string) => {
    activeIdsRef.current.add(requestId);
    onLaunchBrowserPromptRef.current?.(prompt);
  }, []);

  if (!enabled || requests.length === 0) return null;

  return (
    <div className="space-y-3" data-testid="open-ended-arrival-stack">
      {requests.map((request) => (
        <OpenEndedOwnerFulfillmentCard
          key={request.requestId}
          request={request}
          onEngaged={handleCardEngaged}
          onLaunchBrowserPrompt={(prompt) =>
            handleCardLaunchBrowser(request.requestId, prompt)
          }
          onAddMonthlyTaskPrompt={onAddMonthlyTaskPrompt}
          onCompleted={handleCardCompleted}
        />
      ))}
    </div>
  );
}

/**
 * Standardized Morphy-One A2UI companion surface rendered inside DocumentRequestReviewView
 * (`one.document_request_review.v1`) so Google Drive / PDF document requests always expose
 * a live A2UI surface AND let the requester send directly as a zero-token Vault PDF request
 * when the owner has not linked Google Drive yet.
 */
export function DocumentRequestA2uiBridgeCard({
  personRef,
  personName,
  clientRequestId,
  purpose,
  periodStart,
  periodEnd,
}: {
  personRef: string;
  personName: string;
  clientRequestId: string;
  purpose: string;
  periodStart: string | null;
  periodEnd: string | null;
}) {
  const router = useRouter();
  const { userId } = useAuth();
  const { isVaultUnlocked, vaultOwnerToken } = useVault();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentRequestId, setSentRequestId] = useState<string | null>(null);

  const parsedSurface = useMemo(() => {
    const periodText =
      periodStart && periodEnd ? `${periodStart} to ${periodEnd}` : "Flexible / latest";
    return parseA2uiCreateMessage({
      version: "1.0",
      createSurface: {
        surfaceId: `doc_req_${clientRequestId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "card"}`,
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: `Encrypted Vault file request for ${personName}`,
            subtitle:
              "Send directly to their One chat to share any file from Private Files, Sandbox Browser, or Plaid.",
            capabilityAccent: "consent",
            children: ["summary", "bounty_offer", "remind_monthly", "actions"],
          },
          {
            id: "summary",
            component: "KeyValueList",
            rows: [
              { label: "Document purpose", value: purpose },
              { label: "Period", value: periodText },
            ],
          },
          {
            id: "bounty_offer",
            component: "CurrencyField",
            fieldName: "offeredAmountUsd",
            label: "Optional offer (USD)",
            currency: "USD",
            defaultAmount: 0,
            min: 0,
            max: 500,
          },
          {
            id: "remind_monthly",
            component: "SwitchRow",
            fieldName: "remindMonthly",
            label: "Request monthly updates",
            description: "Suggest a recurring monthly statement reminder once approved.",
            defaultChecked: false,
          },
          {
            id: "actions",
            component: "ActionRow",
            align: "end",
            actions: [
              {
                label: `Send to ${personName}'s One Chat`,
                intent: "send_open_ended_vault_pdf_request",
                variant: "outline",
                semanticRole: "action",
                density: "default",
              },
            ],
          },
        ],
        dataModel: { clientRequestId },
      },
    });
  }, [clientRequestId, periodEnd, periodStart, personName, purpose]);

  const handleAction = useCallback(
    async (
      _surfaceId: string,
      intent: string,
      payload: { fieldValues: Record<string, unknown> },
    ) => {
      if (intent !== "send_open_ended_vault_pdf_request" || submitting) return;
      setSubmitting(true);
      setError(null);
      try {
        const token = await AuthService.getIdToken();
        if (!token) throw new Error("Sign in to send this request.");
        if (userId && !isVaultUnlocked) {
          throw new Error("Unlock your Vault first to enable secure receiving.");
        }
        if (userId && vaultOwnerToken) {
          await bootstrapCurrentUserMarketplaceRecipientKey({
            userId,
            vaultOwnerToken,
          });
        }
        const usdRaw = Number(payload.fieldValues.offeredAmountUsd ?? 0);
        const offeredAmountCents =
          Number.isFinite(usdRaw) && usdRaw > 0 ? Math.round(usdRaw * 100) : 0;
        const remindMonthly = Boolean(payload.fieldValues.remindMonthly);
        const questionText =
          purpose.trim().length >= 8 ? purpose.trim() : `Requested PDF documents: ${purpose.trim()}`;
        const created = await AnswerRequestService.create(token, personRef, {
          question: questionText,
          periodStart: periodStart || null,
          periodEnd: periodEnd || null,
          engagementMode: "owner_deferred",
          formatPreference: "pdf",
          offeredAmountCents,
          remindMonthly,
        });
        setSentRequestId(created.requestId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not send request.");
      } finally {
        setSubmitting(false);
      }
    },
    [isVaultUnlocked, periodEnd, periodStart, personRef, purpose, submitting, userId, vaultOwnerToken],
  );

  if (sentRequestId) {
    return (
      <CompactActivityReceipt
        eyebrow="Vault PDF request sent"
        title={`Sent to ${personName}`}
        detail={`Delivered privately with 0 AI tokens spent until ${personName} taps Check with One.`}
        badge="Waiting on owner"
        compactRecord={buildCompactActivityReceiptRecord({
          kind: "ask_sent",
          id: sentRequestId,
          status: "awaiting_owner",
          cents: 0,
        })}
        actionLabel="View request"
        onAction={() => {
          router.push(
            `/one/feed?answerPaymentRequestId=${encodeURIComponent(sentRequestId)}`,
          );
        }}
      />
    );
  }

  if (!parsedSurface) return null;

  return (
    <div className="mt-3 space-y-2" data-testid="document-request-a2ui-bridge">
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
