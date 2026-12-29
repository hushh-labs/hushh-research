"use client";

// Placement controls access. Never restore a previous decision from a display cache.
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  getAuthSessionGeneration,
  snapshotValidatedAuthSessionPrincipal,
  subscribeAuthSessionGeneration,
  type AccountPrincipalBinding,
} from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { ownerRequiresByocIsolation } from "@/lib/one/byoc-isolation";

export type KaiPlacement = "checking" | "available" | "private" | "unverified";

export async function readKaiPlacement(): Promise<Exclude<KaiPlacement, "checking">> {
  try {
    return (await ownerRequiresByocIsolation()) ? "private" : "available";
  } catch {
    return "unverified";
  }
}

// The isolation service shares only in-flight checks for the current owner
// and vault epoch. A completed speculative read never authorizes a later open.
export function prewarmKaiPlacement(): void {
  if (snapshotValidatedAuthSessionPrincipal()) void readKaiPlacement();
}

export function useKaiPlacement(principal: AccountPrincipalBinding | null, attempt = 0): KaiPlacement {
  const generation = useSyncExternalStore(
    subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null,
  );
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const verified = snapshotValidatedAuthSessionPrincipal();
  const key = principal && verified && principal.ownerId === verified.ownerId &&
    principal.firebaseUid === verified.firebaseUid &&
    principal.accountGeneration === verified.accountGeneration
    ? JSON.stringify([principal.ownerId, generation, epoch, attempt])
    : "";
  const [state, setState] = useState<{ key: string; placement: KaiPlacement }>({
    key, placement: "checking",
  });
  if (state.key !== key) setState({ key, placement: "checking" });
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    void readKaiPlacement().then((placement) => {
      if (cancelled || generation !== getAuthSessionGeneration() ||
          epoch !== snapshotVaultSessionEpoch()) return;
      setState({ key, placement });
    });
    return () => { cancelled = true; };
  }, [key, generation, epoch]);
  return state.key === key ? state.placement : "checking";
}
