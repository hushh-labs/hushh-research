import { readNativeAdkTurn, type NativeAdkTurnOutput } from "@/lib/a2ui/native-adk-visual-stream";
import { isAgentKnownAwake } from "@/lib/agent/agent-known-awake";
import { PodNotReachedError, sendWhileAgentWakes, waitForOwnerPod } from "@/lib/agent/owner-pod-wake";
import { isGmailTodoReview } from "@/lib/agent/gmail-todo-directive-runtime";
import { browserTaskProgress } from "@/lib/computer-use/chat-progress";
import { parsePortfolioContextRequest, readPortfolioContext } from "@/lib/finance/portfolio-chat-context";
import { executePlaidConnectorClientTool, normalizePlaidToolRequest } from "@/lib/finance/plaid-vault/plaid-chat-client-tools";
import { parseReceiptAnalysisRequest, type ReceiptAnalysisRequest, type ReceiptFunction } from "@/lib/mail/receipt-analysis";
import { unavailableReceiptAnalysis } from "@/lib/mail/receipt-availability";
import { parseSSEBlocks } from "@/lib/streaming/sse-parser";
import { parseAgentToolResultExperience } from "@/lib/agent/agui-structured-experiences";
import { combineAbortSignals } from "@/lib/utils/abort-signal";
import { ACCOUNT_CONTEXT_TOOL, parseAccountContextRequest, readAccountContext } from "./account-chat-context";
import { ApiService } from "./api-service";
import { boundedAgentEvents } from "./agent-event-boundary";
import { addressReview } from "@/lib/agent/address-review";
import { parseCardAnswer } from "@/lib/agent/waiting-card";
import { AGENT_CHAT_STREAM_IDLE_MS, createAgentStreamLiveness } from "./agent-chat-liveness";
import { inboxReceiptChatRunner } from "./inbox-receipt-chat";
import { receiptCallRunner } from "./agent-chat-receipt-calls";
import {
  connectionDropped,
  NATIVE_REJOIN_DELAYS_MS,
  NATIVE_REJOIN_IDLE_MS,
  rejoinNativeTurn,
  waitToRejoin,
} from "./native-chat-rejoin";
import {
  buildNativeAdkEmailDraftToolEvent,
  buildNativeAdkToolEvent,
  parseNativeClientDirectiveToToolEvent,
  parseSafeAdkTrace,
  type AgentChatStreamHandlers,
} from "./agent-chat-client";

export const NATIVE_CLOUD_CHAT_TRANSPORT = "native-adk-v1" as const;
export const DEV_FINANCE_VISUAL_MODE = "finance-dev" as const;

// Stop acknowledges the request before the preceding producer has released its lane.
const BUSY_DELAYS_MS = [500, 1_500, 4_000] as const;
/**
 * The pod restarted under the turn (a deploy or a Spot preemption) and ended it
 * with the typed, retryable SERVER_RESTARTING error. When no tool had started,
 * nothing the turn did can repeat, so it is sent once more after this pause,
 * which lets the replacement pod take the owner's route. Otherwise the person
 * decides, from a Retry that checks history first.
 */
export const RESTART_RETRY_DELAY_MS = 2_000;

/** Contact the owner's pod directly. A caller decides compatibility before sending a turn. */
/** What an agent that does not report `chatMessageMaxChars` accepts in one message. */
export const LEGACY_MESSAGE_MAX_CHARS = 8_000;

export async function admitsNativeCloudChat(
  headers: HeadersInit, isCurrent: () => boolean, signal?: AbortSignal,
  locationChatReview = false,
  locationChatConversation = false,
  visualMode?: typeof DEV_FINANCE_VISUAL_MODE,
  onWaking?: () => void,
  onCapabilities?: (capabilities: {
    singleMemory: boolean; memoryBoundary: boolean; pendingEmailDraft: boolean; severalEmailDrafts: boolean; mailChoices: boolean; mailThreads: boolean; moreMailFollowups: boolean; receiptReads: boolean; accountReads: boolean; messageMaxChars: number;
  }) => void,
): Promise<boolean> {
  const active = () => !signal?.aborted && isCurrent();
  const response = await sendWhileAgentWakes(
    () => {
      signal?.throwIfAborted();
      if (!active()) throw new DOMException("Agent turn cancelled", "AbortError");
      return ApiService.ownerPodRequest("agent-chat/capabilities", {
        headers, signal, cache: "no-store",
      }, false, undefined, undefined, active);
    },
    { signal, isOwnerAgent: async () => active(), isAlreadyAwake: () => isAgentKnownAwake(), onWaking: () => onWaking?.() },
  );
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status >= 500) throw new PodNotReachedError();
    return false;
  }
  const payload = await response.json().catch(() => null) as {
    nativeAdkChatVersion?: unknown; nativeFinanceVisualVersion?: unknown;
    nativeLocationChatReview?: unknown; nativeLocationChatConversation?: unknown;
    singleMemoryVersion?: unknown; memoryBoundaryVersion?: unknown; pendingEmailDraftVersion?: unknown; severalEmailDraftsVersion?: unknown; mailChoicesVersion?: unknown; mailFollowupThreadsVersion?: unknown; mailMoreFollowupsVersion?: unknown; nativeReceiptReadVersion?: unknown; nativeAccountReadVersion?: unknown;
    chatMessageMaxChars?: unknown;
  } | null;
  const maxChars = payload?.chatMessageMaxChars;
  onCapabilities?.({
    singleMemory: payload?.singleMemoryVersion === 1,
    memoryBoundary: payload?.memoryBoundaryVersion === 1,
    pendingEmailDraft: payload?.pendingEmailDraftVersion === 1,
    severalEmailDrafts: payload?.severalEmailDraftsVersion === 1,
    mailChoices: payload?.mailChoicesVersion === 1,
    mailThreads: payload?.mailFollowupThreadsVersion === 1,
    moreMailFollowups: payload?.mailMoreFollowupsVersion === 1,
    receiptReads: payload?.nativeReceiptReadVersion === 1,
    accountReads: payload?.nativeAccountReadVersion === 1,
    // Agents from before this field refuse a message over 8,000 characters.
    messageMaxChars: typeof maxChars === "number" && Number.isInteger(maxChars) && maxChars >= LEGACY_MESSAGE_MAX_CHARS
      ? maxChars : LEGACY_MESSAGE_MAX_CHARS,
  });
  const version = visualMode === DEV_FINANCE_VISUAL_MODE
    ? payload?.nativeFinanceVisualVersion : payload?.nativeAdkChatVersion;
  return isCurrent() && version === (visualMode === DEV_FINANCE_VISUAL_MODE ? 2 : 1) &&
    (!locationChatReview || payload?.nativeLocationChatReview === true) &&
    (!locationChatConversation || payload?.nativeLocationChatConversation === true);
}

/** The agent already checked this request. One this device can't read still gets an honest answer. */
async function readReceipts(run: (tool: ReceiptFunction, request: ReceiptAnalysisRequest) => Promise<unknown>, tool: ReceiptFunction, value: unknown) {
  try {
    return await run(tool, parseReceiptAnalysisRequest(tool, value));
  } catch {
    return unavailableReceiptAnalysis(tool, value as ReceiptAnalysisRequest);
  }
}

export async function streamNativeCloudChat(input: {
  request: RequestInit;
  conversationId: string;
  ownerId: string;
  isCurrent: () => boolean;
  /** Private money and receipt reads also need the exact session this answer began in. */
  isSessionCurrent?: () => boolean;
  handlers: AgentChatStreamHandlers;
  markTiming?: (phase: "wire-start" | "response-headers") => void;
  locationChatReview?: boolean;
  portfolio?: { userId: string; vaultKey: string; vaultOwnerToken: string; runId: string };
  plaid?: { userId: string; vaultKey: string; vaultOwnerToken: string; runId: string };
  accountRunId?: string;
  receipts?: { userId: string; vaultKey: string; vaultOwnerToken: string; runId: string };
}) {
  const { request, conversationId, ownerId, isCurrent, handlers } = input;
  const signal = request.signal ?? new AbortController().signal;
  const active = () => isCurrent() && !signal.aborted;
  const mayReadPrivate = () => active() && (input.isSessionCurrent?.() ?? true);
  // One connection at a time carries the turn. Losing it does not end the turn.
  let connection = new AbortController();
  let connected = combineAbortSignals([signal, connection.signal]);
  let admittedPod: string | undefined;
  let turnId: string | undefined;
  const sendTurn = () => {
    const wire = connected.signal;
    return sendWhileAgentWakes(
      () => ApiService.ownerPodRequest("agent-chat", { ...request, signal: wire }, true,
        hushhId => { admittedPod = hushhId; }, admittedPod, active),
      {
        signal: wire,
        isOwnerAgent: async () => active(),
        isAlreadyAwake: () => isAgentKnownAwake(),
        onWaking: () => handlers.onStreamHealth?.({ kind: "waking" }),
      },
    );
  };
  let openStream: () => Promise<Response> = sendTurn;
  const liveness = createAgentStreamLiveness(
    () => openStream(),
    () => connection.abort(),
    () => handlers.onStreamHealth?.({ kind: "bytes" }),
    () => undefined,
    () => (turnId ? NATIVE_REJOIN_IDLE_MS : AGENT_CHAT_STREAM_IDLE_MS),
  );
  const connect = (open: () => Promise<Response>) => {
    connected.cleanup();
    connection = new AbortController();
    connected = combineAbortSignals([signal, connection.signal]);
    openStream = open;
    liveness.start();
    return liveness.fetch({ ...request, signal: connected.signal });
  };
  let started = false;
  let lastMessageId: string | undefined;
  const browserReceipts = new Set<string>();
  const deliveredDirectives = new Set<string>();
  const deliveredStructuredResponses = new Set<string>();
  const deliveredEmailDraftEvents = new Set<string>();
  const deliveredLocationProposalIds = new Set<string>();
  let lastFollowUpsKey = "";
  let fileScheduleDelivered = false;
  let podScheduleDelivered = false;
  let deliveredGoal: NativeAdkTurnOutput["goalPlanProposal"];
  const unreadableCards = new Set<string>();
  let sentPortfolioResult = false;
  const sentPlaidRequests = new Set<string>();
  const sentReceiptRequests = new Set<string>();
  const runReceiptRead = input.receipts && receiptCallRunner(
    { userId: input.receipts.userId, vaultKey: input.receipts.vaultKey,
      vaultOwnerToken: input.receipts.vaultOwnerToken, isCurrent: mayReadPrivate },
    state => handlers.onReceiptSetupNeeded?.(state),
  );
  let runInboxReceiptRead: ReturnType<typeof inboxReceiptChatRunner> | undefined;
  let retryIndex = 0;
  // Per attempt: whether this attempt's run began, and whether it started any
  // tool or client action (each is announced before it executes).
  let attemptStarted = false;
  let attemptActed = false;
  let restartRetried = false;
  // What a rejoined stream, replayed from its first frame, must not repeat.
  let shownText = 0;
  let shownSurfaces = 0;
  let rejoined = false;
  let privateAnswer = false;
  const seenThoughts = new Set<string>();
  const seenToolPhases = new Set<string>();
  const openTools = new Set<string>();
  const markStarted = () => {
    attemptStarted = true;
    if (!started) {
      started = true;
      handlers.onStart?.({ conversationId });
    }
  };
  const restartRetry = (turn: NativeAdkTurnOutput) =>
    !restartRetried && !attemptActed && turn.status === "error" &&
    turn.errorCode === "SERVER_RESTARTING" && Boolean(admittedPod) && typeof request.body === "string";
  // The private pod emits this refusal before opening the run. Never resend
  // after start, on a lost response, or across a change in owner or pod.
  const retryDelay = (turn: NativeAdkTurnOutput) => {
    if (restartRetry(turn)) return RESTART_RETRY_DELAY_MS;
    return !attemptStarted && !turn.sessionId && turn.status === "error" &&
      turn.errorCode === "POD_CHAT_BUSY" && admittedPod && typeof request.body === "string"
      ? BUSY_DELAYS_MS[retryIndex] : undefined;
  };
  const attempt = async () => {
    attemptStarted = false;
    attemptActed = false;
    turnId = undefined;
    rejoined = false;
    shownText = 0;
    shownSurfaces = 0;
    openTools.clear();
    if (active()) input.markTiming?.("wire-start");
    const response = await connect(sendTurn);
    if (active()) input.markTiming?.("response-headers");
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { detail?: { code?: unknown } } | null;
      const value = body?.detail?.code;
      const code = typeof value === "string" && /^[A-Z_]{1,64}$/.test(value) ? value : "AGENT_ERROR";
      throw Object.assign(new Error(code), { code, status: response.status });
    }
    return readTurn(response);
  };
  const readTurn = async (response: Response): Promise<NativeAdkTurnOutput> => {
    const wire = connected.signal;
    const live = () => active() && !wire.aborted;
    let caughtUp = !rejoined;
    let visualResponse = response;
    let activityObserver: Promise<void> | null = null;
    let activityReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    if (typeof response.body?.tee === "function") {
      const [visualBody, activityBody] = response.body.tee();
      visualResponse = new Response(visualBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
      const reader = activityBody.pipeThrough(boundedAgentEvents()).getReader();
      activityReader = reader;
      activityObserver = (async () => {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        let remainder = "";
        let sawStart = false;
        try {
          while (live()) {
            const { value, done } = await reader.read();
            if (done) break;
            const parsed = parseSSEBlocks(decoder.decode(value, { stream: true }), remainder, "message");
            remainder = parsed.remainder;
            for (const block of parsed.events) {
              if (!live()) break;
              if (block.event === "done" || block.event === "review" || block.event === "error") {
                return;
              }
              if (block.event === "start") {
                try {
                  const startPayload = JSON.parse(block.data) as { sessionId?: unknown } | null;
                  if (startPayload?.sessionId === conversationId) {
                    sawStart = true;
                    markStarted();
                  }
                } catch {
                  // Visual stream enforces start integrity.
                }
                continue;
              }
              if (block.event !== "activity" || !sawStart) continue;
              let payload: Record<string, unknown> | null = null;
              try {
                const candidate = JSON.parse(block.data);
                payload = candidate && typeof candidate === "object" && !Array.isArray(candidate)
                  ? (candidate as Record<string, unknown>)
                  : null;
              } catch {
                continue;
              }
              if (!payload) continue;
              handlers.onStreamHealth?.({ kind: "activity" });
              if (payload.phase === "thought" && typeof payload.summary === "string" && payload.summary.length > 0) {
                const summary = payload.summary.slice(0, 2048);
                if (rejoined && seenThoughts.has(summary)) continue;
                seenThoughts.add(summary);
                handlers.onThinkingSummary?.(summary);
                handlers.onThought?.(summary);
                continue;
              }
              if (
                (payload.phase === "start" || payload.phase === "result") &&
                typeof payload.callId === "string" &&
                /^[A-Za-z0-9_.:-]{1,200}$/.test(payload.callId) &&
                typeof payload.tool === "string" &&
                /^[A-Za-z0-9_.-]{1,64}$/.test(payload.tool)
              ) {
                const trace = payload.phase === "result" ? parseSafeAdkTrace(payload.adk_trace) : null;
                attemptActed = true;
                if (payload.phase === "start") openTools.add(payload.callId);
                else openTools.delete(payload.callId);
                const step = `${payload.phase}:${payload.callId}`;
                if (rejoined && seenToolPhases.has(step)) continue;
                seenToolPhases.add(step);
                const toolEvent = buildNativeAdkToolEvent(payload.phase, {
                  callId: payload.callId,
                  toolName: payload.tool,
                  conversationId,
                  adkTrace: trace,
                });
                if (!toolEvent) continue;
                if (payload.phase === "start") {
                  handlers.onToolStart?.(toolEvent);
                } else {
                  handlers.onToolResult?.(toolEvent);
                }
              }
            }
          }
        } catch {
          // Primary visual stream reader surfaces terminal transport errors.
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      })();
    }
    const reading = readNativeAdkTurn(visualResponse, output => {
      if (!live()) return;
      turnId ??= output.turnId;
      if (output.endedEarly || retryDelay(output) !== undefined) return;
      if (output.sessionId && output.sessionId !== conversationId) throw new Error("POD_CHAT_REQUEST_INVALID");
      if (output.sessionId) markStarted();
      if (output.status === "awaiting_review") attemptActed = true;
      if (!started && output.status !== "error") throw new Error("POD_CHAT_REQUEST_INVALID");
      const {
        portfolioContext,
        plaidContext,
        receiptContexts,
        goalPlanProposal,
        fileScheduleProposal,
        podScheduleProposal,
        structuredToolResponses,
        emailDraftEvents,
        followUps,
        turnId: _turnId,
        ...visible
      } = output;
      if (receiptContexts?.some(read => read.tool === ACCOUNT_CONTEXT_TOOL)) privateAnswer = true;
      const shown = output.settledText.length + output.partialText.length;
      // Keep the answer already on screen until the replay has reached it.
      caughtUp ||= output.status !== "streaming" ||
        (shown >= shownText && output.surfaces.size >= shownSurfaces);
      // A private answer goes only to the first connection: never settle without it.
      const settlesWithoutAnswer = rejoined && privateAnswer && output.status === "complete";
      if (portfolioContext || plaidContext || receiptContexts) attemptActed = true;
      if (portfolioContext && input.portfolio && !sentPortfolioResult) {
        sentPortfolioResult = true;
        handlers.onReceiptPrivate?.("portfolio");
        const { userId, vaultKey, vaultOwnerToken, runId } = input.portfolio;
        const query = parsePortfolioContextRequest(portfolioContext.request);
        if (query?.detail === "expanded") {
          void readPortfolioContext(
            { userId, vaultKey, vaultOwnerToken, threadId: conversationId },
            query,
            mayReadPrivate,
            { allocationValues: portfolioContext.allocationValues === true },
          )
            .catch(() => ({ status: "unavailable", reason: "source_unavailable" }))
            .then(async result => {
              if (!mayReadPrivate() || !admittedPod || signal?.aborted) return;
              // Decouple callback POST teardown from SSE close so completed portfolio context
              // callbacks finish cleanly without logging browser ERR_ABORTED noise on 204s.
              const reply = await ApiService.ownerPodRequest("agent-chat/portfolio-context", {
                method: "POST", headers: request.headers, signal: AbortSignal.timeout(15_000), cache: "no-store",
                body: JSON.stringify({ threadId: conversationId, runId,
                  requestId: portfolioContext.requestId, result }),
              }, false, undefined, admittedPod, mayReadPrivate);
              if (reply.status !== 204 && reply.status !== 205) {
                await reply.body?.cancel().catch(() => undefined);
              }
            }).catch(() => undefined); // The admitted tool has a bounded timeout.
        }
      }
      if (plaidContext && input.plaid && !sentPlaidRequests.has(plaidContext.requestId)) {
        sentPlaidRequests.add(plaidContext.requestId);
        const { userId, vaultKey, vaultOwnerToken, runId } = input.plaid;
        const normalizedReq = normalizePlaidToolRequest(plaidContext.tool, plaidContext.request);
        void (normalizedReq
          ? executePlaidConnectorClientTool(plaidContext.tool, normalizedReq, {
              userId,
              vaultKey,
              vaultOwnerToken,
              signal,
              isCurrent: mayReadPrivate,
            })
          : Promise.resolve({ status: "unavailable" as const, code: "invalid_plaid_request" }))
          .catch(() => ({ status: "unavailable" as const, code: "plaid_client_failed" }))
          .then(async result => {
            if (!mayReadPrivate() || !admittedPod || signal?.aborted) return;
            const reply = await ApiService.ownerPodRequest("agent-chat/plaid-context", {
              method: "POST",
              headers: request.headers,
              signal: AbortSignal.timeout(15_000),
              cache: "no-store",
              body: JSON.stringify({
                threadId: conversationId,
                runId,
                requestId: plaidContext.requestId,
                result,
              }),
            }, false, undefined, admittedPod, mayReadPrivate);
            if (reply.status !== 204 && reply.status !== 205) {
              await reply.body?.cancel().catch(() => undefined);
            }
          })
          .catch(() => undefined);
      }
      for (const read of receiptContexts ?? []) {
        if (!active() || !admittedPod || sentReceiptRequests.has(read.requestId)) continue;
        let runId: string;
        let pending: Promise<unknown>;
        if (read.tool === ACCOUNT_CONTEXT_TOOL) {
          if (!input.accountRunId || !parseAccountContextRequest(read.request)) continue;
          runId = input.accountRunId;
          handlers.onReceiptPrivate?.("account");
          pending = readAccountContext(ownerId, mayReadPrivate)
            .catch(() => ({ status: "unavailable", reason: "identity_unavailable" }));
        } else {
          if (!input.receipts || !runReceiptRead) continue;
          runId = input.receipts.runId;
          handlers.onReceiptPrivate?.();
          if (read.inboxReceipts) {
            runInboxReceiptRead ??= inboxReceiptChatRunner({ ...input.receipts, isCurrent: mayReadPrivate }, signal);
          }
          pending = readReceipts(read.inboxReceipts ? runInboxReceiptRead! : runReceiptRead, read.tool, read.request);
        }
        sentReceiptRequests.add(read.requestId);
        void pending
          .then(async result => {
            if (!mayReadPrivate() || !admittedPod || signal?.aborted) return;
            const reply = await ApiService.ownerPodRequest("agent-chat/receipt-context", {
              method: "POST", headers: request.headers, signal: AbortSignal.timeout(15_000), cache: "no-store",
              body: JSON.stringify({ threadId: conversationId, runId, requestId: read.requestId, result }),
            }, false, undefined, admittedPod, mayReadPrivate);
            if (reply.status !== 204 && reply.status !== 205) {
              await reply.body?.cancel().catch(() => undefined);
            }
          })
          .catch(() => undefined); // The agent's read has its own time limit.
      }
      handlers.onStreamHealth?.({ kind: "activity" });
      if (caughtUp && output.serverMessageId && output.serverMessageId !== lastMessageId) {
        lastMessageId = output.serverMessageId;
        handlers.onServerMessageId?.(lastMessageId);
      }
      const pendingProposals = output.locationChatProposals?.length
        ? output.locationChatProposals
        : output.locationChatProposal
          ? [output.locationChatProposal]
          : [];
      for (const proposal of pendingProposals) {
        if (!deliveredLocationProposalIds.has(proposal.id)) {
          deliveredLocationProposalIds.add(proposal.id);
          handlers.onLocationProposal?.(proposal);
        }
      }
      // A draft is only a review, so it reaches the owner even if the stream then drops.
      // A direct save writes, so it still waits for the finished turn.
      const goalReady = goalPlanProposal && (!("directDraftId" in goalPlanProposal) ||
        output.status === "complete" || output.status === "awaiting_review");
      if (goalReady && goalPlanProposal !== deliveredGoal) {
        deliveredGoal = goalPlanProposal;
        handlers.onGoalPlanProposal?.(goalPlanProposal!, output.goalCardId);
      }
      for (const group of output.unreadableCards ?? []) {
        if (unreadableCards.has(group)) continue;
        unreadableCards.add(group);
        handlers.onCardUnreadable?.(group);
      }
      if (fileScheduleProposal && !fileScheduleDelivered) {
        fileScheduleDelivered = true;
        handlers.onFileScheduleProposal?.(fileScheduleProposal, output.scheduleCardId);
      }
      if (podScheduleProposal && !podScheduleDelivered) {
        podScheduleDelivered = true;
        handlers.onPodScheduleProposal?.(podScheduleProposal, output.scheduleCardId);
      }
      if (structuredToolResponses?.length) {
        for (const item of structuredToolResponses) {
          if (deliveredStructuredResponses.has(item.id)) continue;
          deliveredStructuredResponses.add(item.id);
          const experience = parseAgentToolResultExperience(
            item.toolName,
            item.response,
          );
          if (experience) {
            handlers.onStructuredExperience?.(experience, item.id);
          }
        }
      }
      if (emailDraftEvents?.length) {
        for (const item of emailDraftEvents) {
          if (deliveredEmailDraftEvents.has(item.id)) continue;
          deliveredEmailDraftEvents.add(item.id);
          attemptActed = true;
          const toolEvent = buildNativeAdkEmailDraftToolEvent(item, conversationId);
          if (toolEvent) {
            handlers.onToolResult?.(toolEvent);
          }
        }
      }
      if (followUps?.length) {
        const nextKey = JSON.stringify(followUps);
        if (nextKey !== lastFollowUpsKey) {
          lastFollowUpsKey = nextKey;
          handlers.onFollowUpSuggestions?.(followUps);
        }
      }
      if (!caughtUp || settlesWithoutAnswer) return;
      shownText = shown;
      shownSurfaces = output.surfaces.size;
      handlers.onNativeOutput?.(visible);
    }, (receipt, sessionId) => {
      const progress = browserTaskProgress(receipt, ownerId);
      if (!live() || !progress.accepted) return;
      if (sessionId !== conversationId) throw new Error("POD_CHAT_REQUEST_INVALID");
      attemptActed = true;
      // Several frames may share a network chunk; the parser has already seen
      // start even when its aggregate visual update has not been delivered yet.
      markStarted();
      const key = JSON.stringify([receipt.invocationId, receipt.toolCallId, receipt.binding.task_id]);
      if (browserReceipts.has(key) || !active()) return;
      browserReceipts.add(key);
      handlers.onBrowserTaskCreated?.(progress.taskId);
    }, input.locationChatReview, (directive, sessionId) => {
      if (!live()) return;
      if (sessionId !== conversationId) throw new Error("POD_CHAT_REQUEST_INVALID");
      attemptActed = true;
      markStarted();
      if (!active() || deliveredDirectives.has(directive.id)) return;
      deliveredDirectives.add(directive.id);
      if (directive.payload.type === "gmail.create_todos") {
        if (directive.kind === "action" && isGmailTodoReview(directive.payload)) {
          handlers.onSpecialistDirective?.({
            delegateAgentId: "agent_email",
            directive: { kind: "action", payload: directive.payload },
            message: "Review email follow-ups",
            stateChanged: false,
          });
        }
        return;
      }
      if (directive.payload.type === "gmail.execute_mailbox_proposal") {
        if (directive.kind === "action") {
          handlers.onSpecialistDirective?.({
            delegateAgentId: "agent_email",
            directive: { kind: "action", payload: directive.payload },
            message: String(directive.payload.summary ?? "Review the Gmail change"),
            stateChanged: false,
          });
        }
        return;
      }
      if (
        sessionId === conversationId &&
        directive.kind === "action" &&
        (directive.payload.type === "calendar.execute_proposal" ||
          directive.payload.type === "calendar.connect" ||
          directive.payload.type === "calendar.invitations")
      ) {
        handlers.onSpecialistDirective?.({
          delegateAgentId: "agent_calendar",
          directive: { kind: "action", payload: directive.payload },
          message: String(directive.payload.summary ?? "Review your Calendar change"),
          stateChanged: true,
        });
        return;
      }
      if (sessionId === conversationId && (directive.payload.type === "calendar.booking_requests" || (directive.payload.type === "calendar.review_booking" && typeof directive.payload.reviewId === "string"))) {
        handlers.onSpecialistDirective?.({delegateAgentId: "agent_calendar", directive: {kind: "action", payload: directive.payload}, message: "Review your Calendar settings", stateChanged: false});
        return;
      }
      const review = addressReview(directive.payload);
      if (review) {
        if (sessionId === conversationId) handlers.onAddressReview?.(review);
        return;
      }
      const cardAnswer = sessionId === conversationId ? parseCardAnswer(directive.payload) : null;
      if (cardAnswer) {
        handlers.onCardAnswer?.(cardAnswer);
        return;
      }
      const toolEvent = parseNativeClientDirectiveToToolEvent(directive, conversationId);
      if (toolEvent) {
        handlers.onToolWaiting?.(toolEvent);
      }
    });
    try {
      const result = await reading;
      // The step log decides whether an early close left work unfinished.
      if (result.endedEarly) await activityObserver;
      return result;
    } catch (error) {
      if (active() && connection.signal.aborted) throw new Error("AGENT_STREAM_INCOMPLETE");
      throw error;
    } finally {
      void activityReader?.cancel().catch(() => undefined);
      await activityObserver?.catch(() => undefined);
    }
  };
  /** Follow the one accepted turn across dropped connections until it settles. */
  const followTurn = async (): Promise<NativeAdkTurnOutput> => {
    let result: NativeAdkTurnOutput | undefined;
    const read = async (from: () => Promise<NativeAdkTurnOutput>) => {
      try {
        result = await from();
      } catch (error) {
        if (!active() || !connectionDropped(error) || !attemptStarted) throw error;
        result = undefined;
      }
    };
    await read(attempt);
    for (const delay of NATIVE_REJOIN_DELAYS_MS) {
      if (!active() || (result && !result.endedEarly) || !turnId || privateAnswer) break;
      liveness.stop();
      await waitToRejoin(delay, signal);
      if (!active()) break;
      const back = await rejoinNativeTurn({
        conversationId, turnId, headers: request.headers, admittedPod, signal, isCurrent: active, open: connect,
      });
      if (back.kind === "gone") break;
      if (back.kind === "unreached") continue;
      rejoined = true;
      await read(() => readTurn(back.response));
    }
    if (!active()) throw new DOMException("Agent turn cancelled", "AbortError");
    // Words before an unfinished step are not the answer; neither is a replay
    // that leaves the private answer out. History holds what One finished.
    if (!result || (result.endedEarly && openTools.size > 0) ||
        (rejoined && privateAnswer && result.status === "complete")) {
      throw new Error("AGENT_STREAM_INCOMPLETE");
    }
    if (result.endedEarly) {
      const { endedEarly, turnId: _turnId, ...settled } = result;
      handlers.onNativeOutput?.(settled);
      // The words can be shown, but nobody said the turn was done.
      return { ...settled, endedEarly };
    }
    return result;
  };
  try {
    while (active()) {
      const result = await followTurn();
      const delay = retryDelay(result);
      if (delay === undefined) return result;
      liveness.stop();
      if (restartRetry(result)) {
        restartRetried = true;
        handlers.onStreamHealth?.({ kind: "moving" });
      } else {
        retryIndex++;
      }
      await waitForOwnerPod(delay, signal);
    }
    throw new DOMException("Agent turn cancelled", "AbortError");
  } finally {
    liveness.stop();
    connected.cleanup();
  }
}
