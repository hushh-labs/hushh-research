"use client";

import { ApiService } from "@/lib/services/api-service";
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

export async function deleteAgentChatMessage(
  conversationId: string,
  messageId: string,
): Promise<{ deleted: boolean }> {
  const cleanConversationId = conversationId.trim();
  const cleanMessageId = messageId.trim();
  if (!cleanConversationId || !cleanMessageId) {
    throw new Error("Conversation and message identifiers are required.");
  }

  const response = await ApiService.ownerPodRequest(
    `agent-chat/conversations/${encodeURIComponent(cleanConversationId)}/messages/${encodeURIComponent(cleanMessageId)}`,
    { method: "DELETE" },
  );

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
    | { deleted?: unknown }
    | null;
  if (!body || body.deleted !== true) {
    throw new Error("Message deletion could not be verified.");
  }
  return { deleted: true };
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
