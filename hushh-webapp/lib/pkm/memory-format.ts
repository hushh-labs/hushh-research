/**
 * Which long-term memory format an owner uses. Hussh Shared owners use the one
 * paged memory.md (v2); Private Pod owners keep the classic document (v1).
 * Resolved once per unlocked vault session.
 */
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type MemoryFormat = "v1" | "v2";
let resolved: { userId: string; epoch: number; format: Promise<MemoryFormat> } | null = null;

export function resolveMemoryFormat(userId: string): Promise<MemoryFormat> {
  const epoch = snapshotVaultSessionEpoch();
  if (resolved?.userId === userId && resolved.epoch === epoch) return resolved.format;
  const entry = {
    userId, epoch,
    format: import("@/lib/services/private-agent-specialist-chat")
      .then(({ ownerContentIsPrivate }) => ownerContentIsPrivate())
      .then((isPrivate): MemoryFormat => (isPrivate ? "v1" : "v2"))
      .catch((): MemoryFormat => {
        // Unknown hosting never replaces a stored document; ask again next time.
        if (resolved === entry) resolved = null;
        return "v1";
      }),
  };
  resolved = entry;
  return entry.format;
}
