import type { DirectMessageConversation } from "@/lib/services/direct-messages-service";

export type InboxOrganizationView<T extends DirectMessageConversation = DirectMessageConversation> = {
  visible: T[];
  archivedCount: number;
};

function timestampValue(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Partition conversations into active vs archived and place pinned chats at the top
 * of the active inbox ordered by most recently pinned first, preserving server
 * recency ordering within unpinned conversations.
 */
export function partitionAndSortInboxConversations<T extends DirectMessageConversation>(
  conversations: readonly T[],
  options: { showArchived: boolean; searching: boolean },
): InboxOrganizationView<T> {
  let archivedCount = 0;
  const archived: T[] = [];
  const activePinned: T[] = [];
  const activeRegular: T[] = [];

  for (const conversation of conversations) {
    if (conversation.archivedAt) {
      archivedCount += 1;
      archived.push(conversation);
    } else if (conversation.pinnedAt) {
      activePinned.push(conversation);
    } else {
      activeRegular.push(conversation);
    }
  }

  activePinned.sort((a, b) => timestampValue(b.pinnedAt) - timestampValue(a.pinnedAt));

  if (options.searching) {
    return {
      visible: [...activePinned, ...activeRegular, ...archived],
      archivedCount,
    };
  }

  return {
    visible: options.showArchived ? archived : [...activePinned, ...activeRegular],
    archivedCount,
  };
}

export function applyConversationPreferenceUpdate<T extends DirectMessageConversation>(
  conversations: readonly T[],
  conversationId: string,
  patch: { pinnedAt?: string | null; archivedAt?: string | null },
): T[] {
  return conversations.map((item) =>
    item.id === conversationId
      ? {
          ...item,
          ...(patch.pinnedAt !== undefined ? { pinnedAt: patch.pinnedAt } : {}),
          ...(patch.archivedAt !== undefined ? { archivedAt: patch.archivedAt } : {}),
        }
      : item,
  );
}
