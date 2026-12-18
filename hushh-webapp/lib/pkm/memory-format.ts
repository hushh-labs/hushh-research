/**
 * Which long-term memory format an owner uses. Hussh Shared owners use the one
 * paged memory.md (v2); Private Pod owners keep the classic document (v1).
 * Resolved once per unlocked vault session.
 */
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type MemoryFormat = "v1" | "v2";
let known: { userId: string; epoch: number; format: MemoryFormat } | null = null;
let resolved: { userId: string; epoch: number; format: Promise<MemoryFormat> } | null = null;

/** The already-resolved answer for this unlocked session, or null. */
export function peekMemoryFormat(userId: string | null | undefined): MemoryFormat | null {
  return userId && known?.userId === userId && known.epoch === snapshotVaultSessionEpoch() ? known.format : null;
}

export function resolveMemoryFormat(userId: string): Promise<MemoryFormat> {
  const epoch = snapshotVaultSessionEpoch();
  if (resolved?.userId === userId && resolved.epoch === epoch) return resolved.format;
  const entry = {
    userId, epoch,
    format: import("@/lib/services/private-agent-specialist-chat")
      .then(({ ownerContentIsPrivate }) => ownerContentIsPrivate())
      .then((isPrivate): MemoryFormat => {
        const format = isPrivate ? "v1" : "v2";
        if (resolved === entry) known = { userId, epoch, format };
        return format;
      })
      .catch((): MemoryFormat => {
        // Unknown hosting never replaces a stored document; ask again next time.
        if (resolved === entry) resolved = null;
        return "v1";
      }),
  };
  resolved = entry;
  return entry.format;
}
