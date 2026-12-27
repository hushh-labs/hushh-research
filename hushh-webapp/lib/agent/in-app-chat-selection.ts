"use client";

// A selection belongs to the running view. A reload starts at Main, while a
// deliberate in-app open (including a notification) can still select a thread.
const selectedByOwner = new Map<string, string>();
const STORAGE_PREFIX = "hushh:one:active-chat:";

export function selectedInAppChat(ownerId: string): string | null {
  return selectedByOwner.get(ownerId) ?? null;
}

export function rememberInAppChat(ownerId: string, conversationId: string | null): void {
  if (typeof window === "undefined") return;
  if (conversationId) selectedByOwner.set(ownerId, conversationId);
  else selectedByOwner.delete(ownerId);
}

export function clearInAppChatSelection(ownerId?: string): void {
  if (ownerId) selectedByOwner.delete(ownerId);
  else selectedByOwner.clear();
  // Retire selections left in this tab by older clients, without touching
  // encrypted history or another owner's selection.
  if (typeof window === "undefined") return;
  try {
    const storage = window.sessionStorage;
    if (ownerId) {
      storage.removeItem(`${STORAGE_PREFIX}${ownerId}`);
      return;
    }
    for (let idx = storage.length - 1; idx >= 0; idx -= 1) {
      const key = storage.key(idx);
      if (key?.startsWith(STORAGE_PREFIX)) storage.removeItem(key);
    }
  } catch {
    // Storage may be restricted. No selection is ever read from it.
  }
}
