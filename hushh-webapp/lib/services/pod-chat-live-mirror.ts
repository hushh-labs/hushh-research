import type { NextAction } from "@/lib/agent/follow-up-suggestions";
import {
  readNativeAdkTurn,
  type NativeAdkTurnOutput,
} from "@/lib/a2ui/native-adk-visual-stream";
import type { MainLocationProposal } from "@/lib/agent/main-chat-location-contract";
import { parseSSEBlocks } from "@/lib/streaming/sse-parser";
import { ApiService } from "./api-service";
import { boundedAgentEvents } from "./agent-event-boundary";
import {
  buildNativeAdkToolEvent,
  parseSafeAdkTrace,
  type AgentChatToolEvent,
} from "./agent-chat-client";

export type PodChatTransportKind = "native-adk-v1" | "ag-ui";

export type ActivePodRunSummary = {
  conversationId: string;
  transport: PodChatTransportKind;
  startedAt?: number;
};

export type PodChatRunEvent =
  | {
      type: "snapshot";
      active: ActivePodRunSummary[];
      /** An earlier connection ended, so turns may have finished unseen. */
      resumed: boolean;
    }
  | { type: "conversation_title_changed"; conversationId: string }
  | {
      type: "run_started";
      conversationId: string;
      transport: PodChatTransportKind;
      startedAt?: number;
    }
  | {
      type: "run_finished";
      conversationId: string;
      transport: PodChatTransportKind;
    };

export type PodChatMirrorHandlers = {
  onStart?: () => void;
  onText: (text: string) => void;
  onTextEnd?: () => void;
  onToolStart?: (event: AgentChatToolEvent) => void;
  onToolResult?: (event: AgentChatToolEvent) => void;
  onThinkingSummary?: (chunk: string) => void;
  onNativeOutput?: (output: NativeAdkTurnOutput) => void;
  onLocationProposal?: (proposal: MainLocationProposal) => void;
  onFollowUpSuggestions?: (suggestions: NextAction[]) => void;
  onComplete?: () => void;
  onError?: (code?: string) => void;
};

/** Keeps every update back until `released`, then passes them on in order, or drops them on `false`. */
export function holdMirrorUpdates(
  handlers: PodChatMirrorHandlers,
  released: Promise<boolean>,
  onStart: () => void,
): PodChatMirrorHandlers {
  let held: Array<() => void> | null = [];
  void released.then((wanted) => {
    const updates = wanted && held ? held : [];
    held = null;
    for (const update of updates) update();
  });
  return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [
    name,
    (...values: unknown[]) => {
      if (name === "onStart") onStart();
      const update = () => Reflect.apply(handler, undefined, values);
      if (held) held.push(update);
      else update();
    },
  ])) as PodChatMirrorHandlers;
}

const BACKOFF_MS = [1_500, 3_000, 6_000, 15_000] as const;
/** Two missed keepalives from the pod, plus a margin. */
export const POD_EVENTS_SILENT_MS = 60_000;

const STOP_RETRIES = 3;

/** Waits 1.5, 3, then 6 seconds: quick enough to follow a chat, slow enough for a full gateway. */
export const busyRetryDelayMs = (attempt: number) => Math.min(1_500 * 2 ** attempt, 6_000);

/**
 * The newest saved question, when this device doesn't show it yet. A question sent from here has
 * another id until the chat reloads, so equal texts in a row are counted instead.
 */
export function findRemoteQuestion<Message extends { id: string; role: string; text: string }>(
  saved: Message[],
  shown: Message[],
): Message | undefined {
  const question = saved.findLast(({ role }) => role === "user");
  if (!question || shown.some(({ id }) => id === question.id)) return undefined;
  const repeats = (messages: Message[]) => {
    const questions = messages.filter(({ role }) => role === "user");
    return questions.length - 1 - questions.findLastIndex(({ text }) => text !== question.text);
  };
  return repeats(saved) > repeats(shown) ? question : undefined;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseTransport(value: unknown): PodChatTransportKind {
  return value === "native-adk-v1" ? "native-adk-v1" : "ag-ui";
}

function parseActiveSummary(value: unknown): ActivePodRunSummary | null {
  const rec = asObject(value);
  if (!rec || typeof rec.conversationId !== "string" || !rec.conversationId.trim()) {
    return null;
  }
  return {
    conversationId: rec.conversationId.trim(),
    transport: parseTransport(rec.transport),
    ...(typeof rec.startedAt === "number" ? { startedAt: rec.startedAt } : {}),
  };
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Ends a connection that sleep or a network change left open but dead. */
function watchEventsConnection(signal: AbortSignal) {
  const connection = new AbortController();
  const end = () => connection.abort();
  let lastBytesAtMs = Date.now();
  const timer = setInterval(() => {
    if (Date.now() - lastBytesAtMs >= POD_EVENTS_SILENT_MS) end();
  }, 5_000);
  signal.addEventListener("abort", end, { once: true });
  window.addEventListener("online", end);
  return {
    signal: connection.signal,
    touch: () => {
      lastBytesAtMs = Date.now();
    },
    stop: () => {
      clearInterval(timer);
      signal.removeEventListener("abort", end);
      window.removeEventListener("online", end);
    },
  };
}

/**
 * Subscribe to the owner's pod-scoped live turn lifecycle stream (`GET /agent-chat/events`)
 * so other signed-in devices (e.g. Web while iPhone sends a turn) mirror turns in real time.
 * Exits cleanly without retry if the pod does not expose `/events` (404/405).
 */
export async function subscribePodChatRunEvents(input: {
  vaultOwnerToken: string;
  isCurrent: () => boolean;
  signal: AbortSignal;
  onEvent: (event: PodChatRunEvent) => void;
}): Promise<void> {
  const { vaultOwnerToken, isCurrent, signal, onEvent } = input;
  let attempt = 0;
  let connectedBefore = false;
  let interrupted = false;

  while (!signal.aborted && isCurrent()) {
    const connection = watchEventsConnection(signal);
    let endedByServer = false;
    try {
      const response = await ApiService.ownerPodRequest(
        "agent-chat/events",
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${vaultOwnerToken}`,
            Accept: "text/event-stream",
          },
          signal: connection.signal,
          cache: "no-store",
        },
        true,
        undefined,
        undefined,
        () => isCurrent() && !connection.signal.aborted,
      );

      if (!response || typeof response.status !== "number") {
        return;
      }
      if (response.status === 404 || response.status === 405 || response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (!response.ok || contentType !== "text/event-stream" || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`POD_EVENTS_STATUS_${response.status}`);
      }

      attempt = 0;
      connection.touch();
      const reader = response.body.pipeThrough(boundedAgentEvents()).getReader();
      const endRead = () => void reader.cancel().catch(() => undefined);
      connection.signal.addEventListener("abort", endRead, { once: true });
      const decoder = new TextDecoder("utf-8", { fatal: false });
      let remainder = "";
      try {
        while (!signal.aborted && isCurrent()) {
          const { value, done } = await reader.read();
          if (done) {
            endedByServer = !connection.signal.aborted;
            break;
          }
          connection.touch();
          const parsed = parseSSEBlocks(decoder.decode(value, { stream: true }), remainder, "message");
          remainder = parsed.remainder;
          for (const block of parsed.events) {
            if (signal.aborted || !isCurrent()) break;
            let raw: unknown;
            try {
              raw = JSON.parse(block.data);
            } catch {
              continue;
            }
            const payload = asObject(raw);
            if (!payload) continue;
            if (block.event === "snapshot" && Array.isArray(payload.active)) {
              const active = payload.active
                .map(parseActiveSummary)
                .filter((item): item is ActivePodRunSummary => item !== null);
              onEvent({ type: "snapshot", active, resumed: connectedBefore && interrupted });
              connectedBefore = true;
              interrupted = false;
            } else if (block.event === "conversation_title_changed") {
              const conversationId = payload.conversationId;
              if (typeof conversationId === "string" && conversationId.trim() && conversationId.length <= 256) {
                onEvent({ type: "conversation_title_changed", conversationId });
              }
            } else if (block.event === "run_started") {
              const summary = parseActiveSummary(payload);
              if (summary) {
                onEvent({
                  type: "run_started",
                  conversationId: summary.conversationId,
                  transport: summary.transport,
                  startedAt: summary.startedAt,
                });
              }
            } else if (block.event === "run_finished") {
              const summary = parseActiveSummary(payload);
              if (summary) {
                onEvent({
                  type: "run_finished",
                  conversationId: summary.conversationId,
                  transport: summary.transport,
                });
              }
            }
          }
        }
      } finally {
        connection.signal.removeEventListener("abort", endRead);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    } catch {
      if (signal.aborted || !isCurrent()) return;
    } finally {
      connection.stop();
    }
    // The gateway ends a healthy stream on purpose now and then; nothing is missed in between.
    if (!endedByServer) interrupted = true;
    if (signal.aborted || !isCurrent()) return;
    const waitMs = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] ?? 15_000;
    attempt += 1;
    await sleepWithAbort(waitMs, signal);
  }
}

async function consumeMirroredAgUiStream(input: {
  response: Response;
  conversationId: string;
  isCurrent: () => boolean;
  signal: AbortSignal;
  handlers: PodChatMirrorHandlers;
}): Promise<boolean> {
  const { response, conversationId, isCurrent, signal, handlers } = input;
  if (!response.body) return false;
  const reader = response.body.pipeThrough(boundedAgentEvents()).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let remainder = "";
  let text = "";
  let textSettled = false;
  let started = false;
  let completed = false;
  const toolNamesByCallId = new Map<string, string>();
  const activeToolCallIds = new Set<string>();

  try {
    while (!signal.aborted && isCurrent()) {
      const { value, done } = await reader.read();
      if (done) break;
      const parsed = parseSSEBlocks(decoder.decode(value, { stream: true }), remainder, "message");
      remainder = parsed.remainder;
      for (const block of parsed.events) {
        if (signal.aborted || !isCurrent()) break;
        let raw: unknown;
        try {
          raw = JSON.parse(block.data);
        } catch {
          continue;
        }
        const ev = asObject(raw);
        if (!ev) continue;
        const type = typeof ev.type === "string" ? ev.type : "";
        if (!started && type) {
          started = true;
          handlers.onStart?.();
        }
        if (type === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string" && ev.delta.length > 0) {
          textSettled = false;
          text += ev.delta;
          handlers.onText(text);
        } else if (type === "TEXT_MESSAGE_END") {
          if (text.trim().length > 0) textSettled = true;
          handlers.onTextEnd?.();
        } else if (
          type === "TOOL_CALL_START" &&
          typeof ev.toolCallId === "string" &&
          typeof ev.toolCallName === "string"
        ) {
          activeToolCallIds.add(ev.toolCallId);
          textSettled = false;
          toolNamesByCallId.set(ev.toolCallId, ev.toolCallName);
          const toolEvent = buildNativeAdkToolEvent("start", {
            callId: ev.toolCallId,
            toolName: ev.toolCallName,
            conversationId,
          });
          if (toolEvent) handlers.onToolStart?.(toolEvent);
        } else if (type === "TOOL_CALL_RESULT" && typeof ev.toolCallId === "string") {
          activeToolCallIds.delete(ev.toolCallId);
          const toolName = toolNamesByCallId.get(ev.toolCallId);
          if (toolName) {
            const toolEvent = buildNativeAdkToolEvent("result", {
              callId: ev.toolCallId,
              toolName,
              conversationId,
            });
            if (toolEvent) handlers.onToolResult?.(toolEvent);
          }
        } else if (
          type === "CUSTOM" &&
          ev.name === "thinking_summary" &&
          typeof asObject(ev.value)?.delta === "string"
        ) {
          handlers.onThinkingSummary?.(String(asObject(ev.value)?.delta ?? ""));
        } else if (type === "RUN_FINISHED") {
          completed = true;
          handlers.onComplete?.();
          return true;
        } else if (type === "RUN_ERROR") {
          completed = true;
          handlers.onError?.(typeof ev.code === "string" ? ev.code : undefined);
          return true;
        }
      }
    }
    if (!completed && !signal.aborted && isCurrent() && textSettled && text.trim().length > 0 && activeToolCallIds.size === 0) {
      completed = true;
      handlers.onComplete?.();
    }
    return completed;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * Attach to an active pod turn (`GET /agent-chat/runs/{conversationId}/stream`),
 * replaying buffered frames from frame 0 and streaming live tokens and tool steps
 * in real time across devices regardless of whether the turn uses native-adk-v1 or ag-ui.
 */
export async function attachPodChatLiveStream(input: {
  conversationId: string;
  transport: PodChatTransportKind;
  vaultOwnerToken: string;
  isCurrent: () => boolean;
  signal: AbortSignal;
  handlers: PodChatMirrorHandlers;
  locationChatReview?: boolean;
}): Promise<{ attached: boolean; completed: boolean }> {
  const { conversationId, vaultOwnerToken, isCurrent, signal, handlers } = input;
  const active = () => isCurrent() && !signal.aborted;
  const attach = () => ApiService.ownerPodRequest(
    `agent-chat/runs/${encodeURIComponent(conversationId)}/stream`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${vaultOwnerToken}`,
        Accept: "text/event-stream",
      },
      signal,
      cache: "no-store",
    },
    true,
    undefined,
    undefined,
    active,
  );
  let response = await attach();
  // Busy is temporary, and once the turn ends the agent answers 204.
  for (let attempt = 0; response.status === 503 && active(); attempt += 1) {
    await sleepWithAbort(busyRetryDelayMs(attempt), signal);
    if (!active()) break;
    response = await attach();
  }

  if (response.status === 204 || response.status === 404 || response.status === 405) {
    await response.body?.cancel().catch(() => undefined);
    return { attached: false, completed: false };
  }
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!response.ok || contentType !== "text/event-stream" || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return { attached: false, completed: false };
  }

  if (input.transport === "ag-ui") {
    const completed = await consumeMirroredAgUiStream({
      response,
      conversationId,
      isCurrent,
      signal,
      handlers,
    });
    return { attached: true, completed };
  }

  let visualResponse = response;
  let activityObserver: Promise<void> | null = null;
  let activityReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let started = false;

  if (typeof response.body.tee === "function") {
    const [visualBody, activityBody] = response.body.tee();
    visualResponse = new Response(visualBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    const reader = activityBody.pipeThrough(boundedAgentEvents()).getReader();
    activityReader = reader;
    activityObserver = (async () => {
      const decoder = new TextDecoder("utf-8", { fatal: false });
      let remainder = "";
      try {
        while (active()) {
          const { value, done } = await reader.read();
          if (done) break;
          const parsed = parseSSEBlocks(decoder.decode(value, { stream: true }), remainder, "message");
          remainder = parsed.remainder;
          for (const block of parsed.events) {
            if (!active()) break;
            if (block.event === "done" || block.event === "review" || block.event === "error") {
              return;
            }
            if (block.event === "start") {
              if (!started) {
                started = true;
                handlers.onStart?.();
              }
              continue;
            }
            if (block.event !== "activity") continue;
            let raw: unknown;
            try {
              raw = JSON.parse(block.data);
            } catch {
              continue;
            }
            const payload = asObject(raw);
            if (!payload) continue;
            if (payload.phase === "thought" && typeof payload.summary === "string" && payload.summary.length > 0) {
              handlers.onThinkingSummary?.(payload.summary.slice(0, 2048));
              continue;
            }
            if (
              (payload.phase === "start" || payload.phase === "result") &&
              typeof payload.callId === "string" &&
              typeof payload.tool === "string"
            ) {
              const trace = payload.phase === "result" ? parseSafeAdkTrace(payload.adk_trace) : null;
              const toolEvent = buildNativeAdkToolEvent(payload.phase, {
                callId: payload.callId,
                toolName: payload.tool,
                conversationId,
                adkTrace: trace,
              });
              if (!toolEvent) continue;
              if (payload.phase === "start") handlers.onToolStart?.(toolEvent);
              else handlers.onToolResult?.(toolEvent);
            }
          }
        }
      } catch {
        // Primary reader owns stream lifecycle.
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    })();
  }

  let lastLocationProposalId: string | undefined;
  let lastFollowUpsKey = "";
  try {
    const result = await readNativeAdkTurn(
      visualResponse,
      (output) => {
        if (!active()) return;
        if (!started && output.sessionId) {
          started = true;
          handlers.onStart?.();
        }
        if (
          output.locationChatProposal &&
          output.locationChatProposal.id !== lastLocationProposalId
        ) {
          lastLocationProposalId = output.locationChatProposal.id;
          handlers.onLocationProposal?.(output.locationChatProposal);
        }
        if (output.followUps?.length) {
          const nextKey = JSON.stringify(output.followUps);
          if (nextKey !== lastFollowUpsKey) {
            lastFollowUpsKey = nextKey;
            handlers.onFollowUpSuggestions?.(output.followUps);
          }
        }
        handlers.onNativeOutput?.(output);
        const nextText = output.settledText + output.partialText;
        if (nextText && !handlers.onNativeOutput) handlers.onText(nextText);
      },
      undefined,
      Boolean(input.locationChatReview),
    );
    void activityReader?.cancel().catch(() => undefined);
    await activityObserver?.catch(() => undefined);
    if (!active()) return { attached: true, completed: false };
    if (result.status === "error") {
      handlers.onError?.(result.errorCode);
    } else {
      handlers.onComplete?.();
    }
    return { attached: true, completed: true };
  } catch {
    void activityReader?.cancel().catch(() => undefined);
    await activityObserver?.catch(() => undefined);
    return { attached: true, completed: false };
  }
}

export async function stopMirroredPodTurn(input: {
  conversationId: string;
  vaultOwnerToken: string;
}): Promise<boolean> {
  const stop = () => ApiService.ownerPodRequest(
    `agent-chat/runs/${encodeURIComponent(input.conversationId)}/stop`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${input.vaultOwnerToken}` },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    },
    false,
  );
  let response = await stop();
  // The gateway answers 503 when this person's request slots are full. Stop is safe to repeat.
  for (let attempt = 0; response.status === 503 && attempt < STOP_RETRIES; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    response = await stop();
  }
  if (!response.ok) return false;
  const payload = (await response.json().catch(() => null)) as { stopped?: unknown } | null;
  return payload?.stopped === true;
}
