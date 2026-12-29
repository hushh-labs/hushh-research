"use client";

import { v5 as uuidv5 } from "uuid";
import { isDurableAgentConversationId } from "@/lib/agent/agent-chat-turn-watch";

// A tab remembers only the opaque route. Unlock and owner-checked history
// loading still decide whether there is a conversation to display.
const selectedByOwner = new Map<string, string | null>();
const STORAGE_PREFIX = "hushh:one:active-chat:";
const selectionKey = (ownerId: string) =>
  `${STORAGE_PREFIX}v2:${uuidv5(STORAGE_PREFIX + ownerId, uuidv5.URL)}`;

export function selectedInAppChat(ownerId: string): string | null {
  if (typeof window === "undefined" || !ownerId.trim()) return null;
  if (selectedByOwner.has(ownerId)) return selectedByOwner.get(ownerId) ?? null;
  try {
    const key = selectionKey(ownerId);
    const pointer = window.sessionStorage.getItem(key);
    const selected = pointer && isDurableAgentConversationId(pointer) ? pointer : null;
    if (pointer !== selected) window.sessionStorage.removeItem(key);
    selectedByOwner.set(ownerId, selected);
    return selected;
  } catch {
    return null;
  }
}

export function rememberInAppChat(ownerId: string, conversationId: string | null): void {
  if (typeof window === "undefined" || !ownerId.trim()) return;
  selectedByOwner.set(ownerId, conversationId);
  try {
    const key = selectionKey(ownerId);
    // Local placeholders and notification slugs must never enter storage.
    if (conversationId && isDurableAgentConversationId(conversationId)) {
      window.sessionStorage.setItem(key, conversationId);
    } else {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // A restricted tab can still navigate using its in-memory selection.
  }
}

export function clearInAppChatSelection(ownerId?: string): void {
  if (ownerId) selectedByOwner.set(ownerId, null);
  else selectedByOwner.clear();
  if (typeof window === "undefined") return;
  try {
    const storage = window.sessionStorage;
    if (ownerId) {
      storage.removeItem(selectionKey(ownerId));
      // Retire the legacy raw-owner key without reading its contents.
      storage.removeItem(`${STORAGE_PREFIX}${ownerId}`);
      return;
    }
    for (let idx = storage.length - 1; idx >= 0; idx -= 1) {
      const key = storage.key(idx);
      if (key?.startsWith(STORAGE_PREFIX)) storage.removeItem(key);
    }
  } catch {
    // The in-memory selection was already cleared.
  }
}
