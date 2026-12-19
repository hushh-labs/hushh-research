import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";

export type CircleChatBookmarks = {
  starredMessageIds: string[];
  pinnedMessageId: string | null;
  updatedAt: string;
};

export const EMPTY_CIRCLE_CHAT_BOOKMARKS: CircleChatBookmarks = {
  starredMessageIds: [],
  pinnedMessageId: null,
  updatedAt: "",
};

const MAX_STARRED_PER_CIRCLE = 200;

function isValidVaultKey(vaultKey: string | null | undefined): vaultKey is string {
  return Boolean(vaultKey && /^[a-f0-9]{64}$/i.test(vaultKey));
}

export function circleBookmarkResourceKey(circleId: string): string {
  return `circle-chat:bookmarks:v1:${circleId}`;
}

export function normalizeCircleChatBookmarks(raw: unknown): CircleChatBookmarks {
  if (!raw || typeof raw !== "object") return EMPTY_CIRCLE_CHAT_BOOKMARKS;
  const candidate = raw as Partial<CircleChatBookmarks>;
  const starred = Array.isArray(candidate.starredMessageIds)
    ? Array.from(
        new Set(
          candidate.starredMessageIds.filter(
            (id): id is string => typeof id === "string" && id.trim().length > 0,
          ),
        ),
      ).slice(0, MAX_STARRED_PER_CIRCLE)
    : [];
  const pinned =
    typeof candidate.pinnedMessageId === "string" && candidate.pinnedMessageId.trim().length > 0
      ? candidate.pinnedMessageId
      : null;
  const updatedAt = typeof candidate.updatedAt === "string" ? candidate.updatedAt : "";
  return { starredMessageIds: starred, pinnedMessageId: pinned, updatedAt };
}

export function toggleCircleStarredMessage(
  current: CircleChatBookmarks,
  messageId: string,
  nowIso: string = new Date().toISOString(),
): CircleChatBookmarks {
  const exists = current.starredMessageIds.includes(messageId);
  const nextStarred = exists
    ? current.starredMessageIds.filter((id) => id !== messageId)
    : [messageId, ...current.starredMessageIds].slice(0, MAX_STARRED_PER_CIRCLE);
  return { ...current, starredMessageIds: nextStarred, updatedAt: nowIso };
}

export function toggleCirclePinnedMessage(
  current: CircleChatBookmarks,
  messageId: string,
  nowIso: string = new Date().toISOString(),
): CircleChatBookmarks {
  return {
    ...current,
    pinnedMessageId: current.pinnedMessageId === messageId ? null : messageId,
    updatedAt: nowIso,
  };
}

export function clearCircleMessageFromBookmarks(
  current: CircleChatBookmarks,
  messageId: string,
  nowIso: string = new Date().toISOString(),
): CircleChatBookmarks {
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

export async function loadCircleChatBookmarks(params: {
  ownerId: string;
  circleId: string;
  vaultKey: string | null | undefined;
  isCurrent?: () => boolean;
}): Promise<CircleChatBookmarks> {
  if (!params.ownerId || !params.circleId || !isValidVaultKey(params.vaultKey)) {
    return EMPTY_CIRCLE_CHAT_BOOKMARKS;
  }
  try {
    const result = await SecureDurableResourceService.read<CircleChatBookmarks>(
      params.ownerId,
      circleBookmarkResourceKey(params.circleId),
      params.vaultKey,
      params.isCurrent,
    );
    return result ? normalizeCircleChatBookmarks(result.value) : EMPTY_CIRCLE_CHAT_BOOKMARKS;
  } catch {
    return EMPTY_CIRCLE_CHAT_BOOKMARKS;
  }
}

export async function saveCircleChatBookmarks(params: {
  ownerId: string;
  circleId: string;
  vaultKey: string | null | undefined;
  bookmarks: CircleChatBookmarks;
  isCurrent?: () => boolean;
}): Promise<boolean> {
  if (!params.ownerId || !params.circleId || !isValidVaultKey(params.vaultKey)) {
    return false;
  }
  try {
    const key = circleBookmarkResourceKey(params.circleId);
    const version = await SecureDurableResourceService.version(params.ownerId, key);
    if (params.isCurrent && !params.isCurrent()) return false;
    await SecureDurableResourceService.write({
      userId: params.ownerId,
      resourceKey: key,
      vaultKey: params.vaultKey,
      value: normalizeCircleChatBookmarks(params.bookmarks),
      expected: version,
      isCurrent: params.isCurrent ?? (() => true),
    });
    return true;
  } catch {
    return false;
  }
}
