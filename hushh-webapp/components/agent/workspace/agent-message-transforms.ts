import { compactActivityReceipts, type CompactActivityReceipt } from "@/lib/agent/compact-activity-receipt";
import type { A2uiSurfaces } from "@/lib/a2ui/surface-store";
import type { AlwaysAllowCategory } from "@/lib/agent/approval-policy";
import type { ChatPlanningOutcome } from "@/components/agent/chat-planning-preview";
import type { ChatActionCard } from "@/lib/agent/chat-action-cards";
import type { NextAction } from "@/lib/agent/follow-up-suggestions";
import { legacyCalendarProposalPayload } from "@/lib/agent/calendar-proposal-review";
import type { MeetingSelection } from "@/lib/services/calendar-insights-service";
import type { AgentPkmCaptureStatus } from "@/lib/agent/agent-pkm-capture-runtime";
import type {
  EmailDeliveryHistoryItem,
} from "@/components/agent/email-delivery-history-card";
import {
  parseEmailDraftToolResult,
  type ClearedEmailDraftField,
  type EmailDraftPrimaryAction,
  type GmailSendReadiness,
} from "@/lib/agent/email-draft-tool-result";
import {
  scopeItemFromPendingConsent,
  type ConsentScopeItem,
} from "@/lib/consent/consent-scope-items";
import {
  normalizePendingConsentCardStatus,
  type OneStreamEventItem,
  type OneStreamEventKind,
  type OneStreamEventStatus,
  type PendingConsentCardStatus,
  type SpecialistConsentActionItem,
  type SpecialistPendingConsentRequestItem,
} from "@/components/agent/specialist-directive-card";
import {
  canonicalAdkToolBadge,
  connectorBrandForTool,
  agentActivityIconForTool,
  isRoutineReadinessTool,
  type AgentVisibleStreamEvent,
  type AgentVisibleStreamStatus,
} from "@/components/agent/agent-turn-stream-panel";
import type { DriveCompilationUiState } from "@/lib/agent/drive-batch-progress";
import { foldSubmittedRequestReceipts } from "@/lib/agent/consent-continuation";
import { wireOutcomeForSentLabel } from "@/lib/consent/open-granted-person-information";
import { parseChatTimestamp, safeIsoTimestamp } from "@/lib/agent/chat-time-separators";
import { parseAgentActivityExperience, type AgentStructuredExperience, type AgentStructuredExperienceWithPresentation } from "@/lib/agent/agui-structured-experiences";
import type { AgentPkmContext } from "@/lib/agent/agent-pkm-memory";
import { parseStoredTextAttachments, type AgentTextAttachment } from "@/lib/agent/large-text-attachment";
import type { QueuedAgentPrompt } from "@/lib/agent/agent-chat-prompt-queue";
import type { AgentMessageReaction } from "@/lib/agent/agent-message-reaction";
import type { McpReviewActivityOutcome } from "@/components/agent/mcp-call-review-card";
import type { PendingConsent } from "@/lib/consent/use-consent-actions";
import { formatConsentDeclineUndoMessage } from "@/lib/consent/consent-decision-contract";
import { ConsentCenterService, type PendingConsentLookupItem } from "@/lib/services/consent-center-service";
import { trackEvent } from "@/lib/observability/client";
import { getAgentThoughtSummary } from "@/lib/agent/agent-thought-summary-store";
import {
  isOwnerPodConnectionError,
  OWNER_POD_CONNECTION_ERROR_MESSAGE,
} from "@/lib/services/owner-pod-crypto";
import {
  AGENT_CHAT_STREAM_LOST_ERROR,
  AgentChatStreamLostError,
  getLostAgentTurnOutcome,
  parseRestoredTurnActivity,
  type AgentChatConsentAccess,
  type AgentChatMessage as StoredAgentChatMessage,
  type AgentChatToolEvent,
  type AgentSource,
  type PendingEmailDraftContext,
  type SpecialistDirectiveEvent,
} from "@/lib/services/agent-chat-client";
import type { EmailDraft } from "@/lib/services/email-delivery-service";
import type { WalletCardSecrets, WalletCardSummary } from "@/lib/services/wallet-service";
import type { KeptSecretRef } from "@/components/secrets/secret-capture-card";

// Every memory capture job ends. Automatic and explicit captures both use
// semantic preparation; an explicit owner save may pause and resume.
export const AGENT_PKM_CAPTURE_DEADLINE_MS = 4 * 60_000;
export const AGENT_PKM_EXPLICIT_SAVE_DEADLINE_MS = 8 * 60_000;

import type { MainLocationProposal } from "@/lib/agent/main-chat-location-contract";
import type { AgentMediaAttachment } from "@/lib/agent/chat-attachments";
import type { CalendarUndo } from "@/lib/agent/calendar-undo";
import type { GmailUndo } from "@/lib/agent/gmail-mailbox-directive-runtime";
import type { ConnectorContinuationWirePayload } from "@/lib/connections/connector-adapter-registry";
import type { LocationConversationScope } from "@/lib/agent/main-chat-location-conversation";

export type AgentMessage = {
  compactActivityReceipts?: CompactActivityReceipt[];
  // Live transcript only: what the owner did with a planning card, for this unlock.
  planningActivity?: { ownerId: string; unlock: number; outcomes: ChatPlanningOutcome[] };
  /** Cards this answer offered that still wait on the owner, live or restored. */
  actionCards?: ChatActionCard[];
  /** The person asked for a file, so a list in this answer can be downloaded. */
  fileOffered?: true;
  locationChatProposal?: MainLocationProposal;
  locationChatProposals?: MainLocationProposal[];
  locationChatText?: string;
  /** What the Location card is still asking, when this message says something else about it. */
  locationQuestion?: string;
  locationTextScope?: LocationConversationScope;
  locationSettlement?: { title?: string; status: string };
  locationReplyFor?: string;
  locationComposerProposal?: boolean;
  id: string;
  calendarMeeting?: MeetingSelection;
  presentation?: "calendar";
  liveFinancePreview?: boolean;
  /**
   * The server's id for this answer (ADK event id), set when the run's closing
   * snapshot arrives. Ratings key on this, so a thumbs given during the live
   * turn matches the same reply after a reload and joins to its turn.
   */
  serverMessageId?: string;
  /** Request ids of this turn, one per attempt, so a live turn can be deleted before a reload. */
  turnRunIds?: string[];
  role: "user" | "assistant";
  text: string;
  /** Pasted text sent with a user turn: rendered as a chip, never as `text`. */
  attachments?: AgentTextAttachment[];
  /** Encrypted staged media/files sent with a user turn (compact handles only). */
  mediaAttachments?: AgentMediaAttachment[];
  timestamp: string;
  /**
   * When the message was sent or created (epoch ms): the live send moment or
   * the restored row's `created_at`. Absent when unknown; never guessed.
   */
  sentAtMs?: number;
  status?: "streaming" | "done" | "error";
  ephemeral?: boolean;
  restoredFromHistory?: boolean;
  memoryCapture?: AgentPkmCaptureStatus;
  receiptPrivate?: {
    ownerId: string;
    vaultEpoch: number;
    conversationId: string | null;
    expiresAt: number;
    liveFinancePreview?: boolean;
    presentation?: "calendar";
    kind?: "portfolio" | "account";
  };
  receiptRedacted?: boolean;
  kind?: "selection";
  /** Sent while One was working and taken into that reply at its next step. */
  queuedPlacement?: "joined";
  /** Session-only source handle for the owner-selected Gmail KYC request. */
  gmailInformationRequestWorkflowId?: string;
  // Calendar proposal status is already a bounded confirmation/result. Keep
  // that one message on the regular assistant surface instead of wrapping it
  // in the generic turn stream panel.
  renderAsPlainAssistantMessage?: boolean;
  specialistDirective?: SpecialistDirectiveEvent | null;
  /** The confirmed action behind this message ran and succeeded. Never set from One's words. */
  actionReceipt?: "completed";
  /** What kind of action it was; see `lib/agent/action-lifecycle.ts`. */
  actionArea?: string;
  /** Sent without asking because of this "Always allow" choice. Shown with a way to turn it off. */
  autoAllowed?: AlwaysAllowCategory;
  /** The Calendar change this line reports can still be put back with one tap. */
  calendarUndo?: CalendarUndo;
  /** One tap puts the emails this message says were changed back as they were. */
  gmailUndo?: GmailUndo;
  /** The owner's calendar changed after the schedule in this message was read. */
  calendarOutdated?: boolean;
  streamEvents?: AgentVisibleStreamEvent[];
  sources?: AgentSource[];
  calendarReplyLookup?: unknown;
  structuredExperience?: AgentStructuredExperience | null;
  structuredExperiences?: AgentStructuredExperienceEntry[];
  nativeSurfaces?: A2uiSurfaces;
  driveCompilation?: DriveCompilationUiState;
  /** Provider-authored thought summary (`husshThoughtSummary: true`) when generated. */
  thinkingSummary?: string;
  /** True while the model is actively streaming thought summary chunks. */
  isThinkingStreaming?: boolean;
  /** End of this text segment, independent of receipts and action readiness. */
  textSettled?: boolean;
  /** Why a partial answer stopped, shown below the text that did arrive. */
  errorNotice?: string;
  /** The stream was lost, not the turn: Retry checks history before resending. */
  lostTurn?: AgentLostTurn;
  /** The server may still be executing this request. Never offer a blind replay. */
  stopUnconfirmed?: boolean;
  /** One's 2-3 next questions for this answer; in memory only, shown while it is latest. */
  followUps?: NextAction[];
  reaction?: AgentMessageReaction | null;
  /**
   * The information request this outcome chip or continuation answer belongs
   * to. Set live when the turn starts; restored from history metadata
   * (`metadata.consentBundleId`) when the server tags it.
   */
  consentBundleId?: string;
  /** Client-only optimistic tag cleared when authoritative server history confirms no consent linkage. */
  optimisticConsentBundleId?: string;
  /** The outcome chip's words for the person; the message text stays the fixed sent label. */
  consentChipText?: string;
  /** The server already hid this answer because the sharing it used ended. */
  consentAccessEnded?: boolean;
  /** Whose shared information this answer used (`metadata.consentAccess`), names and labels only. */
  consentAccess?: AgentChatConsentAccess;
  /** Typed hidden continuation user turn (suppressed in live and cached transcripts). */
  hiddenContinuation?: boolean;
};

export type AgentLostTurn = { conversationId: string; startedAtMs: number };

/** Replace only this answer; independent consent and delivery receipts survive. */
export function replaceAssistantResponse(
  messages: AgentMessage[],
  messageId: string,
  replacement: AgentMessage,
): AgentMessage[] {
  const index = messages.findIndex(message => message.id === messageId && message.role === "assistant");
  if (index < 0) return [...messages, replacement];
  return messages.map((message, position) => position === index ? replacement : message);
}

/** Remember which request carried this turn, on the reply and the message above it. */
export function withTurnRunId(messages: AgentMessage[], assistantId: string, runId: string): AgentMessage[] {
  const reply = messages.findIndex((message) => message.id === assistantId);
  if (reply < 0) return messages;
  let first = reply;
  // Queued messages sent together carry the same turn in their ids.
  const turn = messages[reply - 1]?.role === "user" ? messages[reply - 1]!.id.replace(/-user(?:-\d+)?$/, "") : "";
  while (messages[first - 1]?.role === "user" && (first === reply || messages[first - 1]!.id.startsWith(`${turn}-user-`))) first -= 1;
  return messages.map((message, at) => at < first || at > reply ? message
    : { ...message, turnRunIds: [...new Set([...(message.turnRunIds ?? []), runId])] });
}

export type ResponseRetryGuard = {
  messageId: string;
  busy: boolean;
  emailDeliveries?: readonly Pick<EmailDeliveryTimelineItem, "anchorMessageId" | "status">[];
};

export function canRetryResponse(input: ResponseRetryGuard): boolean {
  return !input.busy && !input.emailDeliveries?.some(item => item.status === "sending" ||
    (item.anchorMessageId === input.messageId && item.status === "outcome_unknown"));
}

/** Retire proposals, never operations or another response's presentation. */
export function retireRetriedResponsePresentation(input: ResponseRetryGuard & {
  specialistMessageId?: string | null;
  emailDraftMessageId: string | null;
  retireSpecialist: () => void;
  retireEmailDraft: () => void;
}): boolean {
  if (!canRetryResponse(input)) return false;
  if (input.specialistMessageId === input.messageId) input.retireSpecialist();
  if (input.emailDraftMessageId === input.messageId) input.retireEmailDraft();
  return true;
}

export const EMPTY_CONSENT_OUTCOMES: Readonly<Record<string, string>> = Object.freeze({});

/** How a follow-up turn ended; a consent answer another device already gave is settled, not failed. */
export type FollowUpTurnResult = "answered" | "continued_elsewhere" | "failed";

/** Short inline notice under a partial answer whose connection was lost. */
export const AGENT_PARTIAL_ANSWER_LOST_NOTICE = "Connection lost before One finished.";

/**
 * Settle an assistant bubble as failed. With no text yet the reason is the
 * message; with a partial answer the text stays and the reason shows as a
 * short notice below it, so the person knows why it stopped. Idempotent: the
 * stream's error callback and the thrown error both land here for one failure.
 */
export function settleAssistantMessageError<T extends AgentMessage>(
  current: T,
  reason: string,
  error?: unknown,
): T {
  const lostTurn = error instanceof AgentChatStreamLostError
    ? { conversationId: error.conversationId, startedAtMs: error.startedAtMs }
    : current.lostTurn;
  if (current.status === "error") return lostTurn ? { ...current, lostTurn } : current;
  const safeReason = isOwnerPodConnectionError(error, reason)
    ? OWNER_POD_CONNECTION_ERROR_MESSAGE
    : reason;
  const partial = current.text.trim().length > 0;
  return {
    ...current,
    text: partial ? current.text : safeReason,
    ...(partial
      ? {
          errorNotice:
            safeReason === AGENT_CHAT_STREAM_LOST_ERROR
              ? AGENT_PARTIAL_ANSWER_LOST_NOTICE
              : safeReason,
        }
      : {}),
    ...(lostTurn ? { lostTurn } : {}),
    status: "error",
    isThinkingStreaming: false,
    streamEvents: settleVisibleStreamEvents(current.streamEvents, "error"),
  };
}

export type LostTurnRetryPlan = "rerun" | "restore" | "reattach";

/**
 * Before a lost turn is sent again, ask history where it stands: an answer the
 * server already saved is shown ("restore"), a turn still running is waited on
 * ("reattach"), and only a turn that never finished is sent again ("rerun").
 * An unreadable history falls back to today's resend.
 */
export async function planLostTurnRetry(input: {
  lostTurn: AgentLostTurn | undefined;
  retryText: string;
  vaultOwnerToken: string | null;
  vaultKey: string | null;
}): Promise<LostTurnRetryPlan> {
  if (!input.lostTurn || !input.vaultOwnerToken || !input.vaultKey) return "rerun";
  try {
    const outcome = await getLostAgentTurnOutcome({
      conversationId: input.lostTurn.conversationId,
      userMessage: input.retryText,
      vaultOwnerToken: input.vaultOwnerToken,
      vaultKey: input.vaultKey,
    });
    return outcome === "answered" ? "restore" : outcome === "pending" ? "reattach" : "rerun";
  } catch {
    return "rerun";
  }
}

export type AgentStructuredExperienceEntry = {
  id: string;
  experience: AgentStructuredExperienceWithPresentation;
};

/**
 * Upsert a transport-identified AGUI card without silently dropping earlier
 * cards from the same turn. The server may emit several distinct activities;
 * only a repeated identity is a revision of an existing card.
 */
export function upsertAgentStructuredExperience(
  current: readonly AgentStructuredExperienceEntry[],
  id: string,
  experience: AgentStructuredExperienceWithPresentation,
): AgentStructuredExperienceEntry[] {
  const existingIndex = current.findIndex((entry) => entry.id === id);
  if (existingIndex < 0) {
    return [...current, { id, experience }];
  }
  return current.map((entry, index) =>
    index === existingIndex ? { id, experience } : entry,
  );
}

export type EmailDeliveryTimelineItem = EmailDeliveryHistoryItem & {
  anchorMessageId: string | null;
  /** Where this chat kept its words, so trying again puts them back there. */
  slot?: number;
  /** The answer its words came from, so deleting that answer deletes them here too. */
  from?: readonly string[];
  /** Opened from Mail, so a draft that comes back still offers the way back. */
  fromMail?: boolean;
  /** The id of the card it was sent from, so a draft that comes back is still that card. */
  cardRef?: string;
};

export type AgentDebugEvent = {
  id: string;
  turnId: string;
  timestamp: string;
  event: string;
  payload: unknown;
};

export type QueuedWorkspaceOperation = {
  id: string;
  prompt?: QueuedAgentPrompt;
  /** Receives the operation as it is when dequeued, so an edited prompt sends its edit. */
  run: (current: QueuedWorkspaceOperation) => Promise<void>;
};

export function upsertVisibleStreamEvent(
  events: AgentVisibleStreamEvent[] | undefined,
  event: AgentVisibleStreamEvent,
): AgentVisibleStreamEvent[] {
  const current = events ?? [];
  const existingIndex = current.findIndex((item) => item.id === event.id);
  if (existingIndex >= 0) {
    const prior = current[existingIndex]!;
    return current.map((item, index) =>
      index === existingIndex ? {
        ...event,
        createdAtMs: prior.createdAtMs,
        ...(event.status !== "running"
          ? { durationMs: Math.max(0, event.createdAtMs - prior.createdAtMs) }
          : {}),
      } : item,
    );
  }
  return [...current, event].slice(-32);
}

export function settleVisibleStreamEvents(
  events: AgentVisibleStreamEvent[] | undefined,
  status: Extract<AgentVisibleStreamStatus, "done" | "blocked" | "error">,
): AgentVisibleStreamEvent[] {
  return (events ?? []).map((event) => {
    if (event.status !== "running") return event;
    if (event.batchProgress) {
      return {
        ...event,
        status: status === "error" ? "error" as const : "blocked" as const,
        message: "Document batch stopped before completion.",
      };
    }
    return {
      ...event,
      status,
      durationMs: Math.max(0, Date.now() - event.createdAtMs),
    };
  });
}

/**
 * A browser review failure has no server tool-result event to replace its
 * Activity rows. Settle only the opaque ids that emitted this review, never a
 * different pending call, and never promise that a post-receipt result did not
 * reach the provider.
 */
export function settleMcpReviewActivity(
  events: AgentVisibleStreamEvent[] | undefined,
  activityIds: readonly string[] | undefined,
  outcome: McpReviewActivityOutcome,
): AgentVisibleStreamEvent[] | undefined {
  if (!events || !activityIds?.length) return events;
  const ids = new Set(activityIds);
  const presentation: Record<McpReviewActivityOutcome, {
    status: Extract<AgentVisibleStreamStatus, "blocked" | "error">;
    tag: string;
    message: string;
  }> = {
    unavailable: {
      status: "error",
      tag: "Unavailable",
      message: "Connector review unavailable. No change was sent.",
    },
    expired: {
      status: "blocked",
      tag: "Expired",
      message: "Review expired. No change was sent.",
    },
    unknown: {
      status: "error",
      tag: "Check status",
      message: "Connector outcome could not be verified. Check the connector before trying again.",
    },
  };
  const next = presentation[outcome];
  return events.map((event) =>
    ids.has(event.id) && (event.status === "running" || event.status === "waiting")
      ? {
          ...event,
          ...next,
          durationMs: Math.max(0, Date.now() - event.createdAtMs),
        }
      : event,
  );
}

export function stopDriveCompilationProgress(
  events: AgentVisibleStreamEvent[] | undefined,
): AgentVisibleStreamEvent[] | undefined {
  return events?.map((event) => event.batchProgress && event.status === "running"
    ? { ...event, status: "blocked" as const,
        message: "Document batch stopped before completion." }
    : event);
}

export function clearDriveCompilationFromMessages(messages: AgentMessage[]): AgentMessage[] {
  if (!messages.some((message) => message.driveCompilation)) return messages;
  return messages.map((message) => message.driveCompilation
    ? { ...message, driveCompilation: undefined,
        streamEvents: stopDriveCompilationProgress(message.streamEvents) }
    : message);
}

/**
 * Inline secure card widget in the chat surface. The decrypted values live
 * only in this client state; they are never written into messages, model
 * context, history, or telemetry.
 */
export type AgentWalletWidget =
  | { id: string; anchorMessageId?: string; kind: "add" }
  /** Secrets the device guard kept from an outgoing turn: ids and labels only. */
  | { id: string; anchorMessageId?: string; kind: "secrets"; items: KeptSecretRef[] }
  /** A password typed into chat: the secure save card. The password itself is handed to the card in memory, never kept here. */
  | { id: string; anchorMessageId?: string; kind: "login_save"; offerId: string; website: string }
  | { id: string; anchorMessageId?: string; kind: "list"; summaries: WalletCardSummary[]; choose?: boolean }
  | {
      id: string;
      anchorMessageId?: string;
      kind: "reveal";
      summary: WalletCardSummary;
      secrets: WalletCardSecrets;
    };

export type AgentTurnSource = "typed";
export type AgentRunTurnOptions = {
  source: AgentTurnSource;
  /**
   * When the owner sent this. Only set for text from the message box, so a suggestion, a
   * quoted message or a turn the app started can never answer a card.
   */
  typedAtMs?: number;
  directLocationComposer?: boolean;
  locationShareSubmission?: symbol;
  calendarMeeting?: MeetingSelection;
  timeZoneOverride?: string;
  personSelectionHandle?: string;
  gmailInformationRequestWorkflowId?: string;
  driveSearchSelection?: { jobId: string; position: number };
  kycInformationSaveConfirmed?: boolean;
  appendUserMessage?: boolean;
  reactionUserMessageId?: string;
  replaceAssistantMessageId?: string | null;
  deferPkmContext?: boolean;
  /** Pasted text sent as separate document parts beside the typed text. */
  attachments?: AgentTextAttachment[];
  /** Encrypted staged media/files sent via out-of-band pod staging handles. */
  mediaAttachments?: AgentMediaAttachment[];
  /** Typed hidden connector continuation envelope forwarded to server admission. */
  connectorContinuation?: ConnectorContinuationWirePayload;
  /**
   * Queued messages sent together as this one turn, in order. Each shows as
   * its own bubble; the first one's id identifies the turn's message.
   */
  queuedPrompts?: QueuedAgentPrompt[];
  /**
   * The queued prompt already shown as the person's sent bubble; the turn
   * writes its user row under that bubble's id and retires the bubble.
   */
  outgoingPromptId?: string;
};

export type ConsentRequiredDirectivePayload = {
  kind: "consent_required";
  agentId?: string;
  requiredScope?: string;
  reason?: string;
};

export type ConsentActionsDirectivePayload = {
  kind: "consent_actions";
  items: SpecialistConsentActionItem[];
};

export type PendingConsentRequestDirectivePayload = {
  kind: "pending_consent_request";
  item: SpecialistPendingConsentRequestItem;
};

export type OneStreamEventDirectivePayload = {
  kind: "one_stream_event";
  item: OneStreamEventItem;
};

/**
 * Which agent this workspace is showing.
 *
 * Two agents, two transcripts, never one. Puppy One answers on the owner's own
 * machine with its own model and its own memory; One answers in the cloud.
 * Merging their turns would leave a transcript that cannot say where any given
 * answer came from, which is the one thing this surface must always be able to
 * say (`docs/architecture/ai/puppy-one-on-device.md`). So this switches which
 * transcript is on screen and nothing else: no message, no conversation and no
 * history row ever crosses between them.
 */
export type AgentChatSurface = "one" | "puppy";

export type AgentChatWorkspaceProps = {
  className?: string;
};

export const AGENT_GREETING =
  "Hi, I'm Agent One. Ask me about your markets, portfolio, memories, or consent workflows.";
export const AGENT_GREETING_TIMESTAMP = "Just now";
export const EMPTY_PKM_CONTEXT: AgentPkmContext = {
  text: "",
  domains: [],
  totalAttributes: 0,
  updatedAt: null,
};
// Sent to One when memory.md could not be read, so it never claims nothing is saved.
export const MEMORY_UNAVAILABLE_FOR_TURN = "memory.md status: could not be read for this turn; its contents are unknown, not empty.";

export function toPkmFactCountBucket(
  count: number,
): "none" | "1_9" | "10_49" | "50_249" | "250_plus" {
  if (count <= 0) return "none";
  if (count < 10) return "1_9";
  if (count < 50) return "10_49";
  if (count < 250) return "50_249";
  return "250_plus";
}

/** Ambient capture is silent in chat; its failures stay countable here. */
export function trackAmbientPkmCaptureFailure(): void {
  trackEvent("agent_pkm_save_confirmation_completed", {
    route_id: "agent", result: "error", saved_count_bucket: toPkmFactCountBucket(0),
    failed_count_bucket: toPkmFactCountBucket(1), has_active_recipients: false,
  });
}

export function isSilentMemoryToolEvent(event: AgentChatToolEvent): boolean {
  return event.actionId === "pkm.add" || event.raw?.toolName === "add_to_pkm";
}

export const AGENT_STREAM_RENDER_FRAME_MS = 16;

export function getConsentRequiredPayload(
  event: SpecialistDirectiveEvent | null,
): ConsentRequiredDirectivePayload | null {
  if (!event || event.directive.kind !== "prompt") return null;
  const payload = event.directive.payload as Record<string, unknown>;
  if (payload.kind !== "consent_required") return null;
  return {
    kind: "consent_required",
    agentId:
      typeof payload.agentId === "string"
        ? payload.agentId
        : event.delegateAgentId,
    requiredScope:
      typeof payload.requiredScope === "string" ? payload.requiredScope : "",
    reason: typeof payload.reason === "string" ? payload.reason : undefined,
  };
}

export function getGmailEmailDraftPayload(
  event: AgentChatToolEvent | null,
): {
  instruction: string;
  driveFileId: string | null;
  initialDraft: EmailDraft | null;
  gmailSend: GmailSendReadiness | null;
  primaryAction?: EmailDraftPrimaryAction;
  draftOnly?: boolean;
  allowSend?: boolean;
  scheduledSendAt?: string | null;
  scheduledSendDisplay?: string | null;
  credentialWarning?: boolean;
  cleared?: ClearedEmailDraftField[];
  /** One said whether this is one more email (true) or takes the open one's place (false). */
  another?: boolean;
  /** The card the server put it on: an open one it rewrites, or a new one. */
  cardRef?: string;
} | null {
  if (
    !event ||
    (event.raw.toolName !== "open_gmail_email_draft" &&
      event.raw.toolName !== "open_gmail_forward_draft")
  ) return null;
  // A refusal opens no card; an event without a result (an older server) still does.
  const result = parseEmailDraftToolResult(event.raw.result);
  if (result && result.status !== "draft_opened") return null;
  let rawResultRecord: Record<string, unknown> | null = null;
  if (typeof event.raw.result === "string") {
    try {
      const parsed = JSON.parse(event.raw.result) as unknown;
      rawResultRecord =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
    } catch {
      rawResultRecord = null;
    }
  } else if (
    event.raw.result &&
    typeof event.raw.result === "object" &&
    !Array.isArray(event.raw.result)
  ) {
    rawResultRecord = event.raw.result as Record<string, unknown>;
  }
  const rawAffordances =
    rawResultRecord?.affordances &&
    typeof rawResultRecord.affordances === "object" &&
    !Array.isArray(rawResultRecord.affordances)
      ? (rawResultRecord.affordances as Record<string, unknown>)
      : null;
  const affordanceAllowSend =
    typeof rawResultRecord?.allow_send === "boolean"
      ? rawResultRecord.allow_send
      : typeof rawAffordances?.allow_send === "boolean"
        ? rawAffordances.allow_send
        : undefined;
  const draftOnly =
    affordanceAllowSend === false ||
    event.slots.draft_only === true ||
    (rawResultRecord?.draft_only === true && affordanceAllowSend !== true);
  const allowSend = draftOnly ? false : affordanceAllowSend;
  const rawDraftRecord =
    rawResultRecord?.draft &&
    typeof rawResultRecord.draft === "object" &&
    !Array.isArray(rawResultRecord.draft)
      ? (rawResultRecord.draft as Record<string, unknown>)
      : null;
  const instruction =
    (typeof event.slots.request === "string" && event.slots.request.trim()) ||
    (typeof rawDraftRecord?.instruction === "string" && rawDraftRecord.instruction.trim()) ||
    "";
  const driveFileId =
    (typeof event.slots.drive_file_id === "string" && event.slots.drive_file_id.trim()) ||
    (typeof rawDraftRecord?.drive_file_id === "string" && rawDraftRecord.drive_file_id.trim()) ||
    "";
  const draftField = (name: "to" | "cc" | "bcc" | "subject" | "body", limit: number) => {
    // Recipients the server resolved win over the model's arguments.
    const value =
      result?.envelope && name !== "subject" && name !== "body"
        ? result.envelope[name]
        : typeof event.slots[name] === "string" && event.slots[name].trim()
          ? event.slots[name]
          : rawDraftRecord?.[name];
    return typeof value === "string" && value.trim().length <= limit ? value.trim() : "";
  };
  const body = draftField("body", 12_000);
  const cardRef = rawDraftRecord?.card_ref;
  // A forward is never a new version of some other email, whose Bcc and file it would then carry.
  const another = typeof event.slots.another_email === "boolean" ? event.slots.another_email
    : event.raw.toolName === "open_gmail_forward_draft" ? true : undefined;
  const proposalId = draftOnly ? null : mailProposalId(rawDraftRecord?.proposalId);
  const initialDraft = {
    to: draftField("to", 2_048),
    cc: draftField("cc", 2_048),
    bcc: draftField("bcc", 2_048),
    subject: draftField("subject", 512),
    body,
  };
  const effectivePrimaryAction: EmailDraftPrimaryAction | undefined = draftOnly
    ? "save_draft"
    : result?.primaryAction ?? undefined;
  return instruction
    ? {
        instruction,
        driveFileId: driveFileId && driveFileId.length <= 256 ? driveFileId : null,
        initialDraft: Object.values(initialDraft).some(Boolean)
          ? { ...initialDraft, ...(proposalId ? { proposalId } : {}) }
          : null,
        gmailSend: draftOnly ? null : (result?.gmailSend ?? null),
        ...(effectivePrimaryAction ? { primaryAction: effectivePrimaryAction } : {}),
        ...(draftOnly ? { draftOnly: true } : {}),
        ...(typeof allowSend === "boolean" ? { allowSend } : {}),
        ...(!draftOnly && result?.scheduledSendAt ? { scheduledSendAt: result.scheduledSendAt } : {}),
        ...(!draftOnly && result?.scheduledSendDisplay ? { scheduledSendDisplay: result.scheduledSendDisplay } : {}),
        ...(result?.credentialWarning ? { credentialWarning: true } : {}),
        ...(result?.cleared ? { cleared: result.cleared } : {}),
        ...(another === undefined ? {} : { another }),
        ...(typeof cardRef === "string" && /^card_[0-9a-f]{32}$/.test(cardRef) ? { cardRef } : {}),
      }
    : null;
}

function mailProposalId(value: unknown): string | null {
  return typeof value === "string" && /^gmod_[A-Za-z0-9_-]{16,64}$/.test(value) ? value : null;
}

/** What typing did to the draft on the card: sent it, may have sent it, or saved it in Gmail. */
export function getTypedEmailSendOutcome(
  event: AgentChatToolEvent | null,
): { proposalId: string; status: "sent" | "outcome_unknown" | "saved" } | null {
  if (event?.raw?.toolName !== "gmail_manage_drafts") return null;
  let result: unknown = event.raw.result;
  if (typeof result === "string") {
    try {
      result = JSON.parse(result);
    } catch {
      return null;
    }
  }
  const { status, proposal_id } = (result ?? {}) as Record<string, unknown>;
  const proposalId = mailProposalId(proposal_id);
  if (!proposalId) return null;
  if (status === "sent" || status === "already_sent") return { proposalId, status: "sent" };
  if (status === "draft_saved") return { proposalId, status: "saved" };
  return status === "outcome_unknown" ? { proposalId, status } : null;
}

/**
 * Merge a follow-up draft directive into the currently open editable draft card.
 * Preserves live user-typed edits when a partial follow-up omits unchanged fields,
 * while avoiding stale cc/bcc/subject/driveFileId bleed when starting a brand-new
 * email to a different recipient with a fresh body. Only a field named in
 * `cleared` is emptied; any other empty field was not mentioned.
 */
export function mergeOpenEmailDraft(
  currentOpenDraft: EmailDraft | null,
  incomingDraft: EmailDraft | null,
  incomingDriveFileId: string | null,
  cleared: readonly ClearedEmailDraftField[] = [],
): EmailDraft | null {
  const hasCurrent = Boolean(
    currentOpenDraft &&
      !currentOpenDraft.sourceMailRef &&
      !currentOpenDraft.sourceWorkflowId &&
      (currentOpenDraft.to.trim() ||
        currentOpenDraft.cc.trim() ||
        currentOpenDraft.bcc.trim() ||
        currentOpenDraft.subject.trim() ||
        currentOpenDraft.body.trim() ||
        currentOpenDraft.driveFileId?.trim()),
  );
  if (!hasCurrent || !currentOpenDraft) {
    if (!incomingDraft && !incomingDriveFileId) return null;
    return {
      to: incomingDraft?.to ?? "",
      cc: incomingDraft?.cc ?? "",
      bcc: incomingDraft?.bcc ?? "",
      subject: incomingDraft?.subject ?? "",
      body: incomingDraft?.body ?? "",
      ...(incomingDriveFileId ? { driveFileId: incomingDriveFileId } : {}),
      ...(incomingDraft?.proposalId ? { proposalId: incomingDraft.proposalId } : {}),
    };
  }
  const incomingTo = incomingDraft?.to?.trim() ?? "";
  const incomingBody = incomingDraft?.body?.trim() ?? "";
  const currentTo = currentOpenDraft.to.trim();
  const isDifferentRecipientNewEmail =
    Boolean(incomingTo) &&
    Boolean(currentTo) &&
    incomingTo.toLowerCase() !== currentTo.toLowerCase() &&
    Boolean(incomingBody);

  if (isDifferentRecipientNewEmail) {
    return {
      to: incomingDraft?.to ?? "",
      cc: incomingDraft?.cc ?? "",
      bcc: incomingDraft?.bcc ?? "",
      subject: incomingDraft?.subject ?? "",
      body: incomingDraft?.body ?? "",
      ...(incomingDriveFileId ? { driveFileId: incomingDriveFileId } : {}),
      ...(incomingDraft?.proposalId ? { proposalId: incomingDraft.proposalId } : {}),
    };
  }

  const pick = (incoming: string | undefined, current: string) =>
    incoming?.trim() ? incoming : current;
  const mergedDriveFileId =
    incomingDriveFileId?.trim() ||
    (cleared.includes("drive_file_id") ? "" : currentOpenDraft.driveFileId?.trim()) ||
    "";
  const proposalId = incomingDraft?.proposalId ?? currentOpenDraft.proposalId;
  return {
    to: pick(incomingDraft?.to, currentOpenDraft.to),
    cc: pick(incomingDraft?.cc, cleared.includes("cc") ? "" : currentOpenDraft.cc),
    bcc: pick(incomingDraft?.bcc, cleared.includes("bcc") ? "" : currentOpenDraft.bcc),
    subject: pick(incomingDraft?.subject, currentOpenDraft.subject),
    body: pick(incomingDraft?.body, currentOpenDraft.body),
    ...(mergedDriveFileId ? { driveFileId: mergedDriveFileId } : {}),
    ...(proposalId ? { proposalId } : {}),
  };
}

/**
 * The draft card as the person sees it, for the next chat turn. A source-bound
 * reply shows its server-derived envelope, so that is what One is told too.
 */
export function buildPendingEmailDraftContext(
  draft: EmailDraft | null,
  sourceBoundEnvelope: { to: string; subject: string } | null,
  sourceBound: boolean,
): PendingEmailDraftContext | null {
  if (!draft) return null;
  const context: PendingEmailDraftContext = {
    to: (sourceBound ? sourceBoundEnvelope?.to ?? "" : draft.to).trim(),
    cc: sourceBound ? "" : draft.cc.trim(),
    bcc: sourceBound ? "" : draft.bcc.trim(),
    subject: (sourceBound ? sourceBoundEnvelope?.subject ?? "" : draft.subject).trim(),
    body: draft.body.trim(),
    sourceBound,
  };
  if (!sourceBound && draft.driveFileId) context.driveFileId = draft.driveFileId;
  return context.body || context.to || context.subject ? context : null;
}

export function getGmailInformationRequestReplyPayload(
  event: AgentChatToolEvent | null,
): { body: string } | null {
  if (!event || event.raw.toolName !== "open_gmail_information_request_reply") return null;
  const body = typeof event.slots.body === "string" ? event.slots.body.trim() : "";
  return body && body.length <= 12_000 ? { body } : null;
}

export function getCalendarDirectiveFromToolEvent(
  event: AgentChatToolEvent | null,
): SpecialistDirectiveEvent | null {
  if (!event) return null;
  const toolName = String(event.raw?.toolName || "");
  const rawResult = event.raw?.result;
  let parsed: Record<string, unknown> | null = null;
  if (typeof rawResult === "string") {
    try {
      parsed = JSON.parse(rawResult) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  } else if (rawResult && typeof rawResult === "object") {
    parsed = rawResult as Record<string, unknown>;
  }

  if (!parsed) return null;

  // 1. Explicit directive in tool result
  const rawDirective = parsed.directive as Record<string, unknown> | undefined;
  if (
    rawDirective &&
    rawDirective.delegateAgentId === "agent_calendar" &&
    rawDirective.payload &&
    typeof rawDirective.payload === "object"
  ) {
    const payload = rawDirective.payload as Record<string, unknown>;
    return {
      delegateAgentId: "agent_calendar",
      directive: {
        kind: rawDirective.kind === "prompt" ? "prompt" : "action",
        payload,
      },
      message: String(payload.summary || parsed.message || ""),
      stateChanged: true,
    };
  }

  // 2. Fallback: confirmation_required from calendar proposal tools
  if (
    (parsed.status === "confirmation_required" ||
      toolName === "propose_calendar_event" ||
      toolName === "propose_calendar_reschedule" ||
      toolName === "propose_calendar_cancellation") &&
    typeof parsed.proposal_id === "string" &&
    parsed.proposal_id
  ) {
    const action = toolName === "propose_calendar_cancellation" ? "cancel" :
      toolName === "propose_calendar_reschedule" ? "reschedule" : "create";
    const payload = legacyCalendarProposalPayload(parsed, action);
    return {
      delegateAgentId: "agent_calendar",
      directive: { kind: "action", payload },
      message: String(parsed.message || payload.summary || ""),
      stateChanged: true,
    };
  }

  // 3. Fallback: connection_required
  if (
    parsed.status === "connection_required" &&
    (toolName.startsWith("calendar_") || toolName.startsWith("propose_calendar_"))
  ) {
    return {
      delegateAgentId: "agent_calendar",
      directive: {
        kind: "action",
        payload: {
          type: "calendar.connect",
          accessLevel: "manage",
          summary: String(parsed.message || "Connect Google Calendar"),
          confirmLabel: "Allow Calendar scheduling",
        },
      },
      message: String(parsed.message || "Connect Google Calendar"),
      stateChanged: true,
    };
  }

  return null;
}

export function getConsentActionsPayload(
  event: SpecialistDirectiveEvent | null,
): ConsentActionsDirectivePayload | null {
  if (!event || event.directive.kind !== "prompt") return null;
  const payload = event.directive.payload as Record<string, unknown>;
  if (payload.kind !== "consent_actions") return null;
  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const items = rawItems
    .map((item) =>
      item && typeof item === "object"
        ? (item as Record<string, unknown>)
        : null,
    )
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .map((item) => ({
      id: typeof item.id === "string" ? item.id : "",
      label: typeof item.label === "string" ? item.label : "Approved access",
      summary: typeof item.summary === "string" ? item.summary : null,
      scope: typeof item.scope === "string" ? item.scope : null,
      expiresAt: typeof item.expiresAt === "string" ? item.expiresAt : null,
      status: typeof item.status === "string" ? item.status : null,
      metadata:
        item.metadata && typeof item.metadata === "object"
          ? (item.metadata as Record<string, unknown>)
          : null,
      actions: normalizeConsentActions(item),
    }))
    .filter((item) => item.id && item.actions.length > 0);
  return { kind: "consent_actions", items };
}

export function pendingConsentScopeItemFromUnknown(
  value: unknown,
): ConsentScopeItem | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  const domainKey =
    typeof raw.domainKey === "string" ? raw.domainKey.trim() : "";
  const domainLabel =
    typeof raw.domainLabel === "string" ? raw.domainLabel.trim() : "";
  if (!id || !label || !domainKey || !domainLabel) return null;
  const pathSegments = Array.isArray(raw.pathSegments)
    ? raw.pathSegments.filter(
        (segment): segment is string =>
          typeof segment === "string" && Boolean(segment.trim()),
      )
    : [];
  const description =
    typeof raw.description === "string" ? raw.description : null;
  const badge = typeof raw.badge === "string" ? raw.badge : null;
  return {
    id,
    label,
    description,
    domainKey,
    pathSegments,
    domainLabel,
    badge,
    disabled: raw.disabled === true,
    searchText:
      typeof raw.searchText === "string"
        ? raw.searchText
        : [label, description, domainKey, domainLabel]
            .filter(Boolean)
            .join(" ")
            .toLowerCase(),
  };
}

/**
 * Re-reads a pending consent card item out of the directive payload it was
 * embedded in. The card item is stored as an untyped payload, so every field
 * the card or the approve handler needs has to be carried through here; a
 * field dropped at this hop is dropped for good, however faithfully the
 * mappers before it copied it.
 *
 * Bundle metadata is presentation-only and is retained as sanitized
 * descriptors. Live approval still re-looks up every request id, so restored
 * card payloads cannot grant access from stale transcript data.
 */
export function getPendingConsentRequestPayload(
  event: SpecialistDirectiveEvent | null,
): PendingConsentRequestDirectivePayload | null {
  if (!event || event.directive.kind !== "prompt") return null;
  const payload = event.directive.payload as Record<string, unknown>;
  if (payload.kind !== "pending_consent_request") return null;
  const rawItem =
    payload.item && typeof payload.item === "object"
      ? (payload.item as Record<string, unknown>)
      : null;
  if (!rawItem) return null;
  const id = typeof rawItem.id === "string" ? rawItem.id.trim() : "";
  if (!id) return null;
  const status = normalizePendingConsentCardStatus(rawItem.status);
  return {
    kind: "pending_consent_request",
    item: {
      id,
      requesterLabel:
        typeof rawItem.requesterLabel === "string" &&
        rawItem.requesterLabel.trim()
          ? rawItem.requesterLabel
          : "An agent",
      requesterImageUrl:
        typeof rawItem.requesterImageUrl === "string"
          ? rawItem.requesterImageUrl
          : null,
      requesterWebsiteUrl:
        typeof rawItem.requesterWebsiteUrl === "string"
          ? rawItem.requesterWebsiteUrl
          : null,
      scope: typeof rawItem.scope === "string" ? rawItem.scope : "",
      scopeDescription:
        typeof rawItem.scopeDescription === "string"
          ? rawItem.scopeDescription
          : null,
      requestedAt:
        typeof rawItem.requestedAt === "number" ||
        typeof rawItem.requestedAt === "string"
          ? rawItem.requestedAt
          : null,
      approvalTimeoutAt:
        typeof rawItem.approvalTimeoutAt === "number" ||
        typeof rawItem.approvalTimeoutAt === "string"
          ? rawItem.approvalTimeoutAt
          : null,
      expiryHours:
        typeof rawItem.expiryHours === "number" ||
        typeof rawItem.expiryHours === "string"
          ? rawItem.expiryHours
          : null,
      reason: typeof rawItem.reason === "string" ? rawItem.reason : null,
      additionalAccessSummary:
        typeof rawItem.additionalAccessSummary === "string"
          ? rawItem.additionalAccessSummary
          : null,
      status,
      // Approve wraps the vault key to the requester's public key, which only
      // travels in metadata. This parser used to rebuild the item without it,
      // so the card handed the approve handler nothing to wrap.
      metadata:
        rawItem.metadata &&
        typeof rawItem.metadata === "object" &&
        !Array.isArray(rawItem.metadata)
          ? (rawItem.metadata as Record<string, unknown>)
          : null,
      bundleId:
        typeof rawItem.bundleId === "string" && rawItem.bundleId.trim()
          ? rawItem.bundleId.trim()
          : null,
      bundleLabel:
        typeof rawItem.bundleLabel === "string" && rawItem.bundleLabel.trim()
          ? rawItem.bundleLabel.trim()
          : null,
      bundleScopeCount:
        typeof rawItem.bundleScopeCount === "number" &&
        Number.isFinite(rawItem.bundleScopeCount)
          ? rawItem.bundleScopeCount
          : null,
      bundledRequestIds: Array.isArray(rawItem.bundledRequestIds)
        ? Array.from(
            new Set(
              rawItem.bundledRequestIds.filter(
                (requestId): requestId is string =>
                  typeof requestId === "string" && Boolean(requestId.trim()),
              ),
            ),
          )
        : [],
      bundledScopes: Array.isArray(rawItem.bundledScopes)
        ? rawItem.bundledScopes.flatMap((scope) => {
            const parsed = pendingConsentScopeItemFromUnknown(scope);
            return parsed ? [parsed] : [];
          })
        : [],
    },
  };
}

export function pendingConsentLookupItemToCardItem(
  item: PendingConsentLookupItem,
): SpecialistPendingConsentRequestItem | null {
  const id = String(item.request_id || "").trim();
  if (!id) return null;
  const requesterLabel =
    item.requester_label || item.agent_id || item.developer || "An agent";
  const metadata = item.metadata ?? null;
  const expiryHours = metadata?.expiry_hours;
  return {
    id,
    requesterLabel,
    requesterImageUrl: item.requester_image_url ?? null,
    requesterWebsiteUrl: item.requester_website_url ?? null,
    scope: item.scope || "",
    scopeDescription: item.scope_description ?? null,
    requestedAt: item.issued_at ?? null,
    approvalTimeoutAt: item.poll_timeout_at ?? null,
    expiryHours:
      typeof expiryHours === "number" || typeof expiryHours === "string"
        ? expiryHours
        : null,
    reason: item.reason ?? null,
    additionalAccessSummary: item.additional_access_summary ?? null,
    status: "pending",
    // Approve wraps the vault key to the requester's public key, which rides
    // in metadata. Dropping it here left handleApprove with nothing to wrap
    // and the backend refusing the approval as missing its wrapped key.
    metadata,
    // These three were being dropped here, which is why a fourteen-field
    // request rendered as fourteen unrelated cards: the wire said they were one
    // ask and the mapper threw that away.
    bundleId: item.bundle_id ?? null,
    bundleLabel: item.bundle_label ?? null,
    bundleScopeCount: item.bundle_scope_count ?? null,
    bundledRequestIds: [id],
    bundledScopes: [scopeItemFromPendingConsent(item)].filter(
      (scope): scope is NonNullable<typeof scope> => Boolean(scope),
    ),
  };
}

export function pendingConsentCardItemToPendingConsent(
  item: SpecialistPendingConsentRequestItem,
): PendingConsent {
  const requestedAt =
    typeof item.requestedAt === "number"
      ? item.requestedAt
      : Number(item.requestedAt || Date.now());
  const approvalTimeoutAt =
    item.approvalTimeoutAt == null || item.approvalTimeoutAt === ""
      ? undefined
      : Number(item.approvalTimeoutAt);
  const expiryHours =
    item.expiryHours == null || item.expiryHours === ""
      ? undefined
      : Number(item.expiryHours);
  return {
    id: item.id,
    developer: item.requesterLabel,
    developerImageUrl: item.requesterImageUrl || undefined,
    developerWebsiteUrl: item.requesterWebsiteUrl || undefined,
    scope: item.scope,
    scopeDescription: item.scopeDescription || undefined,
    requestedAt: Number.isFinite(requestedAt) ? requestedAt : Date.now(),
    approvalTimeoutAt:
      typeof approvalTimeoutAt === "number" &&
      Number.isFinite(approvalTimeoutAt)
        ? approvalTimeoutAt
        : undefined,
    expiryHours:
      typeof expiryHours === "number" && Number.isFinite(expiryHours)
        ? expiryHours
        : undefined,
    reason: item.reason || undefined,
    additionalAccessSummary: item.additionalAccessSummary || undefined,
    bundleId: item.bundleId || undefined,
    metadata: item.metadata ?? null,
  };
}

/**
 * The requests a pending consent card decides for: the head request first,
 * then every request folded into the card. A single-request card yields only
 * its own id, so that path is unchanged.
 */
export function pendingConsentCardRequestIds(
  item: SpecialistPendingConsentRequestItem,
): string[] {
  const ids = [item.id, ...(item.bundledRequestIds || [])]
    .map((entry) => String(entry || "").trim())
    .filter(Boolean);
  return Array.from(new Set(ids));
}

/**
 * The PendingConsents a card's Approve or Deny acts on.
 *
 * A folded card says "you decide together, once", so its buttons must answer
 * every request in it, not only the head one. The card carries the head
 * request's metadata only (the others were folded in by id and scope), and
 * Approve wraps the vault key to the key in each request's own metadata, so a
 * folded card looks every member up again and acts on whichever are still
 * pending. Single requests also revalidate current authority; retained card
 * metadata is presentation, never a substitute for the live request.
 */
export async function resolvePendingConsentCardTargets(input: {
  userId: string;
  vaultOwnerToken: string | null;
  item: SpecialistPendingConsentRequestItem;
}): Promise<PendingConsent[]> {
  const requestIds = pendingConsentCardRequestIds(input.item);
  if (!input.userId.trim() || !input.vaultOwnerToken?.trim()) {
    throw new Error("Unlock your vault first.");
  }
  // Notifications can arrive one item at a time. Never decide a partially
  // hydrated bundle and then label the whole request approved or denied.
  if (
    input.item.bundleId &&
    typeof input.item.bundleScopeCount === "number" &&
    input.item.bundleScopeCount > requestIds.length
  ) {
    throw new Error("This request is still loading. Review all its fields before deciding.");
  }
  // The owner-scoped lookup currently admits 25 IDs, while creation admits
  // up to 50. Failing closed prevents a truncated batch from being decided.
  if (requestIds.length > 25) {
    throw new Error("This request has too many fields for an inline decision.");
  }
  const result = await ConsentCenterService.lookupPendingRequests({
    userId: input.userId,
    vaultOwnerToken: input.vaultOwnerToken,
    requestIds,
  });
  const byId = new Map<string, SpecialistPendingConsentRequestItem>();
  for (const raw of result.items) {
    const card = pendingConsentLookupItemToCardItem(raw);
    if (card) byId.set(card.id, card);
  }
  const targets: PendingConsent[] = [];
  for (const id of requestIds) {
    const card = byId.get(id);
    if (card) targets.push(pendingConsentCardItemToPendingConsent(card));
  }
  return targets;
}

export function agentMessagePendingConsentRequestId(
  message: AgentMessage,
): string | null {
  const payload = getPendingConsentRequestPayload(
    message.specialistDirective ?? null,
  );
  return payload?.item.id ?? null;
}

/**
 * Keep consent cards that arrived while history was warming.
 *
 * Pending requests are owner-scoped live state, while the conversation
 * snapshot is an eventually-consistent transcript. A snapshot must not erase
 * a card that was just hydrated, and a newer local status (approve/deny) must
 * win over an older transcript copy. This merges only safe card descriptors;
 * it never merges decrypted information or replays an action.
 */
export function getOneStreamEventPayload(
  event: SpecialistDirectiveEvent | null,
): OneStreamEventDirectivePayload | null {
  if (!event || event.directive.kind !== "prompt") return null;
  const payload = event.directive.payload as Record<string, unknown>;
  if (payload.kind !== "one_stream_event") return null;
  const rawItem =
    payload.item && typeof payload.item === "object"
      ? (payload.item as Record<string, unknown>)
      : null;
  if (!rawItem) return null;
  const id = typeof rawItem.id === "string" ? rawItem.id.trim() : "";
  const eventKind = typeof rawItem.eventKind === "string" ? rawItem.eventKind : "";
  if (
    !id ||
    (eventKind !== "shared_access_unlocked" &&
      eventKind !== "commerce_settlement")
  ) {
    return null;
  }
  const statusRaw = typeof rawItem.status === "string" ? rawItem.status : "pending";
  const status: OneStreamEventStatus =
    statusRaw === "acknowledged" ? statusRaw : "pending";
  return {
    kind: "one_stream_event",
    item: {
      id,
      eventKind: eventKind as OneStreamEventKind,
      actorLabel:
        typeof rawItem.actorLabel === "string" && rawItem.actorLabel.trim()
          ? rawItem.actorLabel
          : "Someone",
      actorPhotoUrl:
        typeof rawItem.actorPhotoUrl === "string" ? rawItem.actorPhotoUrl : null,
      headline:
        typeof rawItem.headline === "string" ? rawItem.headline : "Update",
      detail: typeof rawItem.detail === "string" ? rawItem.detail : null,
      href: typeof rawItem.href === "string" ? rawItem.href : null,
      status,
    },
  };
}

export function markOneStreamEventDirectiveStatus(
  event: SpecialistDirectiveEvent | null | undefined,
  itemId: string,
  status: OneStreamEventStatus,
): SpecialistDirectiveEvent | null | undefined {
  if (!event || event.directive.kind !== "prompt") return event;
  const payload = event.directive.payload as Record<string, unknown>;
  if (payload.kind !== "one_stream_event") return event;
  const item =
    payload.item && typeof payload.item === "object"
      ? (payload.item as Record<string, unknown>)
      : null;
  if (!item || item.id !== itemId) return event;
  return {
    ...event,
    directive: {
      ...event.directive,
      payload: {
        ...payload,
        item: {
          ...item,
          status,
        },
      },
    },
  };
}

export function stagePendingConsentRequestDirectiveDuration(
  event: SpecialistDirectiveEvent | null | undefined,
  requestIds: readonly string[],
  expiryHours: number,
): SpecialistDirectiveEvent | null | undefined {
  if (!event || event.directive.kind !== "prompt") return event;
  const payload = event.directive.payload as Record<string, unknown>;
  if (payload.kind !== "pending_consent_request") return event;
  const item =
    payload.item && typeof payload.item === "object"
      ? (payload.item as Record<string, unknown>)
      : null;
  if (!item) return event;
  const targetSet = new Set(requestIds.map((id) => id.trim()).filter(Boolean));
  if (!targetSet.size) return event;
  const headId = typeof item.id === "string" ? item.id.trim() : "";
  const bundledIds = Array.isArray(item.bundledRequestIds)
    ? item.bundledRequestIds.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  const matches =
    (headId && targetSet.has(headId)) ||
    bundledIds.some((entry) => targetSet.has(entry.trim()));
  if (!matches) return event;
  const existingMetadata =
    item.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata)
      ? (item.metadata as Record<string, unknown>)
      : {};
  return {
    ...event,
    directive: {
      ...event.directive,
      payload: {
        ...payload,
        item: {
          ...item,
          expiryHours,
          metadata: {
            ...existingMetadata,
            staged_by_agent: true,
          },
        },
      },
    },
  };
}

export function insertMessageChronologically(
  messages: readonly AgentMessage[],
  candidate: AgentMessage,
): AgentMessage[] {
  const candidateMs =
    typeof candidate.sentAtMs === "number" && Number.isFinite(candidate.sentAtMs) && candidate.sentAtMs > 0
      ? candidate.sentAtMs
      : null;
  if (candidateMs === null || messages.length === 0) {
    return [...messages, candidate];
  }
  const next = [...messages];
  let insertAt = next.length;
  for (let i = 0; i < next.length; i += 1) {
    const existingMs = next[i]?.sentAtMs;
    if (
      typeof existingMs === "number" &&
      Number.isFinite(existingMs) &&
      existingMs > candidateMs
    ) {
      insertAt = i;
      break;
    }
  }
  next.splice(insertAt, 0, candidate);
  return next;
}

export function mergePendingConsentMessages(
  restored: AgentMessage[],
  current: readonly AgentMessage[],
): AgentMessage[] {
  let merged = restored;

  for (const candidate of current) {
    const payload = getPendingConsentRequestPayload(
      candidate.specialistDirective ?? null,
    );
    if (payload) {
      const candidateIds = new Set(pendingConsentCardRequestIds(payload.item));
      const existingIndex = merged.findIndex((message) => {
        const existing = getPendingConsentRequestPayload(
          message.specialistDirective ?? null,
        );
        if (!existing) return false;
        return pendingConsentCardRequestIds(existing.item).some((id) =>
          candidateIds.has(id),
        );
      });

      if (existingIndex >= 0) {
        if (merged[existingIndex] === candidate) continue;
        if (merged === restored) merged = [...restored];
        merged[existingIndex] = candidate;
      } else {
        merged = insertMessageChronologically(merged, candidate);
      }
      continue;
    }

    const streamPayload = getOneStreamEventPayload(
      candidate.specialistDirective ?? null,
    );
    if (!streamPayload) continue;
    const existingStreamIndex = merged.findIndex((message) => {
      const existing = getOneStreamEventPayload(
        message.specialistDirective ?? null,
      );
      return existing?.item.id === streamPayload.item.id;
    });
    if (existingStreamIndex >= 0) {
      if (merged[existingStreamIndex] === candidate) continue;
      if (merged === restored) merged = [...restored];
      merged[existingStreamIndex] = candidate;
    } else {
      merged = insertMessageChronologically(merged, candidate);
    }
  }

  return merged;
}

/** The Undo toast's line for a decline from the chat card, as the Consent Center words it. */
export function declinedChatRequestMessage(
  requesterLabel: string,
  isPerson = true,
): string {
  return formatConsentDeclineUndoMessage(requesterLabel, isPerson);
}

export function markPendingConsentRequestDirectiveStatus(
  event: SpecialistDirectiveEvent | null | undefined,
  itemId: string,
  // "pending" puts a card back after Undo on a decline.
  status: PendingConsentCardStatus,
  expiryHoursOverride?: number,
): SpecialistDirectiveEvent | null | undefined {
  if (!event || event.directive.kind !== "prompt") return event;
  const payload = event.directive.payload as Record<string, unknown>;
  if (payload.kind !== "pending_consent_request") return event;
  const item =
    payload.item && typeof payload.item === "object"
      ? (payload.item as Record<string, unknown>)
      : null;
  if (!item) return event;
  const bundledIds = Array.isArray(item.bundledRequestIds)
    ? item.bundledRequestIds.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  if (item.id !== itemId && !bundledIds.includes(itemId)) return event;

  return {
    ...event,
    directive: {
      ...event.directive,
      payload: {
        ...payload,
        item: {
          ...item,
          status,
          ...(expiryHoursOverride !== undefined
            ? { expiryHours: expiryHoursOverride }
            : {}),
        },
      },
    },
  };
}

export function normalizeConsentActions(item: Record<string, unknown>): string[] {
  const rawActions = Array.isArray(item.actions)
    ? item.actions.filter(
        (action): action is string => typeof action === "string",
      )
    : [];
  const metadata =
    item.metadata && typeof item.metadata === "object"
      ? (item.metadata as Record<string, unknown>)
      : {};
  const id = typeof item.id === "string" ? item.id : "";
  const scope = typeof item.scope === "string" ? item.scope : "";
  const requestSource =
    typeof metadata.request_source === "string"
      ? metadata.request_source.trim()
      : "";
  const isLocationGrant =
    id.startsWith("one_location_grant:") ||
    requestSource === "one_location_share_grant" ||
    scope.startsWith("cap.location.");

  if (!isLocationGrant) {
    return rawActions;
  }

  const normalized = new Set(["revoke", ...rawActions, "details"]);
  return Array.from(normalized);
}

export function markConsentDirectiveItemRevoked(
  event: SpecialistDirectiveEvent | null | undefined,
  itemId: string,
): SpecialistDirectiveEvent | null | undefined {
  if (!event || event.directive.kind !== "prompt") return event;
  const payload = event.directive.payload as Record<string, unknown>;
  if (payload.kind !== "consent_actions" || !Array.isArray(payload.items))
    return event;

  let changed = false;
  const nextItems = payload.items.map((rawItem) => {
    if (!rawItem || typeof rawItem !== "object") return rawItem;
    const item = rawItem as Record<string, unknown>;
    if (item.id !== itemId) return rawItem;

    changed = true;
    const rawActions = Array.isArray(item.actions) ? item.actions : [];
    const actions = rawActions.filter((action) => action !== "revoke");
    if (!actions.includes("details")) actions.push("details");
    const label = typeof item.label === "string" ? item.label : "This person";
    const summary = `${label} can no longer view your live location`;

    return {
      ...item,
      status: "revoked",
      summary,
      actions,
    };
  });

  if (!changed) return event;
  return {
    ...event,
    directive: {
      ...event.directive,
      payload: {
        ...payload,
        items: nextItems,
      },
    },
  };
}

export function formatNow(): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date());
}

/** The label and the moment for a message created now, taken together. */
export function stampNow(): { timestamp: string; sentAtMs: number } {
  const sentAtMs = Date.now();
  return {
    timestamp: new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(sentAtMs)),
    sentAtMs,
  };
}

export function createGreetingMessage(): AgentMessage {
  return {
    id: "agent-greeting",
    role: "assistant",
    text: AGENT_GREETING,
    timestamp: AGENT_GREETING_TIMESTAMP,
    status: "done",
  };
}

export function formatAgentDisplayName(
  displayName?: string | null,
  email?: string | null,
): string {
  const rawName = displayName?.trim() || email?.split("@")[0]?.trim() || "";
  const firstName = rawName
    .replace(/[._-]+/g, " ")
    .split(/\s+/)
    .find(Boolean);
  if (!firstName) return "there";
  return firstName.charAt(0).toUpperCase() + firstName.slice(1);
}

// Safety-net for legacy DB rows written before Task 8 metadata was added.
// Those rows carry no metadata and their content is the raw recipient/duration
// seed "I selected: recipientUserId=…; … do not guess — and proceed."
// Matching them prevents the ugly id-dump from ever rendering as a user bubble.
// The shorter acknowledgement seeds ("Yes, go ahead.", "No, do not proceed.",
// "I changed my mind — cancel that, take no action.") are already human-readable
// and must NOT be reclassified — the pattern is intentionally narrow.
const LEGACY_SELECTION_SEED = /^I selected:.*do not guess/s;

/**
 * One's secure login cards stay usable for a while after One offers them: the
 * turn settling, a save and a reload must not turn a card the owner is about to
 * fill into "from an earlier chat". Only an older card, or one whose time is
 * unknown, reads as earlier. Storage always marks them historical; the message
 * time decides here.
 */
export const LOGIN_CARD_LIVE_MS = 30 * 60_000;

function withLoginCardLiveness<T extends { experience: unknown }>(entry: T, createdAt: Date | null, now = Date.now()): T {
  const experience = entry.experience as { type?: unknown; historical?: unknown };
  if (experience?.type !== "one.vault_login_save.v1" && experience?.type !== "one.vault_login_share.v1") return entry;
  const at = createdAt?.getTime();
  const recent = typeof at === "number" && Number.isFinite(at) && now - at <= LOGIN_CARD_LIVE_MS && at - now <= 60_000;
  const { historical: _historical, ...rest } = experience as Record<string, unknown>;
  return { ...entry, experience: recent ? rest : { ...rest, historical: true } };
}

export function storedMessageToAgentMessage(
  message: StoredAgentChatMessage,
  seenExperienceIds: Set<string> = new Set(),
): AgentMessage | null {
  if (!message || (message.role !== "user" && message.role !== "assistant")) return null;
  if (message.role === "user" && message.metadata?.hiddenContinuation === true) return null;
  const createdAt = restoredMessageTime(message.created_at);
  const rawContent = typeof message.content === "string" ? message.content : "";
  const rawDisplay =
    typeof message.metadata?.display === "string" ? message.metadata.display : "";
  // A selection message must never re-render its raw `I selected:` seed on
  // reload: prefer the persisted display label and render it as a chip. The
  // backend (Task 3) guarantees metadata.display for new selection messages;
  // legacy rows without metadata are detected via LEGACY_SELECTION_SEED below.
  // The follow-up turn after an answer is sent as the server's fixed label
  // ("Consent approved"). It is a status chip, never the person's words, even
  // when the server did not mark it (it refused the continuation, or a retry
  // sent the label as a plain turn): the chip then names the request above it.
  const isConsentOutcomeLabel =
    message.role === "user" && wireOutcomeForSentLabel(rawContent.trim()) !== null;
  const isSelection = message.metadata?.kind === "selection" || isConsentOutcomeLabel;
  // Detect legacy rows: user message with raw seed content and no usable metadata.
  const isLegacySelectionSeed =
    !isSelection &&
    message.role === "user" &&
    LEGACY_SELECTION_SEED.test(rawContent);

  const displayText =
    isConsentOutcomeLabel
      ? rawContent.trim()
      : isSelection && rawDisplay
      ? rawDisplay
      : isLegacySelectionSeed
        ? "Your selection"
        : rawContent;
  const descriptor = message.metadata?.structuredExperience;
  const restoredExperience =
    descriptor && typeof descriptor.activityType === "string"
      ? parseAgentActivityExperience(descriptor.activityType, descriptor.content)
      : null;
  const rawStructuredExperiences = Array.isArray(message.metadata?.structuredExperiences)
    ? message.metadata.structuredExperiences
    : undefined;
  const orderedExperiences = rawStructuredExperiences?.flatMap((entry, index) => {
    if (!entry || typeof entry.activityType !== "string") return [];
    const experience = parseAgentActivityExperience(entry.activityType, entry.content);
    return experience ? [{
      id: (typeof entry.id === "string" ? entry.id.trim() : "") ||
        `${message.id}:structured-experience:${index}`,
      experience,
    }] : [];
  });
  const candidates = orderedExperiences?.length ? orderedExperiences : restoredExperience
    ? [
        {
          id:
            (typeof message.metadata?.structuredExperienceId === "string"
              ? message.metadata.structuredExperienceId.trim()
              : "") ||
            `${message.id}:structured-experience`,
          experience: restoredExperience,
        },
      ]
    : [];
  const connectorRead =
    message.role === "assistant" ? message.metadata?.connectorRead : null;
  const structuredExperiences = [
    ...candidates,
    ...(connectorRead
      ? [
          {
            id: `${message.id}:connector-read`,
            experience: connectorRead,
          },
        ]
      : []),
  ].filter(entry => {
    if (seenExperienceIds.has(entry.id)) return false;
    seenExperienceIds.add(entry.id);
    return true;
  }).map(entry => withLoginCardLiveness(entry, createdAt));
  // The same Activity rows the owner saw live, rebuilt from app-owned labels.
  const streamEvents: AgentVisibleStreamEvent[] = message.role === "assistant"
    ? parseRestoredTurnActivity(message.metadata?.turnActivity).map((step) => {
      // The same product mark the live row carried, from the same rule.
      const brand = connectorBrandForTool(step.toolName, step.provider) ?? step.provider;
      const toolBadge = canonicalAdkToolBadge(step.toolName);
      return {
        id: step.id,
        label: step.label,
        message: step.message,
        status: step.status,
        ...(step.tag ? { tag: step.tag } : {}),
        ...(toolBadge ? { toolBadge } : {}),
        ...(brand ? { brand } : {}),
        icon: agentActivityIconForTool(step.toolName),
        ...(step.connectorId ? { connectorId: step.connectorId } : {}),
        ...(isRoutineReadinessTool(step.toolName) ? { routine: true as const } : {}),
        createdAtMs: createdAt?.getTime() ?? 0,
      };
    })
    : [];
  // Do not resurrect a duplicate through the legacy descriptor, or leave an
  // empty thinking bubble. Prose and all distinct cards retain source order.
  if (candidates.length && !structuredExperiences.length && !displayText.trim()) return null;
  // Pasted text restores as the chip it was sent as, never as expanded text.
  const attachments = message.role === "user"
    ? parseStoredTextAttachments(message.metadata?.attachments)
    : [];
  const restoredThinkingSummary =
    message.role === "assistant" &&
    message.status !== "error" &&
    !message.metadata?.consentBundleId &&
    !message.metadata?.consentAccessEnded
      ? getAgentThoughtSummary({
          conversationId: message.conversation_id,
          messageId: message.id,
        })
      : undefined;
  const normalizedDisplayText =
    message.role === "assistant" && /^agent turn cancell?ed\.?$/i.test(displayText.trim())
      ? connectorRead
        ? ""
        : "Stopped before replying. Try again."
      : displayText;
  return {
    id: message.id,
    ...(compactActivityReceipts(message.metadata?.compactActivityReceipts).length ? { compactActivityReceipts: compactActivityReceipts(message.metadata?.compactActivityReceipts) } : {}),
    serverMessageId: message.role === "assistant" ? message.id : undefined,
    role: message.role,
    text: normalizedDisplayText,
    ...(message.metadata?.locationChatProposal ? { locationChatProposal: message.metadata.locationChatProposal } : {}),
    ...(message.metadata?.locationChatProposals?.length
      ? { locationChatProposals: message.metadata.locationChatProposals }
      : {}),
    ...(message.metadata?.actionCards?.length ? { actionCards: message.metadata.actionCards } : {}),
    ...(message.metadata?.fileOffered ? { fileOffered: true as const } : {}),
    ...(message.metadata?.nextActions?.length ? { followUps: message.metadata.nextActions } : {}),
    ...(message.metadata?.locationReplyFor ? { locationReplyFor: message.metadata.locationReplyFor } : {}),
    ...(message.metadata?.locationConversationText ? { locationChatText: displayText } : {}),
    ...(message.metadata?.locationSettlement?.status
      ? { locationSettlement: message.metadata.locationSettlement }
      : {}),
    ...(restoredThinkingSummary ? { thinkingSummary: restoredThinkingSummary } : {}),
    ...(attachments.length ? { attachments } : {}),
    calendarReplyLookup: message.metadata?.calendarReplyLookup,
    structuredExperience: connectorRead,
    timestamp:
      createdAt && !Number.isNaN(createdAt.getTime())
        ? new Intl.DateTimeFormat(undefined, {
            hour: "numeric",
            minute: "2-digit",
            hour12: true,
          }).format(createdAt)
        : formatNow(),
    ...(createdAt && !Number.isNaN(createdAt.getTime())
      ? { sentAtMs: createdAt.getTime() }
      : {}),
    status: message.status === "error" ? "error" : "done",
    ...(isSelection || isLegacySelectionSeed
      ? { kind: "selection" as const }
      : {}),
    ...(structuredExperiences.length ? { structuredExperiences } : {}),
    ...(streamEvents.length ? { streamEvents } : {}),
    ...(message.metadata?.consentBundleId ? { consentBundleId: message.metadata.consentBundleId } : {}),
    ...(message.metadata?.consentAccessEnded ? { consentAccessEnded: true } : {}),
    ...(message.metadata?.consentAccess ? { consentAccess: message.metadata.consentAccess } : {}),
    ...(message.role === "user" && message.metadata?.queuedInput === "joined"
      ? { queuedPlacement: "joined" as const }
      : {}),
  };
}

/**
 * History timestamps are ADK event times in epoch seconds; ISO strings are
 * accepted too. Reading seconds as milliseconds dated every restored turn to
 * January 1970, which rendered as a wrong clock time after returning to a chat.
 */
export function restoredMessageTime(value: unknown): Date | null {
  return parseChatTimestamp(value);
}

export const RESTORED_CONNECTOR_STEP_LABEL = "Connected tool";

/** Replace restored opaque connector rows with the owner's names; unchanged rows keep identity. */
export function labelRestoredConnectorSteps<T extends { streamEvents?: AgentVisibleStreamEvent[] }>(
  messages: T[],
  names: ReadonlyMap<string, string>,
): T[] {
  let changed = false;
  const next = messages.map((message) => {
    if (!message.streamEvents?.some((event) => event.connectorId &&
      event.label === RESTORED_CONNECTOR_STEP_LABEL && names.get(event.connectorId)?.trim())) return message;
    changed = true;
    return {
      ...message,
      streamEvents: message.streamEvents.map((event) => {
        const name = event.connectorId ? names.get(event.connectorId)?.trim() : undefined;
        return name && event.label === RESTORED_CONNECTOR_STEP_LABEL ? { ...event, label: name } : event;
      }),
    };
  });
  return changed ? next : messages;
}

export function storedMessagesToAgentMessages(messages: StoredAgentChatMessage[]): AgentMessage[] {
  if (!Array.isArray(messages)) return [];
  const seenExperienceIds = new Set<string>();
  // A sent request comes back as a draft plus its Send receipt; fold them so
  // the card restores in place as sent, never as "Not sent yet".
  return foldSubmittedRequestReceipts(messages
    .map(message => storedMessageToAgentMessage(message, seenExperienceIds))
    .filter((message): message is AgentMessage => Boolean(message)));
}

function toStoredSafeStructuredExperiences(
  entries: readonly AgentStructuredExperienceEntry[] | undefined,
): Array<{ id: string; activityType: string; content: unknown }> {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const out: Array<{ id: string; activityType: string; content: unknown }> = [];
  for (const entry of entries) {
    const exp = entry.experience;
    if (!exp || typeof exp !== "object") continue;
    switch (exp.type) {
      case "one.finance_portfolio.v1":
        out.push({
          id: entry.id,
          activityType: exp.type,
          content: {
            type: exp.type,
            section: exp.section,
            ...(exp.section === "switch" ? { historical: true } : {}),
          },
        });
        break;
      case "one.finance_top_gainers.v1":
        out.push({
          id: entry.id,
          activityType: exp.type,
          content: { type: exp.type, historical: true },
        });
        break;
      case "one.vault_login_save.v1":
        // Labels only: the website name the owner said. Never a username or password.
        out.push({
          id: entry.id,
          activityType: exp.type,
          content: { type: exp.type, offerId: exp.offerId, website: exp.website, historical: true },
        });
        break;
      case "one.vault_login_share.v1":
        out.push({
          id: entry.id,
          activityType: exp.type,
          content: {
            type: exp.type, offerId: exp.offerId, person: exp.person, website: exp.website,
            minutes: exp.minutes, historical: true,
          },
        });
        break;
      case "one.finance_portfolio_upload.v1":
        out.push({
          id: entry.id,
          activityType: exp.type,
          content: { type: exp.type, offerId: exp.offerId, historical: true },
        });
        break;
      case "one.finance_stock_preview.v1":
        out.push({
          id: entry.id,
          activityType: exp.type,
          content: { type: exp.type, ticker: exp.ticker },
        });
        break;
      case "one.workspace_connector_setup.v1":
        out.push({
          id: entry.id,
          activityType: exp.type,
          content: {
            provider: exp.provider,
            status: exp.status,
          },
        });
        break;
      case "one.native_finance_receipt.v1":
        out.push({
          id: entry.id,
          activityType: exp.type,
          content: { type: exp.type, label: exp.label },
        });
        break;
      case "one.turn_location_permission.v1":
        out.push({
          id: entry.id,
          activityType: exp.type,
          content: exp,
        });
        break;
      case "one.a2ui_surface.v1": {
        const safeComponents = [...exp.surface.components.values()].map((node) =>
          node.component === "OtpField" || node.component === "PasswordField"
            ? {
                id: node.id,
                component: "StatusBadge" as const,
                label: "Sensitive code expired",
                semanticRole: "neutral" as const,
              }
            : node,
        );
        if (safeComponents.length > 0) {
          out.push({
            id: entry.id,
            activityType: exp.type,
            content: {
              type: exp.type,
              surfaceId: exp.surfaceId,
              message: {
                version: "1.0",
                createSurface: {
                  surfaceId: exp.surfaceId,
                  catalogId: "hussh.ai:morphy-one/v1",
                  components: safeComponents,
                  ...(Object.keys(exp.surface.dataModel).length > 0
                    ? { dataModel: exp.surface.dataModel }
                    : {}),
                },
              },
            },
          });
        }
        break;
      }
      default:
        break;
    }
  }
  return out;
}

export function agentMessagesToStoredMessages(
  messages: readonly AgentMessage[],
  conversationId: string,
): StoredAgentChatMessage[] {
  const result: StoredAgentChatMessage[] = [];
  for (const message of messages) {
    if (message.id === "agent-greeting" || message.hiddenContinuation) continue;
    const receipts = compactActivityReceipts(message.compactActivityReceipts);
    const nativeSurfaceExperiences: AgentStructuredExperienceEntry[] =
      message.role === "assistant" && message.nativeSurfaces?.size
        ? [...message.nativeSurfaces.entries()]
            .filter(
              ([sid]) =>
                !(message.structuredExperiences ?? []).some(
                  (e) =>
                    e.experience.type === "one.a2ui_surface.v1" &&
                    e.experience.surfaceId === sid,
                ),
            )
            .map(([surfaceId, surface]) => ({
              id: `native:${message.id}:${surfaceId}`,
              experience: {
                type: "one.a2ui_surface.v1" as const,
                surfaceId,
                surface,
              },
            }))
        : [];
    const storedExperiences =
      message.role === "assistant"
        ? toStoredSafeStructuredExperiences([
            ...(message.structuredExperiences ?? []),
            ...nativeSurfaceExperiences,
          ])
        : [];
    const hasMetadata =
      receipts.length > 0 ||
      storedExperiences.length > 0 ||
      Boolean(message.locationChatProposal) ||
      Boolean(message.actionCards?.length) ||
      Boolean(message.fileOffered) ||
      Boolean(message.followUps?.length) ||
      Boolean(message.locationChatText || message.locationReplyFor || message.locationSettlement) ||
      Boolean(message.attachments?.length) ||
      message.kind === "selection" ||
      Boolean(message.consentBundleId) ||
      Boolean(message.consentAccessEnded) ||
      Boolean(message.consentAccess) ||
      message.queuedPlacement === "joined";
    const metadata: StoredAgentChatMessage["metadata"] = hasMetadata
      ? {
          ...(receipts.length ? { compactActivityReceipts: receipts } : {}),
          ...(storedExperiences.length
            ? {
                kind: "structured_experience",
                structuredExperiences: storedExperiences,
                structuredExperience: {
                  activityType: storedExperiences[0]!.activityType,
                  content: storedExperiences[0]!.content,
                },
                structuredExperienceId: storedExperiences[0]!.id,
              }
            : {}),
          ...(message.locationChatProposal ? { locationChatProposal: message.locationChatProposal } : {}),
          ...(message.locationChatProposals?.length
            ? { locationChatProposals: message.locationChatProposals }
            : {}),
          ...(message.actionCards?.length ? { actionCards: message.actionCards } : {}),
          ...(message.fileOffered ? { fileOffered: true as const } : {}),
          ...(message.followUps?.length ? { nextActions: message.followUps } : {}),
          ...(message.locationChatText ? { locationConversationText: true } : {}),
          ...(message.locationReplyFor ? { locationReplyFor: message.locationReplyFor } : {}),
          ...(message.locationSettlement?.status ? { locationSettlement: message.locationSettlement } : {}),
          ...(message.kind === "selection" ? { kind: "selection", display: message.text } : {}),
          ...(message.attachments?.length ? { attachments: message.attachments } : {}),
          ...(message.consentBundleId ? { consentBundleId: message.consentBundleId } : {}),
          ...(message.consentAccessEnded ? { consentAccessEnded: true } : {}),
          ...(message.consentAccess ? { consentAccess: message.consentAccess } : {}),
          ...(message.queuedPlacement === "joined" ? { queuedInput: "joined" as const } : {}),
        }
      : undefined;
    const timestampIso = safeIsoTimestamp(message.sentAtMs) ?? null;
    result.push({
      id: message.serverMessageId || message.id,
      conversation_id: conversationId,
      role: message.role,
      status: message.status === "error" ? "error" : "complete",
      content: message.locationChatText ?? message.text,
      created_at: timestampIso,
      completed_at:
        message.status === "done" || message.status === "error" ? timestampIso : null,
      ...(metadata ? { metadata } : {}),
    });
  }
  return result;
}

/**
 * Normalizes orphaned in-memory `status: "streaming"` assistant turns (for
 * example after an iOS background detach whose restore failed or expired, or
 * before appending a newer turn) so historical bubbles like Mail briefs never
 * stay stuck displaying a thinking indicator. Drops empty `reattach-*` placeholders.
 */
export function settleStaleStreamingMessages(
  messages: AgentMessage[],
): AgentMessage[] {
  let changed = false;
  const settled: AgentMessage[] = [];
  for (const message of messages) {
    const isEmptyReattach =
      message.id.startsWith("reattach-") &&
      !message.text.trim() &&
      !message.structuredExperiences?.length &&
      !message.structuredExperience &&
      !message.locationChatProposal &&
      !message.sources?.length;
    if (isEmptyReattach) {
      changed = true;
      continue;
    }
    if (message.role === "assistant" && message.status === "streaming") {
      changed = true;
      settled.push({
        ...message,
        status: "done",
        isThinkingStreaming: false,
        streamEvents: message.streamEvents?.length
          ? message.streamEvents.map((event) =>
              event.status === "running" ? { ...event, status: "done" as const } : event,
            )
          : message.streamEvents,
      });
      continue;
    }
    settled.push(message);
  }
  return changed ? settled : messages;
}
