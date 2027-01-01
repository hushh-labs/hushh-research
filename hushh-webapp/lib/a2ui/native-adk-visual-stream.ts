import { ACCOUNT_CONTEXT_TOOL } from "../services/account-chat-context";
import { parseSSEBlocks } from "../streaming/sse-parser";
import { boundedAgentEvents } from "../services/agent-event-boundary";
import { parseMainLocationProposal, type MainLocationProposal } from "../agent/main-chat-location-contract";
import { readFileScheduleProposal, type FileScheduleProposal } from "../agent/file-schedule-proposal";
import { readPodScheduleControl, readPodScheduleProposal, type PodScheduleReview } from "../agent/pod-schedule-proposal";
import { FILE_OFFER_TOOL_NAME, isFileOffer } from "../agent/file-offer";
import { FOLLOW_UP_TOOL_NAME, parseFollowUpSuggestions, type NextAction } from "../agent/follow-up-suggestions";
import { readGoalChatProposal, type GoalChatProposal } from "../goals/goal-plan-proposal";
import { readActionCardId, type ChatActionCardGroup } from "../agent/chat-action-cards";
import { RECEIPT_FUNCTIONS, type ReceiptFunction } from "../mail/receipt-analysis";
import { applyA2uiMessage, type A2uiSurfaces } from "./surface-store";

const ONE_ROOT = "one";
const A2UI_TOOL = "send_a2ui_json_to_client";
const STRUCTURED_REVIEW_TOOLS = new Set([
  "propose_document_request",
  "propose_information_request",
  "propose_drive_share",
  "propose_drive_bulk_share",
]);
// The secure login cards show under One's reply while it answers, under the id history restores them with.
const VAULT_LOGIN_CARD_TOOLS = new Set(["show_save_login_card", "show_share_login_card"]);
const MAIL_DRAFT_TOOLS = new Set([
  "open_gmail_email_draft",
  "open_gmail_reply_draft",
  "open_gmail_forward_draft",
  "open_gmail_information_request_reply",
  "gmail_manage_drafts",
]);
// "draft_opened" opens the card. The others say that draft was sent, or saved in Gmail, by typing.
const MAIL_DRAFT_STATUSES = new Set(["draft_opened", "sent", "already_sent", "outcome_unknown", "draft_saved"]);
export type NativeMailDraftToolName =
  | "open_gmail_email_draft"
  | "open_gmail_reply_draft"
  | "open_gmail_forward_draft"
  | "open_gmail_information_request_reply"
  | "gmail_manage_drafts";
export type NativeMailDraftToolEvent = {
  id: string;
  callId: string;
  toolName: NativeMailDraftToolName;
  response: Record<string, unknown>;
};
const NATIVE_ERROR_CODES = [
  "CHAT_LIMIT_REACHED",
  "POD_CHAT_BUSY", "POD_CHAT_UPDATING", "AGENT_ERROR", "PUPPY_NOT_CONFIGURED",
  "PUPPY_SESSION_UNAVAILABLE", "PUPPY_KEY_REFUSED", "PUPPY_UNAVAILABLE",
  "RESOURCE_EXHAUSTED", "MODEL_UNAVAILABLE", "SERVER_RESTARTING",
  "TEXT_AUTHORITY_ENDED", "TEXT_CONTENT_FILTERED",
  "AGENT_RUNTIME_EMPTY_RESPONSE", "AGENT_RUNTIME_UNFINISHED_WORK", "AGENT_RUNTIME_LLM_CALL_LIMIT",
  "OWNER_AI_KEY_REFUSED", "OWNER_AI_QUOTA_EXCEEDED", "CHAT_KEY_REQUIRED",
] as const;
const NATIVE_EVENTS = new Set([
  "message",
  "start",
  "activity",
  "portfolio_context",
  "plaid_context",
  "receipt_context",
  "settling",
  "review",
  "done",
  "error",
  "browser_task",
  "client_directive",
]);
type NativeErrorCode = typeof NATIVE_ERROR_CODES[number];

export type NativeClientDirective = {
  id: string;
  kind: "action" | "confirm_action" | "navigate";
  payload: Record<string, unknown>;
};
type ClientDirectiveObserver = (directive: NativeClientDirective, sessionId?: string) => void;

export type NativeBrowserTaskReceipt = {
  invocationId: string;
  toolCallId: string;
  status: "accepted";
  binding: { owner_id: string; task_id: string };
};
type BrowserTaskObserver = (receipt: NativeBrowserTaskReceipt, sessionId?: string) => void;

export type NativeAdkTurnOutput = {
  surfaces: A2uiSurfaces;
  settledText: string;
  partialText: string;
  status: "streaming" | "complete" | "awaiting_review" | "error";
  /** The runner has closed, but session persistence can still fail. */
  settling?: boolean;
  errorCode?: NativeErrorCode;
  /** The stream closed after settled text without saying the turn was done. */
  endedEarly?: true;
  sessionId?: string;
  /** Names this one run, so a reader that rejoins knows the turn is its own. */
  turnId?: string;
  serverMessageId?: string;
  activity?: string[];
  openToolCalls?: string[];
  /** A tool has run and the text that answers with its result has not settled yet. */
  awaitingAnswer?: boolean;
  locationChatProposal?: MainLocationProposal;
  locationChatProposals?: MainLocationProposal[];
  goalPlanProposal?: GoalChatProposal;
  fileScheduleProposal?: FileScheduleProposal;
  podScheduleProposal?: PodScheduleReview;
  /** The server's own id for each proposal, so it is saved once and restores as itself. */
  goalCardId?: string;
  scheduleCardId?: string;
  /** One offered a card of this kind that could not be read. */
  unreadableCards?: ReadonlySet<ChatActionCardGroup>;
  structuredToolResponses?: Array<{
    id: string;
    toolName: string;
    response: Record<string, unknown>;
  }>;
  emailDraftEvents?: NativeMailDraftToolEvent[];
  followUps?: NextAction[];
  /** The person asked for a file, so this answer offers one. */
  fileOffered?: true;
  portfolioContext?: { requestId: string; request: unknown; allocationValues?: true };
  plaidContext?: { requestId: string; tool: "read_plaid_mirror" | "sync_plaid_connector"; request: unknown };
  /** Every read this turn asked for: reads asked for together can share one update. */
  receiptContexts?: Array<{ requestId: string; tool: ReceiptFunction | typeof ACCOUNT_CONTEXT_TOOL; request: unknown; inboxReceipts?: true }>;
};

export function createNativeAdkTurnOutput(): NativeAdkTurnOutput {
  return { surfaces: new Map(), settledText: "", partialText: "", status: "streaming" };
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function browserTaskReceipt(value: unknown): NativeBrowserTaskReceipt | null {
  const payload = object(value);
  const binding = object(payload?.binding);
  const id = (candidate: unknown): candidate is string => typeof candidate === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(candidate);
  if (!payload || Object.keys(payload).sort().join(",") !== "binding,invocationId,status,toolCallId" ||
      !binding || Object.keys(binding).sort().join(",") !== "owner_id,task_id" ||
      payload.status !== "accepted" || !id(payload.invocationId) || !id(payload.toolCallId) ||
      typeof binding.owner_id !== "string" || !binding.owner_id || binding.owner_id.length > 256 ||
      typeof binding.task_id !== "string" || !/^browser_[a-f0-9]{32}$/.test(binding.task_id)) return null;
  return { invocationId: payload.invocationId, toolCallId: payload.toolCallId, status: "accepted",
    binding: { owner_id: binding.owner_id, task_id: binding.task_id } };
}

/**
 * Each settled text is one model call. When One speaks again after a tool
 * call, the new words start a new paragraph instead of running into the last
 * sentence ("calendar.You are free").
 */
function segmentBreak(before: string, next: string): string {
  return before && !/\s$/.test(before) && !/^\s/.test(next) ? "\n\n" : "";
}

/** Consume one public projection from an admitted native ADK stream. */
function applyNativeAdkEvent(output: NativeAdkTurnOutput, value: unknown, locationChatReview: boolean): NativeAdkTurnOutput {
  const event = object(value);
  if (event?.author !== ONE_ROOT) return output;
  const parts = object(event.content)?.parts;
  if (!Array.isArray(parts)) return output;
  const projected = parts.map(object).filter(part => part && part.thought !== true);
  const text = projected.map(part => typeof part?.text === "string" ? part.text : "").join("");
  if (event.partial === true) {
    if (!text) return output;
    const lead = output.partialText ? "" : segmentBreak(output.settledText, text);
    return { ...output, partialText: output.partialText + lead + text };
  }
  let surfaces = output.surfaces;
  let locationChatProposal = output.locationChatProposal;
  let locationChatProposals = output.locationChatProposals;
  let goalPlanProposal = output.goalPlanProposal;
  let fileScheduleProposal = output.fileScheduleProposal;
  let podScheduleProposal = output.podScheduleProposal;
  let goalCardId = output.goalCardId;
  let scheduleCardId = output.scheduleCardId;
  let unreadableCards = output.unreadableCards;
  let structuredToolResponses = output.structuredToolResponses;
  let emailDraftEvents = output.emailDraftEvents;
  let followUps = output.followUps;
  let fileOffered = output.fileOffered;
  const rawEventId = typeof event.id === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(event.id)
    ? event.id : "native";
  let partIdx = 0;
  for (const part of projected) {
    const response = object(part?.functionResponse);
    partIdx += 1;
    if (response?.name === FOLLOW_UP_TOOL_NAME) {
      followUps = parseFollowUpSuggestions(response.response) ?? followUps;
      continue;
    }
    if (response?.name === FILE_OFFER_TOOL_NAME) {
      if (isFileOffer(response.response)) fileOffered = true;
      continue;
    }
    if (
      output.sessionId &&
      typeof response?.name === "string" &&
      MAIL_DRAFT_TOOLS.has(response.name)
    ) {
      const payload = object(response.response);
      if (payload && MAIL_DRAFT_STATUSES.has(String(payload.status))) {
        const toolName = response.name as NativeMailDraftToolName;
        const entryId = `${rawEventId}:${toolName}:${partIdx}`;
        const callId =
          typeof response.id === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(response.id)
            ? response.id
            : `${toolName}:${rawEventId}`;
        const existing = emailDraftEvents ?? [];
        if (!existing.some((item) => item.id === entryId)) {
          emailDraftEvents = [
            ...existing,
            { id: entryId, callId, toolName, response: payload },
          ];
        }
      }
      continue;
    }
    if (output.sessionId && typeof response?.name === "string" && VAULT_LOGIN_CARD_TOOLS.has(response.name)) {
      const payload = object(response.response);
      if (payload) {
        const callId = typeof response.id === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(response.id)
          ? response.id : null;
        const entryId = callId ? `${rawEventId}:${callId}` : `${rawEventId}:${response.name}:${partIdx}`;
        const existing = structuredToolResponses ?? [];
        if (!existing.some((item) => item.id === entryId)) {
          structuredToolResponses = [...existing, { id: entryId, toolName: response.name, response: payload }];
        }
      }
      continue;
    }
    if (
      output.sessionId &&
      typeof response?.name === "string" &&
      STRUCTURED_REVIEW_TOOLS.has(response.name)
    ) {
      const payload = object(response.response);
      if (payload) {
        const entryId = `${rawEventId}:${response.name}:${partIdx}`;
        const existing = structuredToolResponses ?? [];
        if (!existing.some((item) => item.id === entryId)) {
          structuredToolResponses = [
            ...existing,
            { id: entryId, toolName: response.name, response: payload },
          ];
        }
      }
      continue;
    }
    if (output.sessionId && (response?.name === "propose_goal_plan" || response?.name === "review_saved_goal_workspace")) {
      // The agent can refine a draft after a lookup. Keep the first action's
      // kind fixed and never replace a saved-item review with a different action.
      const candidate = readGoalChatProposal(response.name, response.response);
      if (!candidate) {
        unreadableCards = new Set([...(unreadableCards ?? []), "goal"]);
      } else if (!goalPlanProposal || (!("workspace" in goalPlanProposal) && !("workspace" in candidate) &&
        (candidate.clarification || candidate.steps?.length))) {
        goalPlanProposal = candidate;
        goalCardId = readActionCardId(response.id);
      }
      continue;
    }
    if (output.sessionId && (response?.name === "propose_pod_schedule" || response?.name === "review_pod_schedule_control")) {
      const readProposal = response.name === "review_pod_schedule_control" ? readPodScheduleControl : readPodScheduleProposal;
      if (!podScheduleProposal) {
        podScheduleProposal = readProposal(response.response) ?? undefined;
        if (podScheduleProposal) scheduleCardId = readActionCardId(response.id);
        else unreadableCards = new Set([...(unreadableCards ?? []), "schedule"]);
      }
      continue;
    }
    if (output.sessionId && response?.name === "propose_file_schedule") {
      if (!fileScheduleProposal) {
        fileScheduleProposal = readFileScheduleProposal(response.name, response.response) ?? undefined;
        if (fileScheduleProposal) scheduleCardId = readActionCardId(response.id);
        else unreadableCards = new Set([...(unreadableCards ?? []), "schedule"]);
      }
      continue;
    }
    if (locationChatReview && output.sessionId && response?.name === "propose_location_action") {
      const parsedProposal = parseMainLocationProposal(response.response);
      if (parsedProposal) {
        const existing = locationChatProposals ?? (locationChatProposal ? [locationChatProposal] : []);
        const nextList = existing.some((item) => item.id === parsedProposal.id)
          ? existing
          : [...existing, parsedProposal];
        locationChatProposals = nextList;
        locationChatProposal = nextList[0];
      }
      continue;
    }
    if (output.sessionId && object(response?.response)?.status === "card_unavailable" &&
        (response?.name === "app_action" || response?.name === "mail_draft")) {
      unreadableCards = new Set([...(unreadableCards ?? []), response.name === "app_action" ? "app" : "mail"]);
      continue;
    }
    if (response?.name !== A2UI_TOOL) continue;
    const messages = object(response.response)?.validated_a2ui_json;
    if (!Array.isArray(messages) || messages.length > 24) continue;
    for (const message of messages) surfaces = applyA2uiMessage(surfaces, message);
  }
  if (!text && surfaces === output.surfaces && locationChatProposal === output.locationChatProposal &&
      locationChatProposals === output.locationChatProposals &&
      goalPlanProposal === output.goalPlanProposal && fileScheduleProposal === output.fileScheduleProposal &&
      podScheduleProposal === output.podScheduleProposal &&
      unreadableCards === output.unreadableCards &&
      structuredToolResponses === output.structuredToolResponses &&
      emailDraftEvents === output.emailDraftEvents &&
      fileOffered === output.fileOffered &&
      followUps === output.followUps) return output;
  const next = {
    ...output,
    surfaces,
    locationChatProposal,
    locationChatProposals,
    goalPlanProposal,
    fileScheduleProposal,
    podScheduleProposal,
    ...(goalCardId ? { goalCardId } : {}),
    ...(scheduleCardId ? { scheduleCardId } : {}),
    ...(unreadableCards ? { unreadableCards } : {}),
    structuredToolResponses,
    emailDraftEvents,
    followUps,
    ...(fileOffered ? { fileOffered } : {}),
  };
  if (!text) return next;
  // ADK's settled text is the aggregate from the model call. Replace its
  // provisional chunks instead of appending the same answer twice.
  const eventId = typeof event.id === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(event.id)
    ? event.id : undefined;
  return {
    ...next,
    settledText: output.settledText + segmentBreak(output.settledText, text) + text,
    partialText: "",
    serverMessageId: eventId,
  };
}

function clientDirectiveEvent(value: unknown): NativeClientDirective | null {
  const record = object(value);
  const payload = object(record?.payload);
  if (!record || !payload) return null;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const kind = record.kind;
  if (
    !id ||
    id.length > 200 ||
    !/^[A-Za-z0-9_.:-]+$/.test(id) ||
    (kind !== "action" && kind !== "confirm_action" && kind !== "navigate")
  ) {
    return null;
  }
  const actionId = typeof payload.actionId === "string" ? payload.actionId.trim() : "";
  const type = typeof payload.type === "string" ? payload.type.trim() : "";
  if (!actionId && !type) return null;
  return { id, kind, payload };
}

export function consumeNativeAdkFrames(
  output: NativeAdkTurnOutput, chunk: string, remainder = "",
  onBrowserTask?: BrowserTaskObserver,
  locationChatReview = false,
  onClientDirective?: ClientDirectiveObserver,
): { output: NativeAdkTurnOutput; remainder: string } {
  const parsed = parseSSEBlocks(chunk, remainder, "message");
  let next = output;
  for (const { event, data } of parsed.events) {
    if (next.status !== "streaming") break;
    if (!NATIVE_EVENTS.has(event)) continue;
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      // An invalid visual frame must leave the last good surface intact.
      continue;
    }
    if (event === "message") {
      const applied = applyNativeAdkEvent(next, value, locationChatReview);
      // The model step that calls a tool repeats its own text, so only text that
      // settles with no tool open is the answer.
      next = applied.awaitingAnswer && !applied.openToolCalls?.length &&
        applied.settledText !== next.settledText
        ? { ...applied, awaitingAnswer: false }
        : applied;
      continue;
    }
    const payload = object(value);
    if (!payload) continue;
    if (event === "browser_task") {
      const receipt = browserTaskReceipt(payload);
      if (receipt) onBrowserTask?.(receipt, next.sessionId);
      continue;
    }
    if (event === "client_directive") {
      const directive = clientDirectiveEvent(payload);
      if (directive) onClientDirective?.(directive, next.sessionId);
      continue;
    }
    if (event === "activity" && typeof payload.callId === "string" &&
        (payload.phase === "start" || payload.phase === "result")) {
      const open = (next.openToolCalls ?? []).filter(id => id !== payload.callId);
      next = payload.phase === "start"
        ? { ...next, openToolCalls: [...open, payload.callId], awaitingAnswer: true }
        : { ...next, openToolCalls: open };
    }
    if (event === "start" && !next.sessionId && typeof payload.sessionId === "string" &&
        /^[A-Za-z0-9_.:-]{1,200}$/.test(payload.sessionId)) {
      const turnId = typeof payload.turnId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(payload.turnId)
        ? payload.turnId : undefined;
      next = { ...next, sessionId: payload.sessionId, ...(turnId ? { turnId } : {}) };
    } else if (event === "activity" && typeof payload.label === "string" &&
        /^[A-Za-z0-9_. -]{1,80}$/.test(payload.label) && (next.activity?.length ?? 0) < 32) {
      next = { ...next, activity: [...(next.activity ?? []), payload.label] };
    } else if (event === "portfolio_context" && next.sessionId && !next.portfolioContext &&
        typeof payload.requestId === "string" && /^[a-f0-9]{48}$/.test(payload.requestId)) {
      next = { ...next, portfolioContext: {
        requestId: payload.requestId,
        request: payload.request,
        ...(payload.allocationValues === true ? { allocationValues: true } : {}),
      } };
    } else if (event === "plaid_context" && next.sessionId &&
        typeof payload.requestId === "string" && /^[a-f0-9]{48}$/.test(payload.requestId) &&
        (payload.tool === "read_plaid_mirror" || payload.tool === "sync_plaid_connector")) {
      next = { ...next, plaidContext: {
        requestId: payload.requestId,
        tool: payload.tool,
        request: payload.request,
      } };
    } else if (event === "receipt_context" && next.sessionId &&
        typeof payload.requestId === "string" && /^[a-f0-9]{48}$/.test(payload.requestId) &&
        (payload.tool === ACCOUNT_CONTEXT_TOOL || RECEIPT_FUNCTIONS.includes(payload.tool as ReceiptFunction)) &&
        (next.receiptContexts?.length ?? 0) < 4) {
      next = { ...next, receiptContexts: [...(next.receiptContexts ?? []), {
        requestId: payload.requestId,
        tool: payload.tool as ReceiptFunction | typeof ACCOUNT_CONTEXT_TOOL,
        request: payload.request,
        ...(payload.inboxReceipts === true ? { inboxReceipts: true as const } : {}),
      }] };
    } else if (event === "settling" && next.sessionId && next.serverMessageId &&
        payload.messageId === next.serverMessageId && Object.keys(payload).length === 1 &&
        next.settledText.trim() && !next.partialText) {
      next = { ...next, settling: true };
    } else if (event === "done" && Object.keys(payload).length === 0) {
      next = { ...next, settling: false, status: "complete", settledText: next.settledText + next.partialText, partialText: "" };
    } else if (event === "review" && Object.keys(payload).length === 0) {
      next = { ...next, settling: false, status: "awaiting_review", partialText: "" };
    } else if (event === "error") {
      const errorCode = NATIVE_ERROR_CODES.find(code => code === payload.code) ?? "AGENT_ERROR";
      next = { ...next, settling: false, status: "error", errorCode };
    }
  }
  return { output: next, remainder: parsed.remainder };
}

/** Read the common native turn projection with the app's existing SSE budgets. */
export async function readNativeAdkTurn(
  response: Response,
  onOutput: (turn: NativeAdkTurnOutput) => void,
  onBrowserTask?: BrowserTaskObserver,
  locationChatReview = false,
  onClientDirective?: ClientDirectiveObserver,
): Promise<NativeAdkTurnOutput> {
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!response.ok || type !== "text/event-stream" || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("AGENT_STREAM_PROTOCOL_UNSUPPORTED");
  }
  const reader = response.body.pipeThrough(boundedAgentEvents()).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let output = createNativeAdkTurnOutput();
  let remainder = "";
  try {
    while (output.status === "streaming") {
      const { value, done } = await reader.read();
      if (done) {
        const trailing = decoder.decode();
        if (trailing || remainder.trim()) {
          const flushed = consumeNativeAdkFrames(
            output,
            `${trailing}\n\n`,
            remainder,
            onBrowserTask,
            locationChatReview,
            onClientDirective,
          );
          remainder = flushed.remainder;
          if (flushed.output !== output) {
            output = flushed.output;
            onOutput(output);
          }
        }
        break;
      }
      const next = consumeNativeAdkFrames(
        output,
        decoder.decode(value, { stream: true }),
        remainder,
        onBrowserTask,
        locationChatReview,
        onClientDirective,
      );
      remainder = next.remainder;
      if (next.output !== output) {
        output = next.output;
        onOutput(output);
      }
    }
    if (output.status === "streaming") {
      const hasSettledAnswer =
        Boolean(output.sessionId) &&
        !output.partialText &&
        (!output.awaitingAnswer || output.settling === true) &&
        (output.settledText.trim().length > 0 ||
          output.surfaces.size > 0 ||
          output.settling === true);
      if (hasSettledAnswer) {
        output = { ...output, settling: false, status: "complete", endedEarly: true };
        onOutput(output);
        return output;
      }
      throw new Error("AGENT_STREAM_INCOMPLETE");
    }
    return output;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
