"use client";

import { useSyncExternalStore } from "react";

import { snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

const MAX_SETTLED = 1_000;
const empty: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
let settled: { owner: string; unlock: number; ids: ReadonlySet<string> } | undefined;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(next: typeof settled) {
  if (next === settled) return;
  settled = next;
  for (const listener of listeners) listener();
}

// Activity detaches Feed while hidden. Retire decisions even with no subscribers.
subscribeAuthSessionGeneration(() => publish(undefined));
subscribeVaultSessionEpoch(() => {
  if (settled && settled.unlock !== snapshotVaultUnlockGeneration()) publish(undefined);
});

export function markFeedRequestSettled(ownerId: string, requestId: string): void {
  if (!requestId || snapshotValidatedAuthSessionOwner()?.userId !== ownerId) return;
  const previous = settled?.owner === ownerId ? settled.ids : empty;
  if (previous.has(requestId)) return;
  const ids = new Set(previous);
  if (ids.size >= MAX_SETTLED) ids.delete(ids.values().next().value!);
  ids.add(requestId);
  publish({ owner: ownerId, unlock: snapshotVaultUnlockGeneration(), ids });
}

export function useSettledFeedRequests(ownerId: string | null | undefined): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => settled && settled.owner === ownerId ? settled.ids : empty, () => empty);
}
