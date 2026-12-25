import { ApiService } from "@/lib/services/api-service";
import { validateChatAttachmentBytes, MAX_CHAT_IMAGE_BYTES } from "@/lib/circle-chat/crypto";
import { inspectVoiceMessage } from "@/lib/direct-messages/voice-message";
import { parseDirectMessageReadReceipt, type DirectMessageReadResult } from "@/lib/direct-messages/read-receipt";

export type { DirectMessageReadResult } from "@/lib/direct-messages/read-receipt";

export type DirectMessageKind = "text" | "photo" | "video" | "document" | "audio";
export type DirectMessageAttachment = {
  kind: "photo" | "video" | "document" | "audio";
  name: string;
  mimeType: string;
  size: number;
  durationMs?: number;
};

export type DirectMessageReaction = {
  emoji: string;
  count: number;
  reactedByViewer: boolean;
};

export type DirectMessageReplyPreview = {
  id: string;
  content: string;
  senderIsViewer: boolean;
  deletedForEveryoneAt: string | null;
};

export { DIRECT_MESSAGE_MAX_LENGTH } from "@/lib/direct-messages/limits";
import { DIRECT_MESSAGE_MAX_LENGTH } from "@/lib/direct-messages/limits";

export const FORWARDED_MESSAGE_PREFIX = "hushh-forwarded:v1\n";

export function unwrapForwardedMessageContent(raw: string): { content: string; forwarded: boolean } {
  if (raw.startsWith(FORWARDED_MESSAGE_PREFIX)) {
    return { content: raw.slice(FORWARDED_MESSAGE_PREFIX.length), forwarded: true };
  }
  return { content: raw, forwarded: false };
}

export type DirectMessageAnswerRequestPresentation = {
  kind: "answer";
  requestId: string;
  role: "owner" | "requester";
  requestStatus: string;
  question: string;
  formatPreference?: string | null;
  ownerDisplayName?: string | null;
  requesterDisplayName?: string | null;
  createdAt?: string | null;
  expiresAt?: string | null;
  answeredAt?: string | null;
  cancelledAt?: string | null;
  declinedAt?: string | null;
  revokedAt?: string | null;
};

export type DirectMessage = {
  id: string;
  conversationId: string;
  /** Participant-relative marker. Raw sender ids remain server-side. */
  senderIsViewer: boolean;
  content: string;
  createdAt: string;
  readAt: string | null;
  deliveredAt?: string | null;
  /** Actual server delivery acknowledgement; never a read-time fallback. */
  deliveryAcknowledgedAt?: string | null;
  editedAt?: string | null;
  deletedForEveryoneAt?: string | null;
  replyTo?: DirectMessageReplyPreview | null;
  reactions?: DirectMessageReaction[];
  kind?: DirectMessageKind;
  attachment?: DirectMessageAttachment | null;
  forwarded?: boolean;
  requestPresentation?: DirectMessageAnswerRequestPresentation | null;
};

export type DirectMessageConversation = {
  favorite?: boolean;
  id: string;
  peerPersonRef: string | null;
  peerDisplayName: string | null;
  peerPhotoUrl: string | null;
  createdAt: string | null;
  lastMessageAt: string | null;
  pinnedAt?: string | null;
  archivedAt?: string | null;
  muted?: boolean;
  latestMessage: DirectMessage | null;
  unreadCount: number;
};

export type DirectMessageConversationPreferences = {
  conversationId: string;
  muted: boolean;
  favorite: boolean;
  pinnedAt: string | null;
  archivedAt: string | null;
  updatedAt: string | null;
};

export type DirectMessageInbox = {
  items: DirectMessageConversation[];
  unreadCount: number;
  nextCursor: string | null;
};

export type DirectMessageInboxFilter = "all" | "unread" | "favorites";

export type DirectMessagePeerState = {
  conversation: DirectMessageConversation | null;
  peerPersonRef: string | null;
  peerDisplayName: string | null;
  peerPhotoUrl: string | null;
  canSend: boolean;
  disconnectedNotice: string | null;
};

export type DirectMessageHistory = {
  conversation: DirectMessageConversation;
  items: DirectMessage[];
  canSend: boolean;
  disconnectedNotice: string | null;
  nextBefore: string | null;
};

export type DirectMessageSendResult = {
  conversation: DirectMessageConversation;
  message: DirectMessage;
};

export class DirectMessagesServiceRequestError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly preflight: boolean;

  constructor(
    status: number,
    message: string,
    options?: { code?: string; preflight?: boolean },
  ) {
    super(message);
    this.name = "DirectMessagesServiceRequestError";
    this.status = status;
    this.code = options?.code;
    this.preflight = Boolean(options?.preflight);
  }
}

function authHeaders(idToken: string): HeadersInit {
  return {
    Authorization: `Bearer ${idToken}`,
    "Content-Type": "application/json",
  };
}

async function jsonOrThrow<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => ({}))) as T & {
    error?: unknown;
    detail?: unknown;
    message?: unknown;
  };
  if (response.ok) return payload as T;

  // FastAPI's HTTPException route shape is `{ detail: { code, message } }`.
  // Keep that server-authoritative explanation intact (notably the accepted-
  // connection gate) instead of flattening every refusal into a generic 403.
  const detailMessage =
    payload.detail && typeof payload.detail === "object"
      ? (payload.detail as { message?: unknown }).message
      : payload.detail;
  const candidates = [payload.error, detailMessage, payload.message];
  const message = candidates.find(
    (value): value is string =>
      typeof value === "string" && Boolean(value.trim()),
  );
  throw new DirectMessagesServiceRequestError(
    response.status,
    message?.trim() || `Message request failed (${response.status})`,
  );
}

function asTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asNonNegativeInt(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function parseReactions(value: unknown): DirectMessageReaction[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const source = entry as Record<string, unknown>;
    const emoji = asTrimmedString(source.emoji);
    const count = asNonNegativeInt(source.count);
    if (!emoji || !count) return [];
    return [{ emoji, count, reactedByViewer: source.reactedByViewer === true }];
  });
}

function parseReplyPreview(value: unknown): DirectMessageReplyPreview | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Record<string, unknown>;
  const id = asTrimmedString(source.id);
  const rawContent = typeof source.content === "string" ? source.content : null;
  if (!id || rawContent === null) return null;
  const { content } = unwrapForwardedMessageContent(rawContent);
  return {
    id,
    content,
    senderIsViewer: source.senderIsViewer === true,
    deletedForEveryoneAt: asTrimmedString(source.deletedForEveryoneAt),
  };
}

function parseAttachment(value: unknown): DirectMessageAttachment | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Record<string, unknown>;
  const name = asTrimmedString(source.name);
  const mimeType = asTrimmedString(source.mimeType);
  const durationMs = Number(source.durationMs);
  const validVoice = mimeType === "audio/wav" && Number.isSafeInteger(durationMs) && durationMs > 0 && durationMs <= 60_000;
  // Older revisions retain the WAV file but can omit duration when editing a
  // caption. Keep that file downloadable instead of hiding existing history.
  const kind = source.kind === "document" && validVoice ? "audio" : source.kind;
  const size = Number(source.size);
  if (!name || !mimeType || !["photo", "video", "document", "audio"].includes(String(kind))
      || !Number.isSafeInteger(size) || size < 1 || size > MAX_CHAT_IMAGE_BYTES) return null;
  if (kind === "audio" && !validVoice) return null;
  return { name, mimeType, kind: kind as DirectMessageAttachment["kind"], size, ...(kind === "audio" ? { durationMs } : {}) };
}

function parseMessage(value: unknown): DirectMessage | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Record<string, unknown>;
  const id = asTrimmedString(source.id);
  const conversationId = asTrimmedString(source.conversationId);
  const rawContent = typeof source.content === "string" ? source.content : null;
  const createdAt = asTrimmedString(source.createdAt);
  if (!id || !conversationId || rawContent === null || !createdAt) {
    return null;
  }
  const parsed = unwrapForwardedMessageContent(rawContent);
  const forwarded = source.forwarded === true || parsed.forwarded;
  return {
    id,
    conversationId,
    senderIsViewer: source.senderIsViewer === true,
    content: parsed.content,
    createdAt,
    readAt: asTrimmedString(source.readAt),
    deliveredAt: asTrimmedString(source.deliveredAt) ?? asTrimmedString(source.readAt),
    ...(Object.prototype.hasOwnProperty.call(source, "deliveryAcknowledgedAt")
      ? { deliveryAcknowledgedAt: asTrimmedString(source.deliveryAcknowledgedAt) } : {}),
    editedAt: asTrimmedString(source.editedAt),
    deletedForEveryoneAt: asTrimmedString(source.deletedForEveryoneAt),
    replyTo: parseReplyPreview(source.replyTo),
    reactions: asTrimmedString(source.deletedForEveryoneAt) ? [] : parseReactions(source.reactions),
    kind: source.kind === "text" ? "text" : undefined,
    attachment: parseAttachment(source.attachment),
    ...(forwarded ? { forwarded: true } : {}),
  };
}

function parseConversation(value: unknown): DirectMessageConversation | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Record<string, unknown>;
  const id = asTrimmedString(source.id);
  if (!id) return null;
  return {
    id,
    peerPersonRef: asTrimmedString(source.peerPersonRef),
    peerDisplayName: asTrimmedString(source.peerDisplayName),
    peerPhotoUrl: asTrimmedString(source.peerPhotoUrl),
    createdAt: asTrimmedString(source.createdAt),
    lastMessageAt: asTrimmedString(source.lastMessageAt),
    pinnedAt: asTrimmedString(source.pinnedAt),
    archivedAt: asTrimmedString(source.archivedAt),
    muted: source.muted === true,
    latestMessage: parseMessage(source.latestMessage),
    unreadCount: asNonNegativeInt(source.unreadCount),
    ...(typeof source.favorite === "boolean" ? { favorite: source.favorite } : {}),
  };
}

function parseConversations(value: unknown): DirectMessageConversation[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const parsed = parseConversation(entry);
    return parsed ? [parsed] : [];
  });
}

function parseMessages(value: unknown): DirectMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const parsed = parseMessage(entry);
    return parsed ? [parsed] : [];
  });
}

/** Normalizes input before a network call so blank/oversize sends never leave the device. */
export function normalizeDirectMessageContent(value: string, allowEmpty = false): string {
  const content = String(value ?? "").trim();
  if (!content && !allowEmpty) throw new Error("Write a message before sending.");
  if (content.length > DIRECT_MESSAGE_MAX_LENGTH) {
    throw new Error(
      `Messages can be up to ${DIRECT_MESSAGE_MAX_LENGTH.toLocaleString()} characters.`,
    );
  }
  return content;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

/**
 * All peer-messaging requests stay behind the service boundary. The backend
 * is the authority for connection/participant checks; the client never treats
 * a route query or a cached relationship as permission to send.
 */
export class DirectMessagesService {
  static async routeSelection(input: { idToken: string; token?: string; conversationId?: string; personRef?: string }): Promise<{ token: string; kind: "conversation" | "person"; ref: string }> {
    const { idToken, ...selection } = input;
    const response = await ApiService.apiFetch("/api/one/messages/route-token", {
      method: "POST", cache: "no-store", headers: authHeaders(idToken), body: JSON.stringify(selection),
    });
    return jsonOrThrow(response);
  }

  static async routeHref(input: { idToken: string; conversationId?: string; personRef?: string }): Promise<string> {
    const selection = await this.routeSelection(input);
    return `/one/messages?token=${encodeURIComponent(selection.token)}`;
  }

  static async listConversations(input: {
    idToken: string;
    cursor?: string;
    filter?: DirectMessageInboxFilter;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
  }): Promise<DirectMessageInbox> {
    const parameters = new URLSearchParams();
    if (input.cursor) parameters.set("cursor", input.cursor);
    if (input.filter && input.filter !== "all") parameters.set("filter", input.filter);
    const query = parameters.size ? `?${parameters}` : "";
    const response = await ApiService.apiFetch(`/api/one/messages/conversations${query}`, {
      method: "GET",
      cache: "no-store",
      headers: authHeaders(input.idToken),
      signal: input.signal,
      isEffectCurrent: input.isCurrent,
    });
    const payload = await jsonOrThrow<{ items?: unknown; unreadCount?: unknown; nextCursor?: unknown; filter?: unknown }>(
      response,
    );
    if (input.filter && input.filter !== "all" && (payload.filter !== input.filter || !Array.isArray(payload.items))) {
      throw new Error("This chat filter could not be confirmed. Try again.");
    }
    if (payload.nextCursor != null && (typeof payload.nextCursor !== "string"
      || !payload.nextCursor.length || payload.nextCursor.length > 512)) {
      throw new Error("Conversations could not be continued. Refresh and try again.");
    }
    const items = parseConversations(payload.items);
    if (input.filter === "favorites" && items.some(item => item.favorite !== true)
        || input.filter === "unread" && items.some(item => item.unreadCount <= 0)) {
      throw new Error("This chat filter could not be confirmed. Try again.");
    }
    return {
      items,
      unreadCount: asNonNegativeInt(payload.unreadCount),
      nextCursor: payload.nextCursor ?? null,
    };
  }

  /** Search decrypted human plaintext messages across the authenticated owner's conversations. */
  static async searchConversations(input: {
    idToken: string;
    query: string;
    limit?: number;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
  }): Promise<{ conversationIds: string[]; snippets: Record<string, string> }> {
    const trimmed = input.query.trim();
    if (!trimmed) return { conversationIds: [], snippets: {} };
    const parameters = new URLSearchParams({ query: trimmed });
    if (input.limit) parameters.set("limit", String(input.limit));
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/search?${parameters}`,
      {
        method: "GET",
        cache: "no-store",
        headers: authHeaders(input.idToken),
        signal: input.signal,
        isEffectCurrent: input.isCurrent,
      },
    );
    const payload = await jsonOrThrow<{ conversationIds?: unknown; snippets?: unknown }>(response);
    const conversationIds = Array.isArray(payload.conversationIds)
      ? payload.conversationIds.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
    const snippets: Record<string, string> = {};
    if (payload.snippets && typeof payload.snippets === "object") {
      for (const [key, value] of Object.entries(payload.snippets as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim()) snippets[key] = value;
      }
    }
    return { conversationIds, snippets };
  }

  /** Aggregate People and Circle metadata; never fetch message previews. */
  static async unreadCount(input: { idToken: string }): Promise<number> {
    const response = await ApiService.apiFetch("/api/one/messages/unread-count", {
      method: "GET",
      cache: "no-store",
      headers: authHeaders(input.idToken),
    });
    const payload = await jsonOrThrow<{ unreadCount?: unknown }>(response);
    const count = payload.unreadCount;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new Error("Unread message count could not be verified.");
    }
    return count;
  }

  /** Resolve a public person reference server-side; never place a peer UID in a URL. */
  static async getConversationWithPerson(input: {
    idToken: string;
    personRef: string;
  }): Promise<DirectMessagePeerState> {
    const personRef = String(input.personRef || "").trim();
    if (!personRef) throw new Error("A person reference is required.");
    const response = await ApiService.apiFetch(
      `/api/one/messages/with/person/${encodeURIComponent(personRef)}`,
      {
        method: "GET",
        cache: "no-store",
        headers: authHeaders(input.idToken),
      },
    );
    const payload = await jsonOrThrow<{
      conversation?: unknown;
      peerPersonRef?: unknown;
      peerDisplayName?: unknown;
      peerPhotoUrl?: unknown;
      canSend?: unknown;
      disconnectedNotice?: unknown;
    }>(response);
    return {
      conversation: parseConversation(payload.conversation),
      peerPersonRef: asTrimmedString(payload.peerPersonRef) ?? personRef,
      peerDisplayName: asTrimmedString(payload.peerDisplayName),
      peerPhotoUrl: asTrimmedString(payload.peerPhotoUrl),
      canSend: payload.canSend === true,
      disconnectedNotice: asTrimmedString(payload.disconnectedNotice),
    };
  }

  static async getConversationMessages(input: {
    idToken: string;
    conversationId: string;
    before?: string | null;
    limit?: number;
  }): Promise<DirectMessageHistory> {
    const conversationId = String(input.conversationId || "").trim();
    if (!conversationId) throw new Error("A conversation is required.");
    const params = new URLSearchParams();
    if (input.before?.trim()) params.set("before", input.before.trim());
    if (typeof input.limit === "number") params.set("limit", String(input.limit));
    const suffix = params.size ? `?${params.toString()}` : "";
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(conversationId)}/messages${suffix}`,
      {
        method: "GET",
        cache: "no-store",
        headers: authHeaders(input.idToken),
      },
    );
    const payload = await jsonOrThrow<{
      conversation?: unknown;
      items?: unknown;
      canSend?: unknown;
      disconnectedNotice?: unknown;
      nextBefore?: unknown;
    }>(response);
    const conversation = parseConversation(payload.conversation);
    if (!conversation) throw new Error("The conversation could not be loaded.");
    return {
      conversation,
      items: parseMessages(payload.items),
      canSend: payload.canSend === true,
      disconnectedNotice: asTrimmedString(payload.disconnectedNotice),
      nextBefore: asTrimmedString(payload.nextBefore),
    };
  }

  static async sendMessage(input: {
    idToken: string;
    content: string;
    recipientPersonRef: string;
    replyToMessageId?: string | null;
    clientMessageId?: string;
    attachment?: File;
    forwarded?: boolean;
  }): Promise<DirectMessageSendResult> {
    const recipientPersonRef = String(input.recipientPersonRef || "").trim();
    if (!recipientPersonRef) {
      throw new DirectMessagesServiceRequestError(
        400,
        "Choose one connected recipient before sending.",
        { code: "DIRECT_MESSAGE_VALIDATION_FAILED", preflight: true },
      );
    }
    let attachment: { name: string; mimeType: string; data: string } | undefined;
    if (input.attachment) {
      if (!input.attachment.size || input.attachment.size > MAX_CHAT_IMAGE_BYTES) {
        throw new DirectMessagesServiceRequestError(
          422,
          "Choose a file up to 5 MB.",
          { code: "DIRECT_MESSAGE_VALIDATION_FAILED", preflight: true },
        );
      }
      const bytes = new Uint8Array(await input.attachment.arrayBuffer());
      try {
        if (input.attachment.type === "audio/wav") inspectVoiceMessage(bytes);
        else validateChatAttachmentBytes(bytes, input.attachment.type);
      } catch (error) {
        throw new DirectMessagesServiceRequestError(
          422,
          error instanceof Error ? error.message : "Choose a valid file.",
          { code: "DIRECT_MESSAGE_VALIDATION_FAILED", preflight: true },
        );
      }
      attachment = { name: input.attachment.name, mimeType: input.attachment.type, data: encodeBase64Url(bytes) };
    }
    let content: string;
    try {
      content = normalizeDirectMessageContent(input.content, Boolean(attachment));
    } catch (error) {
      throw new DirectMessagesServiceRequestError(
        422,
        error instanceof Error ? error.message : "Write a message before sending.",
        { code: "DIRECT_MESSAGE_VALIDATION_FAILED", preflight: true },
      );
    }
    const wireContent =
      input.forwarded === true &&
      content.length + FORWARDED_MESSAGE_PREFIX.length <= DIRECT_MESSAGE_MAX_LENGTH
        ? `${FORWARDED_MESSAGE_PREFIX}${content}`
        : content;
    const response = await ApiService.apiFetch("/api/one/messages", {
      method: "POST",
      headers: authHeaders(input.idToken),
      body: JSON.stringify({
        content: wireContent,
        recipientPersonRef,
        ...(attachment ? { attachment } : {}),
        ...(input.replyToMessageId?.trim()
          ? { replyToMessageId: input.replyToMessageId.trim() }
          : {}),
        ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
      }),
    });
    const payload = await jsonOrThrow<{ conversation?: unknown; message?: unknown }>(
      response,
    );
    const conversation = parseConversation(payload.conversation);
    const message = parseMessage(payload.message);
    if (!conversation || !message || message.conversationId !== conversation.id) {
      throw new Error("The sent message could not be verified.");
    }
    return { conversation, message };
  }

  static async getAttachment(input: {
    idToken: string;
    conversationId: string;
    messageId: string;
    isEffectCurrent?: () => boolean;
  }): Promise<Blob> {
    const conversationId = String(input.conversationId || "").trim();
    const messageId = String(input.messageId || "").trim();
    if (!conversationId || !messageId) throw new Error("This attachment is no longer available.");
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/attachment`,
      { method: "GET", cache: "no-store", headers: authHeaders(input.idToken), responseType: "arraybuffer", isEffectCurrent: input.isEffectCurrent },
    );
    if (!response.ok) await jsonOrThrow(response);
    return response.blob();
  }

  static async acknowledgeDelivery(input: {
    idToken: string;
    conversationId: string;
    messageIds: string[];
    isEffectCurrent: () => boolean;
  }): Promise<void> {
    if (!input.conversationId.trim() || input.messageIds.length < 1 || input.messageIds.length > 100) throw new Error("Choose received messages.");
    const response = await ApiService.apiFetch(`/api/one/messages/conversations/${encodeURIComponent(input.conversationId)}/delivered`, {
      method: "POST", headers: authHeaders(input.idToken), isEffectCurrent: input.isEffectCurrent,
      body: JSON.stringify({ messageIds: input.messageIds }),
    });
    const result = await jsonOrThrow<{ deliveredCount?: unknown }>(response);
    if (!Number.isSafeInteger(result.deliveredCount) || Number(result.deliveredCount) < 0 || Number(result.deliveredCount) > input.messageIds.length) {
      throw new Error("Delivery could not be verified.");
    }
  }

  static async editMessage(input: {
    idToken: string;
    conversationId: string;
    messageId: string;
    content: string;
    forwarded?: boolean;
  }): Promise<DirectMessage> {
    const conversationId = String(input.conversationId || "").trim();
    const messageId = String(input.messageId || "").trim();
    if (!conversationId || !messageId) throw new Error("This message is no longer available.");
    const normalized = normalizeDirectMessageContent(input.content);
    const wireContent =
      input.forwarded === true &&
      normalized.length + FORWARDED_MESSAGE_PREFIX.length <= DIRECT_MESSAGE_MAX_LENGTH
        ? `${FORWARDED_MESSAGE_PREFIX}${normalized}`
        : normalized;
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: "PATCH",
        headers: authHeaders(input.idToken),
        body: JSON.stringify({ content: wireContent }),
      },
    );
    const payload = await jsonOrThrow<{ message?: unknown }>(response);
    const message = parseMessage(payload.message);
    if (!message || message.id !== messageId || message.conversationId !== conversationId) {
      throw new Error("The edited message could not be verified.");
    }
    return message;
  }

  static async deleteConversation(input: {
    idToken: string;
    conversationId: string;
  }): Promise<{ conversationId: string; deleted: true; scope: "me" }> {
    const conversationId = String(input.conversationId || "").trim();
    if (!conversationId) throw new Error("This chat is no longer available.");
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(conversationId)}`,
      { method: "DELETE", headers: authHeaders(input.idToken), cache: "no-store" },
    );
    const result = await jsonOrThrow<{ conversationId?: unknown; deleted?: unknown; scope?: unknown }>(response);
    if (result.conversationId !== conversationId || result.deleted !== true || result.scope !== "me") {
      throw new Error("The deleted chat could not be verified.");
    }
    return { conversationId, deleted: true, scope: "me" };
  }

  static async deleteMessage(input: {
    idToken: string;
    conversationId: string;
    messageId: string;
    scope: "me" | "everyone";
  }): Promise<{ scope: "me" | "everyone"; message: DirectMessage | null }> {
    const conversationId = String(input.conversationId || "").trim();
    const messageId = String(input.messageId || "").trim();
    if (!conversationId || !messageId) throw new Error("This message is no longer available.");
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}?scope=${input.scope}`,
      { method: "DELETE", headers: authHeaders(input.idToken) },
    );
    const payload = await jsonOrThrow<{ scope?: unknown; message?: unknown }>(response);
    const scope = payload.scope === "everyone" ? "everyone" : payload.scope === "me" ? "me" : null;
    if (!scope || scope !== input.scope) throw new Error("The deleted message could not be verified.");
    const message = payload.message == null ? null : parseMessage(payload.message);
    if ((payload.message != null && !message) || (scope === "everyone" && !message) ||
        (message && (message.id !== messageId || message.conversationId !== conversationId))) {
      throw new Error("The deleted message could not be verified.");
    }
    return { scope, message };
  }

  static async reactToMessage(input: {
    idToken: string;
    conversationId: string;
    messageId: string;
    emoji: string;
  }): Promise<DirectMessage> {
    const conversationId = String(input.conversationId || "").trim();
    const messageId = String(input.messageId || "").trim();
    const emoji = String(input.emoji || "").trim();
    if (!conversationId || !messageId || !emoji) throw new Error("This message is no longer available.");
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/reaction`,
      {
        method: "PUT",
        headers: authHeaders(input.idToken),
        body: JSON.stringify({ emoji }),
      },
    );
    const payload = await jsonOrThrow<{ message?: unknown }>(response);
    const message = parseMessage(payload.message);
    if (!message || message.id !== messageId || message.conversationId !== conversationId) {
      throw new Error("The reaction could not be verified.");
    }
    return message;
  }

  static async removeReaction(input: {
    idToken: string;
    conversationId: string;
    messageId: string;
    emoji: string;
  }): Promise<DirectMessage> {
    const conversationId = String(input.conversationId || "").trim();
    const messageId = String(input.messageId || "").trim();
    const emoji = String(input.emoji || "").trim();
    if (!conversationId || !messageId || !emoji) throw new Error("This message is no longer available.");
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/reaction`,
      { method: "DELETE", headers: authHeaders(input.idToken), body: JSON.stringify({ emoji }) },
    );
    const payload = await jsonOrThrow<{ message?: unknown }>(response);
    const message = parseMessage(payload.message);
    if (!message || message.id !== messageId || message.conversationId !== conversationId) {
      throw new Error("The reaction could not be verified.");
    }
    return message;
  }

  static async markConversationRead(input: {
    idToken: string;
    ownerUserId: string;
    conversationId: string;
    throughMessageId?: string;
    throughCreatedAt?: string;
  }): Promise<DirectMessageReadResult> {
    const conversationId = String(input.conversationId || "").trim();
    if (!conversationId) throw new Error("A conversation is required.");
    const { activeNotificationKeyId } = await import("@/lib/notifications/preview-keys");
    const keyId = activeNotificationKeyId(input.ownerUserId);
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(conversationId)}/read${input.throughMessageId ? `?throughMessageId=${encodeURIComponent(input.throughMessageId)}` : ""}`,
      {
        method: "POST",
        headers: authHeaders(input.idToken),
      },
    );
    const payload = parseDirectMessageReadReceipt(await jsonOrThrow(response));
    if (keyId) {
      const { ChatSystemNotifications } = await import("@/lib/notifications/chat-system-notifications");
      const cutoff = payload.readThroughCreatedAt ?? input.throughCreatedAt;
      const before = cutoff ? Date.parse(String(cutoff)) : NaN;
      const messageId = payload.readThroughMessageId ?? input.throughMessageId;
      // FCM timestamps have millisecond precision. A later unread message can
      // share the boundary's millisecond; clear the exact boundary event and
      // only strictly earlier milliseconds in the system tray.
      if (Number.isFinite(before)) await ChatSystemNotifications.clearRead({ threadId: conversationId, keyId,
        before: before - 1, badgeCount: payload.chatBadgeCount, badgeVersion: payload.chatBadgeVersion,
        ...(messageId ? { messageId: `direct-message:${messageId}` } : {}) });
    }
    return {
      readCount: payload.readCount,
      readAt: payload.readAt,
    };
  }

  static async updateConversationPreferences(input: {
    idToken: string;
    conversationId: string;
    muted?: boolean;
    favorite?: boolean;
    pinned?: boolean;
    archived?: boolean;
  }): Promise<DirectMessageConversationPreferences> {
    const conversationId = input.conversationId.trim();
    if (!conversationId) {
      throw new DirectMessagesServiceRequestError(422, "Select a conversation first.", {
        preflight: true,
      });
    }
    const body: Record<string, boolean> = {};
    if (typeof input.muted === "boolean") body.muted = input.muted;
    if (typeof input.favorite === "boolean") body.favorite = input.favorite;
    if (typeof input.pinned === "boolean") body.pinned = input.pinned;
    if (typeof input.archived === "boolean") body.archived = input.archived;
    if (!Object.keys(body).length) {
      throw new DirectMessagesServiceRequestError(422, "Choose a chat setting to update.", {
        preflight: true,
      });
    }
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(conversationId)}/preferences`,
      {
        method: "PATCH",
        cache: "no-store",
        headers: authHeaders(input.idToken),
        body: JSON.stringify(body),
      },
    );
    const payload = await jsonOrThrow<Record<string, unknown>>(response);
    return {
      conversationId: asTrimmedString(payload.conversationId) ?? conversationId,
      muted: payload.muted === true,
      favorite: payload.favorite === true,
      pinnedAt: asTrimmedString(payload.pinnedAt),
      archivedAt: asTrimmedString(payload.archivedAt),
      updatedAt: asTrimmedString(payload.updatedAt),
    };
  }

  /** Block a user from initiating direct messages or viewing messaging presence. */
  static async blockUser(input: {
    idToken: string;
    blockedUserId?: string;
    blockedPersonRef?: string;
  }): Promise<{ blocked?: boolean }> {
    const blockedUserId = String(input.blockedUserId || "").trim();
    const blockedPersonRef = String(input.blockedPersonRef || "").trim();
    if (!blockedUserId && !blockedPersonRef) {
      throw new Error("Unable to identify this person.");
    }
    const response = await ApiService.apiFetch("/api/one/messages/blocks", {
      method: "POST",
      headers: authHeaders(input.idToken),
      body: JSON.stringify({
        ...(blockedUserId ? { blockedUserId } : {}),
        ...(blockedPersonRef ? { blockedPersonRef } : {}),
      }),
    });
    return jsonOrThrow<{ blocked?: boolean }>(response);
  }

  /** Authenticated SSE stream; consumers re-fetch durable rows after every metadata event. */
  static openEvents(input: { idToken: string; signal?: AbortSignal }): Promise<Response> {
    return ApiService.apiFetchStream("/api/one/messages/events", {
      method: "GET",
      cache: "no-store",
      headers: authHeaders(input.idToken),
      signal: input.signal,
    });
  }
}
