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

/** The already-resolved answer for this unlocked session, or null. */
export function peekMemoryFormat(userId: string | null | undefined): MemoryFormat | null {
  return userId && known?.userId === userId && known.epoch === snapshotVaultSessionEpoch() ? known.format : null;
}

/** A stored v2 document settles the question, even when hosting cannot be read. */
export function noteStoredMemoryV2(userId: string): void {
  if (peekMemoryFormat(userId) === "v2") return;
  const epoch = snapshotVaultSessionEpoch();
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
        if (settled && status.deploymentTarget) known = { userId, epoch, format };
        else resolved = null;
        return format;
      })
      .catch((): MemoryFormat => {
        // Unknown hosting never replaces a stored document; ask again next time.
        if (resolved === entry) resolved = null;
        unread = { userId, epoch };
        return peekMemoryFormat(userId) ?? "v1";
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
