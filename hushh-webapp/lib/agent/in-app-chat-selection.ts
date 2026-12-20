"use client";

// In-memory selection for the running app launch, with reload-only sessionStorage
// restoration so an explicit browser refresh (F5) resumes the exact active thread
// while a cold app launch starts fresh on the canonical Main chat.
const selectedByOwner = new Map<string, string | null>();
const STORAGE_PREFIX = "hushh:one:active-chat:";

function isBrowserReloadNavigation(): boolean {
  if (typeof window === "undefined" || typeof window.performance?.getEntriesByType !== "function") {
    return false;
  }
  try {
    const entries = window.performance.getEntriesByType("navigation");
    const first = entries?.[0] as PerformanceNavigationTiming | undefined;
    return first?.type === "reload";
  } catch {
    return false;
  }
}

function readSessionSelection(ownerId: string): string | null | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.sessionStorage?.getItem(`${STORAGE_PREFIX}${ownerId}`);
    return raw === null || raw === undefined ? undefined : raw || null;
  } catch {
    return undefined;
  }
}

function writeSessionSelection(ownerId: string, conversationId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (conversationId) {
      window.sessionStorage?.setItem(`${STORAGE_PREFIX}${ownerId}`, conversationId);
    } else {
      window.sessionStorage?.removeItem(`${STORAGE_PREFIX}${ownerId}`);
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function selectedInAppChat(ownerId: string): string | null {
  if (typeof window === "undefined") return null;
  if (selectedByOwner.has(ownerId)) {
    return selectedByOwner.get(ownerId) ?? null;
  }
  if (isBrowserReloadNavigation()) {
    const persisted = readSessionSelection(ownerId);
    if (persisted !== undefined) {
      selectedByOwner.set(ownerId, persisted);
      return persisted;
    }
  }
  return null;
}

export function rememberInAppChat(ownerId: string, conversationId: string | null): void {
  if (typeof window === "undefined") return;
  selectedByOwner.set(ownerId, conversationId);
  writeSessionSelection(ownerId, conversationId);
}

export function clearInAppChatSelection(ownerId?: string): void {
  if (ownerId) {
    selectedByOwner.delete(ownerId);
    writeSessionSelection(ownerId, null);
    return;
  }
  selectedByOwner.clear();
  if (typeof window !== "undefined") {
    try {
      const storage = window.sessionStorage;
      if (storage) {
        for (let idx = storage.length - 1; idx >= 0; idx -= 1) {
          const key = storage.key(idx);
          if (key?.startsWith(STORAGE_PREFIX)) storage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage restrictions.
    }
  }
}
