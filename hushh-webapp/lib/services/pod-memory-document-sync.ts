// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Keeps the sandbox's sealed, read-only copy of memory.md current
 * (`PUT /api/one/pod/memory/document`), so scheduled tasks and voice can use
 * what the owner sees while the vault is locked. The encrypted document in the
 * vault stays the only original: this copy is never read back into the app.
 */

import { isFirebaseSessionOwnerCurrent } from "@/lib/auth/firebase-session-owner";
import { snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

const TIMEOUT_MS = 10_000;

type Copy = { markdown: string; updatedAt: string };
type Sync = { current: () => boolean; running: Promise<void> | null; wanted: Copy | null; stored: string | null };
// Only one signed-in owner can save in this browser context.
let sync: (Sync & { userId: string }) | null = null;

async function put(state: Sync, body: { markdown: string | null; updatedAt: string }): Promise<Response> {
  return ApiService.ownerPodRequest("memory/document", {
    method: "PUT",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, false, undefined, undefined, state.current);
}

async function drain(state: Sync): Promise<void> {
  while (state.wanted && state.current()) {
    const copy = state.wanted;
    state.wanted = null;
    if (copy.markdown === state.stored) continue;
    const response = await put(state, copy).catch(() => null);
    if (response?.ok) {
      // A newer copy is already there: not this text, so a later save still sends it.
      const answer = await response.json().catch(() => null) as { stored?: unknown } | null;
      if (answer?.stored !== false) state.stored = copy.markdown;
    }
    // The sandbox refused this text (it looks like it holds a secret). An older
    // copy could still name something the owner has removed, so clear it.
    else if (response?.status === 422 && state.current())
      await put(state, { markdown: null, updatedAt: copy.updatedAt }).catch(() => null);
    // Anything else (asleep, an older agent): the next save or chat sends it again.
  }
}

export function syncMemoryDocumentToPod(input: { userId: string; markdown: string; updatedAt: string | null }): Promise<void> {
  const principal = snapshotValidatedAuthSessionPrincipal();
  if (!principal || principal.ownerId !== input.userId) return Promise.resolve();
  if (sync?.userId !== input.userId || !sync.current()) {
    const epoch = snapshotVaultSessionEpoch();
    sync = {
      userId: input.userId, running: null, wanted: null, stored: null,
      current: () => isFirebaseSessionOwnerCurrent(principal) && isVaultSessionEpochCurrent(epoch),
    };
  }
  const state = sync;
  if (!state.current()) return Promise.resolve();
  // A memory never saved yet has no date: any later save must win over it.
  state.wanted = { markdown: input.markdown, updatedAt: input.updatedAt ?? new Date(0).toISOString() };
  state.running ??= drain(state).finally(() => { state.running = null; });
  return state.running;
}
