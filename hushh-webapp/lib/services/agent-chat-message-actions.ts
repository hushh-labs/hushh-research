"use client";

import { ApiService } from "@/lib/services/api-service";
import { oneChatKeyHeaders } from "@/lib/vault/one-chat-key";
import type { OneChatReplyMessageDetail } from "@/components/agent/workspace/message-action-bar";

const MAX_REPLY_EXCERPT_CHARS = 220;

export function buildReplyExcerpt(text: string, maxChars = MAX_REPLY_EXCERPT_CHARS): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function formatReplyDraftText(
  reply: Pick<OneChatReplyMessageDetail, "role" | "text">,
  draftText: string,
): string {
  const excerpt = buildReplyExcerpt(reply.text);
  const body = draftText.trim();
  if (!excerpt) return draftText;
  const speaker = reply.role === "user" ? "You" : "One";
  const quoteLine = `> ${speaker}: ${excerpt}`;
  return body ? `${quoteLine}\n\n${draftText}` : quoteLine;
}

type ExchangeMessage = {
  id: string;
  serverMessageId?: string;
  turnRunIds?: string[];
  role: "user" | "assistant";
  ephemeral?: boolean;
  restoredFromHistory?: boolean;
};

/**
 * The message, its paired side, and any passing notice between them. Only neighbours pair up:
 * another reply in between may be its own turn, and the agent's receipt settles that.
 */
export function pairedExchange<T extends ExchangeMessage>(messages: readonly T[], messageId: string): T[] {
  const at = messages.findIndex((item) => item.id === messageId || item.serverMessageId === messageId);
  const target = messages[at];
  if (!target) return [];
  const step = target.role === "user" ? 1 : -1;
  const sentWith = (one?: ExchangeMessage, two?: ExchangeMessage) =>
    one?.role === "user" && Boolean(one.turnRunIds?.some((run) => two?.turnRunIds?.includes(run)));
  let other = at + step;
  // Messages sent together share one reply.
  while (messages[other]?.ephemeral || (step > 0 && sentWith(messages[other], target))) other += step;
  const pair = messages[other];
  if (!pair || pair.role === target.role) return [target];
  // Legacy single-message deletes can put unrelated saved rows next to each other.
  // Only the server can pair those rows. Its receipt removes the other side.
  const sharedRun = target.turnRunIds?.some(run => pair.turnRunIds?.includes(run));
  if (!sharedRun && (target.restoredFromHistory || pair.restoredFromHistory ||
    (target.serverMessageId && pair.serverMessageId) ||
    (target.turnRunIds?.length && pair.turnRunIds?.length))) return [target];
  const last = Math.max(at, other);
  let first = Math.min(at, other);
  while (sentWith(messages[first - 1], messages[first])) first -= 1;
  return messages.slice(first, last + 1);
}

/**
 * The reply a saved question may belong to when nothing here says so. Its cards wait with the
 * question until the agent's receipt settles it.
 */
export function possibleReply<T extends ExchangeMessage>(messages: readonly T[], removed: readonly T[]): T[] {
  const [question] = removed;
  if (removed.length !== 1 || question?.role !== "user") return [];
  let at = messages.findIndex((item) => item.id === question.id) + 1;
  while (messages[at]?.ephemeral) at += 1;
  const reply = messages[at];
  return reply?.role === "assistant" ? [reply] : [];
}

/** What a reply is called: on screen, once saved, and by the request that wrote it. */
export const replyIds = ({ id, serverMessageId, turnRunIds }: ExchangeMessage): string[] =>
  [id, serverMessageId, turnRunIds?.at(-1)].filter((value): value is string => Boolean(value));

/** Whether one of these ids was named. A row without a saved id is called "<turn>:<position>". */
export const isNamedIn = (named: ReadonlySet<string>, ids: readonly (string | null | undefined)[]): boolean =>
  ids.some((id) => {
    if (!id) return false;
    const turn = id.lastIndexOf(":");
    return named.has(id) || (turn > 0 && named.has(id.slice(0, turn)));
  });

/**
 * Every id the agent may know this exchange by. A message just sent has no saved id on screen, and
 * a retried one has a run for each attempt, so its request ids go too.
 */
export function exchangeIds(exchange: readonly ExchangeMessage[]): string[] {
  const saved = exchange.flatMap((item) => item.serverMessageId ?? []);
  const runs = exchange.flatMap((item) => item.turnRunIds ?? []);
  const ids = [...new Set([...saved, ...runs])];
  return ids.length ? ids : exchange.slice(0, 1).map((item) => item.id);
}

/** Put messages back where they were, leaving anything that arrived meanwhile in place. */
export function restoreMessages<T extends { id: string }>(
  current: readonly T[], before: readonly T[], removed: readonly T[],
): T[] {
  const next = [...current];
  for (const item of removed) {
    if (next.some((other) => other.id === item.id)) continue;
    const previous = before[before.findIndex((other) => other.id === item.id) - 1];
    const after = previous ? next.findIndex((other) => other.id === previous.id) : -1;
    next.splice(previous && after < 0 ? next.length : after + 1, 0, item);
  }
  return next;
}

/** Delete one whole exchange. Returns the messages and turns the agent removed. No turn means it only
 * noted the delete, and removes the rest before the next reply. */
export async function deleteAgentChatMessage(
  conversationId: string,
  messageId: string,
  options: { vaultKey?: string | null; mayBeUnsaved?: boolean } = {},
): Promise<{ deleted: boolean; messageIds: string[]; invocationIds: string[] }> {
  const cleanConversationId = conversationId.trim();
  const cleanMessageId = messageId.trim();
  if (!cleanConversationId || !cleanMessageId) {
    throw new Error("Conversation and message identifiers are required.");
  }

  const response = await ApiService.ownerPodRequest(
    `agent-chat/conversations/${encodeURIComponent(cleanConversationId)}/messages/${encodeURIComponent(cleanMessageId)}`,
    { method: "DELETE", ...(options.vaultKey ? { headers: await oneChatKeyHeaders(options.vaultKey) } : {}) },
  );

  // A reply that failed before the agent saved anything has nothing to remove there.
  if (response.status === 404 && options.mayBeUnsaved) return { deleted: true, messageIds: [], invocationIds: [] };
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as
      | { detail?: string | { message?: string }; message?: string }
      | null;
    const detail =
      typeof payload?.detail === "string"
        ? payload.detail
        : typeof payload?.detail?.message === "string"
          ? payload.detail.message
          : typeof payload?.message === "string"
            ? payload.message
            : `Failed to delete message (${response.status}).`;
    throw new Error(detail);
  }

  const body = (await response.json().catch(() => null)) as
    | { deleted?: unknown; deleted_message_ids?: unknown; deleted_invocation_ids?: unknown }
    | null;
  if (!body || body.deleted !== true) {
    throw new Error("Message deletion could not be verified.");
  }
  const ids = (value: unknown) =>
    (Array.isArray(value) ? value : []).filter((id): id is string => typeof id === "string");
  return { deleted: true, messageIds: ids(body.deleted_message_ids), invocationIds: ids(body.deleted_invocation_ids) };
}

const CARD_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

/**
 * Saves with the encrypted chat that the owner finished with a card, by id only. An agent
 * that predates this refuses the route, and then this device's own record is what is left.
 */
export async function saveChatCardAnswered(conversationId: string, cardId: string): Promise<void> {
  if (!CARD_ID.test(cardId)) return;
  const path = `agent-chat/conversations/${encodeURIComponent(conversationId)}/answered-cards/${cardId}`;
  // One more try covers a dropped connection. Saving the same card twice changes nothing.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await ApiService.ownerPodRequest(path, { method: "PUT" }).catch(() => null);
    if (response && response.status < 500) return;
  }
}
