"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";

import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { EncryptedFilePreviewDialog } from "@/components/consent/encrypted-file-preview-dialog";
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
import type {
  OpenEndedActionExperience,
  OpenEndedAskExperience,
} from "@/lib/agent/agui-structured-experiences";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { bootstrapCurrentUserMarketplaceRecipientKey } from "@/lib/one-marketplace/key-bootstrap";
import { AuthService } from "@/lib/services/auth-service";
import {
  AnswerRequestService,
  formatHusshCoinAmount,
  type AnswerFormatPreference,
  type AnswerNegotiationState,
  type FileGrantMode,
  type OpenEndedVaultBlobRef,
  type PendingAnswerRequest,
  type RecipientPublicKeyInfo,
} from "@/lib/services/answer-request-service";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import {
  encryptBytesWithFreshDek,
  inspectLocalVaultStatements,
  isInlinePreviewableVaultBlob,
  isNamedFinancialInstitution,
  loadSavedStatementCandidatePdf,
  MAX_VAULT_BLOB_BYTES,
  normalizeInstitutionLabel,
  readAndVerifyVaultBlob,
  saveStatementToOwnerVault,
  sealSharedCipherRefForRecipient,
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

export function buildOpenEndedOnePrompt(
  senderLabel: string,
  question: string,
  direction?: string,
): string {
  const trimmedDirection = direction?.trim() ?? "";
  return `Help me respond to ${senderLabel}'s request: "${question}".${trimmedDirection ? ` Direction: ${trimmedDirection}.` : ""} First check my Private Files, Personal Wiki, memory, and connected sources. Clearly state what you found or what is missing. If a requested file or document is not in my sources and can be retrieved from a website or public link, start a browser task to open the page and capture the document download so I can save it to Private Files and review it before sharing.`;
}

export function buildOpenEndedBrowserPrompt(
  senderLabel: string,
  question: string,
  direction?: string,
): string {
  const trimmedDirection = direction?.trim() ?? "";
  return `Help me retrieve "${question}" for ${senderLabel} using a browser task.${trimmedDirection ? ` Direction: ${trimmedDirection}.` : ""} Open the source page, capture any downloadable file or PDF, and summarize what you found so I can save it to Private Files and review before sharing.`;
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
  const offeredCents = request.agreedAmountCents ?? request.offeredAmountCents ?? 0;
  const isAgreed = request.negotiationState === "accepted" && offeredCents > 0;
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
            "Tap Check with One to inspect your files, or reply directly.",
          capabilityAccent: "consent",
          semanticRole: isAgreed ? "success" : "warning",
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
          label: "Private",
          semanticRole: "neutral",
        },
        {
          id: "bounty_badge",
          component: "StatusBadge",
          label: isAgreed
            ? `${formatHusshCoinAmount(offeredCents)} agreed`
            : offeredCents > 0
              ? `${formatHusshCoinAmount(offeredCents)} offered`
              : "No fee ($0)",
          semanticRole: offeredCents > 0 ? "success" : "neutral",
        },
        {
          id: "details",
          component: "KeyValueList",
          rows: [
            { label: "Asked for", value: request.question },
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
              density: "default",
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
          title: `Respond to ${requester}`,
          subtitle: "Nothing is shared until you approve.",
          capabilityAccent: "consent",
          children: ["details", "actions"],
        },
        {
          id: "details",
          component: "KeyValueList",
          rows: [
            { label: "Asked for", value: request.question },
            ...(request.offeredAmountCents && request.offeredAmountCents > 0
              ? [{ label: "Offer", value: formatHusshCoinAmount(request.offeredAmountCents) }]
              : []),
          ],
        },
        {
          id: "actions",
          component: "ActionRow",
          align: "end",
          actions: [
            {
              label: "Attach file",
              intent: "open_statement_upload",
              variant: "outline",
              semanticRole: "action",
              density: "default",
            },
            {
              label: "Mark not found ($0)",
              intent: "mark_open_ended_not_found",
              variant: "ghost",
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
  const requester =
    typeof request?.requesterDisplayName === "string" &&
    request.requesterDisplayName.trim()
      ? request.requesterDisplayName.trim()
      : "Your connection";
  const safeRequestId = String(request?.requestId ?? "");
  const offeredCents = request.agreedAmountCents ?? request.offeredAmountCents ?? 0;
  const isAgreedPaid = request.negotiationState === "accepted" && offeredCents > 0;
  const effectiveWholeUsd = Math.round(offeredCents / 100);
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
            "Encrypted on this device. Your copy in Private Files stays safe.",
          capabilityAccent: "consent",
          semanticRole: "success",
          children: ["doc_tile", "price_field", "actions"],
        },
        {
          id: "doc_tile",
          component: "DocumentPreviewTile",
          fileName: blob.fileName,
          subtitle: `${blob.scopeLabel || "Private file"} · ${Math.max(1, Math.round(blob.bytes / 1024))} KB · Verified`,
          badge: "Private file",
        },
        {
          id: "price_field",
          component: "CurrencyField",
          fieldName: "releasePriceUsd",
          label: "Price (USD / hussh Coins)",
          description: isAgreedPaid
            ? `Agreed price: ${formatHusshCoinAmount(offeredCents)}. Confirm to share.`
            : offeredCents > 0
              ? `${requester} offered ${formatHusshCoinAmount(offeredCents)}. Confirm, adjust, or set $0 to share free.`
              : "Set $0 to share free, or enter $1 to $500 (100 hussh Coins = $1).",
          currency: "USD",
          defaultAmount: Math.round(offeredCents) / 100,
          min: 0,
          max: 500,
        },
        {
          id: "actions",
          component: "ActionRow",
          align: "end",
          actions: isAgreedPaid
            ? [
                {
                  label: `Confirm & release ($${effectiveWholeUsd})`,
                  intent: "release_vault_blob_confirm",
                  variant: "primary",
                  semanticRole: "action",
                  density: "default",
                },
              ]
            : [
                {
                  label: "Share for free ($0)",
                  intent: "release_vault_blob_free",
                  variant: "outline",
                  density: "default",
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
  renderLiveRequest,
}: {
  experience: OpenEndedAskExperience;
  onRequestSent?: (requestId: string) => void;
  renderLiveRequest?: (requestId: string) => ReactNode;
}) {
  const router = useRouter();
  const { userId } = useAuth();
  const { isVaultUnlocked, vaultOwnerToken } = useVault();
  const [submitting, setSubmitting] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [liveExpanded, setLiveExpanded] = useState(true);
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
            "Unlock your Vault first so this device can receive the encrypted reply.",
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
        const usdRaw = Number(
          payload.fieldValues.offeredAmountUsd ??
            (experience.offeredAmountCents > 0 ? experience.offeredAmountCents / 100 : 0),
        );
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
      <div className="space-y-2.5" data-testid={`open-ended-sent-live-${sentReceipt.requestId}`}>
        <CompactActivityReceipt
          eyebrow="Request sent"
          title={`Sent to ${experience.displayName}`}
          detail={`${offerLabel} · Waiting for ${experience.displayName} to review and reply.`}
          badge="Waiting"
          compactRecord={buildCompactActivityReceiptRecord({
            kind: "ask_sent",
            id: sentReceipt.requestId,
            status: "awaiting_owner",
            cents: sentReceipt.offeredAmountCents,
          })}
          actionLabel={
            renderLiveRequest
              ? liveExpanded
                ? "Hide status"
                : "Show live status"
              : "View request"
          }
          onAction={() => {
            if (renderLiveRequest) {
              setLiveExpanded((prev) => !prev);
            } else {
              router.push(
                `/one/feed?answerPaymentRequestId=${encodeURIComponent(sentReceipt.requestId)}`,
              );
            }
          }}
        />
        {renderLiveRequest && liveExpanded ? (
          <SurfaceCard tone="default" data-testid="inline-requester-live-request-card">
            <SurfaceCardContent className="p-3.5">
              {renderLiveRequest(sentReceipt.requestId)}
            </SurfaceCardContent>
          </SurfaceCard>
        ) : null}
      </div>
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
type SettledReceiptState = {
  title: string;
  detail: string;
  badge: string;
  compactRecord: CompactActivityReceiptRecord;
  monthlyReminderPrompt?: string | null;
  detailsSummary?: string | null;
};

function buildInitialSettledReceipt(request: PendingAnswerRequest): SettledReceiptState | null {
  const peer = request.requesterDisplayName?.trim() || "connection";
  const fileName = request.vaultBlobRef?.fileName || "private reply";
  const amountCents = request.agreedAmountCents ?? request.offeredAmountCents ?? 0;
  const integrityParts = [
    request.fileGrant?.mode === "live"
      ? `Live sync · Revision ${request.fileGrant.currentRevision}`
      : request.fileGrant?.mode === "snapshot"
        ? "Snapshot"
        : null,
    request.vaultBlobRef?.sha256 ? `SHA-256 ${request.vaultBlobRef.sha256.slice(0, 16)}…` : null,
  ].filter(Boolean);
  if (request.status === "revoked") {
    return {
      title: `Removed access for ${peer}`,
      detail: "Shared copy deleted. Your file in Private Files stays safe.",
      badge: "Access removed",
      compactRecord: buildCompactActivityReceiptRecord({
        kind: "request_declined",
        id: request.requestId,
        status: "revoked",
        cents: 0,
      }),
    };
  }
  if (request.status === "declined") {
    return {
      title: `Declined request from ${peer}`,
      detail: "Nothing was checked or shared.",
      badge: "Declined",
      compactRecord: buildCompactActivityReceiptRecord({
        kind: "request_declined",
        id: request.requestId,
        status: "declined",
        cents: 0,
      }),
    };
  }
  if (request.status === "not_found") {
    return {
      title: `Marked not found for ${peer}`,
      detail: "Closed with no charge. Any held hussh Coins were returned.",
      badge: "Not found ($0)",
      compactRecord: buildCompactActivityReceiptRecord({
        kind: "request_declined",
        id: request.requestId,
        status: "not_found",
        cents: 0,
      }),
    };
  }
  if (
    request.status === "answered" ||
    (request.status === "approved" && Boolean(request.vaultBlobRef))
  ) {
    const isPaymentPending = request.status === "approved" && amountCents > 0;
    return {
      title: isPaymentPending
        ? `Ready for ${peer} · $${(amountCents / 100).toFixed(2)}`
        : amountCents > 0
          ? `Shared ${fileName} · $${(amountCents / 100).toFixed(2)}`
          : `Shared ${fileName} with ${peer}`,
      detail: isPaymentPending
        ? "Unlocks automatically on payment. Your file in Private Files stays safe."
        : "Delivered privately. Your file in Private Files stays safe.",
      badge: isPaymentPending
        ? "Payment ready"
        : request.fileGrant?.mode === "live"
          ? "Live sync"
          : "Delivered",
      compactRecord: buildCompactActivityReceiptRecord({
        kind: "vault_blob_settled",
        id: request.requestId,
        status: request.status,
        cents: amountCents,
        sha12: request.vaultBlobRef?.sha256?.slice(0, 12),
      }),
      detailsSummary: integrityParts.length > 0 ? integrityParts.join(" · ") : null,
    };
  }
  return null;
}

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
  const initialSettled = useMemo(() => buildInitialSettledReceipt(request), [request]);

  const [stage, setStage] = useState<"arrival" | "fulfillment" | "release" | "done">(
    initialSettled
      ? "done"
      : request.vaultBlobRef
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
  const [localPreviewOpen, setLocalPreviewOpen] = useState(false);
  const [shareMode, setShareMode] = useState<FileGrantMode>("snapshot");
  const [liveGrantsSupported, setLiveGrantsSupported] = useState(false);
  const [confirmReceiptRevoke, setConfirmReceiptRevoke] = useState(false);

  useEffect(() => {
    if (stage !== "release") return;
    let cancelled = false;
    void (async () => {
      try {
        const token = await AuthService.getIdToken();
        if (!token || typeof AnswerRequestService.sharedCipherCapabilities !== "function") return;
        const caps = await AnswerRequestService.sharedCipherCapabilities(token);
        if (!cancelled) {
          setLiveGrantsSupported(Boolean(caps.liveFileGrantsEnabled));
        }
      } catch {
        // Default safely to immutable Snapshot when capabilities cannot be queried.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [stage]);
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
  const [settledReceipt, setSettledReceipt] = useState<SettledReceiptState | null>(
    () => buildInitialSettledReceipt(request),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const prevNegotiationStateRef = useRef<AnswerNegotiationState>(negotiationState);

  useEffect(() => {
    if (request.recipientKey && !recipientKey) {
      setRecipientKey(request.recipientKey);
    }
    if (request.institutionName) {
      setInstitution(normalizeInstitutionLabel(request.institutionName));
    }
    const nextNeg: AnswerNegotiationState =
      request.negotiationState ??
      (request.offeredAmountCents && request.offeredAmountCents > 0 ? "proposed" : "none");
    const nextOfferCents = request.agreedAmountCents ?? request.offeredAmountCents ?? 0;
    const nextRound = request.negotiationRound ?? 0;
    if (nextNeg !== negotiationState) {
      const wasAccepted = prevNegotiationStateRef.current === "accepted";
      prevNegotiationStateRef.current = nextNeg;
      setNegotiationState(nextNeg);
      if (nextNeg === "accepted" && !wasAccepted && request.negotiationState === "accepted") {
        const peer = request.requesterDisplayName?.trim() || "Your connection";
        toast.info(
          nextOfferCents > 0
            ? `${peer} accepted ${formatHusshCoinAmount(nextOfferCents)}. Ready to share.`
            : `${peer} accepted your offer. Ready to share.`,
          {
            id: `answer-request:answer_request_offer_accepted:${request.requestId}`,
          },
        );
      }
    }
    if (nextOfferCents !== currentOfferCents) {
      setCurrentOfferCents(nextOfferCents);
      if (!showCounterForm) {
        setCounterDollars(String(Math.round(nextOfferCents / 100)));
      }
      if (!showNoteComposer) {
        setReplyPriceDollars(String(Math.round(nextOfferCents / 100)));
      }
    }
    if (nextRound !== negotiationRound) {
      setNegotiationRound(nextRound);
    }
    if (
      (request.status === "revoked" ||
        request.status === "answered" ||
        request.status === "declined" ||
        request.status === "not_found") &&
      settledReceipt?.compactRecord.status !== request.status
    ) {
      const next = buildInitialSettledReceipt(request);
      if (next) {
        setSettledReceipt(next);
        setStage("done");
        setConfirmReceiptRevoke(false);
      }
    }
  }, [
    currentOfferCents,
    negotiationRound,
    negotiationState,
    recipientKey,
    request,
    settledReceipt?.compactRecord.status,
    showCounterForm,
    showNoteComposer,
  ]);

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
    const onRefresh = () => {
      void refreshLocalVaultInspection();
    };
    window.addEventListener("focus", onRefresh);
    window.addEventListener("hussh:pod-files-updated", onRefresh);
    return () => {
      window.removeEventListener("focus", onRefresh);
      window.removeEventListener("hussh:pod-files-updated", onRefresh);
    };
  }, [refreshLocalVaultInspection]);

  const vaultBadgeLabel =
    vaultInspection.status === "ready_in_vault"
      ? "Found in Files"
      : vaultInspection.status === "not_in_vault"
        ? "Not in Files yet"
        : "Locked";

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
        let maxBytes = MAX_VAULT_BLOB_BYTES;
        if (file.size > MAX_VAULT_BLOB_BYTES) {
          const token = await AuthService.getIdToken();
          if (token && typeof AnswerRequestService.sharedCipherCapabilities === "function") {
            const caps = await AnswerRequestService.sharedCipherCapabilities(token);
            maxBytes = caps.maxFileBytes;
          }
        }
        const verified = await readAndVerifyVaultBlob(file, {
          fileName: file.name,
          mimeType: file.type || null,
          institution,
          maxBytes,
          skipBase64: file.size > MAX_VAULT_BLOB_BYTES,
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
            detail: "Nothing was checked or shared.",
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
          // Hand straight to rolling chat when the owner gave direction OR no matching
          // local file is ready yet, so One checks sources and retrieves public files via Browser.
          const direction = steeringPrompt.trim();
          if (onLaunchBrowserPrompt && (direction || vaultInspection.status !== "ready_in_vault")) {
            const senderLabel = request.requesterDisplayName?.trim() || "my connection";
            onLaunchBrowserPrompt(
              buildOpenEndedOnePrompt(senderLabel, request.question, direction),
            );
          }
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
            detail: "Closed with no charge. Any held hussh Coins were returned.",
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
        const senderLabel = request.requesterDisplayName?.trim() || "my connection";
        onLaunchBrowserPrompt?.(
          buildOpenEndedBrowserPrompt(senderLabel, request.question, steeringPrompt),
        );
        return;
      }

      if (intent === "open_plaid_link") {
        onLaunchBrowserPrompt?.(
          `Help me check which connected sources or capabilities can answer "${request.question}".`,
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
          if (!token) throw new Error("Sign in to share this file.");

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

          const ownerIdentityPayload = user
            ? {
                displayName: user.displayName,
                email: user.email,
                photoUrl: user.photoURL,
              }
            : null;
          const blobRef = toVaultBlobRef(pdfToSeal);

          const sharedCaps =
            typeof AnswerRequestService.sharedCipherCapabilities === "function"
              ? await AnswerRequestService.sharedCipherCapabilities(token)
              : null;
          const useSharedStore = Boolean(sharedCaps?.sharedCipherEnabled);

          let envelope: unknown;
          let sharedObjectId: string | null = null;
          if (useSharedStore) {
            const encryptedObj = await encryptBytesWithFreshDek(pdfToSeal.blobBytes);
            const uploaded = await AnswerRequestService.uploadSharedCipherObject(token, {
              ciphertext: encryptedObj.ciphertext,
              sha256: pdfToSeal.sha256,
              plaintextBytes: pdfToSeal.bytes,
              mimeType: pdfToSeal.mimeType,
            });
            sharedObjectId = uploaded.objectId;
            envelope = await sealSharedCipherRefForRecipient({
              objectId: uploaded.objectId,
              dekBase64Url: encryptedObj.dekBase64Url,
              blobIvBase64Url: encryptedObj.blobIvBase64Url,
              document: pdfToSeal,
              recipientKey,
              ownerIdentity: ownerIdentityPayload,
            });
          } else {
            envelope = await sealVaultBlobForRecipient({
              pdf: pdfToSeal,
              recipientKey,
              ownerIdentity: ownerIdentityPayload,
            });
          }

          const effectiveShareMode: FileGrantMode =
            shareMode === "live" && Boolean(sharedCaps?.liveFileGrantsEnabled)
              ? "live"
              : "snapshot";
          const released = await AnswerRequestService.releaseVaultBlob(
            token,
            request.requestId,
            {
              vaultBlobRef: blobRef,
              releasePriceCents,
              remindMonthly,
              ...(sharedObjectId ? { sharedObjectId } : {}),
              ...(effectiveShareMode === "live"
                ? { shareMode: "live", sourceFileId: blobRef.fileId }
                : {}),
              envelope: envelope as Record<string, unknown>,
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
              ? "Delivered privately. Your file in Private Files stays safe."
              : "Unlocks automatically on payment. Your file in Private Files stays safe.";
          const scheduleNote = monthlyGoalSaved
            ? " · Monthly schedule saved to Goals & Tasks."
            : "";

          const releaseIntegrityParts = [
            released.fileGrant?.mode === "live"
              ? `Live sync · Revision ${released.fileGrant.currentRevision}`
              : shareMode === "live"
                ? "Live sync"
                : "Snapshot",
            blobRef.sha256 ? `SHA-256 ${blobRef.sha256.slice(0, 16)}…` : null,
          ].filter(Boolean);

          setSettledReceipt({
            title:
              released.amountCents === 0
                ? `Shared ${blobRef.fileName} with ${request.requesterDisplayName || "connection"}`
                : `Ready for ${request.requesterDisplayName || "connection"} · $${(released.amountCents / 100).toFixed(2)}`,
            detail: `${baseDetail}${scheduleNote}`,
            badge:
              released.amountCents === 0
                ? released.fileGrant?.mode === "live"
                  ? "Live sync"
                  : "Delivered"
                : "Payment ready",
            compactRecord: buildCompactActivityReceiptRecord({
              kind: "vault_blob_settled",
              id: released.requestId,
              status: released.status,
              cents: released.amountCents,
              sha12: blobRef.sha256.slice(0, 12),
            }),
            monthlyReminderPrompt: monthlyGoalSaved ? null : released.monthlyReminderPrompt,
            detailsSummary:
              releaseIntegrityParts.length > 0 ? releaseIntegrityParts.join(" · ") : null,
          });
          setStage("done");
        } catch (err) {
          setError(
            err instanceof Error ? err.message : "Could not share this file. Please try again.",
          );
        } finally {
          setBusy(false);
        }
      }
    },
    [
      busy,
      isVaultUnlocked,
      onCompleted,
      onEngaged,
      onLaunchBrowserPrompt,
      recipientKey,
      refreshLocalVaultInspection,
      request,
      shareMode,
      stagedBlob,
      steeringPrompt,
      user,
      userId,
      vaultInspection.candidates,
      vaultInspection.status,
      vaultKey,
      vaultOwnerToken,
      verifiedPdf,
    ],
  );

  const visibleCandidates = useMemo(() => {
    const out: SavedVaultStatementCandidate[] = [];
    const seenKeys = new Set<string>();
    for (const c of vaultInspection.candidates) {
      const hashKey = c.sha256 ? `h:${c.sha256}` : "";
      const nameKey = `n:${c.fileName.trim().toLowerCase()}::${c.bytes}`;
      if ((hashKey && seenKeys.has(hashKey)) || seenKeys.has(nameKey)) continue;
      if (hashKey) seenKeys.add(hashKey);
      seenKeys.add(nameKey);
      out.push(c);
      if (out.length >= 4) break;
    }
    return out;
  }, [vaultInspection.candidates]);

  if (stage === "done" && settledReceipt) {
    const canRevokeSettled = settledReceipt.compactRecord.kind === "vault_blob_settled";
    return (
      <div className="space-y-2" data-testid={`open-ended-settled-${request.requestId}`}>
        <CompactActivityReceipt
          eyebrow={
            settledReceipt.compactRecord.status === "revoked"
              ? "Private share"
              : "Shared"
          }
          title={settledReceipt.title}
          detail={settledReceipt.detail}
          badge={settledReceipt.badge}
          compactRecord={settledReceipt.compactRecord}
          actionLabel={
            settledReceipt.monthlyReminderPrompt && onAddMonthlyTaskPrompt
              ? "Add monthly reminder"
              : canRevokeSettled && !confirmReceiptRevoke
                ? "Revoke & dispose"
                : undefined
          }
          onAction={
            settledReceipt.monthlyReminderPrompt && onAddMonthlyTaskPrompt
              ? () => onAddMonthlyTaskPrompt(settledReceipt.monthlyReminderPrompt!)
              : canRevokeSettled && !confirmReceiptRevoke
                ? () => setConfirmReceiptRevoke(true)
                : undefined
          }
        />
        {settledReceipt.detailsSummary ? (
          <details
            className="px-1 text-[11px] text-muted-foreground"
            data-testid="open-ended-settled-details"
          >
            <summary className="cursor-pointer select-none font-medium text-muted-foreground/80 hover:text-foreground">
              Details
            </summary>
            <p className="mt-1 font-mono text-[11px] break-all text-muted-foreground/90">
              {settledReceipt.detailsSummary} · End-to-end encrypted
            </p>
          </details>
        ) : null}
        {canRevokeSettled && confirmReceiptRevoke ? (
          <div
            data-testid="chat-receipt-revoke-confirm"
            className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/[0.04] p-3"
          >
            <p className="text-xs leading-[1.45] text-muted-foreground">
              Permanently deletes the delivered encrypted copy from the server. Your copy in Private Files stays untouched. Any copy already downloaded stays on that device.
            </p>
            <div className="grid w-full grid-cols-2 gap-2" data-symmetric-pair="true">
              <Button
                type="button"
                size="standard"
                variant="outline"
                className="h-9 w-full"
                disabled={busy}
                onClick={() => setConfirmReceiptRevoke(false)}
              >
                Keep shared
              </Button>
              <Button
                type="button"
                size="standard"
                variant="destructive"
                className="h-9 w-full"
                disabled={busy}
                data-testid="chat-receipt-revoke-confirm-btn"
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    const token = await AuthService.getIdToken();
                    if (!token) throw new Error("Sign in to revoke this share.");
                    await AnswerRequestService.revoke(token, request.requestId);
                    setConfirmReceiptRevoke(false);
                    setSettledReceipt({
                      title: `Removed access for ${request.requesterDisplayName || "connection"}`,
                      detail: "Shared copy deleted. Your file in Private Files stays safe.",
                      badge: "Access removed",
                      compactRecord: buildCompactActivityReceiptRecord({
                        kind: "request_declined",
                        id: request.requestId,
                        status: "revoked",
                        cents: 0,
                      }),
                    });
                  } catch (err) {
                    setError(err instanceof Error ? err.message : "Could not revoke access.");
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? "Revoking…" : "Revoke & dispose"}
              </Button>
            </div>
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
          className="divide-y divide-border/40 rounded-2xl border border-border/50 bg-card/80 px-3.5 py-1"
          data-testid="open-ended-owner-controls"
        >
          {negotiationState === "accepted" && currentOfferCents > 0 ? (
            <div
              className="flex items-center justify-between gap-2 py-2.5"
              data-testid="owner-offer-accepted-banner"
            >
              <div className="min-w-0">
                <p className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                  {formatHusshCoinAmount(currentOfferCents)} agreed · Ready to share
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {request.requesterDisplayName?.trim() || "Your connection"} agreed to this price.
                </p>
              </div>
              <Badge
                variant="outline"
                className="shrink-0 border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
              >
                Agreed
              </Badge>
            </div>
          ) : negotiationState === "countered_by_owner" ? (
            <div
              className="flex items-center justify-between gap-2 py-2.5"
              data-testid="owner-counter-sent-banner"
            >
              <p className="text-xs font-medium text-muted-foreground">
                Counter sent ({formatHusshCoinAmount(currentOfferCents)}) · Waiting on{" "}
                {request.requesterDisplayName?.trim() || "requester"}
              </p>
              <Badge variant="secondary" className="shrink-0">
                Pending
              </Badge>
            </div>
          ) : null}
          <div className="space-y-2 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium tabular-nums text-foreground">
                {currentOfferCents > 0
                  ? `${formatHusshCoinAmount(currentOfferCents)}${negotiationState === "accepted" ? " agreed" : negotiationState === "countered_by_owner" ? " proposed" : " offered"}${negotiationRound > 1 ? ` · Round ${negotiationRound}` : ""}`
                  : "No fee ($0)"}
              </span>
              {request.linkedBrowserTaskId ? (
                <Badge variant="outline">Browser linked</Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {negotiationState !== "accepted" &&
              negotiationState !== "countered_by_owner" &&
              currentOfferCents > 0 ? (
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  className="h-8 flex-1 sm:flex-none"
                  disabled={busy}
                  data-testid="owner-accept-offer-btn"
                  onClick={async () => {
                    setBusy(true);
                    setError(null);
                    try {
                      const token = await AuthService.getIdToken();
                      if (!token) throw new Error("Sign in to accept this offer.");
                      const res = await AnswerRequestService.acceptOffer(token, request.requestId);
                      prevNegotiationStateRef.current = res.negotiationState;
                      setNegotiationState(res.negotiationState);
                      setCurrentOfferCents(res.agreedAmountCents);
                      setReplyPriceDollars(String(Math.round(res.agreedAmountCents / 100)));
                      toast.info(
                        `Offer agreed (${formatHusshCoinAmount(res.agreedAmountCents)}).`,
                        {
                          id: `answer-request:answer_request_offer_accepted:${request.requestId}`,
                        },
                      );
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
                  className="h-8 flex-1 sm:flex-none"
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
                className="h-8"
                disabled={busy}
                data-testid="owner-toggle-reply-note-btn"
                onClick={() => setShowNoteComposer((v) => !v)}
              >
                {showNoteComposer ? "Close note" : "Write reply"}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 py-2.5">
            <input
              type="text"
              value={steeringPrompt}
              onChange={(event) => setSteeringPrompt(event.target.value)}
              disabled={busy}
              maxLength={1000}
              aria-label="Guide One where to look"
              placeholder="Add a note for One (optional)..."
              data-testid="owner-check-direction-input"
              className="h-9 min-w-0 flex-1 rounded-xl border border-border/60 bg-background px-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
            {onLaunchBrowserPrompt && stage === "fulfillment" ? (
              <Button
                type="button"
                size="compact"
                variant="outline"
                className="h-9"
                disabled={busy}
                data-testid="owner-steered-check-btn"
                onClick={() => {
                  const senderLabel = request.requesterDisplayName?.trim() || "my connection";
                  onLaunchBrowserPrompt(
                    buildOpenEndedOnePrompt(senderLabel, request.question, steeringPrompt),
                  );
                }}
              >
                Ask One in chat
              </Button>
            ) : null}
          </div>

          {showCounterForm ? (
            <div className="space-y-2 py-2.5" data-testid="owner-counter-offer-form">
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={500}
                  step={1}
                  value={counterDollars}
                  onChange={(event) => setCounterDollars(event.target.value)}
                  disabled={busy}
                  aria-label="Counter price in USD"
                  className="h-9 w-20 shrink-0 rounded-xl border border-border/60 bg-background px-2.5 text-xs tabular-nums"
                />
                <input
                  type="text"
                  value={counterNote}
                  onChange={(event) => setCounterNote(event.target.value)}
                  disabled={busy}
                  maxLength={280}
                  placeholder="Optional note..."
                  className="h-9 min-w-0 flex-1 rounded-xl border border-border/60 bg-background px-3 text-xs"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {(
                    Math.max(0, Math.min(500, Math.round(Number(counterDollars) || 0))) * 100
                  ).toLocaleString()}{" "}
                  hussh Coins
                </span>
                <Button
                  type="button"
                  size="compact"
                  variant="default"
                  className="h-9 px-4"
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
                      prevNegotiationStateRef.current = res.negotiationState;
                      setNegotiationState(res.negotiationState);
                      setNegotiationRound(res.negotiationRound);
                      setCurrentOfferCents(res.offeredAmountCents);
                      setReplyPriceDollars(String(parsed));
                      setShowCounterForm(false);
                      setCounterNote("");
                      const peer = request.requesterDisplayName?.trim() || "requester";
                      toast.info(
                        `Counter sent (${formatHusshCoinAmount(res.offeredAmountCents)}). Waiting on ${peer}.`,
                        {
                          id: `answer-request:answer_request_counter_offer:${request.requestId}:r${res.negotiationRound}`,
                        },
                      );
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Could not send counter-offer.");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Send ${Math.max(0, Math.min(500, Math.round(Number(counterDollars) || 0)))}
                </Button>
              </div>
            </div>
          ) : null}

          {showNoteComposer ? (
            <div className="space-y-2 py-2.5" data-testid="owner-unified-reply-composer">
              <textarea
                rows={3}
                value={replyNote}
                onChange={(event) => setReplyNote(event.target.value)}
                disabled={busy}
                maxLength={8000}
                placeholder="Write a private reply..."
                className="w-full rounded-xl border border-border/60 bg-background p-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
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
                    className="h-8 w-20 rounded-lg border border-border/60 bg-background px-2 text-xs tabular-nums text-foreground"
                  />
                </label>
                <Button
                  type="button"
                  size="compact"
                  variant="default"
                  className="h-9 px-4"
                  disabled={busy || !replyNote.trim()}
                  data-testid="owner-send-unified-reply-btn"
                  onClick={async () => {
                    if (!recipientKey?.keyId || !recipientKey?.publicKeyJwk) {
                      setError("Waiting for the requester to finish setup before sharing.");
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
                            ? `Shared reply with ${request.requesterDisplayName || "connection"}`
                            : `Ready for ${request.requesterDisplayName || "connection"} · ${formatHusshCoinAmount(released.amountCents)}`,
                        detail:
                          released.amountCents === 0
                            ? "Delivered privately."
                            : "Unlocks automatically on payment.",
                        badge:
                          released.amountCents === 0
                            ? released.fileGrant?.mode === "live"
                              ? "Live sync"
                              : "Delivered"
                            : "Payment ready",
                        compactRecord: buildCompactActivityReceiptRecord({
                          kind: "vault_blob_settled",
                          id: released.requestId,
                          status: released.status,
                          cents: released.amountCents,
                          sha12: vaultBlobRef.sha256.slice(0, 12),
                        }),
                        detailsSummary: vaultBlobRef.sha256
                          ? `SHA-256 ${vaultBlobRef.sha256.slice(0, 16)}…`
                          : null,
                      });
                      setStage("done");
                      onCompleted?.(request.requestId);
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Could not send private reply.");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Send reply
                </Button>
              </div>
            </div>
          ) : null}

          {stage === "fulfillment" && vaultInspection.status === "not_in_vault" ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs"
              data-testid="open-ended-not-found-panel"
            >
              <span className="text-muted-foreground">
                Not in your Private Files yet.
                {vaultInspection.suggestBrowser ? " One can look it up in Browser." : ""}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {vaultInspection.suggestBrowser && onLaunchBrowserPrompt ? (
                  <Button
                    type="button"
                    size="compact"
                    variant="outline"
                    className="h-8"
                    disabled={busy}
                    onClick={() => {
                      setBrowserFetchLaunched(true);
                      const senderLabel = request.requesterDisplayName?.trim() || "my connection";
                      onLaunchBrowserPrompt(
                        buildOpenEndedBrowserPrompt(senderLabel, request.question, steeringPrompt),
                      );
                    }}
                  >
                    Check in Browser
                  </Button>
                ) : null}
                {!JSON.stringify(activeSurface.surface).includes('"mark_open_ended_not_found"') ? (
                  <Button
                    type="button"
                    size="compact"
                    variant="ghost"
                    className="h-8"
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
                ) : null}
              </div>
            </div>
          ) : null}

          <details
            className="py-2 text-[11px] text-muted-foreground"
            data-testid="open-ended-owner-details"
          >
            <summary className="cursor-pointer select-none font-medium text-muted-foreground/80 hover:text-foreground">
              Details
            </summary>
            <p className="mt-1 leading-relaxed text-muted-foreground/90">
              Private arrival with zero background AI spend until you tap Check with One.
              {vaultInspection.status !== "vault_locked"
                ? ` Checked ${vaultInspection.foldersScanned ?? 1} Private Files folder(s)${vaultInspection.wikiPagesScanned ? ` and ${vaultInspection.wikiPagesScanned} wiki note(s)` : ""} locally.`
                : ""}
            </p>
          </details>
        </div>
      ) : null}
      {stage === "release" && liveGrantsSupported ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/30 px-3 py-2"
          data-testid="owner-share-mode-toggle"
        >
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">Share mode</p>
            <p className="text-[11px] text-muted-foreground">
              {shareMode === "live"
                ? "Live sync pushes encrypted revision updates when you edit this file."
                : "Immutable point-in-time snapshot (recommended for statements)."}
            </p>
          </div>
          <div
            role="radiogroup"
            aria-label="Share mode"
            className="inline-flex items-center rounded-lg border border-border/70 bg-background p-0.5 text-xs"
          >
            <button
              type="button"
              role="radio"
              aria-checked={shareMode === "snapshot"}
              data-testid="share-mode-snapshot-btn"
              onClick={() => setShareMode("snapshot")}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                shareMode === "snapshot"
                  ? "bg-foreground text-background"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Snapshot
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={shareMode === "live"}
              data-testid="share-mode-live-btn"
              onClick={() => setShareMode("live")}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                shareMode === "live"
                  ? "bg-foreground text-background"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Live sync
            </button>
          </div>
        </div>
      ) : null}
      {stage === "release" && localPreviewUrl ? (
        <div className="flex justify-end px-1">
          <Button
            type="button"
            size="compact"
            variant="ghost"
            onClick={() => setLocalPreviewOpen(true)}
          >
            Preview local file
          </Button>
          <EncryptedFilePreviewDialog
            open={localPreviewOpen}
            onOpenChange={setLocalPreviewOpen}
            blobUrl={localPreviewUrl}
            fileName={stagedBlob?.fileName || verifiedPdf?.fileName || "Attached file"}
            mimeType={verifiedPdf?.mimeType || "application/octet-stream"}
            bytes={stagedBlob?.bytes ?? verifiedPdf?.bytes}
            sha256={stagedBlob?.sha256 ?? verifiedPdf?.sha256}
          />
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
 * Hook subscribing Main Chat to incoming and recently settled owner-deferred
 * open-ended requests so they can be interleaved chronologically by timestamp
 * inside the rolling transcript instead of pinned at the top or bottom.
 */
export function useOpenEndedTimelineRequests(enabled: boolean): {
  requests: PendingAnswerRequest[];
  markEngaged: (requestId: string) => void;
  markCompleted: (requestId: string) => void;
} {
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
      const items = await AnswerRequestService.inbox(token, {
        includeSettled: true,
        settledLimit: 25,
      });
      setRequests((previous) => {
        const ownerDeferred = items.filter(
          (item) =>
            item.engagementMode === "owner_deferred" &&
            (item.status === "awaiting_owner_engagement" ||
              item.status === "awaiting_owner" ||
              item.status === "pending_resolution" ||
              item.status === "answered" ||
              (item.status === "approved" && Boolean(item.vaultBlobRef)) ||
              item.status === "revoked" ||
              item.status === "declined" ||
              item.status === "not_found"),
        );
        const byId = new Map(ownerDeferred.map((item) => [item.requestId, item]));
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

  const markEngaged = useCallback((engagedId: string) => {
    activeIdsRef.current.add(engagedId);
  }, []);

  const markCompleted = useCallback((completedId: string) => {
    activeIdsRef.current.delete(completedId);
  }, []);

  return { requests, markEngaged, markCompleted };
}

/**
 * Zero-token subscriber wrapper retained for standalone surfaces & unit tests.
 * Main Chat interleaves requests chronologically via `useOpenEndedTimelineRequests`.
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
    return parseA2uiCreateMessage({
      version: "1.0",
      createSurface: {
        surfaceId: `doc_req_${clientRequestId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "card"}`,
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: `Ask ${personName}`,
            subtitle:
              "Send a private open-ended request directly to their One workspace. Nothing wakes their agent until they tap Check with One.",
            capabilityAccent: "consent",
            children: ["summary", "bounty_offer", "actions"],
          },
          {
            id: "summary",
            component: "KeyValueList",
            rows: [
              { label: "Request", value: purpose },
              ...(periodStart && periodEnd
                ? [{ label: "Period", value: `${periodStart} to ${periodEnd}` }]
                : []),
            ],
          },
          {
            id: "bounty_offer",
            component: "CurrencyField",
            fieldName: "offeredAmountUsd",
            label: "Optional offer (USD / hussh Coins)",
            description:
              "Leave at $0 for free sharing, or propose $1 to $500 (100 hussh Coins = $1).",
            currency: "USD",
            defaultAmount: 0,
            min: 0,
            max: 500,
          },
          {
            id: "actions",
            component: "ActionRow",
            align: "end",
            actions: [
              {
                label: `Send to ${personName}`,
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
        eyebrow="Request sent"
        title={`Sent to ${personName}`}
        detail={`Waiting for ${personName} to review and reply.`}
        badge="Waiting"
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

/**
 * Inline Agent One Chat confirmation card for ADK-proposed open-ended request
 * mutations (`counter_offer` and `revoke_and_dispose`). Nothing mutates until
 * the owner taps the primary confirmation action on this card.
 */
export function OpenEndedActionA2uiView({
  experience,
}: {
  experience: OpenEndedActionExperience;
}) {
  const [busy, setBusy] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{
    eyebrow: string;
    title: string;
    detail: string;
    badge: string;
    status: string;
    cents: number;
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
      if (busy) return;
      if (intent === "cancel_open_ended_action") {
        setCancelled(true);
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const token = await AuthService.getIdToken();
        if (!token) throw new Error("Sign in to confirm this action.");

        if (intent === "confirm_open_ended_counter_offer") {
          const fallbackUsd =
            typeof experience.amountCents === "number" ? experience.amountCents / 100 : 0;
          const usdRaw = Number(payload.fieldValues.counterAmountUsd ?? fallbackUsd);
          const wholeUsd = Math.round(usdRaw);
          if (!Number.isFinite(usdRaw) || wholeUsd < 0 || wholeUsd > 500) {
            throw new Error("Enter $0 or a whole dollar amount up to $500.");
          }
          const amountCents = wholeUsd * 100;
          await AnswerRequestService.counterOffer(token, experience.requestId, {
            amountCents,
            ...(experience.note ? { note: experience.note } : {}),
          });
          setDone({
            eyebrow: "Counter-offer sent",
            title: `Proposed ${formatHusshCoinAmount(amountCents)} to ${experience.counterpartName}`,
            detail: "Waiting for their reply. Nothing is released until agreed and sealed.",
            badge: wholeUsd === 0 ? "Free ($0)" : `$${wholeUsd}`,
            status: "countered_by_owner",
            cents: amountCents,
          });
          return;
        }

        if (intent === "confirm_open_ended_revoke") {
          await AnswerRequestService.revoke(
            token,
            experience.requestId,
            experience.reason || undefined,
          );
          setDone({
            eyebrow: "Private share",
            title: `Removed access for ${experience.counterpartName}`,
            detail: "Shared copy deleted. Your file in Private Files stays safe.",
            badge: "Access removed",
            status: "revoked",
            cents: 0,
          });
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not complete that action.");
      } finally {
        setBusy(false);
      }
    },
    [busy, experience],
  );

  if (cancelled) {
    return (
      <CompactActivityReceipt
        eyebrow={experience.action === "revoke_and_dispose" ? "Kept shared" : "Counter-offer"}
        title={
          experience.action === "revoke_and_dispose"
            ? `Kept access active for ${experience.counterpartName}`
            : `Counter-offer to ${experience.counterpartName} cancelled`
        }
        detail="No changes were made."
        badge="Cancelled"
        compactRecord={buildCompactActivityReceiptRecord({
          kind: "ask_cancelled",
          id: experience.requestId,
          status: "cancelled",
          cents: 0,
        })}
      />
    );
  }

  if (done) {
    return (
      <CompactActivityReceipt
        eyebrow={done.eyebrow}
        title={done.title}
        detail={done.detail}
        badge={done.badge}
        compactRecord={buildCompactActivityReceiptRecord({
          kind: experience.action === "revoke_and_dispose" ? "request_declined" : "ask_sent",
          id: experience.requestId,
          status: done.status,
          cents: done.cents,
        })}
      />
    );
  }

  if (!parsedSurface) return null;

  return (
    <div
      className="space-y-2"
      data-testid={`open-ended-action-card-${experience.action}`}
      aria-busy={busy}
    >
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
