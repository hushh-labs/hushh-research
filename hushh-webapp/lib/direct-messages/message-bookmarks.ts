import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";

export type ConversationBookmarks = {
  starredMessageIds: string[];
  pinnedMessageId: string | null;
  updatedAt: string;
};

export const EMPTY_CONVERSATION_BOOKMARKS: ConversationBookmarks = {
  starredMessageIds: [],
  pinnedMessageId: null,
  updatedAt: "",
};

const MAX_STARRED_PER_CONVERSATION = 200;

function isValidVaultKey(vaultKey: string | null | undefined): vaultKey is string {
  return Boolean(vaultKey && /^[a-f0-9]{64}$/i.test(vaultKey));
}

export function bookmarkResourceKey(conversationId: string): string {
  return `direct-messages:bookmarks:v1:${conversationId}`;
}

export function normalizeConversationBookmarks(raw: unknown): ConversationBookmarks {
  if (!raw || typeof raw !== "object") return EMPTY_CONVERSATION_BOOKMARKS;
  const candidate = raw as Partial<ConversationBookmarks>;
  const starred = Array.isArray(candidate.starredMessageIds)
    ? Array.from(
        new Set(
          candidate.starredMessageIds.filter(
            (id): id is string => typeof id === "string" && id.trim().length > 0,
          ),
        ),
      ).slice(0, MAX_STARRED_PER_CONVERSATION)
    : [];
  const pinned =
    typeof candidate.pinnedMessageId === "string" && candidate.pinnedMessageId.trim().length > 0
      ? candidate.pinnedMessageId
      : null;
  const updatedAt = typeof candidate.updatedAt === "string" ? candidate.updatedAt : "";
  return { starredMessageIds: starred, pinnedMessageId: pinned, updatedAt };
}

export function toggleStarredMessage(
  current: ConversationBookmarks,
  messageId: string,
  nowIso: string = new Date().toISOString(),
): ConversationBookmarks {
  const exists = current.starredMessageIds.includes(messageId);
  const nextStarred = exists
    ? current.starredMessageIds.filter((id) => id !== messageId)
    : [messageId, ...current.starredMessageIds].slice(0, MAX_STARRED_PER_CONVERSATION);
  return {
    ...current,
    starredMessageIds: nextStarred,
    updatedAt: nowIso,
  };
}

export function togglePinnedMessage(
  current: ConversationBookmarks,
  messageId: string,
  nowIso: string = new Date().toISOString(),
): ConversationBookmarks {
  return {
    ...current,
    pinnedMessageId: current.pinnedMessageId === messageId ? null : messageId,
    updatedAt: nowIso,
  };
}

export function clearMessageFromBookmarks(
  current: ConversationBookmarks,
  messageId: string,
  nowIso: string = new Date().toISOString(),
): ConversationBookmarks {
  const hadStar = current.starredMessageIds.includes(messageId);
  const hadPin = current.pinnedMessageId === messageId;
  if (!hadStar && !hadPin) return current;
  return {
    starredMessageIds: hadStar
      ? current.starredMessageIds.filter((id) => id !== messageId)
      : current.starredMessageIds,
    pinnedMessageId: hadPin ? null : current.pinnedMessageId,
    updatedAt: nowIso,
  };
}

/**
 * Load owner-encrypted Starred and Pinned message bookmarks for one conversation.
 * Returns empty bookmarks safely when vault is locked or storage is unavailable.
 */
export async function loadConversationBookmarks(params: {
  ownerId: string;
  conversationId: string;
  vaultKey: string | null | undefined;
  isCurrent?: () => boolean;
}): Promise<ConversationBookmarks> {
  if (!params.ownerId || !params.conversationId || !isValidVaultKey(params.vaultKey)) {
    return EMPTY_CONVERSATION_BOOKMARKS;
  }
  try {
    const result = await SecureDurableResourceService.read<ConversationBookmarks>(
      params.ownerId,
      bookmarkResourceKey(params.conversationId),
      params.vaultKey,
      params.isCurrent,
    );
    return result ? normalizeConversationBookmarks(result.value) : EMPTY_CONVERSATION_BOOKMARKS;
  } catch {
    return EMPTY_CONVERSATION_BOOKMARKS;
  }
}

/**
 * Persist owner-encrypted Starred and Pinned message bookmarks for one conversation.
 * Never writes plaintext to localStorage or unencrypted IndexedDB.
 */
export async function saveConversationBookmarks(params: {
  ownerId: string;
  conversationId: string;
  vaultKey: string | null | undefined;
  bookmarks: ConversationBookmarks;
  isCurrent?: () => boolean;
}): Promise<boolean> {
  if (!params.ownerId || !params.conversationId || !isValidVaultKey(params.vaultKey)) {
    return false;
  }
  try {
    const key = bookmarkResourceKey(params.conversationId);
    const version = await SecureDurableResourceService.version(params.ownerId, key);
    if (params.isCurrent && !params.isCurrent()) return false;
    await SecureDurableResourceService.write({
      userId: params.ownerId,
      resourceKey: key,
      vaultKey: params.vaultKey,
      value: normalizeConversationBookmarks(params.bookmarks),
      expected: version,
      isCurrent: params.isCurrent ?? (() => true),
    });
    return true;
  } catch {
    return false;
  }
}
