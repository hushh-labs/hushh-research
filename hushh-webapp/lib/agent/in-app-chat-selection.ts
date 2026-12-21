"use client";

// In-memory selection for the running app launch, with reload-scoped sessionStorage
// restoration so a full browser refresh (including a reload -> vault unlock bounce)
// resumes the exact active thread while a cold app launch starts fresh on Main.
const selectedByOwner = new Map<string, string | null>();
const STORAGE_PREFIX = "hushh:one:active-chat:";
const RELOAD_MARKER_KEY = "hushh:one:active-chat:reload-at";
// Covers full page refresh + vault passcode unlock before Chat mounts again.
const RELOAD_MARKER_MAX_AGE_MS = 5 * 60_000;
let unloadListenerBound = false;

function isBrowserReloadNavigation(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    if (typeof window.performance?.getEntriesByType === "function") {
      const entries = window.performance.getEntriesByType("navigation");
      const first = entries?.[0] as PerformanceNavigationTiming | undefined;
      if (first?.type === "reload") return true;
    }
    const legacyNav = (window.performance as Performance & { navigation?: { type?: number } })
      ?.navigation;
    if (legacyNav?.type === 1) return true;
  } catch {
    return false;
  }
  return false;
}

function hasRecentSameTabReloadMarker(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.sessionStorage?.getItem(RELOAD_MARKER_KEY);
    if (!raw) return false;
    const stampedAt = Number(raw);
    if (!Number.isFinite(stampedAt)) return false;
    const age = Date.now() - stampedAt;
    if (age >= 0 && age <= RELOAD_MARKER_MAX_AGE_MS) {
      return true;
    }
    window.sessionStorage?.removeItem(RELOAD_MARKER_KEY);
    return false;
  } catch {
    return false;
  }
}

function markSameTabReload(): void {
  if (typeof window === "undefined") return;
  try {
    let hasPersistedSelection = false;
    const storage = window.sessionStorage;
    if (storage) {
      for (let idx = 0; idx < storage.length; idx += 1) {
        const key = storage.key(idx);
        if (key && key.startsWith(STORAGE_PREFIX) && key !== RELOAD_MARKER_KEY) {
          hasPersistedSelection = true;
          break;
        }
      }
      if (hasPersistedSelection) {
        storage.setItem(RELOAD_MARKER_KEY, String(Date.now()));
      } else {
        storage.removeItem(RELOAD_MARKER_KEY);
      }
    }
  } catch {
    // Ignore storage restrictions.
  }
}

function ensureReloadListener(): void {
  if (typeof window === "undefined" || unloadListenerBound) return;
  unloadListenerBound = true;
  window.addEventListener("pagehide", markSameTabReload);
  window.addEventListener("beforeunload", markSameTabReload);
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
      ensureReloadListener();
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
  if (isBrowserReloadNavigation() || hasRecentSameTabReloadMarker()) {
    const persisted = readSessionSelection(ownerId);
    if (persisted !== undefined) {
      selectedByOwner.set(ownerId, persisted);
      ensureReloadListener();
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
        storage.removeItem(RELOAD_MARKER_KEY);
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
