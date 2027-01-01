import type { AgentMediaAttachment } from "@/lib/agent/chat-attachments";
import type { AgentTextAttachment } from "@/lib/agent/large-text-attachment";
import type { ConnectorContinuationWirePayload } from "@/lib/connections/connector-adapter-registry";
import type { DriveSearchSelection } from "@/lib/services/drive-search-service";

export type QueuedAgentPrompt = {
  id: string;
  text: string;
  /** Pasted text queued with this turn; sent as its own part, shown as a chip. */
  attachments?: AgentTextAttachment[];
  /** Encrypted staged media/files queued with this turn (compact handles only). */
  mediaAttachments?: AgentMediaAttachment[];
  createdAtMs: number;
  /**
   * An opaque, owner-selected Gmail information-request reference. It is
   * session-only and is revalidated by agent-chat ingress for this turn.
   */
  gmailInformationRequestWorkflowId?: string;
  /**
   * The owner typed this reply while completing the selected KYC request.
   * This is the explicit confirmation required for the restricted on-device
   * PKM writer; no email content is used as a write source.
   */
  kycInformationSaveConfirmed?: boolean;
  /**
   * Large pasted context is captured by the guarded background PKM lane after
   * the answer starts. It must not make the foreground turn wait for a full
   * decrypted inventory to hydrate.
   */
  deferPkmContext?: boolean;
  /** One selected saved Drive result. Owner authorization is rechecked at chat ingress. */
  driveSearchSelection?: DriveSearchSelection;
  /** Exact Calendar zone for this one queued turn; never visible prompt copy. */
  timeZoneOverride?: string;
  /** Typed hidden connector continuation envelope; never merges into visible typed prompts. */
  connectorContinuation?: ConnectorContinuationWirePayload;
  /**
   * Only plain typed text may join One's running turn or share a turn with
   * other queued messages. A prompt that carries its own per-turn authority
   * (a person picker handle, a Drive file, a Gmail request) keeps its own turn.
   */
  joinable?: boolean;
  /**
   * `joining`: the running turn holds it and reads it at its next step.
   * Otherwise it waits and is sent as the next turn.
   */
  placement?: "waiting" | "joining";
  /**
   * Sent as the very next turn: the transcript shows it as the person's own
   * bubble from the tap, and the queued stack never lists it.
   */
  outgoing?: boolean;
};

export function enqueueAgentPrompt(
  queue: readonly QueuedAgentPrompt[],
  prompt: QueuedAgentPrompt,
): QueuedAgentPrompt[] {
  return [...queue, prompt];
}

export function editQueuedAgentPrompt(
  queue: readonly QueuedAgentPrompt[],
  id: string,
  text: string,
): QueuedAgentPrompt[] {
  // Editing a queued message changes its intent. The old file choice must be
  // made explicitly again instead of silently following the revised text, and
  // a copy the running turn held was withdrawn, so it waits again.
  return queue.map((prompt) =>
    prompt.id === id && !prompt.connectorContinuation
      ? { ...prompt, text, driveSearchSelection: undefined, timeZoneOverride: undefined, placement: "waiting" }
      : prompt,
  );
}

export function removeQueuedAgentPrompt(
  queue: readonly QueuedAgentPrompt[],
  id: string,
): QueuedAgentPrompt[] {
  return queue.filter((prompt) => prompt.id !== id);
}

/** Whether a queued prompt is plain typed text with no per-turn authority of its own. */
export function canJoinAgentTurn(prompt: QueuedAgentPrompt): boolean {
  return (
    prompt.joinable === true &&
    !prompt.connectorContinuation &&
    Boolean(prompt.text) &&
    !prompt.attachments?.length &&
    !prompt.driveSearchSelection &&
    !prompt.timeZoneOverride &&
    !prompt.gmailInformationRequestWorkflowId &&
    !prompt.kycInformationSaveConfirmed
  );
}

/**
 * Whether a prompt goes straight out as the next turn, so its bubble belongs
 * in the transcript at the tap instead of the queued stack. Founder iPhone
 * report: the sent bubble appeared about 2.5 s after Send, because the user
 * row was first written by the turn runner after the queue's readiness and
 * restore waits. Plain typed text with nothing running and nothing queued
 * qualifies; a waking agent keeps the stack, whose status explains the wait.
 */
export function sendsAsNextTurn(input: {
  prompt: QueuedAgentPrompt;
  turnLive: boolean;
  agentWaking: boolean;
  queuedAhead: number;
}): boolean {
  return (
    !input.turnLive &&
    !input.agentWaking &&
    input.queuedAhead === 0 &&
    canJoinAgentTurn(input.prompt)
  );
}

/**
 * The joinable prompts at the head of the queue, which go out together as one
 * turn in the order they were queued. The first prompt that carries its own
 * authority ends the run and keeps its own turn.
 */
export function takeJoinableRun<T extends { prompt?: QueuedAgentPrompt }>(
  items: readonly T[],
): { taken: T[]; rest: T[] } {
  let end = 0;
  for (const item of items) {
    if (!item.prompt || !canJoinAgentTurn(item.prompt)) break;
    end += 1;
  }
  return { taken: items.slice(0, end), rest: items.slice(end) };
}

/** Only owner text can be restored to the composer after a failed start or unlock. */
export function promptDraftText(prompt: Pick<QueuedAgentPrompt, "text" | "connectorContinuation">): string {
  return prompt.connectorContinuation ? "" : prompt.text.trim();
}

type ConnectorRetryScope = {
  ownerId: string;
  conversationId: string;
  messageId: string;
  unlock: number;
};

/** Only the last live turn retains this envelope. History cannot grant replay authority. */
export type ConnectorRetry = ConnectorRetryScope & { continuation: ConnectorContinuationWirePayload };

export function connectorRetryFor(
  retry: ConnectorRetry | null,
  scope: ConnectorRetryScope,
): ConnectorContinuationWirePayload | undefined {
  if (!retry || retry.ownerId !== scope.ownerId || retry.conversationId !== scope.conversationId ||
      retry.messageId !== scope.messageId || retry.unlock !== scope.unlock) return undefined;
  return retry.continuation;
}

/** Several queued messages as one turn's text, in order, each its own paragraph. */
export function combineQueuedPromptText(prompts: readonly QueuedAgentPrompt[]): string {
  return prompts.map(promptDraftText).filter(Boolean).join("\n\n");
}

/**
 * How a message sent while One is replying goes out. By default it reaches One
 * right away; the owner can choose to queue it until the reply ends instead.
 */
export function composerSendRoute({
  replyRunning,
  queueWhileReplying,
}: {
  replyRunning: boolean;
  queueWhileReplying: boolean;
}): "send-now" | "queue" {
  return replyRunning && !queueWhileReplying ? "send-now" : "queue";
}

/**
 * Send now's first choice: hand waiting messages to the running reply, oldest
 * first and one request at a time, so the server receives them in order. The
 * pass ends at the first item that cannot join (work that is not a message, a
 * message with its own per-turn authority, or one the reply refused), so
 * nothing overtakes it. `allJoined` is true only when every message is now with
 * the running reply; otherwise the caller stops the reply and the rest go out
 * as the next turns, in order.
 */
export async function offerQueuedPromptsInOrder(
  prompts: readonly (QueuedAgentPrompt | undefined)[],
  offer: (prompt: QueuedAgentPrompt) => Promise<"joining" | "waiting">,
  isCurrent: () => boolean = () => true,
): Promise<{ joining: string[]; allJoined: boolean }> {
  const joining: string[] = [];
  if (prompts.length === 0) return { joining, allJoined: false };
  for (const prompt of prompts) {
    if (!isCurrent() || !prompt) return { joining, allJoined: false };
    if (prompt.placement === "joining") continue;
    if (!canJoinAgentTurn(prompt)) return { joining, allJoined: false };
    const placement = await offer(prompt);
    if (!isCurrent() || placement !== "joining") return { joining, allJoined: false };
    joining.push(prompt.id);
  }
  return { joining, allJoined: true };
}

export function setQueuedPromptPlacement(
  queue: readonly QueuedAgentPrompt[],
  ids: ReadonlySet<string>,
  placement: NonNullable<QueuedAgentPrompt["placement"]>,
): QueuedAgentPrompt[] {
  return queue.map((prompt) => (ids.has(prompt.id) ? { ...prompt, placement } : prompt));
}

/** A tiny in-memory serial runner. The workspace owns lifecycle cancellation;
 * this primitive only guarantees that rapid enqueue calls start in FIFO order. */
export class SerialAgentOperationQueue<T> {
  private items: T[] = [];
  private draining = false;

  enqueue(item: T) {
    this.items.push(item);
  }

  replace(items: T[]) {
    this.items = items;
  }

  snapshot(): readonly T[] {
    return this.items;
  }

  async drain(
    run: (item: T) => Promise<void> | void,
    beforeShift?: () => Promise<void> | void,
  ): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.items.length > 0) {
        if (beforeShift) await beforeShift();
        if (this.items.length === 0) break;
        const next = this.items.shift();
        if (next !== undefined) await run(next);
      }
    } finally {
      this.draining = false;
      if (this.items.length > 0) {
        void this.drain(run, beforeShift);
      }
    }
  }
}
