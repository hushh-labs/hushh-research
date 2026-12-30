import { useSyncExternalStore } from "react";
import { snapshotAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

export function marketSession(userId: string): string | null {
  const owner = snapshotAuthSessionGeneration();
  return owner?.userId === userId ? `${owner.generation}:${snapshotVaultUnlockGeneration()}` : null;
}

function subscribe(listener: () => void) {
  const offOwner = subscribeAuthSessionGeneration(listener);
  const offVault = subscribeVaultSessionEpoch(listener);
  return () => { offOwner(); offVault(); };
}

export function useMarketSession(userId: string | null | undefined) {
  const current = () => userId ? marketSession(userId) : null;
  const session = useSyncExternalStore(subscribe, current, () => null);
  return {
    requestScope: session ?? "",
    isRequestCurrent: () => session !== null && session === current(),
  };
}
