"use client";

import { requestPkmMemoryPreparation, enrichPrivateMemorySharingImpact, type AgentPkmPreparationInput } from "@/lib/agent/agent-pkm-memory-preparation";
import { isReservedRefusalHint } from "@/lib/pkm/reserved-branches";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import type { AgentPkmReservedOffer } from "@/lib/pkm/reserved-offer";
import type { DomainManifest } from "@/lib/personal-knowledge-model/manifest";
import { buildReadablePkmMetadata } from "@/lib/personal-knowledge-model/natural-language";
import type { PersonalKnowledgeModelMetadata } from "@/lib/services/personal-knowledge-model-service";
import {
  PkmWriteCoordinator,
  type PkmWriteCoordinatorResult,
} from "@/lib/services/pkm-write-coordinator";
import {
  isAutomaticPkmWriteAuthorization,
  type PkmUserConfirmation,
  type PkmWriteAuthorization,
} from "@/lib/personal-knowledge-model/mutation-plan";
import {
  AgentPkmContextStore,
  type AgentPkmContextCoverage,
} from "@/lib/agent/agent-pkm-context-store";
import { OWNER_STYLE_DOMAIN, ownerStyleFromIdentityDomain, ownerStyleRequestField, type OwnerStyleSettings } from "@/lib/agent/owner-style-settings";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import type { ReceiptCanonicalIndex } from "@/lib/profile/gmail-receipt-memory-index";
import { isDegradedPreviewCard } from "@/lib/profile/pkm-agent-lab-preview";
import { humanizeMemorySegment } from "@/lib/pkm/humanize-segment";
import { toPlainMemoryText, toPlainMemoryValue } from "@/lib/pkm/memory-plain-text";
import { pkmScopeBreadcrumb } from "@/lib/pkm/pkm-memory-level";
import { classifyMergeOutcome, type PkmMergeOutcome } from "@/lib/pkm/pkm-supersede-merge";
import { assertBusinessMemoryTarget, assertProfileReviewTargetPath, assertProfileSelectionCreateTarget, touchesBusinessRecord, type BusinessMemoryOrigin } from "@/lib/pkm/business-memory-origin";
import {
  clearMarkdownMemory,
  loadMarkdownMemory,
  recoverMarkdownMemorySync,
  isMarkdownMemoryGenerationCurrent,
  markdownMemoryToAgentContext,
  peekMarkdownMemory,
  snapshotMarkdownMemoryGeneration,
} from "@/lib/pkm/markdown-memory";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { peekLiveMirror } from "@/lib/pkm/memory-refresh";
import {
  appendLiveMirrorPacket,
  buildLiveMirrorFactsPacket,
  liveMirrorPacketBudget,
  type LiveMirrorFactsPacket,
} from "@/lib/pkm/live-mirror-agent-facts";

export type AgentPkmDomainChoice = {
  domain_key: string;
  display_name: string;
  description: string;
  recommended: boolean;
};

export type AgentPkmIntentFrame = {
  save_class?: string;
  intent_class?: string;
  mutation_intent?: string;
  requires_confirmation?: boolean;
  confirmation_reason?: string;
  candidate_domain_choices?: AgentPkmDomainChoice[];
};

export type AgentPkmPreviewCard = {
  card_id: string;
  source_text: string;
  /**
   * The segment's exact quote of the text that was sent, before the Markdown
   * cleanup applied to `source_text`. Coverage maps it back to source offsets.
   */
  source_quote?: string;
  /** Exact supporting quotes the segment relied on (added by later agents; optional). */
  context_quotes?: string[];
  save_class?: string;
  intent_class?: string;
  mutation_intent?: string;
  merge_mode?: string;
  target_domain?: string;
  primary_json_path?: string | null;
  target_entity_scope?: string | null;
  target_entity_id?: string | null;
  write_mode?: "can_save" | "confirm_first" | "do_not_save" | string;
  requires_confirmation?: boolean;
  confirmation_reason?: string;
  candidate_domain_choices?: AgentPkmDomainChoice[];
  validation_hints?: string[];
  /** A degraded preview is diagnostic output, never write authority. */
  preview_degraded?: boolean;
  drift_flags?: {
    fallback_used?: boolean;
  } | null;
  /** Local preparation coverage, not a model semantic decision or persisted field. */
  preparation_requires_review?: boolean;
  intent_frame?: AgentPkmIntentFrame;
  merge_decision?: Record<string, unknown>;
  candidate_payload?: Record<string, unknown>;
  structure_decision?: Record<string, unknown>;
  manifest_draft?: DomainManifest | null;
  canonical_field_id?: string;
  confidence?: number;
  source_disposition?: string;
  retrieval_hints?: {
    domain?: string;
    path?: string;
    aliases?: string[];
    segment_ids?: string[];
  };
  sharing_impact?: {
    active_recipient_count: number;
    recipient_labels: string[];
    enters_next_export_revision: boolean;
    summary: string;
    affected_grant_ids: string[];
    affected_export_ids: string[];
  };
  /** Set when this fact belongs to an app-owned branch and was kept in its sibling. */
  reserved_offer?: AgentPkmReservedOffer | null;
};

export type AgentPkmPreviewResponse = {
  agent_id: string;
  agent_name: string;
  model: string;
  used_fallback: boolean;
  error?: string | null;
  intent_frame?: AgentPkmIntentFrame;
  merge_decision?: Record<string, unknown>;
  candidate_payload?: Record<string, unknown>;
  structure_decision?: Record<string, unknown>;
  write_mode?: string;
  primary_json_path?: string | null;
  target_entity_scope?: string | null;
  validation_hints?: string[];
  manifest_draft?: DomainManifest | null;
  preview_cards?: AgentPkmPreviewCard[];
  preview_summary?: Record<string, unknown>;
  performance?: Record<string, unknown>;
};

export type AgentPkmContext = {
  text: string;
  domains: string[];
  totalAttributes: number;
  updatedAt: string | null;
  detailCount?: number;
  source?: "metadata" | "decrypted_session_pkm";
  mode?: "summary" | "full";
  coverage?: AgentPkmContextCoverage;
  /** Settings style choices for the separate `communicationPreferences` field. */
  communicationPreferences?: OwnerStyleSettings;
  /** Live Mirror packet counts for debug and telemetry. Never its text. */
  liveMirror?: { shownFacts: number; omittedFacts: number };
};

export type AgentPkmSaveResult = {
  attempted: number;
  saved: number;
  failed: number;
  domains: string[];
  results: Array<{
    cardId: string;
    domain: string;
    scope: string | null;
    sharingPosture: string;
    success: boolean;
    message?: string;
    result?: PkmWriteCoordinatorResult;
    /**
     * What this write did, classified against the same stored state the
     * coordinator merged into. Present only for prepared memory cards.
     */
    outcome?: PkmMergeOutcome;
  }>;
};

export { isCommittedPkmSave } from "@/lib/agent/pkm-save-receipt";

export class AgentPkmContextNotReadyError extends Error {
  readonly code = "AGENT_PKM_CONTEXT_NOT_READY";

  constructor(message = "Your private memory is not ready yet.") {
    super(message);
    this.name = "AgentPkmContextNotReadyError";
  }
}

// The unlock orchestrator may warm this private-memory working set after the
// owner unlocks. It stays process-memory-only, user-scoped, and coalesced with
// any fallback warmup started by the Agent workspace.
const agentPkmWarmups = new Map<string, Promise<void>>();

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function compactText(value: unknown, maxLength: number): string {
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

/**
 * Pasted notes carry Markdown layout (headings, bullets, bold labels). Remove
 * that markup here, the one client step every preview passes through, so the
 * review title and the value that is encrypted into Memory are both plain.
 */
function withPlainMemoryText(card: AgentPkmPreviewCard, preserveValues = false): AgentPkmPreviewCard {
  return {
    ...card,
    source_quote: card.source_quote ?? String(card.source_text || ""),
    source_text: toPlainMemoryText(String(card.source_text || "")),
    ...(card.candidate_payload
      ? { candidate_payload: preserveValues ? card.candidate_payload : toPlainMemoryValue(card.candidate_payload) }
      : {}),
  };
}

function normalizePreviewCards(response: AgentPkmPreviewResponse, preserveValues = false): AgentPkmPreviewCard[] {
  return rawPreviewCards(response).map(card => withPlainMemoryText(card, preserveValues));
}

function rawPreviewCards(response: AgentPkmPreviewResponse): AgentPkmPreviewCard[] {
  if (Array.isArray(response.preview_cards)) {
    return response.preview_cards.map((card) => ({
      ...card,
      preview_degraded:
        card.preview_degraded === true ||
        response.used_fallback === true ||
        Boolean(response.error),
    }));
  }
  if (!response.candidate_payload || !response.structure_decision) {
    return [];
  }
  return [
    {
      card_id: "agent_pkm_preview_1",
      source_text: "",
      save_class: response.intent_frame?.save_class,
      intent_class: response.intent_frame?.intent_class,
      mutation_intent: response.intent_frame?.mutation_intent,
      target_domain: readString(response.structure_decision.target_domain),
      primary_json_path: response.primary_json_path ?? null,
      target_entity_scope: response.target_entity_scope ?? null,
      write_mode: response.write_mode,
      requires_confirmation: response.intent_frame?.requires_confirmation,
      confirmation_reason: response.intent_frame?.confirmation_reason,
      candidate_domain_choices: response.intent_frame?.candidate_domain_choices,
      validation_hints: response.validation_hints,
      preview_degraded: response.used_fallback === true || Boolean(response.error),
      intent_frame: response.intent_frame,
      merge_decision: response.merge_decision,
      candidate_payload: response.candidate_payload,
      structure_decision: response.structure_decision,
      manifest_draft: response.manifest_draft ?? null,
    },
  ];
}

export function getPkmConfirmationCards(
  cards: readonly AgentPkmPreviewCard[]
): AgentPkmPreviewCard[] {
  return cards.filter(
    (card) =>
      !isReservedPkmCard(card) &&
      (card.write_mode === "confirm_first" ||
        (card.write_mode === "can_save" &&
          (card.sharing_impact?.active_recipient_count || 0) > 0))
  );
}

export function getPkmAutoSaveCards(
  cards: readonly AgentPkmPreviewCard[]
): AgentPkmPreviewCard[] {
  return cards.filter(
    (card) =>
      !isReservedPkmCard(card) &&
      !isDegradedPreviewCard(card) &&
      card.preparation_requires_review !== true &&
      card.write_mode === "can_save" &&
      card.requires_confirmation !== true &&
      card.intent_frame?.requires_confirmation !== true &&
      (card.sharing_impact?.active_recipient_count || 0) === 0
  );
}

export function getIgnoredPkmCards(cards: readonly AgentPkmPreviewCard[]): AgentPkmPreviewCard[] {
  return cards.filter((card) => card.write_mode === "do_not_save");
}

export function isReservedPkmCard(card: AgentPkmPreviewCard): boolean {
  const decision = toRecord(card.structure_decision);
  const action = readString(decision.action).toLowerCase();
  const hints = (card.validation_hints || []).map((hint) => readString(hint).toLowerCase());

  return (
    card.write_mode === "do_not_save" ||
    action === "reject_reserved_target" ||
    action === "reserved_target" ||
    action === "reserved" ||
    hints.some(isReservedRefusalHint)
  );
}

export function isAgentPkmDependentRequest(message: string): boolean {
  const text = String(message || "").trim().toLowerCase();
  if (!text) return false;

  return (
    /\b(?:read|show|list|summari[sz]e|remember|recall|know)\b[^.?!]{0,80}\b(?:my|pkm|memory|vault|profile)\b/.test(
      text
    ) ||
    /\bmy\s+(?:pkm|memory|vault|profile|preferences?|favo(?:u)?rites?|food|drinks?|games?|hobbies|interests?)\b/.test(
      text
    ) ||
    /\b(?:what|which|who)\b[^.?!]{0,80}\b(?:i|my)\b[^.?!]{0,80}\b(?:prefer|like|saved|remember)\b/.test(
      text
    )
  );
}

export async function previewAgentPkmMemory(
  params: AgentPkmPreparationInput,
): Promise<AgentPkmPreviewResponse & { cards: AgentPkmPreviewCard[] }> {
  const { payload, privateOwner } = await requestPkmMemoryPreparation(params);
  const cards = normalizePreviewCards(payload, params.memoryProfile === "business_directory_v1").map((card, index) => ({
    ...card,
    card_id: card.card_id || `agent_pkm_preview_${index + 1}`,
    source_text: card.source_text || toPlainMemoryText(params.message),
  }));
  if (privateOwner) await enrichPrivateMemorySharingImpact(params, cards);
  return { ...payload, cards, ...(privateOwner ? { preview_summary: {
    ...payload.preview_summary,
    can_save_count: cards.filter((card) => card.write_mode === "can_save").length,
    confirm_first_count: cards.filter((card) => card.write_mode === "confirm_first").length,
    primary_write_mode: (cards.find((card) => card.write_mode !== "do_not_save") || cards[0])?.write_mode,
  } } : {}) };
}

/** The domain `addToPKM` writes a card to; the commit id is derived from it. */
export function resolveCardTargetDomain(card: AgentPkmPreviewCard): string {
  const structureDecision = toRecord(card.structure_decision);
  const manifestDraft = card.manifest_draft && typeof card.manifest_draft === "object"
    ? card.manifest_draft
    : null;
  return (
    readString(manifestDraft?.domain) ||
    readString(structureDecision.target_domain) ||
    readString(card.target_domain)
  );
}

function resolveCardScope(card: AgentPkmPreviewCard): string | null {
  const value = readString(card.primary_json_path) || readString(card.target_entity_scope);
  return value || null;
}

/**
 * Where a reviewed card would be saved, in the person's own words.
 *
 * Reads the same domain and scope `addToPKM` writes to, so the preview and the
 * save can never name different places. A card the save path would refuse (a
 * degraded preview) or one whose domain the structure agent left unresolved is
 * reported as `undetermined` rather than given a guessed location.
 */
export type AgentPkmCardDestination =
  | { kind: "location"; label: string }
  | { kind: "not_saved" }
  | { kind: "undetermined" };

export function describeAgentPkmCardDestination(
  card: AgentPkmPreviewCard,
  domainTitles: ReadonlyMap<string, string> = new Map(),
): AgentPkmCardDestination {
  if (card.write_mode === "do_not_save") return { kind: "not_saved" };
  if (isDegradedPreviewCard(card)) return { kind: "undetermined" };
  const domain = resolveCardTargetDomain(card);
  if (!domain || domain.toLowerCase() === "unresolved") return { kind: "undetermined" };
  const domainTitle = domainTitles.get(domain)?.trim() || humanizeMemorySegment(domain);
  return { kind: "location", label: pkmScopeBreadcrumb(domainTitle, resolveCardScope(card)) };
}

/** The one sentence every review surface (chat and Profile) shows for a destination. */
export function formatAgentPkmCardDestination(destination: AgentPkmCardDestination): string {
  if (destination.kind === "location") return `Saves to ${destination.label}`;
  if (destination.kind === "not_saved") return "This part won’t be saved.";
  return "Where this would be saved couldn’t be worked out yet.";
}

function resolveCardSharingPosture(card: AgentPkmPreviewCard): string {
  if ((card.sharing_impact?.active_recipient_count || 0) > 0) {
    return "Approved for sharing with the recipients shown above.";
  }
  return "Private to Agent One. Consent is required before external sharing.";
}

function formatPkmLocation(domain: string, scope: string | null): string {
  const path = String(scope || "")
    .split(".")
    .map((segment) => titleize(segment))
    .filter(Boolean);
  return [titleize(domain), ...path].filter(Boolean).join(" > ");
}

export async function addToPKM(params: {
  userId: string;
  cards: AgentPkmPreviewCard[];
  sourceMessage: string;
  vaultKey: string;
  vaultOwnerToken: string;
  source?: string;
  /** Stable operation identity for safe retries of a reviewed import. */
  idempotencyScope?: string;
  confirmation: PkmWriteAuthorization;
  beforeEffect?: () => Promise<void>;
  mayPublish?: () => boolean;
  /**
   * Opt-in for constrained imports whose cards are simple, independent field
   * extensions. A single encrypted write per domain avoids serially loading
   * and rewriting the same domain for every field.
   */
  batchSimpleDomainExtensions?: boolean;
  /**
   * One stable scope per card (same order as `cards`). The commit id is derived
   * from it, so replaying the same card after an interruption cannot write it twice.
   */
  idempotencyScopes?: readonly (string | undefined)[];
  businessOrigin?: BusinessMemoryOrigin;
}): Promise<AgentPkmSaveResult> {
  if (params.source === "profile_research_review") params.cards.forEach(assertProfileReviewTargetPath);
  if (params.source === "business_profile_review" && !params.businessOrigin)
    throw new Error("Business identity is required for this review.");
  if (params.source === "profile_research_review" && params.cards.some(card => touchesBusinessRecord(card)) && !params.businessOrigin)
    throw new Error("An existing business identity is required for these company details.");
  // Writes to a single domain must stay ordered: each write reads and merges
  // the result of the preceding one. Independent domains have no such
  // dependency, so a small bounded fan-out keeps large imports responsive
  // without risking same-domain lost updates.
  const maxParallelDomainWrites = 3;
  const results: Array<AgentPkmSaveResult["results"][number] | undefined> =
    new Array(params.cards.length);
  const automatic = isAutomaticPkmWriteAuthorization(params.confirmation);
  if (!params.confirmation || (!automatic && params.confirmation.confirmedByUser !== true)) {
    return {
      attempted: params.cards.length,
      saved: 0,
      failed: params.cards.length,
      domains: [],
      results: params.cards.map((card) => ({
        cardId: card.card_id || "agent_pkm_card",
        domain: resolveCardTargetDomain(card) || "unknown",
        scope: resolveCardScope(card),
        sharingPosture: resolveCardSharingPosture(card),
        success: false,
        message: "Your confirmation is required before saving to Memory.",
      })),
    };
  }

  const saveCard = async (card: AgentPkmPreviewCard, index: number): Promise<void> => {
    if (isDegradedPreviewCard(card)) {
      results[index] = {
        cardId: card.card_id || "agent_pkm_card",
        domain: resolveCardTargetDomain(card) || "unknown",
        scope: resolveCardScope(card),
        sharingPosture: resolveCardSharingPosture(card),
        success: false,
        message: "This memory preview needs to be prepared again before it can be saved.",
      };
      return;
    }
    if (isReservedPkmCard(card)) {
      results[index] = {
        cardId: card.card_id || "agent_pkm_card",
        domain: resolveCardTargetDomain(card) || "unknown",
        scope: resolveCardScope(card),
        sharingPosture: "Reserved, never shareable.",
        success: false,
        message: "This memory is reserved and cannot be saved from Agent chat.",
      };
      return;
    }
    if (card.write_mode !== "can_save" && card.write_mode !== "confirm_first") {
      results[index] = {
        cardId: card.card_id || "agent_pkm_card",
        domain: resolveCardTargetDomain(card) || "unknown",
        scope: resolveCardScope(card),
        sharingPosture: resolveCardSharingPosture(card),
        success: false,
        message: "This memory preview is not eligible for confirmation and saving.",
      };
      return;
    }
    if (
      automatic &&
      (card.preparation_requires_review === true ||
        card.write_mode !== "can_save" || card.requires_confirmation === true ||
        card.intent_frame?.requires_confirmation === true ||
        (card.sharing_impact?.active_recipient_count || 0) > 0)
    ) {
      results[index] = {
        cardId: card.card_id || "agent_pkm_card",
        domain: resolveCardTargetDomain(card) || "unknown",
        scope: resolveCardScope(card),
        sharingPosture: resolveCardSharingPosture(card),
        success: false,
        message: "This memory needs review before it can be saved.",
      };
      return;
    }
    const candidatePayload = toRecord(card.candidate_payload);
    const structureDecision = toRecord(card.structure_decision);
    const manifestDraft =
      card.manifest_draft && typeof card.manifest_draft === "object"
        ? card.manifest_draft
        : null;
    const targetDomain = resolveCardTargetDomain(card);
    const cardId = card.card_id || "agent_pkm_card";

    if (Object.keys(candidatePayload).length === 0 || !targetDomain) {
      results[index] = {
        cardId,
        domain: targetDomain || "unknown",
        scope: resolveCardScope(card),
        sharingPosture: resolveCardSharingPosture(card),
        success: false,
        message: "Memory preview did not produce a valid place to save this detail.",
      };
      return;
    }

    const summaryProjection = toRecord(structureDecision.summary_projection);
    const readableMetadata = buildReadablePkmMetadata({
      domainKey: targetDomain,
      domainDisplayName: titleize(targetDomain),
      sourceText: card.source_text || params.sourceMessage,
      mergeMode:
        readString(card.merge_mode) ||
        readString(card.merge_decision?.merge_mode) ||
        null,
      intentClass:
        readString(card.intent_class) ||
        readString(card.intent_frame?.intent_class) ||
        null,
      manifest: manifestDraft,
      structureDecision,
      primaryJsonPath: readString(card.primary_json_path) || null,
      targetEntityScope: readString(card.target_entity_scope) || null,
    });
    const nextSummaryProjection = {
      ...summaryProjection,
      ...readableMetadata,
    };
    const nextStructureDecision = {
      ...structureDecision,
      summary_projection: nextSummaryProjection,
    };
    const nextManifest =
      manifestDraft && typeof manifestDraft === "object"
        ? ({
            ...manifestDraft,
            summary_projection: {
              ...(manifestDraft.summary_projection || {}),
              ...readableMetadata,
            },
          } as DomainManifest)
        : null;

    let outcome: PkmMergeOutcome | undefined;
    const mergeMode = readString(card.merge_mode) || readString(card.merge_decision?.merge_mode);
    try {
      const sharingImpact = card.sharing_impact;
      const ownerConfirmation = automatic
        ? null
        : params.confirmation as PkmUserConfirmation;
      const result = await PkmWriteCoordinator.savePreparedDomain({
        userId: params.userId,
        domain: targetDomain,
        vaultKey: params.vaultKey,
        vaultOwnerToken: params.vaultOwnerToken,
        beforeEffect: params.beforeEffect,
        mayPublish: params.mayPublish,
        confirmation: automatic
          ? params.confirmation
          : {
              ...ownerConfirmation!,
              sharingImpactAcknowledged:
                (sharingImpact?.active_recipient_count || 0) > 0
                  ? ownerConfirmation!.sharingImpactAcknowledged === true
                  : false,
              sharingImpact: sharingImpact
                ? {
                    activeRecipientCount: sharingImpact.active_recipient_count,
                    recipientLabels: sharingImpact.recipient_labels,
                    entersNextExportRevision: sharingImpact.enters_next_export_revision,
                    summary: sharingImpact.summary,
                    affectedGrantIds: sharingImpact.affected_grant_ids,
                    affectedExportIds: sharingImpact.affected_export_ids,
                  }
                : undefined,
        },
        // Both callers' shapes: a per-card scope (the save job) wins; otherwise one
        // operation scope is made unique per card (profile review, location finalize).
        idempotencyScope:
          params.idempotencyScopes?.[index] ??
          (params.idempotencyScope ? `${params.idempotencyScope}:${cardId}` : undefined),
        build: async (context) => {
          if (params.source === "profile_research_review") {
            assertProfileReviewTargetPath(card);
            assertProfileSelectionCreateTarget(card, context.currentDomainData);
          }
          if (params.source === "profile_research_review" &&
            touchesBusinessRecord(card, context.currentDomainData) && !params.businessOrigin)
            throw new Error("The saved business needs a fresh identity review. Nothing was changed.");
          if (params.businessOrigin) {
            if (automatic || !["business_profile_review", "profile_research_review"].includes(params.source || ""))
              throw new Error("Business information requires its explicit review writer.");
            assertBusinessMemoryTarget(context.currentDomainData, card, params.businessOrigin, {
              requireExistingTarget: params.source === "profile_research_review",
            });
          }
          // Re-run on a conflict retry, so the outcome follows the state that
          // was finally merged into.
          outcome = classifyMergeOutcome({
            existing: context?.currentDomainData ?? {},
            incoming: candidatePayload,
            mergeMode,
          });
          return {
            domainData: candidatePayload,
            summary: {
              ...nextSummaryProjection,
              source: params.source || "agent_chat",
            },
            mergeDecision: card.merge_decision,
            structureDecision: nextStructureDecision,
            manifest: nextManifest || undefined,
            scopePath: resolveCardScope(card) || undefined,
          };
        },
      });
      results[index] = {
        cardId,
        domain: targetDomain,
        scope: resolveCardScope(card),
        sharingPosture: resolveCardSharingPosture(card),
        success: result.success,
        message: result.message,
        result,
        ...(result.success && outcome ? { outcome } : {}),
      };
    } catch (error) {
      results[index] = {
        cardId,
        domain: targetDomain,
        scope: resolveCardScope(card),
        sharingPosture: resolveCardSharingPosture(card),
        success: false,
        message: error instanceof Error ? error.message : "Failed to save this memory.",
      };
    }
  };

  const isSimpleDomainExtension = (card: AgentPkmPreviewCard): boolean => {
    // Business-origin checks must run inside each conflict-aware entity write.
    if (params.businessOrigin) return false;
    if (isDegradedPreviewCard(card)) return false;
    if (isReservedPkmCard(card)) return false;
    if (card.write_mode !== "can_save" && card.write_mode !== "confirm_first") {
      return false;
    }
    if (
      automatic &&
      (card.preparation_requires_review === true || card.write_mode !== "can_save" ||
        (card.sharing_impact?.active_recipient_count || 0) > 0)
    ) {
      return false;
    }
    const mergeMode = readString(card.merge_mode || card.merge_decision?.merge_mode)
      .toLowerCase();
    if (mergeMode !== "create_entity" && mergeMode !== "extend_entity") {
      return false;
    }
    const payload = toRecord(card.candidate_payload);
    if (!resolveCardTargetDomain(card) || Object.keys(payload).length === 0) {
      return false;
    }
    const containsEntityCollection = (value: unknown): boolean => {
      if (!value || typeof value !== "object") return false;
      if (Array.isArray(value)) return value.some(containsEntityCollection);
      return Object.entries(value as Record<string, unknown>).some(
        ([key, nested]) => key === "entities" || containsEntityCollection(nested),
      );
    };
    return !containsEntityCollection(payload);
  };

  const mergeRecords = (
    base: Record<string, unknown>,
    incoming: Record<string, unknown>,
  ): Record<string, unknown> => {
    const next = { ...base };
    for (const [key, value] of Object.entries(incoming)) {
      const current = next[key];
      if (
        current &&
        value &&
        typeof current === "object" &&
        !Array.isArray(current) &&
        typeof value === "object" &&
        !Array.isArray(value)
      ) {
        next[key] = mergeRecords(
          current as Record<string, unknown>,
          value as Record<string, unknown>,
        );
      } else {
        next[key] = value;
      }
    }
    return next;
  };

  const saveSimpleDomainBatch = async (
    domain: string,
    entries: Array<[number, AgentPkmPreviewCard]>,
  ): Promise<void> => {
    const payload = entries.reduce(
      (merged, [, card]) => mergeRecords(merged, toRecord(card.candidate_payload)),
      {} as Record<string, unknown>,
    );
    const result = await PkmWriteCoordinator.saveMergedDomain({
      userId: params.userId,
      domain,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      beforeEffect: params.beforeEffect,
      // Batching is restricted below to an explicit owner confirmation. The
      // merged-domain coordinator intentionally does not accept auto-save
      // authority because one commit can contain multiple reviewed facts.
      confirmation: params.confirmation as PkmUserConfirmation,
      build: () => ({
        domainData: payload,
        // This is non-sensitive operational metadata. The source text and
        // individual PKM paths deliberately stay out of the summary.
        summary: {
          source: params.source || "agent_chat",
          batched_card_count: entries.length,
        },
      }),
    });
    for (const [index, card] of entries) {
      results[index] = {
        cardId: card.card_id || "agent_pkm_card",
        domain,
        scope: resolveCardScope(card),
        sharingPosture: resolveCardSharingPosture(card),
        success: result.success,
        message: result.message,
        result,
      };
    }
  };

  const domainQueues = new Map<string, Array<[number, AgentPkmPreviewCard]>>();
  params.cards.forEach((card, index) => {
    // Invalid domains receive their own queue so a malformed card never
    // blocks valid data from a different domain.
    const domain = resolveCardTargetDomain(card) || `__invalid_${index}`;
    const queue = domainQueues.get(domain) || [];
    queue.push([index, card]);
    domainQueues.set(domain, queue);
  });

  const batchedIndexes = new Set<number>();
  if (params.batchSimpleDomainExtensions && !automatic) {
    const batches = [...domainQueues.entries()].filter(
      ([domain, queue]) =>
        !domain.startsWith("__invalid_") &&
        queue.length > 1 &&
        queue.every(([, card]) => isSimpleDomainExtension(card)),
    );
    let nextBatchIndex = 0;
    const batchWorker = async (): Promise<void> => {
      while (nextBatchIndex < batches.length) {
        const batch = batches[nextBatchIndex++];
        if (!batch) return;
        const [domain, queue] = batch;
        await saveSimpleDomainBatch(domain, queue);
        queue.forEach(([index]) => batchedIndexes.add(index));
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(maxParallelDomainWrites, batches.length) }, () =>
        batchWorker(),
      ),
    );
  }

  const queues = Array.from(domainQueues.values())
    .map((queue) => queue.filter(([index]) => !batchedIndexes.has(index)))
    .filter((queue) => queue.length > 0);
  let nextQueueIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextQueueIndex < queues.length) {
      const queue = queues[nextQueueIndex++];
      if (!queue) return;
      for (const [index, card] of queue) {
        await saveCard(card, index);
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(maxParallelDomainWrites, queues.length) },
      () => worker(),
    ),
  );

  const completedResults = results.filter(
    (result): result is AgentPkmSaveResult["results"][number] => Boolean(result),
  );

  const savedResults = completedResults.filter((result) => result.success);
  if (savedResults.length > 0 && (params.mayPublish?.() ?? true)) {
    // Structured specialist writes invalidate their working set. The canonical
    // Soul document, including uncommitted local facts, keeps its own lifecycle.
    if (!peekMarkdownMemory(params.userId)) clearMarkdownMemory(params.userId);
    AgentPkmContextStore.invalidateUser(params.userId);
  }
  return {
    attempted: completedResults.length,
    saved: savedResults.length,
    failed: completedResults.length - savedResults.length,
    domains: Array.from(new Set(savedResults.map((result) => result.domain))).filter(Boolean),
    results: completedResults,
  };
}

export function buildAgentPkmContextFromMetadata(
  metadata: PersonalKnowledgeModelMetadata | null
): AgentPkmContext {
  if (!metadata) {
    return {
      text: "",
      domains: [],
      totalAttributes: 0,
      updatedAt: null,
    };
  }

  const domains = metadata.domains
    .filter((domain) => {
      const hasSummary = Boolean(compactText(domain.readableSummary, 220));
      const hasHighlights = Array.isArray(domain.readableHighlights) && domain.readableHighlights.length > 0;
      return domain.attributeCount > 0 || hasSummary || hasHighlights;
    })
    .slice(0, 8);

  if (domains.length === 0) {
    return {
      text: "No saved PKM summaries are available yet.",
      domains: metadata.domains.map((domain) => domain.key).filter(Boolean),
      totalAttributes: metadata.totalAttributes || 0,
      updatedAt: metadata.lastUpdated || null,
    };
  }

  const lines = [
    "PKM compact context for Agent (summary metadata only; not the full decrypted PKM):",
    `Saved domains: ${domains.map((domain) => domain.displayName || domain.key).join(", ")}`,
    `Total saved details: ${metadata.totalAttributes || 0}`,
  ];

  for (const domain of domains) {
    const highlights = Array.isArray(domain.readableHighlights)
      ? domain.readableHighlights.map((item) => compactText(item, 100)).filter(Boolean).slice(0, 3)
      : [];
    const summary =
      compactText(domain.readableSummary, 240) ||
      compactText(domain.summary?.readable_summary, 240) ||
      `${domain.attributeCount || 0} saved detail${domain.attributeCount === 1 ? "" : "s"}.`;
    lines.push(
      [
        `- ${domain.displayName || titleize(domain.key)} (${domain.key})`,
        summary ? `summary: ${summary}` : null,
        highlights.length > 0 ? `highlights: ${highlights.join("; ")}` : null,
        domain.lastUpdated ? `updated: ${domain.lastUpdated}` : null,
      ]
        .filter(Boolean)
        .join(" | ")
    );
  }

  return {
    text: lines.join("\n").slice(0, 6000),
    domains: metadata.domains.map((domain) => domain.key).filter(Boolean),
    totalAttributes: metadata.totalAttributes || 0,
    updatedAt: metadata.lastUpdated || null,
  };
}

/**
 * Soul.md first and never shortened, then the owner's bounded Live Mirror
 * facts for the same owner and vault epoch. The packet is omitted, never
 * clipped, when Soul leaves too little room, and a mirror fault only omits
 * the packet: it never costs the turn its Soul.
 */
export function formatConsentedFinancialSummary(rawFinancial: unknown): string {
  if (!rawFinancial || typeof rawFinancial !== "object" || Array.isArray(rawFinancial)) {
    return "";
  }
  const fin = rawFinancial as Record<string, unknown>;
  const lines: string[] = [];

  // 1. Device-computed derived_v1 totals (monthly cash flow / recurring bills / net worth)
  const derived =
    fin.derived_v1 && typeof fin.derived_v1 === "object" && !Array.isArray(fin.derived_v1)
      ? (fin.derived_v1 as Record<string, unknown>)
      : null;
  if (derived) {
    const monthlyCashFlow =
      derived.monthly_cash_flow &&
      typeof derived.monthly_cash_flow === "object" &&
      !Array.isArray(derived.monthly_cash_flow)
        ? (derived.monthly_cash_flow as Record<string, unknown>)
        : null;
    if (monthlyCashFlow) {
      const inflow = typeof monthlyCashFlow.inflow === "number" ? monthlyCashFlow.inflow : monthlyCashFlow.total_inflow;
      const outflow = typeof monthlyCashFlow.outflow === "number" ? monthlyCashFlow.outflow : monthlyCashFlow.total_outflow;
      const net = typeof monthlyCashFlow.net === "number" ? monthlyCashFlow.net : monthlyCashFlow.net_cash_flow;
      const parts = [
        typeof inflow === "number" && Number.isFinite(inflow) ? `inflow $${Math.round(inflow).toLocaleString("en-US")}` : null,
        typeof outflow === "number" && Number.isFinite(outflow) ? `outflow $${Math.round(Math.abs(outflow)).toLocaleString("en-US")}` : null,
        typeof net === "number" && Number.isFinite(net) ? `net ${net >= 0 ? "+" : "-"}$${Math.round(Math.abs(net)).toLocaleString("en-US")}` : null,
      ].filter(Boolean);
      if (parts.length > 0) {
        lines.push(`- Financial > Derived V1 > Monthly Cash Flow: ${parts.join(", ")}`);
      }
    }
    if (Array.isArray(derived.recurring_bills) && derived.recurring_bills.length > 0) {
      lines.push(`- Financial > Derived V1 > Recurring Bills Count: ${derived.recurring_bills.length}`);
    }
  }

  // 2. Compact active holdings & total value summary (zero account numbers or raw transaction rows)
  const directHoldings = Array.isArray(fin.holdings) ? fin.holdings : null;
  const nestedPortfolio =
    fin.portfolio && typeof fin.portfolio === "object" && !Array.isArray(fin.portfolio)
      ? (fin.portfolio as Record<string, unknown>)
      : null;
  const holdingsRaw =
    directHoldings ??
    (nestedPortfolio && Array.isArray(nestedPortfolio.holdings) ? nestedPortfolio.holdings : []);
  const cleanHoldings = holdingsRaw
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"))
    .map((row) => {
      const symbol = String(row.symbol ?? row.ticker ?? "").trim().toUpperCase();
      const value =
        typeof row.market_value === "number" && Number.isFinite(row.market_value)
          ? row.market_value
          : 0;
      const costBasis =
        typeof row.cost_basis === "number" && Number.isFinite(row.cost_basis) && row.cost_basis > 0
          ? row.cost_basis
          : null;
      const rawGainPct =
        typeof row.unrealized_gain_loss_pct === "number" &&
        Number.isFinite(row.unrealized_gain_loss_pct)
          ? row.unrealized_gain_loss_pct
          : typeof row.gain_loss_pct === "number" && Number.isFinite(row.gain_loss_pct)
            ? row.gain_loss_pct
            : costBasis !== null && value > 0
              ? ((value - costBasis) / costBasis) * 100
              : null;
      const isCash =
        row.is_cash_equivalent === true ||
        symbol === "CASH" ||
        String(row.asset_type ?? "").toLowerCase().includes("cash");
      return { symbol, value, gainPct: rawGainPct, isCash };
    })
    .filter((row) => /^[A-Z0-9.\-]{1,10}$/.test(row.symbol));

  const totalValue =
    typeof fin.total_value === "number" && Number.isFinite(fin.total_value)
      ? fin.total_value
      : typeof nestedPortfolio?.total_value === "number" && Number.isFinite(nestedPortfolio.total_value)
        ? nestedPortfolio.total_value
        : cleanHoldings.reduce((acc, row) => acc + Math.max(0, row.value), 0);

  if (cleanHoldings.length > 0 || totalValue > 0) {
    const sortedByVal = cleanHoldings.slice().sort((a, b) => b.value - a.value);
    const topTickers = sortedByVal
      .slice(0, 6)
      .map((row) =>
        totalValue > 0 && row.value > 0
          ? `${row.symbol} (${((row.value / totalValue) * 100).toFixed(1)}%)`
          : row.symbol,
      );
    const totalLabel = totalValue > 0 ? `$${Math.round(totalValue).toLocaleString("en-US")}` : "value unavailable";
    lines.push(
      `- Financial > Portfolio Snapshot: ${cleanHoldings.length} holdings, total ${totalLabel}${topTickers.length > 0 ? `, top holdings: ${topTickers.join(", ")}` : ""}`,
    );

    // Concentration & cash cushion posture (zero PII / zero account numbers)
    if (totalValue > 0) {
      const nonCash = sortedByVal.filter((row) => !row.isCash && row.value > 0);
      const top5Val = nonCash.slice(0, 5).reduce((sum, row) => sum + row.value, 0);
      const cashVal =
        typeof nestedPortfolio?.cash_value === "number" &&
        Number.isFinite(nestedPortfolio.cash_value)
          ? nestedPortfolio.cash_value
          : cleanHoldings.filter((row) => row.isCash).reduce((sum, row) => sum + Math.max(0, row.value), 0);
      const postureParts: string[] = [];
      if (nonCash.length > 0) {
        postureParts.push(`top 5 weight ${((top5Val / totalValue) * 100).toFixed(1)}%`);
      }
      if (cashVal > 0) {
        postureParts.push(
          `cash cushion ${((cashVal / totalValue) * 100).toFixed(1)}% ($${Math.round(cashVal).toLocaleString("en-US")})`,
        );
      }
      if (postureParts.length > 0) {
        lines.push(`- Financial > Portfolio Posture: ${postureParts.join(", ")}`);
      }
    }

    // Winners & losers summary from holdings with known cost-basis gain %
    const withGain = cleanHoldings.filter(
      (row): row is typeof row & { gainPct: number } =>
        !row.isCash && typeof row.gainPct === "number" && Number.isFinite(row.gainPct),
    );
    if (withGain.length > 0) {
      const upCount = withGain.filter((row) => row.gainPct > 0.05).length;
      const downCount = withGain.filter((row) => row.gainPct < -0.05).length;
      const best = withGain.reduce((a, b) => (b.gainPct > a.gainPct ? b : a));
      const worst = withGain.reduce((a, b) => (b.gainPct < a.gainPct ? b : a));
      const parts = [`${upCount} up, ${downCount} down`];
      parts.push(`top winner ${best.symbol} (${best.gainPct >= 0 ? "+" : ""}${best.gainPct.toFixed(1)}%)`);
      if (worst.symbol !== best.symbol) {
        parts.push(`weakest ${worst.symbol} (${worst.gainPct >= 0 ? "+" : ""}${worst.gainPct.toFixed(1)}%)`);
      }
      lines.push(`- Financial > Portfolio Movers: ${parts.join("; ")}`);
    }
  }

  // 3. Investor risk profile / persona & saved portfolio score (RAM-only summary, zero personal identifiers)
  const profileObj =
    fin.profile && typeof fin.profile === "object" && !Array.isArray(fin.profile)
      ? (fin.profile as Record<string, unknown>)
      : null;
  const rawRiskProfile = readString(
    profileObj?.risk_profile ?? profileObj?.risk_tolerance ?? fin.risk_profile ?? fin.risk_tolerance,
  );
  if (rawRiskProfile) {
    lines.push(`- Financial > Investor Profile: ${titleize(rawRiskProfile)}`);
  }

  const savedReview =
    fin.portfolio_review && typeof fin.portfolio_review === "object" && !Array.isArray(fin.portfolio_review)
      ? (fin.portfolio_review as Record<string, unknown>)
      : null;
  if (savedReview && typeof savedReview.score === "number" && Number.isFinite(savedReview.score)) {
    const takeaway = compactText(savedReview.takeaway, 120);
    lines.push(
      `- Financial > Portfolio Health Score: ${Math.round(savedReview.score)}/100${takeaway ? ` (${takeaway})` : ""}`,
    );
  }

  // 4. Recent saved Kai stock debate verdicts (up to 5 latest tickers)
  const rawHistory = fin.analysis_history;
  const verdictRows: { ticker: string; decision: string; confidence: number | null; ts: string }[] = [];
  if (rawHistory && typeof rawHistory === "object" && !Array.isArray(rawHistory)) {
    for (const [key, val] of Object.entries(rawHistory as Record<string, unknown>)) {
      const latest = Array.isArray(val) ? val[0] : val;
      if (!latest || typeof latest !== "object") continue;
      const entry = latest as Record<string, unknown>;
      const ticker = readString(entry.ticker || key).toUpperCase();
      const decision = readString(entry.decision).toUpperCase();
      if (!/^[A-Z0-9.\-]{1,10}$/.test(ticker) || !decision) continue;
      const confRaw = typeof entry.confidence === "number" && Number.isFinite(entry.confidence) ? entry.confidence : null;
      const confPct = confRaw !== null ? Math.round(confRaw <= 1 ? confRaw * 100 : confRaw) : null;
      const ts = readString(entry.timestamp).slice(0, 10);
      verdictRows.push({ ticker, decision, confidence: confPct, ts });
    }
  }
  if (verdictRows.length > 0) {
    const formattedVerdicts = verdictRows
      .sort((a, b) => b.ts.localeCompare(a.ts))
      .slice(0, 5)
      .map(
        (v) =>
          `${v.ticker} ${v.decision}${v.confidence !== null ? ` (${v.confidence}%` + (v.ts ? `, ${v.ts})` : ")") : v.ts ? ` (${v.ts})` : ""}`,
      );
    lines.push(`- Financial > Saved Stock Analyses: ${formattedVerdicts.join("; ")}`);
  }

  if (lines.length === 0) return "";
  return `## Consented Financial Summary\n${lines.join("\n").slice(0, 1500)}`;
}

function withConsentedFinancialSummary(userId: string, context: AgentPkmContext): AgentPkmContext {
  try {
    const peekedFinancial = PkmDomainResourceService.peek({
      userId,
      domain: "financial",
    })?.data?.data;
    const block = formatConsentedFinancialSummary(peekedFinancial);
    if (!block) return context;
    return {
      ...context,
      text: context.text ? `${context.text}\n\n${block}` : block,
    };
  } catch {
    return context;
  }
}

function withLiveMirrorFacts(userId: string, vaultEpoch: number, context: AgentPkmContext): AgentPkmContext {
  let packet: LiveMirrorFactsPacket;
  try {
    packet = buildLiveMirrorFactsPacket({
      expectedOwnerId: userId,
      currentVaultEpoch: vaultEpoch,
      view: peekLiveMirror(userId),
      budgetChars: liveMirrorPacketBudget(context.text.length),
      now: Date.now(),
    });
  } catch {
    return context;
  }
  return {
    ...context,
    text: appendLiveMirrorPacket(context.text, packet.text),
    liveMirror: { shownFacts: packet.shownFacts, omittedFacts: packet.omittedFacts },
  };
}

export async function loadAgentPkmContext(params: {
  userId: string;
  vaultOwnerToken: string;
  vaultKey?: string | null;
  message?: string;
  forceRefresh?: boolean;
  maxChars?: number;
  /** Deprecated compatibility flag. It yields no memory, never metadata. */
  metadataOnly?: boolean;
  /**
   * Personal-memory requests fail closed until the decrypted Soul is available.
   */
  requireDecrypted?: boolean;
  /** V1 chat uses only the complete Markdown LTM, without legacy recall packets. */
  markdownOnly?: boolean;
}): Promise<AgentPkmContext> {
  if (params.requireDecrypted && (!params.vaultKey || params.metadataOnly)) {
    throw new AgentPkmContextNotReadyError(
      "Unlock your vault before asking Agent about your private memory."
    );
  }

  if (params.vaultKey && !params.metadataOnly) {
    const vaultEpoch = snapshotVaultSessionEpoch();
    const memoryGeneration = snapshotMarkdownMemoryGeneration();
    try {
      const cachedMarkdown = peekMarkdownMemory(params.userId);
      const markdownMemory = cachedMarkdown && !params.forceRefresh
        ? cachedMarkdown
        : (await loadMarkdownMemory({
              userId: params.userId,
              vaultKey: params.vaultKey,
              vaultOwnerToken: params.vaultOwnerToken,
              forceRefresh: params.forceRefresh,
            }));
      if (
        !isVaultSessionEpochCurrent(vaultEpoch) ||
        !isMarkdownMemoryGenerationCurrent(memoryGeneration)
      ) {
        return { text: "", domains: [], totalAttributes: 0, updatedAt: null };
      }
      if (markdownMemory) {
        if (!shouldSkipReviewerBackgroundWritesForAutomation()) await recoverMarkdownMemorySync({ userId: params.userId, vaultKey: params.vaultKey, vaultOwnerToken: params.vaultOwnerToken,
          beforeEffect: async () => { if (shouldSkipReviewerBackgroundWritesForAutomation()) throw new DOMException("Background memory recovery cancelled", "AbortError"); } });
        if (!isVaultSessionEpochCurrent(vaultEpoch) || !isMarkdownMemoryGenerationCurrent(memoryGeneration))
          return { text: "", domains: [], totalAttributes: 0, updatedAt: null };
        // Settings ride in the closed style field, never as recalled identity.
        const style = await PkmDomainResourceService.getStaleFirst({
          userId: params.userId, domain: OWNER_STYLE_DOMAIN,
          vaultKey: params.vaultKey, vaultOwnerToken: params.vaultOwnerToken,
          forceRefresh: params.forceRefresh, backgroundRefresh: false,
        }).catch(() => null);
        if (!isVaultSessionEpochCurrent(vaultEpoch) || !isMarkdownMemoryGenerationCurrent(memoryGeneration))
          return { text: "", domains: [], totalAttributes: 0, updatedAt: null };
        const base = {
          ...markdownMemoryToAgentContext(peekMarkdownMemory(params.userId) ?? markdownMemory),
          communicationPreferences: ownerStyleRequestField(ownerStyleFromIdentityDomain(style?.data)),
        };
        const context = params.markdownOnly
          ? base
          : withLiveMirrorFacts(params.userId, vaultEpoch, withConsentedFinancialSummary(params.userId, base));
        if (!isVaultSessionEpochCurrent(vaultEpoch) || !isMarkdownMemoryGenerationCurrent(memoryGeneration))
          return { text: "", domains: [], totalAttributes: 0, updatedAt: null };
        return context;
      }

      if (params.requireDecrypted) {
        throw new AgentPkmContextNotReadyError(
          "Your private memory is still preparing. Please try again in a moment."
        );
      }
      return {
        text: "",
        domains: [],
        totalAttributes: 0,
        updatedAt: null,
      };
    } catch (error) {
      if (error instanceof AgentPkmContextNotReadyError) {
        throw error;
      }
      if (params.requireDecrypted) {
        throw new AgentPkmContextNotReadyError(
          "Your private memory could not be loaded. Please try again in a moment."
        );
      }
      return {
        text: "",
        domains: [],
        totalAttributes: 0,
        updatedAt: null,
      };
    }
  }
  if (params.requireDecrypted) {
    throw new AgentPkmContextNotReadyError(
      "Unlock your vault before asking Agent about your private memory."
    );
  }
  // Metadata and structured specialist records are not One's memory. Locked
  // callers get no personal context; only the unlocked Soul.md may supply it.
  return { text: "", domains: [], totalAttributes: 0, updatedAt: null };
}

/** Legacy specialist compatibility. One chat does not read this index. */
export function peekReceiptMemoryIndex(params: {
  userId: string;
}): ReceiptCanonicalIndex | null {
  return AgentPkmContextStore.peekReceiptIndex(params.userId);
}

export function peekAgentPkmContext(params: {
  userId: string;
  message?: string;
  maxChars?: number;
  markdownOnly?: boolean;
}): AgentPkmContext | null {
  const markdownMemory = peekMarkdownMemory(params.userId);
  if (!markdownMemory) return null;
  const vaultEpoch = snapshotVaultSessionEpoch();
  const base = {
    ...markdownMemoryToAgentContext(markdownMemory),
    communicationPreferences: ownerStyleRequestField(ownerStyleFromIdentityDomain(
      PkmDomainResourceService.peek({ userId: params.userId, domain: OWNER_STYLE_DOMAIN })?.data?.data,
    )),
  };
  const context = params.markdownOnly
    ? base
    : withLiveMirrorFacts(params.userId, vaultEpoch, withConsentedFinancialSummary(params.userId, base));
  return isVaultSessionEpochCurrent(vaultEpoch) ? context : null;
}

export function warmAgentPkmContext(params: {
  userId: string;
  vaultOwnerToken: string;
  vaultKey?: string | null;
}): Promise<void> {
  if (!params.vaultKey) return Promise.resolve();

  const existing = agentPkmWarmups.get(params.userId);
  if (existing) return existing;

  // Soul.md is deliberately loaded once at unlock and stays only
  // in browser RAM. Every subsequent One turn reads this same working set.
  const warmup = loadAgentPkmContext({
    userId: params.userId,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
  })
    .then(() => undefined)
    .finally(() => {
      if (agentPkmWarmups.get(params.userId) === warmup) {
        agentPkmWarmups.delete(params.userId);
      }
    });
  agentPkmWarmups.set(params.userId, warmup);
  return warmup;
}

export function clearAgentPkmContext(userId?: string, options: { preserveMarkdown?: boolean } = {}): void {
  if (userId) {
    agentPkmWarmups.delete(userId);
  } else {
    agentPkmWarmups.clear();
  }
  if (!options.preserveMarkdown) clearMarkdownMemory(userId);
  AgentPkmContextStore.clear(userId);
}

export function formatAgentPkmSaveSummary(result: AgentPkmSaveResult): string {
  if (result.saved === 0) {
    return result.failed > 0
      ? "One could not save that memory."
      : "No memory was saved for this message.";
  }
  const saved = result.results.filter((entry) => entry.success);
  const locations = Array.from(
    new Set(
      saved
        .map((entry) => formatPkmLocation(entry.domain, entry.scope))
        .filter(Boolean)
    )
  );
  const posture = saved[0]?.sharingPosture;
  const locationText = locations.length > 0 ? `Saved in ${locations.join(", ")}.` : "Saved to your memory.";
  return `${locationText}${posture ? ` ${posture}` : ""}`;
}
