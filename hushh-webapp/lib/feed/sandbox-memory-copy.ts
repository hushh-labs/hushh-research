// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * For you reads the Private Sandbox's sealed copy of memory.md. Every memory save
 * refreshes that copy, but a sandbox that was replaced or never received one has
 * none, and then makes no cards. After the app asks for today's cards, this looks
 * once: if the run found no copy, it sends the current memory.md and asks again.
 * At most once per owner per page load.
 */

import { loadMarkdownMemory } from "@/lib/pkm/markdown-memory";
import { isMemoryV2Markdown } from "@/lib/pkm/memory-v2";
import { getPodForYou, refreshPodForYou } from "@/lib/services/pod-feed-for-you";

/** A run without a copy ends at once; this is ample for it to be recorded. */
const CHECK_AFTER_MS = 6_000;

export type SandboxCopyOutcome = "restored" | "present" | "skipped" | "failed";

const tried = new Set<string>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function restoreSandboxMemoryCopy(
  session: { userId: string; vaultKey: string; vaultOwnerToken: string; isCurrent: () => boolean },
  options: { wait?: (ms: number) => Promise<unknown> } = {},
): Promise<SandboxCopyOutcome> {
  const { userId, isCurrent } = session;
  if (tried.has(userId)) return "skipped";
  await (options.wait ?? sleep)(CHECK_AFTER_MS);
  if (!isCurrent()) return "skipped";
  const seen = await getPodForYou(isCurrent).catch(() => null);
  if (!seen || seen.running || seen.status !== "no_memory") return "present";
  tried.add(userId);
  const memory = await loadMarkdownMemory(session).catch(() => null);
  if (!memory || !isMemoryV2Markdown(memory.markdown) || !isCurrent()) return "skipped";
  const { syncMemoryDocumentToPod } = await import("@/lib/services/pod-memory-document-sync");
  const stored = await syncMemoryDocumentToPod({
    userId, markdown: memory.markdown, updatedAt: memory.updatedAt,
    ...(memory.provenance ? { provenance: memory.provenance } : {}),
    pageSensitivity: memory.pageSensitivity ?? {},
  }).catch(() => false);
  if (!stored || !isCurrent()) return "failed";
  await refreshPodForYou(isCurrent).catch(() => null);
  return "restored";
}

/** Tests only. */
export function resetSandboxMemoryCopyForTests(): void {
  tried.clear();
}
