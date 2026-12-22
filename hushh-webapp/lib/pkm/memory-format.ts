/**
 * Which long-term memory format an owner uses. Confidential Sandbox owners use
 * the one paged memory.md (v2); own-cloud owners keep the classic document (v1).
 * An owner who already has a stored v2 document keeps it wherever they run.
 * Resolved once per unlocked vault session.
 */
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type MemoryFormat = "v1" | "v2";
let known: { userId: string; epoch: number; format: MemoryFormat } | null = null;
/** The last lookup failed, so a "v1" answer is only a guess. */
let unread: { userId: string; epoch: number } | null = null;
let resolved: { userId: string; epoch: number; format: Promise<MemoryFormat> } | null = null;
/**
 * Owners known to have a stored v2 document or an ACE Confidential Sandbox.
 * Survives transient pod-restart routing errors so a restarting pod never
 * silently degrades an owner to legacy v1. Cleared only on authoritative v1.
 */
const stickyV2Owners = new Set<string>();
const STICKY_V2_STORAGE_PREFIX = "hussh:memory_format_v2:";

function readStickyV2Storage(userId: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(`${STICKY_V2_STORAGE_PREFIX}${userId}`) === "v2";
  } catch {
    return false;
  }
}

function writeStickyV2Storage(userId: string, sticky: boolean): void {
  if (typeof window === "undefined") return;
  try {
    const storageKey = `${STICKY_V2_STORAGE_PREFIX}${userId}`;
    if (sticky) window.sessionStorage.setItem(storageKey, "v2");
    else window.sessionStorage.removeItem(storageKey);
  } catch {
    // Storage unavailable (private mode / restricted WebView); RAM set still holds it.
  }
}

export function hasStickyMemoryV2(userId: string | null | undefined): boolean {
  if (!userId) return false;
  if (stickyV2Owners.has(userId)) return true;
  if (readStickyV2Storage(userId)) {
    stickyV2Owners.add(userId);
    return true;
  }
  return false;
}

export function clearStickyMemoryV2(userId: string): void {
  stickyV2Owners.delete(userId);
  writeStickyV2Storage(userId, false);
}

function markStickyMemoryV2(userId: string): void {
  stickyV2Owners.add(userId);
  writeStickyV2Storage(userId, true);
}

/** The already-resolved answer for this unlocked session, or null. */
export function peekMemoryFormat(userId: string | null | undefined): MemoryFormat | null {
  return userId && known?.userId === userId && known.epoch === snapshotVaultSessionEpoch() ? known.format : null;
}

/** A stored v2 document settles the question, even when hosting cannot be read. */
export function noteStoredMemoryV2(userId: string): void {
  markStickyMemoryV2(userId);
  const epoch = snapshotVaultSessionEpoch();
  if (unread?.userId === userId && unread.epoch === epoch) unread = null;
  if (peekMemoryFormat(userId) === "v2") return;
  known = { userId, epoch, format: "v2" };
  resolved = { userId, epoch, format: Promise.resolve("v2") };
}

export function resolveMemoryFormat(userId: string): Promise<MemoryFormat> {
  const epoch = snapshotVaultSessionEpoch();
  if (resolved?.userId === userId && resolved.epoch === epoch) return resolved.format;
  const entry = {
    userId, epoch,
    format: import("@/lib/services/api-service")
      .then(({ ApiService }) => ApiService.getPersonalAgentStatusForRouting())
      .then((status): MemoryFormat => {
        const settled = status.hostingMode === "hussh_pods" || status.hostingMode === "byoc";
        const format = status.hostingMode === "hussh_pods" && status.deploymentTarget === "ace" ? "v2" : "v1";
        if (resolved !== entry) return peekMemoryFormat(userId) ?? format;
        unread = null;
        // An agent that is still being set up has no final answer yet; ask again next time.
        if (settled && status.deploymentTarget) {
          known = { userId, epoch, format };
          if (format === "v2") markStickyMemoryV2(userId);
          else clearStickyMemoryV2(userId);
        } else {
          resolved = null;
        }
        return format;
      })
      .catch((): MemoryFormat => {
        // Unknown hosting never replaces a stored document; ask again next time.
        // Keep v2 sticky across transient pod-restart errors so we never degrade to v1.
        if (resolved === entry) resolved = null;
        unread = { userId, epoch };
        return peekMemoryFormat(userId) ?? (hasStickyMemoryV2(userId) ? "v2" : "v1");
      }),
  };
  resolved = entry;
  return entry.format;
}

/** For chat saves: null when the format could not be read, so the caller waits instead of guessing. */
export async function resolveMemoryFormatForSaving(userId: string): Promise<MemoryFormat | null> {
  const format = await resolveMemoryFormat(userId);
  if (peekMemoryFormat(userId)) return format;
  return unread?.userId === userId && unread.epoch === snapshotVaultSessionEpoch() ? null : format;
}
