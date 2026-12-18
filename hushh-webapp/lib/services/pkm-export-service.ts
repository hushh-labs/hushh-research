"use client";

/**
 * Download Memory: the owner's long-term memory as one readable memory.md.
 *
 * Reads only the memory document, decrypted on this device with the vault
 * unlocked. It is not an account backup: other saved areas, connected accounts
 * and encrypted history are not part of this file.
 */

import { loadMarkdownMemory } from "@/lib/pkm/markdown-memory";
import { downloadFileBlob } from "@/lib/utils/native-download";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";

export const MEMORY_FILENAME = "memory.md";

export class MemoryExportUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryExportUnavailableError";
  }
}

type MemoryExportOptions = {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  isEffectCurrent?: () => boolean;
};

function memoryExportGuard(params: MemoryExportOptions): () => void {
  const owner = snapshotValidatedAuthSessionOwner();
  const epoch = snapshotVaultSessionEpoch();
  return () => {
    if (!owner || owner.userId !== params.userId || !isValidatedAuthSessionOwnerCurrent(owner) ||
      !isVaultSessionEpochCurrent(epoch) || params.isEffectCurrent?.() === false)
      throw new DOMException("The export request expired.", "AbortError");
  };
}

export const PkmExportService = {
  /**
   * On a phone this goes through the share sheet, and the guarded file handoff
   * only reports success once that sheet accepts the file.
   */
  async downloadMemoryExport(
    params: MemoryExportOptions,
  ): Promise<{ saved: boolean; empty: boolean; filename: string }> {
    if (!params.userId) throw new MemoryExportUnavailableError("Sign in first.");
    if (!params.vaultKey || !params.vaultOwnerToken)
      throw new MemoryExportUnavailableError("Unlock your vault first.");
    const requireCurrent = memoryExportGuard(params);
    requireCurrent();
    const source = { userId: params.userId, vaultKey: params.vaultKey, vaultOwnerToken: params.vaultOwnerToken };
    const memory = await loadMarkdownMemory({ ...source, forceRefresh: true });
    requireCurrent();
    if (!memory) throw new MemoryExportUnavailableError("Your memory could not be opened.");
    if (!memory.markdown.trim()) return { saved: false, empty: true, filename: MEMORY_FILENAME };
    const saved = await downloadFileBlob(
      new Blob([memory.markdown], { type: "text/markdown;charset=utf-8" }),
      MEMORY_FILENAME,
      () => {
        try { requireCurrent(); return true; } catch { return false; }
      },
    );
    return { saved, empty: false, filename: MEMORY_FILENAME };
  },
};
