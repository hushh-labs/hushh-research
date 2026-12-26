// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import {
  snapshotValidatedAuthSessionOwner,
  isValidatedAuthSessionOwnerCurrent,
} from "@/lib/auth/session-owner";
import { resolveGeminiRuntimeConnection } from "@/lib/connections/gemini-runtime-configuration";
import {
  oneChatKeyHeaders,
  chatKeyRefusalCode,
  routeChatKeyRefusal,
} from "@/lib/vault/one-chat-key";
import { isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { ApiService } from "./api-service";

import { chatTasksAvailable } from "@/lib/agent/chat-tasks-availability";

export class ChatTasksUnavailable extends Error {}
export class ChatTaskBusy extends Error {}

const chat = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/);
// Pod string limits count Unicode code points, not UTF-16 units.
const podText = (limit: number) =>
  z
    .string()
    .min(1)
    .refine((value) => Array.from(value).length <= limit);
const text = podText(2000);
const proposalId = z.string().regex(/^gchat_[A-Za-z0-9_-]{32}$/);
const taskSchema = z.object({
  task_id: z.string().uuid(),
  conversation_id: chat,
  child_conversation_id: chat,
  new_chat: z.boolean(),
  child_title: podText(160).nullish(),
  revision: z.number().int().positive(),
  attempt: z.number().int().nonnegative(),
  expires_at_ms: z.number().int().positive(),
  request: text,
  scope: z.enum(["read_chat", "save_note", "create_task"]),
  state: z.enum([
    "proposed",
    "running",
    "pending_review",
    "saving",
    "completed",
    "cancelled",
    "failed",
    "unknown",
    "expired",
  ]),
  effect_id: z.string().min(1).nullish(),
  verified: z.boolean(),
  result: text.nullable(),
  source_message_ids: z.array(chat),
  pending_review: z
    .object({ proposal_id: proposalId, note: text })
    .nullable(),
});
export type ChatTask = z.infer<typeof taskSchema>;
type Ref = Pick<ChatTask, "task_id" | "revision">;
export type TaskCommand =
  | { operation: "status"; task_id?: string }
  | {
      operation: "propose";
      task_id: string;
      child_conversation_id: string | null;
      child_title?: string;
      request: string;
      scope: ChatTask["scope"];
    }
  | ({ operation: "steer"; request: string } & Ref)
  | ({ operation: "approve"; proposal_id: string } & Ref)
  | ({ operation: "confirm" | "cancel" | "reconcile" } & Ref);
export type TaskSession = {
  ownerId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  epoch: number;
  conversationId: string;
};

export function validTaskSources(t: ChatTask) {
  const sources = t.source_message_ids;
  return t.new_chat
    ? sources.length === 0
    : sources.length > 0 && sources.length <= 6 && new Set(sources).size === sources.length;
}

function validCompletion(t: ChatTask) {
  if (!t.verified || !t.result?.trim() || t.pending_review || !t.attempt) return false;
  if (t.scope === "read_chat") return t.revision >= 3 && t.effect_id == null;
  if (t.revision < 5 || !t.effect_id) return false;
  return t.scope === "create_task"
    ? /^task_[a-f0-9]{20}$/.test(t.effect_id) && Array.from(t.result).length <= 200
    : proposalId.safeParse(t.effect_id).success;
}

function validTransition(t: ChatTask, command: TaskCommand) {
  switch (command.operation) {
    case "status":
    case "propose": // Idempotent proposals may return the existing journal row.
      return true;
    case "confirm":
      return t.revision === command.revision + 2 &&
        (t.state === "failed" || t.state === "pending_review" ||
          (t.state === "completed" && t.scope === "read_chat"));
    case "approve":
      return t.revision === command.revision + 2 && t.scope !== "read_chat" &&
        (t.state === "completed" || (t.state === "unknown" &&
          t.pending_review?.proposal_id === command.proposal_id));
    case "reconcile":
      return t.revision === command.revision ||
        (t.revision === command.revision + 1 && (t.state === "completed" || t.state === "failed"));
    case "steer":
      return t.state === "proposed" && t.request === command.request &&
        t.revision === command.revision + 1;
    case "cancel":
      return t.state === "cancelled" && t.revision === command.revision + 1;
  }
}

export function readChatTasks(value: unknown, parent: string, command: TaskCommand): ChatTask[] {
  const { tasks } = z.object({ tasks: z.array(taskSchema) }).parse(value);
  if (
    (command.task_id !== undefined && tasks.length !== 1) ||
    new Set(tasks.map((t) => t.task_id)).size !== tasks.length ||
    tasks.some(
      (t) =>
        t.conversation_id !== parent ||
        t.child_conversation_id === parent ||
        (command.task_id !== undefined && t.task_id !== command.task_id) ||
        (command.operation === "propose" &&
          ((command.child_title ?? null) !== (t.child_title ?? null) ||
            command.request !== t.request ||
            command.scope !== t.scope ||
            (command.child_conversation_id === null
              ? !t.new_chat
              : t.child_conversation_id !== command.child_conversation_id || t.new_chat))) ||
        (t.state === "pending_review" && !t.pending_review) ||
        (t.pending_review != null &&
          (!["pending_review", "saving", "unknown"].includes(t.state) ||
            !t.pending_review.note.trim() ||
            t.scope === "read_chat" ||
            (t.scope === "create_task" && Array.from(t.pending_review.note).length > 200))) ||
        !validTransition(t, command) ||
        (t.state === "completed" ? !validCompletion(t) : t.verified || t.effect_id != null)
    )
  )
    throw new Error("CHAT_TASK_RECEIPT_INVALID");
  return tasks;
}

// Matches reviewed_task_id in tasks_feed_tools.py. The delegated task UUID
// and the personal task created by the reviewed proposal are distinct IDs.
async function reviewedEffect(task: ChatTask) {
  const id = task.pending_review?.proposal_id;
  if (!id || task.scope === "read_chat") throw new Error("CHAT_TASK_RECEIPT_INVALID");
  if (task.scope === "save_note") return id;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
  return "task_" + Array.from(new Uint8Array(hash, 0, 10), b => b.toString(16).padStart(2, "0")).join("");
}

export async function sendTaskCommand(
  session: TaskSession,
  command: TaskCommand,
  signal: AbortSignal,
  displayedReview?: ChatTask
): Promise<ChatTask[]> {
  const owner = snapshotValidatedAuthSessionOwner();
  const current = () =>
    Boolean(
      owner &&
        owner.userId === session.ownerId &&
        isValidatedAuthSessionOwnerCurrent(owner) &&
        isVaultSessionEpochCurrent(session.epoch) &&
        !signal.aborted
    );
  if (!chatTasksAvailable() || !current()) throw new Error("CHAT_TASK_UNAVAILABLE");
  // The Pod clears pending_review on completion. Resolve the exact immutable
  // journal revision before dispatch, without trusting a title in the command.
  const snapshot = async (id: string) => {
    const tasks = await sendTaskCommand(session, { operation: "status", task_id: id }, signal);
    const row = tasks[0];
    if (!current() || !row) throw new Error("CHAT_TASK_UNCONFIRMED");
    return row;
  };
  let prior: ChatTask | undefined;
  let effect: string | undefined;
  if (command.operation === "approve" || command.operation === "reconcile") {
    prior = await snapshot(command.task_id);
    const eligible = command.operation === "approve"
      ? prior.state === "pending_review" && prior.pending_review?.proposal_id === command.proposal_id &&
        displayedReview && validTaskSources(prior) &&
        JSON.stringify(taskSchema.parse(displayedReview)) === JSON.stringify(prior)
      : ["unknown", "completed", "failed", "cancelled"].includes(prior.state);
    if (!eligible || prior.revision !== command.revision)
      throw new Error("CHAT_TASK_UNCONFIRMED");
    if (prior.pending_review) effect = await reviewedEffect(prior);
  }
  const headers = await oneChatKeyHeaders(session.vaultKey);
  const body: Record<string, unknown> = { ...command, conversation_id: session.conversationId };
  if (command.operation === "confirm" && current()) {
    const connection = await resolveGeminiRuntimeConnection({
      userId: session.ownerId,
      vaultKey: session.vaultKey,
      vaultOwnerToken: session.vaultOwnerToken,
    });
    if (connection.mode === "byok") {
      if (!connection.credential) throw new Error("CHAT_TASK_MODEL_UNAVAILABLE");
      Object.assign(body, {
        runtimeCredential: connection.credential,
        runtimeCredentialTransport: connection.transport,
        vertexProject: connection.vertexProject,
        vertexLocation: connection.vertexLocation,
      });
    }
  }
  if (!current()) throw new Error("CHAT_TASK_UNAVAILABLE");
  const response = await ApiService.ownerPodRequest(
    "chat-tasks",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      cache: "no-store",
      signal,
    },
    false,
    undefined,
    undefined,
    current
  );
  if (response.status === 404 || response.status === 405) throw new ChatTasksUnavailable();
  const reply: unknown = await response.json();
  if (!current()) throw new Error("CHAT_TASK_UNAVAILABLE");
  if (!response.ok) {
    if (
      response.status === 429 &&
      z.object({ detail: z.object({ code: z.literal("CHAT_TASK_BUSY") }) }).safeParse(reply).success
    )
      throw new ChatTaskBusy();
    const refusal = chatKeyRefusalCode(reply);
    if (refusal) throw routeChatKeyRefusal(refusal, session.epoch);
    throw new Error("CHAT_TASK_UNCONFIRMED");
  }
  const rows = readChatTasks(reply, session.conversationId, command);
  const row = rows[0];
  if (command.operation === "status" || !row) return rows;
  if (prior) {
    if (row.revision === prior.revision) {
      if (JSON.stringify(row) !== JSON.stringify(prior)) throw new Error("CHAT_TASK_UNCONFIRMED");
      return rows;
    }
    if (
      (command.operation === "reconcile" && prior.state !== "unknown") ||
      row.scope !== prior.scope ||
      row.child_conversation_id !== prior.child_conversation_id ||
      row.new_chat !== prior.new_chat ||
      row.child_title !== prior.child_title ||
      row.attempt !== prior.attempt ||
      row.request !== prior.request ||
      JSON.stringify(row.source_message_ids) !== JSON.stringify(prior.source_message_ids) ||
      (row.state === "completed" &&
        (!effect || row.effect_id !== effect || row.result !== prior.pending_review?.note)) ||
      (row.state === "unknown" && row.pending_review?.note !== prior.pending_review?.note)
    )
      throw new Error("CHAT_TASK_UNCONFIRMED");
  }
  // A lost or mismatched acknowledgement must never replay the mutation.
  if (row.state === "completed" && JSON.stringify(await snapshot(row.task_id)) !== JSON.stringify(row))
    throw new Error("CHAT_TASK_UNCONFIRMED");
  return rows;
}
