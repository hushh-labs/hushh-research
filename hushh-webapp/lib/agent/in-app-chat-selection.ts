"use client";

import { v5 as uuidv5 } from "uuid";
import { isDurableAgentConversationId } from "@/lib/agent/agent-chat-turn-watch";

// A tab remembers only the opaque route (a durable conversation ID or the
// explicit-new sentinel). Unlock and owner-checked history loading still
// decide whether there is a conversation to display.
type StoredChatSelection =
  | { kind: "conversation"; id: string }
  | { kind: "new" }
  | null;

const selectedByOwner = new Map<string, StoredChatSelection>();
const STORAGE_PREFIX = "hushh:one:active-chat:";
const NEW_CHAT_SENTINEL = "__new__";
const selectionKey = (ownerId: string) =>
  `${STORAGE_PREFIX}v2:${uuidv5(STORAGE_PREFIX + ownerId, uuidv5.URL)}`;

function readSelection(ownerId: string): StoredChatSelection {
  if (typeof window === "undefined" || !ownerId.trim()) return null;
  if (selectedByOwner.has(ownerId)) return selectedByOwner.get(ownerId) ?? null;
  try {
    const key = selectionKey(ownerId);
    const pointer = window.sessionStorage.getItem(key);
    let selected: StoredChatSelection = null;
    if (pointer === NEW_CHAT_SENTINEL) {
      selected = { kind: "new" };
    } else if (pointer && isDurableAgentConversationId(pointer)) {
      selected = { kind: "conversation", id: pointer };
    } else if (pointer !== null) {
      window.sessionStorage.removeItem(key);
    }
    selectedByOwner.set(ownerId, selected);
    return selected;
  } catch {
    return null;
  }
}

export function selectedInAppChat(ownerId: string): string | null {
  const selection = readSelection(ownerId);
  return selection?.kind === "conversation" ? selection.id : null;
}

export function isInAppNewChatSelected(ownerId: string): boolean {
  return readSelection(ownerId)?.kind === "new";
}

export function rememberInAppChat(ownerId: string, conversationId: string | null): void {
  if (typeof window === "undefined" || !ownerId.trim()) return;
  const normalized = typeof conversationId === "string" && conversationId.trim()
    ? conversationId.trim()
    : null;
  selectedByOwner.set(
    ownerId,
    normalized ? { kind: "conversation", id: normalized } : null,
  );
  try {
    const key = selectionKey(ownerId);
    // Local placeholders and notification slugs must never enter storage.
    if (normalized && isDurableAgentConversationId(normalized)) {
      window.sessionStorage.setItem(key, normalized);
    } else {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // A restricted tab can still navigate using its in-memory selection.
  }
}

export function rememberInAppNewChat(ownerId: string): void {
  if (typeof window === "undefined" || !ownerId.trim()) return;
  selectedByOwner.set(ownerId, { kind: "new" });
  try {
    window.sessionStorage.setItem(selectionKey(ownerId), NEW_CHAT_SENTINEL);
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
