import { isMemoryShare } from "@/lib/agent/memory-share";
import { compactActivityReceipts } from "@/lib/agent/compact-activity-receipt";
import { OWNER_REQUESTED_CHAT_ACTIONS } from "@/lib/agent/chat-navigation";
import { parseConsentAccess, type AgentChatConsentAccess } from "@/lib/agent/chat-consent-access";
export { parseConsentAccess, type AgentChatConsentAccess } from "@/lib/agent/chat-consent-access";
import { loadAgentTurnFinancialProjection } from "@/lib/finance/plaid-vault/agent-turn-nws";
import {
  PLAID_TOOL_DECLARATIONS,
  PLAID_TOOL_NAMES,
  executePlaidConnectorClientTool,
  normalizePlaidToolRequest,
  type PlaidConnectorEnvelope,
  type PlaidToolName,
} from "@/lib/finance/plaid-vault/plaid-chat-client-tools";
import { ACCOUNT_CONTEXT_TOOL, ACCOUNT_CONTEXT_CONTRACT, parseAccountContextRequest, readAccountContext, type AccountContextRequest } from "./account-chat-context";
import { browserTimeZone, chatTurnTimeZone } from "@/lib/agent/chat-turn-time-zone";
import { browserTaskProgress, privateToolProgressArgs } from "@/lib/computer-use/chat-progress";
import { queuedInputPorts } from "@/lib/agent/queued-input-ports";
import { createAgentStreamLiveness } from "./agent-chat-liveness";
import { AGENT_RESPONSE_REFUSAL_MESSAGE } from "./agent-event-boundary";
import { publicAgentOutput } from "./agent-output-privacy";
import { ApiService, type ApiFetchOptions } from "@/lib/services/api-service";
import { combineAbortSignals } from "@/lib/utils/abort-signal";
import { captureProductAttempt, type ProductAttempt } from "@/lib/observability/product-activity-client";
import { vaultAddIntent } from "@/lib/pkm/vault-add-intent";
import { assertNoUnguardedSecrets } from "@/lib/pkm/secret-span-guard";
import { serverNow } from "@/lib/agent/server-clock";
import { projectCustomConnectorTurnConfigurations, type CustomConnectorConfiguration } from "@/lib/connections/custom-connector-schema";
import { nativeStreamFetch } from "@/lib/services/native-sse-fetch";
import { parseConnectorReadReceipt, type ConnectorReadExperience } from "@/lib/agent/connector-read-receipt";
import type {
  ConnectorContinuationProvider,
  ConnectorContinuationWirePayload,
} from "@/lib/connections/connector-adapter-registry";
import {
  parseDriveBatchProgressActivity,
  type DriveBatchProgress,
} from "@/lib/agent/drive-batch-progress";
import { HttpAgent, type AgentSubscriber, type InputContent, type Tool, type UserMessage } from "@ag-ui/client";
import { Capacitor } from "@capacitor/core";
import { applyPatch, type Operation } from "fast-json-patch";
import { getKaiActionById } from "@/lib/finance/actions/finance-action-gateway";
import { describeDirectiveForOwner } from "@/lib/agent/action-directive-summary";
import { alwaysAllowCategory, approvalTier } from "@/lib/agent/approval-policy";
import { parseMcpCallReview, type McpCallApproval, type McpCallReviewReference } from "@/lib/agent/mcp-call-review";
import { REACTION_TOOL_NAME, parseMessageReaction, type MessageReactionResult } from "@/lib/agent/agent-message-reaction";
import { FOLLOW_UP_TOOL_NAME, parseFollowUpSuggestions, readNextActions, type NextAction } from "@/lib/agent/follow-up-suggestions";

const A2UI_TOOL_NAME = "send_a2ui_json_to_client" as const;
import { snapshotAuthSessionGeneration, snapshotValidatedAuthSessionOwner, snapshotValidatedAuthSessionPrincipal, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { isFirebaseSessionOwnerCurrent } from "@/lib/auth/firebase-session-owner";
import {
  isVaultSessionEpochCurrent,
  isVaultUnlockGenerationCurrent,
  snapshotVaultSessionEpoch,
  snapshotVaultUnlockGeneration,
} from "@/lib/vault/session-epoch";
import { subscribeDurableOwnerReset } from "@/lib/services/secure-durable-resource-service";
import { resolveTurnLocation } from "@/lib/agent/turn-location";
import { emailDraftForAgent, soleEmailDraft, parseGmailReviewDirective, type PendingEmailDraftContext } from "@/lib/chat/email-agent-contract";
import { emailMemoryCommitPayload, parseEmailMemorySaveDirective, type EmailMemoryCommitReceipt, type EmailMemoryProjection } from "@/lib/chat/email-memory-bridge";
import {
  QUEUED_INPUT_EVENT,
  parseQueuedInputNotice,
  type QueuedInputNotice,
  type QueuedInputPorts,
} from "@/lib/agent/agent-chat-live-turn-queue";
import {
  ChatKeyRefusalError,
  ChatKeyUnavailableError,
  chatKeyRefusalCode,
  noteChatKeyAccepted,
  oneChatKeyHeaders,
  routeChatKeyRefusal,
} from "@/lib/vault/one-chat-key";
import {
  AGENT_TURN_DETACH_REASON,
  AGENT_TURN_STOP_SENT_REASON,
  registerAttachedAgentTurn,
  watchDetachedAgentTurn,
} from "@/lib/agent/agent-chat-turn-watch";
import { AGENT_TURN_FINALIZE_WATCHDOG_REASON } from "@/lib/agent/chat-finalization-watchdog";
import {
  parseStoredTextAttachments,
  type AgentTextAttachment,
} from "@/lib/agent/large-text-attachment";
import {
  classifyBackendStrain,
  type AgentStreamHealthSignal,
} from "@/lib/agent/agent-chat-slow-notice";
import {
  parseAgentActivityExperience,
  parseAgentToolResultExperience,
  type AgentStructuredExperience,
} from "@/lib/agent/agui-structured-experiences";
import { ownerStyleRequestField, type OwnerStyleSettings } from "@/lib/agent/owner-style-settings";
import type { FileScheduleProposal } from "@/lib/agent/file-schedule-proposal";
import type { PodScheduleReview } from "@/lib/agent/pod-schedule-proposal";
import { readGoalChatProposal, type GoalChatProposal } from "@/lib/goals/goal-plan-proposal";
import { ownerAiRunErrorMessage } from "@/lib/agent/owner-ai-turn-errors";
import {
  WIKI_TOOL_DECLARATIONS,
  WIKI_TOOL_NAMES,
  buildSharedWikiHotDigestContext,
  executeSharedWikiRecallTool,
  normalizeWikiRecallRequest,
  type WikiRecallEnvelope,
  type WikiToolName,
} from "@/lib/files/wiki/recall-client-tools";
import {
  clearActiveSharedWiki,
  ensureActiveSharedWiki,
  peekActiveSharedWiki,
} from "@/lib/files/wiki/active-shared-wiki";
import { SharedWikiOwnerMigrator } from "@/lib/files/wiki/migration-and-maintenance";
import type { SharedWikiLibrary } from "@/lib/files/wiki/library";
import { invalidateFilesMutationCache } from "@/lib/files/files-cache";
import { CONSENTED_MEMORY_MAX_CHARS, LIVE_MIRROR_PACKET_HEADER } from "@/lib/pkm/live-mirror-agent-facts";
import { PENDING_CHAT_TURNS_HEADER } from "@/lib/pkm/live-activity/live-activity-agent-context";
import { isMemoryV2Markdown } from "@/lib/pkm/memory-v2";
import { peekMarkdownMemory } from "@/lib/pkm/markdown-memory";
import { resolveMemoryFormat } from "@/lib/pkm/memory-format";
import { managedChatRunErrorMessage, MODEL_CAPACITY_MESSAGE, refusedTurnMessage } from "@/lib/agent/managed-chat-run-errors";
import { whileNotAborted } from "@/lib/agent/puppy-abort";
import { AgentWakeTimeoutError, PodNotReachedError, PodSendUnconfirmedError, sendWhileAgentWakes } from "@/lib/agent/owner-pod-wake";
import { OwnerPodEnrollmentError } from "./owner-pod-crypto";
import {
  ChatEnrollmentRefusal,
  NOT_READY_TO_CHAT,
  ONE_UNREACHABLE,
  ownerPodTurnErrorMessage,
  refusalCode,
} from "@/lib/agent/owner-pod-turn-errors";
import { wakingChatTransport } from "@/lib/agent/one-chat-transport";
import {
  stripAttachmentPreviewUrls,
  type AgentMediaAttachment,
} from "@/lib/agent/chat-attachments";
import {
  parsePortfolioContextRequest,
  PORTFOLIO_CONTEXT_CONTRACT,
  PORTFOLIO_CONTEXT_TOOL,
  readPortfolioContext,
  type PortfolioContextRequest,
} from "@/lib/finance/portfolio-chat-context";
import { PORTFOLIO_SWITCH_CONTRACT } from "@/lib/agent/finance-chat-experiences";
import type { ReceiptCanonicalIndex } from "@/lib/profile/gmail-receipt-memory-index";
import { RECEIPT_FUNCTIONS, RECEIPT_TOOL_DECLARATIONS, type ReceiptAnalysisRequest, type ReceiptFunction } from "@/lib/mail/receipt-analysis";
import { receiptCallRequest, receiptCallRunner, settleReceiptCalls, type ReceiptSetupState } from "./agent-chat-receipt-calls";

import { addressReview } from "@/lib/agent/address-review";
import { parseCardAnswer, type CardAnswer } from "@/lib/agent/waiting-card";
import { readActionCards, type ChatActionCard, type ChatActionCardGroup } from "@/lib/agent/chat-action-cards";
import { parseMainLocationProposal, type MainLocationContinuation, type MainLocationProposal } from "@/lib/agent/main-chat-location-contract";

export type AgentChatMessage = {
  id: string;
  conversation_id: string;
  role: "user" | "assistant" | "system" | "tool";
  status: "complete" | "interrupted" | "error";
  content: string;
  model?: string | null;
  created_at?: string | null;
  completed_at?: string | null;
  metadata?: {
    kind?: string;
    compactActivityReceipts?: import("@/lib/agent/compact-activity-receipt").CompactActivityReceipt[];
    display?: string;
    locationChatProposal?: MainLocationProposal;
    locationChatProposals?: MainLocationProposal[];
    /** Cards this answer offered that may still wait on the owner. */
    actionCards?: ChatActionCard[];
    /** The person asked for a file with this answer. */
    fileOffered?: true;
    /** Next steps the newest answer still offers. */
    nextActions?: NextAction[];
    locationReplyFor?: string;
    locationConversationText?: boolean;
    locationSettlement?: { title?: string; status: string };
    structuredExperience?: {
      activityType?: string;
      content?: unknown;
    } | null;
    structuredExperienceId?: string | null;
    structuredExperiences?: Array<{ id: string; activityType: string; content: unknown }>;
    calendarReplyLookup?: unknown;
    connectorRead?: ConnectorReadExperience | null;
    /** Bound history descriptor for the turn's Activity rows (enums and opaque ids only). */
    turnActivity?: { activityType?: string; content?: unknown } | null;
    /** Pasted text sent with a user turn, restored as a chip (never as message text). */
    attachments?: AgentTextAttachment[];
    /** A message sent while One was working, which joined that reply. */
    queuedInput?: "joined";
    /** The information request this outcome chip or continuation answer belongs to. */
    consentBundleId?: string;
    /** The server hid this answer because sharing it relied on has ended. */
    consentAccessEnded?: boolean;
    /** Whose shared information this answer used, by name and human label only. */
    consentAccess?: AgentChatConsentAccess;
    /** Typed hidden connector continuation metadata (zero English text matching). */
    hiddenContinuation?: boolean;
    connectorProvider?: ConnectorContinuationProvider;
  } | null;
};

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  // Chunked so a large paste never overflows the argument limit.
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

/**
 * The AG-UI content of a user turn. Typed text stays the message text; each
 * pasted attachment rides beside it as a `text/plain` document part, the
 * protocol's own channel for files, which the agent bridge turns into a
 * separate model part. A turn without attachments stays a plain string.
 */
export function buildAgentUserMessageContent(
  message: string,
  attachments: readonly AgentTextAttachment[] = [],
): UserMessage["content"] {
  if (attachments.length === 0) return message;
  const parts: InputContent[] = [];
  if (message.trim()) parts.push({ type: "text", text: message });
  for (const attachment of attachments) {
    parts.push({
      type: "document",
      source: { type: "data", value: utf8ToBase64(attachment.text), mimeType: attachment.mimeType },
      metadata: { filename: attachment.name },
    });
  }
  return parts;
}

export type AgentChatConversation = {
  title_revision?: string | null;
  undoable?: boolean;
  /** Missing or null means the pod could not establish a role. */
  is_main_chat?: boolean | null;
  id: string;
  title: string;
  category?: string | null;
  category_source?: "auto" | "custom" | string | null;
  status: string;
  model?: string | null;
  message_count: number;
  created_at?: string | null;
  /** ADK session times arrive as epoch seconds; older rows may be ISO strings. */
  updated_at?: string | number | null;
  last_message_at?: string | number | null;
  /** Client-only origin label for unified chat lists; never sent to the backend or stored in vaults. */
  chat_origin?: "cloud" | "puppy" | "local" | null;
};

export type AdkToolTraceProvider =
  | "gmail"
  | "calendar"
  | "drive"
  | "memory"
  | "consent"
  | "location"
  | "finance"
  | "wallet"
  | "web"
  | "browser";

export type AdkToolTraceStatus =
  | "ok"
  | "input_required"
  | "proposal_ready"
  | "blocked"
  | "failed";

export type AdkToolTraceWindow = {
  start_date?: string;
  end_date?: string;
  days?: number;
};

export type AdkToolTrace = {
  tool: string;
  provider: AdkToolTraceProvider;
  status: AdkToolTraceStatus;
  item_count?: number;
  window?: AdkToolTraceWindow;
  error_code?: string;
  proposal_id?: string;
};

export type AgentChatToolEvent = {
  callId: string;
  directiveId: string | null;
  conversationId: string | null;
  contextRevision: string | null;
  expiresAt: string | null;
  actionId: string | null;
  label: string;
  /** App-authored present-tense phrase for the chat header while this call runs. */
  activity?: string;
  execution: "frontend" | "blocked" | string;
  slots: Record<string, unknown>;
  message: string;
  reason?: string | null;
  status?: string;
  /** App-authored step tag such as "Read" or "Needs review". */
  tag?: string;
  /** Sanitized wire operational receipt (tool, provider, status, count, window). */
  adkTrace?: AdkToolTrace;
  requiresConfirmation: boolean;
  /** The owner asked for it and it is in the automatic tier: run it after the reply. */
  autoRun?: true;
  /** The server found "Always allow" for this kind. The app checks its own copy too. */
  alwaysAllowed?: true;
  trustedActivationRequired: boolean;
  raw: Record<string, unknown>;
};

export type SpecialistDirectiveEvent = {
  delegateAgentId: string;
  directive: { kind: "action" | "prompt"; payload: Record<string, unknown> };
  message: string;
  stateChanged: boolean;
};

export { parseGmailReviewDirective, type GmailReviewDirective } from "@/lib/chat/email-agent-contract";

export type AgentSource = {
  agentId: string;
  label: string;
  reason: string;
};

export type AgentChatStreamHandlers = {
  /** Complete projection of one live native turn. Keep surface payloads out of history. */
  onNativeOutput?: (output: import("@/lib/a2ui/native-adk-visual-stream").NativeAdkTurnOutput) => void;
  /** Called again when One refines the draft in the same turn. `cardId` is the id it is saved under. */
  onGoalPlanProposal?: (proposal: GoalChatProposal, cardId?: string) => void;
  onFileScheduleProposal?: (proposal: FileScheduleProposal, cardId?: string) => void;
  onPodScheduleProposal?: (proposal: PodScheduleReview, cardId?: string) => void;
  /** One offered a card this app could not read. */
  onCardUnreadable?: (group: ChatActionCardGroup) => void;
  /** Invocation metadata triggers owner-pod rediscovery, never private browser content. */
  onBrowserTaskCreated?: (taskId?: string) => void;
  /** Receipt detail/answer is current-turn only, excluded from replay and PKM. */
  onReceiptPrivate?: (kind?: "portfolio" | "account") => void;
  /** At most once per turn: receipts need Gmail connected, or a sync on this device. */
  onReceiptSetupNeeded?: (state: ReceiptSetupState) => void;
  /** Ephemeral native review: never append its references or receipt to history/debug events. */
  onMcpReview?: (review: {
    reference: McpCallReviewReference;
    /** Opaque live Activity ids for the native call and its confirmation step. */
    activityIds?: readonly string[];
    conversationId: string;
    /** Derived chat key header value; the review reads this owner's sealed conversation. */
    chatKey: string;
    isCurrent: () => boolean;
    loadConfiguration?: () => Promise<CustomConnectorConfiguration | undefined>;
    resume: (approval: McpCallApproval | null, signal?: AbortSignal,
      /** Fresh handlers for an owner-pod recovery segment; never replay the user turn. */
      handlers?: AgentChatStreamHandlers) => Promise<void>;
  }) => void;
  onStart?: (payload: { conversationId: string; model?: string }) => void;
  onToolStart?: (payload: AgentChatToolEvent) => void;
  onToolWaiting?: (payload: AgentChatToolEvent) => void;
  /** One read the owner's message as an answer to the card that was waiting. */
  onAddressReview?: (review: NonNullable<ReturnType<typeof addressReview>>) => void;
  onCardAnswer?: (answer: CardAnswer) => void;
  onToolResult?: (payload: AgentChatToolEvent) => void;
  onLocationProposal?: (proposal: MainLocationProposal) => void;
  /** Request ids a server tool reported as waiting on the owner; the workspace renders each as a pending-consent card. */
  onPendingConsentRequests?: (requestIds: string[]) => void;
  onToken?: (token: string) => void;
  /** Prose ended. The run may still deliver tools, cards, or another message. */
  onTextEnd?: () => void;
  /** Provider-authored thought summary only; never raw thoughts or continuation signatures. */
  onThinkingSummary?: (chunk: string) => void;
  /** Alias for bounded thought summaries across AG-UI and Native ADK transports. */
  onThought?: (chunk: string) => void;
  /**
   * The answer can be shown as finished. `confirmed` is true only when the server said the turn
   * was done. A stream that closed after its last words settles too, without it, and nothing
   * may be written on the strength of that.
   */
  onComplete?: (payload: { conversationId: string; model?: string; confirmed?: boolean }) => void;
  /** Numerical full-request accounting; no prompt or memory text. */
  onContextUsage?: (usage: { modelCallId: string; inputTokens: number; tokenCountMethod: string }) => void;
  onInterrupt?: (payload: { conversationId: string }) => void;
  onError?: (message: string) => void;
  onSources?: (sources: AgentSource[]) => void;
  /** The optional id is the AG-UI activity/tool identity for transport dedupe. */
  onStructuredExperience?: (experience: AgentStructuredExperience, eventId?: string) => void;
  /** 2-3 next questions One wrote with this answer; only for the latest answer, never stored. */
  onMessageReaction?: (result: MessageReactionResult) => void;
  onFollowUpSuggestions?: (suggestions: NextAction[]) => void;
  /** Owner-only count progress from a server AG-UI activity; never inferred from time. */
  onDriveBatchProgress?: (progress: DriveBatchProgress, eventId?: string) => void;
  onSpecialistDirective?: (directive: SpecialistDirectiveEvent) => void;
  /**
   * The server's id for this turn's answer (the ADK event id), from the run's
   * closing messages snapshot. The live bubble is created under a browser id
   * before the server has one; a rating keyed by that browser id could never
   * be joined to the turn, or matched after a reload (history uses event ids).
   */
  onServerMessageId?: (serverMessageId: string) => void;
  /** The request id sent with this turn. The agent saves it, so the turn can be named before it has a saved id. */
  onRunId?: (runId: string) => void;
  /** Where messages queued during this turn landed, by client id only. */
  onQueuedInput?: (notice: QueuedInputNotice) => void;
  /**
   * Transport health for the slow-reply notice: bytes, the first visible work,
   * or server strain from a typed code or status. Never content.
   */
  onStreamHealth?: (signal: AgentStreamHealthSignal) => void;
};

/** The last assistant message with content in a messages snapshot: this turn's answer. */
export function lastAssistantMessageId(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = asRecord(messages[index]);
    if (!message || message.role !== "assistant") continue;
    const content = message.content;
    const hasContent =
      (typeof content === "string" && content.trim().length > 0) ||
      (Array.isArray(content) && content.length > 0);
    const id = typeof message.id === "string" ? message.id.trim() : "";
    if (hasContent && id) return id;
  }
  return null;
}

// Reject legacy reasoning before the SDK stores it, including replay snapshots.
// Server continuation signatures remain server-owned and never enter this UI.
const publicOutputSubscriber: Pick<
  AgentSubscriber,
  "onEvent" | "onMessagesSnapshotEvent"
> = {
  onEvent: ({ event }) => {
    if (String(event.type).startsWith("REASONING_")) {
      return { stopPropagation: true };
    }
    return undefined;
  },
  onMessagesSnapshotEvent: ({ event, messages }) => {
    if (![...event.messages, ...messages].some((message) => message.role === "reasoning")) {
      return undefined; // Keep the SDK's normal replay semantics untouched.
    }
    const incoming = event.messages
      .filter((message) => message.role !== "reasoning")
      .map((message) => {
        if (message.subagentRunId !== null) return message;
        const normalized = { ...message };
        delete normalized.subagentRunId;
        return normalized;
      });
    const byId = new Map(incoming.map((message) => [message.id, message]));
    // Match SDK replay: retain existing activity when the snapshot omits it,
    // preserve existing ordering, then append newly observed messages.
    const preserveActivity = !incoming.some((message) => message.role === "activity");
    const merged = messages.flatMap((message) => {
      if (message.role === "reasoning") return [];
      if (preserveActivity && message.role === "activity") return [message];
      const replacement = byId.get(message.id);
      return replacement ? [replacement] : [];
    });
    const seen = new Set(merged.map((message) => message.id));
    return {
      messages: [...merged, ...incoming.filter((message) => !seen.has(message.id))],
      stopPropagation: true,
    };
  },
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function parseRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return asRecord(value);
}

function unwrapParkedActionResult(value: unknown): Record<string, unknown> | null {
  const record = parseRecord(value);
  if (!record) return null;
  for (const key of ["result", "content", "data"] as const) {
    const nested = parseRecord(record[key]);
    if (nested?.status || nested?.directive || nested?.action_id) return nested;
  }
  return record;
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

/**
 * Server events that show One is working on the turn: answer text, a tool or
 * agent step, activity, a custom notice, a thought. Run bookkeeping (started,
 * state and message snapshots) is not work the person is waiting on.
 */
const VISIBLE_WORK_EVENT_PREFIXES = ["TEXT_MESSAGE_", "TOOL_CALL_", "ACTIVITY_", "REASONING_", "THINKING_"] as const;

function isVisibleWorkEvent(type: string): boolean {
  return type === "CUSTOM" || VISIBLE_WORK_EVENT_PREFIXES.some((prefix) => type.startsWith(prefix));
}

/** A message (with its pasted text) is longer than the agent reads in one turn. */
export function messageTooLongError(maxChars: number): string {
  return `This message is too long for One to read at once (${maxChars.toLocaleString("en-US")} characters at most). Split it into parts, or attach it as a .txt file.`;
}

/** Shown when a turn failed and no safer, more specific cause is known. */
export const GENERIC_AGENT_CHAT_ERROR =
  "One couldn't complete that response. Please try again.";

/** Shown when a turn's stream stops before the server said it finished or failed. */
export const AGENT_CHAT_STREAM_LOST_ERROR =
  "One lost the connection before finishing that response. Please try again.";

/**
 * A turn whose stream was lost. The server may still finish and save it, so
 * the turn's conversation and start time travel with the error: Retry checks
 * history for this turn before it ever sends the message again.
 */
export class AgentChatStreamLostError extends Error {
  readonly conversationId: string;
  readonly startedAtMs: number;

  constructor(conversationId: string, startedAtMs: number, message = AGENT_CHAT_STREAM_LOST_ERROR) {
    super(message);
    this.name = "AgentChatStreamLostError";
    this.conversationId = conversationId;
    this.startedAtMs = startedAtMs;
  }
}

export { AGENT_CHAT_STREAM_IDLE_MS } from "./agent-chat-liveness";

type ParkedAppActionDirective = {
  actionId: string;
  slots: Record<string, unknown>;
  needsConfirmation: boolean;
  /** The server cleared this as the owner's own request. */
  cleared?: true;
  alwaysAllowed?: true;
  trustedActivationRequired: boolean;
  message: string;
};

function stableSerializeDirectiveValue(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableSerializeDirectiveValue).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableSerializeDirectiveValue(record[key])}`)
    .join(",")}}`;
}

function parkedDirectiveDedupeKey(actionId: string, slots: Record<string, unknown>): string {
  return `${actionId}:${stableSerializeDirectiveValue(slots)}`;
}

const LOCAL_CHAT_CLIENT_ACTION_LABELS: Readonly<Record<string, string>> = {
  "pkm.add": "Add to Memory",
  "preferences.set_theme": "Switch theme",
  "preferences.set_accent_color": "Switch accent color",
  "preferences.set_agent_name": "Rename agent",
  "preferences.set_reasoning_trace": "Toggle reasoning trace",
  "preferences.set_queue_while_replying": "Queue messages while One is replying",
  "preferences.enable_notifications": "Enable notifications",
  "chat.rename_conversation": "Refresh chat title",
  "chat.switch_conversation": "Switch chat",
  "chat.start_new": "Start new chat",
  "chat.clear_main": "Clear Main Chat",
  "chat.delete_conversation": "Delete chat",
  "chat.clear_conversation": "Clear chat",
  "core_files.apply_edit": "Update Core File",
  "tasks.create": "Create task",
  "tasks.complete": "Complete task",
  "tasks.reschedule": "Move reminder",
  "tasks.remove": "Remove task",
  "feed.dismiss_item": "Dismiss Feed item",
  "messages.send_direct": "Send message",
  "circle_chat.send": "Send circle message",
  "advisor_reviews.create": "Send advisor request",
  "earnings.update_request_pricing": "Update request pricing",
  "finance.review_portfolio_import": "Review imported portfolio holdings",
  "finance.commit_portfolio_artifact": "Save imported portfolio to vault",
};

/** Every chat-local action id; each one can arrive as a review card. */
export const LOCAL_CHAT_CLIENT_ACTION_IDS: readonly string[] = Object.keys(LOCAL_CHAT_CLIENT_ACTION_LABELS);

const CONFIRM_REQUIRED_LOCAL_CLIENT_ACTIONS = new Set([
  "chat.clear_main",
  "chat.delete_conversation",
  "chat.clear_conversation",
  "core_files.apply_edit",
  "tasks.remove",
  "feed.dismiss_item",
  "messages.send_direct",
  "circle_chat.send",
  "advisor_reviews.create",
  "earnings.update_request_pricing",
  "finance.commit_portfolio_artifact",
]);

/**
 * Switching or starting a chat is one tap and one tap back. The server clears
 * the card only for the owner's own typed request with no outside text read
 * in that turn; anything else, including an older server, keeps the card.
 */
function localClientActionNeedsCard(actionId: string, payload: Record<string, unknown> | null): boolean {
  if (CONFIRM_REQUIRED_LOCAL_CLIENT_ACTIONS.has(actionId)) return true;
  return OWNER_REQUESTED_CHAT_ACTIONS.has(actionId) && payload?.needsConfirmation !== false;
}

/**
 * How much of the card this directive still needs. The card goes away only when the server
 * says the owner asked in their own words AND the action is in the automatic tier here too.
 * Either side alone keeps it.
 */
function directiveApproval(actionId: string, payload: Record<string, unknown> | null, slots: Record<string, unknown>, needsCard: boolean) {
  if (actionId === "messages.send_direct" && isMemoryShare(slots)) {
    return { requiresConfirmation: true, trustedActivationRequired: true };
  }
  const autoRun = needsCard && payload?.needsConfirmation === false && payload.trustedActivationRequired !== true &&
    approvalTier(actionId, slots) === "auto_execute";
  return {
    requiresConfirmation: needsCard && !autoRun,
    ...(autoRun ? { autoRun: true as const } : {}),
    ...(payload?.alwaysAllowed === true && alwaysAllowCategory(actionId) ? { alwaysAllowed: true as const } : {}),
  };
}

export function parseNativeClientDirectiveToToolEvent(
  directive: { id: string; kind: "action" | "confirm_action" | "navigate"; payload: Record<string, unknown> },
  threadId: string,
): AgentChatToolEvent | null {
  const payload = asRecord(directive.payload);
  if (!payload) return null;
  const actionId = String(payload.actionId || payload.type || "").trim();
  const action = getKaiActionById(actionId);
  const localActionLabel = LOCAL_CHAT_CLIENT_ACTION_LABELS[actionId];
  if (!actionId || (!action && !localActionLabel)) return null;
  const explicitSlots = asRecord(payload.slots);
  if (explicitSlots && actionId === "messages.send_direct" && isMemoryShare(payload)) return null;
  const slots: Record<string, unknown> = explicitSlots ? { ...explicitSlots } : { ...payload };
  if (payload.undo && typeof payload.undo === "object") {
    slots.__undo = payload.undo;
  }
  const explicitConfirmLabel =
    typeof payload?.confirmLabel === "string" && payload.confirmLabel.trim()
      ? payload.confirmLabel.trim()
      : typeof slots.confirmLabel === "string" && slots.confirmLabel.trim()
        ? slots.confirmLabel.trim()
        : null;
  const label = explicitConfirmLabel ?? action?.label ?? localActionLabel ?? "Run action";
  const explicitCard = directive.kind === "confirm_action" || directive.kind === "navigate";
  const approval = directiveApproval(actionId, explicitCard ? null : payload, slots,
    explicitCard ||
    payload.needsConfirmation === true ||
    localClientActionNeedsCard(actionId, payload) ||
    action?.execution_policy === "confirm_required");
  const needsConfirmation = approval.requiresConfirmation;
  const trustedActivationRequired =
    approval.trustedActivationRequired === true || payload.trustedActivationRequired === true ||
    action?.activation_policy === "trusted_activation_required";
  const directiveId = directive.id;
  const callId = `${threadId}:native-directive:${directiveId}`;
  return {
    callId,
    directiveId,
    conversationId: threadId,
    contextRevision: null,
    expiresAt: null,
    actionId,
    label,
    execution: "frontend",
    slots,
    message: describeDirectiveForOwner(actionId, label, slots, {
      requiresConfirmation: needsConfirmation || trustedActivationRequired,
    }),
    ...approval,
    trustedActivationRequired,
    raw: {
      protocol: "native-adk-v1",
      toolName: "pending_directive",
      args: {},
      parked: true,
      statePath: `/hussh:pending_directive:${directiveId}`,
    },
  };
}

export function parseStateActionDirective(
  path: string,
  value: unknown,
  threadId: string,
): AgentChatToolEvent | null {
  const record = asRecord(value);
  if (!record || record.kind !== "action") return null;
  const payload = asRecord(record.payload);
  const actionId = String(payload?.actionId || "").trim();
  const explicitSlots = asRecord(payload?.slots);
  if (payload && explicitSlots && actionId === "messages.send_direct" && isMemoryShare(payload)) return null;
  const action = getKaiActionById(actionId);
  const localActionLabel = LOCAL_CHAT_CLIENT_ACTION_LABELS[actionId];
  if (!actionId || (!action && !localActionLabel)) return null;
  const slots: Record<string, unknown> = explicitSlots
    ? { ...explicitSlots }
    : payload
      ? { ...payload }
      : {};
  if (!explicitSlots && !localActionLabel) return null;
  if (payload?.undo && typeof payload.undo === "object") {
    slots.__undo = payload.undo;
  }

  const explicitConfirmLabel =
    typeof payload?.confirmLabel === "string" && payload.confirmLabel.trim()
      ? payload.confirmLabel.trim()
      : typeof slots.confirmLabel === "string" && slots.confirmLabel.trim()
        ? slots.confirmLabel.trim()
        : null;
  const label = explicitConfirmLabel ?? action?.label ?? localActionLabel ?? "Run action";

  const approval = directiveApproval(actionId, payload, slots,
    payload?.needsConfirmation === true ||
    localClientActionNeedsCard(actionId, payload) ||
    action?.execution_policy === "confirm_required");
  const needsConfirmation = approval.requiresConfirmation;
  const trustedActivationRequired =
    approval.trustedActivationRequired === true || payload?.trustedActivationRequired === true ||
    action?.activation_policy === "trusted_activation_required";
  const directiveId = path.slice("/".length);
  const callId = `${threadId}:state:${directiveId}`;
  return {
    callId,
    directiveId,
    conversationId: threadId,
    contextRevision: null,
    expiresAt: null,
    actionId,
    label,
    execution: "frontend",
    slots,
    message: describeDirectiveForOwner(actionId, label, slots, {
      requiresConfirmation: needsConfirmation || trustedActivationRequired,
    }),
    ...approval,
    trustedActivationRequired,
    raw: {
      protocol: "ag-ui",
      toolName: "pending_directive",
      args: {},
      parked: true,
      statePath: path,
      // The proposal has already completed server-side. There is no model
      // interrupt to resume; the browser's visible tap is the sole authority.
      resume: async () => undefined,
    },
  };
}

/** Reads the directive a run_app_action result carries when it parked an action for the browser. */
export function parseParkedAppActionDirective(content: unknown): ParkedAppActionDirective | null {
  const record = unwrapParkedActionResult(content);
  if (!record) return null;
  const status = String(record.status || "");
  const isProposalDirective = status === "proposal_ready";
  if (
    status !== "ready_to_run" &&
    status !== "confirm_pending" &&
    !isProposalDirective
  ) return null;
  const directive = asRecord(record.directive);
  const actionId = String(
    directive?.actionId || directive?.action_id || record.action_id || "",
  ).trim();
  if (!actionId || (isProposalDirective && actionId !== "consent.request")) return null;
  const slots = asRecord(directive?.slots || directive?.slot_values) || {};
  const needsConfirmation =
    directive?.needsConfirmation === true || directive?.needs_confirmation === true;
  if (isProposalDirective && !needsConfirmation) return null;
  return {
    actionId,
    slots,
    needsConfirmation:
      needsConfirmation || status === "confirm_pending",
    ...(directive?.needsConfirmation === false && !needsConfirmation && status === "ready_to_run" ? { cleared: true as const } : {}),
    ...(directive?.alwaysAllowed === true ? { alwaysAllowed: true as const } : {}),
    trustedActivationRequired:
      directive?.trustedActivationRequired === true ||
      directive?.trusted_activation_required === true,
    message: String(record.message || ""),
  };
}

/**
 * list_pending_information_requests answers with request ids only (labels
 * come from the owner's own pending lookup); the workspace turns each id into
 * the same card an FCM push would, so approving stays a tap on this device.
 */
export function parsePendingConsentRequestIds(toolName: string, content: unknown): string[] {
  if (toolName !== "list_pending_information_requests") return [];
  const record = unwrapParkedActionResult(content);
  if (!record || record.status !== "ok") return [];
  const ids = Array.isArray(record.pendingRequestIds) ? record.pendingRequestIds : [];
  return ids
    .map((value) => String(value ?? "").trim())
    .filter((value, index, all) => value.length > 0 && all.indexOf(value) === index)
    .slice(0, 20);
}

/**
 * App-owned presentation for every tool on One's roster: the Activity row's
 * label and sentence, and the present-tense phrase the chat header shows while
 * the call runs. Keyed by the server's own tool identity, never by provider
 * text. A roster tool missing here rendered as a generic "Agent step" row live
 * and vanished from restored history, so the backend history allowlist
 * (`_ACTIVITY_TOOLS` in consent-protocol/api/routes/one/agent_chat.py) mirrors
 * these keys and a backend test holds both to the roster.
 */
const SERVER_TOOL_PRESENTATION: Record<
  string,
  { label: string; message: string; activity: string }
> = {
  discover_person_information: {
    label: "Available information",
    message: "Checking what this person makes available to request.",
    activity: "Checking what they share",
  },
  list_pending_information_requests: {
    label: "Pending requests",
    message: "Checking what is waiting on you.",
    activity: "Checking pending requests",
  },
  propose_information_request: {
    label: "Information request",
    message: "Preparing an information request for your confirmation.",
    activity: "Preparing a request",
  },
  propose_request_counter_offer: {
    label: "Counter-offer",
    message: "Preparing a counter-offer card for your confirmation.",
    activity: "Preparing a counter-offer",
  },
  propose_request_revocation: {
    label: "Revoke shared answer",
    message: "Preparing a revocation and disposal confirmation card.",
    activity: "Preparing revocation",
  },
  list_my_connections: {
    label: "Connections",
    message: "Checking your current connections.",
    activity: "Checking your connections",
  },
  inspect_selected_drive_files: {
    label: "Google Drive",
    message: "Checking selected file status.",
    activity: "Checking Drive files",
  },
  inspect_private_connectors: {
    label: "Connectors",
    message: "Checking your saved connectors.",
    activity: "Checking your connectors",
  },
  manage_connector: {
    label: "Connectors",
    message: "Checking your connector setup.",
    activity: "Checking connector setup",
  },
  sync_plaid_connector: {
    label: "Plaid",
    message: "Synced live balances from your linked institutions.",
    activity: "Syncing live Plaid balances",
  },
  read_plaid_mirror: {
    label: "Plaid",
    message: "Checked your connected financial accounts.",
    activity: "Reading connected accounts",
  },
  probe_private_connector: {
    label: "Connectors",
    message: "Checking that server.",
    activity: "Checking the server",
  },
  discover_workspace_tools: {
    label: "Connector access",
    message: "Checking which connected capabilities are available.",
    activity: "Checking connector access",
  },
  read_workspace_tool: {
    label: "Connected app read",
    message: "Reading the selected connected capability.",
    activity: "Reading a connected app",
  },
  read_selected_drive_search_result: {
    label: "Google Drive",
    message: "Checking the selected file.",
    activity: "Checking a Drive file",
  },
  ask_email_agent: {
    label: "Gmail",
    message: "Checking your mail.",
    activity: "Checking your Gmail",
  },
  ask_documents_agent: {
    label: "Google Drive",
    message: "Searching your Drive for this answer.",
    activity: "Searching your Drive",
  },
  ask_connected_systems_agent: {
    label: "Connected systems",
    message: "Checking the connected-systems request.",
    activity: "Checking connected systems",
  },
  ask_consent_agent: {
    label: "Consent",
    message: "Checking the consent request.",
    activity: "Checking consent",
  },
  list_pending_connection_requests: {
    label: "Connection requests",
    message: "Checking your pending connection requests.",
    activity: "Checking connection requests",
  },
  google_search: {
    label: "Web search",
    message: "Searching the public web.",
    activity: "Searching the web",
  },
  finance: {
    label: "Finance",
    message: "Asking the finance specialist.",
    activity: "Checking your finances",
  },
  [ACCOUNT_CONTEXT_TOOL]: { label: "Account", activity: "Reading your account", message: "Reading your account for this answer." },
  show_market_gainers: {
    label: "Top gainers",
    message: "Opening the market gainers card.",
    activity: "Opening top gainers",
  },
  show_portfolio_card: {
    label: "Portfolio",
    message: "Opening the portfolio card.",
    activity: "Opening portfolio",
  },
  [PORTFOLIO_CONTEXT_TOOL]: {
    label: "Portfolio",
    message: "Reading saved portfolio details.",
    activity: "Finance is reading your portfolio",
  },
  show_portfolio_upload: {
    label: "Portfolio upload",
    message: "Opening the portfolio upload card.",
    activity: "Opening portfolio upload",
  },
  show_save_login_card: {
    label: "Save a login",
    message: "Opening the secure login card.",
    activity: "Opening secure login card",
  },
  show_share_login_card: {
    label: "Send a login",
    message: "Opening the secure send card.",
    activity: "Opening secure send card",
  },
  show_stock_preview: {
    label: "Stock analysis preview",
    message: "Opening the stock analysis preview.",
    activity: "Opening stock analysis preview",
  },
  get_market_quotes: {
    label: "Market quotes",
    message: "Checking live market prices.",
    activity: "Finance is checking market prices",
  },
  get_market_movers: {
    label: "Market movers",
    message: "Checking today's top market gainers and losers.",
    activity: "Finance is checking market movers",
  },
  get_ticker_news: {
    label: "Stock news",
    message: "Reading recent stock headlines.",
    activity: "Finance is reading stock headlines",
  },
  get_cached_stock_verdict: {
    label: "Stock view",
    message: "Checking the stock's price, value and outlook.",
    activity: "Finance is checking the stock",
  },
  get_stock_verdict: {
    label: "Stock view",
    message: "Checking the stock's quality and today's price.",
    activity: "Finance is checking the stock",
  },
  read_portfolio_snapshot: {
    label: "Your portfolio",
    message: "Reading your saved portfolio.",
    activity: "Finance is reading your portfolio",
  },
  read_plaid_financial_posture: {
    label: "Linked accounts",
    message: "Reading your linked banking and investment balances.",
    activity: "Reading linked balances",
  },
  run_portfolio_optimizer: {
    label: "Portfolio review",
    message: "Reviewing how your money is spread and what to do first.",
    activity: "Reviewing your portfolio",
  },
  run_stock_debate: {
    label: "Stock research",
    message: "Checking the public quote and available stock research.",
    activity: "Checking stock research",
  },
  read_advisor_brochure_fees: {
    label: "Advisor fees",
    message: "Reading each advisor's published fees.",
    activity: "Reading advisor fees",
  },
  import_portfolio_artifact: {
    label: "Statement import",
    message: "Preparing your brokerage statement import for confirmation.",
    activity: "Importing brokerage statement",
  },
  propose_wallet_card_action: {
    label: "Wallet card",
    message: "Preparing a secure on-device wallet card action.",
    activity: "Preparing wallet action",
  },
  get_earnings_summary: {
    label: "Earnings",
    message: "Checking your consent marketplace earnings summary.",
    activity: "Checking earnings summary",
  },
  get_weekly_money_flywheel: {
    label: "Weekly money brief",
    message: "Preparing your cross-agent weekly money brief.",
    activity: "Preparing weekly money brief",
  },
  ask_memory_agent: {
    label: "Your memory",
    message: "Checking what One remembers.",
    activity: "Checking your memory",
  },
  read_my_pkm_domain_summary: {
    label: "Your memory",
    message: "Reading your memory summary.",
    activity: "Reading your memory",
  },
  add_to_pkm: {
    label: "Memory",
    message: "Saving this to your memory.",
    activity: "Saving to your memory",
  },
  search_wiki: {
    label: "Personal wiki",
    message: "Searching your personal notes.",
    activity: "Searching your notes",
  },
  read_wiki_page: {
    label: "Personal wiki",
    message: "Reading your personal note.",
    activity: "Reading a personal note",
  },
  trace_claim: {
    label: "Personal wiki",
    message: "Checking note sources and updates.",
    activity: "Checking note sources",
  },
  optimize_personal_memory: {
    label: "Memory optimization",
    message: "Consolidating and optimizing your personal memory.",
    activity: "Optimizing memory",
  },
  read_my_profile_status: {
    label: "Profile",
    message: "Checking your profile.",
    activity: "Checking your profile",
  },
  ask_location_agent: {
    label: "Location",
    message: "Checking the location request.",
    activity: "Checking location",
  },
  propose_location_action: {
    label: "Location review",
    message: "Preparing the location action for review.",
    activity: "Preparing location review",
  },
  list_my_location_circles: {
    label: "Location circles",
    message: "Checking your circles.",
    activity: "Checking your circles",
  },
  get_location_circle_members: {
    label: "Location circles",
    message: "Checking circle members.",
    activity: "Checking circle members",
  },
  list_my_location_shares: {
    label: "Location sharing",
    message: "Checking who sees your location.",
    activity: "Checking location sharing",
  },
  list_location_shared_with_me: {
    label: "Location sharing",
    message: "Checking locations shared with you.",
    activity: "Checking shared locations",
  },
  list_pending_location_requests: {
    label: "Location requests",
    message: "Checking location requests waiting on you.",
    activity: "Checking location requests",
  },
  list_my_outgoing_location_requests: {
    label: "Location requests",
    message: "Checking location requests you sent.",
    activity: "Checking sent location requests",
  },
  list_eligible_location_recipients: {
    label: "Location recipients",
    message: "Checking who you can share location with.",
    activity: "Checking eligible location recipients",
  },
  get_location_sharing_history: {
    label: "Location history",
    message: "Checking your location sharing history.",
    activity: "Checking location sharing history",
  },
  get_location_checkin_history: {
    label: "Check-in history",
    message: "Checking your check-in history.",
    activity: "Checking check-in history",
  },
  get_last_sos_summary: {
    label: "SMS alert history",
    message: "Checking your last SMS alert summary.",
    activity: "Checking last SMS alert summary",
  },
  list_my_public_location_links: {
    label: "Public location links",
    message: "Checking your active public location links.",
    activity: "Checking public location links",
  },
  get_location_setup_status: {
    label: "Location setup",
    message: "Checking your device location permission and setup.",
    activity: "Checking location setup status",
  },
  list_information_shared_with_me: {
    label: "Shared with you",
    message: "Checking information shared with you.",
    activity: "Checking what is shared with you",
  },
  list_active_grants: {
    label: "Access grants",
    message: "Checking who has access.",
    activity: "Checking access grants",
  },
  list_my_outgoing_information_requests: {
    label: "Sent requests",
    message: "Checking requests you sent.",
    activity: "Checking sent requests",
  },
  propose_document_request: {
    label: "Document request",
    message: "Preparing a document request for your confirmation.",
    activity: "Preparing a document request",
  },
  list_available_models: {
    label: "Models",
    message: "Checking available models.",
    activity: "Checking models",
  },
  set_preferred_model: {
    label: "Models",
    message: "Updating your preferred model.",
    activity: "Updating your model",
  },
  propose_style_settings: {
    label: "Writing style",
    message: "Preparing a writing style change for you to review in Settings.",
    activity: "Preparing a style change",
  },
  calendar_invitations: {
    label: "Google Calendar",
    message: "Reading your received invitations.",
    activity: "Reading invitations",
  },
  open_calendar_invitation: {
    label: "Google Calendar",
    message: "Preparing your invitation review.",
    activity: "Reviewing an invitation",
  },
  read_my_day: {
    label: "Your day",
    message: "Looking at your calendars, mail and tasks together.",
    activity: "Checking your day",
  },
  calendar_summary: {
    label: "Google Calendar",
    message: "Summarizing your calendar.",
    activity: "Checking your Calendar",
  },
  calendar_insights: {
    label: "Google Calendar",
    message: "Reading your week's meeting load.",
    activity: "Reviewing your week",
  },
  calendar_meeting_notes: {
    label: "Google Calendar",
    message: "Reading the meeting notes you can access.",
    activity: "Reading meeting notes",
  },
  calendar_evidence_check: {
    label: "Google Calendar",
    message: "Checking each point against the notes.",
    activity: "Checking the notes",
  },
  calendar_changes: {
    label: "Google Calendar",
    message: "Checking what changed on your calendar.",
    activity: "Checking calendar changes",
  },
  calendar_events: {
    label: "Google Calendar",
    message: "Reading your calendar events.",
    activity: "Reading your Calendar",
  },
  calendar_calendars: {
    label: "Google Calendar",
    message: "Finding your calendars.",
    activity: "Reading your calendars",
  },
  calendar_event_detail: {
    label: "Google Calendar",
    message: "Reading the event details.",
    activity: "Reading an event",
  },
  calendar_availability: {
    label: "Google Calendar",
    message: "Checking your availability.",
    activity: "Checking availability",
  },
  calendar_free_slots: {
    label: "Google Calendar",
    message: "Finding free time on your calendar.",
    activity: "Finding free time",
  },
  calendar_shared_free_slots: {
    label: "Google Calendar",
    message: "Checking free time across your Calendar accounts.",
    activity: "Finding shared free time",
  },
  calendar_opening_detail: {
    label: "Google Calendar",
    message: "Reading a saved free-time option.",
    activity: "Showing a free-time option",
  },
  propose_calendar_event: {
    label: "Google Calendar",
    message: "Preparing an event for your confirmation.",
    activity: "Preparing an event",
  },
  propose_calendar_reschedule: {
    label: "Google Calendar",
    message: "Preparing a reschedule for your confirmation.",
    activity: "Preparing a reschedule",
  },
  propose_calendar_cancellation: {
    label: "Google Calendar",
    message: "Preparing a cancellation for your confirmation.",
    activity: "Preparing a cancellation",
  },
  confirm_prepared_calendar_proposal: {
    label: "Google Calendar",
    message: "Confirming your calendar change.",
    activity: "Confirming calendar change",
  },
  calendar_schedules: {
    label: "Google Calendar",
    message: "Reading your availability schedules.",
    activity: "Reading your schedules",
  },
  calendar_booking_links: {
    label: "Google Calendar",
    message: "Reading your booking links.",
    activity: "Reading booking links",
  },
  propose_calendar_schedule: {
    label: "Google Calendar",
    message: "Preparing an availability schedule for your confirmation.",
    activity: "Preparing a schedule",
  },
  propose_calendar_booking_link: {
    label: "Google Calendar",
    message: "Preparing a booking link for your confirmation.",
    activity: "Preparing a booking link",
  },
  files: {
    label: "Private Files",
    message: "Working with your private files.",
    activity: "Checking Private Files",
  },
  search_files: {
    label: "Private Files",
    message: "Searching your private files.",
    activity: "Searching Private Files",
  },
  read_file: {
    label: "Private Files",
    message: "Reading a private file.",
    activity: "Reading a private file",
  },
  write_file: {
    label: "Private Files",
    message: "Saving a private file.",
    activity: "Saving a private file",
  },
  create_folder: {
    label: "Private Files",
    message: "Creating a private folder.",
    activity: "Creating a folder",
  },
  organize_file: {
    label: "Private Files",
    message: "Organizing your private files.",
    activity: "Organizing a file",
  },
  propose_file_schedule: {
    label: "Private Files",
    message: "Preparing a file schedule for your review.",
    activity: "Preparing a file schedule",
  },
  propose_pod_schedule: {
    label: "Schedules",
    message: "Preparing a recurring schedule for your review.",
    activity: "Preparing a recurring schedule",
  },
  review_pod_schedule_control: {
    label: "Scheduled runs",
    message: "Preparing the scheduled run for your review.",
    activity: "Reviewing a scheduled run",
  },
  review_saved_goal_workspace: {
    label: "Saved goals and tasks",
    message: "Opening saved items for you to review.",
    activity: "Finding saved goals and tasks",
  },
  propose_goal_plan: {
    label: "Goal plan",
    message: "Preparing a goal plan for you to review.",
    activity: "Preparing a goal plan",
  },
  open_gmail_email_draft: {
    label: "Gmail",
    message: "Opening an email draft.",
    activity: "Drafting an email",
  },
  open_gmail_information_request_reply: {
    label: "Gmail",
    message: "Opening a reply draft.",
    activity: "Drafting a reply",
  },
  open_gmail_reply_draft: {
    label: "Gmail",
    message: "Opening a threaded reply draft.",
    activity: "Drafting a reply",
  },
  open_gmail_forward_draft: {
    label: "Gmail",
    message: "Opening a forwarded email draft.",
    activity: "Drafting a forward",
  },
  gmail_search_mail: {
    label: "Gmail",
    message: "Searching your Gmail.",
    activity: "Searching your Gmail",
  },
  gmail_scan_receipts: {
    label: "Gmail",
    message: "Scanning your Gmail receipts and invoices.",
    activity: "Scanning receipts and invoices",
  },
  gmail_read_thread: {
    label: "Gmail",
    message: "Reading the email conversation.",
    activity: "Reading an email thread",
  },
  gmail_read_attachment: {
    label: "Gmail",
    message: "Reading the email attachment.",
    activity: "Reading an email attachment",
  },
  gmail_list_needs_reply: {
    label: "Gmail",
    message: "Checking emails waiting on your reply.",
    activity: "Checking replies needed",
  },
  gmail_mailbox_insights: {
    label: "Gmail",
    message: "Checking your Gmail status and insights.",
    activity: "Checking Gmail insights",
  },
  gmail_manage_labels: {
    label: "Gmail",
    message: "Updating your Gmail labels.",
    activity: "Managing Gmail labels",
  },
  gmail_manage_drafts: {
    label: "Gmail",
    message: "Managing your Gmail drafts.",
    activity: "Managing Gmail drafts",
  },
  gmail_manage_settings: {
    label: "Gmail",
    message: "Managing your Gmail settings.",
    activity: "Managing Gmail settings",
  },
  propose_gmail_mailbox_change: {
    label: "Gmail",
    message: "Preparing a mailbox change for your confirmation.",
    activity: "Preparing a mailbox change",
  },
  propose_gmail_todo: {
    label: "Gmail",
    message: "Preparing email follow-ups for your confirmation.",
    activity: "Preparing follow-ups",
  },
  propose_drive_share: {
    label: "Google Drive",
    message: "Preparing a Drive share for your confirmation.",
    activity: "Preparing a Drive share",
  },
  propose_drive_bulk_share: {
    label: "Google Drive",
    message: "Preparing saved Drive files for your review.",
    activity: "Preparing a Drive share",
  },
  propose_drive_file_share: {
    label: "Google Drive",
    message: "Preparing a Drive share for your confirmation.",
    activity: "Preparing a Drive share",
  },
  propose_drive_file_trash: {
    label: "Google Drive",
    message: "Preparing a Drive removal for your confirmation.",
    activity: "Preparing a Drive removal",
  },
  create_drive_file: {
    label: "Google Drive",
    message: "Creating a Drive file.",
    activity: "Creating a Drive file",
  },
  copy_drive_file: {
    label: "Google Drive",
    message: "Copying a Drive file.",
    activity: "Copying a Drive file",
  },
  move_drive_file: {
    label: "Google Drive",
    message: "Moving a Drive file.",
    activity: "Moving a Drive file",
  },
  comment_on_drive_file: {
    label: "Google Drive",
    message: "Adding a Drive comment.",
    activity: "Commenting in Drive",
  },
  open_screen: {
    label: "App navigation",
    message: "Opening a screen in the app.",
    activity: "Opening a screen",
  },
  run_app_action: {
    label: "App action",
    message: "Running an action in the app.",
    activity: "Working in the app",
  },
  propose_app_action: {
    label: "App action",
    message: "Preparing an action for your confirmation.",
    activity: "Preparing an action",
  },
  report_no_app_action: {
    label: "App action",
    message: "No app action was needed.",
    activity: "Choosing the next step",
  },
  list_app_actions: {
    label: "App actions",
    message: "Looking up what One can do here.",
    activity: "Looking up actions",
  },
  start_app_goal: {
    label: "App task",
    message: "Starting a task in the app.",
    activity: "Starting a task",
  },
  continue_app_goal: {
    label: "App task",
    message: "Continuing the task in the app.",
    activity: "Continuing the task",
  },
  resolve_onboarding_goal: {
    label: "Setup",
    message: "Checking your setup goal.",
    activity: "Checking your setup",
  },
  get_current_time: {
    label: "Time",
    message: "Checking the current time.",
    activity: "Checking the time",
  },
  get_my_location: {
    label: "Location",
    message: "Using your approximate location for this answer.",
    activity: "Checking your location",
  },
  get_my_location_live_summary: {
    label: "Location summary",
    message: "Checking your active location shares and safety status.",
    activity: "Checking your active location shares",
  },
  // Rendered as chips under the answer, never as an Activity row; named here so
  // the roster label guard holds and no surface falls back to "Agent step".
  suggest_follow_ups: {
    label: "Follow-up ideas",
    message: "Suggesting what you could ask next.",
    activity: "Suggesting next questions",
  },
  // ADK's own confirmation step for a reviewed connector call. Live only:
  // history restores the reviewed call's row, never this envelope.
  adk_request_confirmation: {
    label: "Your review",
    message: "Waiting for your review.",
    activity: "Waiting for your review",
  },
  list_skills: {
    label: "Guidance",
    message: "Checking available domain skills.",
    activity: "Checking skills",
  },
  load_skill: {
    label: "Guidance",
    message: "Loading domain guidance.",
    activity: "Loading skill",
  },
  load_skill_resource: {
    label: "Guidance",
    message: "Reading domain reference.",
    activity: "Reading reference",
  },
  start_browser_task: {
    label: "Browser",
    message: "Working in the browser.",
    activity: "Running browser task",
  },
  read_google_drive: {
    label: "Google Drive",
    message: "Reading from Google Drive.",
    activity: "Reading Google Drive",
  },
  discover_google_drive_tools: {
    label: "Google Drive",
    message: "Checking Google Drive access.",
    activity: "Checking Drive access",
  },
  load_tools: {
    label: "Getting ready",
    message: "Got ready for this request.",
    activity: "Getting ready",
  },
  edit_file: {
    label: "Private Files",
    message: "Updating a private file.",
    activity: "Editing a private file",
  },
  propose_file_trash: {
    label: "Private Files",
    message: "Preparing a file deletion for your confirmation.",
    activity: "Preparing file deletion",
  },
  restore_file: {
    label: "Private Files",
    message: "Restoring a private file from trash.",
    activity: "Restoring a private file",
  },
  undo_file_change: {
    label: "Private Files",
    message: "Undoing the latest file change.",
    activity: "Undoing file change",
  },
  promote_chat_attachment: {
    label: "Private Files",
    message: "Saving the chat attachment to your private files.",
    activity: "Saving attachment to files",
  },
  unpromote_chat_attachment: {
    label: "Private Files",
    message: "Removing the saved attachment copy from your files.",
    activity: "Undoing saved attachment",
  },
  read_core_file: {
    label: "Core Files",
    message: "Reading one of your core agent files.",
    activity: "Reading a core file",
  },
  propose_core_file_edit: {
    label: "Core Files",
    message: "Preparing a core file update for your confirmation.",
    activity: "Preparing core file update",
  },
  set_theme: {
    label: "Appearance",
    message: "Updating your app theme.",
    activity: "Updating app theme",
  },
  set_accent_color: {
    label: "Appearance",
    message: "Updating your accent color.",
    activity: "Updating accent color",
  },
  set_agent_name: {
    label: "Preferences",
    message: "Updating your agent display name.",
    activity: "Updating agent name",
  },
  set_reasoning_trace: {
    label: "Preferences",
    message: "Updating your reasoning display preference.",
    activity: "Updating reasoning display",
  },
  set_queue_while_replying: {
    label: "Preferences",
    message: "Updating how messages send while One replies.",
    activity: "Updating message sending",
  },
  check_or_enable_notifications: {
    label: "Notifications",
    message: "Checking your notification preference.",
    activity: "Checking notifications",
  },
  list_chats: {
    label: "Chats",
    message: "Listing your recent conversations.",
    activity: "Checking your chats",
  },
  search_chats: {
    label: "Chats",
    message: "Searching your past conversations.",
    activity: "Searching your chats",
  },
  rename_chat: {
    label: "Chats",
    message: "Renaming the conversation.",
    activity: "Renaming conversation",
  },
  switch_chat: {
    label: "Chats",
    message: "Opening the requested conversation.",
    activity: "Switching conversation",
  },
  start_new_chat: {
    label: "Chats",
    message: "Starting a fresh conversation.",
    activity: "Starting a new chat",
  },
  propose_clear_or_delete_chat: {
    label: "Chats",
    message: "Preparing a chat clear or delete confirmation.",
    activity: "Preparing chat removal",
  },
  list_tasks: {
    label: "Tasks",
    message: "Checking your saved tasks.",
    activity: "Checking your tasks",
  },
  create_task: {
    label: "Tasks",
    message: "Saving a new task.",
    activity: "Creating a task",
  },
  complete_task: {
    label: "Tasks",
    message: "Marking the task complete.",
    activity: "Completing a task",
  },
  reschedule_task: {
    label: "Tasks",
    message: "Moving the reminder.",
    activity: "Moving a reminder",
  },
  propose_remove_task: {
    label: "Tasks",
    message: "Preparing a task removal for your confirmation.",
    activity: "Preparing task removal",
  },
  list_feed_activity: {
    label: "Feed",
    message: "Checking your recent Feed updates.",
    activity: "Checking your Feed",
  },
  dismiss_feed_item: {
    label: "Feed",
    message: "Preparing to dismiss the Feed update.",
    activity: "Dismissing Feed update",
  },
  list_recent_messages: {
    label: "Messages",
    message: "Checking your recent direct messages.",
    activity: "Checking direct messages",
  },
  read_message_thread: {
    label: "Messages",
    message: "Reading the message conversation.",
    activity: "Reading a message thread",
  },
  list_circle_messages: {
    label: "Circle chat",
    message: "Checking recent messages in your circle.",
    activity: "Checking circle chat",
  },
  list_circle_members: {
    label: "Circle members",
    message: "Checking who is in your circle.",
    activity: "Checking circle members",
  },
  propose_send_message: {
    label: "Messages",
    message: "Preparing a direct message for your approval.",
    activity: "Drafting a direct message",
  },
  propose_send_circle_message: {
    label: "Circle chat",
    message: "Preparing a circle message for your approval.",
    activity: "Drafting a circle message",
  },
  get_advisor_setup_status: {
    label: "Advisors",
    message: "Checking your financial advisor setup.",
    activity: "Checking advisor setup",
  },
  search_verified_advisors: {
    label: "Advisors",
    message: "Searching verified financial advisors.",
    activity: "Searching verified advisors",
  },
  prepare_advisor_review_brief: {
    label: "Advisor brief",
    message: "Preparing an advisor review brief for your approval.",
    activity: "Preparing advisor brief",
  },
  propose_advisor_enquiry_or_booking: {
    label: "Advisor request",
    message: "Preparing your advisor enquiry or booking for confirmation.",
    activity: "Preparing advisor request",
  },
  get_my_earnings_summary: {
    label: "Earnings",
    message: "Checking your earnings summary.",
    activity: "Checking earnings",
  },
  get_my_request_pricing: {
    label: "Request pricing",
    message: "Checking your request pricing rules.",
    activity: "Checking request pricing",
  },
  list_my_payout_history: {
    label: "Payouts",
    message: "Checking your payout history.",
    activity: "Checking payout history",
  },
  propose_request_pricing_update: {
    label: "Request pricing",
    message: "Preparing a pricing update for your confirmation.",
    activity: "Preparing pricing update",
  },
  record_savings_entry: {
    label: "Savings ledger",
    message: "Recording a savings entry in your private ledger.",
    activity: "Recording a savings entry",
  },
  get_savings_ledger: {
    label: "Savings ledger",
    message: "Checking your savings ledger and totals.",
    activity: "Checking your savings ledger",
  },
  upsert_bill_rule: {
    label: "Recurring bills",
    message: "Saving your recurring bill rule and threshold.",
    activity: "Updating a bill rule",
  },
  list_bill_rules: {
    label: "Recurring bills",
    message: "Checking your saved recurring bill rules.",
    activity: "Checking your bill rules",
  },
  record_order_preference: {
    label: "Order preferences",
    message: "Saving your order preference in private memory.",
    activity: "Saving an order preference",
  },
  lookup_order_preferences: {
    label: "Order preferences",
    message: "Checking your saved order preferences.",
    activity: "Checking order preferences",
  },
  prepare_bill_payment: {
    label: "Bill payment",
    message: "Preparing a bill payment for your approval.",
    activity: "Preparing a bill payment",
  },
};

const WORKSPACE_PROVIDER_NAMES: Record<string, string> = {
  gmail: "Gmail",
  drive: "Google Drive",
  calendar: "Google Calendar",
  plaid: "Plaid",
  stripe: "Stripe",
  custom: "Connectors",
};

/**
 * Connector setup and reads name the product once the call's provider is
 * known, so "connect our bank account" reads "Plaid · Checking Plaid" rather
 * than a generic connector row. Only the fixed enum above ever labels a step;
 * any other provider value keeps the generic presentation.
 */
function workspaceToolPresentation(
  toolName: string,
  provider: unknown,
): { label: string; message: string; activity: string } | null {
  const name = typeof provider === "string" ? WORKSPACE_PROVIDER_NAMES[provider] : undefined;
  if (!name) return null;
  if (toolName === "discover_workspace_tools") {
    return { label: name, message: `Checking ${name} access.`, activity: `Checking ${name} access` };
  }
  if (toolName === "read_workspace_tool") {
    return { label: name, message: `Reading ${name}.`, activity: `Reading ${name}` };
  }
  if (toolName === "manage_connector") {
    return {
      label: name,
      message: provider === "custom" ? "Checking your saved connectors." : `Preparing ${name} setup.`,
      activity: provider === "custom" ? "Checking your connectors" : `Preparing ${name}`,
    };
  }
  return null;
}

const ADK_TRACE_PROVIDERS = new Set<AdkToolTraceProvider>([
  "gmail",
  "calendar",
  "drive",
  "memory",
  "consent",
  "location",
  "finance",
  "wallet",
  "web",
  "browser",
]);

const ADK_TRACE_STATUSES = new Set<AdkToolTraceStatus>([
  "ok",
  "input_required",
  "proposal_ready",
  "blocked",
  "failed",
]);

export function parseSafeAdkTrace(source: unknown): AdkToolTrace | null {
  const outer = asRecord(source);
  const candidate = asRecord(outer?.adk_trace ?? outer);
  if (!candidate) return null;
  const tool = typeof candidate.tool === "string" ? candidate.tool.trim() : "";
  const provider = candidate.provider as AdkToolTraceProvider;
  const status = candidate.status as AdkToolTraceStatus;
  if (
    !/^[a-z][a-z0-9_]{1,95}$/.test(tool) ||
    /^mcp_[0-9a-f]{40}$/.test(tool) ||
    !ADK_TRACE_PROVIDERS.has(provider) ||
    !ADK_TRACE_STATUSES.has(status)
  ) {
    return null;
  }
  const trace: AdkToolTrace = { tool, provider, status };
  if (
    typeof candidate.item_count === "number" &&
    Number.isInteger(candidate.item_count) &&
    candidate.item_count >= 0 &&
    candidate.item_count <= 10_000
  ) {
    trace.item_count = candidate.item_count;
  }
  const rawWindow = asRecord(candidate.window);
  if (rawWindow) {
    const window: AdkToolTraceWindow = {};
    if (typeof rawWindow.start_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawWindow.start_date)) {
      window.start_date = rawWindow.start_date;
    }
    if (typeof rawWindow.end_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawWindow.end_date)) {
      window.end_date = rawWindow.end_date;
    }
    if (
      typeof rawWindow.days === "number" &&
      Number.isInteger(rawWindow.days) &&
      rawWindow.days >= 1 &&
      rawWindow.days <= 3660
    ) {
      window.days = rawWindow.days;
    }
    if (window.start_date || window.end_date || window.days !== undefined) {
      trace.window = window;
    }
  }
  const rawErrorCode =
    typeof candidate.error_code === "string"
      ? candidate.error_code
      : typeof candidate.reason === "string"
        ? candidate.reason
        : typeof candidate.code === "string"
          ? candidate.code
          : "";
  const safeErrorCode = rawErrorCode.trim().toLowerCase();
  if (/^[a-z0-9_.:-]{2,64}$/.test(safeErrorCode)) {
    trace.error_code = safeErrorCode;
  }
  if (tool === "confirm_prepared_calendar_proposal" && status === "ok") {
    const rawProposalId =
      typeof candidate.proposal_id === "string"
        ? candidate.proposal_id.trim()
        : typeof candidate.proposalId === "string"
          ? candidate.proposalId.trim()
          : "";
    if (/^gcal_[A-Za-z0-9_-]{16,64}$/.test(rawProposalId)) {
      trace.proposal_id = rawProposalId;
    }
  }
  return trace;
}

const TRACE_PROVIDER_LABELS: Record<AdkToolTraceProvider, string> = {
  gmail: "Gmail",
  calendar: "Google Calendar",
  drive: "Google Drive",
  memory: "private memory",
  consent: "consent access",
  location: "Location",
  finance: "financial data",
  wallet: "saved cards",
  web: "the web",
  browser: "the browser",
};

function formatFailedAdkTraceSummary(trace: AdkToolTrace): string {
  const providerLabel = TRACE_PROVIDER_LABELS[trace.provider] ?? "that service";
  const code = (trace.error_code ?? "").toLowerCase();
  if (
    code.includes("reauth") ||
    code.includes("reconnect") ||
    code.includes("invalid_grant") ||
    code.includes("token_expired") ||
    code.includes("auth_expired") ||
    code.includes("unauthorized") ||
    code.includes("insufficient_scope") ||
    code === "401" ||
    code === "403"
  ) {
    return `${providerLabel} needs to be reconnected before checking that.`;
  }
  if (code.includes("vault_locked") || code.includes("unlock_required")) {
    return "Unlock your vault, then try that step again.";
  }
  if (code.includes("timeout") || code.includes("deadline")) {
    return `${providerLabel} took too long to respond. Try again in a moment.`;
  }
  if (code.includes("rate_limit") || code.includes("quota") || code === "429") {
    return `${providerLabel} is temporarily busy. Try again shortly.`;
  }
  if (code.includes("not_found") || code === "404") {
    return `No matching ${providerLabel} item was found. Check the name or try a broader search.`;
  }
  if (
    code.includes("unavailable") ||
    code.includes("network") ||
    code.includes("connection") ||
    code === "502" ||
    code === "503"
  ) {
    return `Could not reach ${providerLabel} right now. Check your connection and try again.`;
  }
  if (trace.provider === "gmail" || trace.provider === "calendar" || trace.provider === "drive") {
    return `Could not finish checking ${providerLabel}. Try again or reconnect ${providerLabel} in Connectors.`;
  }
  if (trace.provider === "finance" || trace.provider === "wallet" || trace.provider === "memory") {
    return `Could not read ${providerLabel} right now. Make sure your vault is unlocked and try again.`;
  }
  if (trace.provider === "location") {
    return "Could not read Location right now. Check location permissions and try again.";
  }
  return `Could not finish checking ${providerLabel} right now. Try again.`;
}

const TRACE_DAY_FORMAT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function traceDay(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : TRACE_DAY_FORMAT.format(date);
}

/** The searched period in words ("over 7 days", "from Dec 1 to Dec 7"), never "7d" or raw ISO dates. */
export function traceWindowNote(window: AdkToolTraceWindow | undefined): string {
  if (window?.days) return window.days === 1 ? " over 1 day" : ` over ${window.days} days`;
  const start = window?.start_date ? traceDay(window.start_date) : null;
  const end = window?.end_date ? traceDay(window.end_date) : null;
  if (!start || !end) return "";
  return start === end ? ` on ${start}` : ` from ${start} to ${end}`;
}

export function formatAdkTraceSummary(trace: AdkToolTrace): string | null {
  if (trace.status === "blocked") {
    // A repeat read refused after this turn's read already returned results.
    // The connector worked, so the row must not ask for access.
    if (trace.error_code === "connector_read_complete") return "Already read this turn.";
    if (trace.provider === "calendar") return "Needs Google Calendar access.";
    if (trace.provider === "gmail") return "Needs Gmail access.";
    if (trace.provider === "drive") return "Needs Google Drive access.";
    if (trace.provider === "finance") return "Needs financial connection.";
    return "Needs permission or review.";
  }
  if (trace.status === "failed") return formatFailedAdkTraceSummary(trace);
  if (trace.status === "input_required") return "Waiting for more detail.";
  if (trace.status === "proposal_ready" && trace.item_count === undefined) {
    return "Ready for your confirmation.";
  }
  if (trace.tool === "calendar_event_detail" && trace.item_count === undefined) {
    return "Event details checked.";
  }
  if (trace.tool === "load_skill" && trace.item_count === undefined) {
    return "Loaded domain guidance.";
  }
  if (typeof trace.item_count !== "number") return null;
  const count = trace.item_count;
  const windowNote = traceWindowNote(trace.window);
  if (trace.tool === "calendar_free_slots" || trace.tool === "calendar_shared_free_slots") {
    return `${count} ${count === 1 ? "slot" : "slots"} found${windowNote}.`;
  }
  if (trace.tool === "calendar_events" || trace.tool === "calendar_summary") {
    return `${count} ${count === 1 ? "event" : "events"} found${windowNote}.`;
  }
  if (trace.tool === "calendar_calendars") {
    return `${count} ${count === 1 ? "calendar" : "calendars"} found.`;
  }
  if (trace.tool === "calendar_invitations") {
    return `${count} ${count === 1 ? "invitation" : "invitations"} found.`;
  }
  if (trace.tool === "gmail_scan_receipts") {
    return `${count} ${count === 1 ? "receipt" : "receipts"} scanned${windowNote}.`;
  }
  if (trace.tool === "gmail_read_attachment") {
    return `${count} ${count === 1 ? "page" : "pages"} read.`;
  }
  if (trace.tool === "gmail_mailbox_insights") {
    return `${count} ${count === 1 ? "item" : "items"} checked${windowNote}.`;
  }
  if (
    trace.tool === "gmail_search_mail" ||
    trace.tool === "gmail_list_needs_reply" ||
    trace.tool === "ask_email_agent"
  ) {
    return `${count} ${count === 1 ? "thread" : "threads"} found${windowNote}.`;
  }
  if (trace.tool === "gmail_read_thread") {
    return `${count} ${count === 1 ? "message" : "messages"} read.`;
  }
  if (trace.provider === "drive") {
    return `${count} ${count === 1 ? "file" : "files"} checked${windowNote}.`;
  }
  if (trace.tool === "list_my_connections" || trace.tool === "search_my_contacts") {
    return `${count} ${count === 1 ? "connection" : "connections"} found.`;
  }
  return `${count} ${count === 1 ? "item" : "items"} found${windowNote}.`;
}

export function buildNativeAdkToolEvent(
  phase: "start" | "result",
  input: {
    callId: string;
    toolName: string;
    conversationId: string;
    adkTrace?: AdkToolTrace | null;
  },
): AgentChatToolEvent | null {
  const { callId, toolName, conversationId } = input;
  if (
    !callId ||
    !toolName ||
    toolName === FOLLOW_UP_TOOL_NAME ||
    toolName === REACTION_TOOL_NAME ||
    toolName === A2UI_TOOL_NAME
  ) {
    return null;
  }
  const trace = input.adkTrace ?? null;
  const mcpTool = toolName === "connected_tool" || /^mcp_[0-9a-f]{40}$/.test(toolName);
  const presentation =
    workspaceToolPresentation(toolName, trace?.provider) ?? SERVER_TOOL_PRESENTATION[toolName];
  if (!mcpTool && !presentation) return null;
  const label = presentation?.label ?? "Connected tool";
  const activity = presentation?.activity ?? "Using a connected tool";
  const traceSummary = phase === "result" && trace ? formatAdkTraceSummary(trace) : null;
  const baseMessage =
    presentation?.message ??
    (phase === "result" ? "Connector call finished." : "Using a connected tool.");
  const blocked = trace?.status === "blocked" || trace?.status === "failed";
  return {
    callId,
    directiveId: null,
    conversationId,
    contextRevision: null,
    expiresAt: null,
    actionId: null,
    label,
    activity,
    execution: blocked ? "blocked" : "server",
    slots: trace?.provider ? { provider: trace.provider } : {},
    message: traceSummary ?? baseMessage,
    ...(blocked ? { status: "blocked" } : {}),
    ...(trace ? { adkTrace: trace } : {}),
    requiresConfirmation: false,
    trustedActivationRequired: false,
    raw: {
      protocol: "native-adk",
      toolName,
      ...(trace?.provider ? { provider: trace.provider } : {}),
    },
  };
}

export function buildNativeAdkEmailDraftToolEvent(
  item: {
    callId: string;
    toolName:
      | "open_gmail_email_draft"
      | "open_gmail_reply_draft"
      | "open_gmail_forward_draft"
      | "open_gmail_information_request_reply"
      | "gmail_manage_drafts";
    response: Record<string, unknown>;
  },
  conversationId: string,
): AgentChatToolEvent | null {
  const { callId, toolName, response } = item;
  if (!callId || (response.status === "draft_opened") === (toolName === "gmail_manage_drafts")) return null;
  const presentation = SERVER_TOOL_PRESENTATION[toolName];
  const slots: Record<string, unknown> = { provider: "gmail" };

  if (toolName === "gmail_manage_drafts") {
    // A typed send carries no draft fields; the result names the draft it used.
  } else if (toolName === "open_gmail_reply_draft" || toolName === "open_gmail_information_request_reply") {
    if (typeof response.body === "string" && response.body.trim()) {
      slots.body = response.body.trim();
    }
  } else {
    const draft =
      response.draft && typeof response.draft === "object" && !Array.isArray(response.draft)
        ? (response.draft as Record<string, unknown>)
        : {};
    const envelope =
      response.envelope && typeof response.envelope === "object" && !Array.isArray(response.envelope)
        ? (response.envelope as Record<string, unknown>)
        : {};
    const readStr = (value: unknown) => (typeof value === "string" ? value.trim() : "");
    const subject = readStr(draft.subject) || readStr(envelope.subject);
    const body = readStr(draft.body) || readStr(envelope.body);
    const request =
      readStr(draft.instruction) ||
      (toolName === "open_gmail_forward_draft"
        ? subject
          ? `Forward: ${subject}`
          : "Forward email"
        : "Draft an email");
    slots.request = request;
    slots.to = readStr(envelope.to) || readStr(draft.to);
    slots.cc = readStr(envelope.cc) || readStr(draft.cc);
    slots.bcc = readStr(envelope.bcc) || readStr(draft.bcc);
    slots.subject = subject;
    slots.body = body;
    const driveFileId = readStr(draft.drive_file_id);
    if (driveFileId) {
      slots.drive_file_id = driveFileId;
    }
    // One said whether this is one more email or takes the open one's place.
    if (typeof draft.another_email === "boolean") slots.another_email = draft.another_email;
  }

  return {
    callId,
    directiveId: null,
    conversationId,
    contextRevision: null,
    expiresAt: null,
    actionId: null,
    label: presentation?.label ?? "Gmail",
    activity: presentation?.activity ?? "Drafting an email",
    execution: "server",
    slots,
    message: presentation?.message ?? "Opening an email draft.",
    requiresConfirmation: false,
    trustedActivationRequired: false,
    raw: {
      protocol: "native-adk",
      toolName,
      provider: "gmail",
      result: response,
    },
  };
}

export const TURN_ACTIVITY_TYPE = "one.turn_activity.v1" as const;

/** A restored Activity row: the same app-authored fields the live panel renders. */
export type RestoredActivityStep = {
  id: string;
  label: string;
  message: string;
  status: "done" | "waiting" | "blocked";
  tag?: "Read" | "Needs review" | "Public";
  provider?: "gmail" | "drive" | "calendar" | "plaid" | "stripe";
  toolName: string;
  /** Opaque owner connector id; the workspace resolves its name from the owner's vault. */
  connectorId?: string;
};

const DIRECT_MAIL_READ_TOOLS = new Set([
  "gmail_search_mail",
  "gmail_scan_receipts",
  "gmail_read_thread",
  "gmail_read_attachment",
  "gmail_list_needs_reply",
  "gmail_mailbox_insights",
]);

/** A specialist read's Activity sentence: chosen by its receipt status, never by the card it renders. */
function specialistReadMessage(toolName: string, status: unknown, metadataOnly = false): string {
  const source = toolName === "ask_email_agent" || DIRECT_MAIL_READ_TOOLS.has(toolName) ? "Mail" : "Drive";
  if (status === "ok") {
    if (toolName === "gmail_search_mail") return "Mail search finished.";
    if (toolName === "gmail_scan_receipts") return "Scanned Mail receipts and invoices.";
    if (toolName === "gmail_read_thread") return "Mail thread read.";
    if (toolName === "gmail_read_attachment") return "Mail attachment read.";
    if (toolName === "gmail_list_needs_reply") return "Checked emails needing a reply.";
    if (toolName === "gmail_mailbox_insights") return "Checked Gmail status and insights.";
    return source === "Drive" && metadataOnly ? "Drive search finished." : `${source} read finished.`;
  }
  if (status === "no_match" && source === "Mail") return "No matching emails found.";
  if (status === "input_required") return `${source} needs more detail.`;
  if (status === "connect_required") return `${source} isn't connected yet.`;
  if (status === "reconnect_required") return `${source} needs to be reconnected.`;
  if (status === "permission_denied" || status === "permission_required") {
    return `${source} needs permission to continue.`;
  }
  // The Email specialist read no mail and handed a receipts question back to One.
  if (status === "receipt_functions_required" && source === "Mail") return "Handed to your receipts; no mail was read.";
  return `${source} could not complete that read.`;
}

/**
 * Rebuild a turn's Activity rows from the server's bound history descriptor.
 * Labels and sentences come from the same app-owned table as the live stream;
 * the descriptor only chooses among them. Unknown tools, statuses, or fields
 * drop the row rather than render provider text.
 */
export function parseRestoredTurnActivity(descriptor: unknown): RestoredActivityStep[] {
  const record = asRecord(descriptor);
  if (!record || record.activityType !== TURN_ACTIVITY_TYPE) return [];
  const steps = asRecord(record.content)?.steps;
  if (!Array.isArray(steps)) return [];
  return steps.slice(-32).flatMap((value): RestoredActivityStep[] => {
    const step = asRecord(value);
    const id = typeof step?.id === "string" ? step.id.trim().slice(0, 128) : "";
    const toolName = typeof step?.tool === "string" ? step.tool : "";
    const rawStatus = step?.status;
    if (
      !step ||
      !id ||
      !toolName ||
      toolName === FOLLOW_UP_TOOL_NAME ||
      toolName === REACTION_TOOL_NAME ||
      toolName === A2UI_TOOL_NAME
    ) {
      return [];
    }
    const mcp = /^mcp_[0-9a-f]{40}$/.test(toolName);
    const presentation = workspaceToolPresentation(toolName, step.provider) ??
      SERVER_TOOL_PRESENTATION[toolName];
    if (!mcp && !presentation) return [];
    if (!["done", "waiting", "blocked", "interrupted"].includes(String(rawStatus))) return [];
    const status = rawStatus === "interrupted" ? "blocked" : rawStatus as "done" | "waiting" | "blocked";
    const provider = ["gmail", "drive", "calendar", "plaid", "stripe"].includes(String(step.provider))
      ? step.provider as "gmail" | "drive" | "calendar" | "plaid" | "stripe" : undefined;
    if (mcp) {
      const connectorId = typeof step.connectorId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(step.connectorId)
        ? step.connectorId : undefined;
      const tag = status === "waiting" && step.review === "required" ? "Needs review"
        : status === "done" && step.review === "read_only" ? "Read"
          : status === "done" && step.review === "no_credential" ? "Public" : undefined;
      return [{
        id, toolName, label: "Connected tool", status,
        message: rawStatus === "interrupted" ? "This step did not finish."
          : status === "done" ? "Connector call finished."
            : status === "waiting" ? "Waiting for your review." : "Connector call needs attention.",
        ...(tag ? { tag } : {}),
        ...(connectorId ? { connectorId } : {}),
      }];
    }
    if (!presentation) return [];
    let message = presentation.message;
    if (rawStatus === "interrupted") message = "This step did not finish.";
    else if (toolName === "discover_workspace_tools" || toolName === "read_workspace_tool" || toolName === "manage_connector") message = "Connector access checked.";
    else if (toolName === "inspect_private_connectors") message = "One checked your connectors.";
    else if (toolName === "probe_private_connector") message = "One checked that server.";
    else if (toolName === "read_selected_drive_search_result") {
      message = step.readStatus === "ok" ? "Drive file checked."
        : step.readStatus === "input_required" ? "Choose the file again."
          : "Drive file could not be checked.";
    }
    else if (
      toolName === "ask_email_agent" ||
      DIRECT_MAIL_READ_TOOLS.has(toolName) ||
      toolName === "ask_documents_agent" ||
      toolName === "inspect_selected_drive_files"
    ) {
      message = step.readStatus === "status_checked" ? "Drive status checked." : specialistReadMessage(toolName, step.readStatus);
    }
    return [{ id, toolName, label: presentation.label, message, status, ...(provider ? { provider } : {}) }];
  });
}

const CHAT_KEY_REFUSAL_MESSAGES: Record<string, string> = {
  CHAT_KEY_REQUIRED: "Unlock your vault, then try again. If this keeps happening, update or refresh the app.",
  CHAT_KEY_INVALID: "Unlock your vault, then try again. If this keeps happening, update or refresh the app.",
  CHAT_KEY_MISMATCH: "Your chat history did not open with this vault. Unlock your vault again, then try again.",
  CHAT_CONVERSATION_RETIRED: "This conversation is no longer available. Start a new chat.",
};

export function formatAgentChatErrorMessage(message: string, code?: string): string {
  if (/^AGENT_(EVENT_(SIZE|DEPTH|COLLECTION)_EXCEEDED|STREAM_(INVALID|PROTOCOL_UNSUPPORTED))$/.test(code || message)) {
    return AGENT_RESPONSE_REFUSAL_MESSAGE;
  }
  // The direct path can refuse before a chat request exists. Its typed boundary
  // (or exact SDK message) maps to fixed copy, never to transport details.
  const ownerPodMessage = ownerPodTurnErrorMessage(message, code);
  if (ownerPodMessage) return ownerPodMessage;
  // Chat history is sealed with a key derived from the vault. These refusals are
  // recoverable, so say how; the raw server text is never shown.
  const chatKeyCode = code && code in CHAT_KEY_REFUSAL_MESSAGES
    ? code
    : Object.keys(CHAT_KEY_REFUSAL_MESSAGES).find((candidate) => message.includes(candidate));
  const chatKeyRefusal = chatKeyCode ? CHAT_KEY_REFUSAL_MESSAGES[chatKeyCode] : undefined;
  if (chatKeyRefusal) return chatKeyRefusal;
  const ownerAiMessage = ownerAiRunErrorMessage(code, message); // own-key refusals link to Bring your own AI
  if (ownerAiMessage) return ownerAiMessage;
  if (code === "AGENT_RUNTIME_MANAGED_CREDENTIALS_UNAVAILABLE") {
    return "Hussh AI is not available in this environment.";
  }
  if (code === "AGENT_RUNTIME_MODEL_UNAVAILABLE") {
    return "One's configured model is not available for this runtime.";
  }
  if (code === "AGENT_RUNTIME_EMPTY_RESPONSE") {
    // The pod already asked the model once more when nothing had run yet.
    return "The reply did not finish. Try again.";
  }
  if (code === "DATABASE_UNAVAILABLE" || code === "DATABASE_EXECUTION_ERROR") {
    return "One's conversation history is temporarily unavailable. Please try again.";
  }
  // The server's authored terminal errors (hushh_mcp/one_adk/run_errors.py)
  // carry a fixed, content-free message; keyed by code, never by that text.
  const authored = managedChatRunErrorMessage(code) ?? refusedTurnMessage(message, code);
  if (authored) return authored;
  // AG-UI may deliver provider failures as an untyped RunErrorEvent when the
  // ADK bridge cannot preserve the backend error code. Recognize only the
  // stable provider markers and keep the raw message out of the transcript.
  const normalizedMessage = message.toUpperCase();
  if (
    normalizedMessage.includes("RESOURCE_EXHAUSTED") ||
    normalizedMessage.includes("TOO MANY REQUESTS") ||
    /\b429\b/.test(normalizedMessage)
  ) {
    return MODEL_CAPACITY_MESSAGE;
  }
  // AG-UI RunErrorEvent.message may be derived from str(exception). Database
  // drivers append SQL and bound values there, so unknown runtime text is
  // never consumer-safe. Only explicitly mapped codes cross this boundary.
  void message;
  return GENERIC_AGENT_CHAT_ERROR;
}

/** An ingress or gateway answered for the agent: it is starting, or not serving yet. */
const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/**
 * One plain cause for a chat request the server refused without a structured
 * body (status 0: no answer reached this device). Never a status code, request
 * id or server text: those go to `console.warn` for diagnosis only.
 */
export function agentChatHttpFailureCause(status: number): string {
  if (status === 0) return ONE_UNREACHABLE;
  if (GATEWAY_STATUSES.has(status)) return NOT_READY_TO_CHAT;
  if (status === 401 || status === 403) return "Your session expired. Unlock again, then try again.";
  if (status === 429) return MODEL_CAPACITY_MESSAGE;
  if (status >= 500) return "Your private agent did not answer. Try again in a moment.";
  return "Something went wrong. Try again.";
}

async function readError(response: Response): Promise<string> {
  const payload = (await response.json().catch(() => null)) as unknown;
  const record = asRecord(payload);
  const detailRecord = record ? asRecord(record.detail) : null;
  const code = refusalCode(detailRecord, record ? readString(record, "code") : "");
  const detail = detailRecord
    ? readString(detailRecord, "message")
    : record
      ? readString(record, "detail") || readString(record, "message")
      : "";
  if (detail || code) return formatAgentChatErrorMessage(detail, code || undefined);
  console.warn("[one-chat] agent chat request failed", {
    status: response.status,
    requestId: response.headers.get("x-request-id"),
  });
  return agentChatHttpFailureCause(response.status);
}

/**
 * The sentence for a failed AG-UI run. @ag-ui/client puts a refused request's
 * HTTP status on the error; a gateway status with no recognized code means the
 * agent is not serving yet, which is more useful than the generic sentence.
 */
function agentRunFailureMessage(error: Error): string {
  const message = formatAgentChatErrorMessage(error.message || "", (error as Error & { code?: string }).code);
  const status = (error as Error & { status?: unknown }).status;
  if (message !== GENERIC_AGENT_CHAT_ERROR || typeof status !== "number" || !GATEWAY_STATUSES.has(status)) {
    return message;
  }
  console.warn("[one-chat] agent chat run refused", { status });
  return NOT_READY_TO_CHAT;
}

/**
 * Send one keyed chat-history request. A missing local key or a CHAT_KEY_*
 * refusal becomes a routed `ChatKeyRefusalError` (chat is treated as locked and
 * the person is asked to unlock) instead of an error the caller might retry.
 */
async function sendWithChatKey(send: () => Promise<Response>): Promise<Response> {
  const vaultEpoch = snapshotVaultSessionEpoch();
  let response: Response;
  try {
    response = await send();
  } catch (error) {
    if (error instanceof ChatKeyUnavailableError) {
      throw routeChatKeyRefusal("CHAT_KEY_REQUIRED", vaultEpoch);
    }
    throw error;
  }
  if (response.ok) {
    noteChatKeyAccepted();
    return response;
  }
  const code = chatKeyRefusalCode(await response.clone().json().catch(() => null));
  if (code) throw routeChatKeyRefusal(code, vaultEpoch);
  return response;
}

export type AgentChatConsentContinuation = {
  bundleId: string;
  /** Sent as itself; the server admits it only when the ledger reads the same. */
  outcome: "granted" | "partially_granted" | "denied" | "expired" | "revoked";
  sharedInformation?: string;
};

export type { PendingEmailDraftContext } from "@/lib/chat/email-agent-contract";

const _warmTurnCooldownByKey = new Map<string, number>();

/**
 * Warm non-blocking turn prerequisites (connector configurations and optional
 * local memory/session caches) off the critical send path so first-turn latency
 * avoids cold pre-stream waterfalls.
 */
export function warmAgentChatTurnPrerequisites(input: {
  userId?: string | null;
  loadConnectorConfigurations?: () => Promise<CustomConnectorConfiguration[]>;
  warmMemory?: () => Promise<unknown>;
  signal?: AbortSignal;
}): void {
  const userId = typeof input.userId === "string" ? input.userId.trim() : "";
  if (!userId || input.signal?.aborted) return;
  const owner = snapshotValidatedAuthSessionOwner();
  if (!owner || owner.userId !== userId || !isValidatedAuthSessionOwnerCurrent(owner)) return;
  const vaultEpoch = snapshotVaultSessionEpoch();
  const key = `${userId}:${String(vaultEpoch)}`;
  const now = Date.now();
  const lastWarmedAt = _warmTurnCooldownByKey.get(key) ?? 0;
  if (now - lastWarmedAt < 30_000) return;
  if (_warmTurnCooldownByKey.size >= 32 && !_warmTurnCooldownByKey.has(key)) {
    const oldest = _warmTurnCooldownByKey.keys().next().value;
    if (oldest !== undefined) _warmTurnCooldownByKey.delete(oldest);
  }
  _warmTurnCooldownByKey.set(key, now);
  if (input.loadConnectorConfigurations) {
    void input.loadConnectorConfigurations().catch(() => undefined);
  }
  if (input.warmMemory) {
    void input.warmMemory().catch(() => undefined);
  }
}

/** Start the first catalog read beside memory preparation, without adding a cache. */
export function prepareAgentChatConnectorConfigurations(input: {
  userId: string;
  loadConnectorConfigurations: () => Promise<CustomConnectorConfiguration[]>;
  signal?: AbortSignal;
}): () => Promise<CustomConnectorConfiguration[]> {
  const owner = snapshotValidatedAuthSessionOwner();
  const vaultEpoch = snapshotVaultSessionEpoch();
  if (owner && owner.userId === input.userId && isValidatedAuthSessionOwnerCurrent(owner)) {
    _warmTurnCooldownByKey.set(`${input.userId}:${String(vaultEpoch)}`, Date.now());
  }
  const assertCurrent = () => {
    input.signal?.throwIfAborted();
    if (!owner || owner.userId !== input.userId ||
        !isValidatedAuthSessionOwnerCurrent(owner) || !isVaultSessionEpochCurrent(vaultEpoch)) {
      throw new Error("Your vault session changed. Unlock and try again.");
    }
  };
  const load = async () => {
    assertCurrent();
    const configurations = await input.loadConnectorConfigurations();
    assertCurrent();
    return configurations;
  };
  const preparation = load();
  // Required memory preparation may fail first. Retain this rejection for its
  // eventual consumer without creating an unhandled background rejection.
  void preparation.catch(() => undefined);
  return async () => {
    assertCurrent();
    await preparation;
    assertCurrent();
    // Re-enter the existing session cache: settings may have invalidated it
    // while required memory was preparing. Unchanged records need no new read.
    return load();
  };
}

export function streamAgentChat(input: Parameters<typeof streamAgentChatAttempt>[0]) {
  return streamAgentChatAttempt(input);
}

/** The agent is awake and supports it: make sure its copy of memory.md is the latest one. */
const LEGACY_OVERVIEW_SENTINEL = "Pages not shown in full:";
const LEGACY_EXCERPT_SENTINEL = "(Pages not supplied in full here:";
const FIRST_PAGE_MARKER_RE = /^[ \t]*<!--[ \t]*PAGE:/m;

function neutralizeLegacySentinels(text: string): string {
  return text
    .replaceAll(LEGACY_OVERVIEW_SENTINEL, "Pages not shown in full")
    .replaceAll(LEGACY_EXCERPT_SENTINEL, "(Pages not supplied in full here");
}

function sliceByCodePoints(text: string, start: number, end?: number): string {
  return Array.from(text).slice(start, end).join("");
}

/**
 * Prepare turn-scoped `pkmContext` for native Pod chat and compatibility AG-UI turns.
 * - On modern Pods (`agentSupportsMemoryBoundary`), keeps the full turn text + exact code-point
 *   `pkmMemoryEnd` + paired `pkmPageSensitivity` so the Pod applies pre-branch private gating.
 * - On ANY transport lacking confirmed `memoryBoundaryVersion` enforcement (including older
 *   Production Pods with `sendSingleMemory: false`, legacy `singleMemoryVersion: 1` Pods, and
 *   unconfirmed AG-UI hub turns), filters paged v2 documents BEFORE sending: preserves leading
 *   receipts before the first `<!-- PAGE:` marker, keeps core pages (redacting sensitive lines on
 *   `memory`/`identity`), keeps ONLY explicitly `"standard"` topic pages free of sensitive line
 *   wording (private wins across `slug` and `wpg_` ID aliases; unknown/missing labels fail closed),
 *   preserves trailing turn context after Unicode code-point `pkmMemoryEnd`, and neutralizes both
 *   legacy overview/excerpt sentinels anywhere in the packet. For `sendSingleMemory: true` legacy
 *   Pods, always keeps valid `<!-- PAGE:` markers so legacy Wiki tools never reopen storage.
 *   Never writes or PUTs a shortened document to the Pod store.
 */
export async function prepareNativeTurnMemoryContext(params: {
  rawPkmContext?: string;
  pkmMemoryEnd?: number;
  pkmPageSensitivity?: Record<string, "private" | "standard">;
  emailSection?: string;
  sendSingleMemory: boolean;
  agentSupportsMemoryBoundary: boolean;
}): Promise<{
  ownerMemory: string;
  mergedNativePkmContext?: string;
  nativePkmMemoryEnd?: number;
}> {
  const raw = params.rawPkmContext ?? "";
  const trimmed = raw.trim();
  const emailSection = params.emailSection?.trim() ?? "";

  const hasPageLikeMarkers = /^[ \t]*<!--[ \t]*page[ \t]*:/im.test(trimmed);
  const needsClientPrivacyFilter =
    !params.agentSupportsMemoryBoundary && (params.sendSingleMemory || isMemoryV2Markdown(trimmed) || hasPageLikeMarkers);

  if (needsClientPrivacyFilter) {
    const [
      { emptyMemoryV2, isMemoryV2CorePage, parseMemoryV2, serializeMemoryV2 },
      { HARD_PRIVATE_MEMORY_FOLDERS, hasSensitiveMemoryWording, memoryPageId, sanitizeCorePageBodyForLegacyTurn },
    ] = await Promise.all([import("@/lib/pkm/memory-v2"), import("@/lib/pkm/memory-v3")]);
    const fallbackCoreShell = params.sendSingleMemory ? emptyMemoryV2().trim() : "";
    let leadingReceipt = "";
    let filteredMemory = fallbackCoreShell;
    let trailingSlice = "";

    if (trimmed && isMemoryV2Markdown(trimmed)) {
      const memorySlice =
        typeof params.pkmMemoryEnd === "number" ? sliceByCodePoints(raw, 0, params.pkmMemoryEnd) : raw;
      trailingSlice = typeof params.pkmMemoryEnd === "number" ? raw.slice(memorySlice.length).trim() : "";
      const markerMatch = FIRST_PAGE_MARKER_RE.exec(memorySlice);
      const pagedBody = markerMatch ? memorySlice.slice(markerMatch.index) : memorySlice;
      const rawPreamble = markerMatch ? memorySlice.slice(0, markerMatch.index).trim() : "";
      // Never pass forged page markers or sensitive lines in an untrusted preamble before <!-- PAGE: -->.
      leadingReceipt =
        rawPreamble && !/<!--\s*page\s*:/i.test(rawPreamble) && !hasSensitiveMemoryWording(rawPreamble)
          ? rawPreamble
          : "";
      const parsed = parseMemoryV2(pagedBody, { strictValues: true });
      if (parsed.ok) {
        const rawSensitivity = params.pkmPageSensitivity;
        const foldedSensitivity: Record<string, "private" | "standard"> | undefined = rawSensitivity
          ? Object.entries(rawSensitivity as Record<string, unknown>).reduce<Record<string, "private" | "standard">>(
              (acc, [rawKey, rawVal]) => {
                const k = rawKey.trim().toLowerCase();
                if (!k) return acc;
                const norm = typeof rawVal === "string" ? rawVal.trim().toLowerCase() : "";
                const eff: "private" | "standard" = norm === "standard" ? "standard" : "private";
                acc[k] = acc[k] === "private" || eff === "private" ? "private" : "standard";
                return acc;
              },
              {},
            )
          : undefined;
        const stripMalformedBoundary = (body: string): string => {
          const lines = body.split(/\r?\n/);
          const cut = lines.findIndex((line) => /^[ \t]*<!--[ \t]*page[ \t]*:/i.test(line));
          return cut >= 0 ? lines.slice(0, cut).join("\n").trim() : body;
        };
        const ids = await Promise.all(parsed.pages.map((page) => memoryPageId(page.slug)));
        const keptPages = parsed.pages
          .map((page) => ({ ...page, body: stripMalformedBoundary(page.body) }))
          .filter((page, idx) => {
            if (isMemoryV2CorePage(page.slug)) return true;
            if (page.folder && HARD_PRIVATE_MEMORY_FOLDERS.has(page.folder)) return false;
            if (!foldedSensitivity) return false;
            if (hasSensitiveMemoryWording(page.body)) return false;
            const labels = [
              foldedSensitivity[page.slug.trim().toLowerCase()],
              foldedSensitivity[ids[idx]!.trim().toLowerCase()],
            ].filter((v): v is "private" | "standard" => v !== undefined);
            return labels.length > 0 && labels.every((v) => v === "standard");
          })
          .map((page) =>
            isMemoryV2CorePage(page.slug)
              ? { ...page, body: sanitizeCorePageBodyForLegacyTurn(page.body, page.slug) }
              : page,
          );
        if (keptPages.length > 0) {
          filteredMemory = serializeMemoryV2(keptPages).trim();
        }
      }
    } else if (trimmed && hasPageLikeMarkers) {
      // Malformed all-lowercase or indented page-like markers: fail closed (withhold memory slice;
      // preserve only trusted trailing context beyond pkmMemoryEnd if explicitly bounded).
      const memorySlice =
        typeof params.pkmMemoryEnd === "number" ? sliceByCodePoints(raw, 0, params.pkmMemoryEnd) : raw;
      trailingSlice = typeof params.pkmMemoryEnd === "number" ? raw.slice(memorySlice.length).trim() : "";
    } else if (trimmed) {
      trailingSlice = trimmed;
    }

    const safeOwnerMemory = neutralizeLegacySentinels(
      [leadingReceipt, filteredMemory, trailingSlice].filter(Boolean).join("\n\n"),
    );
    const safeEmail = neutralizeLegacySentinels(emailSection);
    const emailFits = safeOwnerMemory.length + safeEmail.length + 2 <= CONSENTED_MEMORY_MAX_CHARS;
    const merged = [safeOwnerMemory, emailFits ? safeEmail : ""].filter(Boolean).join("\n\n");
    return { ownerMemory: safeOwnerMemory, mergedNativePkmContext: merged || undefined };
  }

  if (hasPageLikeMarkers && !isMemoryV2Markdown(trimmed)) {
    const fallback = params.sendSingleMemory
      ? (await import("@/lib/pkm/memory-v2")).emptyMemoryV2().trim()
      : "";
    const memorySlice =
      typeof params.pkmMemoryEnd === "number" ? sliceByCodePoints(raw, 0, params.pkmMemoryEnd) : raw;
    const tail = typeof params.pkmMemoryEnd === "number" ? raw.slice(memorySlice.length).trim() : "";
    const safeOwner = [fallback, tail].filter(Boolean).join("\n\n");
    const safeMerged = [safeOwner, emailSection].filter(Boolean).join("\n\n") || undefined;
    return { ownerMemory: safeOwner, mergedNativePkmContext: safeMerged };
  }
  const leadingTrimmedCodePoints = Array.from(raw.slice(0, raw.length - raw.trimStart().length)).length;
  const nativePkmMemoryEnd =
    typeof params.pkmMemoryEnd === "number" && trimmed
      ? Math.max(0, Math.min(Array.from(trimmed).length, params.pkmMemoryEnd - leadingTrimmedCodePoints))
      : undefined;
  const emailFits = trimmed.length + emailSection.length + 2 <= CONSENTED_MEMORY_MAX_CHARS;
  const mergedNativePkmContext = [trimmed, emailFits ? emailSection : ""].filter(Boolean).join("\n\n") || undefined;
  return { ownerMemory: trimmed, mergedNativePkmContext, nativePkmMemoryEnd };
}

function refreshSandboxMemoryCopy(userId: string): void {
  const memory = peekMarkdownMemory(userId);
  if (!memory || !isMemoryV2Markdown(memory.markdown)) return;
  void import("./pod-memory-document-sync")
    .then(({ syncMemoryDocumentToPod }) => syncMemoryDocumentToPod({ userId, markdown: memory.markdown, updatedAt: memory.updatedAt,
      ...(memory.provenance ? { provenance: memory.provenance } : {}), pageSensitivity: memory.pageSensitivity ?? {} }))
    .catch(() => undefined);
}

async function streamAgentChatAttempt(input: {
  userId: string;
  message: string;
  /** Stable id for this turn's user message, so a resend is recognised as the same one. */
  messageId?: string;
  /** Pasted text sent as separate document parts, never folded into `message`. */
  attachments?: readonly AgentTextAttachment[];
  conversationId?: string | null;
  /** Selected Calendar zone for this turn; falls back to the device zone if invalid. */
  timeZoneOverride?: string;
  vaultOwnerToken: string;
  /** Unlocked vault key. Only the chat key derived from it is sent. */
  vaultKey: string;
  loadConnectorConfigurations?: () => Promise<CustomConnectorConfiguration[]>;
  pkmContext?: string;
  /** Exact char offset where raw memory ends inside `pkmContext` (before trailing turn context). */
  pkmMemoryEnd?: number;
  /** Turn-snapshot page sensitivity map paired with `pkmContext` at capture time. */
  pkmPageSensitivity?: Record<string, "private" | "standard">;
  /**
   * The owner's Settings style choices (reserved `identity.communication_preferences`),
   * sent apart from `pkmContext` so One reads them as standing style, never as recalled data.
   */
  communicationPreferences?: OwnerStyleSettings;
  personSelectionHandle?: string;
  /** Opaque owner-selected KYC workflow; Gmail content stays server-side. */
  gmailInformationRequestWorkflowId?: string;
  /**
   * The follow-up turn after another person answered this person's request.
   * `sharedInformation` is what this device decrypted from the approved export;
   * the server admits it only for an approved grant and keeps it for this turn.
   */
  consentContinuation?: AgentChatConsentContinuation;
  /** Exact recipient-decrypted curated Finance object; server rechecks active model authority. */
  financeShare?: { grantId: string; revision: number; projectionText: string };
  /**
   * The turn a "One has something for you" tap starts. Only the opaque feed
   * row id is sent; the server admits it only for an item it actually pushed.
   */
  feedAttention?: { itemId: string };
  /** One saved Drive result, checked against the current owner and live Drive before use. */
  driveSearchSelection?: { jobId: string; position: number };
  pendingEmailDraft?: PendingEmailDraftContext | null;
  /** Same canonical, owner-authorized RAM document; never a legacy-domain fallback. */
  emailMemoryProjection?: EmailMemoryProjection | null;
  /** A confirmed commit locator; ingress independently checks the PKM ledger. */
  emailMemoryCommit?: EmailMemoryCommitReceipt;
  /**
   * Deprecated compatibility input. Ignored: receipt detail is admitted only
   * through a current owner-authorized dedicated function continuation.
   */
  receiptMemory?: ReceiptCanonicalIndex | null;
  screenContext?: Record<string, unknown> | null;
  /** The specialist tab this turn came from; steers One's first choice, grants nothing. */
  specialistFocus?: "email" | "location" | "information" | "finance";
  /** True when this turn belongs to the user's canonical rolling Main chat stream. */
  mainChat?: boolean;
  locationChatReview?: boolean;
  locationChatConversation?: boolean;
  locationChatContinuation?: MainLocationContinuation;
  /** Out-of-band encrypted pod attachment handles (up to 10 files / 100 MB). */
  mediaAttachments?: AgentMediaAttachment[];
  /** Typed hidden continuation envelope after inline connector auth or sync. */
  connectorContinuation?: ConnectorContinuationWirePayload;
  signal?: AbortSignal;
  handlers?: AgentChatStreamHandlers;
  /** A keyed native interrupt recovered from the pod; never a new user turn. */
  resumeMcpReview?: { interruptId: string; reference: McpCallReviewReference; approval: McpCallApproval | null;
    transport?: "native-adk-v1" };
}, carriedAttempt?: ProductAttempt | null): Promise<{
  conversationId: string | null;
  model: string | null;
  text: string;
  interrupted: boolean;
  /**
   * The app stopped reading while the server kept the turn running. The answer
   * is sealed into history when it settles; the turn watch reattaches to it.
   */
  detached: boolean;
}> {
  // Last line before the wire. The composer already kept every secret in
  // Secrets and left only its placeholder (lib/pkm/secret-span-guard.ts);
  // a turn that still carries a raw one is refused before any request exists.
  assertNoUnguardedSecrets([input.message, ...(input.attachments ?? []).map((attachment) => attachment.text)]);
  const timingPhases = ["wire-start", "response-headers", "first-text"] as const;
  for (const phase of timingPhases) performance.clearMarks(`hushh:agent-chat:${phase}`);
  const recordedTimings = new Set<typeof timingPhases[number]>();
  const markTiming = (phase: typeof timingPhases[number]) => {
    if (recordedTimings.has(phase)) return;
    recordedTimings.add(phase);
    // Fixed names only: no prompt, owner, conversation, key or connector detail.
    performance.mark(`hushh:agent-chat:${phase}`);
  };
  const markFirstText = (text: string, partial?: string) => {
    if (!recordedTimings.has("first-text") && (/\S/.test(text) || (partial && /\S/.test(partial)))) {
      markTiming("first-text");
    }
  };
  const timezone = chatTurnTimeZone(input.timeZoneOverride);
  // Closed to the server's schema here, so a stale branch never refuses the turn.
  const communicationPreferences = ownerStyleRequestField(input.communicationPreferences);
  const threadId = input.conversationId || crypto.randomUUID();
  const handlers = input.handlers ?? {};
  // Resolve a Vault handoff locally, before warming a Pod or sending the
  // prompt. The only write happens inside the separately confirmed editor.
  if (!input.resumeMcpReview && !input.connectorContinuation && !input.signal?.aborted &&
      !input.attachments?.length && !input.mediaAttachments?.length && vaultAddIntent(input.message)) {
    const text = "Open the encrypted Vault form from your message. Keep passwords, recovery codes and private keys out of chat.";
    handlers.onToken?.(text);
    handlers.onTextEnd?.();
    handlers.onComplete?.({ conversationId: input.conversationId ?? "", confirmed: false });
    return { conversationId: input.conversationId ?? null, model: null, text, interrupted: false, detached: false };
  }
  const locationReviewProps = input.locationChatReview ? {
    locationChatReview: true,
    ...(input.locationChatConversation ? { locationChatConversation: true, locationChatTimedApproval: true } : {}),
    ...(input.locationChatContinuation ? { locationChatContinuation: input.locationChatContinuation } : {}),
  } : {};
  const mcpOwner = snapshotValidatedAuthSessionOwner();
  const mcpVaultEpoch = snapshotVaultSessionEpoch();
  const ownerSessionCurrent = () => Boolean(
    mcpOwner && mcpOwner.userId === input.userId &&
    isValidatedAuthSessionOwnerCurrent(mcpOwner) &&
    isVaultSessionEpochCurrent(mcpVaultEpoch),
  );
  const mcpSessionCurrent = () => ownerSessionCurrent() && !input.signal?.aborted;
  const recovered = input.resumeMcpReview;
  if (recovered && (!input.conversationId || input.message || input.attachments?.length ||
      Date.parse(recovered.reference.expiresAt) <= serverNow() || !mcpSessionCurrent() ||
      (recovered.approval && (
        (recovered.approval.directiveId !== recovered.reference.directiveId &&
          recovered.approval.replacesDirectiveId !== recovered.reference.directiveId) ||
        recovered.approval.pendingHandle !== recovered.reference.pendingHandle ||
        recovered.approval.connectorId !== recovered.reference.connectorId ||
        recovered.approval.toolName !== recovered.reference.toolName ||
        !/^[A-Za-z0-9_-]{32,128}$/.test(recovered.approval.receipt)
      )))) throw new Error("The recovered connector review changed or expired.");
  // The answer itself belongs to the unlock, not to one token: a silent renewal halfway
  // through must not cut it off. A lock or another owner still ends it at once, and
  // connector approvals and private money reads stay with the exact session they began in.
  const turnUnlock = snapshotVaultUnlockGeneration();
  const turnSessionCurrent = () => Boolean(
    mcpOwner && mcpOwner.userId === input.userId &&
    isValidatedAuthSessionOwnerCurrent(mcpOwner) && isVaultUnlockGenerationCurrent(turnUnlock),
  ) && !input.signal?.aborted;
  const assertTurnSessionCurrent = () => {
    input.signal?.throwIfAborted();
    if (!turnSessionCurrent()) throw new Error("Your vault session changed. Unlock and try again.");
  };
  const focusOwner = { email: "agent_email", location: "agent_location", information: "agent_personal_information", finance: "agent_kai" } as const;
  // A recovered interrupt has no original capture admission. Never acquire a
  // new epoch for old work. In-page resumes share this exact attempt instead.
  const activityAttempt = carriedAttempt !== undefined ? carriedAttempt
    : input.resumeMcpReview ? null : captureProductAttempt(
      `chat:${input.specialistFocus ? focusOwner[input.specialistFocus] : "agent_one"}`,
      input.userId, input.messageId,
    );
  // Owner-authored names from the owner's own vault, keyed by opaque id. The
  // provider-authored tool name never labels a step: a server can write anything.
  const connectorNames = new Map<string, string>();
  const connectorProjection = async () => {
    if (!input.loadConnectorConfigurations) return {};
    if (!mcpSessionCurrent()) throw new Error("Your vault session changed. Unlock and try again.");
    const configurations = await input.loadConnectorConfigurations();
    if (!mcpSessionCurrent()) throw new Error("Your vault session changed. Unlock and try again.");
    const mcpConfigurations = projectCustomConnectorTurnConfigurations(configurations);
    connectorNames.clear();
    for (const item of mcpConfigurations) connectorNames.set(item.connectorId, item.displayName);
    return { mcpConfigurations };
  };
  const nativeResume = recovered?.transport === "native-adk-v1";
  const officialNative =
    process.env.NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT === "1" ||
    (process.env.NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT !== "0" && Boolean(handlers.onNativeOutput));
  // A Dev browser with explicit NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT=0 may still probe
  // the legacy Finance visual preview; all normal builds activate Native ADK + A2UI
  // whenever the private pod advertises nativeAdkChatVersion === 1.
  const devFinanceVisuals = !officialNative &&
    process.env.NEXT_PUBLIC_APP_ENV === "dev" &&
    input.mainChat === true && Boolean(handlers.onNativeOutput);
  // Candidate rollout: existing placements and unsupported continuation types
  // keep their current transport until their native contracts are available.
  const nativeFreshTurn = (officialNative || devFinanceVisuals) &&
    Boolean(input.vaultKey && input.vaultOwnerToken) &&
    !recovered && !input.consentContinuation && !input.financeShare &&
    !input.feedAttention && !input.gmailInformationRequestWorkflowId &&
    !input.driveSearchSelection &&
    !input.emailMemoryCommit;
  // Sandbox owners have one memory.md. The flag tells their agent to leave its
  // own older memories alone; agents on this transport ignore what they don't know.
  // Asked now and awaited only where it is sent, so it never delays the other work.
  const singleMemoryOwner = resolveMemoryFormat(input.userId).then((format) => format === "v2");
  if (nativeResume || nativeFreshTurn) {
    const {
      admitsNativeCloudChat, streamNativeCloudChat, NATIVE_CLOUD_CHAT_TRANSPORT, DEV_FINANCE_VISUAL_MODE,
    } = await import("./native-cloud-chat");
    const visualMode = devFinanceVisuals ? DEV_FINANCE_VISUAL_MODE : undefined;
    const headers = { Authorization: `Bearer ${input.vaultOwnerToken}`, "Content-Type": "application/json",
      ...(await oneChatKeyHeaders(input.vaultKey)) };
    // Capability discovery is read-only and happens before the stream watchdog.
    // A timed-out read is not evidence that a legacy turn can be sent safely.
    const deadline = new AbortController();
    const { signal: admissionSignal, cleanup: cleanupAdmissionSignal } = combineAbortSignals([
      input.signal,
      deadline.signal,
    ]);
    const admissionTimer = setTimeout(() => deadline.abort(), 125_000);
    let admitted: boolean;
    let agentSupportsSingleMemory = false;
    let agentSupportsMemoryBoundary = false;
    let agentSupportsPendingEmailDraft = false;
    let agentTakesSeveralEmailDrafts = false;
    let agentTakesMailChoices = false;
    const agentMailChoices = { threads: false, moreFollowups: false };
    let agentReadsReceipts = false;
    let agentReadsAccount = false;
    let agentMessageMaxChars = 8_000;
    try {
      admitted = await admitsNativeCloudChat(headers, turnSessionCurrent, admissionSignal,
        !nativeResume && input.locationChatReview, !nativeResume && Boolean(input.locationChatReview && input.locationChatConversation),
        visualMode, () => handlers.onStreamHealth?.({ kind: "waking" }),
        (capabilities) => {
          agentSupportsSingleMemory = capabilities.singleMemory;
          agentSupportsMemoryBoundary = capabilities.memoryBoundary;
          agentSupportsPendingEmailDraft = capabilities.pendingEmailDraft;
          agentTakesSeveralEmailDrafts = capabilities.severalEmailDrafts;
          agentTakesMailChoices = capabilities.mailChoices;
          agentMailChoices.threads = capabilities.mailThreads;
          agentMailChoices.moreFollowups = capabilities.moreMailFollowups;
          agentReadsReceipts = capabilities.receiptReads;
          agentReadsAccount = capabilities.accountReads;
          agentMessageMaxChars = capabilities.messageMaxChars;
        },
      );
      admissionSignal.throwIfAborted();
    } catch (error) {
      assertTurnSessionCurrent();
      const failure = deadline.signal.aborted ? new AgentWakeTimeoutError() : error;
      // Both transports require the same enrollment. Falling back would repeat the refused POST.
      if (failure instanceof OwnerPodEnrollmentError) throw new ChatEnrollmentRefusal(failure);
      if (failure instanceof AgentWakeTimeoutError || failure instanceof PodNotReachedError) {
        throw new Error(formatAgentChatErrorMessage(failure.message, failure.code), { cause: failure });
      }
      admitted = false;
    } finally {
      clearTimeout(admissionTimer);
      cleanupAdmissionSignal();
    }
    // This transport refuses unknown fields, so an older agent is not sent the flag.
    const sendSingleMemory = admitted && agentSupportsSingleMemory && await singleMemoryOwner;
    const pendingEmailDraft = emailDraftForAgent(input.pendingEmailDraft, admitted && agentTakesSeveralEmailDrafts);
    const sendPendingEmailDraft = admitted && agentSupportsPendingEmailDraft && Boolean(pendingEmailDraft);
    assertTurnSessionCurrent();
    if (nativeResume && !admitted) throw new Error("Reconnect to resume the connector review.");
    if (admitted) {
      if (sendSingleMemory) refreshSandboxMemoryCopy(input.userId);
      const nativeFinancialPromise =
        !nativeResume && input.vaultKey && input.vaultOwnerToken &&
        (input.pkmContext || !input.specialistFocus || input.specialistFocus === "finance")
          ? loadAgentTurnFinancialProjection(input, mcpSessionCurrent).catch(() => ({
              nwsReport: null,
              plaidPosture: "",
              investorPersona: null,
              savedStockVerdicts: {},
            }))
          : Promise.resolve({
              nwsReport: null,
              plaidPosture: "",
              investorPersona: null,
              savedStockVerdicts: {},
            });
      const { userId, vaultKey, vaultOwnerToken } = input;
      const [connectors, turnLocation, nativeFin, mailChoices] = await Promise.all([
        connectorProjection(),
        resolveTurnLocation(),
        nativeFinancialPromise,
        agentTakesMailChoices && !nativeResume && vaultKey && vaultOwnerToken
          ? import("@/lib/chat/mail-choices").then(({ loadMailChoices }) => loadMailChoices({ userId, vaultKey, vaultOwnerToken }, agentMailChoices)).catch(() => null)
          : null,
      ]);
      assertTurnSessionCurrent();
      const approval = recovered?.approval;
      const runId = crypto.randomUUID();
      if (!recovered) handlers.onRunId?.(runId);
      const portfolio = (Boolean(visualMode) || Boolean(handlers.onNativeOutput)) &&
        !recovered && input.vaultKey && input.vaultOwnerToken
        ? { userId: input.userId, vaultKey: input.vaultKey, vaultOwnerToken: input.vaultOwnerToken, runId }
        : undefined;
      const plaid = !recovered && input.vaultKey && input.vaultOwnerToken
        ? { userId: input.userId, vaultKey: input.vaultKey, vaultOwnerToken: input.vaultOwnerToken, runId }
        : undefined;
      // An older agent refuses the field, so it is sent only to one that reads receipts.
      const receipts = agentReadsReceipts && !visualMode ? plaid : undefined;
      const accountRunId = agentReadsAccount && !visualMode && !recovered &&
        input.vaultKey && input.vaultOwnerToken && handlers.onReceiptPrivate ? runId : undefined;
      const wireMediaAttachments = input.mediaAttachments?.length
        ? stripAttachmentPreviewUrls(input.mediaAttachments)
        : [];
      const mergedUserText = input.attachments?.length
        ? [
            input.message.trim(),
            ...input.attachments.map(
              (att) => `--- ${att.name} (${att.mimeType}) ---\n${att.text}`,
            ),
          ]
            .filter(Boolean)
            .join("\n\n")
        : input.message;
      // The agent refuses a longer message outright; say so before sending it.
      if (mergedUserText.length > agentMessageMaxChars) {
        throw new Error(messageTooLongError(agentMessageMaxChars));
      }
      // Strictly use the policy captured alongside `pkmContext` (explicit {} fail-closed if absent; never read a later cache).
      const turnSensitivity = input.pkmPageSensitivity ?? {};
      const emailMemory = input.emailMemoryProjection?.markdown?.trim();
      const emailSection = emailMemory ? `# email_memory.md\n${emailMemory}` : "";
      const { mergedNativePkmContext, nativePkmMemoryEnd } = await prepareNativeTurnMemoryContext({
        rawPkmContext: input.pkmContext,
        pkmMemoryEnd: input.pkmMemoryEnd,
        pkmPageSensitivity: turnSensitivity,
        emailSection,
        sendSingleMemory,
        agentSupportsMemoryBoundary,
      });
      const body = JSON.stringify({
        transport: NATIVE_CLOUD_CHAT_TRANSPORT,
        ...(visualMode ? { visualMode } : {}),
        ...(portfolio ? { portfolioContext: true } : {}),
        ...(plaid ? { plaidContext: true } : {}),
        ...(receipts ? { receiptContext: true } : {}),
        ...(accountRunId ? { accountContext: true } : {}),
        threadId,
        runId,
        ...(recovered ? { decision: { interruptId: recovered.interruptId, confirmed: Boolean(approval) } }
          : {
              ...(mergedUserText.trim() ? { message: mergedUserText } : {}),
              ...(wireMediaAttachments.length ? { attachments: wireMediaAttachments } : {}),
            }),
        forwardedProps: {
          ...connectors, timezone, turnLocation, communicationPreferences,
          screenContext:
            nativeFin.investorPersona ||
            (nativeFin.savedStockVerdicts && Object.keys(nativeFin.savedStockVerdicts).length > 0)
              ? {
                  ...(input.screenContext || {}),
                  ...(nativeFin.investorPersona ? { investor_persona: nativeFin.investorPersona } : {}),
                  ...(nativeFin.savedStockVerdicts && Object.keys(nativeFin.savedStockVerdicts).length > 0
                    ? { saved_stock_verdicts: nativeFin.savedStockVerdicts }
                    : {}),
                }
              : input.screenContext,
          specialistFocus: input.specialistFocus, mainChat: input.mainChat,
          emailDraftContract: 2,
          calendarReviewContract: 1,
          emailReadReceiptContract: 2,
          portfolioSwitchContract: 1,
          ...(mergedNativePkmContext ? { pkmContext: mergedNativePkmContext } : {}),
          ...(agentSupportsMemoryBoundary && mergedNativePkmContext && nativePkmMemoryEnd !== undefined
            ? { pkmMemoryEnd: nativePkmMemoryEnd }
            : {}),
          ...(agentSupportsMemoryBoundary && sendSingleMemory && turnSensitivity
            ? { pkmPageSensitivity: turnSensitivity }
            : {}),
          ...(sendSingleMemory ? { singleMemory: true } : {}),
          ...(sendPendingEmailDraft && pendingEmailDraft ? { pendingEmailDraft } : {}),
          ...(mailChoices ? { mailChoices } : {}),
          ...(nativeFin.nwsReport ? { nwsReport: nativeFin.nwsReport } : {}),
          ...(nativeFin.plaidPosture ? { plaidPosture: nativeFin.plaidPosture } : {}),
          ...(input.personSelectionHandle ? { personSelectionHandle: input.personSelectionHandle } : {}),
          ...(wireMediaAttachments.length ? { chatAttachments: wireMediaAttachments } : {}),
          ...(input.connectorContinuation ? { connectorContinuation: input.connectorContinuation } : {}),
          ...(!nativeResume ? locationReviewProps : {}),
          ...(approval ? { mcpApproval: {
            directiveId: approval.directiveId, connectorId: approval.connectorId, toolName: approval.toolName,
            pendingHandle: approval.pendingHandle, receipt: approval.receipt,
          } } : {}),
        },
      });
      const begun = Date.now();
      const transportAbort = new AbortController();
      let detached = false;
      let admitted = false;
      let terminal = false;
      const detach = () => { detached = true; transportAbort.abort(); };
      const cancel = () => {
        if (input.signal?.reason === AGENT_TURN_DETACH_REASON) detach();
        else {
          if (
            input.signal?.reason !== AGENT_TURN_STOP_SENT_REASON &&
            input.signal?.reason !== AGENT_TURN_FINALIZE_WATCHDOG_REASON &&
            ownerSessionCurrent()
          ) {
            // Best-effort idempotent cancel in case the request already reached the pod
            // before onStart (or if aborted without a queue-owned stop).
            void createQueuedInputPorts(() => input.vaultOwnerToken, ownerSessionCurrent)
              .stop(threadId)
              .catch(() => undefined);
          }
          transportAbort.abort();
        }
      };
      const unregister = registerAttachedAgentTurn({ ownerId: input.userId, conversationId: threadId, detach });
      input.signal?.addEventListener("abort", cancel, { once: true });
      const current = () => turnSessionCurrent() && !transportAbort.signal.aborted;
      try {
        const output = await streamNativeCloudChat({
          markTiming,
          request: { method: "POST", headers, body, signal: transportAbort.signal },
          conversationId: threadId, ownerId: input.userId, isCurrent: current, isSessionCurrent: ownerSessionCurrent, portfolio, plaid, receipts, accountRunId,
          handlers: {
            ...handlers,
            onStart(start) {
              admitted = true;
              activityAttempt?.started();
              handlers.onStart?.(start);
            },
            onNativeOutput(output) {
              markFirstText(output.settledText, output.partialText);
              // A review is recoverable until its approval card reaches the owner.
              terminal = output.status === "complete" || output.status === "error";
              handlers.onNativeOutput?.(output);
            },
          },
          locationChatReview: !nativeResume && input.locationChatReview,
        });
        if (output.status === "error") {
          activityAttempt?.settled("failed");
          const message = formatAgentChatErrorMessage("", output.errorCode);
          // The pod restarted under a turn that may already have acted (the one
          // safe automatic resend is spent). Retry checks history before sending.
          if (output.errorCode === "SERVER_RESTARTING") throw new AgentChatStreamLostError(threadId, begun, message);
          throw new Error(message);
        }
        if (!handlers.onNativeOutput && output.settledText) handlers.onToken?.(output.settledText);
        const interrupted = output.status === "awaiting_review";
        if (interrupted) {
          const { recoverMcpReviews } = await import("@/lib/agent/mcp-review-recovery");
          const reviews = await recoverMcpReviews({
            userId: input.userId, vaultOwnerToken: input.vaultOwnerToken, vaultKey: input.vaultKey,
            loadConnectorConfigurations: input.loadConnectorConfigurations, conversationId: threadId,
            transport: NATIVE_CLOUD_CHAT_TRANSPORT, handlers, isCurrent: current,
            resumeTurn: (resumeInput) => streamAgentChatAttempt(resumeInput, activityAttempt),
          });
          if (!current() || !reviews.length) throw new Error("Reconnect to restore the connector review.");
          for (const review of reviews) handlers.onMcpReview?.(review);
          handlers.onInterrupt?.({ conversationId: threadId });
          terminal = true;
        } else {
          activityAttempt?.settled("returned");
          handlers.onComplete?.({ conversationId: threadId, confirmed: !output.endedEarly });
        }
        return { conversationId: threadId, model: null, text: output.settledText, interrupted, detached: false };
      } catch (error) {
        if (detached) {
          // Navigation aborts the reader while the admitted pod turn may still run.
          if (admitted && !terminal && ownerSessionCurrent()) {
            watchDetachedAgentTurn({ ownerId: input.userId, conversationId: threadId, startedAtMs: begun });
          }
          return { conversationId: threadId, model: null, text: "", interrupted: false, detached };
        }
        input.signal?.throwIfAborted();
        const refusal = error instanceof Error ? chatKeyRefusalCode(error.message) : null;
        if (refusal) throw routeChatKeyRefusal(refusal, mcpVaultEpoch);
        if (error instanceof Error && error.message === "AGENT_STREAM_INCOMPLETE") {
          // The connection is gone but the agent may have finished, or still be
          // writing. Then the answer loads in place, with nothing to press.
          const kept = admitted && !terminal && await turnKeptByAgent({
            conversationId: threadId, userMessage: input.message,
            vaultOwnerToken: input.vaultOwnerToken, vaultKey: input.vaultKey,
          });
          input.signal?.throwIfAborted();
          if (kept && ownerSessionCurrent()) {
            watchDetachedAgentTurn({ ownerId: input.userId, conversationId: threadId, startedAtMs: begun });
            return { conversationId: threadId, model: null, text: "", interrupted: false, detached: true };
          }
          throw new AgentChatStreamLostError(threadId, begun);
        }
        // A dropped POST may have reached the pod. Keep the recovery identity
        // so an explicit retry checks history before sending anything again.
        if (error instanceof PodSendUnconfirmedError) {
          throw new AgentChatStreamLostError(threadId, begun, formatAgentChatErrorMessage(error.message, error.code));
        }
        if (error instanceof OwnerPodEnrollmentError) throw new ChatEnrollmentRefusal(error);
        const explanation = error instanceof Error ? ownerPodTurnErrorMessage(error.message) : null;
        if (explanation) throw new Error(explanation, { cause: error });
        // The pod refused the request itself (an HTTP error with a code). Its bare
        // code is not a sentence: map it like any other terminal chat code.
        const refusedCode = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : null;
        if (refusedCode && error instanceof Error && error.message === refusedCode) {
          throw new Error(formatAgentChatErrorMessage("", refusedCode), { cause: error });
        }
        throw error;
      } finally {
        input.signal?.removeEventListener("abort", cancel);
        unregister();
      }
    }
  }
  // Callers may have started their catalog read beside Soul preparation. For
  // other callers, overlap it with the derived key and optional location read.
  const initialConnectorProjection = connectorProjection();
  const financialProjection = input.vaultKey && input.vaultOwnerToken &&
    (input.pkmContext || !input.specialistFocus || input.specialistFocus === "finance") &&
    !input.consentContinuation && !input.financeShare && !input.feedAttention && !recovered
    ? loadAgentTurnFinancialProjection(input, mcpSessionCurrent)
    : Promise.resolve({
        nwsReport: null,
        plaidPosture: "",
        investorPersona: null,
        savedStockVerdicts: {},
      });
  void initialConnectorProjection.catch(() => undefined);
  const availableActionIds = (() => {
    const screen = input.screenContext || {};
    const nested = asRecord(screen.one_voice_context);
    const rawAvailable = nested?.available_action_ids ?? screen.available_action_ids;
    const rawExecutable = nested?.executable_action_ids ?? screen.executable_action_ids;
    return Array.from(
      new Set([
        ...(Array.isArray(rawAvailable)
          ? rawAvailable.filter((value): value is string => typeof value === "string")
          : []),
        ...(Array.isArray(rawExecutable)
          ? rawExecutable.filter((value): value is string => typeof value === "string")
          : []),
      ]),
    );
  })();
  const tools: Tool[] = availableActionIds.flatMap((actionId) => {
    const action = getKaiActionById(actionId);
    if (!action) return [];
    const encoded = btoa(unescape(encodeURIComponent(actionId)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/g, "");
    return [{
      name: `hussh_action_${encoded}`,
      description: `${action.label}: ${action.meaning}`,
      parameters: action.goal?.slot_schema || { type: "object", properties: {}, additionalProperties: false },
      metadata: { actionId },
    }];
  });
  tools.push(...RECEIPT_TOOL_DECLARATIONS);
  // Keep client-declared Plaid tool schemas byte-identical across normal turns
  // and consent continuations so Gemini 4 implicit prefix caching stays hot
  // (~90% reuse instead of dropping to 0% on a 2-tool schema hash shift).
  const plaidToolsEligible = Boolean(
    input.vaultKey &&
      input.vaultOwnerToken &&
      !input.financeShare &&
      !input.feedAttention &&
      !recovered,
  );
  if (plaidToolsEligible) {
    tools.push(...(PLAID_TOOL_DECLARATIONS as unknown as Tool[]));
  }
  const plaidEligible = Boolean(plaidToolsEligible && !input.consentContinuation);
  // v2 (Hussh-managed hub) owners keep ALL long-term memory in the single
  // memory.md sent in pkmContext. The Personal Wiki hot digest and Wiki recall
  // tools are retired for them, so one fact cannot arrive from two stores.
  const memoryV2Owner =
    isMemoryV2Markdown(peekMarkdownMemory(input.userId)?.markdown) ||
    /^<!--\s*PAGE:\s*memory\b/m.test(input.pkmContext ?? "");
  const wikiToolsEligible = plaidToolsEligible && !memoryV2Owner;
  const wikiEligible = Boolean(wikiToolsEligible && !input.consentContinuation);
  const resolveTurnSharedWiki = async (): Promise<{
    wiki: SharedWikiLibrary | null;
    wikiHotDigest: string;
    migrationState: string;
  }> => {
    if (!wikiEligible || !mcpSessionCurrent()) {
      return { wiki: null, wikiHotDigest: "", migrationState: "v1_markdown_only" };
    }
    try {
      const access = await import("./pod-app-access");
      if (
        !(await access.introMayReachHub(() =>
          ApiService.getPersonalAgentStatus(),
        ))
      ) {
        clearActiveSharedWiki();
        return { wiki: null, wikiHotDigest: "", migrationState: "v1_markdown_only" };
      }
      if (!mcpSessionCurrent()) {
        return { wiki: null, wikiHotDigest: "", migrationState: "v1_markdown_only" };
      }
      const bound = peekActiveSharedWiki();
      if (bound) {
        const initialized = await bound.store.readyIfInitialized(input.signal);
        if (!initialized || !mcpSessionCurrent()) {
          if (!initialized) clearActiveSharedWiki();
          return { wiki: null, wikiHotDigest: "", migrationState: "v1_markdown_only" };
        }
        const [digest, mig] = await Promise.all([
          buildSharedWikiHotDigestContext(bound, undefined, input.signal).catch(
            () => "",
          ),
          new SharedWikiOwnerMigrator(bound)
            .getMigrationStatus(input.signal)
            .catch(() => null),
        ]);
        return {
          wiki: bound,
          wikiHotDigest: digest,
          migrationState: mig?.state ?? "v1_markdown_only",
        };
      }
      const ensured = ensureActiveSharedWiki({
        userId: input.userId,
        vaultKey: input.vaultKey,
        vaultOwnerToken: input.vaultOwnerToken,
        vaultEpoch: mcpVaultEpoch,
        readToken: () => (mcpSessionCurrent() ? input.vaultOwnerToken : null),
      });
      if (!ensured) {
        return { wiki: null, wikiHotDigest: "", migrationState: "v1_markdown_only" };
      }
      const initialized = await ensured.store.readyIfInitialized(input.signal);
      if (!initialized || !mcpSessionCurrent()) {
        if (!initialized) clearActiveSharedWiki();
        return { wiki: null, wikiHotDigest: "", migrationState: "v1_markdown_only" };
      }
      const [digest, mig] = await Promise.all([
        buildSharedWikiHotDigestContext(ensured, undefined, input.signal).catch(
          () => "",
        ),
        new SharedWikiOwnerMigrator(ensured)
          .getMigrationStatus(input.signal)
          .catch(() => null),
      ]);
      return {
        wiki: ensured,
        wikiHotDigest: digest,
        migrationState: mig?.state ?? "v1_markdown_only",
      };
    } catch {
      return { wiki: null, wikiHotDigest: "", migrationState: "v1_markdown_only" };
    }
  };
  // Chat history is sealed with a key derived from the vault key; the server
  // refuses the turn without it and holds it for this request only.
  // The coarse position is resolved beside the key so it adds no serial wait.
  let chatKeyHeaders: Record<string, string>;
  let turnLocation: Awaited<ReturnType<typeof resolveTurnLocation>>;
  let turnWiki: {
    wiki: SharedWikiLibrary | null;
    wikiHotDigest: string;
    migrationState: string;
  } = {
    wiki: null,
    wikiHotDigest: "",
    migrationState: "v1_markdown_only",
  };
  try {
    [chatKeyHeaders, turnLocation, , turnWiki] = await Promise.all([
      oneChatKeyHeaders(input.vaultKey),
      resolveTurnLocation(),
      initialConnectorProjection,
      resolveTurnSharedWiki(),
    ]);
  } catch (error) {
    // A vault-owner token without a vault key is not an unlocked chat. Nothing
    // is sent; the person is routed to unlock.
    if (error instanceof ChatKeyUnavailableError) {
      throw routeChatKeyRefusal("CHAT_KEY_REQUIRED", mcpVaultEpoch, true);
    }
    throw error;
  }
  // Reuse an already-bound Wiki session synchronously on consent continuations
  // so client-declared Wiki tool schemas stay byte-identical with normal turns
  // (keeping Gemini 4 implicit prefix caching hot without adding a pre-turn fetch).
  const warmContinuationWiki =
    !turnWiki.wiki &&
    wikiToolsEligible &&
    Boolean(input.consentContinuation) &&
    mcpSessionCurrent()
      ? peekActiveSharedWiki()
      : null;
  const sharedWikiSession = turnWiki.wiki ?? warmContinuationWiki;
  if (sharedWikiSession) {
    tools.push(...(WIKI_TOOL_DECLARATIONS as unknown as Tool[]));
  }
  const effectivePkmContext = (() => {
    const raw = input.pkmContext;
    const wikiPrimaryServing =
      Boolean(turnWiki.wikiHotDigest) &&
      (turnWiki.migrationState === "wiki_primary_with_v1_rollback" ||
        turnWiki.migrationState === "wiki_primary");
    if (!raw || !wikiPrimaryServing) return raw;
    const soulMatch = /(?:^|\n\n)#\s*(?:memory\.md|one\.memory\.md\.v1)\b/i.exec(raw);
    if (!soulMatch) return raw;
    const soulStart =
      soulMatch[0].startsWith("\n\n") ? soulMatch.index + 2 : soulMatch.index;
    const prefix = raw.slice(0, soulStart).trim();
    const afterSoulStart = raw.slice(soulStart);
    const markers = [
      `\n\n${PENDING_CHAT_TURNS_HEADER}`,
      "\n\nRecent activity in One today (seen on this device, not saved memory):",
      `\n\n${LIVE_MIRROR_PACKET_HEADER}`,
    ];
    let tailIndex = -1;
    for (const marker of markers) {
      const idx = afterSoulStart.indexOf(marker);
      if (idx !== -1 && (tailIndex === -1 || idx < tailIndex)) {
        tailIndex = idx;
      }
    }
    const suffix =
      tailIndex !== -1 ? afterSoulStart.slice(tailIndex + 2).trim() : "";
    const kept = [prefix, suffix].filter(Boolean).join("\n\n");
    return kept || undefined;
  })();
  // Compute ONE captured, privacy-filtered AG-UI memory packet for the initial turn AND every
  // action/MCP resume so resumed turns never forward raw unfiltered `input.pkmContext`.
  const agUiSensitivity = input.pkmPageSensitivity ?? {};
  const agUiTurnPkmPromise = (async () => {
    const agUiPrepared =
      effectivePkmContext && isMemoryV2Markdown(effectivePkmContext)
        ? await prepareNativeTurnMemoryContext({
            rawPkmContext: effectivePkmContext,
            pkmMemoryEnd: effectivePkmContext === input.pkmContext ? input.pkmMemoryEnd : undefined,
            pkmPageSensitivity: agUiSensitivity,
            sendSingleMemory: false,
            agentSupportsMemoryBoundary: false,
          })
        : null;
    const pkmContext = agUiPrepared ? agUiPrepared.mergedNativePkmContext : effectivePkmContext;
    return {
      pkmContext,
      ...(pkmContext === input.pkmContext && typeof input.pkmMemoryEnd === "number"
        ? { pkmMemoryEnd: input.pkmMemoryEnd }
        : {}),
      pkmPageSensitivity: agUiSensitivity,
    };
  })();
  const chatKey = Object.values(chatKeyHeaders)[0] ?? "";
  const onLostTransport = () => {
    if (runTerminal || streamLost || failure || intentionallyStoppedAtConfirmation ||
        detached || input.signal?.aborted) return;
    loseStream();
    agent.abortRun();
  };
  const onCleanEofTransport = () => {
    if (runTerminal || streamLost || failure || intentionallyStoppedAtConfirmation ||
        detached || input.signal?.aborted) return;
    if (canCompleteSettledEof()) {
      completeSettledEof();
      agent.abortRun();
      return;
    }
    loseStream();
    agent.abortRun();
  };
  const liveness = createAgentStreamLiveness(
    async (init) => {
      const caller = init as ApiFetchOptions | undefined;
      const response = await wakingChatTransport({
        ...init,
        beforeDispatch: async () => {
          await caller?.beforeDispatch?.();
          assertTurnSessionCurrent();
        },
        isEffectCurrent: () => {
          if ((caller?.isEffectCurrent && caller.isEffectCurrent() !== true) || !turnSessionCurrent()) return false;
          markTiming("wire-start");
          return true;
        },
      } as ApiFetchOptions, () => handlers.onStreamHealth?.({ kind: "waking" }), () => {}, turnSessionCurrent);
      markTiming("response-headers");
      return response;
    },
    onLostTransport,
    () => handlers.onStreamHealth?.({ kind: "bytes" }),
    onCleanEofTransport,
  );
  const agent = new HttpAgent({
    url: "/api/one/agent-chat",
    threadId,
    headers: { Authorization: `Bearer ${input.vaultOwnerToken}`, ...chatKeyHeaders },
    initialMessages: input.resumeMcpReview ? [] : [{
      id: input.messageId || crypto.randomUUID(),
      role: "user",
      content: buildAgentUserMessageContent(
        input.message.trim() || (input.attachments?.length ? input.message : input.mediaAttachments?.length
          ? `Attached ${input.mediaAttachments.length} file(s): ${input.mediaAttachments.map((a) => a.name).join(", ")}`
          : input.message),
        input.attachments,
      ),
    }],
    fetch: (_url, init) => liveness.fetch(init),
  });
  let text = "";
  let textSettled = false;
  const activeToolCallIds = new Set<string>();
  let runStarted = false;
  let failure: Error | null = null;
  let interrupted = false;
  let intentionallyStoppedAtConfirmation = false;
  // Per run: whether the server ended it (RUN_FINISHED or RUN_ERROR), and
  // whether this client gave up on its stream.
  let runTerminal = false;
  let streamLost = false;
  // Server events seen, and whether one was terminal. The bridge starts the
  // turn's own task only after RUN_STARTED, so a second event proves a turn is
  // running server-side and will outlive this stream.
  let serverEvents = 0;
  let serverTerminal = false;
  let detached = false;
  agent.use(publicAgentOutput(summary => {
    if (ownerSessionCurrent() && !input.signal?.aborted && !runTerminal && !streamLost && !failure && !detached && !intentionallyStoppedAtConfirmation) {
      serverEvents += 1;
      handlers.onStreamHealth?.({ kind: "activity" });
      if (summary) handlers.onThinkingSummary?.(summary);
    }
  }));
  let stopRequest: Promise<void> | null = null;
  let bestEffortStopSent = false;
  const stopOnServer = (options?: { bestEffort?: boolean }) => {
    if (!ownerSessionCurrent()) return Promise.resolve();
    const bestEffort = options?.bestEffort === true;
    if (stopRequest) return stopRequest;
    if (bestEffort) {
      if (bestEffortStopSent) return Promise.resolve();
      bestEffortStopSent = true;
      return createQueuedInputPorts(() => input.vaultOwnerToken, ownerSessionCurrent)
        .stop(threadId)
        .then(() => undefined)
        .catch(() => undefined);
    }
    return stopRequest ??= createQueuedInputPorts(() => input.vaultOwnerToken, ownerSessionCurrent)
      .stop(threadId)
      .then((receipt) => { if (!receipt.stopped) throw new Error(); })
      .catch(() => {
        if (!ownerSessionCurrent()) return;
        failure = new Error("Could not confirm that One stopped. Reconnect before continuing.");
        handlers.onError?.(failure.message);
      });
  };
  const startedAtMs = Date.now();
  let settleTerminalRun: (() => void) | null = null;
  const terminalRun = new Promise<void>((resolve) => {
    settleTerminalRun = resolve;
  });
  const contextUsage = new Map<string, { modelCallId: string; inputTokens: number; tokenCountMethod: string }>();
  const finishTerminalRun = () => {
    for (const usage of contextUsage.values()) handlers.onContextUsage?.(usage);
    contextUsage.clear();
    settleTerminalRun?.();
    settleTerminalRun = null;
  };
  // The stream stopped without the server ending the run: the instance died,
  // was replaced, or went silent. Fail the turn so the person can retry
  // instead of watching a working state that nothing will ever settle. A run
  // this client stopped on purpose (confirmation, detach, cancel) is not lost.
  const canCompleteSettledEof = () =>
    textSettled &&
    text.trim().length > 0 &&
    activeToolCallIds.size === 0 &&
    receiptCalls.size === 0 &&
    wikiCalls.size === 0 &&
    plaidCalls.size === 0 &&
    mcpReviews.size === 0;
  const completeSettledEof = () => {
    if (runTerminal || streamLost || failure || intentionallyStoppedAtConfirmation ||
        detached || input.signal?.aborted) return;
    runTerminal = true;
    serverTerminal = true;
    activityAttempt?.settled("returned");
    handlers.onComplete?.({ conversationId: threadId, confirmed: false });
    finishTerminalRun();
  };
  const loseStream = () => {
    if (runTerminal || streamLost || failure || intentionallyStoppedAtConfirmation ||
        detached || input.signal?.aborted) return;
    streamLost = true;
    failure = new AgentChatStreamLostError(threadId, startedAtMs);
    handlers.onError?.(failure.message);
    finishTerminalRun();
  };
  // Match native cloud chat's 6 s busy-retry budget across 3 retries (4 attempts)
  // so an immediate follow-up turn after Stop settles cleanly without POD_CHAT_BUSY.
  const POD_CHAT_BUSY_RETRY_DELAYS_MS = [500, 1_500, 4_000] as const;
  const isPodChatBusySignal = (candidate: unknown): boolean => {
    if (!candidate) return false;
    if (typeof candidate === "string") {
      return (
        refusalCode(parseRecord(candidate)) === "POD_CHAT_BUSY" ||
        /\bPOD_CHAT_BUSY\b/.test(candidate)
      );
    }
    if (typeof candidate !== "object") return false;
    const record = candidate as { code?: unknown; message?: unknown; payload?: unknown };
    if (record.code === "POD_CHAT_BUSY") return true;
    if (refusalCode(asRecord(record.payload) ?? parseRecord(record.payload)) === "POD_CHAT_BUSY") {
      return true;
    }
    if (typeof record.message === "string") {
      if (
        refusalCode(parseRecord(record.message)) === "POD_CHAT_BUSY" ||
        /\bPOD_CHAT_BUSY\b/.test(record.message)
      ) {
        return true;
      }
    }
    return false;
  };
  const sleepWithSignals = (delayMs: number, ...signals: Array<AbortSignal | undefined>): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signals.some((sig) => sig?.aborted)) {
        reject(new DOMException("Agent turn cancelled", "AbortError"));
        return;
      }
      let settled = false;
      const cleanup = () => {
        for (const sig of signals) {
          sig?.removeEventListener("abort", onAbort);
        }
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(new DOMException("Agent turn cancelled", "AbortError"));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }, delayMs);
      for (const sig of signals) {
        sig?.addEventListener("abort", onAbort, { once: true });
      }
    });
  let suppressTransientPodBusy = false;
  let transientPodBusy = false;
  let attemptProducedOutput = false;
  const runUntilTerminal = async (parameters: NonNullable<Parameters<HttpAgent["runAgent"]>[0]>, resumeSignal?: AbortSignal) => {
    for (let retryIndex = 0; ; retryIndex += 1) {
      if (input.signal?.aborted || resumeSignal?.aborted) {
        throw new DOMException("Agent turn cancelled", "AbortError");
      }
      const singleMemory = await singleMemoryOwner;
      assertTurnSessionCurrent();
      runTerminal = false;
      streamLost = false;
      transientPodBusy = false;
      attemptProducedOutput = false;
      suppressTransientPodBusy = retryIndex < POD_CHAT_BUSY_RETRY_DELAYS_MS.length;
      liveness.start();
      const wireChatAttachments = input.mediaAttachments?.length
        ? { chatAttachments: stripAttachmentPreviewUrls(input.mediaAttachments) }
        : {};
      try {
        await agent.runAgent(
          {
            ...parameters,
            forwardedProps: {
              ...parameters.forwardedProps,
              ...(singleMemory ? { singleMemory: true } : {}),
              ...locationReviewProps,
              ...wireChatAttachments,
            },
          },
          subscriber,
        );
      } catch (err) {
        if (
          suppressTransientPodBusy &&
          !attemptProducedOutput &&
          (transientPodBusy || isPodChatBusySignal(err))
        ) {
          transientPodBusy = true;
        } else {
          throw err;
        }
      } finally {
        liveness.stop();
        suppressTransientPodBusy = false;
      }
      if (transientPodBusy) {
        const delayMs = POD_CHAT_BUSY_RETRY_DELAYS_MS[retryIndex] ?? 750;
        await sleepWithSignals(delayMs, input.signal, resumeSignal);
        continue;
      }
      if (!runTerminal) {
        if (canCompleteSettledEof()) completeSettledEof();
        else loseStream();
      }
      return;
    }
  };
  const stopAfterConfirmation = () => {
    if (intentionallyStoppedAtConfirmation) return;
    intentionallyStoppedAtConfirmation = true;
    interrupted = true;
    // A parked directive has no AG-UI interrupt to resume. The visible card
    // owns the next step, so leaving the model run alive would let it repeat
    // the action or append a second answer while the owner is deciding.
    handlers.onInterrupt?.({ conversationId: threadId });
    finishTerminalRun();
    liveness.stop();
    void stopOnServer();
    agent.abortRun();
  };
  const toolNames = new Map<string, string>();
  const receiptCalls = new Map<string, Promise<{
    toolCallId: string;
    toolName: ReceiptFunction | typeof PORTFOLIO_CONTEXT_TOOL | typeof ACCOUNT_CONTEXT_TOOL;
    request: ReceiptAnalysisRequest | PortfolioContextRequest | AccountContextRequest;
    result: unknown;
  }>>();
  const plaidCalls = new Map<
    string,
    Promise<{
      toolCallId: string;
      toolName: PlaidToolName;
      request: Record<string, unknown>;
      result: PlaidConnectorEnvelope;
    }>
  >();
  const plaidArgs = new Map<string, string>();
  let receiptPrivate = false;
  let receiptReset = false;
  const receiptSessionCurrent = () => !receiptReset && mcpSessionCurrent();
  const portfolioContextEnabled = Boolean(input.vaultKey && input.vaultOwnerToken && input.message.trim() &&
    !recovered && !input.consentContinuation && !input.financeShare && !input.feedAttention);
  const accountContextEnabled = portfolioContextEnabled;
  const runReceiptCall = receiptCallRunner({ userId: input.userId, vaultKey: input.vaultKey, vaultOwnerToken: input.vaultOwnerToken,
    isCurrent: receiptSessionCurrent }, state => handlers.onReceiptSetupNeeded?.(state));
  let reactionShown = false;
  let sawConnectorSetupCard = false;
  const toolArgs = new Map<string, Record<string, unknown>>();
  const interruptsByToolCall = new Map<string, string>();
  const mcpReviews = new Map<string, {
    reference: McpCallReviewReference;
    /** The original MCP call plus the native confirmation activity, if present. */
    activityIds: readonly string[];
  }>();
  // The server streams each native confirmation's projected arguments. A
  // MESSAGES_SNAPSHOT can already hold the same call, and the AG-UI client then
  // appends the streamed delta onto the snapshot's copy, which no longer parses.
  // Parse the confirmation from its own streamed deltas instead.
  const confirmationArgs = new Map<string, string>();
  const receiptArgs = new Map<string, string>();
  const wikiCalls = new Map<
    string,
    Promise<{
      toolCallId: string;
      toolName: WikiToolName;
      request: Record<string, unknown>;
      result: WikiRecallEnvelope;
    }>
  >();
  const wikiArgs = new Map<string, string>();
  const publishedMcpReviews = new Set<string>();
  const emittedStateDirectivePaths = new Set<string>();
  const emittedParkedDirectiveKeys = new Set<string>();
  const toolPayload = (callId: string, name: string, args: Record<string, unknown> = {}): AgentChatToolEvent => {
    const actionId = tools.find((tool) => tool.name === name)?.metadata?.actionId;
    const action = getKaiActionById(typeof actionId === "string" ? actionId : null);
    const serverPresentation = workspaceToolPresentation(name, args.provider) ??
      SERVER_TOOL_PRESENTATION[name];
    const resolvedActionId = typeof actionId === "string" ? actionId : null;
    // Native MCP identities are opaque digests. Never render their raw name or
    // provider-authored descriptions as app-owned activity labels.
    const mcpTool = /^mcp_[0-9a-f]{40}$/.test(name);
    const label = action?.label || serverPresentation?.label ||
      (mcpTool ? "Connected tool" : "Agent step");
    const activity = action?.label || serverPresentation?.activity ||
      (mcpTool ? "Using a connected tool" : "Working on your request");
    const requiresConfirmation = action?.execution_policy === "confirm_required";
    const trustedActivationRequired =
      action?.activation_policy === "trusted_activation_required";
    return {
      callId,
      directiveId: null,
      conversationId: threadId,
      contextRevision: null,
      expiresAt: null,
      actionId: resolvedActionId,
      label,
      activity,
      execution: "frontend",
      slots: args,
      // The gateway's `meaning` is written for the model and names a category
      // of action, never this one. The owner confirms a sentence built from the
      // resolved slots instead. Only a directive that waits on the owner may
      // say so; most actions run directly and this sentence shows while they do.
      message: action
        ? describeDirectiveForOwner(resolvedActionId, label, args, {
            requiresConfirmation: requiresConfirmation || trustedActivationRequired,
          })
        : serverPresentation?.message ||
          (mcpTool ? "Using a connected tool." : "Completing a step for your request."),
      requiresConfirmation,
      trustedActivationRequired,
      raw: {
        protocol: "ag-ui",
        toolName: name,
        args,
        resume: async (status: "resolved" | "cancelled", payload?: unknown) => {
          const interruptId = interruptsByToolCall.get(callId);
          if (!interruptId) throw new Error("This Agent One action is no longer resumable.");
          const agUiTurnPkm = await agUiTurnPkmPromise;
          await runUntilTerminal({
            tools,
            context: [],
            forwardedProps: {
              ...await connectorProjection(),
              timezone,
              turnLocation,
              ...agUiTurnPkm,
              emailMemoryProjection: input.emailMemoryProjection,
              ...(input.emailMemoryCommit ? { emailMemoryCommit: emailMemoryCommitPayload(input.emailMemoryCommit) } : {}),
              communicationPreferences,
              personSelectionHandle: input.personSelectionHandle,
              gmailInformationRequestWorkflowId: input.gmailInformationRequestWorkflowId,
              ...(input.driveSearchSelection ? { driveSearchSelection: input.driveSearchSelection } : {}),
              ...soleEmailDraft(input.pendingEmailDraft), emailDraftContract: 2, emailAgentContract: 1, calendarReviewContract: 1, emailReadReceiptContract: 2,
              screenContext: input.screenContext,
            },
            resume: [{ interruptId, status, payload }],
          });
        },
      },
    };
  };
  const startReceiptCall = (toolCallId: string, operation: ReceiptFunction, args: unknown) => {
    if (receiptCalls.has(toolCallId)) return;
    const admission = receiptCallRequest(operation, receiptArgs.get(toolCallId), args, timezone, receiptSessionCurrent() && receiptCalls.size < 4);
    receiptArgs.delete(toolCallId);
    receiptPrivate = true;
    handlers.onReceiptPrivate?.();
    // The hub drops schema-invalid calls, so any call reaching here was bound: one it can't admit fails the turn.
    if (admission.kind !== "admitted") {
      failure = new Error("Receipt request doesn't match this owner turn. Ask again.");
      handlers.onError?.(failure.message);
      agent.abortRun(); finishTerminalRun(); return;
    }
    const { request } = admission;
    receiptCalls.set(toolCallId, runReceiptCall(operation, request).then(result => ({ toolCallId, toolName: operation, request, result })));
  };
  const startAccountContextCall = (toolCallId: string) => {
    if (receiptCalls.has(toolCallId)) return;
    const streamed = receiptArgs.get(toolCallId);
    receiptArgs.delete(toolCallId);
    receiptPrivate = true;
    handlers.onReceiptPrivate?.("account");
    let request: AccountContextRequest | null = null;
    try { request = parseAccountContextRequest(JSON.parse(streamed || "null")); } catch { /* closed schema */ }
    if (!request || !accountContextEnabled || !receiptSessionCurrent() || receiptCalls.size) {
      failure = new Error("The account read could not be verified. Please ask again.");
      handlers.onError?.(failure.message);
      agent.abortRun(); finishTerminalRun(); return;
    }
    const admitted = request;
    receiptCalls.set(toolCallId, readAccountContext(input.userId, receiptSessionCurrent)
      .then(result => ({ toolCallId, toolName: ACCOUNT_CONTEXT_TOOL, request: admitted, result })));
  };
  const startWikiCall = (
    toolCallId: string,
    operation: WikiToolName,
    args: unknown,
  ) => {
    if (wikiCalls.has(toolCallId)) return;
    const buffered = wikiArgs.get(toolCallId);
    wikiArgs.delete(toolCallId);
    let parsedArgs: unknown = args;
    if (buffered && buffered !== "!") {
      try {
        parsedArgs = JSON.parse(buffered);
      } catch {
        parsedArgs = args;
      }
    }
    if (!receiptSessionCurrent() || wikiCalls.size >= 6 || buffered === "!") {
      failure = new Error("Personal wiki recall doesn't match this owner turn. Ask again.");
      handlers.onError?.(failure.message);
      agent.abortRun();
      finishTerminalRun();
      return;
    }
    let request: Record<string, unknown>;
    try {
      request = normalizeWikiRecallRequest(operation, parsedArgs);
    } catch {
      failure = new Error("Personal wiki recall doesn't match this owner turn. Ask again.");
      handlers.onError?.(failure.message);
      agent.abortRun();
      finishTerminalRun();
      return;
    }
    wikiCalls.set(
      toolCallId,
      executeSharedWikiRecallTool(sharedWikiSession, operation, request, {
        isUnlocked: receiptSessionCurrent,
        signal: input.signal,
      }).then((result) => ({
        toolCallId,
        toolName: operation,
        request,
        result,
      })),
    );
  };
  const startPlaidCall = (
    toolCallId: string,
    operation: PlaidToolName,
    args: unknown,
  ) => {
    if (plaidCalls.has(toolCallId)) return;
    const buffered = plaidArgs.get(toolCallId);
    plaidArgs.delete(toolCallId);
    let parsedArgs: unknown = args;
    if (buffered && buffered !== "!") {
      try {
        parsedArgs = JSON.parse(buffered);
      } catch {
        parsedArgs = args;
      }
    }
    if (!receiptSessionCurrent() || plaidCalls.size >= 4 || buffered === "!") {
      failure = new Error("Plaid connector request doesn't match this owner turn. Ask again.");
      handlers.onError?.(failure.message);
      agent.abortRun();
      finishTerminalRun();
      return;
    }
    let request: Record<string, unknown>;
    try {
      request = normalizePlaidToolRequest(operation, parsedArgs);
    } catch {
      failure = new Error("Plaid connector request doesn't match this owner turn. Ask again.");
      handlers.onError?.(failure.message);
      agent.abortRun();
      finishTerminalRun();
      return;
    }
    plaidCalls.set(
      toolCallId,
      executePlaidConnectorClientTool(operation, request, {
        userId: input.userId,
        vaultKey: input.vaultKey,
        vaultOwnerToken: input.vaultOwnerToken,
        isCurrent: receiptSessionCurrent,
        signal: input.signal,
      }).then((result) => ({
        toolCallId,
        toolName: operation,
        request,
        result,
      })),
    );
  };
  const startPortfolioContextCall = (toolCallId: string) => {
    if (receiptCalls.has(toolCallId)) return;
    const streamed = receiptArgs.get(toolCallId);
    receiptArgs.delete(toolCallId);
    receiptPrivate = true;
    handlers.onReceiptPrivate?.("portfolio");
    let request: PortfolioContextRequest | null = null;
    try {
      request = parsePortfolioContextRequest(JSON.parse(streamed || "null"));
    } catch {
      // The server projects a closed request. Malformed arguments have no authority.
    }
    const { userId, vaultKey, vaultOwnerToken } = input;
    if (!request || !portfolioContextEnabled || !vaultKey || !vaultOwnerToken ||
        !receiptSessionCurrent() || receiptCalls.size) {
      failure = new Error("The portfolio read could not be verified. Please ask again.");
      handlers.onError?.(failure.message);
      agent.abortRun();
      finishTerminalRun();
      return;
    }
    receiptCalls.set(toolCallId, readPortfolioContext({ userId, vaultKey, vaultOwnerToken, threadId }, request, receiptSessionCurrent)
      .catch(() => ({ status: "unavailable", reason: "source_unavailable" }))
      .then(result => ({ toolCallId, toolName: PORTFOLIO_CONTEXT_TOOL, request, result })));
  };
  const subscriber: AgentSubscriber = {
    ...publicOutputSubscriber,
    onEvent: ({ event }) => {
      // Local stream shutdown can emit a terminal refusal after detach. It is
      // not evidence that the server task ended; reconnect must discover it.
      if (detached || streamLost || input.signal?.aborted) return { stopPropagation: true };
      serverEvents += 1;
      const isSuppressedTransientBusyEvent =
        suppressTransientPodBusy &&
        !attemptProducedOutput &&
        event.type === "RUN_ERROR" &&
        (event as { code?: unknown }).code === "POD_CHAT_BUSY";
      if ((event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") && !isSuppressedTransientBusyEvent) {
        serverTerminal = true;
      }
      if (event.type === "TOOL_CALL_END") {
        const id = event.toolCallId;
        const name = typeof id === "string" ? toolNames.get(id) : undefined;
        if (typeof id === "string" && name === ACCOUNT_CONTEXT_TOOL) {
          startAccountContextCall(id);
          return { stopPropagation: true };
        }
        if (typeof id === "string" && name === PORTFOLIO_CONTEXT_TOOL) {
          startPortfolioContextCall(id);
          return { stopPropagation: true };
        }
        if (typeof id === "string" && RECEIPT_FUNCTIONS.includes(name as ReceiptFunction)) {
          // Native snapshots redact arguments and may replace streamed IDs.
          // Consume the bounded streamed call before the SDK's message lookup.
          startReceiptCall(id, name as ReceiptFunction, {});
          return { stopPropagation: true };
        }
        if (typeof id === "string" && WIKI_TOOL_NAMES.includes(name as WikiToolName)) {
          startWikiCall(id, name as WikiToolName, {});
          return { stopPropagation: true };
        }
        if (typeof id === "string" && PLAID_TOOL_NAMES.includes(name as PlaidToolName)) {
          startPlaidCall(id, name as PlaidToolName, {});
          return { stopPropagation: true };
        }
      }
      if (isVisibleWorkEvent(String(event.type))) handlers.onStreamHealth?.({ kind: "activity" });
      if (event.type === "REASONING_MESSAGE_CONTENT") {
        const delta = (event as { delta?: unknown }).delta;
        const metadata = (event as { metadata?: unknown }).metadata;
        if (asRecord(metadata)?.husshThoughtSummary === true &&
            typeof delta === "string" && delta.length > 0) {
          const summary = delta.slice(0, 2048);
          handlers.onThinkingSummary?.(summary);
          handlers.onThought?.(summary);
        }
      }
      return String(event.type).startsWith("REASONING_")
        ? { stopPropagation: true }
        : undefined;
    },
    onRunStartedEvent: () => {
      runStarted = true;
      activityAttempt?.started();
      noteChatKeyAccepted();
      handlers.onStart?.({ conversationId: threadId });
    },
    onMessagesSnapshotEvent: (snapshot) => {
      const { event } = snapshot;
      if (Array.isArray(event.messages)) {
        for (const msg of event.messages) {
          const rec = asRecord(msg);
          const calls = rec?.toolCalls ?? rec?.tool_calls;
          if (!Array.isArray(calls)) continue;
          for (const call of calls) {
            const callRec = asRecord(call);
            const fnRec = asRecord(callRec?.function);
            const id = typeof callRec?.id === "string" ? callRec.id : "";
            const fnName = typeof fnRec?.name === "string" ? fnRec.name : "";
            if (id && fnName && !toolNames.has(id)) {
              toolNames.set(id, fnName);
            }
          }
        }
      }
      const serverMessageId = lastAssistantMessageId(event.messages);
      if (serverMessageId) handlers.onServerMessageId?.(serverMessageId);
      return publicOutputSubscriber.onMessagesSnapshotEvent?.(snapshot);
    },
    onTextMessageEndEvent: () => {
      if (text.trim().length > 0) textSettled = true;
      if (!input.signal?.aborted) handlers.onTextEnd?.();
    },
    onTextMessageContentEvent: ({ event }) => {
      if (event.delta.length > 0) {
        attemptProducedOutput = true;
        textSettled = false;
        markFirstText(event.delta);
      }
      text += event.delta;
      handlers.onToken?.(event.delta);
    },
    onCustomEvent: ({ event }) => {
      if (event.name === "hussh.chat_context_usage") {
        const usage = event.value as Record<string, unknown> | null;
        if (usage && typeof usage.modelCallId === "string" && typeof usage.inputTokens === "number" &&
          Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0 && typeof usage.tokenCountMethod === "string") {
          const previous = contextUsage.get(usage.modelCallId);
          if (!previous || previous.tokenCountMethod !== "provider_usage") {
            contextUsage.set(usage.modelCallId, { modelCallId: usage.modelCallId, inputTokens: usage.inputTokens, tokenCountMethod: usage.tokenCountMethod });
          }
        }
        return;
      }
      if (event.name !== QUEUED_INPUT_EVENT) return;
      const notice = parseQueuedInputNotice(event.value);
      if (notice) handlers.onQueuedInput?.(notice);
    },
    onToolCallStartEvent: ({ event }) => {
      attemptProducedOutput = true;
      toolNames.set(event.toolCallId, event.toolCallName);
      // Follow-ups, reactions, and A2UI surface emitters render directly as UI, never as tool steps.
      if (
        event.toolCallName === FOLLOW_UP_TOOL_NAME ||
        event.toolCallName === REACTION_TOOL_NAME ||
        event.toolCallName === A2UI_TOOL_NAME
      ) {
        return;
      }
      activeToolCallIds.add(event.toolCallId);
      textSettled = false;
      if (event.toolCallName === "adk_request_confirmation") confirmationArgs.set(event.toolCallId, "");
      if (event.toolCallName === ACCOUNT_CONTEXT_TOOL || event.toolCallName === PORTFOLIO_CONTEXT_TOOL ||
          RECEIPT_FUNCTIONS.includes(event.toolCallName as ReceiptFunction)) receiptArgs.set(event.toolCallId, "");
      if (WIKI_TOOL_NAMES.includes(event.toolCallName as WikiToolName)) wikiArgs.set(event.toolCallId, "");
      if (PLAID_TOOL_NAMES.includes(event.toolCallName as PlaidToolName)) plaidArgs.set(event.toolCallId, "");
      handlers.onToolStart?.(toolPayload(event.toolCallId, event.toolCallName));
    },
    onToolCallArgsEvent: ({ event }) => {
      const receiptBuffered = receiptArgs.get(event.toolCallId);
      if (receiptBuffered !== undefined) {
        const next = receiptBuffered + (event.delta ?? "");
        receiptArgs.set(event.toolCallId, next.length <= 4096 ? next : "!");
        return;
      }
      const wikiBuffered = wikiArgs.get(event.toolCallId);
      if (wikiBuffered !== undefined) {
        const next = wikiBuffered + (event.delta ?? "");
        wikiArgs.set(event.toolCallId, next.length <= 4096 ? next : "!");
        return;
      }
      const plaidBuffered = plaidArgs.get(event.toolCallId);
      if (plaidBuffered !== undefined) {
        const next = plaidBuffered + (event.delta ?? "");
        plaidArgs.set(event.toolCallId, next.length <= 4096 ? next : "!");
        return;
      }
      const buffered = confirmationArgs.get(event.toolCallId);
      if (buffered === undefined) return;
      // Bounded like the server projection; an oversized review fails closed.
      const next = buffered + (event.delta ?? "");
      if (next.length > 64_000) confirmationArgs.delete(event.toolCallId);
      else confirmationArgs.set(event.toolCallId, next);
    },
    onToolCallEndEvent: ({ event, toolCallName, toolCallArgs }) => {
      if (toolCallName === ACCOUNT_CONTEXT_TOOL) {
        startAccountContextCall(event.toolCallId);
        return;
      }
      if (toolCallName === PORTFOLIO_CONTEXT_TOOL) {
        startPortfolioContextCall(event.toolCallId);
        return;
      }
      if (RECEIPT_FUNCTIONS.includes(toolCallName as ReceiptFunction)) {
        startReceiptCall(event.toolCallId, toolCallName as ReceiptFunction, toolCallArgs);
        return;
      }
      if (WIKI_TOOL_NAMES.includes(toolCallName as WikiToolName)) {
        startWikiCall(event.toolCallId, toolCallName as WikiToolName, toolCallArgs);
        return;
      }
      if (PLAID_TOOL_NAMES.includes(toolCallName as PlaidToolName)) {
        startPlaidCall(event.toolCallId, toolCallName as PlaidToolName, toolCallArgs);
        return;
      }
      if (
        toolCallName === FOLLOW_UP_TOOL_NAME ||
        toolCallName === REACTION_TOOL_NAME ||
        toolCallName === A2UI_TOOL_NAME
      ) {
        return;
      }
      if (toolCallName === "adk_request_confirmation") {
        const streamed = confirmationArgs.get(event.toolCallId);
        confirmationArgs.delete(event.toolCallId);
        let nativeArgs: Record<string, unknown> = toolCallArgs;
        if (streamed) {
          try { nativeArgs = asRecord(JSON.parse(streamed)) ?? toolCallArgs; } catch { /* keep client args */ }
        }
        const review = parseMcpCallReview(nativeArgs);
        if (review) {
          const original = asRecord(nativeArgs.originalFunctionCall);
          const originalCallId = typeof original?.id === "string" &&
            original.id.length > 0 && original.id.length <= 256
            ? original.id
            : null;
          mcpReviews.set(event.toolCallId, {
            reference: review,
            activityIds: Array.from(new Set([
              event.toolCallId,
              ...(originalCallId ? [originalCallId] : []),
            ])),
          });
          // Publish only after RUN_FINISHED supplies the native interrupt id.
          // Neither pending handles nor private review details enter generic diagnostics.
          return;
        }
        const original = asRecord(nativeArgs.originalFunctionCall);
        const confirmation = asRecord(nativeArgs.toolConfirmation);
        if ((typeof original?.name === "string" && original.name.startsWith("mcp_")) ||
            asRecord(confirmation?.payload)?.kind === "mcp_call_review") {
          handlers.onError?.("The connector review could not be verified. Please ask again.");
          return;
        }
      }
      const safeArgs = toolCallName === "propose_file_schedule" || toolCallName === "propose_pod_schedule" || toolCallName === "review_pod_schedule_control" || toolCallName === "propose_goal_plan" || toolCallName === "review_saved_goal_workspace" || toolCallName === "propose_location_action"
        ? {} : privateToolProgressArgs(toolCallName, toolCallArgs);
      toolArgs.set(event.toolCallId, safeArgs);
      handlers.onToolWaiting?.(
        toolPayload(event.toolCallId, toolCallName, safeArgs),
      );
    },
    onToolCallResultEvent: ({ event }) => {
      activeToolCallIds.delete(event.toolCallId);
      const wireAdkTrace = parseSafeAdkTrace((event as { metadata?: unknown }).metadata);
      const rawToolCallName =
        typeof (event as { toolCallName?: unknown }).toolCallName === "string"
          ? ((event as { toolCallName?: string }).toolCallName ?? "").trim()
          : "";
      const envelopeRecord = parseRecord(event.content);
      const envelopeOperation =
        envelopeRecord &&
        (envelopeRecord.schema === "receipt_result.v1" ||
          envelopeRecord.schema === "wiki_result.v1" ||
          envelopeRecord.schema === "plaid_result.v1") &&
        typeof envelopeRecord.operation === "string"
          ? envelopeRecord.operation
          : "";
      const toolName =
        toolNames.get(event.toolCallId) ||
        wireAdkTrace?.tool ||
        rawToolCallName ||
        envelopeOperation ||
        "";
      if (toolName === A2UI_TOOL_NAME) {
        return;
      }
      const emitToolResult = (payload: AgentChatToolEvent) => {
        if (wireAdkTrace) {
          const envelopeCode =
            envelopeRecord &&
            typeof (envelopeRecord.error_code ?? envelopeRecord.reason ?? envelopeRecord.code) === "string"
              ? String(envelopeRecord.error_code ?? envelopeRecord.reason ?? envelopeRecord.code)
                  .trim()
                  .toLowerCase()
              : "";
          const enrichedTrace: AdkToolTrace =
            !wireAdkTrace.error_code &&
            wireAdkTrace.status === "failed" &&
            /^[a-z0-9_.:-]{2,64}$/.test(envelopeCode)
              ? { ...wireAdkTrace, error_code: envelopeCode }
              : wireAdkTrace;
          payload.adkTrace = enrichedTrace;
          const summary = formatAdkTraceSummary(enrichedTrace);
          if (summary) {
            payload.message = summary;
          }
          if (enrichedTrace.status === "blocked") {
            payload.status = "blocked";
            payload.execution = "blocked";
          } else if (enrichedTrace.status === "failed") {
            payload.status = "error";
          } else if (enrichedTrace.status === "input_required") {
            payload.status = "waiting";
          }
        }
        handlers.onToolResult?.(payload);
      };
      if (toolName === "propose_location_action") {
        if (input.locationChatReview && turnSessionCurrent()) {
          const proposal = parseMainLocationProposal(event.content);
          if (proposal) handlers.onLocationProposal?.(proposal);
        }
        emitToolResult(toolPayload(event.toolCallId, toolName));
        return;
      }
      if (toolName === "propose_goal_plan" || toolName === "review_saved_goal_workspace") {
        const proposal = readGoalChatProposal(toolName, event.content);
        // Only the live, session-bound native tool stream can request a direct save.
        if (proposal && !("directDraftId" in proposal) && turnSessionCurrent()) handlers.onGoalPlanProposal?.(proposal);
        emitToolResult(toolPayload(event.toolCallId, toolName));
        return;
      }
      if (toolName === "start_browser_task") {
        const result = browserTaskProgress(event.content, input.userId);
        if (result.accepted) handlers.onBrowserTaskCreated?.(result.taskId);
        emitToolResult({ ...toolPayload(event.toolCallId, toolName, {}), ...result.event });
        return;
      }
      if (toolName === ACCOUNT_CONTEXT_TOOL || toolName === PORTFOLIO_CONTEXT_TOOL || RECEIPT_FUNCTIONS.includes(toolName as ReceiptFunction)) {
        const payload = toolPayload(event.toolCallId, toolName);
        payload.raw = { protocol: "ag-ui", toolName };
        payload.message = toolName === ACCOUNT_CONTEXT_TOOL ? "Private account read finished." : toolName === PORTFOLIO_CONTEXT_TOOL ? "Private portfolio read finished." : "Receipt function finished for this turn.";
        emitToolResult(payload);
        return;
      }
      if (WIKI_TOOL_NAMES.includes(toolName as WikiToolName)) {
        const payload = toolPayload(event.toolCallId, toolName);
        payload.raw = { protocol: "ag-ui", toolName };
        payload.message = "Personal note checked for this turn.";
        emitToolResult(payload);
        return;
      }
      if (PLAID_TOOL_NAMES.includes(toolName as PlaidToolName)) {
        const payload = toolPayload(event.toolCallId, toolName);
        payload.raw = { protocol: "ag-ui", toolName };
        payload.message =
          toolName === "sync_plaid_connector"
            ? "Live Plaid balances synced for this turn."
            : "Connected financial accounts checked for this turn.";
        emitToolResult(payload);
        return;
      }
      if (toolName === REACTION_TOOL_NAME) {
        const result = parseMessageReaction(event.content);
        if (result && !reactionShown) {
          reactionShown = true;
          handlers.onMessageReaction?.(result);
        }
        return;
      }
      if (toolName === FOLLOW_UP_TOOL_NAME) {
        // Only the server's `shown` result renders; its text never enters
        // generic tool payloads, diagnostics, or logs.
        const suggestions = parseFollowUpSuggestions(event.content);
        if (suggestions) handlers.onFollowUpSuggestions?.(suggestions);
        return;
      }
      if (/^mcp_[0-9a-f]{40}$/.test(toolName)) {
        // Connector content belongs to owner presentation/history, never the
        // generic debug payload or model-authored app-action parser. Approval
        // references use the separate native interrupt/review contract.
        const payload = toolPayload(event.toolCallId, toolName);
        const result = parseRecord(event.content);
        const outcome = result?.status;
        const connectorId = result?.connectorId;
        const connectorName = typeof connectorId === "string" ? connectorNames.get(connectorId) : undefined;
        if (connectorName) payload.label = connectorName;
        // A blocked or failed connector call must not render as a completed step.
        payload.execution = outcome === "ok" || outcome === "review_required" ? "server" : "blocked";
        if (outcome === "review_required") {
          payload.status = "waiting";
          payload.tag = "Needs review";
        } else if (outcome === "ok" && result?.review === "read_only") {
          payload.tag = "Read";
        } else if (outcome === "ok" && result?.review === "no_credential") {
          // Ran unreviewed because no credential was used, not because it only
          // read: an unannotated tool on a public server may still change things.
          payload.tag = "Public";
        }
        payload.message = outcome === "ok"
          ? "Connector call finished."
          : outcome === "review_required"
            ? "Waiting for your review."
            : "Connector call needs attention.";
        payload.raw = { protocol: "ag-ui", toolName };
        emitToolResult(payload);
        return;
      }
      const workspaceConnectorTool =
        toolName === "discover_workspace_tools" ||
        toolName === "read_workspace_tool" ||
        toolName === "inspect_private_connectors" ||
        toolName === "manage_connector";
      if (toolName === "read_selected_drive_search_result") {
        const result = unwrapParkedActionResult(event.content);
        const payload = toolPayload(event.toolCallId, toolName);
        payload.execution = "server";
        payload.message = result?.status === "ok" ? "Drive file checked."
          : result?.status === "input_required" ? "Choose the file again."
            : "Drive file could not be checked.";
        payload.raw = { protocol: "ag-ui", toolName };
        emitToolResult(payload);
        return;
      }
      if (toolName === "probe_private_connector") {
        // Server-authored names and descriptions reach only the parsed card,
        // never the generic debug payload or the parked-directive parser.
        const experience = parseAgentToolResultExperience(toolName, event.content);
        const payload = toolPayload(event.toolCallId, toolName);
        payload.execution = "server";
        payload.message = experience?.type === "one.custom_connector_probe.v1" && experience.status !== "failed"
          ? "One checked that server." : "That server could not be checked.";
        payload.raw = { protocol: "ag-ui", toolName };
        emitToolResult(payload);
        if (experience) handlers.onStructuredExperience?.(experience, event.toolCallId);
        return;
      }
      // External-read receipts are display-only, even if an invalid result attempts to
      // smuggle a parked navigation/send directive alongside it.
      const isDirectMailRead = DIRECT_MAIL_READ_TOOLS.has(toolName);
      if (toolName === "ask_email_agent" || isDirectMailRead || toolName === "ask_documents_agent" || toolName === "inspect_selected_drive_files") {
        const experience = parseAgentToolResultExperience(toolName, event.content);
        const payload = toolPayload(event.toolCallId, toolName);
        payload.execution = "server";
        // The row reads the result's own receipt, so a brief card, a receipt card or no card all report the same read.
        const unwrapped = unwrapParkedActionResult(event.content);
        const receipt = asRecord(unwrapped?.structured);
        const isMail = toolName === "ask_email_agent" || isDirectMailRead;
        const own = receipt?.connector === (isMail ? "mail" : "drive") ? receipt : null;
        const statusForMessage = unwrapped?.status === "no_match" ? "no_match" : own?.status;
        payload.message = toolName === "inspect_selected_drive_files"
          ? parseRecord(event.content)?.status === "ok" ? "Drive status checked." : "Drive status could not be checked."
          : specialistReadMessage(toolName, statusForMessage, own?.metadata_only === true);
        payload.raw = { protocol: "ag-ui", toolName };
        emitToolResult(payload);
        if (experience && unwrapped?.status !== "no_match") {
          if (experience.type === "one.workspace_connector_setup.v1") {
            sawConnectorSetupCard = true;
          }
          handlers.onStructuredExperience?.(experience, event.toolCallId);
        }
        return;
      }
      if (workspaceConnectorTool) {
        const safeArgs = toolArgs.get(event.toolCallId) || {};
        const experience = parseAgentToolResultExperience(
          toolName,
          event.content,
          safeArgs,
        );
        const payload = toolPayload(event.toolCallId, toolName, safeArgs);
        payload.execution = "server";
        payload.message = experience?.type === "one.connector_read.v1"
          ? experience.status === "ok"
            ? experience.metadataOnly ? "Drive search finished." : "Drive read finished."
            : experience.status === "input_required" ? "Drive needs more detail." : "Drive could not complete that read."
          : toolName === "inspect_private_connectors"
          ? "One checked your connectors."
          : "Connector access checked.";
        payload.raw = {
          protocol: "ag-ui",
          toolName,
          ...(toolName === "inspect_private_connectors" ? {} : { provider: safeArgs.provider }),
        };
        emitToolResult(payload);
        if (experience) {
          if (experience.type === "one.workspace_connector_setup.v1") {
            sawConnectorSetupCard = true;
          }
          handlers.onStructuredExperience?.(experience, event.toolCallId);
        }
        return;
      }
      if (!toolName && !wireAdkTrace) {
        // An unmapped internal tool-result echo without a known tool name or
        // ADK trace should not emit a generic "Agent step" placeholder row.
        const parkedOnly = parseParkedAppActionDirective(event.content);
        if (!parkedOnly) {
          return;
        }
      }
      const payload = toolPayload(
        event.toolCallId,
        toolName,
        toolArgs.get(event.toolCallId) || {},
      );
      payload.raw.result = event.content;
      if (toolName === "get_my_location") {
        const parsedLocation = parseRecord(event.content);
        if (parsedLocation?.status === "needs_location_permission") {
          payload.message = "Location permission needed.";
        }
      }
      if (
        toolName === "files" ||
        toolName === "create_folder" ||
        toolName === "organize_file" ||
        toolName === "write_file" ||
        toolName === "optimize_personal_memory"
      ) {
        const parsedResult = parseRecord(event.content);
        const resultStatus = typeof parsedResult?.status === "string" ? parsedResult.status : "";
        if (resultStatus !== "error" && resultStatus !== "failed" && resultStatus !== "blocked") {
          invalidateFilesMutationCache(input.userId);
        }
      }
      emitToolResult(payload);
      const pendingIds = parsePendingConsentRequestIds(toolName, event.content);
      if (pendingIds.length > 0) {
        handlers.onPendingConsentRequests?.(pendingIds);
      }
      // A server-side run_app_action parks a directive for the browser. The
      // text transport surfaces the directive as a frontend tool event, where
      // the workspace stages it or routes it through the governed executor.
      const parked = parseParkedAppActionDirective(event.content);
      if (parked) {
        const dedupeKey = parkedDirectiveDedupeKey(parked.actionId, parked.slots);
        if (!emittedParkedDirectiveKeys.has(dedupeKey)) {
          emittedParkedDirectiveKeys.add(dedupeKey);
          const action = getKaiActionById(parked.actionId);
          const parkedLabel = action?.label || parked.actionId;
          const approval = directiveApproval(parked.actionId, {
            ...(parked.cleared ? { needsConfirmation: false } : {}),
            trustedActivationRequired: parked.trustedActivationRequired,
            alwaysAllowed: parked.alwaysAllowed,
          }, parked.slots, parked.needsConfirmation || action?.execution_policy === "confirm_required");
          const parkedRequiresConfirmation = approval.requiresConfirmation;
          const parkedTrustedActivationRequired =
            approval.trustedActivationRequired === true || parked.trustedActivationRequired ||
            action?.activation_policy === "trusted_activation_required";
          handlers.onToolWaiting?.({
            callId: `${event.toolCallId}:directive`,
            directiveId: event.toolCallId,
            conversationId: threadId,
            contextRevision: null,
            expiresAt: null,
            actionId: parked.actionId,
            label: parkedLabel,
            execution: "frontend",
            slots: parked.slots,
            // A parked directive that owes no confirmation runs at once in the
            // workspace, so the sentence may only promise a pause when one is owed.
            message: action
              ? describeDirectiveForOwner(parked.actionId, parkedLabel, parked.slots, {
                  requiresConfirmation:
                    parkedRequiresConfirmation || parkedTrustedActivationRequired,
                })
              : parked.message || "One is ready to continue.",
            ...approval,
            trustedActivationRequired: parkedTrustedActivationRequired,
            raw: {
              protocol: "ag-ui",
              toolName,
              args: {},
              parked: true,
              // The run does not pause for a parked directive; there is no
              // interrupt to resume. The workspace still needs a resume hook to
              // treat this like any other staged frontend action.
              resume: async () => undefined,
            },
          });
          if (parkedRequiresConfirmation || parkedTrustedActivationRequired) {
            stopAfterConfirmation();
          }
        }
      }
      const experience = parseAgentToolResultExperience(
        toolName,
        event.content,
        toolArgs.get(event.toolCallId),
      );
      if (experience) {
        if (experience.type === "one.workspace_connector_setup.v1") {
          sawConnectorSetupCard = true;
        }
        // Redelivery can assign a new transport message while retaining the
        // same invocation. One invocation owns one evolving card.
        const eventId = event.toolCallId.trim() ||
          (typeof event.messageId === "string" ? event.messageId.trim() : "") ||
          undefined;
        handlers.onStructuredExperience?.(experience, eventId);
      }
    },
    onActivitySnapshotEvent: ({ event }) => {
      const progress = parseDriveBatchProgressActivity(event.activityType, event.content);
      if (progress) {
        handlers.onDriveBatchProgress?.(progress, String(event.messageId || "").trim() || undefined);
      }
      const experience = parseAgentActivityExperience(
        event.activityType,
        event.content,
      );
      if (experience) {
        handlers.onStructuredExperience?.(experience, String(event.messageId || "").trim() || undefined);
      }
    },
    onActivityDeltaEvent: ({ event, activityMessage }) => {
      let content: unknown = activityMessage?.content;
      if (activityMessage && Array.isArray(event.patch)) {
        try {
          content = applyPatch(
            activityMessage.content ?? {},
            event.patch as Operation[],
            true,
            false,
          ).newDocument;
        } catch {
          // The AG-UI client will still apply the patch to its message store.
          // Do not emit a stale structured card when this delta is malformed.
          return;
        }
      }
      const progress = parseDriveBatchProgressActivity(
        activityMessage?.activityType || event.activityType,
        content,
      );
      if (progress) {
        handlers.onDriveBatchProgress?.(progress, String(event.messageId || "").trim() || undefined);
      }
      const experience = parseAgentActivityExperience(
        activityMessage?.activityType || event.activityType,
        content,
      );
      if (experience) {
        handlers.onStructuredExperience?.(experience, String(event.messageId || "").trim() || undefined);
      }
    },
    onStateDeltaEvent: ({ event }) => {
      const patches = Array.isArray(event.delta) ? event.delta : [];
      for (const patch of patches) {
        if (!patch || typeof patch !== "object") continue;
        const op = patch as { op?: string; path?: string; value?: unknown };
        if (
          (op.op === "add" || op.op === "replace") &&
          typeof op.path === "string" &&
          op.path.startsWith("/hussh:pending_directive:")
        ) {
          const val = op.value as Record<string, unknown> | null;
          if (op.path === "/hussh:pending_directive:connect.review_address") {
            const review = addressReview(val?.payload);
            if (review) handlers.onAddressReview?.(review);
            continue;
          }
          const cardAnswer = parseCardAnswer(val?.payload);
          if (cardAnswer) {
            handlers.onCardAnswer?.(cardAnswer);
            continue;
          }
          if (
            val &&
            typeof val === "object" &&
            typeof val.delegateAgentId === "string"
          ) {
            const directivePayload = (val.payload || {}) as Record<string, unknown>;
            if (directivePayload.kind === "email_memory_save" &&
                (val.delegateAgentId !== "agent_email" || !parseEmailMemorySaveDirective(directivePayload))) continue;
            if (directivePayload.type === "gmail.review_requested" &&
                (val.delegateAgentId !== "agent_email" || !parseGmailReviewDirective(directivePayload))) continue;
            const directiveEvent: SpecialistDirectiveEvent = {
              delegateAgentId: val.delegateAgentId,
              directive: {
                kind: val.kind === "prompt" ? "prompt" : "action",
                payload: directivePayload,
              },
              message: String(directivePayload.summary || val.message || ""),
              stateChanged: directivePayload.kind !== "email_memory_save" && directivePayload.type !== "gmail.review_requested",
            };
            handlers.onSpecialistDirective?.(directiveEvent);
            continue;
          }
          if (emittedStateDirectivePaths.has(op.path)) continue;
          const actionEvent = parseStateActionDirective(op.path, op.value, threadId);
          if (actionEvent) {
            emittedStateDirectivePaths.add(op.path);
            const dedupeKey = parkedDirectiveDedupeKey(
              actionEvent.actionId || "",
              actionEvent.slots || {},
            );
            if (emittedParkedDirectiveKeys.has(dedupeKey)) continue;
            emittedParkedDirectiveKeys.add(dedupeKey);
            handlers.onToolWaiting?.(actionEvent);
            if (
              actionEvent.requiresConfirmation ||
              actionEvent.trustedActivationRequired
            ) {
              stopAfterConfirmation();
            }
          }
        }
      }
    },
    onRunFinishedEvent: (params) => {
      if (runTerminal || streamLost || failure || intentionallyStoppedAtConfirmation || detached || input.signal?.aborted) return;
      runTerminal = true;
      if (params.outcome === "cancelled") {
        failure = new DOMException("Agent turn cancelled", "AbortError");
        finishTerminalRun();
        return;
      }
      if (receiptCalls.size || wikiCalls.size || plaidCalls.size) {
        // Native long-running calls are persisted before RUN_FINISHED. The
        // outer loop alone submits their value-free replies and resumes.
        finishTerminalRun();
        return;
      }
      if (params.outcome === "interrupt") {
        for (const interrupt of params.interrupts) {
          if (interrupt.toolCallId) interruptsByToolCall.set(interrupt.toolCallId, interrupt.id);
        }
        for (const [callId, review] of mcpReviews) {
          const interruptId = interruptsByToolCall.get(callId);
          if (!interruptId || publishedMcpReviews.has(callId)) continue;
          publishedMcpReviews.add(callId);
          let attempted = false;
          handlers.onMcpReview?.({
            reference: review.reference,
            activityIds: review.activityIds,
            conversationId: threadId,
            chatKey,
            isCurrent: mcpSessionCurrent,
            loadConfiguration: input.loadConnectorConfigurations ? async () => {
              const projection = await connectorProjection();
              const configuration = projection.mcpConfigurations?.find(item => item.connectorId === review.reference.connectorId);
              if (review.reference.connectorId.startsWith("custom_") && !configuration) {
                throw new Error("This connector was removed. Prepare a new request.");
              }
              return configuration;
            } : undefined,
            resume: async (approval, signal, resumeHandlers) => {
              if (attempted || signal?.aborted || !mcpSessionCurrent() || Date.parse(review.reference.expiresAt) <= serverNow()) {
                throw new Error("This connector review expired or was already used.");
              }
              if (approval && (
                (approval.directiveId !== review.reference.directiveId && approval.replacesDirectiveId !== review.reference.directiveId) ||
                approval.connectorId !== review.reference.connectorId ||
                approval.toolName !== review.reference.toolName ||
                approval.pendingHandle !== review.reference.pendingHandle ||
                !/^[A-Za-z0-9_-]{32,128}$/.test(approval.receipt)
              )) throw new Error("This confirmation does not match the connector review.");
              // A lost acknowledgement must not cause an automatic second mutation.
              attempted = true;
              if (resumeHandlers) {
                await streamAgentChatAttempt({ ...input, message: "", attachments: [], signal,
                  handlers: resumeHandlers,
                  resumeMcpReview: { interruptId, reference: review.reference, approval },
                }, activityAttempt);
                return;
              }
              const abortResume = () => { liveness.stop(); agent.abortRun(); };
              input.signal?.addEventListener("abort", abortResume, { once: true });
              signal?.addEventListener("abort", abortResume, { once: true });
              try {
                const agUiTurnPkm = await agUiTurnPkmPromise;
                await runUntilTerminal({
                  tools, context: [],
                  forwardedProps: {
                    ...await connectorProjection(),
                    timezone, turnLocation, ...agUiTurnPkm, communicationPreferences,
                    emailMemoryProjection: input.emailMemoryProjection,
                    ...(input.emailMemoryCommit ? { emailMemoryCommit: emailMemoryCommitPayload(input.emailMemoryCommit) } : {}),
                    personSelectionHandle: input.personSelectionHandle,
                    gmailInformationRequestWorkflowId: input.gmailInformationRequestWorkflowId,
                    ...(input.driveSearchSelection ? { driveSearchSelection: input.driveSearchSelection } : {}),
                    ...soleEmailDraft(input.pendingEmailDraft), emailDraftContract: 2, emailAgentContract: 1, calendarReviewContract: 1, emailReadReceiptContract: 2,
                    screenContext: input.screenContext,
                    ...(approval ? { mcpApproval: {
                      directiveId: approval.directiveId, connectorId: approval.connectorId,
                      toolName: approval.toolName, pendingHandle: approval.pendingHandle,
                      receipt: approval.receipt,
                    } } : {}),
                  },
                  resume: [{ interruptId, status: "resolved", payload: { confirmed: approval !== null } }],
                }, signal);
                if (signal?.aborted || !mcpSessionCurrent()) throw new Error("The connector session changed.");
                if (failure) throw failure;
              } finally {
                input.signal?.removeEventListener("abort", abortResume);
                signal?.removeEventListener("abort", abortResume);
              }
            },
          });
        }
        interrupted = true;
        handlers.onInterrupt?.({ conversationId: threadId });
        // The visible confirmation card owns the next step. The resumable
        // `agent` and subscriber stay alive through the directive's resume
        // closure, but the initial turn must settle so the workspace stops
        // showing an indefinite thinking state.
        finishTerminalRun();
        return;
      }
      activityAttempt?.settled("returned");
      handlers.onComplete?.({ conversationId: threadId, confirmed: true });
      finishTerminalRun();
    },
    onRunErrorEvent: ({ event }) => {
      if (runTerminal || streamLost || failure || detached) return;
      if (
        suppressTransientPodBusy &&
        !attemptProducedOutput &&
        event.code === "POD_CHAT_BUSY"
      ) {
        runTerminal = true;
        transientPodBusy = true;
        return;
      }
      runTerminal = true;
      if (intentionallyStoppedAtConfirmation) {
        finishTerminalRun();
        return;
      }
      const refusal = chatKeyRefusalCode(event.code || "");
      activityAttempt?.settled("failed");
      const strain = classifyBackendStrain({ code: event.code });
      if (strain) handlers.onStreamHealth?.({ kind: "backend_strain", strain });
      failure = refusal
        ? routeChatKeyRefusal(refusal, mcpVaultEpoch)
        : new Error(formatAgentChatErrorMessage(event.message || "", event.code || undefined));
      handlers.onError?.(failure.message);
      finishTerminalRun();
    },
    onRunFailed: ({ error }) => {
      // Our own abort of a detached stream is not a failure of the turn, which
      // is still running server-side. A stream this client already gave up on
      // was reported once; its abort must not replace that with a second error.
      if (runTerminal || failure || intentionallyStoppedAtConfirmation || detached || streamLost || input.signal?.aborted) {
        finishTerminalRun();
        return;
      }
      if (
        suppressTransientPodBusy &&
        !attemptProducedOutput &&
        isPodChatBusySignal(error)
      ) {
        transientPodBusy = true;
        return;
      }
      const refusal = chatKeyRefusalCode((error as Error & { payload?: unknown }).payload)
        ?? chatKeyRefusalCode(error.message || "");
      // @ag-ui/client puts a refused request's HTTP status on the error.
      const httpStatus = (error as Error & { status?: unknown }).status;
      const strain = classifyBackendStrain({ httpStatus: typeof httpStatus === "number" ? httpStatus : null });
      if (strain && !refusal) handlers.onStreamHealth?.({ kind: "backend_strain", strain });
      if (refusal) {
        failure = routeChatKeyRefusal(
          refusal,
          mcpVaultEpoch,
          !runStarted && (error as Error & { status?: number }).status === 403,
        );
      } else if (error instanceof OwnerPodEnrollmentError) {
        failure = new ChatEnrollmentRefusal(error);
      } else {
        const nextFailure = new Error(agentRunFailureMessage(error));
        if (typeof httpStatus === "number") {
          Object.assign(nextFailure, { status: httpStatus });
        }
        failure = nextFailure;
      }
      handlers.onError?.(failure.message);
      finishTerminalRun();
    },
  };
  const abort = () => {
    // Detaching keeps the server turn. A queue-owned Stop already sent the
    // cancellation. Repeating it could stop a later turn in the same thread.
    if (input.signal?.reason === AGENT_TURN_DETACH_REASON) detached = true;
    else if (
      input.signal?.reason !== AGENT_TURN_STOP_SENT_REASON &&
      input.signal?.reason !== AGENT_TURN_FINALIZE_WATCHDOG_REASON
    ) {
      // Before RUN_STARTED (or any server event), the server may not have
      // registered a run yet. Abort the in-flight fetch locally and send a
      // best-effort idempotent cancel without surfacing a false stop error.
      const hasServerRun = runStarted || serverEvents > 0;
      void stopOnServer({ bestEffort: !hasServerRun });
    }
    liveness.stop();
    agent.abortRun();
    finishTerminalRun();
  };
  input.signal?.addEventListener("abort", abort, { once: true });
  const unregisterAttached = registerAttachedAgentTurn({
    ownerId: input.userId,
    conversationId: threadId,
    detach: () => {
      detached = true;
      liveness.stop();
      agent.abortRun();
      finishTerminalRun();
    },
  });
  const unsubscribeReceiptReset = subscribeDurableOwnerReset(owner => { if (owner === input.userId) receiptReset = true; });
  try {
    const [connectors, { nwsReport, plaidPosture, investorPersona, savedStockVerdicts }] =
      await Promise.all([
        initialConnectorProjection,
        financialProjection,
      ]);
    const effectiveScreenContext =
      investorPersona || (savedStockVerdicts && Object.keys(savedStockVerdicts).length > 0)
        ? {
            ...(input.screenContext || {}),
            ...(investorPersona ? { investor_persona: investorPersona } : {}),
            ...(savedStockVerdicts && Object.keys(savedStockVerdicts).length > 0
              ? { saved_stock_verdicts: savedStockVerdicts }
              : {}),
          }
        : input.screenContext;
    const agUiTurnPkm = await agUiTurnPkmPromise;
    assertTurnSessionCurrent();
    await runUntilTerminal({
      tools,
      context: [],
      forwardedProps: {
        ...connectors,
        ...(nwsReport ? { nwsReport } : {}),
        ...(plaidEligible ? { plaidClientReady: true } : {}),
        ...(plaidPosture ? { plaidPosture } : {}),
        timezone,
        turnLocation,
        ...agUiTurnPkm,
        emailMemoryProjection: input.emailMemoryProjection,
        ...(input.emailMemoryCommit ? { emailMemoryCommit: emailMemoryCommitPayload(input.emailMemoryCommit) } : {}),
        communicationPreferences,
        personSelectionHandle: input.personSelectionHandle,
        gmailInformationRequestWorkflowId: input.gmailInformationRequestWorkflowId,
        ...(input.driveSearchSelection ? { driveSearchSelection: input.driveSearchSelection } : {}),
        ...soleEmailDraft(input.pendingEmailDraft),
        // The mail draft envelope version this client reads. The server reads it per request, so resumed runs send it too.
        emailDraftContract: 2, emailAgentContract: 1, calendarReviewContract: 1, emailReadReceiptContract: 2,
        ...(portfolioContextEnabled ? {
          portfolioContextContract: PORTFOLIO_CONTEXT_CONTRACT,
          portfolioContextExpanded: true,
          portfolioSwitchContract: PORTFOLIO_SWITCH_CONTRACT,
        } : {}),
        ...(sharedWikiSession ? { wikiClientReady: true } : {}),
        ...(turnWiki.wikiHotDigest ? { wikiHotDigest: turnWiki.wikiHotDigest } : {}),
        ...(accountContextEnabled ? { accountContextContract: ACCOUNT_CONTEXT_CONTRACT } : {}),
        screenContext: effectiveScreenContext,
        ...(input.consentContinuation ? { consentContinuation: input.consentContinuation } : {}),
        ...(input.connectorContinuation ? { connectorContinuation: input.connectorContinuation } : {}),
        ...(input.financeShare ? { financeShare: input.financeShare } : {}),
        ...(input.feedAttention ? { feedAttention: { itemId: input.feedAttention.itemId } } : {}),
        ...(input.resumeMcpReview?.approval ? { mcpApproval: {
          directiveId: input.resumeMcpReview.approval.directiveId,
          connectorId: input.resumeMcpReview.approval.connectorId,
          toolName: input.resumeMcpReview.approval.toolName,
          pendingHandle: input.resumeMcpReview.approval.pendingHandle,
          receipt: input.resumeMcpReview.approval.receipt,
        } } : {}),
        ...(input.specialistFocus ? { specialistFocus: input.specialistFocus } : {}),
        ...(input.mainChat ? { mainChat: true } : {}),
        // Only the native app asks the server for a "One replied" push when it
        // stops reading; a web tab's closed stream must not wake a phone.
        notifyOnDetach: Capacitor.isNativePlatform(),
      },
      ...(recovered ? { resume: [{ interruptId: recovered.interruptId,
        status: "resolved" as const, payload: { confirmed: recovered.approval !== null } }] } : {}),
    });
    if (receiptCalls.size && !failure && !detached && !input.signal?.aborted) {
      const receiptToolResults = await settleReceiptCalls(receiptCalls.values(), input.signal, () => handlers.onStreamHealth?.({ kind: "activity" }));
      receiptCalls.clear();
      const accountRead = receiptToolResults.some(item => item.toolName === ACCOUNT_CONTEXT_TOOL);
      const portfolioRead = receiptToolResults.some(item => item.toolName === PORTFOLIO_CONTEXT_TOOL);
      const privateReadLabel = accountRead ? "Account read" : portfolioRead ? "Portfolio read" : "Receipt analysis";
      if (mcpReviews.size) throw new Error(`${privateReadLabel} must complete in its own authorized turn. Ask again.`);
      if (!receiptSessionCurrent()) throw new Error(`${privateReadLabel} authority changed. Unlock and ask again.`);
      for (const item of receiptToolResults) {
        const donePayload = toolPayload(item.toolCallId, item.toolName);
        donePayload.raw = { protocol: "ag-ui", toolName: item.toolName };
        donePayload.message =
          item.toolName === ACCOUNT_CONTEXT_TOOL
            ? "Private account read finished."
            : item.toolName === PORTFOLIO_CONTEXT_TOOL
              ? "Private portfolio read finished."
              : "Receipt function finished for this turn.";
        handlers.onToolResult?.(donePayload);
      }
      // Only the receipt replies: replaying run A's question made the bridge start a second run beside the receipt call.
      agent.setMessages(receiptToolResults.map(item => ({ id: crypto.randomUUID(), role: "tool" as const, toolCallId: item.toolCallId,
        content: JSON.stringify({ schema: "receipt_result.v1", operation: item.toolName, ephemeral_result: true }) })));
      await runUntilTerminal({ tools, context: [], forwardedProps: {
        timezone, screenContext: input.screenContext, communicationPreferences, receiptToolResults, emailDraftContract: 2, emailAgentContract: 1, calendarReviewContract: 1, emailReadReceiptContract: 2,
        ...(portfolioRead ? { portfolioContextContract: PORTFOLIO_CONTEXT_CONTRACT, portfolioContextExpanded: true } : {}),
        ...(accountRead ? { accountContextContract: ACCOUNT_CONTEXT_CONTRACT } : {}),
      } });
      if (!receiptSessionCurrent()) throw new Error(`${privateReadLabel} authority changed. Ask again.`);
    }
    for (
      let wikiRound = 0;
      wikiRound < 3 && wikiCalls.size && !failure && !detached && !input.signal?.aborted;
      wikiRound += 1
    ) {
      const wikiToolResults = await Promise.all(wikiCalls.values());
      wikiCalls.clear();
      if (mcpReviews.size) {
        throw new Error(
          "Personal wiki recall must complete in its own authorized turn. Ask again.",
        );
      }
      if (!receiptSessionCurrent()) {
        throw new Error("Vault authority changed. Unlock and ask again.");
      }
      for (const item of wikiToolResults) {
        const donePayload = toolPayload(item.toolCallId, item.toolName);
        donePayload.raw = { protocol: "ag-ui", toolName: item.toolName };
        donePayload.message = "Personal note checked for this turn.";
        handlers.onToolResult?.(donePayload);
      }
      agent.setMessages(
        wikiToolResults.map((item) => ({
          id: crypto.randomUUID(),
          role: "tool" as const,
          toolCallId: item.toolCallId,
          content: JSON.stringify({
            schema: "wiki_result.v1",
            operation: item.toolName,
            ephemeral_result: true,
          }),
        })),
      );
      await runUntilTerminal({
        tools,
        context: [],
        forwardedProps: {
          timezone,
          screenContext: effectiveScreenContext,
          communicationPreferences,
          ...(sharedWikiSession ? { wikiClientReady: true } : {}),
          ...(turnWiki.wikiHotDigest ? { wikiHotDigest: turnWiki.wikiHotDigest } : {}),
          ...(plaidEligible ? { plaidClientReady: true } : {}),
          ...(plaidPosture ? { plaidPosture } : {}),
          wikiToolResults,
          emailDraftContract: 2,
          emailAgentContract: 1,
          calendarReviewContract: 1,
          emailReadReceiptContract: 2,
        },
      });
      if (!receiptSessionCurrent()) {
        throw new Error("Vault authority changed. Unlock and ask again.");
      }
    }
    for (
      let plaidRound = 0;
      plaidRound < 3 && plaidCalls.size && !failure && !detached && !input.signal?.aborted;
      plaidRound += 1
    ) {
      const plaidToolResults = await Promise.all(plaidCalls.values());
      plaidCalls.clear();
      if (mcpReviews.size) {
        throw new Error(
          "Plaid connector sync must complete in its own authorized turn. Ask again.",
        );
      }
      if (!receiptSessionCurrent()) {
        throw new Error("Vault authority changed. Unlock and ask again.");
      }
      for (const item of plaidToolResults) {
        const donePayload = toolPayload(item.toolCallId, item.toolName);
        donePayload.raw = { protocol: "ag-ui", toolName: item.toolName };
        donePayload.message =
          item.toolName === "sync_plaid_connector"
            ? item.result.status === "connect_required"
              ? "Plaid Link is ready."
              : "Live Plaid balances synced."
            : "Connected financial accounts checked.";
        handlers.onToolResult?.(donePayload);
        if (
          !sawConnectorSetupCard &&
          (item.toolName === "sync_plaid_connector" || item.result.status === "connect_required")
        ) {
          sawConnectorSetupCard = true;
          handlers.onStructuredExperience?.(
            {
              type: "one.workspace_connector_setup.v1",
              provider: "plaid",
              status:
                item.result.status === "connect_required"
                  ? "connect_required"
                  : "manage_available",
            },
            item.toolCallId,
          );
        }
      }
      agent.setMessages(
        plaidToolResults.map((item) => ({
          id: crypto.randomUUID(),
          role: "tool" as const,
          toolCallId: item.toolCallId,
          content: JSON.stringify({
            schema: "plaid_result.v1",
            operation: item.toolName,
            ephemeral_result: true,
          }),
        })),
      );
      await runUntilTerminal({
        tools,
        context: [],
        forwardedProps: {
          timezone,
          screenContext: effectiveScreenContext,
          communicationPreferences,
          ...(sharedWikiSession ? { wikiClientReady: true } : {}),
          ...(turnWiki.wikiHotDigest ? { wikiHotDigest: turnWiki.wikiHotDigest } : {}),
          ...(plaidEligible ? { plaidClientReady: true } : {}),
          ...(plaidPosture ? { plaidPosture } : {}),
          plaidToolResults,
          emailDraftContract: 2,
          emailAgentContract: 1,
          calendarReviewContract: 1,
          emailReadReceiptContract: 2,
        },
      });
      if (!receiptSessionCurrent()) {
        throw new Error("Vault authority changed. Ask again.");
      }
    }
    await terminalRun;
  } catch (error) {
    // AG-UI reports a failed request to the subscriber, then rejects with the
    // raw "HTTP 403: {...}" error. The typed, owner-safe failure wins (thrown
    // below). Aborting our own read of a detached turn may also reject the run;
    // the turn itself is still running server-side and is reported as detached.
    if (!failure && !detached) {
      if (error instanceof OwnerPodEnrollmentError) throw new ChatEnrollmentRefusal(error);
      throw error;
    }
  } finally {
    unsubscribeReceiptReset();
    if (receiptPrivate) agent.setMessages([]);
    input.signal?.removeEventListener("abort", abort);
    unregisterAttached();
    await stopRequest;
  }
  const leftTurn = detached && !serverTerminal && !intentionallyStoppedAtConfirmation;
  // Watch only a turn the server had started (more than RUN_STARTED seen); a
  // detach before that has nothing to reattach to.
  if (leftTurn && serverEvents > 1) {
    watchDetachedAgentTurn({ ownerId: input.userId, conversationId: threadId, startedAtMs });
  }
  if (failure && !leftTurn) throw failure;
  return { conversationId: threadId, model: null, text, interrupted, detached: leftTurn };
}

/** The pre-unlock answer for a private agent, given on this device. */
export const PRIVATE_AGENT_INTRO_REPLY =
  "Unlock your private agent to continue. Until then, what you type stays on this device.";

/**
 * Pre-vault informational/navigation-only agent turn.
 *
 * Calls the lower-privilege backend tier that never touches PKM/vault data and
 * is not persisted. Used by the single agent bar before the vault is unlocked,
 * including anonymous onboarding visitors. A person whose private agent runs in
 * their own cloud is answered on this device instead: their words never go to the hub.
 */
export async function streamAgentIntro(input: {
  message: string;
  confirmedNativeGuest?: boolean;
  screenContext?: Record<string, unknown> | null;
  signal?: AbortSignal;
  handlers?: AgentChatStreamHandlers;
}): Promise<{ conversationId: string | null; model: string | null; text: string }> {
  const threadId = crypto.randomUUID();
  const handlers = input.handlers ?? {};
  const authEpisode = snapshotAuthSessionGeneration();
  const principal = snapshotValidatedAuthSessionPrincipal();
  const current = () => Boolean(authEpisode && isValidatedAuthSessionOwnerCurrent(authEpisode)
    && (!principal || isFirebaseSessionOwnerCurrent(principal))
    && !input.signal?.aborted);
  const access = await import("./pod-app-access");
  if (!current() || !(await access.introMayReachHub(
    () => ApiService.getPersonalAgentStatusForRouting({ fresh: true, signal: input.signal }),
    input.confirmedNativeGuest,
  )) || !current()) {
    handlers.onToken?.(PRIVATE_AGENT_INTRO_REPLY);
    handlers.onComplete?.({ conversationId: threadId });
    return { conversationId: null, model: null, text: PRIVATE_AGENT_INTRO_REPLY };
  }
  let text = "";
  let textSettled = false;
  let failure: Error | null = null;
  let runTerminal = false;
  let streamLost = false;
  const completeSettledIntroEof = () => {
    if (runTerminal || streamLost || failure || input.signal?.aborted) return;
    runTerminal = true;
    handlers.onComplete?.({ conversationId: threadId });
  };
  // Same guarantee as a vault turn: a stream that stops without the server
  // ending the run fails the turn instead of leaving it waiting.
  const loseStream = () => {
    if (runTerminal || streamLost || failure || input.signal?.aborted) return;
    streamLost = true;
    failure = new Error(AGENT_CHAT_STREAM_LOST_ERROR);
    handlers.onError?.(failure.message);
  };
  const onLostTransport = () => {
    if (runTerminal || streamLost || failure || input.signal?.aborted) return;
    loseStream();
    agent.abortRun();
  };
  const onCleanEofIntroTransport = () => {
    if (runTerminal || streamLost || failure || input.signal?.aborted) return;
    if (textSettled && text.trim().length > 0) {
      completeSettledIntroEof();
      agent.abortRun();
      return;
    }
    loseStream();
    agent.abortRun();
  };
  const liveness = createAgentStreamLiveness(
    (init) => nativeStreamFetch("/api/one/agent-chat", { ...init, isEffectCurrent: current }),
    onLostTransport,
    () => undefined,
    onCleanEofIntroTransport,
  );
  const agent = new HttpAgent({
    url: "/api/one/agent-chat",
    threadId,
    initialMessages: [{ id: crypto.randomUUID(), role: "user", content: input.message }],
    fetch: (_url, init) => liveness.fetch(init),
  }).use(publicAgentOutput());
  const subscriber: AgentSubscriber = {
    ...publicOutputSubscriber,
    onRunStartedEvent: () => handlers.onStart?.({ conversationId: threadId }),
    onMessagesSnapshotEvent: (snapshot) => {
      const { event } = snapshot;
      const serverMessageId = lastAssistantMessageId(event.messages);
      if (serverMessageId) handlers.onServerMessageId?.(serverMessageId);
      return publicOutputSubscriber.onMessagesSnapshotEvent?.(snapshot);
    },
    onTextMessageEndEvent: () => {
      if (text.trim().length > 0) textSettled = true;
      if (!input.signal?.aborted) handlers.onTextEnd?.();
    },
    onTextMessageContentEvent: ({ event }) => {
      if (input.signal?.aborted) return;
      if (event.delta.length > 0) textSettled = false;
      text += event.delta;
      handlers.onToken?.(event.delta);
    },
    onRunFinishedEvent: (params) => {
      if (runTerminal || streamLost || failure || input.signal?.aborted) return;
      runTerminal = true;
      if (params.outcome === "cancelled") {
        failure = new DOMException("Agent turn cancelled", "AbortError");
        return;
      }
      handlers.onComplete?.({ conversationId: threadId });
    },
    onRunErrorEvent: ({ event }) => {
      if (runTerminal || streamLost || failure || input.signal?.aborted) return;
      runTerminal = true;
      failure = new Error(formatAgentChatErrorMessage(event.message || "", event.code || undefined));
      handlers.onError?.(failure.message);
    },
    onRunFailed: ({ error }) => {
      if (runTerminal || streamLost || failure || input.signal?.aborted) return;
      failure = new Error(agentRunFailureMessage(error));
      handlers.onError?.(failure.message);
    },
  };
  const abort = () => { liveness.stop(); agent.abortRun(); };
  if (input.signal?.aborted) throw new DOMException("Agent turn cancelled", "AbortError");
  input.signal?.addEventListener("abort", abort, { once: true });
  liveness.start();
  try {
    await agent.runAgent({
      tools: [],
      context: [],
      forwardedProps: { screenContext: input.screenContext, timezone: browserTimeZone(), emailAgentContract: 1, calendarReviewContract: 1 },
    }, subscriber);
  } finally {
    liveness.stop();
    input.signal?.removeEventListener("abort", abort);
  }
  if (input.signal?.aborted) throw new DOMException("Agent turn cancelled", "AbortError");
  if (!runTerminal) {
    if (textSettled && text.trim().length > 0) completeSettledIntroEof();
    else loseStream();
  }
  if (failure) throw failure;
  return { conversationId: threadId, model: null, text };
}

/**
 * The live-turn queue's transport. Owner-bound by the vault-owner token; no chat
 * key, because nothing sealed is read. The text is sent once, to the running
 * turn, and is never written to storage or logged on this device.
 */
export function createQueuedInputPorts(getVaultOwnerToken: () => string | null, isCurrent?: () => boolean): QueuedInputPorts {
  return queuedInputPorts(getVaultOwnerToken, readError, isCurrent);
}

export class AgentChatSearchUnavailableError extends Error {
  constructor() { super("Message search is not available on this agent yet."); }
}

export type AgentChatSearchResult = {
  conversation: AgentChatConversation;
  messageId: string | null;
  excerpt: string;
  createdAt: number | string | null;
};
export type AgentChatSearchPage = {
  results: AgentChatSearchResult[]; nextCursor: string | null; incomplete: boolean;
};

export async function searchAgentChatHistory(input: {
  query: string; cursor?: string; vaultOwnerToken: string; vaultKey: string; signal?: AbortSignal;
}): Promise<AgentChatSearchPage> {
  const owner = snapshotValidatedAuthSessionOwner();
  const epoch = snapshotVaultSessionEpoch();
  const current = () => !!owner && isValidatedAuthSessionOwnerCurrent(owner) && isVaultSessionEpochCurrent(epoch);
  input.signal?.throwIfAborted();
  if (!current()) throw new Error("Chat search session changed");
  const response = await sendWithChatKey(async () => {
    const result = await ApiService.searchAgentChatHistory(input);
    input.signal?.throwIfAborted();
    if (!current()) throw new Error("Chat search session changed");
    return result;
  });
  input.signal?.throwIfAborted();
  if (!current()) throw new Error("Chat search session changed");
  if (response.status === 404 || response.status === 405) throw new AgentChatSearchUnavailableError();
  if (!response.ok) throw new Error("Chat search is unavailable. Please try again.");
  const page = await response.json() as AgentChatSearchPage;
  input.signal?.throwIfAborted();
  if (!current()) throw new Error("Chat search session changed");
  if (!Array.isArray(page.results) || page.results.length > 20 ||
      !(page.nextCursor === null || typeof page.nextCursor === "string" && page.nextCursor.length <= 1024) ||
      typeof page.incomplete !== "boolean" || page.results.some(row =>
        !row?.conversation || typeof row.conversation.id !== "string" ||
        !(row.messageId === null || typeof row.messageId === "string") ||
        typeof row.excerpt !== "string" || row.excerpt.length > 222)) {
    throw new Error("Chat search response is unavailable. Please try again.");
  }
  return page;
}

export type AgentChatConversationCountMeta = {
  totalCount: number;
  focusedCount: number;
};

export type AgentChatConversationList = AgentChatConversation[] & {
  _countMeta?: AgentChatConversationCountMeta;
};

/** Only the two read-only history GETs may wait for the initial Pod hydration.
 * Keep one authority snapshot across all attempts and the final JSON decode. */
async function readChatHistoryPage(
  input: { userId?: string; signal?: AbortSignal },
  send: () => Promise<Response>,
): Promise<unknown> {
  const owner = snapshotAuthSessionGeneration();
  const epoch = snapshotVaultSessionEpoch();
  const { signal } = input;
  const checkSession = (checkVault = true) => {
    signal?.throwIfAborted();
    if ((owner && !isValidatedAuthSessionOwnerCurrent(owner)) ||
        (owner?.userId && input.userId && owner.userId !== input.userId) ||
        (checkVault && !isVaultSessionEpochCurrent(epoch))) {
      throw new DOMException("Chat history session changed", "AbortError");
    }
  };
  const response = await sendWhileAgentWakes(async () => {
    checkSession();
    const result = await sendWithChatKey(async () => {
      const request = send();
      const reply = await (signal ? whileNotAborted(request, signal) : request);
      // Allow the chat-key handler to classify late refusals as stale.
      checkSession(reply.ok);
      return reply;
    }).catch((error: unknown) => {
      if (error instanceof OwnerPodEnrollmentError) {
        checkSession();
        throw new ChatEnrollmentRefusal(error);
      }
      throw error;
    });
    checkSession();
    if (result.ok) return result;
    // A sleeping Pod also advertises "waking". A background GET cannot
    // start it. Never poll a sleeping Pod or retry ordinary JSON refusals.
    if (owner?.userId && (result.status === 409 || result.status === 503)) {
      const state = result.headers.get("x-hussh-pod-state")?.trim().toLowerCase();
      const payload = asRecord(await result.clone().json().catch(() => null));
      checkSession();
      const code = refusalCode(asRecord(payload?.detail), payload ? readString(payload, "code") : "");
      if (state !== "unavailable" && state !== "error" &&
          ((result.status === 409 && code === "POD_NOT_READY") ||
           (result.status === 503 && (code === "SANDBOX_WAKING" || (!code && state === "waking"))))) {
        void result.body?.cancel().catch(() => undefined);
        throw new PodNotReachedError();
      }
    }
    throw Object.assign(new Error(await readError(result)), { status: result.status });
  }, {
    signal,
    isOwnerAgent: async () => Boolean(owner?.userId),
    onWaking: () => undefined,
  });
  checkSession();
  const payload = await response.json();
  checkSession();
  return payload;
}

export async function listAgentChatConversations(input: {
  userId: string;
  vaultOwnerToken: string;
  vaultKey: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<AgentChatConversationList> {
  const payload = await readChatHistoryPage(input, () => ApiService.listAgentChatConversations(input)) as {
    conversations?: AgentChatConversation[];
    total_count?: number;
    focused_count?: number;
  };
  const rows: AgentChatConversationList = Array.isArray(payload.conversations)
    ? payload.conversations
    : [];
  if (
    typeof payload.focused_count === "number" &&
    Number.isFinite(payload.focused_count)
  ) {
    rows._countMeta = {
      totalCount:
        typeof payload.total_count === "number" && Number.isFinite(payload.total_count)
          ? payload.total_count
          : Math.max(rows.length, payload.focused_count),
      focusedCount: Math.max(0, Math.trunc(payload.focused_count)),
    };
  }
  return rows;
}

export type AgentChatHistoryPageMeta = {
  hasMore: boolean;
  oldestCursor: string | null;
};

export type AgentChatHistoryList = AgentChatMessage[] & {
  _pageMeta?: AgentChatHistoryPageMeta;
  /** Cards the owner already finished with, from the encrypted chat. */
  _answeredCards?: string[];
};

export async function getAgentChatHistory(input: {
  conversationId: string;
  vaultOwnerToken: string;
  vaultKey: string;
  limit?: number;
  before?: string;
  signal?: AbortSignal;
}): Promise<AgentChatHistoryList> {
  const payload = await readChatHistoryPage(input, () => ApiService.getAgentChatHistory(input)) as {
    conversation_id?: unknown;
    messages?: Array<Omit<AgentChatMessage, "metadata"> & {
      metadata?: {
        calendarReplyLookup?: unknown;
        kind?: string;
        display?: string;
        locationChatProposal?: unknown;
        locationChatProposals?: unknown[];
        actionCards?: unknown;
        fileOffered?: unknown;
        nextActions?: unknown;
        moreActions?: unknown;
        locationConversationText?: boolean;
        locationReplyFor?: string;
        locationSettlement?: unknown;
        queuedInput?: "joined";
        hiddenContinuation?: boolean;
        compactActivityReceipts?: unknown;
        structuredExperience?: {
          activityType?: string;
          content?: unknown;
        } | null;
        structuredExperienceId?: string | null;
        structuredExperiences?: Array<{ id: string; activityType: string; content: unknown }>;
        specialist_read?: unknown;
        turnActivity?: { activityType?: string; content?: unknown } | null;
        attachments?: unknown;
        consentBundleId?: unknown;
        consentAccessEnded?: unknown;
        consentAccess?: unknown;
      } | null;
    }>;
    has_more?: boolean;
    oldest_cursor?: string | null;
    /** Shared requests whose access has ended: {bundle_id: "revoked" | "expired"}. */
    consentAccessEnded?: unknown;
    answeredCards?: unknown;
  };
  // A pending turn may have no messages. Verify the envelope even then, and
  // reject a mixed page before filtering roles or caching any of its rows.
  if (
    !input.conversationId ||
    payload?.conversation_id !== input.conversationId ||
    !Array.isArray(payload.messages) ||
    payload.messages.some((message) =>
      message?.conversation_id !== input.conversationId ||
      typeof message.id !== "string" || !message.id.trim() ||
      typeof message.role !== "string" ||
      typeof message.content !== "string"
    )
  ) {
    throw new Error("Invalid chat history response.");
  }
  const limitUsed = input.limit ?? 50;
  const inferredHasMore =
    typeof payload.has_more === "boolean"
      ? payload.has_more
      : payload.messages.length >= limitUsed;
  const inferredCursor =
    typeof payload.oldest_cursor === "string" && payload.oldest_cursor.trim()
      ? payload.oldest_cursor.trim()
      : inferredHasMore && payload.messages[0]?.id
        ? String(payload.messages[0].id)
        : null;
  const pageMeta: AgentChatHistoryPageMeta = {
    hasMore: Boolean(inferredHasMore && inferredCursor),
    oldestCursor: inferredCursor,
  };
  const endedByBundle = payload.consentAccessEnded && typeof payload.consentAccessEnded === "object"
    && !Array.isArray(payload.consentAccessEnded)
    ? payload.consentAccessEnded as Record<string, unknown>
    : {};
  const mapped: AgentChatHistoryList = payload.messages
    .filter((message) => ["user", "assistant", "system", "tool"].includes(message.role))
    .map((message) => {
      const rawLocationProposals =
        message.role === "assistant" && Array.isArray(message.metadata?.locationChatProposals)
          ? message.metadata.locationChatProposals
              .map((entry) => parseMainLocationProposal(entry))
              .filter((entry): entry is MainLocationProposal => entry !== null)
          : [];
      const locationChatProposal =
        rawLocationProposals[0] ??
        (message.role === "assistant"
          ? parseMainLocationProposal(message.metadata?.locationChatProposal)
          : null);
      const locationChatProposals =
        rawLocationProposals.length > 0
          ? rawLocationProposals
          : locationChatProposal
            ? [locationChatProposal]
            : [];
      const attachments = message.role === "user"
        ? parseStoredTextAttachments(message.metadata?.attachments)
        : [];
      const actionCards = message.role === "assistant" ? readActionCards(message.metadata?.actionCards) : [];
      const nextActions = message.role === "assistant" ? readNextActions(message.metadata?.nextActions, message.metadata?.moreActions) : null;
      const consentAccess = message.role === "assistant"
        ? parseConsentAccess(message.metadata?.consentAccess, endedByBundle)
        : undefined;
      return {
        id: message.id,
        conversation_id: message.conversation_id,
        role: message.role,
        status: message.status,
        content: message.content,
        model: message.model,
        created_at: message.created_at,
        completed_at: message.completed_at,
        metadata: message.metadata
          ? {
              ...(message.role === "assistant" && compactActivityReceipts(message.metadata.compactActivityReceipts).length
                ? { compactActivityReceipts: compactActivityReceipts(message.metadata.compactActivityReceipts) } : {}),
              kind: message.metadata.kind,
              display: message.metadata.display,
              ...(locationChatProposal ? { locationChatProposal } : {}),
              ...(locationChatProposals.length > 1 ? { locationChatProposals } : {}),
              ...(actionCards.length ? { actionCards } : {}),
              ...(message.role === "assistant" && message.metadata.fileOffered === true
                ? { fileOffered: true as const } : {}),
              ...(nextActions ? { nextActions } : {}),
              ...(message.metadata.locationConversationText === true
                ? { locationConversationText: true } : {}),
              ...(typeof message.metadata.locationReplyFor === "string" && message.metadata.locationReplyFor
                ? { locationReplyFor: message.metadata.locationReplyFor } : {}),
              ...(message.metadata.locationSettlement &&
              typeof message.metadata.locationSettlement === "object" &&
              typeof (message.metadata.locationSettlement as { status?: unknown }).status === "string" &&
              (message.metadata.locationSettlement as { status: string }).status.trim()
                ? {
                    locationSettlement: {
                      ...(typeof (message.metadata.locationSettlement as { title?: unknown }).title === "string" &&
                      (message.metadata.locationSettlement as { title: string }).title.trim()
                        ? { title: (message.metadata.locationSettlement as { title: string }).title.trim() }
                        : {}),
                      status: (message.metadata.locationSettlement as { status: string }).status.trim(),
                    },
                  }
                : {}),
              ...(message.metadata.queuedInput === "joined"
                ? { queuedInput: "joined" as const } : {}),
              ...(message.metadata.hiddenContinuation === true
                ? { hiddenContinuation: true } : {}),
              structuredExperience: message.metadata.structuredExperience,
              structuredExperienceId: message.metadata.structuredExperienceId,
              structuredExperiences: message.metadata.structuredExperiences,
              ...(message.role === "assistant" && message.metadata.turnActivity
                ? { turnActivity: message.metadata.turnActivity } : {}),
              ...(attachments.length ? { attachments } : {}),
              ...(typeof message.metadata.consentBundleId === "string" && message.metadata.consentBundleId
                ? { consentBundleId: message.metadata.consentBundleId } : {}),
              ...(message.metadata.consentAccessEnded === true ? { consentAccessEnded: true } : {}),
              ...(consentAccess ? { consentAccess } : {}),
              calendarReplyLookup: message.role === "assistant" ? message.metadata.calendarReplyLookup : undefined,
              connectorRead:
                message.role === "assistant"
                  ? parseConnectorReadReceipt(message.metadata.specialist_read)
                  : null,
            }
          : message.metadata,
      };
    });
  Object.defineProperty(mapped, "_pageMeta", {
    value: pageMeta,
    enumerable: false,
  });
  Object.defineProperty(mapped, "_answeredCards", {
    value: Array.isArray(payload.answeredCards)
      ? payload.answeredCards.filter((id): id is string => typeof id === "string") : [],
    enumerable: false,
  });
  return mapped;
}

/**
 * Where a turn the app stopped reading stands. The server keeps it running and
 * writes its answer into history; ``pending`` stays true until it settles.
 * Returns only these two flags, so no message text leaves this function.
 */
export async function getAgentChatTurnState(input: {
  conversationId: string;
  vaultOwnerToken: string;
  vaultKey: string;
}): Promise<{ pending: boolean; answered: boolean }> {
  const response = await ApiService.getAgentChatHistory({ ...input, limit: 1 });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  const payload = (await response.json()) as {
    messages?: Array<{ role?: unknown }>;
    turn?: { pending?: unknown };
  };
  const pending = payload.turn?.pending === true;
  const last = Array.isArray(payload.messages) ? payload.messages[payload.messages.length - 1] : undefined;
  return { pending, answered: !pending && last?.role === "assistant" };
}

export type LostAgentTurnOutcome = "pending" | "answered" | "not_answered";

/**
 * Where a turn whose stream was lost stands, read from the same history
 * endpoint the turn watch uses. ``answered`` requires the newest exchange to be
 * this exact message followed by One's reply, so a turn that never reached the
 * server is not mistaken for an earlier answer. Only the enum leaves here.
 */
export async function getLostAgentTurnOutcome(input: {
  conversationId: string;
  userMessage: string;
  vaultOwnerToken: string;
  vaultKey: string;
}): Promise<LostAgentTurnOutcome> {
  const response = await ApiService.getAgentChatHistory({
    conversationId: input.conversationId,
    vaultOwnerToken: input.vaultOwnerToken,
    vaultKey: input.vaultKey,
    limit: 2,
  });
  // The first turn of a conversation that never reached the server.
  if (response.status === 404) return "not_answered";
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  const payload = (await response.json()) as {
    messages?: Array<{ role?: unknown; content?: unknown }>;
    turn?: { pending?: unknown };
  };
  if (payload.turn?.pending === true) return "pending";
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const [question, answer] = messages.slice(-2);
  const sameMessage = question?.role === "user" && typeof question.content === "string" &&
    question.content.trim() === input.userMessage.trim();
  return sameMessage && answer?.role === "assistant" ? "answered" : "not_answered";
}

const TURN_KEPT_CHECK_MS = 10_000;

/** Whether history shows the agent still has, or already answered, a turn whose connection was lost. */
async function turnKeptByAgent(input: {
  conversationId: string;
  userMessage: string;
  vaultOwnerToken?: string | null;
  vaultKey?: string | null;
}): Promise<boolean> {
  const { vaultOwnerToken, vaultKey } = input;
  if (!vaultOwnerToken || !vaultKey) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      getLostAgentTurnOutcome({ ...input, vaultOwnerToken, vaultKey }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), TURN_KEPT_CHECK_MS); }),
    ]);
    return outcome === "pending" || outcome === "answered";
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Requests this conversation already continued after their answer, keyed by
 * bundle id. Identifiers and outcome words only; no message text is read.
 */
export async function getAgentChatConsentOutcomes(input: {
  conversationId: string;
  vaultOwnerToken: string;
  vaultKey: string;
}): Promise<Record<string, string>> {
  const response = await sendWithChatKey(() => ApiService.getAgentChatHistory({ ...input, limit: 1 }));
  if (!response.ok) throw new Error(await readError(response));
  const payload = (await response.json()) as { conversation_id?: unknown; consentOutcomes?: unknown };
  // A mismatched response cannot mean "no continuation" to callers deciding
  // whether to send a turn. Reject it before projecting the outcome map.
  if (!input.conversationId || payload?.conversation_id !== input.conversationId) {
    throw new Error("Invalid chat history response.");
  }
  const outcomes = payload.consentOutcomes;
  if (!outcomes || typeof outcomes !== "object" || Array.isArray(outcomes)) return {};
  return Object.fromEntries(
    Object.entries(outcomes as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** The person's own conversation that sent this request (sealed history, after unlock). */
export async function findInformationRequestConversation(input: {
  bundleId: string;
  vaultOwnerToken: string;
  vaultKey: string;
}): Promise<string | null> {
  const response = await sendWithChatKey(async () => ApiService.agentChatRequest(
    `/api/one/agent-chat/information-requests/${encodeURIComponent(input.bundleId)}/conversation`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${input.vaultOwnerToken}`,
        ...(await oneChatKeyHeaders(input.vaultKey)),
      },
    },
  ));
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(await readError(response));
  const payload = (await response.json()) as { conversationId?: unknown };
  return typeof payload.conversationId === "string" ? payload.conversationId : null;
}

/** A receipt the server did not record, with the HTTP status when there was one. */
export class InformationRequestReceiptError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.name = "InformationRequestReceiptError";
    this.status = status;
  }
}

/**
 * Whether recording the receipt again can help. The route is idempotent
 * (`append_event_once` keyed by the source card, and the request's own
 * idempotency key), so a repeat never makes a second receipt. A card sent
 * while its turn is still streaming can race the session write (404); the
 * network, a timeout, a rate limit or a server fault may pass. Any other
 * refusal (403, 409 recipient mismatch, 422) is final.
 */
export function isRetryableReceiptStatus(status: number | null): boolean {
  if (status === null) return true;
  return status === 404 || status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Waits between receipt attempts: three tries within about four seconds. */
export const RECEIPT_RETRY_DELAYS_MS = [1_000, 3_000] as const;

/**
 * `recordAgentChatInformationRequest`, retried on the failures that can pass.
 * The request itself already exists; this only makes the chat's history say so.
 */
export async function recordAgentChatInformationRequestWithRetry(
  input: Parameters<typeof recordAgentChatInformationRequest>[0],
  options: { delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<AgentStructuredExperience> {
  const delays = options.delaysMs ?? RECEIPT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await recordAgentChatInformationRequest(input);
    } catch (error) {
      const status = error instanceof InformationRequestReceiptError ? error.status : null;
      const retryable = error instanceof InformationRequestReceiptError
        ? isRetryableReceiptStatus(status)
        : true;
      if (!retryable || attempt >= delays.length) throw error;
      await sleep(delays[attempt]!);
    }
  }
}

/** Record only a request locator; the Chat owner derives the history card from its ledger. */
export async function recordAgentChatInformationRequest(input: {
  conversationId: string;
  sourceActivityId: string;
  bundleId: string;
  idempotencyKey: string;
  vaultOwnerToken: string;
  vaultKey: string;
}): Promise<AgentStructuredExperience> {
  const response = await sendWithChatKey(async () => ApiService.agentChatRequest(
    `/api/one/agent-chat/history/${encodeURIComponent(input.conversationId)}/information-requests`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.vaultOwnerToken}`,
        ...(await oneChatKeyHeaders(input.vaultKey)),
      },
      body: JSON.stringify({
        source_activity_id: input.sourceActivityId,
        bundle_id: input.bundleId,
        idempotency_key: input.idempotencyKey,
      }),
    },
  ));
  if (!response.ok) throw new InformationRequestReceiptError(await readError(response), response.status);
  const payload = (await response.json()) as { descriptor?: { activityType?: string; content?: unknown } };
  const descriptor = payload.descriptor;
  const experience = descriptor?.activityType === "one.information_request_review.v1"
    ? parseAgentActivityExperience(descriptor.activityType, descriptor.content) : null;
  if (!experience || experience.type !== "one.information_request_review.v1"
    || experience.phase !== "submitted" || experience.bundleId !== input.bundleId) {
    throw new InformationRequestReceiptError("The submitted request history could not be verified.", response.status);
  }
  return experience;
}

/**
 * Ratings this person has given in one conversation, keyed by message id.
 * Never throws: an opinion about a turn must not stop the turn from loading.
 */
export async function getAgentChatFeedback(input: {
  conversationId: string;
  vaultOwnerToken: string;
}): Promise<Record<string, "up" | "down">> {
  try {
    // Through the platform-aware transport like every sibling call: a bare
    // relative fetch resolves against the app's own static files in the
    // native shell, so ratings never reached the backend on the phones.
    const response = await ApiService.agentChatRequest(
      `/api/one/agent-chat/feedback?conversation_id=${encodeURIComponent(input.conversationId)}`,
      {
        headers: { Authorization: `Bearer ${input.vaultOwnerToken}` },
        cache: "no-store",
      },
    );
    if (!response.ok) return {};
    const payload = (await response.json()) as {
      ratings?: Record<string, "up" | "down">;
    };
    return payload.ratings ?? {};
  } catch {
    return {};
  }
}

/** Why a person reported an answer. Mirrors the backend's closed enum. */
export type AgentResponseReportReason =
  | "offensive"
  | "harmful"
  | "inaccurate"
  | "other";

export async function setAgentChatFeedback(input: {
  conversationId: string;
  messageId: string;
  rating: "up" | "down" | null;
  vaultOwnerToken: string;
  /** Flags the answer for team review; the backend records it as "down". */
  reportReason?: AgentResponseReportReason;
}): Promise<void> {
  const response = await ApiService.agentChatRequest("/api/one/agent-chat/feedback", {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${input.vaultOwnerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      conversation_id: input.conversationId,
      message_id: input.messageId,
      rating: input.rating,
      ...(input.reportReason ? { report_reason: input.reportReason } : {}),
    }),
  });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
}

export async function updateAgentChatConversation(input: {
  undoTitleRevision?: string;
  conversationId: string;
  title?: string;
  category?: string | null;
  vaultOwnerToken: string;
  vaultKey: string;
}): Promise<AgentChatConversation> {
  const response = await sendWithChatKey(() => ApiService.renameAgentChatConversation(input));
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  const row = await response.json() as AgentChatConversation;
  if (!row || row.id !== input.conversationId || typeof row.title !== "string" ||
    (input.title !== undefined && row.title !== input.title.trim()) ||
    (input.undoTitleRevision !== undefined &&
      (row.title_revision !== null || row.undoable !== false || row.is_main_chat !== false))) {
    throw new Error("CHAT_TITLE_UNVERIFIED");
  }
  return row;
}

export async function renameAgentChatConversation(input: {
  conversationId: string;
  title: string;
  vaultOwnerToken: string;
  vaultKey: string;
}): Promise<AgentChatConversation> {
  return updateAgentChatConversation(input);
}

/**
 * A chat deletion the server did not confirm. Carries the HTTP status (0 when
 * no verified answer arrived) and the server request id so the caller can log
 * the failure and show one plain cause, never the raw server text.
 */
export class AgentChatDeleteError extends Error {
  readonly status: number;
  readonly requestId: string | null;
  readonly code: string | null;
  constructor(input: {
    message: string;
    status: number;
    requestId: string | null;
    code?: string | null;
  }) {
    super(input.message);
    this.name = "AgentChatDeleteError";
    this.status = input.status;
    this.requestId = input.requestId;
    this.code = input.code ?? null;
  }
}

async function readErrorWithCode(response: Response): Promise<{
  message: string;
  code: string | null;
}> {
  const payload = (await response.json().catch(() => null)) as unknown;
  const record = asRecord(payload);
  const detailRecord = record ? asRecord(record.detail) : null;
  const code = refusalCode(detailRecord, record ? readString(record, "code") : "") || null;
  const detail = detailRecord
    ? readString(detailRecord, "message")
    : record
      ? readString(record, "detail") || readString(record, "message")
      : "";
  if (detail || code) {
    return { message: formatAgentChatErrorMessage(detail, code ?? undefined), code };
  }
  return { message: agentChatHttpFailureCause(response.status), code: null };
}

export async function deleteAgentChatConversation(input: {
  conversationId: string;
  vaultOwnerToken: string;
  vaultKey: string;
}): Promise<{ conversation_id: string; deleted: true }> {
  const response = await sendWithChatKey(() => ApiService.deleteAgentChatConversation(input));
  const requestId = response.headers.get("x-request-id");
  if (!response.ok) {
    throw new AgentChatDeleteError({ message: await readError(response), status: response.status, requestId });
  }
  const body = asRecord(await response.json().catch(() => null));
  // Only an explicit receipt for this exact chat counts as deleted.
  if (!body || body.deleted !== true || body.conversation_id !== input.conversationId) {
    throw new AgentChatDeleteError({ message: "CHAT_DELETE_UNVERIFIED", status: 0, requestId });
  }
  return { conversation_id: input.conversationId, deleted: true };
}

export type ClearMainAgentChatReceipt = {
  conversation_id: string;
  cleared: true;
  is_main_chat: true;
  title: string;
  message_count: number;
  updated_at: number | string | null;
};

export async function clearMainAgentChatConversation(input: {
  conversationId: string;
  vaultOwnerToken: string;
  vaultKey: string;
}): Promise<ClearMainAgentChatReceipt> {
  const response = await sendWithChatKey(() => ApiService.clearMainAgentChatConversation(input));
  const requestId = response.headers.get("x-request-id");
  if (!response.ok) {
    // Older private agent releases return 404 for /clear; never treat 404 as cleared.
    const { message, code } = await readErrorWithCode(response);
    throw new AgentChatDeleteError({
      message,
      status: response.status,
      requestId,
      code,
    });
  }
  const body = asRecord(await response.json().catch(() => null));
  if (!body || body.cleared !== true || body.conversation_id !== input.conversationId) {
    throw new AgentChatDeleteError({
      message: "CHAT_CLEAR_UNVERIFIED",
      status: 0,
      requestId,
    });
  }
  const updatedAtRaw = body.updated_at;
  const updated_at =
    typeof updatedAtRaw === "number" || typeof updatedAtRaw === "string"
      ? updatedAtRaw
      : null;
  return {
    conversation_id: input.conversationId,
    cleared: true,
    is_main_chat: true,
    title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : "One",
    message_count: typeof body.message_count === "number" ? body.message_count : 0,
    updated_at,
  };
}

/** One plain sentence for a failed chat deletion; status-driven, never raw server text. */
export function chatDeleteFailureCause(error: unknown): string {
  if (error instanceof ChatKeyRefusalError) return "Unlock your vault, then try again.";
  if (!(error instanceof AgentChatDeleteError)) {
    return "Your private agent did not answer. Check your connection.";
  }
  if (error.status === 401 || error.status === 403) return "Your session expired. Unlock again, then try again.";
  if (error.status === 404) return "This chat was not found. Refresh your chats and try again.";
  if (error.status === 409) return "This chat is protected and cannot be deleted.";
  if (error.status === 0 || error.status >= 500) {
    return "Your private agent did not answer. Try again in a moment.";
  }
  return "Something went wrong. Try again.";
}

/** One plain sentence for a failed Main chat clear; status/code-driven, never raw server text. */
export function chatClearMainFailureCause(error: unknown): string {
  if (error instanceof ChatKeyRefusalError) return "Unlock your vault, then try again.";
  if (!(error instanceof AgentChatDeleteError)) {
    return "Your private agent did not answer. Check your connection.";
  }
  if (error.status === 401 || error.status === 403) {
    return "Your session expired. Unlock again, then try again.";
  }
  if (error.status === 404) {
    return "Clear chat is not available on this agent yet. Refresh or update your private agent and try again.";
  }
  if (error.status === 409) {
    if (error.code === "POD_CHAT_BUSY") {
      return "One is still replying. Try again when it finishes.";
    }
    return "This chat is protected and cannot be cleared.";
  }
  if (error.status === 0 || error.status >= 500) {
    return "Your private agent did not answer. Try again in a moment.";
  }
  return "Something went wrong. Try again.";
}
