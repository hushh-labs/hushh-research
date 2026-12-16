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
  result: z.string().nullable(),
  source_message_ids: z.array(chat),
  pending_review: z
    .object({ proposal_id: z.string().regex(/^gchat_[A-Za-z0-9_-]{32}$/), note: text })
    .nullable(),
});
export type ChatTask = z.infer<typeof taskSchema>;
type Ref = Pick<ChatTask, "task_id" | "revision">;
export type TaskCommand =
  | { operation: "status" }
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

export function readChatTasks(value: unknown, parent: string, command: TaskCommand): ChatTask[] {
  const { tasks } = z.object({ tasks: z.array(taskSchema) }).parse(value);
  if (
    (command.operation !== "status" && tasks.length !== 1) ||
    new Set(tasks.map((t) => t.task_id)).size !== tasks.length ||
    tasks.some(
      (t) =>
        t.conversation_id !== parent ||
        t.child_conversation_id === parent ||
        (command.operation !== "status" && t.task_id !== command.task_id) ||
        (command.operation === "propose" &&
          ((command.child_title ?? null) !== (t.child_title ?? null) ||
            command.request !== t.request ||
            command.scope !== t.scope ||
            (command.child_conversation_id === null
              ? !t.new_chat
              : t.child_conversation_id !== command.child_conversation_id || t.new_chat))) ||
        (t.state === "pending_review" &&
          (!t.pending_review ||
            t.scope === "read_chat" ||
            (t.scope === "create_task" && Array.from(t.pending_review.note).length > 200))) ||
        (t.state === "completed" &&
          (!t.verified || !t.result || (t.scope !== "read_chat" && !t.effect_id)))
    )
  )
    throw new Error("CHAT_TASK_RECEIPT_INVALID");
  return tasks;
}

export async function sendTaskCommand(
  session: TaskSession,
  command: TaskCommand,
  signal: AbortSignal
) {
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
  return readChatTasks(reply, session.conversationId, command);
}
