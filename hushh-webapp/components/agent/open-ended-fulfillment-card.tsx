"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";

import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { EncryptedFilePreviewDialog } from "@/components/consent/encrypted-file-preview-dialog";
import { RowDescription, RowLabel, SectionLabel } from "@/components/app-ui/typography";
import { ChevronDown } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/hooks/use-auth";
import {
  ONE_A2UI_CATALOG,
  applyA2uiMessage,
  type A2uiActionItem,
  type A2uiComponent,
  type A2uiSurface,
} from "@/lib/a2ui/surface-store";
import type {
  OpenEndedActionExperience,
  OpenEndedAskExperience,
} from "@/lib/agent/agui-structured-experiences";
import {
  buildOpenEndedBrowserPrompt,
  buildOpenEndedOnePrompt,
} from "@/lib/agent/incoming-request-prompt";
import { showMemorySaved } from "@/lib/agent/memory-save-receipt";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { bootstrapCurrentUserMarketplaceRecipientKey } from "@/lib/one-marketplace/key-bootstrap";
import { rememberManualAnswerInPersonalWiki } from "@/lib/pkm/remember-manual-answer";
import { AuthService } from "@/lib/services/auth-service";
import {
  AnswerRequestService,
  formatHusshCoinAmount,
  type AnswerFormatPreference,
  type AnswerNegotiationState,
  type AnswerNegotiationTurn,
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

const EXPLICIT_URL_PATTERN = /(?:https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|org|gov|edu|io|ai|si|net)\b)/i;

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
          children: ["bounty_badge"],
        },
        {
          id: "bounty_badge",
          component: "StatusBadge",
          label: isAgreed
            ? `${formatHusshCoinAmount(offeredCents)} agreed`
            : offeredCents > 0
              ? `${formatHusshCoinAmount(offeredCents)} offered`
              : "No fee",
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
              label: "Can't find it",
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

const ONE_DIALOG_FULFILLMENT_CARD_CLASSNAME =
  "w-full min-w-0 max-w-none overflow-hidden rounded-[16px] bg-[color:color-mix(in_oklab,var(--foreground)_5%,var(--background))] [--muted-foreground:color-mix(in_oklab,var(--foreground)_66%,var(--background))] [--app-section-label:var(--muted-foreground)] [--app-secondary-label:var(--muted-foreground)]";

const REDUNDANT_SENDER_TITLE_RE =
  /^(?:request from|respond to|choose how to fulfill for)\b/i;

function buildClientReleaseSurface(
  request: PendingAnswerRequest,
  blob: OpenEndedVaultBlobRef,
  options?: { hideSenderHeader?: boolean; paidFlowsEnabled?: boolean },
): { id: string; surface: A2uiSurface } | null {
  const requester =
    typeof request?.requesterDisplayName === "string" &&
    request.requesterDisplayName.trim()
      ? request.requesterDisplayName.trim()
      : "Your connection";
  const safeRequestId = String(request?.requestId ?? "");
  const paidFlowsEnabled = options?.paidFlowsEnabled !== false;
  const offeredCents = paidFlowsEnabled
    ? (request.agreedAmountCents ?? request.offeredAmountCents ?? 0)
    : 0;
  const isAgreedPaid =
    paidFlowsEnabled && request.negotiationState === "accepted" && offeredCents > 0;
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
          title: options?.hideSenderHeader
            ? "Ready to share"
            : `Ready to share with ${requester}`,
          subtitle:
            "Encrypted on this device. Your copy in Private Files stays safe.",
          capabilityAccent: "consent",
          semanticRole: "success",
          children: paidFlowsEnabled
            ? ["doc_tile", "price_field", "actions"]
            : ["doc_tile", "actions"],
        },
        {
          id: "doc_tile",
          component: "DocumentPreviewTile",
          fileName: blob.fileName,
          subtitle: `${blob.scopeLabel || "Private file"} · ${Math.max(1, Math.round(blob.bytes / 1024))} KB · Verified`,
          badge: "Private file",
        },
        ...(paidFlowsEnabled
          ? [
              {
                id: "price_field",
                component: "CurrencyField",
                fieldName: "releasePriceUsd",
                label: "Price (USD)",
                description: isAgreedPaid
                  ? `Agreed price: ${formatHusshCoinAmount(offeredCents)}. Confirm to share.`
                  : offeredCents > 0
                    ? `${requester} offered ${formatHusshCoinAmount(offeredCents)}. Confirm, adjust, or set $0 to share free.`
                    : "Set $0 to share free, or enter $1 to $500.",
                currency: "USD",
                defaultAmount: Math.round(offeredCents) / 100,
                min: 0,
                max: 500,
              },
            ]
          : []),
        {
          id: "actions",
          component: "ActionRow",
          align: "end",
          actions: !paidFlowsEnabled
            ? [
                {
                  label: "Share for free",
                  intent: "release_vault_blob_free",
                  variant: "primary",
                  semanticRole: "action",
                  density: "default",
                },
              ]
            : isAgreedPaid
              ? [
                  {
                    label: `Share for $${effectiveWholeUsd}`,
                    intent: "release_vault_blob_confirm",
                    variant: "primary",
                    semanticRole: "action",
                    density: "default",
                  },
                ]
              : [
                  {
                    label: "Share for free",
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

const ARRIVAL_HOISTED_INTENTS = new Set([
  "decline_open_ended_request",
  "check_fulfillment_with_one",
]);
const FULFILLMENT_HOISTED_INTENTS = new Set([
  "open_statement_upload",
  "mark_open_ended_not_found",
]);

function latestOwnerNegotiationNote(
  history: AnswerNegotiationTurn[] | undefined,
  actor: "owner" | "requester",
): string | null {
  if (!Array.isArray(history)) return null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    if (!turn || turn.actor !== actor || turn.action === "accepted") continue;
    const trimmed = typeof turn.note === "string" ? turn.note.trim() : "";
    if (trimmed) return trimmed;
  }
  return null;
}

function isOfferStatusBadge(id: string, component: A2uiComponent): boolean {
  if (component.component !== "StatusBadge") return false;
  if (id === "bounty_badge" || id.includes("bounty") || id.includes("offer_badge")) {
    return true;
  }
  if (typeof component.label === "string") {
    return /\b(offered|agreed|no fee)\b/i.test(component.label);
  }
  return false;
}

function isRedundantPrivateStatusBadge(id: string, component: A2uiComponent): boolean {
  if (component.component !== "StatusBadge") return false;
  if (id === "vault_badge") return true;
  if (typeof component.label === "string") {
    return /^private(?:\s+request)?$/i.test(component.label.trim());
  }
  return false;
}

function stripRedundantPrivateSubtitlePrefix(subtitle?: string): string | undefined {
  if (typeof subtitle !== "string") return subtitle;
  const cleaned = subtitle.replace(/^private request(?:\s*[.·:-]\s*|\s+)/i, "").trim();
  if (!cleaned) return undefined;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function partitionOwnerSurface(
  parsed: { id: string; surface: A2uiSurface } | null,
  mode: "arrival" | "fulfillment",
  fallbackQuestion?: string | null,
  options?: { hideSenderHeader?: boolean },
): {
  id: string;
  surface: A2uiSurface;
  declineLabel: string;
  checkLabel: string;
  attachLabel: string;
  notFoundLabel: string;
} | null {
  if (!parsed) return null;
  const hoistedIntents =
    mode === "arrival" ? ARRIVAL_HOISTED_INTENTS : FULFILLMENT_HOISTED_INTENTS;
  const hideSenderHeader = options?.hideSenderHeader === true;

  const nextComponents = new Map<string, A2uiComponent>();
  const removedIds = new Set<string>();
  let declineLabel = "Decline";
  let checkLabel = "Check with One";
  let attachLabel = "Attach file";
  let notFoundLabel = "Can't find it";

  for (const [id, node] of parsed.surface.components.entries()) {
    if (isOfferStatusBadge(id, node) || isRedundantPrivateStatusBadge(id, node)) {
      removedIds.add(id);
      continue;
    }
    if (hideSenderHeader && (node.component === "PersonBadge" || id === "requester")) {
      removedIds.add(id);
      continue;
    }
    if (node.component === "SurfaceCard") {
      const cleanedSubtitle =
        typeof node.subtitle === "string"
          ? stripRedundantPrivateSubtitlePrefix(node.subtitle)
          : node.subtitle;
      const nextTitle =
        hideSenderHeader &&
        typeof node.title === "string" &&
        REDUNDANT_SENDER_TITLE_RE.test(node.title.trim())
          ? undefined
          : node.title;
      const nextSubtitle =
        hideSenderHeader &&
        typeof cleanedSubtitle === "string" &&
        /inspect your files|reply directly/i.test(cleanedSubtitle)
          ? undefined
          : cleanedSubtitle;
      nextComponents.set(id, {
        ...node,
        title: nextTitle,
        subtitle: nextSubtitle,
      });
      continue;
    }
    if (node.component === "ActionRow") {
      const remaining: A2uiActionItem[] = [];
      for (const action of node.actions) {
        if (hoistedIntents.has(action.intent)) {
          if (action.intent === "decline_open_ended_request" && action.label) {
            declineLabel = action.label;
          } else if (action.intent === "check_fulfillment_with_one" && action.label) {
            checkLabel = action.label;
          } else if (action.intent === "open_statement_upload" && action.label) {
            attachLabel = action.label;
          } else if (action.intent === "mark_open_ended_not_found" && action.label) {
            notFoundLabel = action.label;
          }
        } else {
          remaining.push(action);
        }
      }
      if (remaining.length === 0) {
        removedIds.add(id);
      } else if (remaining.length !== node.actions.length) {
        nextComponents.set(id, { ...node, actions: remaining });
      } else {
        nextComponents.set(id, node);
      }
      continue;
    }
    if (node.component === "KeyValueList") {
      const filteredRows = node.rows.filter(
        (row) => row.label.trim().toLowerCase() !== "offer",
      );
      if (filteredRows.length === 0) {
        removedIds.add(id);
      } else if (filteredRows.length !== node.rows.length) {
        nextComponents.set(id, { ...node, rows: filteredRows });
      } else {
        nextComponents.set(id, node);
      }
      continue;
    }
    nextComponents.set(id, node);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, node] of Array.from(nextComponents.entries())) {
      if ("children" in node && Array.isArray(node.children)) {
        const filtered = node.children.filter((childId) => !removedIds.has(childId));
        if (filtered.length !== node.children.length) {
          changed = true;
          if (filtered.length === 0 && node.component === "SectionStack") {
            nextComponents.delete(id);
            removedIds.add(id);
          } else {
            nextComponents.set(id, { ...node, children: filtered } as A2uiComponent);
          }
        }
      }
    }
  }

  if (mode === "fulfillment" && fallbackQuestion?.trim()) {
    const hasQuestionKv = Array.from(nextComponents.values()).some(
      (item) =>
        item.component === "KeyValueList" &&
        item.rows.some((row) => row.label.trim().toLowerCase() === "asked for"),
    );
    const rootNode = nextComponents.get("root");
    if (!hasQuestionKv && rootNode && rootNode.component === "SurfaceCard") {
      const detailsId = "__asked_for_details";
      nextComponents.set(detailsId, {
        id: detailsId,
        component: "KeyValueList",
        rows: [{ label: "Asked for", value: fallbackQuestion.trim() }],
      });
      nextComponents.set("root", {
        ...rootNode,
        children: [detailsId, ...rootNode.children],
      });
    }
  }

  return {
    id: parsed.id,
    surface: {
      components: nextComponents,
      dataModel: parsed.surface.dataModel,
    },
    declineLabel,
    checkLabel,
    attachLabel,
    notFoundLabel,
  };
}

export function resolveReceiptEyebrow(
  record?: CompactActivityReceiptRecord | null,
): string {
  if (!record) return "Request";
  const status = String(record.status || "").toLowerCase();
  if (
    record.kind === "ask_cancelled" ||
    status === "declined" ||
    status === "not_found" ||
    status === "cancelled" ||
    status === "ask_cancelled"
  ) {
    return "Request";
  }
  if (record.kind === "ask_sent") {
    return "Request";
  }
  if (
    status === "revoked" ||
    status === "awaiting_payment" ||
    status === "approved" ||
    status === "answered" ||
    status === "settled" ||
    record.kind === "vault_blob_settled"
  ) {
    return "Share";
  }
  return "Request";
}

function isClosedHistoricalReceipt(
  record?: CompactActivityReceiptRecord | null,
): boolean {
  if (!record) return false;
  const status = String(record.status || "").toLowerCase();
  return (
    record.kind === "ask_cancelled" ||
    status === "declined" ||
    status === "not_found" ||
    status === "cancelled" ||
    status === "revoked" ||
    status === "ask_cancelled"
  );
}

function formatSlimReceiptSubject(title: string): string {
  const cleaned = title.trim();
  const patterns = [
    /^declined request from\s+/i,
    /^removed access for\s+/i,
    /^marked not found for\s+/i,
    /^request from\s+/i,
    /^draft for\s+(.+?)\s+cancelled$/i,
  ];
  for (const rx of patterns) {
    const m = cleaned.match(rx);
    if (m) {
      if (m[1]) return m[1].trim();
      const rest = cleaned.replace(rx, "").trim();
      if (rest) return rest;
    }
  }
  return cleaned;
}

function formatSlimReceiptOutcome(badge: string): string {
  return badge.replace(/\s*\(\$0\)\s*$/i, "").trim();
}

function CompactActivityReceipt({
  eyebrow,
  title,
  detail,
  badge,
  compactRecord,
  detailsSummary,
  actionLabel,
  onAction,
  grouped = false,
  fullWidth = false,
}: {
  eyebrow?: string;
  title: string;
  detail: string;
  badge: string;
  compactRecord?: CompactActivityReceiptRecord;
  detailsSummary?: string | null;
  actionLabel?: string;
  onAction?: () => void;
  grouped?: boolean;
  fullWidth?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const derivedEyebrow = resolveReceiptEyebrow(compactRecord);
  const resolvedEyebrow =
    !eyebrow || (eyebrow === "Shared" && derivedEyebrow === "Request")
      ? derivedEyebrow
      : eyebrow;
  const statusKey = String(compactRecord?.status || "").toLowerCase();
  const isSlimClosed = isClosedHistoricalReceipt(compactRecord) && !(actionLabel && onAction);
  const cardSurfaceClass = fullWidth
    ? ONE_DIALOG_FULFILLMENT_CARD_CLASSNAME
    : ONE_CHAT_MUSE_CARD_CLASSNAME;

  if (isSlimClosed) {
    const subject = formatSlimReceiptSubject(title);
    const outcome = formatSlimReceiptOutcome(badge);
    return (
      <div
        data-testid="compact-activity-receipt"
        data-receipt-variant="slim"
        data-compact-receipt={compactRecord ? JSON.stringify(compactRecord) : undefined}
        className={
          grouped
            ? "min-w-0"
            : `one-card-swap-enter ${cardSurfaceClass}`
        }
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className={`flex min-h-[40px] w-full items-center justify-between gap-3 px-4 py-2 text-left transition-colors [@media(hover:hover)]:hover:bg-foreground/[0.025] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)] ${
            grouped ? "" : "rounded-[inherit]"
          }`}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2.5">
            <span
              aria-hidden="true"
              className={
                statusKey === "revoked"
                  ? "size-1.5 shrink-0 rounded-full bg-amber-600/80 dark:bg-amber-400/80"
                  : "size-1.5 shrink-0 rounded-full bg-muted-foreground/45"
              }
            />
            <span className="min-w-0 break-words text-[13.5px] font-medium tracking-[-0.008em] text-foreground/90">
              {subject}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-2">
            <span className="text-[12px] font-medium text-muted-foreground">
              {outcome}
            </span>
            <ChevronDown
              aria-hidden="true"
              className={`size-3.5 shrink-0 text-muted-foreground/75 transition-transform duration-150 ease-out motion-reduce:transition-none ${
                expanded ? "rotate-180" : "rotate-0"
              }`}
            />
          </span>
        </button>
        <div
          aria-hidden={!expanded}
          className={`grid transition-[grid-template-rows,opacity] duration-150 ease-out motion-reduce:transition-none ${
            expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="overflow-hidden">
            <div className="space-y-1 border-t border-[color:var(--app-separator)]/35 px-4 py-2.5 text-[12px] leading-[1.45] text-muted-foreground">
              <p className="flex items-center gap-1.5 text-[12px] font-medium text-foreground/85">
                <span className="text-muted-foreground">{resolvedEyebrow}</span>
                <span aria-hidden="true" className="text-muted-foreground/50">·</span>
                <span>{title}</span>
              </p>
              <p>{detail}</p>
              {detailsSummary ? (
                <p
                  data-testid="open-ended-settled-details"
                  className="font-mono text-[11.5px] break-all text-muted-foreground/85"
                >
                  {detailsSummary} · End-to-end encrypted
                </p>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="compact-activity-receipt"
      data-compact-receipt={compactRecord ? JSON.stringify(compactRecord) : undefined}
      className={`one-card-swap-enter ${cardSurfaceClass}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3">
        <div className="min-w-[min(100%,11.5rem)] flex-1 space-y-0.5">
          <div className="flex items-center gap-2">
            <SectionLabel>{resolvedEyebrow}</SectionLabel>
            <Badge variant="secondary" className="rounded-full text-[11.5px]">
              {badge}
            </Badge>
          </div>
          <RowLabel>{title}</RowLabel>
          <RowDescription>{detail}</RowDescription>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {actionLabel && onAction ? (
            <Button
              type="button"
              size="compact"
              variant="outline"
              className="rounded-full"
              onClick={onAction}
            >
              {actionLabel}
            </Button>
          ) : null}
          {detailsSummary ? (
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={expanded ? "Hide receipt details" : "Show receipt details"}
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors [@media(hover:hover)]:hover:bg-foreground/[0.05] [@media(hover:hover)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
            >
              <ChevronDown
                aria-hidden="true"
                className={`size-3.5 transition-transform duration-150 ease-out motion-reduce:transition-none ${
                  expanded ? "rotate-180" : "rotate-0"
                }`}
              />
            </button>
          ) : null}
        </div>
      </div>
      {detailsSummary ? (
        <div
          aria-hidden={!expanded}
          className={`grid transition-[grid-template-rows,opacity] duration-150 ease-out motion-reduce:transition-none ${
            expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="overflow-hidden">
            <p
              data-testid="open-ended-settled-details"
              className="border-t border-[color:var(--app-separator)]/45 px-3.5 py-2 font-mono text-[11.5px] break-all text-muted-foreground/85"
            >
              {detailsSummary} · End-to-end encrypted
            </p>
          </div>
        </div>
      ) : null}
    </div>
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
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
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
            vaultKey,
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
    [experience, isVaultUnlocked, onRequestSent, submitting, userId, vaultKey, vaultOwnerToken],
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
        ? `$${(sentReceipt.offeredAmountCents / 100).toFixed(2)} offer`
        : "No upfront fee";
    const compactRecord = buildCompactActivityReceiptRecord({
      kind: "ask_sent",
      id: sentReceipt.requestId,
      status: "awaiting_owner",
      cents: sentReceipt.offeredAmountCents,
    });

    if (renderLiveRequest) {
      return (
        <div
          className={`one-card-swap-enter ${ONE_CHAT_MUSE_CARD_CLASSNAME}`}
          data-testid={`open-ended-sent-live-${sentReceipt.requestId}`}
          data-compact-receipt={JSON.stringify(compactRecord)}
        >
          <div className="flex items-center justify-between gap-3 border-b border-[color:var(--app-separator)]/50 px-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-[color:var(--app-accent)]"
              />
              <span className="break-words text-[13.5px] font-semibold tracking-[-0.01em] text-foreground">
                Sent to {experience.displayName}
              </span>
            </div>
            <button
              type="button"
              aria-expanded={liveExpanded}
              aria-label={liveExpanded ? "Collapse request details" : "Expand request details"}
              onClick={() => setLiveExpanded((prev) => !prev)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-[12px] font-medium tabular-nums text-muted-foreground transition-colors [@media(hover:hover)]:hover:bg-foreground/[0.04] [@media(hover:hover)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
            >
              <span>{liveExpanded ? "Live status" : offerLabel}</span>
              <ChevronDown
                aria-hidden="true"
                className={`size-3.5 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none ${
                  liveExpanded ? "rotate-180" : "rotate-0"
                }`}
              />
            </button>
          </div>
          <div
            aria-hidden={!liveExpanded}
            className={`grid transition-[grid-template-rows,opacity] duration-150 ease-out motion-reduce:transition-none ${
              liveExpanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
            }`}
          >
            <div className="overflow-hidden">
              <div
                className="min-w-0 px-4 py-3.5 [&_[data-slot=card]]:!border-0 [&_[data-slot=card]]:!shadow-none"
                data-testid="inline-requester-live-request-card"
              >
                {renderLiveRequest(sentReceipt.requestId)}
              </div>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div data-testid={`open-ended-sent-live-${sentReceipt.requestId}`}>
        <CompactActivityReceipt
          eyebrow={resolveReceiptEyebrow(compactRecord)}
          title={`Sent to ${experience.displayName}`}
          detail={`${offerLabel} · Waiting for ${experience.displayName} to review and reply.`}
          badge="Waiting"
          compactRecord={compactRecord}
          actionLabel="View request"
          onAction={() => {
            router.push(
              `/one/feed?answerPaymentRequestId=${encodeURIComponent(sentReceipt.requestId)}`,
            );
          }}
        />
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
  const fileName = request.vaultBlobRef?.fileName || "reply";
  const amountCents = request.agreedAmountCents ?? request.offeredAmountCents ?? 0;
  const integrityParts = [
    request.fileGrant?.mode === "live"
      ? `Live sync · Revision ${request.fileGrant.currentRevision}`
      : request.fileGrant?.mode === "snapshot"
        ? "Snapshot"
        : null,
    request.vaultBlobRef?.sha256 ? `SHA-256 prefix ${request.vaultBlobRef.sha256.slice(0, 16)}` : null,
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
      badge: "Not found",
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
          : "Shared",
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

type EngagedRequestStateSnapshot = {
  oneChecked?: boolean;
  stage: "fulfillment" | "release";
  fulfillmentSurfaceMsg: unknown;
  steeringPrompt: string;
  institution?: string;
};

const ENGAGED_REQUEST_STATE_CACHE = new Map<string, EngagedRequestStateSnapshot>();

export function OpenEndedOwnerFulfillmentCard({
  request,
  onEngaged,
  onCompleted,
  onLaunchBrowserPrompt,
  onAddMonthlyTaskPrompt,
  grouped = false,
  presentation = "chat",
  paymentsEnabled,
}: {
  request: PendingAnswerRequest;
  onEngaged?: (requestId: string) => void;
  onCompleted?: (requestId: string) => void;
  /** Return false when One could not take the message, so the card keeps offering the check. */
  onLaunchBrowserPrompt?: (prompt: string) => boolean | void;
  onAddMonthlyTaskPrompt?: (prompt: string) => void;
  grouped?: boolean;
  /** "dialog" fills the modal width cleanly and hides duplicate outer sender chrome. */
  presentation?: "chat" | "dialog";
  /** Explicit availability override for paid answer flows (`PKM_ANSWER_PAYMENTS_ENABLED`). */
  paymentsEnabled?: boolean;
}) {
  const { user, userId } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const vaultSessionRef = useRef({
    isVaultUnlocked,
    userId,
    vaultKey,
    vaultOwnerToken,
  });
  vaultSessionRef.current = { isVaultUnlocked, userId, vaultKey, vaultOwnerToken };
  const isDialog = presentation === "dialog";
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const initialSettled = useMemo(() => buildInitialSettledReceipt(request), [request]);
  const cachedEngagement = ENGAGED_REQUEST_STATE_CACHE.get(request.requestId);
  const [fetchedPaymentsEnabled, setFetchedPaymentsEnabled] = useState<boolean | null>(
    typeof paymentsEnabled === "boolean" ? paymentsEnabled : null,
  );
  useEffect(() => {
    if (typeof paymentsEnabled === "boolean") {
      setFetchedPaymentsEnabled(paymentsEnabled);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const token = await AuthService.getIdToken();
        if (!token || typeof AnswerRequestService.gates !== "function") return;
        const gates = await AnswerRequestService.gates(token);
        if (!cancelled) {
          setFetchedPaymentsEnabled(Boolean(gates.payments));
        }
      } catch {
        // Leave availability unknown when the gate cannot be queried.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [paymentsEnabled]);

  const [stage, setStage] = useState<"arrival" | "fulfillment" | "release" | "done">(
    initialSettled
      ? "done"
      : request.vaultBlobRef
        ? "release"
        : cachedEngagement?.stage === "release"
          ? "release"
          : cachedEngagement?.stage === "fulfillment" ||
              request.status === "awaiting_owner" ||
              request.status === "pending_resolution"
            ? "fulfillment"
            : "arrival",
  );
  const [fulfillmentSurfaceMsg, setFulfillmentSurfaceMsg] = useState<unknown>(
    () => cachedEngagement?.fulfillmentSurfaceMsg ?? null,
  );
  const [institution, setInstitution] = useState<string>(() =>
    normalizeInstitutionLabel(cachedEngagement?.institution ?? request.institutionName),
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
  const [steeringPrompt, setSteeringPrompt] = useState<string>(
    () => cachedEngagement?.steeringPrompt ?? request.steeringPrompt ?? "",
  );
  const [debouncedSteeringPrompt, setDebouncedSteeringPrompt] = useState<string>(
    () => cachedEngagement?.steeringPrompt ?? request.steeringPrompt ?? "",
  );
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSteeringPrompt(steeringPrompt);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [steeringPrompt]);
  const [negotiationState, setNegotiationState] = useState<AnswerNegotiationState>(
    request.negotiationState ?? (request.offeredAmountCents && request.offeredAmountCents > 0 ? "proposed" : "none"),
  );
  const [currentOfferCents, setCurrentOfferCents] = useState<number>(
    request.agreedAmountCents ?? request.offeredAmountCents ?? 0,
  );
  const [negotiationRound, setNegotiationRound] = useState<number>(request.negotiationRound ?? 0);
  const [negotiationHistory, setNegotiationHistory] = useState<AnswerNegotiationTurn[]>(
    () => request.negotiationHistory ?? [],
  );
  const [activeComposerMode, setActiveComposerMode] = useState<"none" | "counter" | "reply">("none");
  const showCounterForm = activeComposerMode === "counter";
  const showNoteComposer = activeComposerMode === "reply";
  const [counterDollars, setCounterDollars] = useState<string>(() =>
    String(Math.round((request.offeredAmountCents ?? 0) / 100)),
  );
  const [counterNote, setCounterNote] = useState("");
  const [replyNote, setReplyNote] = useState("");
  const [rememberReplyInMemory, setRememberReplyInMemory] = useState(true);
  const [replyPriceDollars, setReplyPriceDollars] = useState<string>(() =>
    String(Math.round((request.agreedAmountCents ?? request.offeredAmountCents ?? 0) / 100)),
  );
  const [vaultInspection, setVaultInspection] = useState<LocalVaultStatementInspection>({
    status: "vault_locked",
    candidates: [],
    suggestBrowser: shouldSuggestBrowserForRequest(request.question, request.steeringPrompt),
  });
  const [browserFetchLaunched, setBrowserFetchLaunched] = useState(false);
  const [oneChecked, setOneChecked] = useState(() => cachedEngagement?.oneChecked === true);
  const [settledReceipt, setSettledReceipt] = useState<SettledReceiptState | null>(
    () => buildInitialSettledReceipt(request),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingIntent, setPendingIntent] = useState<string | null>(null);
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
      if (
        (nextNeg === "accepted" || nextNeg === "countered_by_owner") &&
        activeComposerMode === "counter"
      ) {
        setActiveComposerMode("none");
      }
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
    if (Array.isArray(request.negotiationHistory) && request.negotiationHistory.length > 0) {
      setNegotiationHistory(request.negotiationHistory);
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
        ENGAGED_REQUEST_STATE_CACHE.delete(request.requestId);
        setSettledReceipt(next);
        setStage("done");
        setConfirmReceiptRevoke(false);
      }
      return;
    }
    if (request.vaultBlobRef && (stage === "arrival" || stage === "fulfillment")) {
      setStagedBlob(request.vaultBlobRef);
      setStage("release");
    } else if (
      stage === "arrival" &&
      (request.status === "awaiting_owner" ||
        request.status === "pending_resolution" ||
        ENGAGED_REQUEST_STATE_CACHE.has(request.requestId))
    ) {
      const cached = ENGAGED_REQUEST_STATE_CACHE.get(request.requestId);
      if (cached?.fulfillmentSurfaceMsg && !fulfillmentSurfaceMsg) {
        setFulfillmentSurfaceMsg(cached.fulfillmentSurfaceMsg);
      }
      setStage("fulfillment");
    }
  }, [
    activeComposerMode,
    currentOfferCents,
    fulfillmentSurfaceMsg,
    negotiationRound,
    negotiationState,
    recipientKey,
    request,
    settledReceipt?.compactRecord.status,
    showCounterForm,
    showNoteComposer,
    stage,
  ]);

  useEffect(() => {
    if (!localPreviewUrl) return;
    return () => {
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        URL.revokeObjectURL(localPreviewUrl);
      }
    };
  }, [localPreviewUrl]);

  const inspectionSeqRef = useRef(0);
  const refreshLocalVaultInspection = useCallback(
    async (overrideInstitution?: string, overrideSteering?: string) => {
      const seq = ++inspectionSeqRef.current;
      const result = await inspectLocalVaultStatements({
        userId,
        vaultKey,
        vaultOwnerToken,
        institution: overrideInstitution ?? institution,
        question: request.question,
        steeringPrompt: overrideSteering ?? debouncedSteeringPrompt,
      });
      if (seq === inspectionSeqRef.current) {
        setVaultInspection(result);
      }
      return result;
    },
    [debouncedSteeringPrompt, institution, request.question, userId, vaultKey, vaultOwnerToken],
  );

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

  const paidFlowsOff = fetchedPaymentsEnabled === false;
  const paidFlowsEnabled =
    fetchedPaymentsEnabled === true ||
    (fetchedPaymentsEnabled === null &&
      (currentOfferCents > 0 || negotiationState !== "none"));
  const directReplyInline = isDialog && !paidFlowsEnabled;

  const arrivalParsed = useMemo(
    () =>
      parseA2uiCreateMessage(request.arrivalSurface) ??
      buildFallbackArrivalSurface(request),
    [request],
  );
  const arrivalPartitioned = useMemo(
    () =>
      partitionOwnerSurface(arrivalParsed, "arrival", undefined, {
        hideSenderHeader: isDialog,
      }),
    [arrivalParsed, isDialog],
  );
  const fulfillmentParsed = useMemo(
    () =>
      parseA2uiCreateMessage(fulfillmentSurfaceMsg) ??
      buildFallbackFulfillmentSurface(request),
    [fulfillmentSurfaceMsg, request],
  );
  const fulfillmentPartitioned = useMemo(
    () =>
      partitionOwnerSurface(fulfillmentParsed, "fulfillment", request.question, {
        hideSenderHeader: isDialog,
      }),
    [fulfillmentParsed, isDialog, request.question],
  );
  const releaseParsed = useMemo(
    () =>
      stagedBlob
        ? buildClientReleaseSurface(request, stagedBlob, {
            hideSenderHeader: isDialog,
            paidFlowsEnabled,
          })
        : null,
    [isDialog, paidFlowsEnabled, request, stagedBlob],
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

  const launchOneCheck = useCallback(
    (direction: string) => {
      if (!onLaunchBrowserPrompt) return;
      const senderLabel = request.requesterDisplayName?.trim() || "my connection";
      const useBrowser = EXPLICIT_URL_PATTERN.test(direction);
      const prompt = useBrowser
        ? buildOpenEndedBrowserPrompt(senderLabel, request.question, direction)
        : buildOpenEndedOnePrompt(senderLabel, request.question, direction);
      if (onLaunchBrowserPrompt(prompt) === false) return;
      if (useBrowser) setBrowserFetchLaunched(true);
      setOneChecked(true);
      const cached = ENGAGED_REQUEST_STATE_CACHE.get(request.requestId);
      if (cached) {
        ENGAGED_REQUEST_STATE_CACHE.set(request.requestId, { ...cached, oneChecked: true });
      }
    },
    [onLaunchBrowserPrompt, request.question, request.requestId, request.requesterDisplayName],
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
        setPendingIntent("check_fulfillment_with_one");
        try {
          const direction = steeringPrompt.trim();
          let nextInstitution = institution;
          let nextFulfillmentSurface = fulfillmentSurfaceMsg;
          if (request.status === "awaiting_owner_engagement") {
            const token = await AuthService.getIdToken();
            if (!token) throw new Error("Sign in to continue.");
            const engaged = await AnswerRequestService.engage(token, request.requestId, {
              requesterName: request.requesterDisplayName,
              ...(direction ? { steeringPrompt: direction } : {}),
            });
            if (engaged.institutionName) {
              nextInstitution = normalizeInstitutionLabel(engaged.institutionName);
              setInstitution(nextInstitution);
            }
            if (engaged.recipientKey) {
              setRecipientKey(engaged.recipientKey);
            }
            nextFulfillmentSurface = engaged.fulfillmentSurface ?? null;
            setFulfillmentSurfaceMsg(nextFulfillmentSurface);
          }
          ENGAGED_REQUEST_STATE_CACHE.set(request.requestId, {
            stage: "fulfillment",
            fulfillmentSurfaceMsg: nextFulfillmentSurface,
            steeringPrompt,
            institution: nextInstitution,
          });
          setStage((current) => (current === "arrival" ? "fulfillment" : current));
          onEngaged?.(request.requestId);
          // One tap always starts One. The file list on this card refreshes on
          // its own and never decides whether the promised check happens.
          launchOneCheck(direction);
          void refreshLocalVaultInspection(nextInstitution, direction).catch(() => undefined);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not start fulfillment review.");
        } finally {
          setBusy(false);
          setPendingIntent(null);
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
            badge: "Not found",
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
            // Only the exact file on review may be sealed, never a stand-in.
            const matchingCandidate = (
              vaultInspection.savedFiles ?? vaultInspection.candidates
            ).find((item) => item.sha256 === stagedBlob.sha256);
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

          const usdVal = paidFlowsEnabled
            ? Number(payload.fieldValues.releasePriceUsd ?? 0)
            : 0;
          const releasePriceCents =
            intent === "release_vault_blob_free" || !paidFlowsEnabled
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
            blobRef.sha256 ? `SHA-256 prefix ${blobRef.sha256.slice(0, 16)}` : null,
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
                  : "Shared"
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
      fulfillmentSurfaceMsg,
      institution,
      isVaultUnlocked,
      onCompleted,
      onEngaged,
      launchOneCheck,
      onLaunchBrowserPrompt,
      paidFlowsEnabled,
      recipientKey,
      refreshLocalVaultInspection,
      request,
      shareMode,
      stagedBlob,
      steeringPrompt,
      user,
      userId,
      vaultInspection.candidates,
      vaultInspection.savedFiles,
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
      <div
        className={grouped ? "min-w-0" : "space-y-2"}
        data-testid={`open-ended-settled-${request.requestId}`}
      >
        <CompactActivityReceipt
          eyebrow={resolveReceiptEyebrow(settledReceipt.compactRecord)}
          title={settledReceipt.title}
          detail={settledReceipt.detail}
          badge={settledReceipt.badge}
          compactRecord={settledReceipt.compactRecord}
          detailsSummary={settledReceipt.detailsSummary}
          grouped={grouped}
          fullWidth={isDialog}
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
                {busy ? "Revoking" : "Revoke & dispose"}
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
      : stage === "fulfillment" && fulfillmentPartitioned
        ? fulfillmentPartitioned
        : arrivalPartitioned;

  if (!activeSurface) return null;

  const requesterName = request.requesterDisplayName?.trim() || "requester";
  const effectiveHistory =
    negotiationHistory.length > 0 ? negotiationHistory : request.negotiationHistory;
  const latestOwnerNote = latestOwnerNegotiationNote(effectiveHistory, "owner");
  const latestRequesterNote = latestOwnerNegotiationNote(effectiveHistory, "requester");
  const canNegotiate =
    paidFlowsEnabled &&
    negotiationState !== "accepted" &&
    negotiationState !== "countered_by_owner";
  const showOfferStatusRow =
    stage !== "release" &&
    paidFlowsEnabled &&
    (currentOfferCents > 0 ||
      negotiationState !== "none" ||
      Boolean(request.linkedBrowserTaskId));
  const showVaultStatusRow =
    vaultInspection.status !== "vault_locked" &&
    stage !== "release" &&
    (!isDialog || visibleCandidates.length > 0);

  return (
    <div
      className={`one-card-swap-enter ${
        isDialog ? ONE_DIALOG_FULFILLMENT_CARD_CLASSNAME : ONE_CHAT_MUSE_CARD_CLASSNAME
      }`}
      data-presentation={presentation}
      data-testid={`open-ended-owner-card-${request.requestId}`}
    >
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
      {/* 1. Header & Request */}
      <div className="[&_[data-slot=card-content]]:!pb-3.5 [&_[data-slot=card]]:!max-w-none [&_[data-slot=card]]:!rounded-none [&_[data-slot=card]]:!border-0 [&_[data-slot=card]]:!bg-transparent [&_[data-slot=card]]:!shadow-none">
        <A2uiSurfaceView
          key={activeSurface.id}
          surfaceId={activeSurface.id}
          surface={activeSurface.surface}
          onSurfaceAction={handleSurfaceAction}
        />
      </div>
      {/* 2. Offer & Status row (single source of truth; hidden when free or paid flows are off) */}
      {showOfferStatusRow ? (
        <div
          className="border-t border-[color:var(--app-separator)]/55 px-4 py-3.5"
          data-testid="owner-offer-status-row"
        >
          {negotiationState === "accepted" ? (
            <div
              className="flex items-start justify-between gap-3"
              data-testid="owner-offer-accepted-banner"
            >
              <div className="min-w-0">
                  <p className="text-[14px] font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                  {currentOfferCents > 0
                    ? `$${(currentOfferCents / 100).toFixed(2)} · Ready to share`
                    : "Ready to share"}
                </p>
                {currentOfferCents > 0 ? (
                  <p className="mt-0.5 text-[12px] tabular-nums text-muted-foreground">
                    {Math.round(currentOfferCents).toLocaleString()} hussh Coins
                    {negotiationRound > 1 ? ` · Round ${negotiationRound}` : ""}
                  </p>
                ) : null}
              </div>
              <Badge
                variant="outline"
                className="shrink-0 rounded-full border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11.5px] font-semibold text-emerald-700 dark:text-emerald-400"
              >
                Agreed
              </Badge>
            </div>
          ) : negotiationState === "countered_by_owner" ? (
            <div className="space-y-2" data-testid="owner-counter-sent-banner">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="whitespace-nowrap text-[14px] font-semibold tabular-nums text-foreground">
                    Counter · ${(currentOfferCents / 100).toFixed(2)}
                  </p>
                  <p className="mt-0.5 text-[12px] tabular-nums text-muted-foreground">
                    {currentOfferCents > 0
                      ? `${Math.round(currentOfferCents).toLocaleString()} hussh Coins`
                      : "Free"}
                    {negotiationRound > 1 ? ` · Round ${negotiationRound}` : ""}
                  </p>
                </div>
                <Badge
                  variant="secondary"
                  className="max-w-[160px] shrink-0 break-words rounded-full px-2.5 py-0.5 text-[11.5px]"
                >
                  Waiting
                </Badge>
              </div>
              {latestOwnerNote ? (
                <p
                  data-testid="owner-counter-sent-note"
                  className="rounded-[12px] bg-foreground/[0.035] px-3 py-2 text-[12.5px] leading-[1.45] text-muted-foreground dark:bg-white/[0.045]"
                >
                  &ldquo;{latestOwnerNote}&rdquo;
                </p>
              ) : null}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[14px] font-semibold tabular-nums text-foreground">
                    {currentOfferCents > 0
                      ? negotiationState === "countered_by_requester"
                        ? `Counter offer · $${(currentOfferCents / 100).toFixed(2)}`
                        : `$${(currentOfferCents / 100).toFixed(2)} offered`
                      : "Free reply"}
                  </p>
                  {currentOfferCents > 0 ? (
                    <p className="mt-0.5 text-[12px] tabular-nums text-muted-foreground">
                      {Math.round(currentOfferCents).toLocaleString()} hussh Coins
                      {negotiationRound > 1 ? ` · Round ${negotiationRound}` : ""}
                    </p>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {negotiationState === "countered_by_requester" ? (
                    <Badge
                      variant="secondary"
                      className="rounded-full px-2.5 py-0.5 text-[11.5px]"
                    >
                      From {requesterName}
                    </Badge>
                  ) : null}
                  {request.linkedBrowserTaskId ? (
                    <Badge variant="outline" className="rounded-full text-[11.5px]">
                      Browser linked
                    </Badge>
                  ) : null}
                </div>
              </div>
              {negotiationState === "countered_by_requester" && latestRequesterNote ? (
                <p
                  data-testid="owner-counter-offer-note"
                  className="rounded-[12px] bg-foreground/[0.035] px-3 py-2 text-[12.5px] leading-[1.45] text-foreground/90 dark:bg-white/[0.045]"
                >
                  &ldquo;{latestRequesterNote}&rdquo;
                </p>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
      {/* 3. Local Private Files row (dashed subtle divider) */}
      {showVaultStatusRow ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2.5 border-t border-dashed border-[color:var(--app-separator)]/70 px-4 py-3.5"
          data-testid="zero-token-vault-status-row"
        >
          <span className="inline-flex items-center gap-2 text-[12px] font-semibold text-muted-foreground">
            <span
              aria-hidden="true"
              className={
                vaultInspection.status === "ready_in_vault"
                  ? "size-1.5 rounded-full bg-emerald-600 dark:bg-emerald-400"
                  : "size-1.5 rounded-full bg-muted-foreground/50"
              }
            />
            {vaultBadgeLabel}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {visibleCandidates.map((candidate, index) => (
              <Button
                key={`${candidate.origin}:${candidate.id}:${candidate.sha256}`}
                type="button"
                size="compact"
                variant="secondary"
                disabled={busy}
                className="min-h-9 max-w-full overflow-hidden rounded-full px-3.5 text-[12.5px] font-semibold text-left leading-[1.2] [@media(pointer:coarse)]:min-h-10"
                data-testid={
                  index === 0
                    ? "attach-saved-vault-pdf-btn"
                    : `attach-saved-vault-file-${index}`
                }
                onClick={() => void handleAttachSavedCandidate(candidate)}
              >
                <span className="block break-words">Use saved file ({candidate.fileName})</span>
              </Button>
            ))}
            {!isDialog && (browserFetchLaunched || visibleCandidates.length === 0) ? (
              <Button
                type="button"
                size="compact"
                variant="ghost"
                disabled={busy}
                className="min-h-9 rounded-full px-3 text-[12.5px] font-semibold"
                onClick={() => void refreshLocalVaultInspection()}
              >
                Check Private Files
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {/* 4. Direct reply / negotiation actions, 5. Optional direction input, 6. Commitment footer */}
      {stage !== "release" ? (
        <div
          className="space-y-3.5 border-t border-[color:var(--app-separator)]/55 px-4 py-4"
          data-testid="open-ended-owner-controls"
        >
          {directReplyInline ? null : canNegotiate && currentOfferCents > 0 ? (
            <div className="space-y-2">
              <div className="grid w-full grid-cols-2 gap-2" data-symmetric-pair="true">
                <Button
                  type="button"
                  size="standard"
                  variant="secondary"
                  aria-pressed={showCounterForm}
                  aria-expanded={showCounterForm}
                  data-state={showCounterForm ? "open" : "closed"}
                  className={
                    showCounterForm
                      ? "min-h-9 w-full rounded-full bg-[color:var(--app-accent-tint)] px-4 text-[13px] font-semibold text-[color:var(--app-accent-deep)] ring-1 ring-[color:var(--app-accent)] [@media(pointer:coarse)]:min-h-10 dark:text-[color:var(--app-accent-bright)]"
                      : "min-h-9 w-full rounded-full px-4 text-[13px] font-semibold [@media(pointer:coarse)]:min-h-10"
                  }
                  disabled={busy}
                  data-testid="owner-toggle-counter-btn"
                  onClick={() =>
                    setActiveComposerMode((mode) => (mode === "counter" ? "none" : "counter"))
                  }
                >
                  Counter offer
                </Button>
                <Button
                  type="button"
                  size="standard"
                  variant="outline"
                  className="min-h-9 w-full rounded-full border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] px-4 text-[13px] font-semibold text-[color:var(--app-accent-deep)] [@media(hover:hover)]:hover:bg-[color:var(--app-accent-surface)] [@media(pointer:coarse)]:min-h-10 dark:text-[color:var(--app-accent-bright)]"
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
                      setNegotiationRound(res.negotiationRound);
                      if (Array.isArray(res.negotiationHistory) && res.negotiationHistory.length > 0) {
                        setNegotiationHistory(res.negotiationHistory);
                      }
                      setReplyPriceDollars(String(Math.round(res.agreedAmountCents / 100)));
                      if (activeComposerMode === "counter") {
                        setActiveComposerMode("none");
                      }
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Could not accept offer.");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Accept offer
                </Button>
              </div>
              <div className="flex items-center justify-center">
                <Button
                  type="button"
                  size="compact"
                  variant="plain"
                  aria-pressed={showNoteComposer}
                  aria-expanded={showNoteComposer}
                  data-state={showNoteComposer ? "open" : "closed"}
                  className={
                    showNoteComposer
                      ? "min-h-8 rounded-full bg-[color:var(--app-accent-tint)] px-3 text-[12.5px] font-semibold text-[color:var(--app-accent-deep)] ring-1 ring-[color:var(--app-accent)] dark:text-[color:var(--app-accent-bright)]"
                      : "min-h-8 rounded-full px-3 text-[12.5px] font-medium text-muted-foreground hover:text-foreground"
                  }
                  disabled={busy}
                  data-testid="owner-toggle-reply-note-btn"
                  onClick={() =>
                    setActiveComposerMode((mode) => (mode === "reply" ? "none" : "reply"))
                  }
                >
                  Write reply
                </Button>
              </div>
            </div>
          ) : canNegotiate ? (
            <div className="grid w-full grid-cols-2 gap-2" data-symmetric-pair="true">
              <Button
                type="button"
                size="standard"
                variant="secondary"
                aria-pressed={showCounterForm}
                aria-expanded={showCounterForm}
                data-state={showCounterForm ? "open" : "closed"}
                className={
                  showCounterForm
                    ? "min-h-9 w-full rounded-full bg-[color:var(--app-accent-tint)] px-4 text-[13px] font-semibold text-[color:var(--app-accent-deep)] ring-1 ring-[color:var(--app-accent)] [@media(pointer:coarse)]:min-h-10 dark:text-[color:var(--app-accent-bright)]"
                    : "min-h-9 w-full rounded-full px-4 text-[13px] font-semibold [@media(pointer:coarse)]:min-h-10"
                }
                disabled={busy}
                data-testid="owner-toggle-counter-btn"
                onClick={() =>
                  setActiveComposerMode((mode) => (mode === "counter" ? "none" : "counter"))
                }
              >
                Counter offer
              </Button>
              <Button
                type="button"
                size="standard"
                variant="outline"
                aria-pressed={showNoteComposer}
                aria-expanded={showNoteComposer}
                data-state={showNoteComposer ? "open" : "closed"}
                className={
                  showNoteComposer
                    ? "min-h-9 w-full rounded-full border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)] px-4 text-[13px] font-semibold text-[color:var(--app-accent-deep)] [@media(pointer:coarse)]:min-h-10 dark:text-[color:var(--app-accent-bright)]"
                    : "min-h-9 w-full rounded-full px-4 text-[13px] font-medium text-foreground [@media(pointer:coarse)]:min-h-10"
                }
                disabled={busy}
                data-testid="owner-toggle-reply-note-btn"
                onClick={() =>
                  setActiveComposerMode((mode) => (mode === "reply" ? "none" : "reply"))
                }
              >
                Write reply
              </Button>
            </div>
          ) : (
            <div className="flex items-center">
              <Button
                type="button"
                size="compact"
                variant="plain"
                aria-pressed={showNoteComposer}
                aria-expanded={showNoteComposer}
                data-state={showNoteComposer ? "open" : "closed"}
                className={
                  showNoteComposer
                    ? "min-h-8 rounded-full bg-[color:var(--app-accent-tint)] px-3 text-[12.5px] font-semibold text-[color:var(--app-accent-deep)] ring-1 ring-[color:var(--app-accent)] dark:text-[color:var(--app-accent-bright)]"
                    : "min-h-8 rounded-full px-3 text-[12.5px] font-medium text-muted-foreground hover:text-foreground"
                }
                disabled={busy}
                data-testid="owner-toggle-reply-note-btn"
                onClick={() =>
                  setActiveComposerMode((mode) => (mode === "reply" ? "none" : "reply"))
                }
              >
                Write reply
              </Button>
            </div>
          )}

          {canNegotiate && showCounterForm ? (
            <div
              className="one-card-swap-enter space-y-3 rounded-[14px] bg-foreground/[0.03] p-3.5 dark:bg-white/[0.045]"
              data-testid="owner-counter-offer-form"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12.5px] font-semibold text-foreground">
                  Set your asking price
                </span>
                <span className="text-[12px] tabular-nums text-muted-foreground">
                  {(
                    Math.max(0, Math.min(500, Math.round(Number(counterDollars) || 0))) * 100
                  ).toLocaleString()}{" "}
                  hussh Coins
                </span>
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {[8, 10, 12, 20].map((preset) => {
                  const active = Math.round(Number(counterDollars) || 0) === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      disabled={busy}
                      onClick={() => setCounterDollars(String(preset))}
                      className={
                        active
                          ? "h-8 rounded-full bg-[color:var(--app-accent-tint)] text-[12.5px] font-semibold tabular-nums text-[color:var(--app-accent-deep)] ring-1 ring-[color:var(--app-accent)] dark:text-[color:var(--app-accent-bright)]"
                          : "h-8 rounded-full bg-background/80 text-[12.5px] font-semibold tabular-nums text-foreground transition-colors [@media(hover:hover)]:hover:bg-background"
                      }
                    >
                      ${preset}
                    </button>
                  );
                })}
              </div>
              <div className="space-y-2">
                <div className="relative">
                  <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[14px] font-semibold text-muted-foreground">
                    $
                  </span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={500}
                    step={1}
                    value={counterDollars}
                    onChange={(event) => setCounterDollars(event.target.value)}
                    disabled={busy}
                    aria-label="Counter price in USD"
                    className="h-10 w-full rounded-full border border-[color:var(--app-card-border-standard)] bg-background pl-7 pr-12 text-[16px] font-semibold tabular-nums text-foreground focus:outline-none focus:ring-1 focus:ring-ring sm:text-[13px]"
                  />
                  <span className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-[11.5px] font-medium tracking-wide text-muted-foreground">
                    USD
                  </span>
                </div>
                <input
                  type="text"
                  value={counterNote}
                  onChange={(event) => setCounterNote(event.target.value)}
                  disabled={busy}
                  maxLength={280}
                  placeholder="Optional note"
                  className="h-10 w-full rounded-full border border-[color:var(--app-card-border-standard)] bg-background px-3.5 text-[16px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring sm:text-[13px]"
                />
              </div>
              <div className="space-y-1.5">
                <Button
                  type="button"
                  size="standard"
                  variant="default"
                  className="min-h-10 w-full rounded-full px-5 text-[13.5px] font-semibold tabular-nums"
                  disabled={busy}
                  onClick={async () => {
                    const parsed = Math.round(Number(counterDollars));
                    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 500) {
                      setError("Enter $0 or a whole dollar amount up to $500.");
                      return;
                    }
                    const trimmedNote = counterNote.trim();
                    setBusy(true);
                    setError(null);
                    try {
                      const token = await AuthService.getIdToken();
                      if (!token) throw new Error("Sign in to send a counter-offer.");
                      const res = await AnswerRequestService.counterOffer(
                        token,
                        request.requestId,
                        {
                          amountCents: parsed * 100,
                          ...(trimmedNote ? { note: trimmedNote } : {}),
                        },
                      );
                      prevNegotiationStateRef.current = res.negotiationState;
                      setNegotiationState(res.negotiationState);
                      setNegotiationRound(res.negotiationRound);
                      setCurrentOfferCents(res.offeredAmountCents);
                      if (
                        Array.isArray(res.negotiationHistory) &&
                        res.negotiationHistory.length > 0
                      ) {
                        setNegotiationHistory(res.negotiationHistory);
                      } else if (trimmedNote) {
                        setNegotiationHistory((prev) => [
                          ...prev,
                          {
                            round: res.negotiationRound,
                            actor: "owner",
                            amountCents: res.offeredAmountCents,
                            note: trimmedNote,
                            at: new Date().toISOString(),
                          },
                        ]);
                      }
                      setReplyPriceDollars(String(parsed));
                      setActiveComposerMode("none");
                      setCounterNote("");
                    } catch (err) {
                      setError(
                        err instanceof Error ? err.message : "Could not send counter-offer.",
                      );
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Ask for ${Math.max(0, Math.min(500, Math.round(Number(counterDollars) || 0)))}
                </Button>
                <p className="text-center text-[11.5px] text-muted-foreground">
                  Paid to you only after they unlock the file.
                </p>
              </div>
            </div>
          ) : null}

          {directReplyInline || showNoteComposer ? (
            <div
              className="one-card-swap-enter space-y-2.5 rounded-[14px] bg-foreground/[0.03] p-3.5 dark:bg-white/[0.045]"
              data-testid="owner-unified-reply-composer"
            >
              <textarea
                rows={3}
                value={replyNote}
                onChange={(event) => setReplyNote(event.target.value)}
                disabled={busy}
                maxLength={8000}
                placeholder="Write a reply"
                className="w-full rounded-xl border border-border/60 bg-background p-2.5 text-[16px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring sm:text-[13px]"
              />
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-3">
                  <label
                    className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
                    data-testid="owner-remember-reply-toggle-row"
                  >
                    <Switch
                      size="sm"
                      checked={rememberReplyInMemory}
                      disabled={busy || !isVaultUnlocked}
                      onCheckedChange={setRememberReplyInMemory}
                      aria-label="Also remember this"
                      data-testid="owner-remember-reply-switch"
                    />
                    <span className="font-medium text-foreground/85">
                      Also remember this
                    </span>
                  </label>
                  {directReplyInline ? (
                    <Button
                      type="button"
                      size="compact"
                      variant="ghost"
                      className="h-8 rounded-full px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                      disabled={busy}
                      onClick={() =>
                        void handleSurfaceAction(activeSurface.id, "open_statement_upload", {
                          fieldValues: {},
                        })
                      }
                    >
                      {fulfillmentPartitioned?.attachLabel ?? "Attach file"}
                    </Button>
                  ) : null}
                  {paidFlowsEnabled ? (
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
                        className="h-9 w-20 rounded-full border border-border/60 bg-background px-3 text-[16px] tabular-nums text-foreground sm:h-8 sm:text-[13px]"
                      />
                    </label>
                  ) : null}
                </div>
                <Button
                  type="button"
                  size="compact"
                  variant="default"
                  className="h-9 rounded-full px-4"
                  disabled={busy || !replyNote.trim()}
                  data-testid="owner-send-unified-reply-btn"
                  onClick={async () => {
                    if (!recipientKey?.keyId || !recipientKey?.publicKeyJwk) {
                      setError("Waiting for the requester to finish setup before sharing.");
                      return;
                    }
                    const usd = paidFlowsEnabled
                      ? Math.round(Number(replyPriceDollars) || 0)
                      : 0;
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
                      let rememberedInWiki = false;
                      if (
                        rememberReplyInMemory &&
                        isVaultUnlocked &&
                        userId &&
                        vaultKey &&
                        vaultOwnerToken
                      ) {
                        const memoryOutcome = await rememberManualAnswerInPersonalWiki({
                          userId,
                          vaultKey,
                          vaultOwnerToken,
                          requestId: request.requestId,
                          question: request.question,
                          answer: replyNote,
                        });
                        if (memoryOutcome.saved) {
                          rememberedInWiki = true;
                          showMemorySaved({
                            getSession: () => {
                              const live = vaultSessionRef.current;
                              return live.isVaultUnlocked &&
                                live.userId &&
                                live.vaultKey &&
                                live.vaultOwnerToken
                                ? {
                                    userId: live.userId,
                                    vaultKey: live.vaultKey,
                                    vaultOwnerToken: live.vaultOwnerToken,
                                  }
                                : null;
                            },
                            previousMarkdown: memoryOutcome.previousMarkdown,
                            markdown: memoryOutcome.markdown,
                          });
                        } else if (memoryOutcome.reason === "secret_refused") {
                          toast.info("Reply sent. Credentials are not saved to memory.");
                        }
                      }
                      setSettledReceipt({
                        title:
                          released.amountCents === 0
                            ? `Shared reply with ${request.requesterDisplayName || "connection"}`
                            : `Ready for ${request.requesterDisplayName || "connection"} · ${formatHusshCoinAmount(released.amountCents)}`,
                        detail:
                          released.amountCents === 0
                            ? rememberedInWiki
                              ? "Delivered privately · Saved to your memory."
                              : "Delivered privately."
                            : "Unlocks automatically on payment.",
                        badge:
                          released.amountCents === 0
                            ? released.fileGrant?.mode === "live"
                              ? "Live sync"
                              : "Shared"
                            : "Payment ready",
                        compactRecord: buildCompactActivityReceiptRecord({
                          kind: "vault_blob_settled",
                          id: released.requestId,
                          status: released.status,
                          cents: released.amountCents,
                          sha12: vaultBlobRef.sha256.slice(0, 12),
                        }),
                        detailsSummary: vaultBlobRef.sha256
                          ? `SHA-256 prefix ${vaultBlobRef.sha256.slice(0, 16)}`
                          : null,
                      });
                      setStage("done");
                      onCompleted?.(request.requestId);
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Could not send reply.");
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

          {paidFlowsOff ? (
            <div
              className="flex items-center justify-between gap-2 px-0.5 text-xs text-muted-foreground"
              data-testid="owner-paid-coming-soon"
            >
              <span>Paid answers</span>
              <Badge variant="secondary" className="rounded-full text-[11px]">
                Coming soon
              </Badge>
            </div>
          ) : null}

          {stage === "fulfillment" &&
          vaultInspection.status === "not_in_vault" &&
          vaultInspection.suggestBrowser &&
          onLaunchBrowserPrompt ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] bg-foreground/[0.025] px-3 py-2.5 text-xs dark:bg-white/[0.03]"
              data-testid="open-ended-not-found-panel"
            >
              <span className="text-muted-foreground">
                One can look it up in Browser.
              </span>
              <Button
                type="button"
                size="compact"
                variant="outline"
                className="h-8 rounded-full"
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
            </div>
          ) : null}

          {/* 5. Optional direction input directly above commitment footer (chat mode; tucked in Details for dialog) */}
          {!directReplyInline ? (
            <div className="pt-0.5">
              <input
                type="text"
                value={steeringPrompt}
                onChange={(event) => setSteeringPrompt(event.target.value)}
                disabled={busy}
                maxLength={1000}
                aria-label="Tell One where to look (optional)"
                placeholder="Tell One where to look (optional)"
                data-testid="owner-check-direction-input"
                className="h-10 w-full rounded-full border border-foreground/[0.1] bg-background/80 px-4 text-[16px] text-foreground placeholder:text-muted-foreground focus:border-[color:var(--app-accent)]/60 focus:outline-none dark:border-white/[0.12] dark:bg-background/40 sm:text-[13px]"
              />
            </div>
          ) : null}

          {/* 6. Single symmetric 50/50 commitment footer */}
          {stage === "arrival" ? (
            <div
              className="grid w-full grid-cols-2 gap-2.5"
              data-symmetric-pair="true"
              data-testid="owner-commitment-footer"
            >
              <Button
                type="button"
                size="standard"
                variant="outline"
                className="min-h-10 w-full rounded-full border-[color:var(--app-destructive-border)] text-[color:var(--app-destructive-deep)] [@media(hover:hover)]:hover:bg-[color:var(--app-destructive-tint)] dark:text-[color:var(--app-destructive-bright)]"
                disabled={busy}
                onClick={() =>
                  void handleSurfaceAction(activeSurface.id, "decline_open_ended_request", {
                    fieldValues: {},
                  })
                }
              >
                {arrivalPartitioned?.declineLabel ?? "Decline"}
              </Button>
              <Button
                type="button"
                size="standard"
                variant={directReplyInline && replyNote.trim() ? "secondary" : "default"}
                className="min-h-10 w-full gap-1.5 rounded-full font-semibold"
                disabled={busy}
                aria-busy={pendingIntent === "check_fulfillment_with_one" || undefined}
                onClick={() =>
                  void handleSurfaceAction(activeSurface.id, "check_fulfillment_with_one", {
                    fieldValues: {},
                  })
                }
              >
                {pendingIntent === "check_fulfillment_with_one" ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="inline-block size-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
                    />
                    <span role="status">Checking</span>
                  </>
                ) : (
                  arrivalPartitioned?.checkLabel ?? "Check with One"
                )}
              </Button>
            </div>
          ) : onLaunchBrowserPrompt ? (
            <div className="space-y-2" data-testid="owner-commitment-footer">
              {!directReplyInline ? (
                <Button
                  type="button"
                  size="standard"
                  variant="secondary"
                  className="min-h-10 w-full rounded-full font-semibold"
                  disabled={busy}
                  onClick={() =>
                    void handleSurfaceAction(activeSurface.id, "open_statement_upload", {
                      fieldValues: {},
                    })
                  }
                >
                  {fulfillmentPartitioned?.attachLabel ?? "Attach file"}
                </Button>
              ) : null}
              <div className="grid w-full grid-cols-2 gap-2.5" data-symmetric-pair="true">
                <Button
                  type="button"
                  size="standard"
                  variant="outline"
                  className="min-h-10 w-full rounded-full"
                  disabled={busy}
                  data-testid="owner-mark-not-found-btn"
                  onClick={() =>
                    void handleSurfaceAction(activeSurface.id, "mark_open_ended_not_found", {
                      fieldValues: {},
                    })
                  }
                >
                  {fulfillmentPartitioned?.notFoundLabel ?? "Can't find it"}
                </Button>
                <Button
                  type="button"
                  size="standard"
                  variant={directReplyInline && replyNote.trim() ? "secondary" : "default"}
                  className="min-h-10 w-full rounded-full font-semibold"
                  disabled={busy}
                  data-testid="owner-steered-check-btn"
                  onClick={() => launchOneCheck(steeringPrompt.trim())}
                >
                  {oneChecked ? "Check again" : "Check with One"}
                </Button>
              </div>
            </div>
          ) : (
            <div
              className="grid w-full grid-cols-2 gap-2.5"
              data-symmetric-pair="true"
              data-testid="owner-commitment-footer"
            >
              <Button
                type="button"
                size="standard"
                variant="outline"
                className="min-h-10 w-full rounded-full"
                disabled={busy}
                data-testid="owner-mark-not-found-btn"
                onClick={() =>
                  void handleSurfaceAction(activeSurface.id, "mark_open_ended_not_found", {
                    fieldValues: {},
                  })
                }
              >
                {fulfillmentPartitioned?.notFoundLabel ?? "Can't find it"}
              </Button>
              <Button
                type="button"
                size="standard"
                variant="secondary"
                className="min-h-10 w-full rounded-full font-semibold"
                disabled={busy}
                onClick={() =>
                  void handleSurfaceAction(activeSurface.id, "open_statement_upload", {
                    fieldValues: {},
                  })
                }
              >
                {fulfillmentPartitioned?.attachLabel ?? "Attach file"}
              </Button>
            </div>
          )}

          <details
            className="pt-1 text-[11.5px] text-muted-foreground"
            data-testid="open-ended-owner-details"
          >
            <summary className="cursor-pointer select-none font-medium text-muted-foreground/80 hover:text-foreground">
              Details
            </summary>
            <div className="mt-2 space-y-2">
              {directReplyInline ? (
                <input
                  type="text"
                  value={steeringPrompt}
                  onChange={(event) => setSteeringPrompt(event.target.value)}
                  disabled={busy}
                  maxLength={1000}
                  aria-label="Tell One where to look (optional)"
                  placeholder="Tell One where to look (optional)"
                  data-testid="owner-check-direction-input"
                  className="h-9 w-full rounded-full border border-foreground/[0.1] bg-background/80 px-3.5 text-[16px] text-foreground placeholder:text-muted-foreground focus:border-[color:var(--app-accent)]/60 focus:outline-none dark:border-white/[0.12] dark:bg-background/40 sm:text-[12.5px]"
                />
              ) : null}
              <p className="leading-relaxed text-muted-foreground/90">
                Your reply is end-to-end encrypted for this requester only. Your copy stays encrypted in Private Files until you review and confirm sharing.
                {vaultInspection.status !== "vault_locked"
                  ? ` Checked ${vaultInspection.foldersScanned ?? 1} Private Files ${
                      (vaultInspection.foldersScanned ?? 1) === 1 ? "folder" : "folders"
                    }${
                      vaultInspection.wikiPagesScanned
                        ? ` and ${vaultInspection.wikiPagesScanned} wiki ${
                            vaultInspection.wikiPagesScanned === 1 ? "note" : "notes"
                          }`
                        : ""
                    } on this device.`
                  : ""}
              </p>
            </div>
          </details>
        </div>
      ) : null}
      {stage === "release" && liveGrantsSupported ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-[color:var(--app-separator)]/70 px-4 py-3.5"
          data-testid="owner-share-mode-toggle"
        >
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">Share mode</p>
            <p className="text-[11.5px] text-muted-foreground">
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
        <p role="alert" className="px-5 pb-4 text-xs text-destructive">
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
export type TimelinePendingAnswerRequest = PendingAnswerRequest & {
  timelineAt?: string | null;
};

export function useOpenEndedTimelineRequests(enabled: boolean): {
  requests: TimelinePendingAnswerRequest[];
  markEngaged: (requestId: string) => void;
  markCompleted: (requestId: string) => void;
} {
  const [requests, setRequests] = useState<PendingAnswerRequest[]>([]);
  const [rolledTimestamps, setRolledTimestamps] = useState<Record<string, string>>({});
  const activeIdsRef = useRef<Set<string>>(new Set());
  const requestsRef = useRef<PendingAnswerRequest[]>([]);
  useEffect(() => {
    requestsRef.current = requests;
  }, [requests]);

  const loadInbox = useCallback(async () => {
    if (!enabled) {
      setRequests([]);
      setRolledTimestamps({});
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
    const onFilesUpdated = () => {
      const nowIso = new Date().toISOString();
      setRolledTimestamps((prev) => {
        let mutated = false;
        const next = { ...prev };
        for (const req of requestsRef.current) {
          if (
            req.status === "awaiting_owner_engagement" ||
            req.status === "awaiting_owner" ||
            req.status === "pending_resolution"
          ) {
            next[req.requestId] = nowIso;
            mutated = true;
          }
        }
        return mutated ? next : prev;
      });
      void loadInbox();
    };
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
    window.addEventListener("focus", onChanged);
    window.addEventListener("hussh:pod-files-updated", onFilesUpdated);
    return () => {
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onChanged);
      window.removeEventListener("focus", onChanged);
      window.removeEventListener("hussh:pod-files-updated", onFilesUpdated);
    };
  }, [enabled, loadInbox]);

  const markEngaged = useCallback((engagedId: string) => {
    activeIdsRef.current.add(engagedId);
    const nowIso = new Date().toISOString();
    setRolledTimestamps((prev) => ({ ...prev, [engagedId]: nowIso }));
  }, []);

  const markCompleted = useCallback((completedId: string) => {
    activeIdsRef.current.delete(completedId);
  }, []);

  const timelineRequests = useMemo<TimelinePendingAnswerRequest[]>(
    () =>
      requests.map((req) => ({
        ...req,
        ...(rolledTimestamps[req.requestId]
          ? { timelineAt: rolledTimestamps[req.requestId] }
          : {}),
      })),
    [requests, rolledTimestamps],
  );

  return { requests: timelineRequests, markEngaged, markCompleted };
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
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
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
              "Send an open-ended request directly to their One workspace. Nothing wakes their agent until they tap Check with One.",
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
            label: "Optional offer (USD)",
            description:
              "Leave at $0 for free sharing, or propose $1 to $500.",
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
            vaultKey,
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
    [isVaultUnlocked, periodEnd, periodStart, personRef, purpose, submitting, userId, vaultKey, vaultOwnerToken],
  );

  if (sentRequestId) {
    const compactRecord = buildCompactActivityReceiptRecord({
      kind: "ask_sent",
      id: sentRequestId,
      status: "awaiting_owner",
      cents: 0,
    });
    return (
      <CompactActivityReceipt
        eyebrow={resolveReceiptEyebrow(compactRecord)}
        title={`Sent to ${personName}`}
        detail={`Waiting for ${personName} to review and reply.`}
        badge="Waiting"
        compactRecord={compactRecord}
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
            badge: wholeUsd === 0 ? "No fee" : `$${wholeUsd}`,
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
            eyebrow: "Share",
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
        badge={experience.action === "revoke_and_dispose" ? "No change" : "Cancelled"}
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
