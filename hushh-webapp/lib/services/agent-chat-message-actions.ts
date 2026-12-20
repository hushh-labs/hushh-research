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
